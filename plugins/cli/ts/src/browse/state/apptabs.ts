import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { peerUid } from "../../libc.ts";
import { LINUX, uid } from "../../paths.ts";
import { Cancelled, currentSignal, sleep, untilCancelled } from "../cdp/cancel.ts";
import { BrowseError } from "../daemon-errors.ts";
import { announcePath, type Caller, PROTOCOL, SOCKET_FILE, wire } from "../daemon/announce.ts";
import type { Endpoint } from "../endpoint.ts";
import { record } from "./records.ts";
import { monotonic } from "./wait.ts";

export const APP_TAB = /^tab-[A-Za-z0-9_-]{1,80}$/u;
export const WINDOWS_TIMEOUT = 3.0;
export const APP_TAB_WAIT = 1.5;
export const APP_TAB_POLL = 0.15;
const SUN_PATH_MAX = LINUX ? 107 : 104;
const MAX_LINE = 4 * 1024 * 1024;
const POOL_IDLE_MS = 500;
const MAX_INFLIGHT = 4;
const POOL_CONNS = 2;
const QUICK_CONTROL = new Set(["windows", "methods"]);
const POOLABLE_CONTROL = new Set([
  "windows",
  "methods",
  "tabs.diagnostics",
  "devtools.styles",
  "devtools.issues",
  "devtools.causeChainFunction",
]);
const IDEMPOTENT_CONTROL = new Set([
  "windows",
  "methods",
  "devtools.styles",
  "devtools.causeChainFunction",
]);

type PendingCall = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanup: () => void;
};

class ControlConn {
  readonly socket: net.Socket;
  private buffer: Buffer = Buffer.alloc(0);
  private connected = false;
  private greeted = false;
  private closed = false;
  private nextId = 2;
  private reserved = 0;
  private readonly serverPending = new Set<number>();
  private readonly pending = new Map<number, PendingCall>();
  private readonly waitingHello: { resolve: () => void; reject: (error: Error) => void }[] = [];
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private held = false;
  private retired = false;
  private socketGone = false;

  constructor(
    readonly key: string,
    readonly file: string,
    readonly dev: number,
    readonly ino: number,
    private readonly caller: Caller | null,
    private readonly onClose: () => void,
    private readonly onSlot: () => void = () => {},
    private readonly onSocketClosed: () => void = () => {},
  ) {
    this.socket = net.connect(file);
    this.socket.on("error", (error) => this.failAll(this.connected ? new ControlRefused("unreachable", error.message) : new NotConnected(error.message)));
    this.socket.on("end", () => this.failAll(new ControlRefused("unreachable", "the control socket closed")));
    this.socket.on("close", () => {
      this.failAll(new ControlRefused("unreachable", "the control socket closed"));
      if (this.socketGone) return;
      this.socketGone = true;
      this.onSocketClosed();
    });
    this.socket.once("connect", () => {
      this.connected = true;
      const fd = (this.socket as unknown as { _handle?: { fd?: unknown } })._handle?.fd;
      let peer: number | null = null;
      try {
        peer = typeof fd === "number" ? peerUid(fd) : null;
      } catch {}
      if (peer !== uid()) {
        this.failAll(new ControlRefused("unreachable", "the control socket is served by another user"));
        return;
      }
      const hello: Record<string, unknown> = { protocol: PROTOCOL };
      if (this.caller !== null) hello["caller"] = wire(this.caller);
      this.socket.write(`${JSON.stringify({ id: 1, method: "hello", params: hello })}\n`);
    });
    this.socket.on("data", (chunk: Buffer) => this.onData(chunk));
  }

  get alive(): boolean {
    return !this.closed && !this.retired && !this.socket.destroyed;
  }

  get socketClosed(): boolean {
    return this.socketGone;
  }

  private retire(): void {
    if (this.retired || this.closed) return;
    this.retired = true;
    this.onClose();
  }

