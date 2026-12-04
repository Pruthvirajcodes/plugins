import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Socket } from "bun";
import { Link } from "../src/browse/exchange.ts";

setDefaultTimeout(30_000);

const TS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = process.env["ARDIA_T208_BIN"] ?? path.join(TS_DIR, "dist", "ardia-ts");
const CORE = process.env["ARDIA_T208_CORE"] ?? path.join(TS_DIR, "dist", "ardia-core");

const CLIENTS: [string, string][] = [
  ["native", BIN],
  ["bun", CORE],
];

const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  for (const step of cleanups.splice(0).reverse()) {
    try {
      await step();
    } catch {}
  }
});

function tempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join("/tmp", prefix)));
  fs.chmodSync(dir, 0o700);
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function until(check: () => boolean, ms: number, what: string): Promise<void> {
  const end = performance.now() + ms;
  while (!check()) {
    if (performance.now() > end) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await Bun.sleep(5);
  }
}

type Mock = { dir: string; raw: () => string; resume: () => void; connections: () => number; closed: () => number };

async function pausedDaemon(session: string, build: string): Promise<Mock> {
  const dir = tempDir("ardia-t208r3-");
  const browse = path.join(dir, "Browse");
  fs.mkdirSync(browse, { mode: 0o700 });
  const key = crypto.createHash("sha256").update(Buffer.from(`\0token:${dir}\0${session}\0build:${build}`, "utf8")).digest("hex").slice(0, 24);
  const sockPath = path.join(browse, `${key}.sock`);
  const sockets = new Set<net.Socket>();
  let text = "";
  let connections = 0;
  let closed = 0;
  const server = net.createServer({ pauseOnConnect: true }, (socket) => {
    connections += 1;
    sockets.add(socket);
    socket.on("close", () => {
      closed += 1;
      sockets.delete(socket);
    });
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      text += chunk.toString("utf8");
    });
  });
  await new Promise<void>((resolve) => server.listen(sockPath, resolve));
  fs.chmodSync(sockPath, 0o600);
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return {
    dir,
    raw: () => text,
    resume: () => {
      for (const socket of sockets) socket.resume();
    },
    connections: () => connections,
    closed: () => closed,
  };
}

type Session = { send: (line: unknown) => Promise<void>; finish: () => Promise<{ code: number; lines: Record<string, unknown>[]; text: string }> };

function openStdio(exe: string, dir: string, session: string, build: string, env: Record<string, string> = {}): Session {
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
  const stdout = new Response(proc.stdout).text();
  return {
    send: async (line) => {
      proc.stdin.write(`${typeof line === "string" ? line : JSON.stringify(line)}\n`);
      await proc.stdin.flush();
    },
    finish: async () => {
      await proc.stdin.end();
      const [code, text] = await Promise.all([proc.exited, stdout]);
      const lines = text
        .split("\n")
        .filter((raw) => raw.trim())
        .map((raw) => JSON.parse(raw) as Record<string, unknown>);
      return { code, lines, text };
    },
  };
}

const BIG = "x".repeat(8 * 1024 * 1024);

