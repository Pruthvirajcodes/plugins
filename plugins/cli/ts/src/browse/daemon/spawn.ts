import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import { dumps, type JsonObject } from "../../json.ts";
import { utf8 } from "../../pystr.ts";
import { EndpointError, envEndpoint } from "../endpoint.ts";
import { closeFd, entryInfo, lockHeld, O_CREAT, O_RDONLY, O_WRONLY, openPrivateFile } from "../paths.ts";

export const START_TIMEOUT_MS = 15_000;
const LOG_TAIL = 2000;
const EAGER_POLL_MS = 5;
const EAGER_FOR_MS = 1000;
const POLL_MS = 30;

export type DaemonChoice = { kind: "ts"; program: string } | { kind: "python"; python: string; code: string };

export const ENDPOINT_ENV = ["ARDIA_WS", "ARDIA_PORT", "ARDIA_CDP_URL", "AGENT_BROWSER_CDP"] as const;

export function daemonEnvironment(config: JsonObject, env: NodeJS.ProcessEnv = process.env): { config: JsonObject; env: NodeJS.ProcessEnv } {
  const folded = new Map(config);
  const kept: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (!(ENDPOINT_ENV as readonly string[]).includes(name)) kept[name] = value;
  }
  const unset = (field: string) => folded.get(field) === undefined || folded.get(field) === null;
  if (!unset("ws") || !unset("port")) return { config: folded, env: kept };
  let found;
  try {
    found = envEndpoint(env);
  } catch (error) {
    if (!(error instanceof EndpointError)) throw error;
    kept["ARDIA_PORT"] = env["ARDIA_PORT"];
    return { config: folded, env: kept };
  }
  if (found === null) return { config: folded, env: kept };
  if (found.kind === "ws") folded.set("ws", found.url);
  else if (found.port > 0n && found.port < 65536n) folded.set("port", found.port);
  else kept["ARDIA_PORT"] = env["ARDIA_PORT"];
  return { config: folded, env: kept };
}

export class DaemonDidNotStart extends Error {
  override readonly name = "DaemonDidNotStart";
}

export type Spawned = {
  readonly child: ChildProcess;
  readonly written: Promise<void>;
  readonly ready?: Promise<void>;
  readonly closeReady?: () => void;
  exited(): boolean;
  failure?(): Error | null;
  status?(): ExitStatus | null;
};

export type ExitStatus = { code: number | null; signal: NodeJS.Signals | null };

export function spawnDaemon(dir: number, key: string, config: JsonObject, choice: DaemonChoice): Spawned {
  const [program, args] = choice.kind === "ts" ? [choice.program, ["daemon"]] : [choice.python, ["-I", "-c", choice.code]];
  const prepared = daemonEnvironment(config);
  const useReadyPipe = choice.kind === "ts";
  if (useReadyPipe) prepared.config.set("ready_fd", 3n);
  else prepared.config.delete("ready_fd");
  const log = openPrivateFile(`${key}.log`, dir, O_WRONLY | O_CREAT, 0o600, true);
  let child: ChildProcess;
  try {
    fs.ftruncateSync(log, 0);
    child = spawn(program, args, { stdio: useReadyPipe ? ["pipe", log, log, "pipe"] : ["pipe", log, log], detached: true, cwd: "/", env: prepared.env });
  } finally {
    closeFd(log);
  }
  let exited = false;
  let failure: Error | null = null;
  let status: ExitStatus | null = null;
  let readyClosed = false;
  let resolveReady: (() => void) | null = null;
  const readyStream = useReadyPipe ? (child.stdio[3] ?? null) : null;
  const finishReady = () => {
    const done = resolveReady;
    resolveReady = null;
    if (readyStream !== null && !readyClosed) {
      readyClosed = true;
      readyStream.removeAllListeners();
      readyStream.on("error", () => {});
      readyStream.destroy();
    }
    done?.();
  };
  const ready = useReadyPipe
    ? new Promise<void>((resolve) => {
        resolveReady = resolve;
      })
    : undefined;
  if (readyStream !== null) {
    (readyStream as { unref?: () => void }).unref?.();
    readyStream.once("data", finishReady);
    readyStream.once("end", finishReady);
    readyStream.once("close", finishReady);
    readyStream.once("error", finishReady);
  } else {
    finishReady();
  }
  child.once("exit", (code, signal) => {
    status = { code, signal };
    exited = true;
    finishReady();
  });
  child.once("error", (error) => {
    if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
      exited = true;
      failure = error;
    }
    finishReady();
  });
  const written = new Promise<void>((resolve) => {
    const stdin = child.stdin;
    if (stdin === null) {
      resolve();
      return;
    }
    stdin.once("error", () => resolve());
    stdin.end(utf8(dumps(prepared.config, "spaced")), () => resolve());
  });
  child.unref();
  return { child, written, ...(ready !== undefined ? { ready, closeReady: finishReady } : {}), exited: () => exited, failure: () => failure, status: () => status };
}