  tryReserve(): boolean {
    if (!this.alive || this.reserved + this.serverPending.size >= MAX_INFLIGHT) return false;
    this.reserved += 1;
    this.bumpRef();
    return true;
  }

  get wasGreeted(): boolean {
    return this.greeted;
  }

  hold(): void {
    this.held = true;
    this.bumpRef();
  }

  private bumpRef(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.retired && this.reserved === 0 && this.pending.size === 0 && this.waitingHello.length === 0) {
      this.destroy();
      return;
    }
    if (!this.retired && !this.closed) this.onSlot();
    if (this.reserved === 0 && this.pending.size === 0 && this.waitingHello.length === 0) {
      this.socket.unref();
      if (this.held) return;
      this.idleTimer = setTimeout(() => this.destroy(), POOL_IDLE_MS);
      this.idleTimer.unref();
    } else {
      this.socket.ref();
    }
  }

  private onData(chunk: Buffer): void {
    if (this.closed) return;
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    for (let at = this.buffer.indexOf(0x0a); at >= 0; at = this.buffer.indexOf(0x0a)) {
      if (at > MAX_LINE) {
        this.failAll(new ControlRefused("too_long", "the control socket's answer is too long"));
        return;
      }
      const line = this.buffer.subarray(0, at).toString("utf8");
      this.buffer = this.buffer.subarray(at + 1);
      let reply: Record<string, unknown>;
      try {
        reply = record(JSON.parse(line));
      } catch {
        this.failAll(new ControlRefused("bad_reply", "the control socket's answer isn't JSON"));
        return;
      }
      const failed = record(reply["error"]);
      if (reply["id"] === null && reply["error"] !== undefined) {
        this.failAll(new ControlRefused("refused", String(failed["message"] || "Ardia turned this program away")));
        return;
      }
      if (reply["id"] === 1 && !this.greeted) {
        if (reply["error"] !== undefined || record(reply["result"])["app"] !== "Ardia") {
          this.failAll(new ControlRefused("unreachable", "something other than Ardia answers on the control socket"));
          return;
        }
        this.greeted = true;
        const waiters = this.waitingHello.splice(0);
        for (const waiter of waiters) waiter.resolve();
        this.bumpRef();
      } else if (this.greeted && typeof reply["id"] === "number") {
        this.serverPending.delete(reply["id"]);
        const call = this.pending.get(reply["id"]);
        if (call === undefined) continue;
        this.pending.delete(reply["id"]);
        clearTimeout(call.timer);
        call.cleanup();
        this.bumpRef();
        if (reply["error"] !== undefined) {
          const code = String(failed["code"] || "failed");
          const message = String(failed["message"] || "failed");
          call.reject(code === "unknown_method" ? new MethodUnknown(message) : new ControlRefused(code === "not_connected" ? "failed" : code, message));
        } else {
          call.resolve(reply["result"] ?? null);
        }
      }
    }
    if (!this.closed && this.buffer.length > MAX_LINE) {
      this.failAll(new ControlRefused("too_long", "the control socket's answer is too long"));
    }
  }

  private failAll(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.reserved = 0;
    this.serverPending.clear();
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    this.onClose();
    this.socket.destroy();
    const waiters = this.waitingHello.splice(0);
    for (const waiter of waiters) waiter.reject(error);
    const calls = [...this.pending.values()];
    this.pending.clear();
    for (const call of calls) {
      clearTimeout(call.timer);
      call.cleanup();
      call.reject(error);
    }
  }

  destroy(): void {
    if (this.closed) return;
    this.failAll(new ControlRefused("unreachable", "the control socket closed"));
  }

  private awaitGreeting(timeoutMs: number, signal: AbortSignal | null, method: string): Promise<void> {
    if (this.greeted) return Promise.resolve();
    if (this.closed) return Promise.reject(new ControlRefused("unreachable", "the control socket closed"));
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = (error: Error | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        const at = this.waitingHello.indexOf(entry);
        if (at >= 0) this.waitingHello.splice(at, 1);
        this.bumpRef();
        if (error) reject(error);
        else resolve();
      };
      const onAbort = () => {
        done(new Cancelled());
        if (this.reserved === 0 && this.pending.size === 0 && this.waitingHello.length === 0) this.destroy();
      };
      const timer = setTimeout(() => {
        done(new ControlRefused("timeout", `the control socket didn't answer ${method} in time`));
        if (this.reserved === 0 && this.pending.size === 0 && this.waitingHello.length === 0) this.destroy();
      }, timeoutMs);
      const entry = { resolve: () => done(null), reject: (error: Error) => done(error) };
      this.waitingHello.push(entry);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.bumpRef();
    });
  }

  async request(
    method: string,
    params: Record<string, unknown> | null,
    timeout: number,
    signal: AbortSignal | null,
    alreadyReserved = false,
    deadline = performance.now() + timeout * 1000,
  ): Promise<unknown> {
    let held = alreadyReserved;
    if (!held) {
      this.reserved += 1;
      held = true;
      this.bumpRef();
    }
    const releaseReserved = () => {
      if (held) {
        held = false;
        if (this.reserved > 0) this.reserved -= 1;
      }
    };
    try {
      const helloLeft = deadline - performance.now();
      if (helloLeft <= 0) throw new ControlRefused("timeout", `the control socket didn't answer ${method} in time`);
      await this.awaitGreeting(helloLeft, signal, method);
      if (signal?.aborted) throw new Cancelled();
      if (this.closed) throw new ControlRefused("unreachable", "the control socket closed");
      if (deadline <= performance.now()) throw new ControlRefused("timeout", `the control socket didn't answer ${method} in time`);
    } catch (error) {
      releaseReserved();
      if (!this.closed && this.reserved === 0 && this.pending.size === 0 && this.waitingHello.length === 0) this.destroy();
      else if (!this.closed) this.bumpRef();
      throw error;
    }
    const id = this.nextId++;
    const left = Math.max(1, deadline - performance.now());
    this.serverPending.add(id);
    releaseReserved();
    return new Promise<unknown>((resolve, reject) => {
      const onAbort = () => {
        if (!this.pending.delete(id)) return;
        clearTimeout(timer);
        if (this.reserved === 0 && this.pending.size === 0 && this.waitingHello.length === 0) this.destroy();
        else this.bumpRef();
        reject(new Cancelled());
      };
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        signal?.removeEventListener("abort", onAbort);
        this.retire();
        if (this.reserved === 0 && this.pending.size === 0 && this.waitingHello.length === 0) this.destroy();
        else this.bumpRef();
        reject(new ControlRefused("timeout", `the control socket didn't answer ${method} in time`));
      }, left);
      const cleanup = () => signal?.removeEventListener("abort", onAbort);
      this.pending.set(id, { resolve, reject, timer, cleanup });
      signal?.addEventListener("abort", onAbort, { once: true });
      this.bumpRef();
      const body: Record<string, unknown> = { id, method };
      if (params !== null) body["params"] = params;
      this.socket.write(`${JSON.stringify(body)}\n`);
    });
  }
}

