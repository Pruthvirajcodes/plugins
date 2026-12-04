import { type ChildProcess, spawn } from "node:child_process";
import { closeSync, constants as fsConstants, mkdirSync, openSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { basename, dirname } from "node:path";
import { connectAt, peerPid, peerUid, socketInfoAt } from "../libc.ts";
import { home, join, uid } from "../paths.ts";
import { RunCancelled, RunTimedOut } from "../proc/group.ts";
import { APP_NAME, cuaHome, driverEnv, host, Refused, runTool, tools } from "./driver.ts";
import { type Grants, grantsOf } from "./codes.ts";

const CONNECT_TIMEOUT_MS = 500;
const POLL_MS = 100;
const OPEN_TIMEOUT_S = 30;
const STATUS_TIMEOUT_S = 10;

export const daemonTiming = { startTimeoutMs: 15_000, stopTimeoutMs: 5_000 };

export class DaemonFailure extends Error {
  constructor(
    message: string,
    readonly code: "daemon_start_failed" | "daemon_timeout" | "daemon_mismatch",
  ) {
    super(message);
  }
}

export class Stopped extends Error {}

function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

export function defaultSocket(): string {
  if (tools.socket !== undefined) return tools.socket;
  if (host() === "linux") return join(home(), ".cache", "cua-driver", "cua-driver.sock");
  return join(home(), "Library", "Caches", "cua-driver", "cua-driver.sock");
}

export function explicitSocket(argv: readonly string[]): boolean {
  return argv.some((word) => word === "--socket" || word.startsWith("--socket="));
}

export function daemonListening(socket: string = defaultSocket()): Promise<boolean> {
  return new Promise((resolve) => {
    const connection = createConnection({ path: socket });
    const done = (up: boolean) => {
      clearTimeout(timer);
      connection.removeAllListeners();
      connection.on("error", () => {});
      connection.destroy();
      resolve(up);
    };
    const timer = setTimeout(() => done(false), CONNECT_TIMEOUT_MS);
    connection.once("connect", () => done(true));
    connection.once("error", () => done(false));
  });
}

function firstLine(text: string): string {
  return text.split("\n").map((line) => line.trim()).find((line) => line !== "") ?? "";
}

export async function startDaemon(app: string, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new Stopped();
  const argv = [tools.open, "-g", "-a", app, "--args", "serve"];
  let opened;
  try {
    opened = await runTool(argv, OPEN_TIMEOUT_S, undefined, signal);
  } catch (error) {
    if (error instanceof RunCancelled) throw new Stopped();
    if (error instanceof RunTimedOut) throw new DaemonFailure(`macOS didn't open ${APP_NAME} within ${OPEN_TIMEOUT_S} s`, "daemon_timeout");
    throw new DaemonFailure(`couldn't ask macOS to open ${APP_NAME}`, "daemon_start_failed");
  }
  if (opened.code !== 0) {
    const why = firstLine(opened.stderr || opened.stdout);
    throw new DaemonFailure(`macOS couldn't open ${app}${why === "" ? ` (open exit ${opened.code})` : `: ${why}`}`, "daemon_start_failed");
  }
  const deadline = performance.now() + daemonTiming.startTimeoutMs;
  while (performance.now() < deadline) {
    if (signal?.aborted) throw new Stopped();
    if (await daemonListening()) return;
    await pause(POLL_MS, signal);
  }
  if (signal?.aborted) throw new Stopped();
  throw new DaemonFailure(`Cua Driver's background service didn't start within ${Math.ceil(daemonTiming.startTimeoutMs / 1000)} s`, "daemon_timeout");
}

export type Probe = { state: "absent" } | { state: "present" } | { state: "ambiguous"; why: string };

export function probeService(socket: string = defaultSocket(), waitMs: number = CONNECT_TIMEOUT_MS): Probe {
  let dir: number;
  try {
    dir = openSync(dirname(socket), fsConstants.O_RDONLY | fsConstants.O_DIRECTORY);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" ? { state: "absent" } : { state: "ambiguous", why: code ?? String(error) };
  }
  try {
    closeSync(connectAt(dir, basename(socket), waitMs));
    return { state: "present" };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ECONNREFUSED") return { state: "absent" };
    return { state: "ambiguous", why: code === "ETIMEDOUT" || code === "EAGAIN" ? `it didn't accept a connection within ${waitMs} ms` : (code ?? String(error)) };
  } finally {
    closeSync(dir);
  }
}

export function serviceAnswers(socket: string = defaultSocket()): boolean {
  return daemonTools.probe(socket).state === "present";
}

export function unreachable(why: string): Refused {
  return new Refused(`something is on ${defaultSocket()} that ardia can't reach (${why}), so ardia won't start a service over it; check that path and run the command again`, "daemon_unreachable");
}

export function daemonLog(): string {
  return join(cuaHome(), "daemon.log");
}

function lastLogLine(path: string): string {
  try {
    const lines = readFileSync(path, "utf8").split("\n").map((line) => line.trim()).filter((line) => line !== "");
    return lines[lines.length - 1] ?? "";
  } catch {
    return "";
  }
}

export const DAEMON_ENV_KEYS = ["DISPLAY", "CUA_DRIVER_RS_ENABLE_WAYLAND", "SWAYSOCK"];

export type DaemonIdentity = { pid: number; uid: number; exe: string | undefined; env: Record<string, string> | undefined };

const S_IFMT = 0o170000;
const S_IFSOCK = 0o140000;
const REAP_TIMEOUT_MS = 2000;
const ANCESTRY_DEPTH = 32;

function procEnv(pid: number): Record<string, string> | undefined {
  try {
    const env: Record<string, string> = {};
    for (const entry of readFileSync(`/proc/${pid}/environ`, "utf8").split("\0")) {
      const at = entry.indexOf("=");
      if (at > 0) env[entry.slice(0, at)] = entry.slice(at + 1);
    }
    return env;
  } catch {
    return undefined;
  }
}

function procParent(pid: number): number | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const parent = Number.parseInt(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1] ?? "", 10);
    return Number.isInteger(parent) ? parent : undefined;
  } catch {
    return undefined;
  }
}

