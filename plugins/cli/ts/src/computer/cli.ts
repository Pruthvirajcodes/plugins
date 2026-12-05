import { isatty } from "node:tty";
import { guardedAfterUpdate } from "../after-update.ts";
import { parseArgs } from "../argparse-env.ts";
import { dumps, type Value } from "../json.ts";
import { execProgram } from "../libc.ts";
import { inert } from "../printable.ts";
import { osErrorText } from "../pyerr.ts";
import { pythonOsError } from "../printable.ts";
import { strerror } from "../paths.ts";
import { shellJoin, shellQuote } from "../pystrings.ts";
import type { CommandIo } from "../cmdio.ts";
import { DRIVER_COMMANDS, label } from "./label.ts";
import { ardiaCommand, CalledProcessError, linkCommand, needsRecovery, placeApp, quietlyOurs, recover, runDriverQuietly, signedByCua, staleNotice, withApplicationsLock, installedByArdia } from "./apps.ts";
import {
  APP_BINARY, appVersion, checkLinuxDriver, driverEnv, ensureDriver, ensureLinuxDriver, host, Inconclusive, installedApp, isDirectory, lexists, Refused, runTool, SUPPORTED_PLATFORMS, tools,
  verifyApp, VERSION,
} from "./driver.ts";
import { classifyDriverExit, daemonDownIn, type Grants, missingGrantsIn, permissionCode } from "./codes.ts";
import {
  DaemonFailure, type DaemonIdentity, daemonListening, daemonMatches, daemonTools, defaultSocket, explicitSocket, ownedBy, readGrants, readyChild, serviceAnswers, settleLinuxDaemon,
  startDaemon, startLinuxDaemon, Stopped, stopIdentified, unreachable, waylandSocketOf,
} from "./daemon.ts";
import { interrupted } from "../control.ts";
import { RunCancelled } from "../proc/group.ts";
import { daemonDownLines, daemonLines, linuxDaemonDownLines, linuxDaemonLines, linuxNotInstalledLine, notInstalledLine, permissionLines } from "./guidance.ts";
import {
  agentDisplayEnv, chooseRoute, configuredSize, DEFAULT_SIZE, desktopEnv, desktopSession, displayOff, displayOn, type Env, envFilePath, installGnomeHelper, lingerOff, onPath, readAgentEnv,
  agentDisplayState, busy, type LifecycleLock, privateRuntimeDir, readRoute, recordDaemon, recordedDaemon, type Route, routeEnv, runtimeDir, saveRoute, sizeOf, startAgentDisplay, swayConfigPath, takeLifecycleLock, UNIT, unitPath, unitState,
  withLifecycleLock,
} from "./linux.ts";
import { forward, runAttached, supervise, type Supervised } from "./supervise.ts";
import type { ChildProcess } from "node:child_process";
import { constants as osConstants, tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { join } from "../paths.ts";

const SERVER_NAME = "cua-driver";
const DAEMON_COMMANDS = ["mcp", "call", "serve", "permissions"];
const HANDED_OVER = ["mcp", "serve"];
const UNSUPPORTED = `ardia computer: computer use through cua-driver needs ${SUPPORTED_PLATFORMS} here`;
const LINUX_ONLY = "ardia computer: display is Linux only: on macOS cua-driver drives the apps on your own desktop";
const NEXT_LINE = "next: ardia computer call list_windows '{}'";
const TARGETS = ["general", "claude-code", "codex", "cursor", "opencode"];
const PINNED_MESSAGE = `ardia computer: cua-driver is pinned at ${VERSION} and updates with the ardia command (the app installs new versions), not through cua's installer`;
const REFUSED: Record<string, string> = {
  update: PINNED_MESSAGE,
  channel: PINNED_MESSAGE,
  skills: "ardia computer: run `ardia skills install --target <agent>`; it installs cua-driver's skill pinned to this driver next to ardia's",
};
export const HELP = `usage: ardia computer <cua-driver command> [args]
       ardia computer setup
       ardia computer display on|off|status|run <program> [args]
       ardia computer mcp-config [--target general|claude-code|codex|cursor|opencode]

Operates native apps (computer use) on macOS and Linux (x86_64) through cua-driver ${VERSION} (github.com/trycua/cua,
MIT), pinned and checked by ardia. Use ardia browse for web pages in Ardia.

  setup        download the pinned driver and link a cua-driver command to this one. On macOS it puts CuaDriver.app
               in /Applications (macOS ties the Accessibility and Screen Recording permissions to it), then asks for
               the permissions; on Linux it picks how to reach a desktop (--route desktop|agent-display)
  display      Linux only: on [--size WxH], off, status or run <program> on the agent display, a headless sway
               session run as the systemd user service ardia-agent-display.service, for desktops cua-driver can't drive
  mcp-config   print the MCP server entry for an agent, pointing at ardia computer mcp
  help         cua-driver's own help (every other command goes to cua-driver unchanged)

Common commands: mcp, list-tools, describe <tool>, call <tool> '<json>', permissions status|grant, doctor, stop.
update, channel and skills are ardia's job here: the driver updates with ardia, and ardia skills install adds its skill.
`;
export function supported(): boolean {
  return host() !== undefined;
}

function linux(): boolean {
  return host() === "linux";
}

function linuxSpecs(): { linux: boolean } {
  return { linux: tools.platform.startsWith("linux-") };
}

type Failure = { text: string; code: string };

function failureOf(error: unknown): Failure | undefined {
  if (error instanceof Refused) return { text: error.message, code: error.code };
  if (error instanceof CalledProcessError) return { text: error.message, code: "driver_install_failed" };
  if (typeof (error as NodeJS.ErrnoException | undefined)?.errno === "number") return { text: osErrorText(error), code: "driver_install_failed" };
  return undefined;
}

function fail(io: CommandIo, code: string, lines: readonly string[], status = 1): number {
  for (const line of lines) io.err(line);
  io.errorCode = code;
  return status;
}

async function guarded(io: CommandIo, work: () => Promise<number | undefined>): Promise<number | undefined> {
  try {
    const status = await work();
    if (status !== undefined && status !== 0 && io.errorCode === undefined) io.errorCode = "driver_check_failed";
    return status;
  } catch (error) {
    const failure = failureOf(error);
    if (failure === undefined) throw error;
    return fail(io, failure.code, [`ardia computer: ${failure.text}`]);
  }
}

function parseFailed(io: CommandIo, parsed: { status: number; stdout: string; stderr: string }): number {
  if (parsed.status !== 0) io.errorCode = "usage_error";
  return io.exitWith(parsed);
}

async function setup(io: CommandIo, argv: readonly string[]): Promise<number> {
  const parsed = parseArgs("ardia computer setup", argv, linuxSpecs());
  if (!parsed.ok) return parseFailed(io, parsed);
  if (!supported()) return fail(io, "unsupported_platform", [UNSUPPORTED]);
  if (linux()) {
    const wanted = parsed.values.get("route");
    return linuxSetup(io, typeof wanted === "string" ? wanted : undefined);
  }
  const failed = await guarded(io, async () => {
    const recovered = await withApplicationsLock(async () => {
      if (!(await recover((line) => io.err(line)))) return false;
      io.out(await placeApp(await ensureDriver((line) => io.err(line))));
      return true;
    });
    if (!recovered) return 1;
    io.out(linkCommand());
    return undefined;
  });
  if (failed !== undefined) return failed;
  const dest = installedApp();
  if ((await quietlyOurs(dest)) && (await signedByCua(dest))) {
    if ((await runDriverQuietly(`${dest}/${APP_BINARY}`, "telemetry", "disable")) === 0) io.out("cua-driver telemetry off (cua-driver telemetry enable turns it back on)");
  }
  if (parsed.values.get("no_grant") === true || !(isatty(0) && isatty(1))) {
    io.out("next: ardia computer permissions grant");
    return 0;
  }
  io.out("Asking macOS for Cua Driver's Accessibility and Screen Recording permissions…");
  return runDriver(io, ["permissions", "grant"]);
}

const STOPPED_LINE = "stopped cua-driver's background service, which ran with another display; the next call starts it again";

function rememberDaemon(route: Route, found: DaemonIdentity | undefined): void {
  if (route.route !== "agent-display" || found === undefined || found.exe === undefined) return recordDaemon(undefined);
  recordDaemon({ pid: found.pid, exe: found.exe, socket: defaultSocket(), wayland: found.env === undefined ? null : (waylandSocketOf(found.env) ?? null) });
}

function routeLine(route: Route): string {
  return `route: ${route.route}; ${route.why}`;
}

function agentDisplayLines(): string[] {
  return ["apps: start them on the agent display with ardia computer display run <app> [args]"];
}

async function linuxSetup(io: CommandIo, wanted: string | undefined): Promise<number> {
  const failed = await guarded(io, async () =>
    withApplicationsLock(async () =>
      withLifecycleLock(async () => {
        const { binary, installed } = await ensureLinuxDriver((line) => io.err(line), true);
        io.out(`${installed ? "installed" : "current"} ${binary} (${VERSION})`);
        io.out(linkCommand());
        if ((await runDriverQuietly(binary, "telemetry", "disable")) === 0) io.out("cua-driver telemetry off (cua-driver telemetry enable turns it back on)");
        const route = await chooseRoute(wanted);
        io.route = route.kind;
        let env: Env;
        if (route.route === "agent-display") {
          env = agentDisplayEnv(driverEnv(), await displayOn(configuredSize() ?? DEFAULT_SIZE, (line) => io.out(line)), runtimeDir());
        } else {
          env = desktopEnv(await desktopSession(), route.kind);
          if (route.kind === "gnome_helper") {
            io.out("installing cua's GNOME helper (winrects@cua), which GNOME Shell needs to show cua-driver its windows:");
            await installGnomeHelper(env, (line) => io.out(line));
          }
        }
        saveRoute(route);
        const settled = await settleLinuxDaemon(binary, env);
        if (settled.outcome === "stopped") io.out(STOPPED_LINE);
        rememberDaemon(route, settled.outcome === "kept" ? settled.found : undefined);
        io.out(routeLine(route));
        if (route.route === "agent-display") for (const line of agentDisplayLines()) io.out(line);
        if (route.kind === "gnome_helper") io.out("then: log out and back in once, so GNOME Shell loads the helper");
        io.out(NEXT_LINE);
        return undefined;
      }),
    ),
  );
  return failed ?? 0;
}

async function linuxRefresh(io: CommandIo): Promise<number> {
  const route = readRoute();
  if (route === undefined) return 0;
  io.route = route.kind;
  const failed = await guardedAfterUpdate(() =>
    guarded(io, async () =>
      withApplicationsLock(async () => {
        let binary: string;
        try {
          binary = checkLinuxDriver();
        } catch (error) {
          if (!(error instanceof Refused)) throw error;
          const repaired = await ensureLinuxDriver((line) => io.err(line), true);
          binary = repaired.binary;
          io.out(`${repaired.installed ? "updated" : "repaired"} ${binary} (${VERSION})`);
        }
        await withLifecycleLock(async () => {
          const current = readRoute();
          if (current !== undefined) await settleLinuxDaemon(binary, await routeEnv(current, false));
        });
        return 0;
      }),
    ),
  );
  return failed ?? 0;
}

async function refresh(io: CommandIo): Promise<number> {
  if (!supported()) return 0;
  if (linux()) return linuxRefresh(io);
  const dest = installedApp();
  const failed = await guardedAfterUpdate(() => guarded(io, async () => {
    return withApplicationsLock(async () => {
      if (!(await recover((line) => io.err(line)))) return 1;
      if (!isDirectory(dest) || appVersion(dest) === VERSION || !(await installedByArdia(dest))) return 0;
      io.out(await placeApp(await ensureDriver((line) => io.err(line))));
      return 0;
    });
  }));
  return failed ?? 0;
}

export function mcpConfig(target: string): string {
  const command = ardiaCommand();
  const args = ["computer", "mcp"];
  if (target === "claude-code") {
    const entry = dumps(new Map<string, Value>([["command", command], ["args", args]]), "spaced", true);
    return `claude mcp add-json --scope user ${SERVER_NAME} ${shellQuote(entry)}`;
  }
  if (target === "codex") return `codex mcp add ${SERVER_NAME} -- ${shellJoin([command, ...args])}`;
  if (target === "opencode") {
    const server = new Map<string, Value>([["type", "local"], ["command", [command, ...args]], ["enabled", true]]);
    return dumps(new Map<string, Value>([["mcp", new Map<string, Value>([[SERVER_NAME, server]])]]), "indented", true);
  }
  const entry = new Map<string, Value>([["command", command], ["args", args]]);
  if (target === "cursor") entry.set("type", "stdio");
  return dumps(new Map<string, Value>([["mcpServers", new Map<string, Value>([[SERVER_NAME, entry]])]]), "indented", true);
}

const DISPLAY_USAGE = "usage: ardia computer display {on,off,status} [--size WIDTHxHEIGHT] | run <program> [args ...]";
const DISPLAY_HELP = `${DISPLAY_USAGE}

Linux only. The agent display is a headless sway session that ardia runs as the systemd user service ${UNIT}, for
desktops cua-driver can't drive (GNOME 50 and later, KDE Plasma, no desktop at all). Apps started on it with display
run open there, and ardia computer drives them.

  on       write its sway config and unit, start it and point ardia computer at it (--size, default ${DEFAULT_SIZE})
  off      stop and remove it; commands that need a display then stop until display on or setup --route desktop
  status   the route, the service's state, its size and its sockets
  run      start a program on it, with the same checked environment cua-driver gets (no shell)
`;

function displayUsage(io: CommandIo, message: string): number {
  io.errorCode = "usage_error";
  io.err(DISPLAY_USAGE);
  io.err(`ardia computer display: error: ${message}`);
  return 2;
}

type DisplayArgs = { verb: "on" | "off" | "status"; size: string | undefined } | { verb: "run"; program: string; args: string[] };

function displayArgs(argv: readonly string[]): DisplayArgs | string {
  const [verb, ...rest] = argv;
  if (verb === "run") {
    const [program, ...args] = rest;
    if (program === undefined || program === "") return "run needs a program: ardia computer display run <program> [args ...]";
    return { verb, program, args };
  }
  if (verb !== "on" && verb !== "off" && verb !== "status") return verb === undefined ? "the following arguments are required: on, off, status or run" : `argument {on,off,status,run}: invalid choice: '${verb}'`;
  let size: string | undefined;
  for (let at = 0; at < rest.length; at += 1) {
    const word = rest[at] as string;
    if (verb === "on" && (word === "--size" || word.startsWith("--size="))) {
      const value = word === "--size" ? rest[(at += 1)] : word.slice("--size=".length);
      if (value === undefined || value === "") return "argument --size: expected one argument";
      size = value;
      continue;
    }
    return `unrecognized arguments: ${rest.slice(at).join(" ")}`;
  }
  return { verb, size };
}

function serviceMayBeOnDisplay(agent: Env | undefined): boolean {
  const probe = daemonTools.probe(defaultSocket());
  if (probe.state === "absent") return false;
  if (probe.state === "ambiguous") return true;
  const found = daemonTools.identify(defaultSocket());
  if (found?.env === undefined) return true;
  const record = recordedDaemon();
  if (record !== undefined && record.pid === found.pid && record.exe === found.exe) return true;
  const runtime = privateRuntimeDir();
  const agentSocket = agent?.WAYLAND_DISPLAY === undefined || runtime === undefined ? undefined : join(runtime, agent.WAYLAND_DISPLAY);
  return agentSocket === undefined || waylandSocketOf(found.env) === agentSocket;
}

async function stopDisplayDaemon(io: CommandIo, agent: Env | undefined): Promise<boolean> {
  const probe = daemonTools.probe(defaultSocket());
  if (probe.state === "absent") return false;
  if (probe.state === "ambiguous") throw unreachable(probe.why);
  const found = daemonTools.identify(defaultSocket());
  if (found === undefined) {
    throw new Refused(`a service ardia can't identify is listening on ${defaultSocket()}, so ardia leaves the agent display up rather than strand it; stop that service and run ardia computer display off again`, "daemon_mismatch");
  }
  const runtime = privateRuntimeDir();
  const agentSocket = agent?.WAYLAND_DISPLAY === undefined || runtime === undefined ? undefined : join(runtime, agent.WAYLAND_DISPLAY);
  const record = recordedDaemon();
  const onDisplay = agentSocket !== undefined && found.env !== undefined && waylandSocketOf(found.env) === agentSocket;
  const recorded = record !== undefined && record.pid === found.pid && record.exe === found.exe && record.socket === defaultSocket();
  if (!onDisplay && !recorded) return false;
  const { binary } = await ensureLinuxDriver((line) => io.err(line), false);
  if (!ownedBy(found, binary)) return false;
  if (await stopIdentified(binary, driverEnv(), found.pid)) return true;
  throw new Refused(
    `the agent display's cua-driver service (pid ${found.pid}) didn't stop, so the agent display stays up; stop it (kill ${found.pid}) and run ardia computer display off again`,
    "daemon_mismatch",
  );
}

async function linuxGuarded(io: CommandIo, work: () => Promise<number | undefined>): Promise<number | undefined> {
  try {
    const status = await work();
    if (status !== undefined && status !== 0 && io.errorCode === undefined) io.errorCode = "driver_check_failed";
    return status;
  } catch (error) {
    if (error instanceof Refused) return fail(io, error.code, linuxRefusalLines(error));
    const failure = failureOf(error);
    if (failure === undefined) throw error;
    return fail(io, failure.code, [`ardia computer: ${failure.text}`]);
  }
}

async function displayStatus(io: CommandIo): Promise<number> {
  const route = readRoute();
  if (route !== undefined) io.route = route.kind;
  io.out(route === undefined ? "route: not set up (ardia computer setup picks one)" : routeLine(route));
  const state = await unitState();
  const installed = lexists(unitPath());
  if (state === undefined) io.out(`display: ${UNIT} ${installed ? "installed, " : ""}state unknown (systemctl --user didn't answer)`);
  else if (!installed && state.active === "not installed") io.out(`display: off (${UNIT} isn't installed; ardia computer display on starts it)`);
  else io.out(`display: ${UNIT} ${state.active}${state.enabled === "" ? "" : ` (${state.enabled})`}`);
  const size = configuredSize();
  if (size !== undefined) io.out(`size: ${size}`);
  const agent = readAgentEnv();
  if (agent !== undefined) {
    io.out(`sockets: WAYLAND_DISPLAY=${agent.WAYLAND_DISPLAY}${agent.DISPLAY ? ` DISPLAY=${agent.DISPLAY}` : ""}${agent.SWAYSOCK ? ` SWAYSOCK=${agent.SWAYSOCK}` : ""}`);
    io.out(`environment: ${envFilePath()}`);
  }
  if (installed) io.out(`config: ${swayConfigPath()}`);
  io.out(`service: cua-driver ${serviceAnswers() ? "listening" : "not running"} on ${defaultSocket()}`);
  if (installed && (await lingerOff())) io.out("advice: lingering is off, so the agent display stops when you log out; loginctl enable-linger $USER keeps it running");
  return 0;
}

async function displayRun(io: CommandIo, program: string, args: string[]): Promise<number> {
  let target: { path: string; env: Env } | undefined;
  const failed = await linuxGuarded(io, async () => {
    const env = agentDisplayEnv(driverEnv(), await withLifecycleLock(() => startAgentDisplay()), runtimeDir());
    if (program.includes("/") && lexists(program) && onPath(program, env) === undefined) {
      throw new Refused(`couldn't run ${program}: it exists but isn't an executable file`, "program_exec_failed");
    }
    const path = onPath(program, env);
    if (path === undefined) throw new Refused(`can't find the program ${program} (looked on PATH: ${env.PATH ?? ""})`, "program_not_found");
    target = { path, env };
    return undefined;
  });
  if (failed !== undefined || target === undefined) return io.errorCode === "program_exec_failed" ? 126 : (failed ?? 1);
  io.flush();
  const ran = await runAttached(target.path, [program, ...args], target.env);
  if (ran.spawnErrno !== undefined) {
    return fail(io, "program_exec_failed", [`ardia computer: couldn't run ${program}: [Errno ${ran.spawnErrno}] ${strerror(ran.spawnErrno)}`], ran.spawnErrno === osConstants.errno.ENOENT ? 127 : 126);
  }
  if (ran.status !== 0) io.errorCode = "program_exited";
  return ran.status;
}

async function display(io: CommandIo, argv: readonly string[]): Promise<number> {
  if (argv[0] === "-h" || argv[0] === "--help") {
    io.write(DISPLAY_HELP);
    return 0;
  }
  const args = displayArgs(argv);
  if (typeof args === "string") return displayUsage(io, args);
  let size: string | undefined;
  try {
    size = args.verb === "run" || args.size === undefined ? undefined : sizeOf(args.size);
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    return displayUsage(io, `argument --size: ${error.message}`);
  }
  if (!supported()) return fail(io, "unsupported_platform", [UNSUPPORTED]);
  if (!linux()) return fail(io, "unsupported_platform", [LINUX_ONLY]);
  if (args.verb === "status") return displayStatus(io);
  if (args.verb === "run") return displayRun(io, args.program, args.args);
  const failed = await linuxGuarded(io, async () =>
    withLifecycleLock(async () => {
      if (args.verb === "on") {
        const agent = await displayOn(size ?? configuredSize() ?? DEFAULT_SIZE, (line) => io.out(line));
        const route: Route = { route: "agent-display", kind: "agent_display", why: "chosen with ardia computer display on", chosen: "override" };
        saveRoute(route);
        io.route = route.kind;
        const probe = daemonTools.probe(defaultSocket());
        if (probe.state === "ambiguous") throw unreachable(probe.why);
        if (probe.state === "present") {
          const { binary } = await ensureLinuxDriver((line) => io.err(line), false);
          const settled = await settleLinuxDaemon(binary, agentDisplayEnv(driverEnv(), agent, runtimeDir()));
          if (settled.outcome === "stopped") io.out(STOPPED_LINE);
          rememberDaemon(route, settled.outcome === "kept" ? settled.found : undefined);
        }
        io.out(routeLine(route));
        for (const line of agentDisplayLines()) io.out(line);
        return undefined;
      }
      const current = agentDisplayState();
      const agent = current.state === "stale" ? undefined : current.agent;
      if (current.state === "busy" && serviceMayBeOnDisplay(agent)) throw busy(current.why);
      if (await stopDisplayDaemon(io, agent)) io.out("stopped cua-driver's background service, which ran on the agent display");
      const removed = await displayOff();
      io.out(removed ? `stopped and removed ${UNIT}` : `${UNIT} wasn't installed`);
      const route = readRoute();
      if (route?.route === "agent-display") {
        const off: Route = { route: "agent-display", kind: "agent_display", why: "the agent display is off (ardia computer display off)", chosen: "override" };
        saveRoute(off);
        io.route = off.kind;
        io.out(routeLine(off));
        io.out("next: ardia computer display on brings it back, or ardia computer setup --route desktop drives your own desktop");
      }
      return undefined;
    }),
  );
  return failed ?? 0;
}

function printMcpConfig(io: CommandIo, argv: readonly string[]): number {
  const parsed = parseArgs("ardia computer mcp-config", argv);
  if (!parsed.ok) return parseFailed(io, parsed);
  try {
    const target = parsed.values.get("target");
    io.out(mcpConfig(typeof target === "string" ? target : "general"));
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    return fail(io, error.code, [`ardia computer: ${error.message}`]);
  }
  return 0;
}

export type Exec = { binary: string; argv: string[]; env?: Record<string, string> };

function permissionsStatus(argv: readonly string[]): boolean {
  return argv[0] === "permissions" && (argv[1] === undefined || argv[1] === "status" || argv[1].startsWith("-"));
}

async function resolveBinary(io: CommandIo, argv: readonly string[]): Promise<{ binary: string; installed: boolean } | number> {
  const app = installedApp();
  try {
    if (needsRecovery()) await withApplicationsLock(async () => recover((line) => io.err(line)));
  } catch (error) {
    const failure = error instanceof CalledProcessError ? undefined : failureOf(error);
    if (failure === undefined) throw error;
    return fail(io, failure.code, [`ardia computer: ${failure.text}`]);
  }
  if (lexists(app)) {
    try {
      await verifyApp(app);
    } catch (error) {
      if (error instanceof Inconclusive) return fail(io, error.code, [`ardia computer: ${error.message}; try again`]);
      if (error instanceof Refused) return fail(io, error.code, [`ardia computer: ${error.message}. ardia won't run it: move it away and run ardia computer setup`]);
      throw error;
    }
    const notice = staleNotice(app);
    if (notice) io.err(notice);
    return { binary: `${app}/${APP_BINARY}`, installed: true };
  }
  if (argv.length > 0 && DAEMON_COMMANDS.includes(argv[0] as string)) return fail(io, "driver_not_installed", [notInstalledLine(tools.applications, `ardia computer ${argv[0]}`)]);
  try {
    return { binary: `${await ensureDriver((line) => io.err(line))}/${APP_BINARY}`, installed: false };
  } catch (error) {
    const failure = error instanceof CalledProcessError ? undefined : failureOf(error);
    if (failure === undefined) throw error;
    return fail(io, failure.code, [`ardia computer: ${failure.text}`]);
  }
}

const ARGUMENT_CHECK_TIMEOUT_S = 30;

type Stoppable = { signal: AbortSignal; status: () => number; release: () => void };

function stoppable(honorPriorInterrupt = true): Stoppable {
  const controller = new AbortController();
  let status = 130;
  const onInterrupt = () => {
    status = 130;
    controller.abort();
  };
  const onTerminate = () => {
    status = 143;
    controller.abort();
  };
  if (honorPriorInterrupt && interrupted()) controller.abort();
  process.on("SIGINT", onInterrupt);
  process.on("SIGTERM", onTerminate);
  return {
    signal: controller.signal,
    status: () => status,
    release: () => {
      process.off("SIGINT", onInterrupt);
      process.off("SIGTERM", onTerminate);
    },
  };
}

class OutputClosed extends Error {}

async function tell(io: CommandIo, lines: readonly string[], signal: AbortSignal): Promise<void> {
  io.flush();
  const text = lines.map((line) => `${inert(line)}\n`).join("");
  if ((await forward(2, text, signal)) === "stopped") throw new Stopped();
}

async function failSaying(io: CommandIo, code: string, lines: readonly string[], status: number, signal: AbortSignal): Promise<number> {
  io.errorCode = code;
  await tell(io, lines, signal);
  return status;
}

function signalName(number: number): string | undefined {
  return Object.entries(osConstants.signals).find(([, value]) => value === number)?.[0];
}

type Verdict = boolean | { code: string; lines: string[] };

type Context = {
  env: Record<string, string>;
  listening: () => Promise<boolean>;
  start: (signal: AbortSignal) => Promise<void>;
  reuse: () => Promise<Verdict>;
  startLines: (message: string, code: string) => string[];
  downLines: (ownSocket: boolean) => string[];
};

function macContext(): Context {
  return { env: driverEnv(), listening: () => daemonListening(), start: (signal) => startDaemon(installedApp(), signal), reuse: async () => true, startLines: daemonLines, downLines: daemonDownLines };
}

function refusalOf(error: unknown): { code: string; lines: string[] } {
  if (error instanceof Refused) return { code: error.code, lines: linuxRefusalLines(error) };
  const failure = failureOf(error);
  if (failure === undefined) throw error;
  return { code: failure.code, lines: [`ardia computer: ${failure.text}`] };
}

function linuxContext(binary: string, env: Env): Context {
  return {
    env,
    listening: async () => daemonTools.probe(defaultSocket()).state !== "absent",
    start: async (signal) => {
      await startLinuxDaemon(binary, env, signal);
    },
    reuse: async () => {
      try {
        return (await settleLinuxDaemon(binary, env)).outcome === "kept";
      } catch (error) {
        return refusalOf(error);
      }
    },
    startLines: (message) => linuxDaemonLines(message),
    downLines: linuxDaemonDownLines,
  };
}

async function argumentsRefused(io: CommandIo, binary: string, argv: readonly string[], signal: AbortSignal, context: Context): Promise<number | undefined> {
  const nowhere = join(tmpdir(), `ardia-cua-check-${process.pid}-${randomBytes(6).toString("hex")}.sock`);
  let checked;
  try {
    checked = await runTool([binary, ...argv, "--socket", nowhere], ARGUMENT_CHECK_TIMEOUT_S, context.env, signal);
  } catch (error) {
    if (error instanceof RunCancelled) throw new Stopped();
    return undefined;
  }
  if (checked.code === 1 && daemonDownIn(checked.stderr)) return undefined;
  io.flush();
  const shown = await forward(1, checked.stdout, signal);
  if (shown === "stopped") throw new Stopped();
  if (shown === "closed") throw new OutputClosed();
  if ((await forward(2, checked.stderr, signal)) === "stopped") throw new Stopped();
  if (checked.code === 0) return 0;
  const killedBy = checked.code < 0 ? (signalName(-checked.code) ?? `signal ${-checked.code}`) : undefined;
  const status = checked.code < 0 ? 128 + -checked.code : checked.code;
  io.errorCode = classifyDriverExit(argv[0] ?? "", status, checked.stderr, killedBy);
  return status;
}

async function ensureDaemon(io: CommandIo, binary: string, argv: readonly string[], signal: AbortSignal, context: Context): Promise<number | undefined> {
  if (signal.aborted) throw new Stopped();
  if (await context.listening()) {
    const verdict = await context.reuse();
    if (verdict === true) return undefined;
    if (verdict !== false) return failSaying(io, verdict.code, verdict.lines, 1, signal);
  }
  const refused = await argumentsRefused(io, binary, argv, signal, context);
  if (refused !== undefined) return refused;
  try {
    await context.start(signal);
  } catch (error) {
    if (!(error instanceof DaemonFailure)) throw error;
    return failSaying(io, error.code, context.startLines(error.message, error.code), 1, signal);
  }
  const report = await readGrants(binary, signal, context.env);
  const code = report?.running ? permissionCode(report.grants) : undefined;
  if (report?.running && code !== undefined) return failSaying(io, code, permissionLines(installedApp(), report.grants), 1, signal);
  return undefined;
}

async function grantsAfterFailure(binary: string, signal: AbortSignal, env: Record<string, string>): Promise<{ code: string; grants?: Grants } | undefined> {
  const report = await readGrants(binary, signal, env);
  if (report === undefined) return undefined;
  if (!report.running) return { code: "daemon_not_running" };
  const code = permissionCode(report.grants);
  return code === undefined ? undefined : { code, grants: report.grants };
}

async function stoppably(io: CommandIo, work: (signal: AbortSignal) => Promise<number | undefined>, honorPriorInterrupt = true): Promise<number | undefined> {
  const stop = stoppable(honorPriorInterrupt);
  try {
    const status = await work(stop.signal);
    if (stop.signal.aborted) throw new Stopped();
    return status;
  } catch (error) {
    if (error instanceof OutputClosed) return fail(io, "stdout_closed", [], 141);
    if (!(error instanceof Stopped)) throw error;
    return fail(io, "interrupted", [], stop.status());
  } finally {
    stop.release();
  }
}

async function guidance(io: CommandIo, binary: string, argv: readonly string[], ran: Supervised, ownSocket: boolean, signal: AbortSignal, context: Context): Promise<number> {
  const command = argv[0] ?? "";
  if (ran.status === 0 && ran.signal === undefined) {
    if (permissionsStatus(argv)) {
      const report = await readGrants(binary, signal, context.env);
      if (report?.running && permissionCode(report.grants) !== undefined) await tell(io, permissionLines(installedApp(), report.grants), signal);
    }
    return 0;
  }
  let code = classifyDriverExit(command, ran.status, ran.stderr, ran.signal);
  let grants = ran.signal === undefined && code !== "bad_arguments" ? missingGrantsIn(ran.stderr) : undefined;
  if (!ownSocket && grants === undefined && code !== "bad_arguments" && code !== "driver_signal") {
    const found = await grantsAfterFailure(binary, signal, context.env);
    if (found !== undefined) {
      code = found.code;
      grants = found.grants;
    }
  }
  if (grants !== undefined) return failSaying(io, code, permissionLines(installedApp(), grants), ran.status, signal);
  if (code === "daemon_not_running") return failSaying(io, code, context.downLines(ownSocket), ran.status, signal);
  io.errorCode = code;
  return ran.status;
}

async function runSupervised(io: CommandIo, binary: string, installed: boolean, argv: readonly string[], context: Context): Promise<number> {
  const command = argv[0] ?? "";
  if (installed && command === "call" && !explicitSocket(argv) && !argv.some((word) => word === "-h" || word === "--help")) {
    const settled = await stoppably(io, (signal) => ensureDaemon(io, binary, argv, signal, context));
    if (settled !== undefined) return settled;
  }
  return dispatchSupervised(io, binary, installed, argv, context);
}

async function dispatchSupervised(io: CommandIo, binary: string, installed: boolean, argv: readonly string[], context: Context): Promise<number> {
  const command = argv[0] ?? "";
  const guided = installed && (command === "call" || command === "permissions");
  const ownSocket = explicitSocket(argv);
  io.flush();
  const ran = await supervise(binary, [binary, ...argv], context.env);
  if (ran.spawnErrno !== undefined) return fail(io, "driver_spawn_failed", [`${pythonOsError(ran.spawnErrno)}: [Errno ${ran.spawnErrno}] ${strerror(ran.spawnErrno)}: '${binary}'`]);
  if (ran.stdoutClosed) return fail(io, "stdout_closed", [], 141);
  if (!guided) {
    if (ran.status === 0 && ran.signal === undefined) return 0;
    io.errorCode = classifyDriverExit(command, ran.status, ran.stderr, ran.signal);
    return ran.status;
  }
  return (await stoppably(io, (signal) => guidance(io, binary, argv, ran, ownSocket, signal, context), false)) as number;
}

function helpAsked(argv: readonly string[]): boolean {
  return argv.some((word) => word === "-h" || word === "--help");
}

function linuxRefusalLines(error: Refused): string[] {
  if (error.code === "driver_unverified") return [`ardia computer: ${error.message}. ardia won't run it: run ardia computer setup to fetch it again`];
  if (error.code === "driver_not_executable") return [`ardia computer: ${error.message}, so ardia won't run it.`, "  fix: ardia computer setup   (checks the file again and restores the permission)"];
  return [`ardia computer: ${error.message}`];
}

type Endpoint = { route: Route; env: Env; found: DaemonIdentity };

async function readyEndpoint(binary: string): Promise<Endpoint | undefined> {
  const route = readRoute();
  if (route === undefined) return undefined;
  const env = await routeEnv(route, false);
  if (route.route === "agent-display" && env.WAYLAND_DISPLAY === undefined) return undefined;
  if (daemonTools.probe(defaultSocket()).state !== "present") return undefined;
  const found = daemonTools.identify(defaultSocket());
  if (found === undefined || !daemonMatches(found, binary, env)) return undefined;
  return { route, env, found };
}

const CHANGED_UNDER_US = "the background service changed while ardia handed the call to it; run the command again";

async function linuxCall(io: CommandIo, binary: string, argv: readonly string[]): Promise<number> {
  let lock = await takeLifecycleLock(false);
  try {
    let endpoint = await readyEndpoint(binary);
    if (endpoint === undefined) {
      lock.release();
      lock = await takeLifecycleLock(true);
      const route = readRoute();
      if (route === undefined) return fail(io, "driver_not_installed", [linuxNotInstalledLine(`ardia computer ${argv[0] ?? "call"}`)]);
      io.route = route.kind;
      const context = linuxContext(binary, await routeEnv(route, true));
      const settled = await stoppably(io, (signal) => ensureDaemon(io, binary, argv, signal, context));
      if (settled !== undefined) return settled;
      const started = daemonTools.identify(defaultSocket());
      rememberDaemon(route, started);
      await lock.share();
      endpoint = await readyEndpoint(binary);
      if (endpoint === undefined || endpoint.route.route !== route.route || endpoint.found.pid !== started?.pid) return fail(io, "daemon_mismatch", [`ardia computer: ${CHANGED_UNDER_US}`]);
    }
    io.route = endpoint.route.kind;
    return await dispatchSupervised(io, binary, true, argv, linuxContext(binary, endpoint.env));
  } finally {
    lock.release();
  }
}

const CHILD_GRACE_MS = 2000;
const DRAIN_GRACE_MS = 500;

function waitFor<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), ms);
    void promise.then((value) => {
      clearTimeout(timer);
      resolve(value);
    });
  });
}

