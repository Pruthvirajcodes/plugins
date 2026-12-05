import { statSync } from "node:fs";
import { claim as claimTab, release as releaseTab } from "../daemon/claims.ts";
import type { CommandLock } from "../daemon/lock.ts";
import type { Ctx } from "../commands/ctx.ts";
import type { Page } from "../state/page.ts";
import type { Listener, State } from "../state/state.ts";
import type { Recording } from "./record.ts";
import type { Stream } from "./stream.ts";

export type Route = { pattern: string; abort: boolean; body: string | null; types: Set<string> | null; status: number; contentType: string | null };
export type Credentials = { username: string; password: string; origin: string | null };
export type Har = { target: string; since: number; mode: string; seen: Set<string> };
export type Tracing = { events: unknown[]; done: Promise<void>; finish: () => void; target: string; dropped: number; listener: Listener };

type ShotStat = { size: bigint; mtimeNs: bigint; ctimeNs: bigint; ino: bigint };

export type ShotBuffer = { bytes: Uint8Array; mimeType: string; stat: ShotStat };

function readShotStat(file: string): ShotStat | null {
  try {
    const st = statSync(file, { bigint: true });
    return { size: st.size, mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs, ino: st.ino };
  } catch {
    return null;
  }
}

function sameShotStat(a: ShotStat, b: ShotStat | null): boolean {
  if (b === null) return false;
  return a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && a.ino === b.ino;
}

export type CaptureState = {
  routes: Route[];
  router: Listener | null;
  har: Har | null;
  tracing: Tracing | null;
  recording: Recording | null;
  stream: Stream | null;
  lastShots: Map<string, Uint8Array>;
  shotBuffers: Map<string, ShotBuffer>;
  shotBufferBytes: number;
};

const MAX_SHOT_BUFFERS = 8;
const MAX_SHOT_BUFFER_ENTRY = 1_500_000;
const MAX_SHOT_BUFFER_TOTAL = 12 * 1024 * 1024;
const STORES = new WeakMap<State, CaptureState>();
const LOCKS = new WeakMap<State, CommandLock>();

export function captureOf(state: State): CaptureState {
  let store = STORES.get(state);
  if (store === undefined) {
    store = { routes: [], router: null, har: null, tracing: null, recording: null, stream: null, lastShots: new Map(), shotBuffers: new Map(), shotBufferBytes: 0 };
    STORES.set(state, store);
  }
  return store;
}

export function rememberShotBytes(state: State, file: string, bytes: Uint8Array, fmt: string): void {
  const store = captureOf(state);
  const existing = store.shotBuffers.get(file);
  if (existing !== undefined) {
    store.shotBufferBytes -= existing.bytes.byteLength;
    store.shotBuffers.delete(file);
  }
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_SHOT_BUFFER_ENTRY) return;
  const stat = readShotStat(file);
  if (stat === null) return;
  const mimeType = fmt === "jpeg" || fmt === "jpg" ? "image/jpeg" : "image/png";
  store.shotBuffers.set(file, { bytes, mimeType, stat });
  store.shotBufferBytes += bytes.byteLength;
  while (store.shotBuffers.size > MAX_SHOT_BUFFERS || store.shotBufferBytes > MAX_SHOT_BUFFER_TOTAL) {
    const oldest = store.shotBuffers.keys().next().value;
    if (oldest === undefined) break;
    const dropped = store.shotBuffers.get(oldest);
    if (dropped !== undefined) store.shotBufferBytes -= dropped.bytes.byteLength;
    store.shotBuffers.delete(oldest);
  }
}

export function shotBytesOf(state: State, file: string): ShotBuffer | null {
  const store = STORES.get(state);
  if (store === undefined) return null;
  const entry = store.shotBuffers.get(file);
  if (entry === undefined) return null;
  if (!sameShotStat(entry.stat, readShotStat(file))) {
    store.shotBufferBytes -= entry.bytes.byteLength;
    store.shotBuffers.delete(file);
    return null;
  }
  store.shotBuffers.delete(file);
  store.shotBuffers.set(file, entry);
  return entry;
}

export function bindCommandLock(state: State, lock: CommandLock): void {
  LOCKS.set(state, lock);
}

export function commandLockOf(state: State): CommandLock | null {
  return LOCKS.get(state) ?? null;
}

export function credentialsOf(state: State): Credentials | null {
  return (state.credentials as Credentials | null) ?? null;
}

export function claim(ctx: Ctx, page: Page, kind: string): void {
  const config = ctx.state.config;
  if (config.browseFd !== null) claimTab(config.browseFd, config.key, ctx.state.session, page.targetId, kind);
  ctx.state.claims.add(page.targetId, kind);
}

export function releaseClaim(ctx: Ctx, targetId: string, kind: string): void {
  const config = ctx.state.config;
  ctx.state.claims.delete(targetId, kind);
  if (config.browseFd !== null) releaseTab(config.browseFd, config.key, targetId, kind);
}

export async function activate<T>(ctx: Ctx, page: Page, kind: string, enable: () => Promise<T>): Promise<T> {
  const fresh = !ctx.state.claims.has(page.targetId, kind);
  claim(ctx, page, kind);
  try {
    return await enable();
  } catch (error) {
    if (fresh) releaseClaim(ctx, page.targetId, kind);
    throw error;
  }
}

export function removeListener(state: State, listener: Listener | null): void {
  const at = listener === null ? -1 : state.listeners.indexOf(listener);
  if (at >= 0) state.listeners.splice(at, 1);
}

