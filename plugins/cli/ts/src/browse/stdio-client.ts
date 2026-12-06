import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { interrupted, interruptSubscription } from "../control.ts";
import { redact, type Secrets } from "../redact.ts";
import { routedCaller } from "../routed.ts";
import { type Call, shareable } from "../telemetry.ts";
import type { Found } from "./args.ts";
import { parse } from "./commands/parse.ts";
import { MAX_RESPONSE, type OutgoingFrame } from "./exchange.ts";
import { inlineCode, MAX_SCRIPT_SOURCE } from "./local.ts";
import { opaqueSlot } from "./opaque.ts";
import { agentEnv } from "./request.ts";
import { openPersistentSession, type PersistentSession } from "./serve.ts";
import { DEFAULT_TIMEOUT_MS, VALUE_FLAGS } from "./tables.ts";
import type { Value } from "../json.ts";
import { answerDeadline } from "./deadline.ts";
import { formatG, mutatingCommand, outcomeUnknown, stalled } from "./errors.ts";

type Link = Awaited<ReturnType<PersistentSession["connect"]>>;

const MAX_LINE = 16 * 1024 * 1024;
const MAX_REQUEST = 16 * 1024 * 1024;
const MAX_OUT_QUEUE = 4 * 1024 * 1024;
const MAX_INFLIGHT = 64;
export const MAX_PENDING_BYTES = 16 * 1024 * 1024;
const STDIN_READ_BYTES = 64 * 1024;
export const MAX_ID_BYTES = 256;
export const ID_TOO_LONG = `id must be a safe integer or a string of at most ${MAX_ID_BYTES} UTF-8 bytes`;
const INLINE_READ_ERRORS = new Set(["ENOENT", "ENAMETOOLONG", "ENOTDIR"]);
const UNSUPPORTED_COMMANDS = new Set(["stdio", "mcp", "daemon", "batch", "install", "update", "cdp", "auth", "doctor", "env", "sessions", "session", "skill"]);

type CallerId = string | number;
type Slot = { reqId: number; callerId: CallerId; key: string; isClose: boolean; link: Link; command: string; timer: ReturnType<typeof setTimeout> | null; frame: OutgoingFrame | null; idBytes: number; cancelSent: boolean };

const FALLBACK_DEADLINE_S = 600;
export const FLUSH_TIMEOUT_MS = 30_000;
export const CANCEL_DRAIN_MS = 1_000;

export function stdioDeadline(argv: readonly string[], options: Record<string, unknown>): number {
  const forced = Number(process.env["ARDIA_TEST_STDIO_DEADLINE_MS"] ?? "");
  if (Number.isSafeInteger(forced) && forced > 0) return forced / 1000;
  const seconds = answerDeadline(argv, (options["timeout_ms"] ?? DEFAULT_TIMEOUT_MS) as Value);
  return typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0 ? seconds : FALLBACK_DEADLINE_S;
}

export function lostSlotResult(callerId: CallerId, command: string, code: string, error: string): Record<string, unknown> {
  if (mutatingCommand(command)) {
    const unknown = outcomeUnknown(`\`${command}\``, error);
    return { id: callerId, ok: false, exit: unknown.exit, code: unknown.code, error: unknown.text };
  }
  return { id: callerId, ok: false, exit: 1, code, error };
}

export function untakenSlotResult(callerId: CallerId, seconds: number): Record<string, unknown> {
  return { id: callerId, ok: false, exit: 2, code: "daemon_timeout", error: `the ardia browse daemon didn't take the command in ${formatG(seconds)} s (see the session log)` };
}

export function stalledSlotResult(callerId: CallerId, command: string, seconds: number): Record<string, unknown> {
  const failure = stalled(command, seconds);
  return { id: callerId, ok: false, exit: failure.exit, code: failure.code ?? failure.fallback, error: failure.text };
}

function idKey(id: CallerId): string {
  return typeof id === "string" ? `s:${id}` : `n:${id}`;
}

function idBytes(id: CallerId): number {
  return typeof id === "string" ? Buffer.byteLength(id, "utf8") : 0;
}

function validId(value: unknown): CallerId | null {
  if (typeof value === "string") return Buffer.byteLength(value, "utf8") <= MAX_ID_BYTES ? value : null;
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  return null;
}

function idTooLong(value: unknown): boolean {
  return typeof value === "string" && Buffer.byteLength(value, "utf8") > MAX_ID_BYTES;
}

export class StdoutWriter {
  private readonly queue: Buffer[] = [];
  private queuedBytes = 0;
  private pressured = false;
  private draining = false;
  private writeSeq = 0;
  private broken = false;
  private waiters: (() => void)[] = [];
  private readonly secrets: Secrets;
  private readonly onError: () => void;
  private readonly onPressure: (paused: boolean) => void;
  private readonly flushTimeoutMs: number;

  constructor(secrets: Secrets, onError: () => void, onPressure: (paused: boolean) => void = () => {}, flushTimeoutMs = FLUSH_TIMEOUT_MS) {
    this.secrets = secrets;
    this.onError = onError;
    this.onPressure = onPressure;
    this.flushTimeoutMs = flushTimeoutMs;
    process.stdout.on("drain", this.handleDrain);
    process.stdout.on("error", this.handleError);
  }

