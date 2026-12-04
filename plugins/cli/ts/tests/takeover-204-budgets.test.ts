import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseConfig } from "../src/browse/daemon/config.ts";
import { Daemon, ResponseBudget, type ResponseLimits, type Timers } from "../src/browse/daemon/server.ts";
import { Link } from "../src/browse/exchange.ts";
import { MAX_PENDING_BYTES } from "../src/browse/stdio-client.ts";
import { dumps } from "../src/json.ts";
import { loadLibc } from "../src/libc.ts";

setDefaultTimeout(60_000);

const TS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST = process.env["ARDIA_TEST_DIST"] ?? path.join(TS_DIR, "dist");
const NATIVE = path.join(DIST, "ardia-ts");
const CORE = path.join(DIST, "ardia-core");
const LINE_BYTES = 1024 * 1024;
const LINES = 48;

const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  for (const step of cleanups.splice(0).reverse()) await step();
});

function scratch(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join("/tmp", prefix)));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function requestLine(index: number): string {
  return `${JSON.stringify({ id: index, argv: ["get", "x".repeat(LINE_BYTES)] })}\n`;
}

async function acceptedLines(child: ChildProcess): Promise<number> {
  const stdin = child.stdin as NodeJS.WritableStream;
  stdin.on("error", () => {});
  let accepted = 0;
  for (let index = 0; index < LINES; index += 1) {
    const flushed = await Promise.race([
      new Promise<boolean>((resolve) => stdin.write(requestLine(index), () => resolve(true))),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1500)),
    ]);
    if (!flushed) break;
    accepted += 1;
  }
  return accepted;
}

function watchChild(child: ChildProcess): void {
  child.stdout?.resume();
  child.stderr?.resume();
  cleanups.push(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  });
}

async function silentDaemon(session: string, build: string): Promise<string> {
  const dir = scratch("ardia-t204-bud-");
  const browse = path.join(dir, "Browse");
  fs.mkdirSync(browse, { mode: 0o700, recursive: true });
  const seed = Buffer.from(`\0token:${dir}\0${session}\0build:${build}`, "utf8");
  const key = crypto.createHash("sha256").update(seed).digest("hex").slice(0, 24);
  const sockPath = path.join(browse, `${key}.sock`);
  const sockets = new Set<net.Socket>();
  const server = net.createServer({ pauseOnConnect: true }, (socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
  });
  await new Promise<void>((resolve) => server.listen(sockPath, resolve));
  fs.chmodSync(sockPath, 0o600);
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return dir;
}

