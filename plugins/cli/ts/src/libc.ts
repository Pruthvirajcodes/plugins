import { realpathSync } from "node:fs";
import { constants } from "node:os";
import { dirname, join } from "node:path";

export const LIBC_FILE = "ardia-libc.so";
export const LIBC_UNAVAILABLE = 252;

export type Name = string | Buffer;

type Native = {
  peerUid(fd: number): number;
  peerPid(fd: number): number;
  interruptsIgnored(): boolean | number;
  openAt(dir: number, name: string, flags: number, mode: number): number;
  connectAt(dir: number, name: string, waitMs: number): number;
  socketInfoAt(dir: number, name: string): number[] | number;
  openFileAt(dir: number, name: string, flags: number, mode: number): number | null;
  mkdirAt(dir: number, name: string, mode: number): number;
  renameAt(dir: number, from: string, to: string): number;
  renamePaths(from: string, to: string, swap: boolean): number;
  unlinkAt(dir: number, name: Name): number;
  sizeAt(dir: number, name: Name): number;
  armWatchdog(dir: number, name: string, dev: bigint, ino: bigint, ms: number, code: number, fireDelay?: number): number;
  disarmWatchdog(): number;
  registerGroup(group: number): number;
  unregisterGroup(group: number): number;
  renameExclusiveAt(fromDir: number, from: string, toDir: number, to: string): number;
  nonBlocking(fd: number): number;
  listAt(dir: number): Buffer[] | number;
  statAt(dir: number, name: Name): [number, number, bigint, bigint, number] | number;
  swapAt(dir: number, first: string, second: string): number;
  removeDirAt(dir: number, name: Name): number;
  lock(fd: number, exclusive: boolean, wait: boolean): number;
  watchLifeline(fd: number): number;
  writeSome(fd: number, bytes: Uint8Array, offset: number, guarded: boolean): number;
  strerror(errno: number): string | number;
  execProgram(path: string, argv: Buffer, env: Buffer): number;
  zoneName(seconds: number): string | number;
  processInfo(pid: number): [number, Buffer, Buffer] | null | number;
  processBasicInfo(pid: number): [number, string, string] | null | number;
  accountHome(name: string): Buffer | null | number;
  confineProcess(): number;
  footprint(pid: number): number;
  pngUnfilter(raw: Buffer, width: number, height: number, channels: number): Buffer | number;
  pngPackRgba(pixels: Buffer, width: number, height: number): Buffer | number;
  pngCompare(a: Buffer, b: Buffer, width: number, height: number, limitSq: number): [number, Buffer] | number;
};


const EXPORTS: readonly (keyof Native)[] = ["peerUid", "peerPid", "interruptsIgnored", "openAt", "connectAt", "socketInfoAt", "openFileAt", "mkdirAt", "renameAt", "renamePaths", "unlinkAt", "sizeAt", "statAt", "armWatchdog", "disarmWatchdog", "registerGroup", "unregisterGroup", "renameExclusiveAt", "removeDirAt", "swapAt", "nonBlocking", "listAt", "lock", "watchLifeline", "writeSome", "strerror", "execProgram", "zoneName", "processInfo", "processBasicInfo", "accountHome", "confineProcess", "footprint", "pngUnfilter", "pngPackRgba", "pngCompare"];
const ERRNO_NAMES = new Map<number, string>(Object.entries(constants.errno).map(([name, value]) => [value, name]));
const EWOULDBLOCK = constants.errno.EWOULDBLOCK ?? constants.errno.EAGAIN;

export class LibcUnavailable extends Error {
  constructor(
    readonly file: string,
    readonly reason: string,
  ) {
    super(`ardia: can't load ${file} (${reason}); reinstall ardia`);
  }
}

let loaded: Native | undefined;
let loadedFile: string | undefined;

export function libcBeside(executable: string = process.execPath): string {
  let real = executable;
  try {
    real = realpathSync(executable);
  } catch {}
  return join(dirname(real), LIBC_FILE);
}

const TRIED = "tried: '";

function bracketed(text: string, open: number): string | undefined {
  let depth = 0;
  for (let at = open; at < text.length; at += 1) {
    if (text[at] === "(") depth += 1;
    else if (text[at] === ")" && --depth === 0) return text.slice(open + 1, at);
  }
  return undefined;
}

export function dlopenReason(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const tried = text.indexOf(TRIED);
  if (tried >= 0) {
    const quote = text.indexOf("' (", tried + TRIED.length);
    const reason = quote < 0 ? undefined : bracketed(text, quote + 2);
    if (reason) return reason;
  }
  const line = text.split("\n").find((part) => part.trim() !== "")?.trim();
  return line || "it didn't load";
}

export function loadLibc(file: string = libcBeside()): void {
  const module = { exports: {} as Record<string, unknown> };
  try {
    process.dlopen(module, file);
  } catch (error) {
    throw new LibcUnavailable(file, dlopenReason(error));
  }
  const missing = EXPORTS.find((name) => typeof module.exports[name] !== "function");
  if (missing !== undefined) throw new LibcUnavailable(file, `it has no ${missing}`);
  loaded = module.exports as unknown as Native;
  loadedFile = file;
}

