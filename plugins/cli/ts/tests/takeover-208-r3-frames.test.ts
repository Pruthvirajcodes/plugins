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

type ProbeStatus = { state: string; total: number; newline: boolean; lines: string[]; cancels: number };
type Probe = { dir: string; status: () => ProbeStatus | null; drain: () => void };

const PROBE = path.join(TS_DIR, "tests", "frames-daemon-probe.py");

function sessionSocket(dir: string, session: string, build: string): string {
  const key = crypto.createHash("sha256").update(Buffer.from(`\0token:${dir}\0${session}\0build:${build}`, "utf8")).digest("hex").slice(0, 24);
  return path.join(dir, "Browse", `${key}.sock`);
}

async function probeDaemon(session: string, build: string, mode: "hold" | "hold-again" | "lines" | "answer", holdBytes = 0): Promise<Probe> {
  const dir = tempDir("ardia-t208r4-");
  fs.mkdirSync(path.join(dir, "Browse"), { mode: 0o700 });
  const statusPath = path.join(dir, "probe-status.json");
  const proc = Bun.spawn(["python3", PROBE, sessionSocket(dir, session, build), statusPath, mode, String(holdBytes)], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  cleanups.push(() => {
    try {
      proc.kill("SIGKILL");
    } catch {}
  });
  const status = (): ProbeStatus | null => {
    try {
      return JSON.parse(fs.readFileSync(statusPath, "utf8")) as ProbeStatus;
    } catch {
      return null;
    }
  };
  await until(() => status() !== null, 15_000, "the probe daemon to listen");
  return {
    dir,
    status,
    drain: () => {
      proc.stdin.write("drain\n");
      proc.stdin.flush();
    },
  };
}

type Session = {
  send: (line: unknown) => Promise<void>;
  replies: () => Record<string, unknown>[];
  finish: () => Promise<{ code: number; lines: Record<string, unknown>[]; text: string }>;
};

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
  const chunks: string[] = [];
  const decoder = new TextDecoder();
  const reader = proc.stdout.getReader();
  const pumped = (async () => {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      chunks.push(decoder.decode(value, { stream: true }));
    }
  })();
  const parse = (text: string) =>
    text
      .split("\n")
      .filter((raw) => raw.trim())
      .map((raw) => JSON.parse(raw) as Record<string, unknown>);
  const completeReplies = () => {
    const text = chunks.join("");
    return parse(text.slice(0, text.lastIndexOf("\n") + 1));
  };
  return {
    send: async (line) => {
      proc.stdin.write(`${typeof line === "string" ? line : JSON.stringify(line)}\n`);
      await proc.stdin.flush();
    },
    replies: completeReplies,
    finish: async () => {
      await proc.stdin.end();
      const code = await proc.exited;
      await pumped.catch(() => {});
      return { code, lines: parse(chunks.join("")), text: chunks.join("") };
    },
  };
}

const BIG = "x".repeat(8 * 1024 * 1024);
const HELD = 64 * 1024;

