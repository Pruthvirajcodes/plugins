import { accessSync, chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { createHash } from "node:crypto";
import { flock } from "../libc.ts";
import { daemonTools, defaultSocket, Stopped } from "./daemon.ts";
import { home, join, uid, xdgDir } from "../paths.ts";
import { RunTimedOut, SpawnFailed } from "../proc/group.ts";
import { spawnErrorText } from "../pyerr.ts";
import { systemdQuote } from "../hooks/agent.ts";
import { checkLinuxHelper, cuaHome, driverEnv, Refused, runTool, type Speaker } from "./driver.ts";

export type RouteName = "desktop" | "agent-display";
export type RouteKind = "x11" | "wlroots" | "gnome_helper" | "wayland" | "agent_display";
export type Route = { route: RouteName; kind: RouteKind; why: string; chosen: "detected" | "override" };
export type Env = Record<string, string>;

export const UNIT = "ardia-agent-display.service";
export const ENV_FILE = "ardia-agent-display.env";
export const DEFAULT_SIZE = "1920x1080";
const WLROOTS = ["sway", "labwc", "hyprland", "river", "wayfire", "niri"];
const GNOME_HELPER_VERSIONS = [45, 49];
const SESSION_KEYS = [
  "WAYLAND_DISPLAY", "DISPLAY", "XAUTHORITY", "XDG_CURRENT_DESKTOP", "XDG_SESSION_TYPE", "XDG_SESSION_DESKTOP", "DESKTOP_SESSION",
  "DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR", "SWAYSOCK", "HYPRLAND_INSTANCE_SIGNATURE", "NIRI_SOCKET",
];
const DESKTOP_ONLY_KEYS = [
  "WAYLAND_DISPLAY", "DISPLAY", "XAUTHORITY", "SWAYSOCK", "GNOME_SETUP_DISPLAY", "HYPRLAND_INSTANCE_SIGNATURE", "NIRI_SOCKET",
  "XDG_SESSION_DESKTOP", "DESKTOP_SESSION", "XDG_CURRENT_DESKTOP", "XDG_SESSION_TYPE",
];
const AGENT_KEYS = ["WAYLAND_DISPLAY", "SWAYSOCK", "DISPLAY", "XDG_CURRENT_DESKTOP", "XDG_SESSION_TYPE"];
const AGENT_VALUES: Record<string, (value: string, runtime: string) => boolean> = {
  WAYLAND_DISPLAY: (value) => /^wayland-[0-9]{1,4}$/.test(value),
  SWAYSOCK: (value, runtime) => dirname(value) === runtime && /^sway-ipc\.[0-9]{1,10}\.[0-9]{1,10}\.sock$/.test(basename(value)),
  DISPLAY: (value) => /^:[0-9]{1,4}$/.test(value),
  XDG_CURRENT_DESKTOP: (value) => value === "sway",
  XDG_SESSION_TYPE: (value) => value === "wayland",
};
const ENV_FILE_LIMIT = 16 * 1024;
const OPTIONAL_AGENT_KEYS = ["DISPLAY", "SWAYSOCK"];
const WAYLAND_PROBE_MS = 200;
const OFF_MESSAGE = "the agent display is off; run ardia computer display on to start it, or ardia computer setup --route desktop to drive your own desktop";
const LOCK_FILE = "ardia-cua-driver.lock";
const SIMPLE_ESCAPES: Record<string, number> = { a: 7, b: 8, e: 27, f: 12, n: 10, r: 13, t: 9, v: 11, "\\": 92, "'": 39, '"': 34, "?": 63 };
const TOOL_TIMEOUT_S = 20;
const SIZE = /^([0-9]{3,5})x([0-9]{3,5})$/;

export const linuxTools: { systemctl: string; sway: string; gnomeShell: string; loginctl: string; bash: string; path: string | undefined; runRoot: string; lockDir: string | undefined } = {
  systemctl: "systemctl",
  sway: "sway",
  gnomeShell: "gnome-shell",
  loginctl: "loginctl",
  bash: "/bin/bash",
  path: undefined,
  runRoot: "/run/user",
  lockDir: undefined,
};

export const displayTiming = { startTimeoutMs: 10_000, lockTimeoutMs: 120_000 };

function privateDir(path: string | undefined): path is string {
  if (path === undefined || !path.startsWith("/")) return false;
  try {
    const info = lstatSync(path);
    return info.isDirectory() && info.uid === uid() && (info.mode & 0o777) === 0o700;
  } catch {
    return false;
  }
}

export function privateRuntimeDir(env: Env = driverEnv()): string | undefined {
  const own = join(linuxTools.runRoot, String(uid()));
  if (privateDir(own)) return own;
  if (privateDir(env.XDG_RUNTIME_DIR)) return env.XDG_RUNTIME_DIR;
  return undefined;
}

export function runtimeDir(env: Env = driverEnv()): string {
  const found = privateRuntimeDir(env);
  if (found !== undefined) return found;
  throw new Refused(
    `there's no private runtime dir: ${join(linuxTools.runRoot, String(uid()))} (or $XDG_RUNTIME_DIR) must be a directory you own with mode 0700, which a login session with a systemd user manager gives you`,
    "runtime_dir_unsafe",
  );
}

export function withUserBus(env: Env): Env {
  const out = { ...env };
  const runtime = privateRuntimeDir(env);
  if (runtime === undefined) return out;
  out.XDG_RUNTIME_DIR ??= runtime;
  if (out.DBUS_SESSION_BUS_ADDRESS === undefined && existsSync(join(runtime, "bus"))) out.DBUS_SESSION_BUS_ADDRESS = `unix:path=${join(runtime, "bus")}`;
  return out;
}

function utf8Bytes(text: string): number[] {
  return [...Buffer.from(text, "utf8")];
}

export function decodeSystemdValue(raw: string): string | undefined {
  if (!raw.startsWith("$'")) return raw;
  if (raw.length < 3 || !raw.endsWith("'")) return undefined;
  const body = raw.slice(2, -1);
  const bytes: number[] = [];
  for (let at = 0; at < body.length; ) {
    const char = String.fromCodePoint(body.codePointAt(at) as number);
    if (char === "'") return undefined;
    if (char !== "\\") {
      bytes.push(...utf8Bytes(char));
      at += char.length;
      continue;
    }
    const next = body[at + 1];
    if (next === undefined) return undefined;
    if (Object.hasOwn(SIMPLE_ESCAPES, next)) {
      bytes.push(SIMPLE_ESCAPES[next] as number);
      at += 2;
      continue;
    }
    const hex = next === "x" ? /^[0-9a-fA-F]{1,2}/.exec(body.slice(at + 2)) : null;
    if (hex !== null) {
      bytes.push(Number.parseInt(hex[0], 16));
      at += 2 + hex[0].length;
      continue;
    }
    const octal = /^[0-7]{1,3}/.exec(body.slice(at + 1));
    if (octal === null || Number.parseInt(octal[0], 8) > 255) return undefined;
    bytes.push(Number.parseInt(octal[0], 8));
    at += 1 + octal[0].length;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(bytes));
  } catch {
    return undefined;
  }
}