export function libcFile(): string | undefined {
  return loadedFile;
}

function native(): Native {
  if (loaded === undefined) throw new LibcUnavailable(libcBeside(), "it wasn't loaded");
  return loaded;
}

export function errnoError(errno: number, syscall: string, given?: Name): NodeJS.ErrnoException {
  const name = given === undefined ? undefined : given.toString();
  const code = ERRNO_NAMES.get(errno) ?? `E${errno}`;
  const error: NodeJS.ErrnoException = new Error(`${code}: ${strerror(errno)}, ${syscall}${name === undefined ? "" : ` '${name}'`}`);
  error.errno = -errno;
  error.code = code;
  error.syscall = syscall;
  if (name !== undefined) error.path = name;
  return error;
}

function checked(result: number, syscall: string, name?: Name): number {
  if (result < 0) throw errnoError(-result, syscall, name);
  return result;
}

export function peerPid(socket: number): number {
  return checked(native().peerPid(socket), "getsockopt");
}

export function peerUid(socket: number): number {
  return checked(native().peerUid(socket), "getsockopt");
}

export function interruptsIgnored(): boolean {
  const ignored = native().interruptsIgnored();
  if (typeof ignored === "number") throw errnoError(-ignored, "sigaction");
  return ignored;
}

export function openAt(dir: number, name: string, flags: number, mode = 0o600): number {
  return checked(native().openAt(dir, name, flags, mode), "openat", name);
}

export function connectAt(dir: number, name: string, waitMs: number): number {
  return checked(native().connectAt(dir, name, Math.max(0, Math.min(Math.round(waitMs), 2 ** 31 - 1))), "connect", name);
}

export function socketInfoAt(dir: number, name: string): { mode: number; uid: number } {
  const info = native().socketInfoAt(dir, name);
  if (typeof info === "number") throw errnoError(-info, "fstatat", name);
  return { mode: info[0] as number, uid: info[1] as number };
}

export function openFileAt(dir: number, name: string, flags: number, mode = 0o600): number | null {
  const opened = native().openFileAt(dir, name, flags, mode);
  return opened === null ? null : checked(opened, "openat", name);
}

export function mkdirAt(dir: number, name: string, mode: number): void {
  checked(native().mkdirAt(dir, name, mode), "mkdirat", name);
}

export function renameAt(dir: number, from: string, to: string): void {
  checked(native().renameAt(dir, from, to), "renameat", from);
}

export function renamePaths(from: string, to: string, swap: boolean): number {
  const result = native().renamePaths(from, to, swap);
  return result < 0 ? -result : 0;
}

export function unlinkAt(dir: number, name: Name): void {
  checked(native().unlinkAt(dir, name), "unlinkat", name);
}

export function sizeAt(dir: number, name: Name): number {
  return checked(native().sizeAt(dir, name), "fstatat", name);
}

export function armWatchdog(dir: number, name: string, dev: bigint, ino: bigint, ms: number, code: number): number {
  return native().armWatchdog(dir, name, dev, ino, Math.max(1, Math.min(86_400_000, Math.round(ms))), code);
}

export function disarmWatchdog(): number {
  return native().disarmWatchdog();
}

export function registerGroup(group: number): number | null {
  return loaded === undefined ? null : loaded.registerGroup(group);
}

export function unregisterGroup(group: number): void {
  if (loaded !== undefined) loaded.unregisterGroup(group);
}

export function renameExclusiveAt(fromDir: number, from: string, toDir: number, to: string): void {
  checked(native().renameExclusiveAt(fromDir, from, toDir, to), "renameatx_np", to);
}

export function nonBlocking(fd: number): void {
  checked(native().nonBlocking(fd), "fcntl");
}

export function listAt(dir: number): Buffer[] {
  const names = native().listAt(dir);
  if (typeof names === "number") throw errnoError(-names, "openat");
  return names;
}

export type EntryInfo = { mode: number; uid: number; dev: bigint; ino: bigint; mtime: number };

function entryInfo(info: [number, number, bigint, bigint, number] | number, name: Name): EntryInfo {
  if (typeof info === "number") throw errnoError(-info, "fstatat", name);
  const [mode, owner, dev, ino, mtime] = info;
  return { mode, uid: owner, dev, ino, mtime };
}

export function statAt(dir: number, name: string): EntryInfo {
  return entryInfo(native().statAt(dir, name), name);
}

export function statBytesAt(dir: number, name: Name): EntryInfo {
  return entryInfo(native().statAt(dir, name), name);
}

export function swapAt(dir: number, first: string, second: string): void {
  checked(native().swapAt(dir, first, second), "renameatx_np", second);
}

export function removeDirAt(dir: number, name: Name): void {
  checked(native().removeDirAt(dir, name), "unlinkat", name);
}

export function flock(fd: number, exclusive: boolean, wait: boolean): boolean {
  const result = native().lock(fd, exclusive, wait);
  if (result === -EWOULDBLOCK && !wait) return false;
  checked(result, "flock");
  return true;
}

export function watchLifeline(fd: number): void {
  checked(native().watchLifeline(fd), "pthread_create");
}