describe("cancelling a request whose frame is half written never lets the daemon receive the whole frame", () => {
  for (const [label, exe] of CLIENTS) {
    test(`${label}: a cancelled half-written mutation closes its connection instead of finishing the write`, async () => {
      const probe = await probeDaemon("cut", "t208r4-cut", "hold", HELD);
      const stdio = openStdio(exe, probe.dir, "cut", "t208r4-cut", { ARDIA_TEST_STDIO_DEADLINE_MS: "30000" });
      await stdio.send({ id: "m", argv: ["click", "#buy"], stdin: BIG });
      await until(() => probe.status()?.state === "held", 20_000, "the daemon to receive the start of the frame");
      await stdio.send({ cancel: "m" });
      const answered = () => stdio.replies().some((line) => line["id"] === "m");
      await until(answered, 10_000, "the client to answer the cancelled request").catch(() => {});
      probe.drain();
      await until(() => probe.status()?.state === "closed", 20_000, "the client to close the connection the frame was cut on");
      const run = await stdio.finish();
      const final = probe.status() as ProbeStatus;
      expect(final.total).toBeGreaterThanOrEqual(HELD);
      expect(final.newline).toBe(false);
      expect(final.total).toBeLessThan(BIG.length);
      expect(run.lines.filter((line) => line["id"] === "m")).toEqual([expect.objectContaining({ ok: false, exit: 130, code: "interrupted" })]);
    });

    test(`${label}: a request after a cut-off cancelled one gets its own answer on a new connection`, async () => {
      const probe = await probeDaemon("again", "t208r5-again", "hold-again", HELD);
      const stdio = openStdio(exe, probe.dir, "again", "t208r5-again", { ARDIA_TEST_STDIO_DEADLINE_MS: "30000" });
      await stdio.send({ id: "m", argv: ["click", "#buy"], stdin: BIG });
      await until(() => probe.status()?.state === "held", 20_000, "the daemon to receive the start of the frame");
      await stdio.send({ cancel: "m" });
      await until(() => stdio.replies().some((line) => line["id"] === "m"), 10_000, "the client to answer the cancelled request");
      probe.drain();
      await until(() => probe.status()?.state === "closed", 20_000, "the client to close the connection the frame was cut on");
      await stdio.send({ id: "n", argv: ["get", "title"] });
      await until(() => stdio.replies().some((line) => line["id"] === "n"), 10_000, "the client to answer the request sent after the cut");
      const run = await stdio.finish();
      expect(run.code).toBe(0);
      expect(run.lines.filter((line) => line["id"] === "m")).toEqual([expect.objectContaining({ ok: false, exit: 130, code: "interrupted" })]);
      expect(run.lines.filter((line) => line["id"] === "n")).toEqual([expect.objectContaining({ ok: true, exit: 0, out: "second\n" })]);
    });

    test(`${label}: a fully sent request that is cancelled and then times out sends its cancel once`, async () => {
      const deadline = 500;
      const probe = await probeDaemon("once", "t208r4-once", "lines");
      const stdio = openStdio(exe, probe.dir, "once", "t208r4-once", { ARDIA_TEST_STDIO_DEADLINE_MS: String(deadline) });
      await stdio.send({ id: "g", argv: ["get", "title"] });
      const sentAt = performance.now();
      await until(() => (probe.status()?.lines ?? []).some((line) => line.includes('"argv"')), 15_000, "the daemon to receive the whole request");
      await stdio.send({ cancel: "g" });
      await until(() => stdio.replies().some((line) => line["id"] === "g"), 10_000, "the client to answer the cancelled request");
      await until(() => performance.now() - sentAt > deadline * 3, deadline * 4, "the request's deadline to pass");
      const run = await stdio.finish();
      await until(() => probe.status()?.state === "closed", 10_000, "the client to close its connection");
      expect(run.code).toBe(0);
      expect(run.lines.filter((line) => line["id"] === "g")).toEqual([expect.objectContaining({ ok: false, exit: 2, code: "daemon_timeout" })]);
      expect((probe.status() as ProbeStatus).cancels).toBe(1);
    });

    test(`${label}: a fully sent request whose cancel the daemon answers is answered once with exit 130`, async () => {
      const probe = await probeDaemon("ans", "t208r5-ans", "answer");
      const stdio = openStdio(exe, probe.dir, "ans", "t208r5-ans", { ARDIA_TEST_STDIO_DEADLINE_MS: "30000" });
      await stdio.send({ id: "g", argv: ["get", "title"] });
      await until(() => (probe.status()?.lines ?? []).some((line) => line.includes('"argv"')), 15_000, "the daemon to receive the whole request");
      await stdio.send({ cancel: "g" });
      await until(() => stdio.replies().some((line) => line["id"] === "g"), 10_000, "the client to pass on the daemon's answer to the cancel");
      await stdio.send({ cancel: "g" });
      const run = await stdio.finish();
      await until(() => probe.status()?.state === "closed", 10_000, "the client to close its connection");
      expect(run.code).toBe(0);
      expect(run.lines.filter((line) => line["id"] === "g")).toEqual([expect.objectContaining({ ok: false, exit: 130, code: "interrupted" })]);
      expect((probe.status() as ProbeStatus).cancels).toBe(1);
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