export function logTail(dir: number, key: string): string {
  let fd: number;
  try {
    fd = openPrivateFile(`${key}.log`, dir, O_RDONLY);
  } catch {
    return "";
  }
  try {
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - LOG_TAIL);
    const buffer = Buffer.alloc(size - start);
    let got = 0;
    while (got < buffer.length) {
      const read = fs.readSync(fd, buffer, got, buffer.length - got, start + got);
      if (read === 0) break;
      got += read;
    }
    return buffer.subarray(0, got).toString("utf8").trim();
  } finally {
    closeFd(fd);
  }
}

function lockFileThere(dir: number, key: string): boolean {
  try {
    entryInfo(dir, `${key}.lock`);
    return true;
  } catch {
    return false;
  }
}

export function earlyExit(spawned: Spawned, dir: number, key: string): string {
  const status = spawned.status?.() ?? null;
  const how =
    status === null ? "no exit status yet" : status.signal !== null ? `killed by ${status.signal}` : status.code === 0 ? "status 0, as when another process held the session lock" : `status ${status.code}`;
  const lock = lockFileThere(dir, key) ? "the session lock file is there but nobody holds it" : "the session lock file was never made";
  return `the ardia browse daemon exited before it listened (${how}; ${lock}): ${logTail(dir, key) || "no output"}`;
}

export function pollDelay(elapsedMs: number): number {
  return elapsedMs < EAGER_FOR_MS ? EAGER_POLL_MS : POLL_MS;
}

export function abandonStart(spawned: Spawned): void {
  const pid = spawned.child.pid;
  if (pid === undefined || spawned.exited()) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
}

export class StartAborted extends DaemonDidNotStart {}

function abortedWait(signal: AbortSignal | null): { promise: Promise<void>; dispose: () => void } {
  if (signal === null) return { promise: new Promise<void>(() => {}), dispose: () => {} };
  let onAbort: () => void = () => {};
  const promise = new Promise<void>((resolve) => {
    onAbort = () => resolve();
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  return { promise, dispose: () => signal.removeEventListener("abort", onAbort) };
}

export async function awaitDaemon<T>(dir: number, key: string, spawned: Spawned, connect: () => Promise<T | null>, timeoutMs = START_TIMEOUT_MS, signal: AbortSignal | null = null): Promise<T> {
  const started = performance.now();
  let connected = false;
  const aborted = abortedWait(signal);
  const checkAborted = () => {
    if (signal?.aborted) throw new StartAborted("the ardia browse daemon start was cancelled");
  };
  try {
    checkAborted();
    const left = () => timeoutMs - (performance.now() - started);
    let writeTimer: ReturnType<typeof setTimeout> | undefined;
    const delivered = await Promise.race([
      spawned.written.then(() => true),
      new Promise<boolean>((resolve) => {
        writeTimer = setTimeout(() => resolve(false), Math.max(0, left()));
      }),
      aborted.promise.then(() => false),
    ]);
    if (writeTimer !== undefined) clearTimeout(writeTimer);
    checkAborted();
    if (!delivered) throw new DaemonDidNotStart("the ardia browse daemon didn't start in 15 s");
    let readyFired = false;
    const readyWait = spawned.ready?.then(() => {
      readyFired = true;
    });
    while (left() > 0) {
      checkAborted();
      const link = await connect();
      if (link !== null) {
        if (signal?.aborted) {
          (link as { destroy?: () => void } | null)?.destroy?.();
          checkAborted();
        }
        connected = true;
        return link;
      }
      if (spawned.exited()) {
        const late = await connect();
        if (late !== null) {
          connected = true;
          return late;
        }
        const failed = spawned.failure?.() ?? null;
        if (failed !== null) throw new DaemonDidNotStart(`the ardia browse daemon couldn't be started: ${(failed as NodeJS.ErrnoException).code ?? failed.name}: ${failed.message}`);
        if (!lockHeld(`${key}.lock`, dir)) throw new DaemonDidNotStart(earlyExit(spawned, dir, key));
      }
      const remaining = left();
      if (remaining <= 0) break;
      const delay = Math.min(pollDelay(performance.now() - started), remaining);
      if (readyWait !== undefined && !readyFired) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          readyWait,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, delay);
          }),
          aborted.promise,
        ]);
        if (timer !== undefined) clearTimeout(timer);
      } else {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, delay);
          }),
          aborted.promise,
        ]);
        if (timer !== undefined) clearTimeout(timer);
      }
    }
    checkAborted();
    throw new DaemonDidNotStart("the ardia browse daemon didn't start in 15 s");
  } finally {
    aborted.dispose();
    spawned.closeReady?.();
    if (!connected) abandonStart(spawned);
  }
}

export async function startDaemon<T>(dir: number, key: string, config: JsonObject, choice: DaemonChoice, connect: () => Promise<T | null>): Promise<T> {
  return awaitDaemon(dir, key, spawnDaemon(dir, key, config, choice), connect);
}