export function parseEnvironment(text: string): Env {
  const env: Env = {};
  for (const line of text.split("\n")) {
    const at = line.indexOf("=");
    if (at <= 0) continue;
    const name = line.slice(0, at);
    const value = decodeSystemdValue(line.slice(at + 1));
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || value === undefined) continue;
    env[name] = value;
  }
  return env;
}

function hasDisplay(env: Env): boolean {
  return Boolean(env.WAYLAND_DISPLAY) || Boolean(env.DISPLAY);
}

export function sessionOf(env: Env, systemdEnvironment: string | undefined): Env {
  if (hasDisplay(env) || systemdEnvironment === undefined) return env;
  const found = parseEnvironment(systemdEnvironment);
  if (!hasDisplay(found)) return env;
  const out = { ...env };
  for (const key of SESSION_KEYS) if (found[key] !== undefined) out[key] = found[key] as string;
  return out;
}

async function tool(argv: readonly string[], env: Env): Promise<{ code: number; stdout: string; stderr: string } | undefined> {
  try {
    return await runTool(argv, TOOL_TIMEOUT_S, env);
  } catch {
    return undefined;
  }
}

async function systemdEnvironment(env: Env): Promise<string | undefined> {
  const ran = await tool([linuxTools.systemctl, "--user", "show-environment"], withUserBus(env));
  return ran !== undefined && ran.code === 0 ? ran.stdout : undefined;
}

