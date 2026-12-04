import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import "./libc-loaded.ts";
import { ID_TOO_LONG, MAX_ID_BYTES } from "../src/browse/stdio-client.ts";

setDefaultTimeout(30_000);

const TS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = process.env["ARDIA_T208_BIN"] ?? path.join(TS_DIR, "dist", "ardia-ts");
const CORE = process.env["ARDIA_T208_CORE"] ?? path.join(TS_DIR, "dist", "ardia-core");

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

type Mock = { dir: string; raw: () => string; resume: () => void; connections: () => number; closed: () => number };

type ProbeReport = { code: number | null; out: string; stuck?: string };

function readProbe(stream: ReadableStream<Uint8Array>): { ready: (ms: number) => Promise<void>; report: () => Promise<ProbeReport> } {
  const decoder = new TextDecoder();
  let text = "";
  let done = false;
  const all = (async () => {
    const reader = stream.getReader();
    for (;;) {
      const piece = await reader.read();
      if (piece.done) break;
      text += decoder.decode(piece.value, { stream: true });
    }
    done = true;
    return text;
  })();
  return {
    ready: (ms) => until(() => text.startsWith("ready\n") || done, ms, "the probe to see the client parse every line").then(() => {
      if (!text.startsWith("ready\n")) throw new Error(`the probe stopped before the client parsed every line: ${text.slice(0, 500)}`);
    }),
    report: async () => {
      const lines = (await all).split("\n").filter((line) => line.trim() && line !== "ready");
      return JSON.parse(lines[lines.length - 1] as string) as ProbeReport;
    },
  };
}

async function until(check: () => boolean, ms: number, what: string): Promise<void> {
  const end = performance.now() + ms;
  while (!check()) {
    if (performance.now() > end) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await Bun.sleep(5);
  }
}

