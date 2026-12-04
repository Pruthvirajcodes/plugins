import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { afterEach } from "bun:test";
import "./libc-loaded.ts";
import { CommandIo } from "../src/cmdio.ts";
import { downloadLimits, linuxBinary, pins, tools } from "../src/computer/driver.ts";
import { computerMain } from "../src/computer/cli.ts";
import { daemonTiming, daemonTools, serviceAnswers } from "../src/computer/daemon.ts";
import { driverOutput } from "../src/computer/supervise.ts";
import { displayTiming, linuxTools, takeLifecycleLock } from "../src/computer/linux.ts";
import { skillFs, skillHost } from "../src/cua-skill.ts";

export const scratch = fs.realpathSync(fs.mkdtempSync(path.join("/tmp", "clinux-")));
export const BUN = process.execPath;
export const SLOW_MS = 30_000;
export const UID = process.getuid?.() ?? 0;
export const realPlatform = tools.platform;
export const realFetch = tools.fetch;
export const realPin = { ...pins.linux, helper: { ...pins.linux.helper } };
export const realTools = { ...linuxTools };
export const realIdentify = daemonTools.identify;
export const realProbe = daemonTools.probe;
export const realSkillFs = { ...skillFs };
export const realDriverWrite = driverOutput.write;
export const SESSION_ENV = [
  "WAYLAND_DISPLAY", "DISPLAY", "XDG_CURRENT_DESKTOP", "XDG_SESSION_TYPE", "SWAYSOCK", "HYPRLAND_INSTANCE_SIGNATURE", "NIRI_SOCKET", "XAUTHORITY", "FAKE_SHOW_ENV", "FAKE_GNOME", "FAKE_LINGER",
  "FAKE_NO_USER_BUS", "FAKE_SERVE_HANG", "FAKE_STOP_IGNORE", "FAKE_DISPLAY_BROKEN", "FAKE_STOP_FAIL", "FAKE_SERVE_WRONG_ENV", "FAKE_RELOAD_FAIL", "FAKE_SERVE_EXIT_HOLD", "FAKE_STOP_SLOW_FAIL",
];
export const savedEnv = Object.fromEntries(["XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "DBUS_SESSION_BUS_ADDRESS", "USER", "LOGNAME", ...SESSION_ENV].map((name) => [name, process.env[name]]));
export const servers: net.Server[] = [];
export const roots: string[] = [];
export let fakeExe: { pid: number; exe: string } | undefined;

export function setFakeExe(value: { pid: number; exe: string } | undefined): void {
  fakeExe = value;
}
export let counter = 0;

export function killPid(file: string): void {
  try {
    const pid = Number.parseInt(fs.readFileSync(file, "utf8"), 10);
    if (pid > 0) process.kill(pid, "SIGKILL");
  } catch {}
}

export function reap(): void {
  for (const root of roots.splice(0)) {
    for (const folder of [path.join(root, "cache"), path.join(root, "cli", "cua-driver")]) {
      if (!fs.existsSync(folder)) continue;
      for (const name of fs.readdirSync(folder)) {
        if (name.endsWith(".who")) {
          try {
            process.kill(JSON.parse(fs.readFileSync(path.join(folder, name), "utf8")).pid, "SIGKILL");
          } catch {}
        }
        if (name === "hang.pid" || name === "hold.pid") killPid(path.join(folder, name));
      }
    }
    killPid(path.join(root, "wl.pid"));
    killPid(path.join(root, "orphan.pid"));
  }
}

process.on("exit", () => {
  reap();
  fs.rmSync(scratch, { recursive: true, force: true });
});

export function useFixture(): void {
    afterEach(() => {
    reap();
    tools.platform = realPlatform;
    tools.fetch = realFetch;
    tools.socket = undefined;
    Object.assign(pins.linux, { ...realPin, helper: { ...realPin.helper } });
    Object.assign(linuxTools, realTools);
    Object.assign(skillFs, realSkillFs);
    daemonTools.identify = realIdentify;
    daemonTools.probe = realProbe;
    driverOutput.write = realDriverWrite;
    fakeExe = undefined;
    displayTiming.startTimeoutMs = 10_000;
    displayTiming.lockTimeoutMs = 120_000;
    daemonTiming.startTimeoutMs = 15_000;
    daemonTiming.stopTimeoutMs = 5_000;
    downloadLimits.totalMs = 600_000;
    downloadLimits.maxBytes = 256 * 1024 * 1024;
    skillHost.platform = process.platform === "linux" ? "linux" : "macos";
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    for (const server of servers.splice(0)) server.close();
  });
}

const SERVE_JS = `const net = require("net");
const fs = require("fs");
const socket = process.argv[2];
const env = {};
for (const key of ["WAYLAND_DISPLAY", "DISPLAY", "CUA_DRIVER_RS_ENABLE_WAYLAND", "SWAYSOCK", "XDG_RUNTIME_DIR"]) if (process.env[key] !== undefined) env[key] = process.env[key];
if (process.env.FAKE_SERVE_WRONG_ENV) env.WAYLAND_DISPLAY = process.env.FAKE_SERVE_WRONG_ENV;
try { fs.unlinkSync(socket); } catch {}
fs.writeFileSync(socket + ".who", JSON.stringify({ pid: process.pid, env }));
net.createServer((connection) => connection.end()).listen(socket);
process.on("SIGTERM", () => { try { fs.unlinkSync(socket); } catch {} process.exit(0); });
`;

export function fakeDriver(serveJs: string): string {
  return `#!/bin/sh
here=$(cd "$(dirname "$0")/../.." && pwd)
echo "$* | WAYLAND_DISPLAY=\${WAYLAND_DISPLAY:-} DISPLAY=\${DISPLAY:-} ENABLE=\${CUA_DRIVER_RS_ENABLE_WAYLAND:-}" >> "$here/driver.log"
case "$1" in
  serve)
    if [ -n "\${FAKE_SERVE_HANG:-}" ]; then echo $$ > "$here/hang.pid"; exec sleep 30; fi
    if [ -n "\${FAKE_SERVE_EXIT_HOLD:-}" ]; then sleep 30 >&2 & echo $! > "$here/hold.pid"; exit 7; fi
    exec "${BUN}" "${serveJs}" "$3" ;;
  stop)
    [ -n "\${FAKE_STOP_IGNORE:-}" ] && exit 0
    [ -n "\${FAKE_STOP_FAIL:-}" ] && { echo "stop refused" >&2; exit 1; }
    [ -n "\${FAKE_STOP_SLOW_FAIL:-}" ] && { n=0; while [ ! -e "$here/stop.release" ] && [ "$n" -lt 300 ]; do sleep 0.05; n=$((n + 1)); done; echo "stop refused" >&2; exit 1; }
    kill "$3" 2>/dev/null
    exit 0 ;;
  call)
    socket=""; previous=""
    for word in "$@"; do [ "$previous" = "--socket" ] && socket="$word"; previous="$word"; done
    if [ -n "$socket" ] && ! [ -S "$socket" ]; then printf 'Cua Driver daemon is not running on %s.\\nStart it first with: cua-driver serve --socket %s\\n' "$socket" "$socket" >&2; exit 1; fi ;;
esac
exit 0
`;
}

export type Box = { root: string; cli: string; runtime: string; bin: string; out: string[]; err: string[]; io: CommandIo; driver: string; log: (name: string) => string[] };

export function script(file: string, body: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body, { mode: 0o755 });
  return file;
}

export const HELPER_FILES: Record<string, string> = {
  "wayland-helper/install.sh": "#!/bin/sh\necho Installed winrects@cua v10\n",
  "wayland-helper/winrects@cua/metadata.json": "{}\n",
  "wayland-helper/winrects@cua/extension.js": "export default class {}\n",
};

export function tarball(root: string, driver: string, helper: Record<string, string> = HELPER_FILES): Buffer {
  const top = pins.linux.top;
  const tree = path.join(root, "tree");
  fs.rmSync(tree, { recursive: true, force: true });
  const folder = path.join(tree, top);
  script(path.join(folder, "cua-driver"), driver);
  script(path.join(folder, "cua-cursor-theme"), "#!/bin/sh\n");
  for (const [file, body] of Object.entries(helper)) script(path.join(folder, file), body);
  fs.writeFileSync(path.join(folder, "wayland-helper", "README.md"), "readme");
  fs.writeFileSync(path.join(folder, "libcua_driver_sdk.so"), "big");
  fs.writeFileSync(path.join(folder, "cua_driver_abi.h"), "h");
  fs.writeFileSync(path.join(folder, "LICENSE"), "MIT");
  fs.writeFileSync(path.join(folder, "THIRD_PARTY_NOTICES.md"), "notices");
  const archive = path.join(root, "driver.tar.gz");
  execFileSync("tar", ["-czf", archive, "-C", tree, top], { env: { ...process.env, COPYFILE_DISABLE: "1" }, timeout: 60_000 });
  return fs.readFileSync(archive);
}

export function sha(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function serve(bytes: Buffer): void {
  tools.fetch = async (input) => (input === `https://fake.test/rel/${pins.linux.asset}` ? new Response(bytes) : new Response("missing", { status: 404, statusText: "Not Found" }));
}

export function box(options: { pinned?: boolean } = {}): Box {
  counter += 1;
  const root = path.join(scratch, `l${counter}`);
  roots.push(root);
  const cli = path.join(root, "cli");
  const runRoot = path.join(root, "runroot");
  const runtime = path.join(runRoot, String(UID));
  const bin = path.join(root, "tools");
  fs.mkdirSync(runtime, { recursive: true, mode: 0o700 });
  fs.chmodSync(runtime, 0o700);
  fs.mkdirSync(path.join(root, "cache"), { recursive: true });
  tools.platform = "linux-x64";
  tools.releaseUrl = "https://fake.test/rel";
  tools.socket = path.join(root, "cache", "cua-driver.sock");
  const serveJs = path.join(root, "serve.js");
  fs.writeFileSync(serveJs, SERVE_JS);
  const driver = fakeDriver(serveJs);
  const bytes = tarball(root, driver);
  if (options.pinned !== false) {
    Object.assign(pins.linux, { sha256: sha(bytes), binarySha256: sha(driver), helper: Object.fromEntries(Object.entries(HELPER_FILES).map(([file, body]) => [file, sha(body)])) });
  }
  serve(bytes);
  for (const name of SESSION_ENV) delete process.env[name];
  process.env.XDG_RUNTIME_DIR = runtime;
  process.env.XDG_CONFIG_HOME = path.join(root, "config");
  process.env.ARDIA_CLI_HOME = cli;
  process.env.ARDIA_CLI_BIN_DIR = path.join(root, "bin");
  fs.mkdirSync(path.join(cli, "current", "bin"), { recursive: true });
  fs.writeFileSync(path.join(cli, "current", "bin", "ardia"), "#!/bin/sh\n");
  linuxTools.runRoot = runRoot;
  linuxTools.lockDir = path.join(root, "locks");
  linuxTools.systemctl = script(
    path.join(bin, "systemctl"),
    `#!/bin/sh
echo "$*" >> "${root}/systemctl.log"
shift
case "$1" in
  show-environment) if [ -n "\${FAKE_NO_USER_BUS:-}" ]; then echo "Failed to connect to bus: No medium found" >&2; exit 1; fi; printf '%s' "\${FAKE_SHOW_ENV:-}"; exit 0 ;;
  daemon-reload) [ -n "\${FAKE_RELOAD_FAIL:-}" ] && { echo "Failed to reload daemon: Access denied" >&2; exit 1; }; exit 0 ;;
  enable) exit 0 ;;
  show) if [ -e "${root}/active" ]; then echo ActiveState=active; else echo ActiveState=inactive; fi; echo UnitFileState=enabled; echo LoadState=loaded; exit 0 ;;
  start|restart)
    touch "${root}/active"
    [ -n "\${FAKE_DISPLAY_BROKEN:-}" ] && exit 0
    [ -f "${root}/wl.pid" ] && kill "$(cat "${root}/wl.pid")" 2>/dev/null
    rm -f "${runtime}/wayland-7"
    "${BUN}" -e 'const p = process.argv[process.argv.length - 1]; require("fs").writeFileSync(process.argv[process.argv.length - 2], String(process.pid)); require("net").createServer((c) => c.end()).listen(p)' "${root}/wl.pid" "${runtime}/wayland-7" >/dev/null 2>&1 &
    for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do [ -S "${runtime}/wayland-7" ] && break; sleep 0.1; done
    printf 'WAYLAND_DISPLAY=wayland-7\\nSWAYSOCK=${runtime}/sway-ipc.${UID}.7.sock\\nDISPLAY=:7\\nXDG_CURRENT_DESKTOP=sway\\nXDG_SESSION_TYPE=wayland\\n' > "${runtime}/ardia-agent-display.env"
    exit 0 ;;
  disable) [ -f "${root}/wl.pid" ] && kill "$(cat "${root}/wl.pid")" 2>/dev/null; rm -f "${root}/active" "${runtime}/ardia-agent-display.env" "${runtime}/wayland-7"; exit 0 ;;
esac
exit 1
`,
  );
  linuxTools.gnomeShell = script(path.join(bin, "gnome-shell"), `#!/bin/sh\necho "GNOME Shell \${FAKE_GNOME:-50.1}"\n`);
  linuxTools.loginctl = script(path.join(bin, "loginctl"), `#!/bin/sh\necho "\${FAKE_LINGER:-yes}"\n`);
  linuxTools.sway = script(path.join(bin, "sway"), "#!/bin/sh\n");
  daemonTools.identify = (socket) => {
    try {
      const who = JSON.parse(fs.readFileSync(`${socket}.who`, "utf8")) as { pid: number; env: Record<string, string> };
      process.kill(who.pid, 0);
      return { pid: who.pid, uid: UID, exe: fakeExe?.pid === who.pid ? fakeExe.exe : fs.realpathSync(linuxBinary()), env: who.env };
    } catch {
      return undefined;
    }
  };
  const out: string[] = [];
  const err: string[] = [];
  const io = new CommandIo(false, (stream, text) => (stream === 1 ? out : err).push(text));
  driverOutput.write = (fd, bytes, done) => {
    (fd === 1 ? out : err).push(Buffer.from(bytes).toString("utf8"));
    done();
  };
  const log = (name: string) => {
    const file = path.join(name === "driver" ? path.join(cli, "cua-driver") : root, `${name}.log`);
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trimEnd().split("\n") : [];
  };
  return { root, cli, runtime, bin, out, err, io, driver, log };
}

export async function run(b: Box, argv: string[], io: CommandIo = b.io): Promise<number> {
  b.out.length = 0;
  b.err.length = 0;
  io.errorCode = undefined;
  io.route = undefined;
  io.exec = undefined;
  const status = await computerMain(io, argv);
  io.flush();
  return status;
}

export function lines(chunks: string[]): string[] {
  return chunks.join("").trimEnd().split("\n");
}

export function serves(b: Box): number {
  return b.log("driver").filter((line) => line.startsWith("serve ")).length;
}

export async function listening(socket: string): Promise<boolean> {
  return serviceAnswers(socket);
}

export async function strangerDaemon(b: Box, env: Record<string, string>): Promise<number> {
  const child = spawn(BUN, [path.join(b.root, "serve.js"), tools.socket as string], { env: { ...process.env, ...env }, stdio: "ignore", detached: true });
  child.unref();
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline && !(await listening(tools.socket as string) && fs.existsSync(`${tools.socket}.who`))) await Bun.sleep(20);
  assert.ok(await listening(tools.socket as string), "the stranger service never listened");
  return child.pid as number;
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function agentSetup(b: Box): Promise<void> {
  process.env.FAKE_SHOW_ENV = "WAYLAND_DISPLAY=wayland-0\nDISPLAY=:0\nXDG_CURRENT_DESKTOP=ubuntu:GNOME\nXDG_SESSION_TYPE=wayland\n";
  assert.equal(await run(b, ["setup"]), 0, b.err.join(""));
  fs.rmSync(path.join(b.cli, "cua-driver", "driver.log"), { force: true });
  fs.rmSync(path.join(b.root, "systemctl.log"), { force: true });
}

export const AGENT_ENV = { WAYLAND_DISPLAY: "wayland-7", DISPLAY: ":7", CUA_DRIVER_RS_ENABLE_WAYLAND: "1" };

export async function holdLock(b: Box): Promise<() => void> {
  assert.ok(b.root.length > 0);
  const lock = await takeLifecycleLock(true);
  return () => lock.release();
}

export function emitSignal(signal: NodeJS.Signals): void {
  const keep = () => {};
  const handled = process.listenerCount(signal);
  process.on(signal, keep);
  try {
    process.emit(signal, signal);
  } finally {
    process.off(signal, keep);
  }
  assert.ok(handled > 0, `nothing handled ${signal}`);
}

export function who(): { pid: number; env: Record<string, string> } {
  return JSON.parse(fs.readFileSync(`${tools.socket}.who`, "utf8")) as { pid: number; env: Record<string, string> };
}