export async function desktopSession(env: Env = driverEnv()): Promise<Env> {
  if (hasDisplay(env)) return env;
  return sessionOf(env, await systemdEnvironment(env));
}

export function gnomeVersionOf(text: string): number | undefined {
  const found = /GNOME Shell ([0-9]+)/.exec(text);
  return found === null ? undefined : Number(found[1]);
}

async function gnomeShellVersion(env: Env): Promise<{ major: number; text: string } | undefined> {
  const ran = await tool([linuxTools.gnomeShell, "--version"], env);
  if (ran === undefined || ran.code !== 0) return undefined;
  const major = gnomeVersionOf(ran.stdout);
  return major === undefined ? undefined : { major, text: ran.stdout.trim() };
}

function desktops(env: Env): string[] {
  return (env.XDG_CURRENT_DESKTOP ?? "").toLowerCase().split(":").filter((name) => name !== "");
}

export function sessionType(env: Env): "wayland" | "x11" | undefined {
  if (env.XDG_SESSION_TYPE === "x11" && env.DISPLAY) return "x11";
  if (env.WAYLAND_DISPLAY) return "wayland";
  if (env.DISPLAY) return "x11";
  return undefined;
}

export function wlrootsName(env: Env): string | undefined {
  const named = desktops(env).find((name) => WLROOTS.includes(name));
  if (named !== undefined) return named;
  if (env.SWAYSOCK) return "sway";
  if (env.HYPRLAND_INSTANCE_SIGNATURE) return "hyprland";
  if (env.NIRI_SOCKET) return "niri";
  return undefined;
}

export function isGnome(env: Env): boolean {
  return desktops(env).some((name) => name === "gnome" || name.startsWith("gnome-"));
}

export function routeFor(env: Env, gnome: { major: number; text: string } | undefined): Route {
  const type = sessionType(env);
  if (type === undefined) return { route: "agent-display", kind: "agent_display", why: "no graphical session here", chosen: "detected" };
  if (type === "x11") return { route: "desktop", kind: "x11", why: `an X11 session (DISPLAY=${env.DISPLAY})`, chosen: "detected" };
  const wlroots = wlrootsName(env);
  if (wlroots !== undefined) return { route: "desktop", kind: "wlroots", why: `${wlroots} on Wayland`, chosen: "detected" };
  if (isGnome(env)) {
    if (gnome === undefined) return { route: "agent-display", kind: "agent_display", why: "GNOME on Wayland, of a version ardia couldn't read", chosen: "detected" };
    const [low, high] = GNOME_HELPER_VERSIONS as [number, number];
    if (gnome.major >= low && gnome.major <= high) return { route: "desktop", kind: "gnome_helper", why: `${gnome.text} on Wayland, with cua's GNOME helper`, chosen: "detected" };
    if (gnome.major > high) return { route: "agent-display", kind: "agent_display", why: `${gnome.text} on Wayland can't be driven (cua's GNOME helper stops at GNOME ${high})`, chosen: "detected" };
    return { route: "agent-display", kind: "agent_display", why: `${gnome.text} on Wayland is older than cua's GNOME helper (${low} to ${high})`, chosen: "detected" };
  }
  const name = desktops(env)[0];
  if (name === "kde" || env.KDE_FULL_SESSION === "true") return { route: "agent-display", kind: "agent_display", why: "KDE Plasma on Wayland can't be driven yet", chosen: "detected" };
  return { route: "agent-display", kind: "agent_display", why: `${name === undefined ? "an unknown desktop" : env.XDG_CURRENT_DESKTOP} on Wayland can't be driven yet`, chosen: "detected" };
}

export async function detectRoute(env: Env = driverEnv()): Promise<Route> {
  const session = await desktopSession(env);
  const gnome = sessionType(session) === "wayland" && wlrootsName(session) === undefined && isGnome(session) ? await gnomeShellVersion(session) : undefined;
  return routeFor(session, gnome);
}

