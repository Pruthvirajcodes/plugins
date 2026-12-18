import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import { dumps, type JsonObject } from "../../json.ts";
import { EndpointError, envEndpoint } from "../endpoint.ts";
import { closeFd, entryInfo, lockHeld, O_APPEND, O_CREAT, O_RDONLY, O_WRONLY, openPrivateFile, takeLock } from "../paths.ts";
import { utf8 } from "../../util/codepoints.ts";

export const START_TIMEOUT_MS = 15_000;
const LOG_TAIL = 2000;
const EAGER_POLL_MS = 5;
const EAGER_FOR_MS = 1000;
const POLL_MS = 30;

export const ENDPOINT_ENV = ["ARDIA_WS", "ARDIA_PORT", "ARDIA_CDP_URL", "AGENT_BROWSER_CDP"] as const;

export function daemonEnvironment(config: JsonObject, env: NodeJS.ProcessEnv = process.env): { config: JsonObject; env: NodeJS.ProcessEnv } {
  const folded = new Map(config);
  const kept: NodeJS.ProcessEnv = { BUN_GC_TIMER_INTERVAL: "30000" };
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
  exited(): boolean;
  failure?(): Error | null;
  status?(): ExitStatus | null;
};

export type ExitStatus = { code: number | null; signal: NodeJS.Signals | null };

export function spawnDaemon(dir: number, key: string, config: JsonObject, program: string): Spawned {
  const prepared = daemonEnvironment(config);
  prepared.config.delete("ready_fd");
  const log = openPrivateFile(`${key}.log`, dir, O_WRONLY | O_CREAT | O_APPEND, 0o600, true);
  let child: ChildProcess;
  try {
    if (!lockHeld(`${key}.lock`, dir)) fs.ftruncateSync(log, 0);
    child = spawn(program, ["daemon"], { stdio: ["pipe", log, log], detached: true, cwd: "/", env: prepared.env });
  } finally {
    closeFd(log);
  }
  let exited = false;
  let failure: Error | null = null;
  let status: ExitStatus | null = null;
  child.once("exit", (code, signal) => {
    status = { code, signal };
    exited = true;
  });
  child.once("error", (error) => {
    if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
      exited = true;
      failure = error;
    }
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
  return { child, written, exited: () => exited, failure: () => failure, status: () => status };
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
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, delay);
        }),
        aborted.promise,
      ]);
      if (timer !== undefined) clearTimeout(timer);
    }
    checkAborted();
    throw new DaemonDidNotStart("the ardia browse daemon didn't start in 15 s");
  } finally {
    aborted.dispose();
    if (!connected) abandonStart(spawned);
  }
}

export async function startDaemon<T>(
  dir: number,
  key: string,
  config: JsonObject,
  program: string,
  connect: () => Promise<T | null>,
  timeoutMs = START_TIMEOUT_MS,
  signal: AbortSignal | null = null,
  onSpawn?: () => void,
): Promise<T> {
  const started = performance.now();
  const aborted = abortedWait(signal);
  const checkAborted = () => {
    if (signal?.aborted) throw new StartAborted("the ardia browse daemon start was cancelled");
  };
  const left = () => timeoutMs - (performance.now() - started);
  let lockFd: number | null = null;
  try {
    while (left() > 0) {
      checkAborted();
      const live = await connect();
      if (live !== null) {
        if (signal?.aborted) {
          (live as { destroy?: () => void } | null)?.destroy?.();
          checkAborted();
        }
        return live;
      }
      checkAborted();
      lockFd = takeLock(`.${key}.start.lock`, dir);
      if (lockFd !== null) {
        const afterLock = await connect();
        if (afterLock !== null) {
          if (signal?.aborted) {
            (afterLock as { destroy?: () => void } | null)?.destroy?.();
            checkAborted();
          }
          return afterLock;
        }
        checkAborted();
        if (!lockHeld(`${key}.lock`, dir)) {
          const remaining = Math.max(0, left());
          onSpawn?.();
          return await awaitDaemon(dir, key, spawnDaemon(dir, key, config, program), connect, remaining, signal);
        }
        closeFd(lockFd);
        lockFd = null;
      }
      const remaining = left();
      if (remaining <= 0) break;
      const delay = Math.min(pollDelay(performance.now() - started), remaining);
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, delay);
        }),
        aborted.promise,
      ]);
      if (timer !== undefined) clearTimeout(timer);
    }
    checkAborted();
    throw new DaemonDidNotStart("the ardia browse daemon didn't start in 15 s");
  } finally {
    aborted.dispose();
    if (lockFd !== null) closeFd(lockFd);
  }
}