const controlPool = new Map<string, ControlConn[]>();
const poolWaiters = new Map<string, Set<() => void>>();
const retiredPool = new Map<ControlConn, string>();

function retiredIn(pooled: string): number {
  let count = 0;
  for (const key of retiredPool.values()) if (key === pooled) count += 1;
  return count;
}

let poolWakeListener: ((pooled: string) => void) | null = null;

export function onPoolWake(listener: ((pooled: string) => void) | null): void {
  poolWakeListener = listener;
}

function wakePool(key: string): void {
  const waiters = poolWaiters.get(key);
  if (waiters === undefined || waiters.size === 0) return;
  poolWakeListener?.(key);
  for (const wake of [...waiters]) wake();
}

function waitForPoolSlot(key: string, deadline: number, signal: AbortSignal | null, method: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let waiters = poolWaiters.get(key);
    if (waiters === undefined) {
      waiters = new Set();
      poolWaiters.set(key, waiters);
    }
    const set = waiters;
    const finish = (error: Error | null) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      set.delete(wake);
      if (set.size === 0 && poolWaiters.get(key) === set) poolWaiters.delete(key);
      if (error === null) resolve();
      else reject(error);
    };
    const wake = () => finish(null);
    const onAbort = () => finish(new Cancelled());
    const timer = setTimeout(() => finish(new ControlRefused("timeout", `the control socket didn't answer ${method} in time`)), Math.max(1, deadline - performance.now()));
    set.add(wake);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