export async function chooseRoute(wanted: string | undefined, env: Env = driverEnv()): Promise<Route> {
  const detected = await detectRoute(env);
  if (wanted === undefined || wanted === detected.route) return wanted === undefined ? detected : { ...detected, chosen: "override" };
  if (wanted === "agent-display") return { route: "agent-display", kind: "agent_display", why: `chosen with --route (detected: ${detected.why})`, chosen: "override" };
  const session = await desktopSession(env);
  const type = sessionType(session);
  if (type === undefined) {
    throw new Refused("there's no graphical session to drive here (no DISPLAY or WAYLAND_DISPLAY, in this shell or in systemctl --user show-environment); run ardia computer setup --route agent-display instead", "desktop_not_found");
  }
  const kind: RouteKind = type === "x11" ? "x11" : "wayland";
  return { route: "desktop", kind, why: `chosen with --route on ${type === "x11" ? "X11" : "Wayland"} (detected: ${detected.why})`, chosen: "override" };
}

function routePath(): string {
  return join(cuaHome(), "linux-route.json");
}

const ROUTE_NAMES: readonly string[] = ["desktop", "agent-display"];
const ROUTE_KINDS: readonly string[] = ["x11", "wlroots", "gnome_helper", "wayland", "agent_display"];

export function readRoute(): Route | undefined {
  try {
    const data = JSON.parse(readFileSync(routePath(), "utf8")) as Record<string, unknown>;
    if (typeof data.route !== "string" || !ROUTE_NAMES.includes(data.route) || typeof data.kind !== "string" || !ROUTE_KINDS.includes(data.kind)) return undefined;
    return { route: data.route as RouteName, kind: data.kind as RouteKind, why: typeof data.why === "string" ? data.why : "", chosen: data.chosen === "override" ? "override" : "detected" };
  } catch {
    return undefined;
  }
}

function writeAtomically(path: string, text: string, mode = 0o644): boolean {
  try {
    if (readFileSync(path, "utf8") === text) return false;
  } catch {}
  mkdirSync(dirname(path), { recursive: true });
  const staging = join(dirname(path), `.${path.slice(path.lastIndexOf("/") + 1)}.${process.pid}`);
  writeFileSync(staging, text, { mode });
  renameSync(staging, path);
  return true;
}

type RouteState = Record<string, unknown>;

function readState(): RouteState {
  try {
    const data = JSON.parse(readFileSync(routePath(), "utf8")) as unknown;
    return typeof data === "object" && data !== null && !Array.isArray(data) ? (data as RouteState) : {};
  } catch {
    return {};
  }
}

function writeState(state: RouteState): void {
  writeAtomically(routePath(), `${JSON.stringify(state, null, 2)}\n`, 0o600);
}

export function saveRoute(route: Route): void {
  writeState({ ...readState(), route: route.route, kind: route.kind, why: route.why, chosen: route.chosen });
}

export type DaemonRecord = { pid: number; exe: string; socket: string; wayland: string | null };

export function recordDaemon(record: DaemonRecord | undefined): void {
  const state = readState();
  if (record === undefined) delete state.daemon;
  else state.daemon = record;
  writeState(state);
}

export function recordedDaemon(): DaemonRecord | undefined {
  const found = readState().daemon as Record<string, unknown> | undefined;
  if (typeof found !== "object" || found === null || typeof found.pid !== "number" || typeof found.exe !== "string" || typeof found.socket !== "string") return undefined;
  return { pid: found.pid, exe: found.exe, socket: found.socket, wayland: typeof found.wayland === "string" ? found.wayland : null };
}

function displayHash(): string | undefined {
  try {
    return createHash("sha256").update(readFileSync(swayConfigPath())).update("\0").update(readFileSync(unitPath())).digest("hex");
  } catch {
    return undefined;
  }
}

function recordStartedDisplay(loaded: string | undefined): void {
  writeState({ ...readState(), display: loaded ?? null });
}

function forgetDisplay(): void {
  const state = readState();
  if (!("display" in state) && !("daemon" in state)) return;
  delete state.display;
  delete state.daemon;
  writeState(state);
}

export function unitPath(): string {
  return join(xdgDir("XDG_CONFIG_HOME", ".config"), "systemd", "user", UNIT);
}

export function swayConfigPath(): string {
  return join(cuaHome(), "agent-display", "sway.conf");
}

export type LifecycleLock = { share: () => Promise<void>; release: () => void };