async function linuxServe(io: CommandIo, binary: string, argv: readonly string[]): Promise<number> {
  const stop = stoppable();
  let lock: LifecycleLock | undefined;
  let child: ChildProcess | undefined;
  let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  let exited!: (value: { code: number | null; signal: NodeJS.Signals | null }) => void;
  const exitSeen = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => (exited = resolve));
  let running: Promise<Supervised> | undefined;
  const abandon = async () => {
    if (child !== undefined && exit === undefined) {
      try {
        child.kill("SIGKILL");
      } catch {}
      await waitFor(exitSeen, CHILD_GRACE_MS);
    }
    child?.stdout?.destroy();
    child?.stderr?.destroy();
  };
  try {
    lock = await takeLifecycleLock(true, driverEnv(), stop.signal);
    const route = readRoute();
    if (route === undefined) return fail(io, "driver_not_installed", [linuxNotInstalledLine("ardia computer serve")]);
    io.route = route.kind;
    const env = await routeEnv(route, true, driverEnv(), stop.signal);
    if (stop.signal.aborted) throw new Stopped();
    const settled = await settleLinuxDaemon(binary, env);
    if (settled.outcome === "kept") {
      rememberDaemon(route, settled.found);
      io.out(`ardia computer: Cua Driver's background service is already running for this route on ${defaultSocket()} (pid ${settled.found.pid}); nothing to start`);
      return 0;
    }
    if (stop.signal.aborted) throw new Stopped();
    io.flush();
    running = supervise(binary, [binary, ...argv, "--socket", defaultSocket()], env, {
      onSpawn: (spawned) => (child = spawned),
      onExit: (code, signal) => {
        exit = { code, signal };
        exited(exit);
      },
    });
    let spawnErrno: number | undefined;
    void running.then((result) => (spawnErrno = result.spawnErrno));
    try {
      const found = await readyChild(
        { get pid() { return child?.pid; } },
        binary,
        env,
        undefined,
        () => (spawnErrno === undefined ? undefined : `couldn't start ${binary} serve: [Errno ${spawnErrno}] ${strerror(spawnErrno)}`),
        () => (exit === undefined ? undefined : (exit.code ?? 128 + (osConstants.signals[exit.signal as NodeJS.Signals] ?? 0))),
        stop.signal,
      );
      rememberDaemon(route, found);
    } catch (error) {
      await abandon();
      if (error instanceof DaemonFailure) return fail(io, error.code, linuxDaemonLines(error.message));
      throw error;
    }
  } catch (error) {
    if (error instanceof Stopped || stop.signal.aborted) return fail(io, "interrupted", [], stop.status());
    throw error;
  } finally {
    lock?.release();
    stop.release();
  }
  const ended = await exitSeen;
  const ran = await waitFor(running, DRAIN_GRACE_MS);
  if (ran === undefined) {
    child?.stdout?.destroy();
    child?.stderr?.destroy();
  }
  if (ran?.stdoutClosed) return fail(io, "stdout_closed", [], 141);
  const status = ended.code ?? 128 + (osConstants.signals[ended.signal as NodeJS.Signals] ?? 0);
  if (status === 0) return 0;
  io.errorCode = classifyDriverExit("serve", status, ran?.stderr ?? "", ended.signal ?? undefined);
  return status;
}