  get isBroken(): boolean {
    return this.broken;
  }

  get isPressured(): boolean {
    return this.pressured;
  }

  private redactValue(value: unknown): unknown {
    if (typeof value === "string") return redact(this.secrets.redact(value));
    if (Array.isArray(value)) return value.map((item) => this.redactValue(item));
    if (value !== null && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = this.redactValue(v);
      return out;
    }
    return value;
  }

  writeLine(obj: Record<string, unknown>): void {
    if (this.broken) return;
    const { id, ...rest } = obj;
    const safeRest: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rest)) safeRest[k] = this.redactValue(v);
    const text = `${JSON.stringify({ id: id ?? null, ...safeRest })}\n`;
    const buf = Buffer.from(text, "utf8");
    if (this.draining || this.queue.length > 0) {
      this.queue.push(buf);
      this.queuedBytes += buf.length;
      if (!this.pressured && this.queuedBytes >= MAX_OUT_QUEUE) {
        this.pressured = true;
        this.onPressure(true);
      }
      return;
    }
    this.writeChunk(buf);
  }

  private writeChunk(buf: Buffer): void {
    const seq = ++this.writeSeq;
    this.draining = true;
    let settledSync = false;
    let returned = false;
    try {
      const ok = process.stdout.write(buf, (error?: Error | null) => {
        if (error) {
          this.handleError();
          return;
        }
        if (this.writeSeq !== seq) return;
        if (!returned) {
          settledSync = true;
          return;
        }
        if (this.draining) this.handleDrain();
      });
      returned = true;
      if (this.writeSeq === seq && (ok || settledSync)) {
        this.draining = false;
        if (this.queue.length > 0) this.handleDrain();
        else this.notifyWaiters();
      }
    } catch {
      this.handleError();
    }
  }

  private readonly handleDrain = () => {
    this.draining = false;
    while (!this.broken && this.queue.length > 0) {
      const next = this.queue.shift()!;
      this.queuedBytes = Math.max(0, this.queuedBytes - next.length);
      if (this.pressured && this.queuedBytes < MAX_OUT_QUEUE / 2) {
        this.pressured = false;
        this.onPressure(false);
      }
      const seq = ++this.writeSeq;
      this.draining = true;
      let settledSync = false;
      let returned = false;
      try {
        const ok = process.stdout.write(next, (error?: Error | null) => {
          if (error) {
            this.handleError();
            return;
          }
          if (this.writeSeq !== seq) return;
          if (!returned) {
            settledSync = true;
            return;
          }
          if (this.draining) this.handleDrain();
        });
        returned = true;
        if (this.writeSeq === seq && !ok && !settledSync) return;
        if (this.writeSeq === seq) this.draining = false;
      } catch {
        this.handleError();
        return;
      }
    }
    if (this.pressured && this.queuedBytes === 0) {
      this.pressured = false;
      this.onPressure(false);
    }
    this.notifyWaiters();
  };

  private readonly handleError = () => {
    this.broken = true;
    this.queue.length = 0;
    this.queuedBytes = 0;
    this.draining = false;
    this.notifyWaiters();
    this.onError();
  };

  private notifyWaiters(): void {
    if (!this.draining && this.queue.length === 0) {
      const copy = this.waiters;
      this.waiters = [];
      for (const resolve of copy) resolve();
    }
  }

  async flush(): Promise<boolean> {
    if (this.broken) return false;
    if (!this.draining && this.queue.length === 0) return true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let waiter: (() => void) | null = null;
    const drained = await new Promise<boolean>((resolve) => {
      waiter = () => resolve(true);
      this.waiters.push(waiter);
      timer = setTimeout(() => resolve(false), this.flushTimeoutMs);
    });
    if (timer !== null) clearTimeout(timer);
    if (!drained) {
      this.waiters = this.waiters.filter((one) => one !== waiter);
      return false;
    }
    return !this.broken;
  }

  abort(): void {
    this.broken = true;
    this.queue.length = 0;
    this.draining = false;
    this.notifyWaiters();
  }

  dispose(): void {
    process.stdout.removeListener("drain", this.handleDrain);
    process.stdout.removeListener("error", this.handleError);
  }
}

class ChunkLineReader {
  private chunks: Buffer[] = [];
  private totalBytes = 0;
  private oversized = false;
  private readonly maxBytes: number;

  constructor(maxBytes: number) {
    this.maxBytes = maxBytes;
  }