export function lifecycleLockPath(): string {
  const folder = linuxTools.lockDir ?? join(home(), ".cache", "ardia-computer");
  try {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const info = lstatSync(folder);
    if (info.isDirectory() && info.uid === uid() && (info.mode & 0o777) !== 0o700) chmodSync(folder, 0o700);
  } catch {}
  if (!privateDir(folder)) throw new Refused(`${folder} must be a directory you own with mode 0700; ardia keeps the lock for Cua Driver's service there`, "lock_dir_unsafe");
  return join(folder, `cua-driver-${createHash("sha256").update(defaultSocket()).digest("hex").slice(0, 16)}.lock`);
}

async function acquire(fd: number, exclusive: boolean, path: string, deadline: number, signal: AbortSignal | undefined): Promise<void> {
  while (!flock(fd, exclusive, false)) {
    if (signal?.aborted) throw new Stopped();
    if (performance.now() >= deadline) {
      throw new Refused(`another ardia computer command is starting, stopping or switching Cua Driver's service (waited ${Math.ceil(displayTiming.lockTimeoutMs / 1000)} s for ${path})`, "lifecycle_busy");
    }
    await pause(25);
  }
}

function openLock(path: string): number {
  return openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
}

export async function takeLifecycleLock(exclusive: boolean, _env: Env = driverEnv(), signal?: AbortSignal): Promise<LifecycleLock> {
  const path = lifecycleLockPath();
  const deadline = performance.now() + displayTiming.lockTimeoutMs;
  let intent: number | undefined = openLock(`${path}.intent`);
  let main: number | undefined;
  const dropIntent = () => {
    if (intent === undefined) return;
    closeSync(intent);
    intent = undefined;
  };
  const release = () => {
    dropIntent();
    if (main === undefined) return;
    closeSync(main);
    main = undefined;
  };
  try {
    await acquire(intent, exclusive, `${path}.intent`, deadline, signal);
    main = openLock(path);
    await acquire(main, exclusive, path, deadline, signal);
    if (!exclusive) dropIntent();
  } catch (error) {
    release();
    throw error;
  }
  return {
    share: async () => {
      if (main === undefined) return;
      await acquire(main, false, path, performance.now() + displayTiming.lockTimeoutMs, undefined);
      dropIntent();
    },
    release,
  };
}

export async function withLifecycleLock<T>(work: () => Promise<T>, env: Env = driverEnv()): Promise<T> {
  const lock = await takeLifecycleLock(true, env);
  try {
    return await work();
  } finally {
    lock.release();
  }
}

export function envFilePath(env: Env = driverEnv()): string {
  return join(runtimeDir(env), ENV_FILE);
}

export function swayConfig(size: string): string {
  const file = `"$XDG_RUNTIME_DIR/${ENV_FILE}`;
  const optional = (key: string) => `(test -z "$${key}" || printf "${key}=%s\\n" "$${key}" >> ${file}.new")`;
  const printed = [
    `printf "WAYLAND_DISPLAY=%s\\nXDG_CURRENT_DESKTOP=sway\\nXDG_SESSION_TYPE=wayland\\n" "$WAYLAND_DISPLAY" > ${file}.new"`,
    optional("SWAYSOCK"),
    optional("DISPLAY"),
    `mv -f ${file}.new" ${file}"`,
  ].join(" && ");
  return `output HEADLESS-1 resolution ${size} position 0 0 scale 1
xwayland enable
focus_follows_mouse no
default_border normal 2
exec sh -c '${printed}'
`;
}

export function agentDisplayUnit(sway: string, config: string): string {
  return `[Unit]
Description=Ardia agent display: a headless sway session for ardia computer

[Service]
Type=simple
UnsetEnvironment=WAYLAND_DISPLAY DISPLAY SWAYSOCK GNOME_SETUP_DISPLAY
Environment=WLR_BACKENDS=headless WLR_RENDERER=pixman WLR_LIBINPUT_NO_DEVICES=1 XDG_CURRENT_DESKTOP=sway XDG_SESSION_TYPE=wayland
ExecStartPre=-/bin/rm -f %t/${ENV_FILE}
ExecStart=${systemdQuote(sway, false)} -c ${systemdQuote(config)}
ExecStopPost=-/bin/rm -f %t/${ENV_FILE}
Restart=on-failure
RestartSec=2

[Install]
WantedBy=default.target
`;
}

