import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import "./libc-loaded.ts";
import { parseConfig } from "../src/browse/daemon/config.ts";
import { Daemon } from "../src/browse/daemon/server.ts";
import { awaitDaemon, DaemonDidNotStart, spawnDaemon } from "../src/browse/daemon/spawn.ts";
import { browseDir, closeFd } from "../src/browse/paths.ts";
import { dumps } from "../src/json.ts";
import { config, keyOf, scratch, type Scratch } from "./m3/daemon-helpers.ts";

setDefaultTimeout(30_000);

const TS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = process.env["ARDIA_T204_BIN"] ?? path.join(TS_DIR, "dist", "ardia-ts");
const CORE = process.env["ARDIA_T204_CORE"] ?? path.join(TS_DIR, "dist", "ardia-core");
const ADDON = path.join(TS_DIR, "dist", "ardia-libc.so");

const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  for (const step of cleanups.splice(0).reverse()) {
    try {
      await step();
    } catch {}
  }
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(check: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await Bun.sleep(20);
  }
  return check();
}

function tempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join("/tmp", prefix)));
  fs.chmodSync(dir, 0o700);
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

type Mock = { dir: string; seen: Record<string, unknown>[] };

async function mockDaemon(session: string, build: string, onRequest: (req: Record<string, unknown>, socket: net.Socket) => void): Promise<Mock> {
  const dir = tempDir("ardia-t204-dl-");
  const browse = path.join(dir, "Browse");
  fs.mkdirSync(browse, { mode: 0o700 });
  const key = crypto.createHash("sha256").update(Buffer.from(`\0token:${dir}\0${session}\0build:${build}`, "utf8")).digest("hex").slice(0, 24);
  const sockPath = path.join(browse, `${key}.sock`);
  const seen: Record<string, unknown>[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        const req = JSON.parse(line) as Record<string, unknown>;
        seen.push(req);
        onRequest(req, socket);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(sockPath, resolve));
  fs.chmodSync(sockPath, 0o600);
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { dir, seen };
}