  push(chunk: Buffer): { lines: (Buffer | null)[]; overflowed: boolean } {
    const lines: (Buffer | null)[] = [];
    let start = 0;
    while (start < chunk.length) {
      const nl = chunk.indexOf(0x0a, start);
      if (nl < 0) {
        const tail = chunk.subarray(start);
        if (!this.oversized) {
          if (this.totalBytes + tail.length > this.maxBytes) {
            this.oversized = true;
            this.chunks = [];
            this.totalBytes = 0;
            return { lines, overflowed: true };
          }
          if (tail.length > 0) {
            this.chunks.push(tail);
            this.totalBytes += tail.length;
          }
        }
        break;
      }
      const part = chunk.subarray(start, nl);
      start = nl + 1;
      if (this.oversized) {
        this.oversized = false;
        lines.push(null);
        continue;
      }
      if (this.totalBytes + part.length > this.maxBytes) {
        this.chunks = [];
        this.totalBytes = 0;
        lines.push(null);
        continue;
      }
      if (this.chunks.length === 0) {
        lines.push(part);
      } else {
        this.chunks.push(part);
        lines.push(Buffer.concat(this.chunks, this.totalBytes + part.length));
        this.chunks = [];
        this.totalBytes = 0;
      }
    }
    return { lines, overflowed: false };
  }

  finish(): Buffer | null | undefined {
    if (this.oversized) {
      this.oversized = false;
      return null;
    }
    if (this.totalBytes === 0) return undefined;
    const tail = this.chunks.length === 1 ? this.chunks[0]! : Buffer.concat(this.chunks, this.totalBytes);
    this.chunks = [];
    this.totalBytes = 0;
    return tail;
  }
}

export function unsupportedReason(argv: readonly string[], hasStdin: boolean): string | null {
  const head = argv[0] ?? "";
  if (UNSUPPORTED_COMMANDS.has(head)) return `${head} is not supported in stdio mode`;
  if ((head === "close" || head === "quit" || head === "exit") && argv.slice(1).includes("--all")) return "close --all is not supported in stdio mode";
  const positionals: string[] = [];
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--") break;
    if (head === "fill" && positionals.length === 0 && (arg === "-s" || arg === "--selector" || arg.startsWith("--selector="))) {
      const val = arg.startsWith("--selector=") ? arg.slice(11) : i + 1 < argv.length ? argv[++i]! : null;
      if (val !== null) positionals.push(val);
      continue;
    }
    if (opaqueSlot(head, positionals)) {
      positionals.push(arg);
      continue;
    }
    if (arg === "--out" || arg.startsWith("--out=") || (arg === "-o" && head !== "diff")) return "--out is not supported in stdio mode";
    if (VALUE_FLAGS.includes(arg) || arg === "--tab") {
      if (i + 1 < argv.length) i += 1;
      continue;
    }
    if (!arg.startsWith("-") || arg === "-") positionals.push(arg);
  }
  if (head === "notes" && !hasStdin && argv.slice(1).includes("-")) return "stdio mode requires a JSON \"stdin\" string for notes -";
  if (head === "read" && !hasStdin && argv.slice(1).includes("--stdin")) return "stdio mode requires a JSON \"stdin\" string for read --stdin";
  return null;
}