const heldGrants = new Map<string, ControlConn>();

export function resetControlPool(): void {
  const conns = [...controlPool.values()].flat().concat([...retiredPool.keys()]);
  controlPool.clear();
  retiredPool.clear();
  for (const conn of conns) conn.destroy();
  releaseControlGrants();
}

export function releaseControlGrants(): void {
  const conns = [...heldGrants.values()];
  heldGrants.clear();
  for (const conn of conns) conn.destroy();
}

function controlKey(file: string, caller: Caller | null): string {
  return `${file}\0${caller === null ? "" : JSON.stringify(wire(caller))}`;
}

function poolKey(file: string, caller: Caller | null, method: string): string {
  return `${controlKey(file, caller)}\0${QUICK_CONTROL.has(method) ? "quick" : "devtools"}`;
}

function grantKey(file: string, caller: Caller | null, method: string): string {
  return `${controlKey(file, caller)}\0${method}`;
}

export function heldControlGrant(file: string, caller: Caller | null, method: string): boolean {
  return heldGrants.get(grantKey(file, caller, method))?.alive === true;
}

export function releaseControlGrant(file: string, caller: Caller | null, method: string): void {
  const key = grantKey(file, caller, method);
  const conn = heldGrants.get(key);
  if (conn === undefined) return;
  heldGrants.delete(key);
  conn.destroy();
}

export async function controlGrant(
  file: string,
  caller: Caller | null,
  method: string,
  params: Record<string, unknown> | null,
  timeout: number,
  signal: AbortSignal | null = currentSignal(),
): Promise<unknown> {
  if (signal?.aborted) throw new Cancelled();
  const stat = socketStat(file);
  if (stat === "missing") throw new NotConnected("the control socket isn't there");
  if (stat === "unsafe") throw new ControlRefused("unsafe", "the control socket isn't a socket the user owns");
  const key = grantKey(file, caller, method);
  const conn: ControlConn = new ControlConn(key, file, stat.dev, stat.ino, caller, () => {
    if (heldGrants.get(key) === conn) heldGrants.delete(key);
  });
  let result: unknown;
  try {
    result = await conn.request(method, params, timeout, signal, conn.tryReserve());
  } catch (error) {
    conn.destroy();
    throw error;
  }
  const previous = heldGrants.get(key);
  if (conn.alive) {
    conn.hold();
    heldGrants.set(key, conn);
  } else if (previous !== undefined) {
    heldGrants.delete(key);
  }
  if (previous !== undefined && previous !== conn) previous.destroy();
  return result;
}

function socketStat(file: string): { dev: number; ino: number } | "missing" | "unsafe" {
  if (Buffer.byteLength(file) > SUN_PATH_MAX) return "missing";
  try {
    const info = fs.lstatSync(file);
    return info.isSocket() && info.uid === uid() ? { dev: info.dev, ino: info.ino } : "unsafe";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" || code === "EACCES" || code === "EPERM" ? "missing" : "unsafe";
  }
}

export type AppTabState = {
  readonly endpoint: Endpoint | null;
  readonly caller: Caller | null;
  readonly dataDir: string | null;
  readonly targetInfos: ReadonlyMap<string, Record<string, unknown>>;
  readonly appTabs: Map<string, string>;
  readonly appGenerations: Map<string, unknown>;
  refreshTargets?(): Promise<unknown>;
  noteAppTabs?(paired: ReadonlyMap<string, string>, present?: ReadonlySet<string> | null): void;
};