async function linuxStop(io: CommandIo, binary: string, argv: readonly string[], route: Route | undefined): Promise<number> {
  const lock = await takeLifecycleLock(true);
  try {
    const env = route === undefined ? driverEnv() : await routeEnv(route, false);
    const status = await runSupervised(io, binary, route !== undefined, argv, linuxContext(binary, env));
    if (status === 0 && route !== undefined) recordDaemon(undefined);
    return status;
  } finally {
    lock.release();
  }
}

async function runLinuxDriver(io: CommandIo, argv: readonly string[]): Promise<number> {
  const command = argv[0] ?? "";
  const ownChoice = helpAsked(argv) || explicitSocket(argv);
  const managed = DAEMON_COMMANDS.includes(command) && !ownChoice;
  const early = readRoute();
  if (early !== undefined) io.route = early.kind;
  if (managed && early === undefined) return fail(io, "driver_not_installed", [linuxNotInstalledLine(`ardia computer ${command}`)]);
  try {
    const binary = (await ensureLinuxDriver((line) => io.err(line), false)).binary;
    if (managed && command === "call") return await linuxCall(io, binary, argv);
    if (managed && command === "serve") return await linuxServe(io, binary, argv);
    if (command === "stop" && !ownChoice) return await linuxStop(io, binary, argv, early);
    let env: Env;
    let route = early;
    if (managed) {
      const chosen = await withLifecycleLock(async () => {
        const current = readRoute();
        return current === undefined ? undefined : { route: current, env: await routeEnv(current, true) };
      });
      if (chosen === undefined) return fail(io, "driver_not_installed", [linuxNotInstalledLine(`ardia computer ${command}`)]);
      route = chosen.route;
      io.route = route.kind;
      env = chosen.env;
    } else env = route === undefined ? driverEnv() : await routeEnv(route, false);
    if (HANDED_OVER.includes(command)) {
      const handed = managed && command === "mcp" && !argv.includes("--direct") ? [...argv, "--direct"] : [...argv];
      io.exec = { binary, argv: [binary, ...handed], env };
      return 0;
    }
    return await runSupervised(io, binary, route !== undefined, argv, linuxContext(binary, env));
  } catch (error) {
    const refused = refusalOf(error instanceof CalledProcessError ? new Refused(error.message, "driver_install_failed") : error);
    return fail(io, refused.code, refused.lines);
  }
}