function identifyDaemon(socket: string): DaemonIdentity | undefined {
  let dir: number;
  try {
    dir = openSync(dirname(socket), fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
  } catch {
    return undefined;
  }
  let pid: number;
  let owner: number;
  try {
    const name = basename(socket);
    const info = socketInfoAt(dir, name);
    if ((info.mode & S_IFMT) !== S_IFSOCK) return undefined;
    const fd = connectAt(dir, name, CONNECT_TIMEOUT_MS);
    try {
      pid = peerPid(fd);
      owner = peerUid(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  } finally {
    closeSync(dir);
  }
  let procOwner: number;
  try {
    procOwner = statSync(`/proc/${pid}`).uid;
  } catch {
    procOwner = owner;
  }
  if (procOwner !== owner) return undefined;
  let exe: string | undefined;
  try {
    exe = readlinkSync(`/proc/${pid}/exe`);
  } catch {
    exe = undefined;
  }
  return { pid, uid: owner, exe, env: procEnv(pid) };
}

export const daemonTools: {
  identify: (socket: string) => DaemonIdentity | undefined;
  parentOf: (pid: number) => number | undefined;
  probe: (socket: string, waitMs?: number) => Probe;
} = {
  identify: identifyDaemon,
  parentOf: procParent,
  probe: probeService,
};

export function descendsFrom(pid: number, ancestor: number): boolean {
  let current: number | undefined = pid;
  for (let step = 0; step < ANCESTRY_DEPTH && current !== undefined && current > 1; step += 1) {
    if (current === ancestor) return true;
    current = daemonTools.parentOf(current);
  }
  return false;
}

function realOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

export function ownedBy(found: DaemonIdentity, binary: string): boolean {
  return found.uid === uid() && found.exe !== undefined && found.exe === realOr(binary);
}

export function waylandSocketOf(env: Record<string, string>): string | undefined {
  const name = env.WAYLAND_DISPLAY;
  if (name === undefined || name === "") return undefined;
  if (name.startsWith("/")) return name;
  return env.XDG_RUNTIME_DIR === undefined ? name : join(env.XDG_RUNTIME_DIR, name);
}

export function daemonMatches(found: DaemonIdentity, binary: string, env: Record<string, string>): boolean {
  if (!ownedBy(found, binary) || found.env === undefined) return false;
  const theirs = found.env;
  if (waylandSocketOf(theirs) !== waylandSocketOf(env) || (theirs.WAYLAND_DISPLAY === undefined) !== (env.WAYLAND_DISPLAY === undefined)) return false;
  return DAEMON_ENV_KEYS.every((key) => theirs[key] === env[key]);
}

async function reaped(isGone: () => boolean): Promise<void> {
  const deadline = performance.now() + REAP_TIMEOUT_MS;
  while (!isGone() && performance.now() < deadline) await pause(20, undefined);
}

export async function startLinuxDaemon(binary: string, env: Record<string, string>, signal?: AbortSignal): Promise<DaemonIdentity> {
  if (signal?.aborted) throw new Stopped();
  const log = daemonLog();
  mkdirSync(dirname(log), { recursive: true });
  mkdirSync(dirname(defaultSocket()), { recursive: true });
  const fd = openSync(log, "a", 0o600);
  let exited: number | undefined;
  let failed: Error | undefined;
  let child: ChildProcess;
  try {
    child = spawn(binary, ["serve", "--socket", defaultSocket()], { detached: true, stdio: ["ignore", fd, fd], env });
    child.on("error", (error) => (failed = error));
    child.on("exit", (code, killed) => (exited = code ?? (killed === null ? 1 : -1)));
    child.unref();
  } finally {
    closeSync(fd);
  }
  const abandon = async () => {
    if (exited !== undefined || failed !== undefined || child.pid === undefined) return;
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {}
    }
    await reaped(() => exited !== undefined);
  };
  try {
    return await readyChild(child, binary, env, log, () => (failed === undefined ? undefined : `couldn't start ${binary} serve: ${failed.message}`), () => exited, signal);
  } catch (error) {
    await abandon();
    throw error;
  }
}

export async function readyChild(
  child: { pid?: number | undefined },
  binary: string,
  env: Record<string, string>,
  log: string | undefined,
  spawnFailure: () => string | undefined,
  exitStatus: () => number | undefined,
  signal?: AbortSignal,
): Promise<DaemonIdentity> {
  const deadline = performance.now() + daemonTiming.startTimeoutMs;
  while (performance.now() < deadline) {
    if (signal?.aborted) throw new Stopped();
    const failure = spawnFailure();
    if (failure !== undefined) throw new DaemonFailure(failure, "daemon_start_failed");
    if (daemonTools.probe(defaultSocket()).state === "present" && child.pid !== undefined) {
      const found = daemonTools.identify(defaultSocket());
      if (found === undefined || !descendsFrom(found.pid, child.pid)) {
        throw new DaemonFailure(`another process${found === undefined ? "" : ` (pid ${found.pid})`} is listening on ${defaultSocket()} instead of the service ardia started; a cua-driver started outside ardia while ardia starts one isn't supported`, "daemon_mismatch");
      }
      if (daemonMatches(found, binary, env)) return found;
      throw new DaemonFailure(`the service that started on ${defaultSocket()} (pid ${found.pid}) doesn't serve this route's display`, "daemon_mismatch");
    }
    const status = exitStatus();
    if (status !== undefined) {
      const why = log === undefined ? "" : lastLogLine(log);
      throw new DaemonFailure(`cua-driver serve exited (${status})${why === "" ? "" : `: ${why}`}`, "daemon_start_failed");
    }
    await pause(POLL_MS, signal);
  }
  if (signal?.aborted) throw new Stopped();
  throw new DaemonFailure(`Cua Driver's background service didn't start within ${Math.ceil(daemonTiming.startTimeoutMs / 1000)} s${log === undefined ? "" : ` (its log: ${log})`}`, "daemon_timeout");
}

export async function stopIdentified(binary: string, env: Record<string, string>, pid: number): Promise<boolean> {
  let stopped;
  try {
    stopped = await runTool([binary, "stop", "--expected-pid", String(pid), "--socket", defaultSocket()], STATUS_TIMEOUT_S, env);
  } catch {
    return false;
  }
  if (stopped.code !== 0) return false;
  const deadline = performance.now() + daemonTiming.stopTimeoutMs;
  while (performance.now() < deadline) {
    if (daemonTools.probe(defaultSocket()).state === "absent") return true;
    await pause(POLL_MS, undefined);
  }
  return false;
}

export type Settled = { outcome: "none" | "stopped" } | { outcome: "kept"; found: DaemonIdentity };

export async function settleLinuxDaemon(binary: string, env: Record<string, string>): Promise<Settled> {
  const probe = daemonTools.probe(defaultSocket());
  if (probe.state === "absent") return { outcome: "none" };
  if (probe.state === "ambiguous") throw unreachable(probe.why);
  const found = daemonTools.identify(defaultSocket());
  if (found === undefined) {
    throw new Refused(`a cua-driver service ardia can't identify is listening on ${defaultSocket()}, so ardia won't use or stop it; stop it yourself and run the command again`, "daemon_mismatch");
  }
  if (daemonMatches(found, binary, env)) return { outcome: "kept", found };
  if (found.uid !== uid()) throw new Refused(`another user's process (pid ${found.pid}) is listening on ${defaultSocket()}`, "daemon_mismatch");
  if (await stopIdentified(binary, env, found.pid)) return { outcome: "stopped" };
  throw new Refused(`the cua-driver service on ${defaultSocket()} (pid ${found.pid}) doesn't match this route and didn't stop; stop it (kill ${found.pid}) and run the command again`, "daemon_mismatch");
}

export type GrantReport = { running: false } | { running: true; grants: Grants } | undefined;

export async function readGrants(binary: string, signal?: AbortSignal, env: Record<string, string> = driverEnv()): Promise<GrantReport> {
  let result;
  try {
    result = await runTool([binary, "permissions", "status", "--json"], STATUS_TIMEOUT_S, env, signal);
  } catch (error) {
    if (error instanceof RunCancelled) throw new Stopped();
    return undefined;
  }
  if (result.code !== 0) return undefined;
  let payload: unknown;
  try {
    payload = JSON.parse(result.stdout);
  } catch {
    return undefined;
  }
  const report = grantsOf(payload);
  if (report === undefined) return undefined;
  return report.running && report.grants !== undefined ? { running: true, grants: report.grants } : { running: false };
}