export type AppRow = Record<string, unknown> & { id: string };
export type Found = {
  target?: string;
  url?: unknown;
  title?: unknown;
  generation?: unknown;
  error?: string;
  code?: string;
  asleep?: boolean;
  candidates?: unknown[];
};

export class ControlRefused extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export class NotConnected extends ControlRefused {
  constructor(message: string) {
    super("not_connected", message);
  }
}

export class MethodUnknown extends ControlRefused {
  constructor(message: string) {
    super("unknown_method", message);
  }
}

export function controlSocket(state: AppTabState): string | null {
  const found = state.endpoint;
  const source = found?.source;
  if (typeof source !== "string") return null;
  if (found?.explicit === false) return announcePath(source);
  const root = state.dataDir ? state.dataDir.replace(/^~(?=\/|$)/u, process.env["HOME"] ?? "~") : null;
  if (root === null || !(source.startsWith("--port") || source.startsWith("ARDIA_PORT"))) return null;
  return path.join(root, SOCKET_FILE);
}

export function socketProblem(file: string): "missing" | "unsafe" | null {
  const stat = socketStat(file);
  return typeof stat === "string" ? stat : null;
}

export async function controlCall(
  file: string,
  caller: Caller | null,
  method: string,
  params: Record<string, unknown> | null,
  timeout: number,
  signal: AbortSignal | null = currentSignal(),
): Promise<unknown> {
  if (signal?.aborted) throw new Cancelled();
  const stat = socketStat(file);
  if (stat === "missing") throw new NotConnected("the control socket isn't there");
  if (stat === "unsafe") throw new ControlRefused("unsafe", "the control socket isn't a socket the user owns");
  const key = controlKey(file, caller);
  const poolable = POOLABLE_CONTROL.has(method) && !(method === "tabs.diagnostics" && params?.["clear"]);
  const pooled = poolKey(file, caller, method);
  const deadline = performance.now() + timeout * 1000;
  type Opened = { conn: ControlConn; reused: boolean; dedicated: boolean; reserved: boolean };
  const tryOpen = (freshStat: { dev: number; ino: number }): Opened | null => {
    if (!poolable) {
      const dedicated = new ControlConn(key, file, freshStat.dev, freshStat.ino, caller, () => {});
      return { conn: dedicated, reused: false, dedicated: true, reserved: dedicated.tryReserve() };
    }
    const listed = controlPool.get(pooled) ?? [];
    const live: ControlConn[] = [];
    for (const conn of listed) {
      if (conn.alive && conn.dev === freshStat.dev && conn.ino === freshStat.ino) live.push(conn);
      else conn.destroy();
    }
    controlPool.set(pooled, live);
    for (const conn of live) if (conn.tryReserve()) return { conn, reused: true, dedicated: false, reserved: true };
    if (live.length + retiredIn(pooled) >= POOL_CONNS) return null;
    const created: ControlConn = new ControlConn(
      key,
      file,
      freshStat.dev,
      freshStat.ino,
      caller,
      () => {
        if (!created.socketClosed) retiredPool.set(created, pooled);
        const conns = controlPool.get(pooled);
        if (conns !== undefined) {
          const at = conns.indexOf(created);
          if (at >= 0) conns.splice(at, 1);
          if (conns.length === 0) controlPool.delete(pooled);
        }
      },
      () => wakePool(pooled),
      () => {
        retiredPool.delete(created);
        wakePool(pooled);
      },
    );
    live.push(created);
    return { conn: created, reused: false, dedicated: false, reserved: created.tryReserve() };
  };
  const openConn = async (freshStat: { dev: number; ino: number }): Promise<Opened> => {
    for (;;) {
      if (signal?.aborted) throw new Cancelled();
      if (deadline <= performance.now()) throw new ControlRefused("timeout", `the control socket didn't answer ${method} in time`);
      const opened = tryOpen(freshStat);
      if (opened !== null) return opened;
      await waitForPoolSlot(pooled, deadline, signal, method);
    }
  };
  const { conn, reused, dedicated, reserved } = await openConn(stat);
  try {
    return await conn.request(method, params, timeout, signal, reserved, deadline);
  } catch (error) {
    if (reused && conn.wasGreeted && IDEMPOTENT_CONTROL.has(method) && error instanceof ControlRefused && error.code === "unreachable" && !signal?.aborted) {
      if (deadline <= performance.now()) throw new ControlRefused("timeout", `the control socket didn't answer ${method} in time`);
      const freshStat = socketStat(file);
      if (typeof freshStat === "string") throw error;
      if (deadline <= performance.now()) throw new ControlRefused("timeout", `the control socket didn't answer ${method} in time`);
      const next = await openConn(freshStat);
      try {
        return await next.conn.request(method, params, timeout, signal, next.reserved, deadline);
      } finally {
        if (next.dedicated) next.conn.destroy();
      }
    }
    throw error;
  } finally {
    if (dedicated) conn.destroy();
  }
}