export function sizeOf(text: string): string {
  const found = SIZE.exec(text);
  const width = Number(found?.[1] ?? 0);
  const height = Number(found?.[2] ?? 0);
  if (found === null || width < 320 || height < 240 || width > 7680 || height > 4320) {
    throw new Refused(`--size takes WIDTHxHEIGHT between 320x240 and 7680x4320, like ${DEFAULT_SIZE}; got ${text}`, "usage_error");
  }
  return `${width}x${height}`;
}

export function configuredSize(): string | undefined {
  try {
    return /^output HEADLESS-1 resolution ([0-9]+x[0-9]+)/m.exec(readFileSync(swayConfigPath(), "utf8"))?.[1];
  } catch {
    return undefined;
  }
}

function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function onPath(name: string, env: Env = driverEnv()): string | undefined {
  if (name.includes("/")) {
    const path = resolve(name);
    return executable(path) ? path : undefined;
  }
  for (const folder of (linuxTools.path ?? env.PATH ?? "/usr/local/bin:/usr/bin:/bin").split(":")) {
    if (isAbsolute(folder) && executable(join(folder, name))) return join(folder, name);
  }
  return undefined;
}

function readPrivateFile(path: string): string | undefined {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return undefined;
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== uid() || info.size > ENV_FILE_LIMIT) return undefined;
    const buffer = Buffer.alloc(ENV_FILE_LIMIT + 1);
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    return read > ENV_FILE_LIMIT ? undefined : buffer.subarray(0, read).toString("utf8");
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

export function parseAgentEnv(text: string, runtime: string): Env | undefined {
  const out: Env = {};
  const seen = new Set<string>();
  for (const line of text.split("\n")) {
    if (line === "") continue;
    const at = line.indexOf("=");
    if (at <= 0) return undefined;
    const key = line.slice(0, at);
    const value = line.slice(at + 1);
    const valid = Object.hasOwn(AGENT_VALUES, key) ? AGENT_VALUES[key] : undefined;
    if (valid === undefined || seen.has(key)) return undefined;
    seen.add(key);
    if (value === "" && OPTIONAL_AGENT_KEYS.includes(key)) continue;
    if (!valid(value, runtime)) return undefined;
    out[key] = value;
  }
  return out.WAYLAND_DISPLAY === undefined ? undefined : out;
}

function ownSocket(path: string): boolean {
  try {
    const info = lstatSync(path);
    return info.isSocket() && info.uid === uid();
  } catch {
    return false;
  }
}

export type AgentDisplayState = { state: "ready"; agent: Env } | { state: "stale" } | { state: "busy"; why: string; agent: Env };

export const agentProbe = { attempts: 5, pauseMs: 40 };

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function agentDisplayState(env: Env = driverEnv()): AgentDisplayState {
  const runtime = privateRuntimeDir(env);
  if (runtime === undefined) return { state: "stale" };
  const text = readPrivateFile(join(runtime, ENV_FILE));
  const found = text === undefined ? undefined : parseAgentEnv(text, runtime);
  if (found === undefined) return { state: "stale" };
  const socket = join(runtime, found.WAYLAND_DISPLAY as string);
  if (!ownSocket(socket)) return { state: "stale" };
  let why = "";
  for (let attempt = 0; attempt < agentProbe.attempts; attempt += 1) {
    const probe = daemonTools.probe(socket, WAYLAND_PROBE_MS);
    if (probe.state === "present") return { state: "ready", agent: found };
    if (probe.state === "absent") return { state: "stale" };
    why = probe.why;
    if (attempt + 1 < agentProbe.attempts) sleepSync(agentProbe.pauseMs);
  }
  return { state: "busy", why, agent: found };
}

export function busy(why: string): Refused {
  return new Refused(`the agent display's Wayland socket didn't answer (${why}); it may be busy, so ardia leaves it running instead of restarting it. Run the command again`, "agent_display_busy");
}

export function readAgentEnv(env: Env = driverEnv()): Env | undefined {
  const found = agentDisplayState(env);
  return found.state === "ready" ? found.agent : undefined;
}