describe("cancelling a request whose frame is half written never lets the daemon receive the whole frame", () => {
  for (const [label, exe] of CLIENTS) {
    test(`${label}: a cancelled half-written mutation closes its connection instead of finishing the write`, async () => {
      const mock = await pausedDaemon("cut", "t208r3-cut");
      const stdio = openStdio(exe, mock.dir, "cut", "t208r3-cut", { ARDIA_TEST_STDIO_DEADLINE_MS: "5000" });
      await stdio.send({ id: "m", argv: ["click", "#buy"], stdin: BIG });
      await until(() => mock.connections() > 0, 15_000, "the client to connect");
      await Bun.sleep(300);
      await stdio.send({ cancel: "m" });
      await Bun.sleep(300);
      mock.resume();
      await Bun.sleep(700);
      const run = await stdio.finish();
      await until(() => mock.closed() >= mock.connections(), 10_000, "the daemon to read everything the client wrote");
      expect(mock.raw().length).toBeGreaterThan(0);
      expect(mock.raw().includes("\n")).toBe(false);
      expect(mock.raw().length).toBeLessThan(BIG.length);
      expect(run.lines.filter((line) => line["id"] === "m")).toEqual([expect.objectContaining({ ok: false, exit: 130, code: "interrupted" })]);
    });

    test(`${label}: a fully sent request that is cancelled and then times out sends its cancel once`, async () => {
      const mock = await pausedDaemon("once", "t208r3-once");
      const stdio = openStdio(exe, mock.dir, "once", "t208r3-once", { ARDIA_TEST_STDIO_DEADLINE_MS: "500" });
      await stdio.send({ id: "g", argv: ["get", "title"] });
      await until(() => mock.connections() > 0, 15_000, "the client to connect");
      await Bun.sleep(150);
      await stdio.send({ cancel: "g" });
      await Bun.sleep(1_000);
      const run = await stdio.finish();
      mock.resume();
      await until(() => mock.closed() >= mock.connections(), 10_000, "the daemon to read everything the client wrote");
      expect(run.lines.filter((line) => line["id"] === "g").length).toBe(1);
      const cancels = mock
        .raw()
        .split("\n")
        .filter((line) => line.startsWith('{"cancel":'));
      expect(cancels.length).toBe(1);
    });

    test(`${label}: a malformed line is refused with a null id, never echoing the id it carried`, async () => {
      const mock = await pausedDaemon("bad", "t208r3-bad");
      const long = "a".repeat(300);
      const stdio = openStdio(exe, mock.dir, "bad", "t208r3-bad");
      await stdio.send('{"id":"short","argv":["get" "title"]}');
      await stdio.send(`{"id":"${long}","argv":["get" "title"]}`);
      await stdio.send(`{"id":"${long}","argv":["get","title"],"stdin":`);
      await stdio.send(`{"id":"${long}","argv":"get"}`);
      const run = await stdio.finish();
      expect(run.lines.length).toBe(4);
      for (const line of run.lines) {
        expect(line["id"]).toBeNull();
        expect(line["code"]).toBe("usage_error");
      }
      expect(run.text.includes(long)).toBe(false);
      expect(run.text.includes("short")).toBe(false);
    });
  }
});

describe("the Bun link lets go of a frame's bytes once they're written", () => {
  function sinkLink(): { link: Link; wrote: () => number } {
    const link = new Link();
    let wrote = 0;
    link.socket = {
      write: (bytes: Uint8Array) => {
        wrote += bytes.length;
        return bytes.length;
      },
      terminate: () => {},
    } as unknown as Socket;
    return { link, wrote: () => wrote };
  }

  test("a fully sent frame keeps no bytes", () => {
    const { link, wrote } = sinkLink();
    const frame = link.sendFrame(new Uint8Array(1024 * 1024));
    expect(wrote()).toBe(1024 * 1024);
    expect(frame.state).toBe("fully-sent");
    expect(frame.mayHaveReachedPeer).toBe(true);
    expect(frame.bytes.length).toBe(0);
    expect(link.queuedBytes).toBe(0);
  });

  test("64 sent requests still waiting for replies retain no request bytes", () => {
    const { link } = sinkLink();
    const frames = Array.from({ length: 64 }, () => link.sendFrame(new Uint8Array(256 * 1024)));
    const retained = frames.reduce((total, frame) => total + frame.bytes.length + frame.bytes.buffer.byteLength, 0);
    expect(retained).toBe(0);
    expect(frames.every((frame) => frame.state === "fully-sent")).toBe(true);
  });

  test("a frame only partly written keeps just its unwritten tail", () => {
    const link = new Link();
    let budget = 1000;
    link.socket = {
      write: (bytes: Uint8Array) => {
        const n = Math.min(budget, bytes.length);
        budget -= n;
        return n;
      },
      terminate: () => {},
    } as unknown as Socket;
    const frame = link.sendFrame(new Uint8Array(5000));
    expect(frame.state).toBe("partial");
    expect(frame.bytes.length).toBe(4000);
    budget = 10_000;
    link.drain();
    expect(frame.state).toBe("fully-sent");
    expect(frame.bytes.length).toBe(0);
  });
});