export async function appCall(
  state: AppTabState,
  method: string,
  params: Record<string, unknown> | null,
  timeout = WINDOWS_TIMEOUT,
  signal: AbortSignal | null = currentSignal(),
): Promise<unknown> {
  const file = controlSocket(state);
  if (file === null) throw new ControlRefused("unreachable", "this connection has no control socket");
  return controlCall(file, state.caller, method, params, timeout, signal);
}

export async function appWindows(state: AppTabState, timeout = WINDOWS_TIMEOUT * 2): Promise<unknown[] | null> {
  const file = controlSocket(state);
  if (file === null) return null;
  let windows: unknown;
  try {
    windows = await controlCall(file, state.caller, "windows", null, timeout);
  } catch (error) {
    if (error instanceof ControlRefused) return null;
    throw error;
  }
  return Array.isArray(windows) ? windows : null;
}

export function appTabRows(windows: unknown[] | null): AppRow[] {
  const rows: AppRow[] = [];
  for (const window of windows ?? []) {
    const tabs = record(window)["tabs"];
    for (const tab of Array.isArray(tabs) ? tabs : []) {
      const row = record(tab);
      if (row["id"]) rows.push(row as AppRow);
    }
  }
  return rows;
}

export function reportsTargets(rows: AppRow[]): boolean {
  return rows.some((row) => Object.hasOwn(row, "targetId"));
}

export function pairByTarget(rows: AppRow[], targetInfos: ReadonlyMap<string, unknown>): Map<string, { app: string; generation: unknown }> {
  const paired = new Map<string, { app: string; generation: unknown }>();
  for (const row of rows) {
    const target = row["targetId"];
    if (typeof target === "string" && targetInfos.has(target)) paired.set(target, { app: row.id, generation: row["pageGeneration"] ?? null });
  }
  return paired;
}

export async function whereAppHas(state: AppTabState, targetId: string): Promise<string | null> {
  const windows = await appWindows(state);
  if (windows === null) return null;
  const rows = appTabRows(windows);
  if (!reportsTargets(rows)) return null;
  const row = rows.find((candidate) => candidate["targetId"] === targetId);
  if (row === undefined) {
    return "`ardia windows` lists no tab with that page: Ardia closed it, unloaded it, or keeps it in a private window or one of its own";
  }
  return `Ardia has it open as ${row.id} at ${row["url"] || "no address yet"}`;
}

export async function appTabMap(state: AppTabState, timeout = WINDOWS_TIMEOUT * 2): Promise<Map<string, string>> {
  const windows = await appWindows(state, timeout);
  if (windows === null) return new Map();
  const rows = appTabRows(windows);
  const paired = pairByTarget(rows, state.targetInfos);
  for (const [target, entry] of paired) {
    state.appTabs.set(target, entry.app);
    state.appGenerations.set(target, entry.generation);
  }
  const apps = new Map([...paired].map(([target, entry]) => [target, entry.app]));
  state.noteAppTabs?.(apps, new Set(rows.map((row) => row.id)));
  return apps;
}