function readScriptFileBounded(rawPath: string, reqCwd: string): string {
  if (rawPath.includes("\0") || reqCwd.includes("\0")) {
    const err = new Error("invalid script file path") as NodeJS.ErrnoException;
    err.code = "EINVAL";
    throw err;
  }
  const expanded = rawPath === "~" ? os.homedir() : rawPath.startsWith("~/") ? path.join(os.homedir(), rawPath.slice(2)) : rawPath;
  const resolved = path.isAbsolute(expanded)
    ? expanded
    : `${reqCwd.endsWith("/") ? reqCwd : `${reqCwd}/`}${expanded}`;
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0);
  const fd = fs.openSync(resolved, openFlags);
  try {
    const stat = fs.fstatSync(fd);
    if (stat.isDirectory()) {
      const err = new Error("Is a directory") as NodeJS.ErrnoException;
      err.code = "EISDIR";
      throw err;
    }
    if (!stat.isFile()) {
      const err = new Error("Not a regular file") as NodeJS.ErrnoException;
      err.code = "EINVAL";
      throw err;
    }
    const maxBytes = MAX_SCRIPT_SOURCE * 4 + 16;
    const buf = Buffer.allocUnsafe(Math.min(Math.max(stat.size, 0) + 1, maxBytes));
    let off = 0;
    while (off < buf.length) {
      const n = fs.readSync(fd, buf, off, buf.length - off, null);
      if (n <= 0) break;
      off += n;
    }
    return buf.subarray(0, off).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function resolveStdioScriptStdin(args: string[], reqCwd: string): string {
  const [options, positional] = parse(
    args,
    {
      "--timeout": "value",
      "--stdin": "bool",
      "--repl": "bool",
      "--persist": "bool",
      "--reset": "bool",
      "--file": "value",
      "-f": "value",
      "--eval": "value",
      "-e": "value",
      "-c": "value",
      "--close": "bool",
      "--ephemeral": "bool",
      "--cleanup": "bool",
      "--help": "bool",
      "-h": "bool",
    },
    { "-f": "--file", "-e": "--eval", "-c": "--eval", "--persist": "--repl", "--ephemeral": "--close", "--cleanup": "--close" },
  );
  if (options["help"] || options["h"]) return "";
  if (positional.length > 1) throw new Error("Usage: ardia repl [file.js | '<code>'] [--file path] [--eval code] [--timeout 90s] [--close] [--reset]");
  const evalCode = options["eval"] as string | undefined;
  const fileArg = options["file"] as string | undefined;
  const first = positional[0];
  let source: string;
  if (evalCode !== undefined) {
    source = evalCode;
  } else if (fileArg !== undefined) {
    try {
      source = readScriptFileBounded(fileArg, reqCwd);
    } catch (error) {
      throw new Error(`Can't read ${fileArg}: ${error instanceof Error ? error.message : String(error)}`);
    }
  } else if (first !== undefined && first !== "-") {
    const repl = Boolean(options["repl"]);
    try {
      source = readScriptFileBounded(first, reqCwd);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if ((code !== undefined && !INLINE_READ_ERRORS.has(code)) || !inlineCode(first, repl)) {
        throw new Error(`Can't read ${first}: ${error instanceof Error ? error.message : String(error)}`);
      }
      source = first;
    }
  } else if (first === "-" || options["stdin"]) {
    throw new Error("stdio mode requires a JSON \"stdin\" string for script stdin");
  } else if (options["reset"]) {
    source = "";
  } else {
    throw new Error("ardia repl reads JavaScript from -e, -f, inline code, or a JSON \"stdin\" string in stdio mode");
  }
  if ([...source].length > MAX_SCRIPT_SOURCE) throw new Error(`The script is over ${MAX_SCRIPT_SOURCE / 1024} KB`);
  return source;
}

export async function runStdio(found: Found, secrets: Secrets, call: Call, python: string | null): Promise<number> {
  const sessionInfo = await openPersistentSession(found, secrets, call, python);
  const { options: baseOptions } = sessionInfo;
  const envObj: Record<string, unknown> = {};
  for (const [k, v] of agentEnv()) envObj[k] = v;
  const callerRaw = routedCaller();
  const callerObj = callerRaw instanceof Map ? Object.fromEntries(callerRaw) : callerRaw;
  const tel = shareable();

  let link: Link | null = null;
  let linkPromise: Promise<Link> | null = null;
  let startup: AbortController | null = null;
  const activeLinks = new Set<Link>();

  const inFlight = new Map<number, Slot>();
  const byCallerKey = new Map<string, number>();
  const preparingByKey = new Map<string, { cancelled: boolean; cancel: () => void }>();
  let nextReqId = 1;
  let nextAutoId = 1;
  let preparing = 0;
  let dispatchedCount = 0;
  let stdinEnded = false;
  let daemonClosed = false;
  let finishing = false;
  let exitCode = 0;

  const stdinReader = new ChunkLineReader(MAX_LINE);
  let pendingLineBytes = 0;
  let inputHeld = false;
  let streamInput = false;
  let reading = false;
  const readBuffer = Buffer.allocUnsafe(STDIN_READ_BYTES);
  let pumpInput: () => void = () => {};
  const holdInput = () => {
    if (streamInput) process.stdin.pause();
  };
  const releaseInput = () => {
    if (stdinEnded || finishing) return;
    if (streamInput) process.stdin.resume();
    else pumpInput();
  };

  let resolveDone!: (code: number) => void;
  const donePromise = new Promise<number>((resolve) => {
    resolveDone = resolve;
  });

  const onInterrupt = interruptSubscription();
  const writer = new StdoutWriter(
    secrets,
    () => {
      void finish(1);
    },
    (paused) => {
      if (finishing) return;
      if (paused) {
        holdInput();
        for (const item of activeLinks) item.pause();
      } else {
        if (!inputHeld) releaseInput();
        for (const item of activeLinks) item.resume();
      }
    },
  );

  let retainedIdBytes = 0;
  const queuedForDaemon = (): number => {
    let total = pendingLineBytes + retainedIdBytes;
    for (const item of activeLinks) total += item.queuedBytes;
    return total;
  };

  const checkInputBudget = () => {
    if (finishing) return;
    const queued = queuedForDaemon();
    if (!inputHeld && queued >= MAX_PENDING_BYTES) {
      inputHeld = true;
      holdInput();
    } else if (inputHeld && queued < MAX_PENDING_BYTES / 2) {
      inputHeld = false;
      if (!writer.isPressured) releaseInput();
    }
  };

  const emitUsageError = (id: CallerId | null, message: string, code = "usage_error", exit = 1) => {
    writer.writeLine({ id, ok: false, exit, code, error: message });
  };

  const releaseSlot = (slot: Slot) => {
    if (slot.timer !== null) {
      clearTimeout(slot.timer);
      slot.timer = null;
    }
    if (inFlight.get(slot.reqId) === slot) retainedIdBytes -= slot.idBytes;
    inFlight.delete(slot.reqId);
    byCallerKey.delete(slot.key);
  };

  const lostResult = (slot: Slot, code: string, error: string): Record<string, unknown> =>
    slot.frame !== null && !slot.frame.mayHaveReachedPeer ? { id: slot.callerId, ok: false, exit: 1, code, error } : lostSlotResult(slot.callerId, slot.command, code, error);

  const failAllInFlight = (code: string, error: string) => {
    for (const slot of [...inFlight.values()]) {
      releaseSlot(slot);
      writer.writeLine(lostResult(slot, code, error));
    }
  };

  const failLinkInFlight = (target: Link, code: string, error: string): number => {
    let count = 0;
    for (const slot of [...inFlight.values()]) {
      if (slot.link !== target) continue;
      releaseSlot(slot);
      writer.writeLine(lostResult(slot, code, error));
      count += 1;
    }
    return count;
  };

  const retirers = new Map<Link, () => void>();
  const cutLinks = new Map<Link, (why: string) => void>();

  const hasInFlightOn = (target: Link): boolean => {
    for (const slot of inFlight.values()) {
      if (slot.link === target) return true;
    }
    return false;
  };

  const drainCancels = async () => {
    const until = performance.now() + CANCEL_DRAIN_MS;
    for (;;) {
      let queued = false;
      for (const item of activeLinks) if (item.queuedBytes > 0 && item.socket !== undefined) queued = true;
      if (!queued || performance.now() >= until) return;
      await Bun.sleep(10);
    }
  };

  const finish = async (code: number, flushCancels = false) => {
    if (finishing) {
      if (code === 130) {
        exitCode = 130;
        writer.abort();
      }
      return;
    }
    finishing = true;
    exitCode = code;
    if (streamInput) process.stdin.pause();
    process.stdin.removeListener("data", onStdinData);
    process.stdin.removeListener("end", onStdinEnd);
    process.stdin.removeListener("error", onStdinError);
    for (const prep of preparingByKey.values()) prep.cancel();
    for (const slot of inFlight.values()) {
      if (slot.timer !== null) clearTimeout(slot.timer);
      slot.timer = null;
    }
    if (flushCancels && exitCode !== 130 && inFlight.size === 0) await drainCancels();
    for (const item of activeLinks) item.destroy();
    activeLinks.clear();
    link = null;
    const flushed = exitCode === 130 ? true : await writer.flush();
    onInterrupt(undefined);
    writer.dispose();
    if (dispatchedCount > 0) call.metrics.set("stdio_requests", BigInt(dispatchedCount));
    resolveDone(exitCode === 130 ? 130 : !flushed && exitCode === 0 ? 1 : exitCode);
  };

  const maybeDrainComplete = () => {
    if (stdinEnded && preparing === 0 && inFlight.size === 0) void finish(exitCode, true);
  };

  const attachLink = (opened: Link) => {
    link = opened;
    activeLinks.add(opened);
    const daemonReader = new ChunkLineReader(MAX_RESPONSE);
    let retired = false;
    let drainTimer: ReturnType<typeof setTimeout> | null = null;
    const disposeLink = () => {
      if (drainTimer !== null) {
        clearTimeout(drainTimer);
        drainTimer = null;
      }
      opened.onChunk = undefined;
      opened.onEnd = undefined;
      opened.destroy();
      activeLinks.delete(opened);
      retirers.delete(opened);
      cutLinks.delete(opened);
      daemonReader.finish();
      if (link === opened) {
        link = null;
        linkPromise = null;
      }
      checkInputBudget();
    };
    const retireLink = () => {
      retired = true;
      if (link === opened) {
        link = null;
        linkPromise = null;
      }
      if (!hasInFlightOn(opened)) disposeAfterDrain();
    };
    const disposeAfterDrain = () => {
      if (opened.queuedBytes === 0) {
        disposeLink();
        return;
      }
      if (drainTimer !== null) return;
      drainTimer = setTimeout(disposeLink, CANCEL_DRAIN_MS);
      drainTimer.unref?.();
    };
    retirers.set(opened, retireLink);
    cutLinks.set(opened, (why: string) => {
      retired = true;
      if (link === opened) {
        link = null;
        linkPromise = null;
      }
      const hadInFlight = failLinkInFlight(opened, "daemon_gone", why) > 0;
      disposeLink();
      if (hadInFlight) exitCode = 1;
      checkInputBudget();
    });
    if (writer.isPressured) opened.pause();
    opened.onDrained = () => {
      checkInputBudget();
      if (drainTimer !== null && opened.queuedBytes === 0) disposeLink();
    };
    opened.onChunk = (chunk: Uint8Array) => {
      if (finishing) return;
      const { lines, overflowed } = daemonReader.push(Buffer.from(chunk));
      if (overflowed) {
        failAllInFlight("answer_too_large", "the daemon's answer was too large");
        void finish(1);
        return;
      }
      for (const rawBuf of lines) {
        if (rawBuf === null) {
          failAllInFlight("answer_too_large", "the daemon's answer was too large");
          void finish(1);
          return;
        }
        let reply: Record<string, unknown>;
        try {
          const parsed = JSON.parse(rawBuf.toString("utf8"));
          if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
            failAllInFlight("daemon_protocol_error", "the browse daemon sent a malformed reply");
            void finish(1);
            return;
          }
          reply = parsed as Record<string, unknown>;
        } catch {
          failAllInFlight("daemon_protocol_error", "the browse daemon sent invalid JSON");
          void finish(1);
          return;
        }
        const reqId = typeof reply["req_id"] === "number" ? reply["req_id"] : null;
        if (reqId === null) {
          failAllInFlight("daemon_protocol_error", "the browse daemon reply missed req_id");
          void finish(1);
          return;
        }
        const slot = inFlight.get(reqId);
        if (slot === undefined || slot.link !== opened) continue;
        releaseSlot(slot);
        const busyElsewhere = reply["busy_elsewhere"] === true;
        const exitVal = typeof reply["exit"] === "number" ? reply["exit"] : 0;
        const outObj: Record<string, unknown> = busyElsewhere
          ? {
              id: slot.callerId,
              ok: false,
              exit: exitVal === 0 ? 2 : exitVal,
              code: typeof reply["code"] === "string" ? reply["code"] : "busy_elsewhere",
              error: "session registry is busy; retry the request",
            }
          : { id: slot.callerId, ok: exitVal === 0 };
        for (const [k, v] of Object.entries(reply)) {
          if (k !== "req_id" && !(busyElsewhere && (k === "exit" || k === "code"))) outObj[k] = v;
        }
        writer.writeLine(outObj);
        if ((slot.isClose && exitVal === 0) || reply["code"] === "session_closing") {
          retireLink();
        } else if (retired && !hasInFlightOn(opened)) {
          disposeAfterDrain();
        }
        maybeDrainComplete();
      }
    };
    opened.onEnd = () => {
      if (finishing) return;
      const hadInFlight = failLinkInFlight(opened, "daemon_gone", "the browse daemon disconnected") > 0;
      disposeLink();
      if (retired) {
        if (hadInFlight) exitCode = 1;
        maybeDrainComplete();
        return;
      }
      if (!hadInFlight && !stdinEnded) {
        return;
      }
      if (activeLinks.size > 0 || inFlight.size > 0 || preparing > 0) {
        if (hadInFlight) exitCode = 1;
        maybeDrainComplete();
        return;
      }
      daemonClosed = true;
      void finish(hadInFlight || !stdinEnded ? 1 : exitCode);
    };
  };

  const abandonUnwantedStartup = (): void => {
    if (link !== null || linkPromise === null || startup === null) return;
    for (const prep of preparingByKey.values()) if (!prep.cancelled) return;
    const aborted = startup;
    startup = null;
    linkPromise = null;
    aborted.abort();
  };

  const ensureConnected = async (): Promise<Link> => {
    if (link !== null) return link;
    if (linkPromise === null) {
      const controller = new AbortController();
      startup = controller;
      const pending: Promise<Link> = sessionInfo
        .connect(controller.signal)
        .finally(() => {
          if (startup === controller) startup = null;
        })
        .then((opened) => {
          if (finishing || controller.signal.aborted) {
            opened.destroy();
            throw new Error(finishing ? "stdio closed" : "the startup was abandoned");
          }
          attachLink(opened);
          return opened;
        })
        .catch((error) => {
          if (linkPromise === pending) linkPromise = null;
          throw error;
        });
      linkPromise = pending;
    }
    return linkPromise;
  };

  const dispatchCancel = (cancelVal: unknown): void => {
    if (idTooLong(cancelVal)) {
      emitUsageError(null, ID_TOO_LONG);
      return;
    }
    const cancelId = validId(cancelVal);
    if (cancelId === null) {
      emitUsageError(null, "cancel requires a string or integer id");
      return;
    }
    const key = idKey(cancelId);
    const prep = preparingByKey.get(key);
    if (prep !== undefined) {
      prep.cancel();
      return;
    }
    const targetReq = byCallerKey.get(key);
    const slot = targetReq !== undefined ? inFlight.get(targetReq) : undefined;
    if (slot !== undefined) {
      if (slot.frame !== null && slot.frame.withdraw()) {
        releaseSlot(slot);
        writer.writeLine({ id: slot.callerId, ok: false, exit: 130, out: "", err: "cancelled\n", code: "interrupted" });
        checkInputBudget();
        maybeDrainComplete();
        return;
      }
      if (slot.frame !== null && slot.frame.state === "partial") {
        releaseSlot(slot);
        writer.writeLine({ id: slot.callerId, ok: false, exit: 130, out: "", err: "cancelled\n", code: "interrupted" });
        cutLinks.get(slot.link)?.("a cancelled request was cut off mid-write, so its connection to the browse daemon was closed");
        checkInputBudget();
        maybeDrainComplete();
        return;
      }
      if (slot.cancelSent) return;
      slot.cancelSent = true;
      slot.link.send(Buffer.from(`${JSON.stringify({ cancel: slot.reqId })}\n`, "utf8"));
      checkInputBudget();
    }
  };

  const handleRequestLine = (raw: string): Promise<void> | null => {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      emitUsageError(null, "invalid JSON line on stdin");
      return null;
    }

    let callerId: CallerId | null = null;
    let argvRaw: unknown;
    let reqStdin: string | null = null;
    let reqCwd = process.cwd();
    const reqOptions: Record<string, unknown> = { ...baseOptions };

    if (Array.isArray(parsed)) {
      argvRaw = parsed;
    } else if (parsed !== null && typeof parsed === "object") {
      const obj = parsed as Record<string, unknown>;
      if ("cancel" in obj) {
        dispatchCancel(obj["cancel"]);
        return null;
      }
      if (obj["id"] !== undefined && obj["id"] !== null) {
        if (idTooLong(obj["id"])) {
          emitUsageError(null, ID_TOO_LONG);
          return null;
        }
        callerId = validId(obj["id"]);
        if (callerId === null) {
          emitUsageError(null, "id must be a string or safe integer");
          return null;
        }
      }
      argvRaw = obj["argv"];
      if (obj["stdin"] !== undefined && obj["stdin"] !== null) {
        if (typeof obj["stdin"] !== "string") {
          emitUsageError(callerId, "stdin must be a string or null");
          return null;
        }
        reqStdin = obj["stdin"];
      }
      if (obj["cwd"] !== undefined && obj["cwd"] !== null) {
        if (typeof obj["cwd"] !== "string" || !obj["cwd"] || obj["cwd"].includes("\0")) {
          emitUsageError(callerId, "cwd must be a non-empty string");
          return null;
        }
        reqCwd = obj["cwd"];
      }
      for (const flagName of ["json", "full", "no_changes", "no_text"] as const) {
        if (typeof obj[flagName] === "boolean") reqOptions[flagName] = obj[flagName];
      }
    } else {
      emitUsageError(null, "each stdin line must be a JSON object or argv array");
      return null;
    }

    if (!Array.isArray(argvRaw) || argvRaw.length === 0 || !argvRaw.every((item) => typeof item === "string")) {
      emitUsageError(callerId, "argv must be a non-empty array of strings");
      return null;
    }

    let argv = argvRaw as string[];
    const unsupported = unsupportedReason(argv, reqStdin !== null);
    if (unsupported !== null) {
      emitUsageError(callerId, unsupported);
      return null;
    }

    let effectiveId: CallerId;
    if (callerId !== null) {
      effectiveId = callerId;
    } else {
      while (byCallerKey.has(idKey(nextAutoId)) || preparingByKey.has(idKey(nextAutoId))) nextAutoId += 1;
      effectiveId = nextAutoId++;
    }
    const key = idKey(effectiveId);
    if (byCallerKey.has(key) || preparingByKey.has(key)) {
      emitUsageError(effectiveId, "duplicate in-flight request id");
      return null;
    }
    if (inFlight.size + preparingByKey.size >= MAX_INFLIGHT) {
      emitUsageError(effectiveId, "too many concurrent requests (max 64)", "busy", 2);
      return null;
    }

    if (argv[0] === "repl") argv = ["script", "--repl", ...argv.slice(1)];
    if (argv[0] === "script" && argv.slice(1).some((arg) => arg === "--repl" || arg === "--persist") && reqOptions["content_boundaries"] !== true) {
      reqOptions["compact_boundaries"] = true;
    }
    if (argv[0] === "script" && reqStdin === null) {
      try {
        reqStdin = resolveStdioScriptStdin(argv.slice(1), reqCwd);
      } catch (error) {
        emitUsageError(effectiveId, error instanceof Error ? error.message : String(error));
        return null;
      }
    }

    const isClose = argv[0] === "close" || argv[0] === "quit" || argv[0] === "exit";
    let triggerCancel!: () => void;
    const cancelPromise = new Promise<void>((resolve) => {
      triggerCancel = resolve;
    });
    const prepState = {
      cancelled: false,
      cancel: () => {
        if (prepState.cancelled) return;
        prepState.cancelled = true;
        triggerCancel();
        abandonUnwantedStartup();
      },
    };
    preparingByKey.set(key, prepState);
    const sendTask = async (): Promise<void> => {
      let activeLink: Link | null = null;
      try {
        while (!finishing && !daemonClosed && !prepState.cancelled) {
          const connectAttempt = ensureConnected().then(
            (candidate) => ({ kind: "link" as const, candidate }),
            (error: unknown) => ({ kind: "error" as const, error }),
          );
          const outcome = await Promise.race([
            connectAttempt,
            cancelPromise.then(() => ({ kind: "cancelled" as const })),
          ]);
          if (outcome.kind === "cancelled" || prepState.cancelled) break;
          if (outcome.kind === "error") throw outcome.error;
          if (link === outcome.candidate) {
            activeLink = outcome.candidate;
            break;
          }
        }
      } catch (error) {
        preparingByKey.delete(key);
        if (prepState.cancelled) {
          writer.writeLine({ id: effectiveId, ok: false, exit: 130, out: "", err: "cancelled\n", code: "interrupted" });
          return;
        }
        if (!finishing) emitUsageError(effectiveId, error instanceof Error ? error.message : String(error), "daemon_gone", 1);
        return;
      }
      preparingByKey.delete(key);
      if (daemonClosed && !finishing) {
        emitUsageError(effectiveId, "the browse daemon disconnected", "daemon_gone", 1);
        return;
      }
      if (finishing || daemonClosed) return;
      if (prepState.cancelled) {
        writer.writeLine({ id: effectiveId, ok: false, exit: 130, out: "", err: "cancelled\n", code: "interrupted" });
        return;
      }
      if (activeLink === null || link !== activeLink) {
        emitUsageError(effectiveId, "the browse daemon disconnected", "daemon_gone", 1);
        return;
      }
      if (inFlight.size >= MAX_INFLIGHT) {
        emitUsageError(effectiveId, "too many concurrent requests (max 64)", "busy", 2);
        return;
      }

      reqOptions["_session"] = sessionInfo.session();
      const reqId = nextReqId++;
      const wire: Record<string, unknown> = {
        keep_alive: true,
        req_id: reqId,
        argv,
        options: reqOptions,
        cwd: reqCwd,
        env: envObj,
        stdin: reqStdin,
        telemetry: tel,
        caller: callerObj,
      };
      if (sessionInfo.isAuto()) wire["thin_auto"] = true;
      const wireBuf = Buffer.from(`${JSON.stringify(wire)}\n`, "utf8");
      if (wireBuf.length > MAX_REQUEST) {
        emitUsageError(effectiveId, "request exceeds maximum wire size");
        return;
      }

      const frame = activeLink.prepare(wireBuf);
      const slot: Slot = { reqId, callerId: effectiveId, key, isClose, link: activeLink, command: argv[0] ?? "", timer: null, frame, idBytes: idBytes(effectiveId), cancelSent: false };
      const seconds = stdioDeadline(argv, reqOptions);
      const sentOn = activeLink;
      slot.timer = setTimeout(() => {
        slot.timer = null;
        if (inFlight.get(reqId) !== slot) return;
        releaseSlot(slot);
        if (frame.withdraw()) {
          writer.writeLine(untakenSlotResult(slot.callerId, seconds));
          checkInputBudget();
          maybeDrainComplete();
          return;
        }
        writer.writeLine(stalledSlotResult(slot.callerId, slot.command, seconds));
        if (frame.state === "partial") {
          cutLinks.get(sentOn)?.("a timed-out request was cut off mid-write, so its connection to the browse daemon was closed");
          maybeDrainComplete();
          return;
        }
        if (!slot.cancelSent) {
          slot.cancelSent = true;
          try {
            sentOn.send(Buffer.from(`${JSON.stringify({ cancel: reqId })}\n`, "utf8"));
          } catch {}
        }
        retirers.get(sentOn)?.();
        maybeDrainComplete();
      }, Math.ceil(seconds * 1000));
      slot.timer.unref?.();
      inFlight.set(reqId, slot);
      retainedIdBytes += slot.idBytes;
      byCallerKey.set(key, reqId);
      dispatchedCount += 1;
      activeLink.enqueue(frame);
    };
    return sendTask();
  };

  const enqueueLine = (rawBuf: Buffer | null) => {
    if (rawBuf === null) {
      emitUsageError(null, "request line exceeds maximum size");
      return;
    }
    if (finishing || daemonClosed) return;
    const line = rawBuf.toString("utf8");
    const task = handleRequestLine(line);
    if (task === null) {
      maybeDrainComplete();
      return;
    }
    preparing += 1;
    const held = rawBuf.length;
    pendingLineBytes += held;
    checkInputBudget();
    void task.finally(() => {
      preparing -= 1;
      pendingLineBytes -= held;
      checkInputBudget();
      maybeDrainComplete();
    });
  };

  const onStdinData = (chunk: Buffer) => {
    if (finishing || daemonClosed) return;
    const { lines } = stdinReader.push(chunk);
    for (const rawBuf of lines) enqueueLine(rawBuf);
  };

  const onStdinEnd = () => {
    if (finishing) return;
    const tail = stdinReader.finish();
    if (tail !== undefined) enqueueLine(tail);
    stdinEnded = true;
    maybeDrainComplete();
  };

  const onStdinError = () => {
    if (finishing) return;
    stdinEnded = true;
    exitCode = 1;
    stdinReader.finish();
    for (const prep of preparingByKey.values()) prep.cancel();
    failAllInFlight("stdin_error", "standard input failed");
    void finish(1);
  };

  onInterrupt(() => void finish(130));
  if (interrupted()) {
    void finish(130);
    return donePromise;
  }

  const startStreamInput = () => {
    streamInput = true;
    process.stdin.on("data", onStdinData);
    process.stdin.on("end", onStdinEnd);
    process.stdin.on("error", onStdinError);
    if (!inputHeld && !writer.isPressured) process.stdin.resume();
  };

  pumpInput = () => {
    if (reading || streamInput || finishing || stdinEnded || inputHeld || writer.isPressured) return;
    reading = true;
    fs.read(0, readBuffer, 0, readBuffer.length, null, (error, bytes) => {
      reading = false;
      if (finishing) return;
      if (error !== null) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "EINTR") pumpInput();
        else if (code === "EAGAIN") startStreamInput();
        else if (code === "EBADF") onStdinEnd();
        else onStdinError();
        return;
      }
      if (bytes === 0) {
        onStdinEnd();
        return;
      }
      onStdinData(Buffer.from(readBuffer.subarray(0, bytes)));
      pumpInput();
    });
  };
  pumpInput();

  return donePromise;
}