export function agentDisplayEnv(env: Env, agent: Env, runtime: string | undefined): Env {
  const out = withUserBus(env);
  for (const key of DESKTOP_ONLY_KEYS) delete out[key];
  Object.assign(out, agent);
  if (runtime !== undefined) out.XDG_RUNTIME_DIR = runtime;
  out.CUA_DRIVER_RS_ENABLE_WAYLAND = "1";
  return out;
}

export function desktopEnv(session: Env, kind: RouteKind): Env {
  const out = withUserBus(session);
  if (kind !== "x11") out.CUA_DRIVER_RS_ENABLE_WAYLAND = "1";
  return out;
}

function systemctlLine(argv: readonly string[]): string {
  return `systemctl --user ${argv.join(" ")}`;
}

async function systemctl(argv: readonly string[], env: Env): Promise<{ code: number; stdout: string; stderr: string }> {
  const full = [linuxTools.systemctl, "--user", ...argv];
  try {
    return await runTool(full, TOOL_TIMEOUT_S, withUserBus(env));
  } catch (error) {
    if (error instanceof SpawnFailed && error.code === "ENOENT") {
      throw new Refused(`the agent display runs as a systemd user service, and systemctl isn't installed here; run it on a Linux with systemd`, "systemd_user_unavailable");
    }
    if (error instanceof SpawnFailed) throw new Refused(`couldn't run ${linuxTools.systemctl}: ${spawnErrorText(full, error.errno)}`, "systemd_user_unavailable");
    if (error instanceof RunTimedOut) throw new Refused(`${systemctlLine(argv)} didn't answer within ${TOOL_TIMEOUT_S} s`, "agent_display_failed");
    throw error;
  }
}

function firstLine(text: string): string {
  return text.split("\n").map((line) => line.trim()).find((line) => line !== "") ?? "";
}

async function systemctlOk(argv: readonly string[], env: Env, code = "agent_display_failed"): Promise<string> {
  const ran = await systemctl(argv, env);
  if (ran.code !== 0) {
    const why = firstLine(ran.stderr || ran.stdout);
    throw new Refused(`${systemctlLine(argv)} failed${why === "" ? ` (exit ${ran.code})` : `: ${why}`}`, code);
  }
  return ran.stdout;
}

async function needUserSystemd(env: Env): Promise<void> {
  const ran = await systemctl(["show-environment"], env);
  if (ran.code !== 0) {
    const why = firstLine(ran.stderr || ran.stdout);
    throw new Refused(`the agent display runs as a systemd user service, and systemctl --user can't reach your user manager${why === "" ? "" : ` (${why})`}; run it from a login session where systemctl --user status answers`, "systemd_user_unavailable");
  }
}