function isErrorPageUrl(url: unknown): boolean {
  return typeof url === "string" && /^chrome-error:\/\//iu.test(url);
}

function isWebTargetUrl(url: string): boolean {
  return url === "" || url === "about:blank" || /^(?:https?|file|data):/iu.test(url);
}

function findWorkspaceTab(nodes: unknown, appTab: string): Record<string, unknown> | null {
  if (!Array.isArray(nodes)) return null;
  for (const item of nodes) {
    const entry = record(item);
    if (entry["type"] === "tab" && entry["id"] === appTab) return entry;
    if (Array.isArray(entry["items"])) {
      const nested = findWorkspaceTab(entry["items"], appTab);
      if (nested !== null) return nested;
    }
  }
  return null;
}

async function appTabAsleep(state: AppTabState, appTab: string, row: AppRow): Promise<boolean | null> {
  if (typeof row["asleep"] === "boolean") return row["asleep"];
  const file = controlSocket(state);
  if (file === null) return null;
  let workspace: unknown;
  try {
    workspace = await controlCall(file, state.caller, "workspace", null, WINDOWS_TIMEOUT);
  } catch (error) {
    if (error instanceof ControlRefused) return null;
    throw error;
  }
  const windows = record(workspace)["windows"];
  if (!Array.isArray(windows)) return null;
  for (const win of windows) {
    const spaces = record(win)["spaces"];
    if (!Array.isArray(spaces)) continue;
    for (const space of spaces) {
      const section = record(space);
      for (const key of ["topApps", "pinned", "tabs"]) {
        const found = findWorkspaceTab(section[key], appTab);
        if (found !== null) return typeof found["asleep"] === "boolean" ? found["asleep"] : null;
      }
    }
  }
  return null;
}

function openedAppTab(reply: unknown): string | null {
  const results = record(reply)["results"];
  const first = Array.isArray(results) ? record(results[0]) : {};
  const tabs = first["tabs"];
  return Array.isArray(tabs) && typeof tabs[0] === "string" && tabs[0] ? tabs[0] : null;
}

export async function openProfileTab(state: AppTabState, profile: string): Promise<string> {
  let reply: unknown;
  const opening = appCall(state, "apply", { ops: [{ op: "open", urls: ["about:blank"], profile, activate: false }] }, WINDOWS_TIMEOUT * 2, null);
  try {
    reply = await untilCancelled(opening);
  } catch (error) {
    if (error instanceof Cancelled) {
      opening.then(
        (late) => {
          const appTabId = openedAppTab(late);
          if (appTabId !== null) void closeAppTab(state, appTabId);
        },
        () => {},
      );
    }
    if (error instanceof ControlRefused) {
      if (error.code === "unreachable" || error.code === "not_connected") {
        throw new BrowseError("--profile needs a running Ardia with control enabled (not available over plain --port/--ws)", null, "policy_refused");
      }
      if (error.code === "unknown_method") {
        throw new BrowseError("This Ardia doesn't support opening tabs by profile yet; update Ardia", null, "ardia_too_old");
      }
      throw new BrowseError(error.message, null, error.code === "refused" ? "policy_refused" : "not_found");
    }
    throw error;
  }
  const appTabId = openedAppTab(reply);
  if (appTabId === null) throw new BrowseError(`Ardia didn't return a tab id when opening in profile ${profile}`, null, "failed");
  await appCall(state, "apply", { ops: [{ op: "tab.wake", tabs: [appTabId] }] }, WINDOWS_TIMEOUT).catch(() => null);
  return appTabId;
}

export async function closeAppTab(state: AppTabState, appTabId: string): Promise<void> {
  await appCall(state, "apply", { ops: [{ op: "tab.close", tabs: [appTabId] }] }, WINDOWS_TIMEOUT, null).catch(() => null);
}