let guardedWrites = false;

export function guardWrites(): void {
  guardedWrites = true;
}

export function writeSome(fd: number, bytes: Uint8Array, offset = 0): number {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const written = native().writeSome(fd, buffer, offset, guardedWrites);
  if (written < 0) throw errnoError(-written, "write");
  if (written === 0 && offset < buffer.length) throw errnoError(constants.errno.EIO, "write");
  return written;
}

export function writtenBefore(error: unknown): number {
  const written = (error as { written?: unknown } | undefined)?.written;
  return typeof written === "number" ? written : 0;
}

export function writeWhole(fd: number, bytes: Uint8Array): void {
  let offset = 0;
  while (offset < bytes.byteLength) {
    try {
      offset += writeSome(fd, bytes, offset);
    } catch (error) {
      throw Object.assign(error as NodeJS.ErrnoException, { written: offset });
    }
  }
}

export function strerror(errno: number): string {
  const text = native().strerror(errno);
  if (typeof text === "number") throw errnoError(-text, "strerror_r");
  return text;
}

function blob(words: readonly string[]): Buffer {
  return Buffer.concat(words.map((word) => Buffer.from(`${word}\0`, "utf8")));
}

export function execProgram(path: string, argv: readonly string[], env: Record<string, string>): never {
  const pairs = Object.entries(env).map(([name, value]) => `${name}=${value}`);
  if ([path, ...argv, ...pairs].some((word) => word.includes("\0"))) throw errnoError(constants.errno.EINVAL, "execve", path);
  const result = native().execProgram(path, blob(argv), blob(pairs));
  throw errnoError(-result, "execve", path);
}

export function zoneName(seconds: number): string {
  const name = native().zoneName(seconds);
  if (typeof name === "number") throw errnoError(-name, "localtime_r");
  return name;
}

export function accountHomeOf(name: string): Buffer | null {
  const home = native().accountHome(name);
  if (typeof home === "number") throw errnoError(-home, "getpwnam_r");
  return home;
}

export type ProcessFacts = { ppid: number; path: Buffer; args: Buffer };

export function processInfo(pid: number): ProcessFacts | null {
  const facts = native().processInfo(pid);
  if (typeof facts === "number") throw errnoError(-facts, "proc_pidinfo");
  if (facts === null) return null;
  return { ppid: facts[0], path: facts[1], args: facts[2] };
}

export type ProcessBasic = { ppid: number; started: string; name: string };

export function processBasicInfo(pid: number): ProcessBasic | null {
  const facts = native().processBasicInfo(pid);
  if (typeof facts === "number") throw errnoError(-facts, "proc_pidinfo");
  if (facts === null) return null;
  return { ppid: facts[0], started: facts[1], name: facts[2] };
}

export function libcLoaded(): boolean {
  return loaded !== undefined;
}

export function confineProcess(): number {
  return checked(native().confineProcess(), "confine");
}

export function footprint(pid: number): number | null {
  const bytes = native().footprint(pid);
  return bytes < 0 ? null : bytes;
}

export class NativePngRefused extends Error {
  constructor(
    readonly call: string,
    readonly code: string,
  ) {
    super(`the native PNG ${call} refused the image (${code})`);
  }
}

function validDim(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && value <= 0x7fffffff;
}

function refused(call: string, result: number): NativePngRefused {
  const errno = -result;
  return new NativePngRefused(call, ERRNO_NAMES.get(errno) ?? `E${errno}`);
}

export function pngUnfilterNative(raw: Uint8Array, width: number, height: number, channels: number): Uint8Array | null {
  if (loaded === undefined) return null;
  if (!validDim(width) || !validDim(height) || (channels !== 3 && channels !== 4)) throw refused("unfilter", -constants.errno.EINVAL);
  const view = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  const out = loaded.pngUnfilter(view, width, height, channels);
  if (typeof out === "number") throw refused("unfilter", out);
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

export function pngPackRgbaNative(pixels: Uint8Array, width: number, height: number): Uint8Array | null {
  if (loaded === undefined) return null;
  if (!validDim(width) || !validDim(height)) throw refused("pack", -constants.errno.EINVAL);
  const view = Buffer.from(pixels.buffer, pixels.byteOffset, pixels.byteLength);
  const out = loaded.pngPackRgba(view, width, height);
  if (typeof out === "number") throw refused("pack", out);
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

export function pngCompareNative(a: Uint8Array, b: Uint8Array, width: number, height: number, limitSq: number): [number, Uint8Array] | null {
  if (loaded === undefined) return null;
  if (!validDim(width) || !validDim(height) || !Number.isFinite(limitSq)) throw refused("compare", -constants.errno.EINVAL);
  const viewA = Buffer.from(a.buffer, a.byteOffset, a.byteLength);
  const viewB = Buffer.from(b.buffer, b.byteOffset, b.byteLength);
  const out = loaded.pngCompare(viewA, viewB, width, height, limitSq);
  if (typeof out === "number") throw refused("compare", out);
  const diff = out[1];
  return [out[0], new Uint8Array(diff.buffer, diff.byteOffset, diff.byteLength)];
}