async function runDriver(io: CommandIo, argv: readonly string[]): Promise<number> {
  if (!supported()) return fail(io, "unsupported_platform", [UNSUPPORTED]);
  if (linux()) return runLinuxDriver(io, argv);
  const resolved = await resolveBinary(io, argv);
  if (typeof resolved === "number") return resolved;
  const { binary, installed } = resolved;
  if (argv.length > 0 && HANDED_OVER.includes(argv[0] as string)) {
    io.exec = { binary, argv: [binary, ...argv] };
    return 0;
  }
  return runSupervised(io, binary, installed, argv, macContext());
}

export async function computerMain(io: CommandIo, argv: readonly string[]): Promise<number> {
  const first = argv[0];
  if (first === undefined || first === "-h" || first === "--help") {
    io.write(HELP);
    return 0;
  }
  if (first === "setup") return setup(io, argv.slice(1));
  if (first === "mcp-config") return printMcpConfig(io, argv.slice(1));
  if (first === "display") return display(io, argv.slice(1));
  if (first === "refresh" && argv.length === 1) return refresh(io);
  if (first in REFUSED && Object.hasOwn(REFUSED, first)) return fail(io, "driver_command_refused", [REFUSED[first] as string], 2);
  return runDriver(io, first === "help" ? ["--help", ...argv.slice(1)] : argv);
}

export function execDriver(exec: Exec): never {
  return execProgram(exec.binary, exec.argv, exec.env ?? driverEnv());
}

export { inert, label, DRIVER_COMMANDS };