export async function appTabTarget(state: AppTabState, appTab: string, options: { waitSeconds?: number; pollSeconds?: number } = {}): Promise<Found> {
  const waitSeconds = options.waitSeconds ?? APP_TAB_WAIT;
  const pollSeconds = options.pollSeconds ?? APP_TAB_POLL;
  const deadline = monotonic() + Math.max(0, waitSeconds);
  for (;;) {
    const windows = await appWindows(state);
    if (windows === null) {
      return { error: `Couldn't read Ardia's tab list to look up ${appTab}; use the [tN] ids \`ardia browse tab list\` prints`, code: "tab_not_found" };
    }
    const rows = appTabRows(windows);
    const tab = rows.find((row) => row.id === appTab);
    if (tab === undefined) return { error: `Ardia has no tab ${appTab} (\`ardia windows\` lists them; private windows are left out)`, code: "tab_not_found" };
    if (!reportsTargets(rows)) {
      return {
        error: `This Ardia doesn't say which page belongs to ${appTab} (an update adds it); use the [tN] ids \`ardia browse tab list\` prints`,
        code: "tab_not_found",
      };
    }
    const url = typeof tab["url"] === "string" ? tab["url"] : "";
    if (isErrorPageUrl(url)) {
      return {
        error: `${appTab} failed to load (${url}), so there's no web page to drive; check the URL or reload it`,
        code: "navigation_failed",
      };
    }
    const target = tab["targetId"];
    if (typeof target === "string" && target) {
      if (!state.targetInfos.has(target) && state.refreshTargets) await state.refreshTargets();
      if (state.targetInfos.has(target)) {
        state.appTabs.set(target, appTab);
        state.appGenerations.set(target, tab["pageGeneration"] ?? null);
        state.noteAppTabs?.(new Map([[target, appTab]]));
        return { target, url: tab["url"] ?? null, title: tab["title"] ?? null, generation: tab["pageGeneration"] ?? null };
      }
      const remaining = deadline - monotonic();
      if (remaining > 0 && isWebTargetUrl(url)) {
        await sleep(Math.min(pollSeconds, remaining));
        if (state.refreshTargets) await state.refreshTargets();
        continue;
      }
      return { error: `${appTab}'s page isn't one the ardia command can drive (an Ardia page, or not a web page)`, code: "tab_not_found" };
    }
    const asleep = await appTabAsleep(state, appTab, tab);
    if (asleep === true) {
      return {
        error:
          `${appTab} is open in Ardia but its page is asleep (Ardia keeps background tabs asleep until they're shown), ` +
          `so there's nothing to drive yet; wake it with \`ardia tabs wake ${appTab}\`, click it in Ardia, or \`ardia browse open <url>\` for a copy`,
        code: "tab_asleep",
        asleep: true,
      };
    }
    const remaining = deadline - monotonic();
    if (remaining > 0) {
      await sleep(Math.min(pollSeconds, remaining));
      if (state.refreshTargets) await state.refreshTargets();
      continue;
    }
    if (asleep === false || tab["active"] === true) {
      return {
        error:
          `${appTab} is open in Ardia${url ? ` (${url})` : ""} but its page is still loading or hasn't attached a DevTools target yet; ` +
          "try again in a moment, or check if the page failed to load",
        code: "timeout",
      };
    }
    return {
      error:
        `${appTab} is open in Ardia but its page hasn't attached a DevTools target, and this Ardia doesn't say whether it's asleep ` +
        `(Ardia keeps background tabs asleep until they're shown); wake it with \`ardia tabs wake ${appTab}\`, click it in Ardia, ` +
        "or `ardia browse open <url>` for a copy",
      code: "timeout",
    };
  }
}

export function appTabError(found: Found, appTab: string): BrowseError {
  return new BrowseError(found.error ?? "", { appTabId: appTab, candidates: found.candidates ?? [] }, found.code ?? "tab_not_found");
}