async function mockDaemon(session: string, build: string, mode: "silent" | "answer"): Promise<Mock> {
  const dir = tempDir("ardia-t208-");
  const browse = path.join(dir, "Browse");
  fs.mkdirSync(browse, { mode: 0o700 });
  const key = crypto.createHash("sha256").update(Buffer.from(`\0token:${dir}\0${session}\0build:${build}`, "utf8")).digest("hex").slice(0, 24);
  const sockPath = path.join(browse, `${key}.sock`);
  const sockets = new Set<net.Socket>();
  let text = "";
  let connections = 0;
  let closed = 0;
  const server = net.createServer({ pauseOnConnect: mode === "silent" }, (socket) => {
    connections += 1;
    sockets.add(socket);
    socket.on("close", () => {
      closed += 1;
      sockets.delete(socket);
    });
    socket.on("error", () => {});
    let buf = "";
    socket.on("data", (chunk) => {
      const piece = chunk.toString("utf8");
      text += piece;
      if (mode !== "answer") return;
      buf += piece;
      for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        const req = JSON.parse(line) as Record<string, unknown>;
        if (typeof req["req_id"] !== "number") continue;
        socket.write(`${JSON.stringify({ exit: 0, out: "ok\n", err: "", req_id: req["req_id"] })}\n`);
      }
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

type Run = { code: number; results: Map<string, Record<string, unknown>>; lines: Record<string, unknown>[] };

async function stdio(exe: string, dir: string, session: string, build: string, lines: (string | number)[], env: Record<string, string> = {}): Promise<Run> {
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
  for (const line of lines) {
    if (typeof line === "number") {
      await proc.stdin.flush();
      await Bun.sleep(line);
    } else proc.stdin.write(`${line}\n`);
  }
  await proc.stdin.flush();
  await proc.stdin.end();
  const [code, stdout] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
  const results = new Map<string, Record<string, unknown>>();
  const parsedLines: Record<string, unknown>[] = [];
  for (const raw of stdout.split("\n")) {
    if (!raw.trim()) continue;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    parsedLines.push(parsed);
    results.set(String(parsed["id"]), parsed);
  }
  return { code, results, lines: parsedLines };
}

const CLIENTS: [string, string][] = [
  ["native", BIN],
  ["bun", CORE],
];

const BIG = "x".repeat(4 * 1024 * 1024);

describe("a stdio request that expires or is cancelled before its bytes leave is never sent", () => {
  for (const [label, exe] of CLIENTS) {
    test(`${label}: a mutation queued behind a half-written request expires without reaching the daemon`, async () => {
      const mock = await mockDaemon("exp", "t208-exp", "silent");
      const run = await stdio(exe, mock.dir, "exp", "t208-exp", [JSON.stringify({ id: "big", argv: ["get", "title"], stdin: BIG }), JSON.stringify({ id: "m", argv: ["click", "#buy"] })], {
        ARDIA_TEST_STDIO_DEADLINE_MS: "400",
      });
      const mutation = run.results.get("m") as Record<string, unknown>;
      expect(mutation).toMatchObject({ ok: false });
      expect(["daemon_timeout", "daemon_gone"]).toContain(String(mutation["code"]));
      expect(String(mutation["error"])).not.toContain("outcome");
      expect(run.results.get("big")).toMatchObject({ ok: false });
      mock.resume();
      await Bun.sleep(300);
      expect(mock.raw().includes("click")).toBe(false);
      expect(mock.raw().includes("#buy")).toBe(false);
    });

    test(`${label}: cancelling a request whose bytes are still queued answers at once and never sends it`, async () => {
      const mock = await mockDaemon("can", "t208-can", "silent");
      const running = stdio(
        exe,
        mock.dir,
        "can",
        "t208-can",
        [JSON.stringify({ id: "big", argv: ["get", "title"], stdin: BIG }), JSON.stringify({ id: "m", argv: ["click", "#buy"] }), 200, JSON.stringify({ cancel: "m" })],
        { ARDIA_TEST_STDIO_DEADLINE_MS: "3000" },
      );
      await Bun.sleep(600);
      mock.resume();
      const run = await running;
      expect(run.results.get("m")).toMatchObject({ ok: false, exit: 130, code: "interrupted" });
      expect(mock.raw().length).toBeGreaterThan(BIG.length);
      expect(mock.raw().includes("click")).toBe(false);
    });

    test(`${label}: an id over ${MAX_ID_BYTES} UTF-8 bytes is refused before anything is kept for it`, async () => {
      const mock = await mockDaemon("ids", "t208-ids", "answer");
      const longest = "a".repeat(MAX_ID_BYTES);
      const tooLong = "é".repeat(MAX_ID_BYTES / 2 + 1);
      const run = await stdio(exe, mock.dir, "ids", "t208-ids", [
        JSON.stringify({ id: tooLong, argv: ["get", "title"] }),
        JSON.stringify({ cancel: tooLong }),
        JSON.stringify({ id: longest, argv: ["get", "title"] }),
      ]);
      const refusals = run.lines.filter((line) => line["code"] === "usage_error");
      expect(refusals.length).toBe(2);
      for (const refusal of refusals) {
        expect(refusal["id"]).toBeNull();
        expect(refusal["error"]).toBe(ID_TOO_LONG);
      }
      expect(run.results.get(longest)).toMatchObject({ ok: true });
      expect(mock.raw().includes(tooLong)).toBe(false);
    });

    test(`${label}: stdin held by the budget resumes once the link that held it is dropped`, async () => {
      const mock = await mockDaemon("hold", "t208-hold", "silent");
      const big = "y".repeat(10 * 1024 * 1024);
      const run = await stdio(
        exe,
        mock.dir,
        "hold",
        "t208-hold",
        [JSON.stringify({ id: "b1", argv: ["get", "title"], stdin: big }), JSON.stringify({ id: "b2", argv: ["get", "title"], stdin: big }), JSON.stringify({ id: "after", argv: ["get", "url"] })],
        { ARDIA_TEST_STDIO_DEADLINE_MS: "400" },
      );
      expect(run.results.has("after")).toBe(true);
      expect(run.results.get("after")).toMatchObject({ ok: false });
    });
  }
});

describe("the Bun stdio client's stdout flush is bounded", () => {
  test("a stdout nobody drains makes flush give up at its deadline instead of keeping the process alive", async () => {
    const probe = path.join(TS_DIR, "tests", "stdio-flush-probe.ts");
    const started = performance.now();
    const child = Bun.spawn(["/bin/sh", "-c", 'exec "$0" "$1" 300 | exec sleep 20', process.execPath, probe], { stdout: "ignore", stderr: "pipe", stdin: "ignore", detached: true });
    cleanups.push(() => {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {}
    });
    const reader = child.stderr.getReader();
    let text = "";
    const deadline = Date.now() + 10_000;
    while (!text.includes("\n") && Date.now() < deadline) {
      const next = await Promise.race([reader.read(), Bun.sleep(deadline - Date.now()).then(() => null)]);
      if (next === null || next.done) break;
      text += new TextDecoder().decode(next.value);
    }
    reader.releaseLock();
    expect(text).toContain("\n");
    const parsed = JSON.parse(text.slice(0, text.indexOf("\n"))) as { flushed: boolean; ms: number };
    expect(parsed.flushed).toBe(false);
    expect(parsed.ms).toBeGreaterThanOrEqual(250);
    expect(parsed.ms).toBeLessThan(3_000);
    expect(performance.now() - started).toBeLessThan(10_000);
  });
});

describe("a native stdio client whose stdin fails abandons every request it hasn't sent", () => {
  test("after a stdin read error, a mutation still queued for the daemon is never sent", async () => {
    const mock = await mockDaemon("rst", "t208-rst", "silent");
    const probe = path.join(TS_DIR, "tests", "stdin-reset-probe.py");
    const child = Bun.spawn(["python3", "-I", probe, BIN, mock.dir, "t208-rst", "rst"], { stdout: "pipe", stderr: "ignore", stdin: "pipe" });
    cleanups.push(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
    });
    const probed = readProbe(child.stdout);
    await probed.ready(20_000);
    child.stdin.write("go\n");
    await child.stdin.flush();
    await child.stdin.end();
    const report = await probed.report();
    await child.exited;
    expect(report.stuck).toBeUndefined();
    expect(report.code).not.toBe(0);
    expect(report.out).toContain("stdin_error");
    mock.resume();
    await until(() => mock.closed() >= mock.connections(), 15_000, "the daemon to read everything the client wrote");
    expect(mock.raw().includes("click")).toBe(false);
  });

  test("after a stdin read error, a mutation the daemon already received reports an unknown outcome", async () => {
    const mock = await mockDaemon("rsts", "t208-rsts", "silent");
    const probe = path.join(TS_DIR, "tests", "stdin-reset-probe.py");
    const child = Bun.spawn(["python3", "-I", probe, BIN, mock.dir, "t208-rsts", "rsts"], { stdout: "pipe", stderr: "ignore", stdin: "pipe" });
    cleanups.push(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
    });
    const probed = readProbe(child.stdout);
    await probed.ready(20_000);
    mock.resume();
    await until(() => /"click"[^\n]*\n/u.test(mock.raw()), 15_000, "the daemon to receive the whole click request");
    child.stdin.write("go\n");
    await child.stdin.flush();
    await child.stdin.end();
    const report = await probed.report();
    await child.exited;
    expect(report.stuck).toBeUndefined();
    expect(report.code).not.toBe(0);
    const replies = report.out
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const click = replies.find((reply) => reply["id"] === "m");
    expect(click?.["code"]).toBe("outcome_unknown");
  });
});