export async function unitState(env: Env = driverEnv()): Promise<{ active: string; enabled: string } | undefined> {
  try {
    const ran = await systemctl(["show", UNIT, "--property=ActiveState,UnitFileState,LoadState"], env);
    if (ran.code !== 0) return undefined;
    const values = parseEnvironment(ran.stdout);
    if (values.LoadState !== "loaded") return { active: "not installed", enabled: "" };
    return { active: values.ActiveState ?? "unknown", enabled: values.UnitFileState ?? "" };
  } catch {
    return undefined;
  }
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForAgentEnv(env: Env, signal?: AbortSignal): Promise<Env> {
  const deadline = performance.now() + displayTiming.startTimeoutMs;
  for (;;) {
    if (signal?.aborted) throw new Stopped();
    const found = readAgentEnv(env);
    if (found !== undefined) return found;
    if (performance.now() >= deadline) break;
    await pause(100);
  }
  throw new Refused(
    `the agent display didn't come up within ${Math.ceil(displayTiming.startTimeoutMs / 1000)} s (no ${envFilePath(env)}); journalctl --user -u ${UNIT} -n 20 says why`,
    "agent_display_timeout",
  );
}

export async function displayOn(size: string, speak: Speaker, env: Env = driverEnv()): Promise<Env> {
  runtimeDir(env);
  const sway = onPath(linuxTools.sway, env);
  if (sway === undefined) throw new Refused("the agent display needs sway, which isn't installed here; install sway (sudo apt install sway), then run ardia computer display on", "agent_display_unavailable");
  let unit: string;
  try {
    unit = agentDisplayUnit(sway, swayConfigPath());
  } catch {
    throw new Refused(`${sway} or ${swayConfigPath()} has control characters, which a systemd unit can't hold`, "agent_display_failed");
  }
  await needUserSystemd(env);
  const configChanged = writeAtomically(swayConfigPath(), swayConfig(size));
  const unitChanged = writeAtomically(unitPath(), unit);
  await systemctlOk(["daemon-reload"], env);
  const loaded = displayHash();
  await systemctlOk(["enable", UNIT], env);
  const state = await unitState(env);
  const current = state?.active === "active" ? agentDisplayState(env) : undefined;
  if (current?.state === "busy") throw busy(current.why);
  const snapshot = current?.state === "ready" ? current.agent : undefined;
  const startedWith = readState().display;
  if (configChanged || unitChanged || snapshot === undefined || startedWith !== loaded) {
    await systemctlOk([state?.active === "active" ? "restart" : "start", UNIT], env);
    const agent = await waitForAgentEnv(env);
    recordStartedDisplay(loaded);
    speak(`started ${UNIT} (headless sway, ${size}, WAYLAND_DISPLAY=${agent.WAYLAND_DISPLAY})`);
    return agent;
  }
  speak(`current ${UNIT} (headless sway, ${size}, WAYLAND_DISPLAY=${snapshot.WAYLAND_DISPLAY})`);
  return snapshot;
}

export async function startAgentDisplay(env: Env = driverEnv(), signal?: AbortSignal): Promise<Env> {
  runtimeDir(env);
  const current = agentDisplayState(env);
  if (current.state === "ready") return current.agent;
  if (current.state === "busy") throw busy(current.why);
  if (!existsSync(unitPath())) throw new Refused(OFF_MESSAGE, "agent_display_off");
  await systemctlOk(["daemon-reload"], env);
  const loaded = displayHash();
  const state = await unitState(env);
  if (signal?.aborted) throw new Stopped();
  await systemctlOk([state?.active === "active" ? "restart" : "start", UNIT], env);
  const agent = await waitForAgentEnv(env, signal);
  recordStartedDisplay(loaded);
  return agent;
}

export async function displayOff(env: Env = driverEnv()): Promise<boolean> {
  const installed = existsSync(unitPath());
  if (installed) {
    await needUserSystemd(env);
    await systemctlOk(["disable", "--now", UNIT], env);
  }
  rmSync(unitPath(), { force: true });
  rmSync(dirname(swayConfigPath()), { recursive: true, force: true });
  forgetDisplay();
  if (installed) await systemctlOk(["daemon-reload"], env);
  return installed;
}

function userName(env: Env): string | undefined {
  if (env.USER || env.LOGNAME) return env.USER || env.LOGNAME;
  try {
    return userInfo().username;
  } catch {
    return undefined;
  }
}

export async function lingerOff(env: Env = driverEnv()): Promise<boolean> {
  const user = userName(env);
  if (user === undefined) return false;
  const ran = await tool([linuxTools.loginctl, "show-user", user, "--property=Linger", "--value"], env);
  return ran !== undefined && ran.code === 0 && ran.stdout.trim() === "no";
}

export async function installGnomeHelper(env: Env, speak: Speaker): Promise<void> {
  const script = checkLinuxHelper();
  let ran;
  try {
    ran = await runTool([linuxTools.bash, script], 60, env);
  } catch {
    throw new Refused(`couldn't run cua's GNOME helper installer (${script})`, "gnome_helper_failed");
  }
  for (const line of ran.stdout.split("\n")) if (line.trim() !== "") speak(`  ${line}`);
  if (ran.code !== 0) {
    const why = firstLine(ran.stderr) || `exit ${ran.code}`;
    throw new Refused(`cua's GNOME helper installer failed: ${why}`, "gnome_helper_failed");
  }
}

export async function routeEnv(route: Route, needsDisplay: boolean, env: Env = driverEnv(), signal?: AbortSignal): Promise<Env> {
  if (route.route === "desktop") return desktopEnv(await desktopSession(env), route.kind);
  const agent = needsDisplay ? await startAgentDisplay(env, signal) : readAgentEnv(env);
  return agentDisplayEnv(env, agent ?? {}, needsDisplay ? runtimeDir(env) : privateRuntimeDir(env));
}