describe("stdio clients hold their input once the bytes waiting for the daemon reach the budget", () => {
  test("the Bun stdio client stops reading stdin while its link to a daemon that isn't reading is backed up", async () => {
    const dir = await silentDaemon("bud", "t204-bud");
    const child = spawn(CORE, ["browse", "--session", "bud", "stdio"], {
      env: { ...process.env, ARDIA_DATA_DIR: dir, ARDIA_BROWSE_BUILD: "t204-bud" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    watchChild(child);
    const accepted = await acceptedLines(child);
    expect(accepted).toBeGreaterThan(2);
    expect(accepted * LINE_BYTES).toBeLessThan(MAX_PENDING_BYTES + 8 * LINE_BYTES);
  });

  test("the native stdio client stops reading stdin while its daemon is still starting", async () => {
    const dir = scratch("ardia-t204-cold-");
    const bin = path.join(dir, "bin");
    fs.mkdirSync(bin);
    fs.copyFileSync(NATIVE, path.join(bin, "ardia"));
    fs.chmodSync(path.join(bin, "ardia"), 0o755);
    fs.copyFileSync(path.join(DIST, "ardia-libc.so"), path.join(bin, "ardia-libc.so"));
    fs.writeFileSync(path.join(bin, "ardia-core"), "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });
    const data = path.join(dir, "data");
    fs.mkdirSync(data, { mode: 0o700 });
    const child = spawn(path.join(bin, "ardia"), ["browse", "--session", "cold", "stdio"], {
      env: { ...process.env, ARDIA_DATA_DIR: data },
      stdio: ["pipe", "pipe", "pipe"],
    });
    watchChild(child);
    const accepted = await acceptedLines(child);
    expect(accepted).toBeGreaterThan(2);
    expect(accepted * LINE_BYTES).toBeLessThan(16 * 1024 * 1024 + 8 * LINE_BYTES);
  });
});

describe("the link counts the bytes it still has to write", () => {
  test("queued bytes follow partial writes and the drained hook fires as bytes leave", () => {
    const link = new Link();
    let room = 0;
    const socket = {
      write(bytes: Uint8Array): number {
        const wrote = Math.min(room, bytes.length);
        room -= wrote;
        return wrote;
      },
      pause() {},
      resume() {},
      terminate() {},
    };
    link.socket = socket as unknown as Link["socket"];
    let drained = 0;
    link.onDrained = () => {
      drained += 1;
    };
    link.send(Buffer.alloc(1000, 0x61));
    link.send(Buffer.alloc(500, 0x62));
    expect(link.queuedBytes).toBe(1500);
    room = 300;
    link.drain();
    expect(link.queuedBytes).toBe(1200);
    expect(drained).toBe(1);
    room = 5000;
    link.drain();
    expect(link.queuedBytes).toBe(0);
    expect(drained).toBe(2);
  });
});

class StallTimers implements Timers {
  set(): unknown {
    return 0;
  }

  clear(): void {}
}

function fakeSocket(stall: { on: boolean; held: (() => void)[] }) {
  return Object.assign(new EventEmitter(), {
    destroyed: false,
    write(_chunk: Buffer, cb?: (err?: Error | null) => void) {
      if (stall.on) stall.held.push(() => cb?.(null));
      else cb?.(null);
      return true;
    },
    destroy() {
      this.destroyed = true;
    },
  });
}

describe("reply bytes are charged against the daemon-wide budget before a reply is built", () => {
  test("a reservation that doesn't fit waits for room and never evicts another connection", async () => {
    const limits: ResponseLimits = { connection: 600 * 1024, daemon: 1024 * 1024, highWater: 512 * 1024, lowWater: 128 * 1024, progressTimeout: 3600 };
    const budget = new ResponseBudget(
      () => limits,
      () => new StallTimers(),
    );
    const stall = { on: true, held: [] as (() => void)[] };
    const first = budget.open(fakeSocket(stall) as unknown as net.Socket);
    const second = budget.open(fakeSocket(stall) as unknown as net.Socket);
    const firstWrite = first.write(Buffer.alloc(500 * 1024, 0x61));
    let granted = false;
    const stop = new AbortController();
    const waiting = budget.reserve(second, 600 * 1024, stop.signal).then((release) => {
      granted = true;
      return release;
    });
    await Bun.sleep(30);
    expect(granted).toBe(false);
    expect(budget.total + budget.reserved).toBeLessThanOrEqual(limits.daemon);
    expect(first.dead).toBe(false);
    stall.on = false;
    for (const finish of stall.held.splice(0)) finish();
    await firstWrite;
    const release = await waiting;
    expect(granted).toBe(true);
    expect(second.reserved).toBe(600 * 1024);
    release();
    expect(budget.reserved).toBe(0);
    first.close();
    second.close();
  });

  test("a daemon reply waits for daemon-wide room instead of being built and evicting a stalled connection", async () => {
    loadLibc(path.join(TS_DIR, "dist", "ardia-libc.so"));
    const tmp = scratch("ardia-t204-dw-");
    fs.mkdirSync(path.join(tmp, "Browse"), { recursive: true, mode: 0o700 });
    fs.chmodSync(tmp, 0o700);
    const key = "aabbccddeeff001122334455";
    const cfg = new Map<string, unknown>([
      ["session", "t204-dw"],
      ["namespace", "default"],
      ["key", key],
      ["data_root", tmp],
      ["ws", null],
      ["port", null],
      ["data_dir", null],
      ["endpoint_label", "test"],
      ["idle_timeout_ms", 60000n],
      ["debug", false],
      ["no_auto_dialog", false],
      ["pin_tab", null],
      ["for_plugin", false],
      ["owner", key],
    ]);
    const daemon = new Daemon(parseConfig(dumps(cfg as never, "spaced")));
    cleanups.push(() => {
      if (daemon.lockFd !== null) fs.closeSync(daemon.lockFd);
      fs.closeSync(daemon.dirFd);
    });
    daemon.responseLimits = { connection: 800 * 1024, daemon: 1024 * 1024, highWater: 700 * 1024, lowWater: 128 * 1024, progressTimeout: 3600 };
    daemon.timers = new StallTimers();
    const reply = "z".repeat(600 * 1024);
    (daemon as unknown as { execute: () => Promise<[number, string, string, null]> }).execute = async () => [0, reply, "", null];
    const stallA = { on: true, held: [] as (() => void)[] };
    const stallB = { on: true, held: [] as (() => void)[] };
    const socketA = Object.assign(fakeSocket(stallA), { readableEnded: false, writableEnded: false, pause() {}, resume() {}, end() {} });
    const socketB = Object.assign(fakeSocket(stallB), { readableEnded: false, writableEnded: false, pause() {}, resume() {}, end() {} });
    const persistent = daemon as unknown as { handlePersistent: (s: unknown, req: Record<string, unknown>, tail: Buffer) => Promise<void> };
    const request = (id: number) => ({ keep_alive: true, req_id: id, argv: ["get", "title"], options: {}, cwd: tmp, env: {} });
    const runA = persistent.handlePersistent(socketA, request(1), Buffer.alloc(0));
    await Bun.sleep(30);
    expect(daemon.responses.total).toBeGreaterThan(600 * 1024);
    const runB = persistent.handlePersistent(socketB, request(2), Buffer.alloc(0));
    await Bun.sleep(50);
    expect(socketA.destroyed).toBe(false);
    expect(daemon.responses.total + daemon.responses.reserved).toBeLessThanOrEqual(1024 * 1024);
    stallA.on = false;
    for (const finish of stallA.held.splice(0)) finish();
    await Bun.sleep(30);
    stallB.on = false;
    for (const finish of stallB.held.splice(0)) finish();
    await Bun.sleep(30);
    expect(socketA.destroyed).toBe(false);
    expect(socketB.destroyed).toBe(false);
    for (const socket of [socketA, socketB]) {
      socket.readableEnded = true;
      socket.emit("end");
    }
    await Promise.all([runA, runB]);
  });
});