async function stdio(exe: string, dir: string, session: string, build: string, lines: string[], env: Record<string, string> = {}): Promise<{ code: number; results: Map<string, Record<string, unknown>> }> {
  const proc = Bun.spawn([exe, "browse", "--session", session, "stdio"], {
    env: { ...process.env, ARDIA_DATA_DIR: dir, ARDIA_BROWSE_BUILD: build, ...env },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  cleanups.push(() => {
    try {
      proc.kill("SIGKILL");
    } catch {}
  });
  for (const line of lines) proc.stdin.write(`${line}\n`);
  await proc.stdin.end();
  const [code, stdout] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
  const results = new Map<string, Record<string, unknown>>();
  for (const raw of stdout.split("\n")) {
    if (!raw.trim()) continue;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    results.set(String(parsed["id"]), parsed);
  }
  return { code, results };
}

const CLIENTS: [string, string][] = [
  ["native", BIN],
  ["bun", CORE],
];

describe("stdio clients give every sent request a deadline", () => {
  for (const [label, exe] of CLIENTS) {
    test(`${label}: a daemon that never answers ends each request; a mutating one reports an unknown outcome`, async () => {
      const mock = await mockDaemon("stall", "t204-stall", () => {});
      const started = performance.now();
      const { results } = await stdio(exe, mock.dir, "stall", "t204-stall", [JSON.stringify({ id: "m", argv: ["click", "#buy"] }), JSON.stringify({ id: "r", argv: ["get", "title"] })], {
        ARDIA_TEST_STDIO_DEADLINE_MS: "300",
      });
      expect(performance.now() - started).toBeLessThan(10_000);
      expect(results.get("m")).toMatchObject({ ok: false, exit: 1, code: "outcome_unknown" });
      expect(String(results.get("m")?.["error"])).toContain("the outcome of `click` is unknown");
      expect(results.get("r")).toMatchObject({ ok: false, exit: 2, code: "daemon_timeout" });
      expect(mock.seen.filter((req) => Array.isArray(req["argv"])).length).toBe(2);
    });

    test(`${label}: a daemon that drops the connection after taking a mutating request reports an unknown outcome`, async () => {
      const mock = await mockDaemon("drop", "t204-drop", (req, socket) => {
        if (Array.isArray(req["argv"]) && (req["argv"] as string[])[0] === "click") setTimeout(() => socket.destroy(), 50);
      });
      const { results } = await stdio(exe, mock.dir, "drop", "t204-drop", [JSON.stringify({ id: "r", argv: ["get", "title"] }), JSON.stringify({ id: "m", argv: ["click", "#buy"] })]);
      expect(results.get("m")).toMatchObject({ ok: false, exit: 1, code: "outcome_unknown" });
      expect(results.get("r")?.["code"]).not.toBe("outcome_unknown");
      expect(results.get("r")).toMatchObject({ ok: false });
    });
  }
});

function fakeCore(dir: string): { program: string; pidFile: string } {
  const pidFile = path.join(dir, "fake-daemon.pid");
  const program = path.join(dir, "ardia-core");
  fs.writeFileSync(program, `#!/bin/sh\necho $$ > '${pidFile}'\nexec sleep 600\n`, { mode: 0o755 });
  return { program, pidFile };
}

function trackPid(pidFile: string): void {
  cleanups.push(() => {
    try {
      const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
      if (pid > 0 && alive(pid)) process.kill(pid, "SIGKILL");
    } catch {}
  });
}

describe("a daemon start that never becomes ready leaves no daemon behind", () => {
  test("native launcher: an interrupt while waiting kills the daemon it started", async () => {
    const dir = tempDir("ardia-t204-launch-");
    const home = path.join(dir, "home");
    fs.mkdirSync(home, { mode: 0o700 });
    fs.mkdirSync(path.join(dir, "Browse"), { mode: 0o700 });
    const { pidFile } = fakeCore(dir);
    trackPid(pidFile);
    const launcher = path.join(dir, "ardia");
    fs.copyFileSync(BIN, launcher);
    fs.chmodSync(launcher, 0o755);
    fs.copyFileSync(ADDON, path.join(dir, "ardia-libc.so"));
    const env: Record<string, string> = {};
    for (const [name, value] of Object.entries(process.env)) {
      if (value !== undefined && !name.startsWith("ARDIA_") && !name.startsWith("AGENT_BROWSER_")) env[name] = value;
    }
    env["HOME"] = home;
    env["ARDIA_TELEMETRY"] = "off";
    env["LANG"] = env["LANG"] || "en_US.UTF-8";
    const child = spawn(launcher, ["browse", "--session", "t204", "--port", "9", "--data-dir", dir, "get", "title"], { env, stdio: ["ignore", "ignore", "ignore"] });
    cleanups.push(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
    });
    expect(await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8").trim() !== "", 5_000)).toBe(true);
    const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
    expect(pid).not.toBe(child.pid);
    expect(alive(pid)).toBe(true);
    child.kill("SIGINT");
    await new Promise<void>((resolve) => (child.exitCode !== null || child.signalCode !== null ? resolve() : child.once("exit", () => resolve())));
    expect(await until(() => !alive(pid), 3_000)).toBe(true);
  });

  test("Bun spawnDaemon: a start that times out kills the daemon's process group", async () => {
    const found: Scratch = scratch();
    cleanups.push(() => found.done());
    const { program, pidFile } = fakeCore(found.root);
    trackPid(pidFile);
    const key = keyOf("never-ready");
    const dir = browseDir(found.data);
    cleanups.push(() => closeFd(dir));
    const spawned = spawnDaemon(dir, key, config(found.data, "never-ready"), { kind: "ts", program });
    const failure = await awaitDaemon(dir, key, spawned, async () => null, 600).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(DaemonDidNotStart);
    expect(fs.existsSync(pidFile)).toBe(true);
    const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
    expect(await until(() => !alive(pid), 3_000)).toBe(true);
  });
});

describe("an idle persistent connection does not keep the daemon alive", () => {
  test("the daemon idles out while a stdio client stays connected with nothing in flight", async () => {
    const dir = tempDir("ardia-t204-idle-");
    const browse = path.join(dir, "Browse");
    fs.mkdirSync(browse, { mode: 0o700 });
    const key = "0123456789abcdef01234567";
    const cfg = new Map<string, unknown>([
      ["session", "idle"],
      ["namespace", "default"],
      ["key", key],
      ["data_root", dir],
      ["ws", null],
      ["port", null],
      ["data_dir", null],
      ["endpoint_label", "test"],
      ["idle_timeout_ms", 100n],
      ["debug", false],
      ["no_auto_dialog", false],
      ["pin_tab", null],
      ["for_plugin", false],
      ["owner", key],
    ]);
    const daemon = new Daemon(parseConfig(dumps(cfg as never, "spaced")));
    cleanups.push(() => {
      if (daemon.lockFd !== null) closeFd(daemon.lockFd);
      closeFd(daemon.dirFd);
    });
    (daemon as unknown as { encodeRequest: (req: Record<string, unknown>, stop: AbortController, reqId: number | null) => Promise<Buffer> }).encodeRequest = async (_req, _stop, reqId) =>
      Buffer.from(`${JSON.stringify({ exit: 0, out: "ok\n", err: "", req_id: reqId })}\n`, "utf8");
    const sockPath = path.join(browse, "idle.sock");
    const server = net.createServer((socket) => void daemon.handle(socket));
    await new Promise<void>((resolve) => server.listen(sockPath, resolve));
    const client = net.connect(sockPath);
    cleanups.push(async () => {
      client.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    let replied = "";
    client.on("data", (chunk) => (replied += chunk.toString("utf8")));
    client.on("error", () => {});
    await new Promise<void>((resolve) => client.once("connect", () => resolve()));
    client.write(`${JSON.stringify({ keep_alive: true, req_id: 1, argv: ["get", "title"], options: {} })}\n`);
    expect(await until(() => replied.includes('"req_id":1'), 3_000)).toBe(true);
    const internals = daemon as unknown as { pending: number; last: number; idleLimit: number; persistentSockets: Set<unknown>; stopped: Promise<void> };
    expect(await until(() => internals.pending === 0, 10_000)).toBe(true);
    expect(internals.persistentSockets.size).toBe(1);
    expect(client.destroyed).toBe(false);
    let stopped = false;
    void internals.stopped.then(() => {
      stopped = true;
    });
    await daemon.idleTick(internals.last + internals.idleLimit / 2);
    await Promise.resolve();
    expect(stopped).toBe(false);
    await daemon.idleTick(internals.last + internals.idleLimit + 1);
    expect(await Promise.race([internals.stopped.then(() => true), Bun.sleep(5_000).then(() => false)])).toBe(true);
    expect(internals.persistentSockets.size).toBe(1);
  });
});
