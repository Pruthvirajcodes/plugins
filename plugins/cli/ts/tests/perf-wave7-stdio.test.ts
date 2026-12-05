import { afterEach, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseConfig } from "../src/browse/daemon/config.ts";
import { Daemon } from "../src/browse/daemon/server.ts";
import { closeFd } from "../src/browse/paths.ts";
import { dumps } from "../src/json.ts";
import { loadLibc } from "../src/libc.ts";

const TS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = path.join(TS_DIR, "dist", "ardia-ts");
const CORE = path.join(TS_DIR, "dist", "ardia-core");

const tempDirs: string[] = [];

afterEach(() => {
  MOCKS.length = 0;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop() as string;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

type MockStats = { connections: number; receivedBytes: number; receivedLines: number; sent: number };

type Ran = { code: number; signal: string | null; stdout: string; stderr: string; report: () => string };

const MOCKS: MockStats[] = [];

function makeSocketServer(
  session: string,
  build: string,
  onRequest: (req: Record<string, unknown>, send: (reply: Record<string, unknown>) => void, socket: net.Socket) => void,
): Promise<{ dir: string; close: () => Promise<void>; seen: Record<string, unknown>[]; stats: MockStats }> {
  const rawDir = fs.mkdtempSync(path.join("/tmp", "ardia-w7-"));
  const dir = fs.realpathSync(rawDir);
  tempDirs.push(dir);
  const browseDir = path.join(dir, "Browse");
  fs.mkdirSync(browseDir, { mode: 0o700, recursive: true });
  const seed = Buffer.from(`\0token:${dir}\0${session}\0build:${build}`, "utf8");
  const key = crypto.createHash("sha256").update(seed).digest("hex").slice(0, 24);
  const sockPath = path.join(browseDir, `${key}.sock`);
  const seen: Record<string, unknown>[] = [];
  const stats: MockStats = { connections: 0, receivedBytes: 0, receivedLines: 0, sent: 0 };
  MOCKS.push(stats);
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    stats.connections += 1;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let buf = "";
    const send = (reply: Record<string, unknown>) => {
      if (socket.destroyed) return;
      stats.sent += 1;
      socket.write(`${JSON.stringify(reply)}\n`);
    };
    socket.on("data", (chunk) => {
      stats.receivedBytes += chunk.length;
      buf += chunk.toString("utf8");
      for (;;) {
        const nl = buf.indexOf("\n");
        if (nl < 0) break;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        const req = JSON.parse(line) as Record<string, unknown>;
        stats.receivedLines += 1;
        seen.push(req);
        onRequest(req, send, socket);
      }
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(sockPath, () => {
      fs.chmodSync(sockPath, 0o600);
      resolve({
        dir,
        seen,
        stats,
        close: async () => {
          server.close();
          for (const s of sockets) s.destroy();
          server.unref();
        },
      });
    });
  });
}

async function runProcess(exe: string, args: string[], env: Record<string, string>, inputLines: string[]): Promise<Ran> {
  const started = performance.now();
  const input = Buffer.from(inputLines.map((line) => `${line}\n`).join(""), "utf8");
  const proc = Bun.spawn([exe, ...args], {
    env: { ...process.env, ...env },
    stdin: input,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const signal = proc.signalCode ?? null;
  const ms = Math.round(performance.now() - started);
  const report = () =>
    [
      `${path.basename(exe)} ${args.join(" ")} exited ${code}${signal === null ? "" : ` by ${signal}`} after ${ms} ms`,
      `stdin: ${input.length} bytes given as a fixed buffer`,
      ...MOCKS.map((mock, index) => `mock daemon ${index + 1}: ${mock.connections} connections, ${mock.receivedBytes} bytes and ${mock.receivedLines} requests received, ${mock.sent} replies sent`),
      `stdout (${stdout.length} chars): ${JSON.stringify(stdout.slice(0, 4000))}`,
      `stderr: ${JSON.stringify(stderr.slice(-4000))}`,
    ]
      .filter(Boolean)
      .join("\n");
  return { code, signal, stdout, stderr, report };
}

describe("Wave 7 zero-fork stdio coprocess", () => {
  test("native C11 stdio handles array, object, out-of-order multiplexing, cancel, errors, and EOF drain", async () => {
    const delayed = new Map<number, () => void>();
    const srv = await makeSocketServer("s1", "w7-test", (req, send) => {
      if ("cancel" in req) {
        const id = Number(req["cancel"]);
        delayed.delete(id);
        send({ req_id: id, exit: 130, out: "", err: "cancelled\n", code: "interrupted" });
        return;
      }
      const reqId = Number(req["req_id"]);
      const argv = req["argv"] as string[];
      if (argv[0] === "slow") {
        delayed.set(reqId, () => send({ req_id: reqId, exit: 0, out: "slow-done\n", err: "" }));
        return;
      }
      if (argv[0] === "trigger") {
        send({ req_id: reqId, exit: 0, out: "fast-first\n", err: "" });
        for (const fn of delayed.values()) fn();
        delayed.clear();
        return;
      }
      send({ req_id: reqId, exit: 0, out: `${argv.join(" ")}\n`, err: "", data: { ok: true } });
    });

    try {
      const res = await runProcess(
        BIN,
        ["browse", "--session", "s1", "stdio"],
        { ARDIA_DATA_DIR: srv.dir, ARDIA_BROWSE_BUILD: "w7-test" },
        [
          JSON.stringify(["repl", "-e", "1+1"]),
          JSON.stringify({ id: "slow-1", argv: ["slow"] }),
          JSON.stringify({ id: 42, argv: ["trigger"], json: true, stdin: "hello", cwd: "/tmp" }),
          "{bad-json",
          JSON.stringify({ id: "bad-argv", argv: [] }),
          JSON.stringify({ id: "c-1", argv: ["slow"] }),
          JSON.stringify({ cancel: "c-1" }),
        ],
      );
      expect(res.code, res.report()).toBe(0);
      expect(res.stdout.split("\n").filter((raw) => raw.trim()).length, res.report()).toBe(6);
      const lines = res.stdout.trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
      const byId = new Map<string, Record<string, unknown>>();
      for (const item of lines) byId.set(String(item["id"]), item);

      const first = byId.get("1");
      expect(first?.["ok"]).toBe(true);
      expect(first?.["out"]).toBe("script --repl -e 1+1\n");

      const slow = byId.get("slow-1");
      expect(slow?.["ok"]).toBe(true);
      expect(slow?.["out"]).toBe("slow-done\n");

      const fast = byId.get("42");
      expect(fast?.["ok"]).toBe(true);
      expect(fast?.["out"]).toBe("fast-first\n");

      const badArgv = byId.get("bad-argv");
      expect(badArgv?.["ok"]).toBe(false);
      expect(badArgv?.["code"]).toBe("usage_error");

      const cancelled = byId.get("c-1");
      expect(cancelled?.["ok"]).toBe(false);
      expect(cancelled?.["exit"]).toBe(130);

      const firstWire = srv.seen[0] as Record<string, unknown>;
      expect(firstWire["keep_alive"]).toBe(true);
      expect(firstWire["argv"]).toEqual(["script", "--repl", "-e", "1+1"]);
      const opt42 = srv.seen.find((r) => Array.isArray(r["argv"]) && (r["argv"] as string[])[0] === "trigger") as Record<string, unknown>;
      expect(opt42["stdin"]).toBe("hello");
      expect(opt42["cwd"]).toBe("/tmp");
      expect((opt42["options"] as Record<string, unknown>)["json"]).toBe(true);
    } finally {
      await srv.close();
    }
  });

  test("native C11 stdio reports daemon_gone when daemon disconnects with in-flight request", async () => {
    const srv = await makeSocketServer("s2", "w7-drop", (_req, _send, socket) => {
      socket.destroy();
    });
    try {
      const res = await runProcess(
        BIN,
        ["browse", "--session", "s2", "stdio"],
        { ARDIA_DATA_DIR: srv.dir, ARDIA_BROWSE_BUILD: "w7-drop" },
        [JSON.stringify({ id: "drop-me", argv: ["get", "title"] })],
      );
      expect(res.code, res.report()).toBe(1);
      const parsed = JSON.parse(res.stdout.trim()) as Record<string, unknown>;
      expect(parsed["id"]).toBe("drop-me");
      expect(parsed["ok"]).toBe(false);
      expect(parsed["code"]).toBe("daemon_gone");
    } finally {
      await srv.close();
    }
  });

  test("TypeScript core stdio fallback matches native protocol and handles help/usage", async () => {
    const srv = await makeSocketServer("s3", "w7-ts", (req, send) => {
      const reqId = Number(req["req_id"]);
      const argv = req["argv"] as string[];
      send({ req_id: reqId, exit: 0, out: `ts:${argv.join(" ")}\n`, err: "" });
    });
    try {
      const res = await runProcess(
        CORE,
        ["browse", "--session", "s3", "stdio"],
        { ARDIA_DATA_DIR: srv.dir, ARDIA_BROWSE_BUILD: "w7-ts" },
        [
          JSON.stringify(["repl", "-e", "2+2"]),
          JSON.stringify({ id: "k9", argv: ["get", "title"] }),
        ],
      );
      expect(res.code, res.report()).toBe(0);
      const lines = res.stdout.trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(lines.length).toBe(2);
      expect(lines[0]?.["ok"]).toBe(true);
      expect(lines[0]?.["out"]).toBe("ts:script --repl -e 2+2\n");
      expect(lines[1]?.["id"]).toBe("k9");
      expect(lines[1]?.["out"]).toBe("ts:get title\n");

      const help = await runProcess(BIN, ["browse", "stdio", "--help"], {}, []);
      expect(help.code, help.report()).toBe(0);
      expect(help.stdout).toContain("ardia browse [options] stdio");

      const extra = await runProcess(BIN, ["browse", "stdio", "unexpected"], {}, []);
      expect(extra.code, extra.report()).toBe(1);
    } finally {
      await srv.close();
    }
  });

  test("native C11 stdio handles 20 concurrent pipelined requests and rejects duplicate in-flight ids", async () => {
    const held: { id: number; send: (r: Record<string, unknown>) => void }[] = [];
    const srv = await makeSocketServer("s4", "w7-burst", (req, send) => {
      const reqId = Number(req["req_id"]);
      held.push({ id: reqId, send });
      if (held.length === 20) {
        for (let i = held.length - 1; i >= 0; i -= 1) {
          const item = held[i]!;
          item.send({ req_id: item.id, exit: 0, out: `r${item.id}\n`, err: "" });
        }
      }
    });
    try {
      const lines: string[] = [];
      for (let i = 1; i <= 20; i += 1) {
        lines.push(JSON.stringify({ id: `p-${i}`, argv: ["get", "title"] }));
      }
      lines.splice(5, 0, JSON.stringify({ id: "p-1", argv: ["get", "title"] }));
      const res = await runProcess(
        BIN,
        ["browse", "--session", "s4", "stdio"],
        { ARDIA_DATA_DIR: srv.dir, ARDIA_BROWSE_BUILD: "w7-burst" },
        lines,
      );
      expect(res.code, res.report()).toBe(0);
      const out = res.stdout.trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(out.length).toBe(21);
      const dupErr = out.find((o) => o["id"] === "p-1" && o["ok"] === false);
      expect(dupErr?.["code"]).toBe("usage_error");
      const okCount = out.filter((o) => o["ok"] === true).length;
      expect(okCount).toBe(20);
    } finally {
      await srv.close();
    }
  });

  test("real Daemon handlePersistent emits exit 130 reply on cancel so C11 and TS exit cleanly", async () => {
    loadLibc(path.join(TS_DIR, "dist", "ardia-libc.so"));
    const dir = fs.realpathSync(fs.mkdtempSync("/tmp/ardia-w7-real-"));
    const browse = path.join(dir, "Browse");
    fs.mkdirSync(browse, { mode: 0o700, recursive: true });
    const seed = Buffer.from(`\0token:${dir}\0real-c\0build:w7-real`, "utf8");
    const key = crypto.createHash("sha256").update(seed).digest("hex").slice(0, 24);
    const cfg = new Map<string, unknown>([
      ["session", "real-c"],
      ["namespace", "default"],
      ["key", key],
      ["data_root", dir],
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
    const origRun = (daemon as unknown as { encodeRequest: (...args: unknown[]) => Promise<Buffer> }).encodeRequest.bind(daemon);
    (daemon as unknown as { encodeRequest: (req: Record<string, unknown>, stop: AbortController, reqId: number | null) => Promise<Buffer> }).encodeRequest = async (req, stop, reqId) => {
      const argv = req["argv"] as string[] | undefined;
      if (argv && argv[0] === "wait") {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 10000);
          stop.signal.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(stop.signal.reason);
          }, { once: true });
        });
      }
      return origRun(req, stop, reqId);
    };
    const sockPath = path.join(browse, `${key}.sock`);
    const server = net.createServer((socket) => {
      void daemon.handle(socket);
    });
    await new Promise<void>((resolve) => server.listen(sockPath, resolve));
    fs.chmodSync(sockPath, 0o600);
    try {
      for (const bin of [BIN, CORE]) {
        const res = await runProcess(
          bin,
          ["browse", "--session", "real-c", "stdio"],
          { ARDIA_DATA_DIR: dir, ARDIA_BROWSE_BUILD: "w7-real" },
          [
            JSON.stringify({ id: "c1", argv: ["wait", "10000"] }),
            JSON.stringify({ cancel: "c1" }),
          ],
        );
        expect(res.code, res.report()).toBe(0);
        const parsed = JSON.parse(res.stdout.trim()) as Record<string, unknown>;
        expect(parsed["id"]).toBe("c1");
        expect(parsed["ok"]).toBe(false);
        expect(parsed["exit"]).toBe(130);
        expect(parsed["code"]).toBe("interrupted");
      }
    } finally {
      server.close();
      if (daemon.lockFd !== null) closeFd(daemon.lockFd);
      closeFd(daemon.dirFd);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("TS fallback flushes 5 MB replies completely and never stalls on 64 blank lines", async () => {
    const bigPayload = "X".repeat(5 * 1024 * 1024);
    const srv = await makeSocketServer("s-big", "w7-big", (req, send) => {
      const reqId = Number(req["req_id"]);
      const argv = req["argv"] as string[];
      const out = argv[0] === "big" ? `${bigPayload}\n` : "ok\n";
      send({ req_id: reqId, exit: 0, out, err: "" });
    });
    try {
      const blanksAndOne = [...Array(64).fill(""), JSON.stringify({ id: "after-blanks", argv: ["get", "title"] })];
      const blankRes = await runProcess(
        CORE,
        ["browse", "--session", "s-big", "stdio"],
        { ARDIA_DATA_DIR: srv.dir, ARDIA_BROWSE_BUILD: "w7-big" },
        blanksAndOne,
      );
      expect(blankRes.code, blankRes.report()).toBe(0);
      const blankLine = JSON.parse(blankRes.stdout.trim()) as Record<string, unknown>;
      expect(blankLine["id"]).toBe("after-blanks");
      expect(blankLine["ok"]).toBe(true);

      for (const bin of [BIN, CORE]) {
        const bigRes = await runProcess(
          bin,
          ["browse", "--session", "s-big", "stdio"],
          { ARDIA_DATA_DIR: srv.dir, ARDIA_BROWSE_BUILD: "w7-big" },
          [JSON.stringify({ id: "huge", argv: ["big"] })],
        );
        expect(bigRes.code, bigRes.report()).toBe(0);
        const parsed = JSON.parse(bigRes.stdout.trim()) as Record<string, unknown>;
        expect(parsed["id"]).toBe("huge");
        expect(parsed["ok"]).toBe(true);
        expect(String(parsed["out"]).length).toBe(bigPayload.length + 1);
      }
    } finally {
      await srv.close();
    }
  });

  test("both C11 and TS keep cancel readable at 64 in-flight, enforce parity, and never consume protocol stdin on script --stdin", async () => {
    const held = new Map<number, (r: Record<string, unknown>) => void>();
    const srv = await makeSocketServer("s-par", "w7-par", (req, send) => {
      if (typeof req["cancel"] === "number") {
        const target = req["cancel"];
        const reply = held.get(target);
        if (reply) {
          held.delete(target);
          reply({ req_id: target, exit: 130, out: "", err: "cancelled\n", code: "interrupted" });
        }
        return;
      }
      const reqId = Number(req["req_id"]);
      const argv = req["argv"] as string[];
      if (argv[0] === "hold") {
        held.set(reqId, send);
        return;
      }
      send({ req_id: reqId, exit: 0, out: `ok:${argv.join(" ")}\n`, err: "" });
    });
    try {
      for (const bin of [BIN, CORE]) {
        held.clear();
        const capLines: string[] = [];
        for (let i = 1; i <= 64; i += 1) capLines.push(JSON.stringify({ id: i, argv: ["hold"] }));
        capLines.push(JSON.stringify({ id: 65, argv: ["get", "title"] }));
        for (let i = 1; i <= 64; i += 1) capLines.push(JSON.stringify({ cancel: i }));
        const capRes = await runProcess(
          bin,
          ["browse", "--session", "s-par", "stdio"],
          { ARDIA_DATA_DIR: srv.dir, ARDIA_BROWSE_BUILD: "w7-par" },
          capLines,
        );
        expect(capRes.code, capRes.report()).toBe(0);
        const capReplies = capRes.stdout.trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
        const capById = new Map<string, Record<string, unknown>>();
        for (const r of capReplies) capById.set(`${typeof r["id"]}:${String(r["id"])}`, r);
        expect(capById.get("number:65")?.["code"]).toBe("busy");
        expect(capById.get("number:1")?.["code"]).toBe("interrupted");
        expect(capById.get("number:64")?.["code"]).toBe("interrupted");

        const parityLines = [
          JSON.stringify({ id: "script-bad", argv: ["script", "--stdin"] }),
          JSON.stringify({ id: "after-script", argv: ["get", "title"] }),
          JSON.stringify({ argv: [], id: "late-id" }),
          '{"id":1.0,"argv":["get","title"]}',
          JSON.stringify({ id: "no-all", argv: ["close", "--all"] }),
          JSON.stringify({ id: "no-out", argv: ["eval", "1", "--out", "/tmp/x"] }),
        ];
        const res = await runProcess(
          bin,
          ["browse", "--session", "s-par", "stdio"],
          { ARDIA_DATA_DIR: srv.dir, ARDIA_BROWSE_BUILD: "w7-par" },
          parityLines,
        );
        expect(res.code, res.report()).toBe(0);
        const replies = res.stdout.trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
        const byId = new Map<string, Record<string, unknown>>();
        for (const r of replies) byId.set(`${typeof r["id"]}:${String(r["id"])}`, r);
        expect(byId.get("string:script-bad")?.["code"]).toBe("usage_error");
        expect(byId.get("string:after-script")?.["ok"]).toBe(true);
        expect(byId.get("string:late-id")?.["code"]).toBe("usage_error");
        expect(byId.get("number:1")?.["ok"]).toBe(true);
        expect(byId.get("string:no-all")?.["code"]).toBe("usage_error");
        expect(byId.get("string:no-out")?.["code"]).toBe("usage_error");
      }
    } finally {
      await srv.close();
    }
  });

  test("busy_elsewhere returns retryable error, relative scripts honor request cwd, and quit/exit --all are refused", async () => {
    const reqDir = fs.realpathSync(fs.mkdtempSync("/tmp/ardia-w7-cwd-"));
    tempDirs.push(reqDir);
    fs.writeFileSync(path.join(reqDir, "s.js"), "return 42;\n");

    const srv = await makeSocketServer("s-r2", "w7-r2", (req, send) => {
      const reqId = Number(req["req_id"]);
      const argv = req["argv"] as string[];
      if (argv[0] === "busy") {
        send({ req_id: reqId, exit: 0, out: "", err: "", busy_elsewhere: true });
        return;
      }
      send({ req_id: reqId, exit: 0, out: `stdin:${String(req["stdin"])}\n`, err: "" });
    });
    try {
      for (const bin of [BIN, CORE]) {
        const res = await runProcess(
          bin,
          ["browse", "--session", "s-r2", "stdio"],
          { ARDIA_DATA_DIR: srv.dir, ARDIA_BROWSE_BUILD: "w7-r2" },
          [
            JSON.stringify({ id: "b1", argv: ["busy"] }),
            JSON.stringify({ id: "rel", argv: ["script", "s.js"], cwd: reqDir }),
            JSON.stringify({ id: "q1", argv: ["quit", "--all"] }),
            JSON.stringify({ id: "e1", argv: ["exit", "--all"] }),
          ],
        );
        expect(res.code, res.report()).toBe(0);
        const replies = res.stdout.trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
        const byId = new Map<string, Record<string, unknown>>();
        for (const r of replies) byId.set(String(r["id"]), r);
        expect(byId.get("b1")?.["ok"]).toBe(false);
        expect(byId.get("b1")?.["code"]).toBe("busy_elsewhere");
        expect(byId.get("rel")?.["ok"]).toBe(true);
        expect(byId.get("rel")?.["out"]).toBe("stdin:return 42;\n\n");
        expect(byId.get("q1")?.["code"]).toBe("usage_error");
        expect(byId.get("e1")?.["code"]).toBe("usage_error");
      }
    } finally {
      await srv.close();
    }
  });

  test("TS fallback preserves reply IDs with token-like text, matches native symlink script paths, and exits promptly on SIGINT during closed-stdin drain", async () => {
    const bigPayload = "Y".repeat(5 * 1024 * 1024);
    const srv = await makeSocketServer("s-r3", "w7-r3", (req, send) => {
      const reqId = Number(req["req_id"]);
      const argv = req["argv"] as string[];
      if (argv[0] === "big") {
        send({ req_id: reqId, exit: 0, out: `${bigPayload}\n`, err: "" });
        return;
      }
      send({ req_id: reqId, exit: 0, out: `stdin:${String(req["stdin"] ?? "")}\n`, err: "" });
    });
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "w7-sym-"));
    try {
      const targetDir = path.join(tmpRoot, "real", "nested");
      const workDir = path.join(tmpRoot, "work");
      fs.mkdirSync(targetDir, { recursive: true });
      fs.mkdirSync(workDir, { recursive: true });
      fs.writeFileSync(path.join(tmpRoot, "real", "s.js"), "real-script");
      fs.writeFileSync(path.join(tmpRoot, "work", "s.js"), "work-script");
      fs.symlinkSync(targetDir, path.join(workDir, "jump"));

      const tokenId = "req?token=supersecret123";
      for (const bin of [BIN, CORE]) {
        const res = await runProcess(
          bin,
          ["browse", "--session", "s-r3", "stdio"],
          { ARDIA_DATA_DIR: srv.dir, ARDIA_BROWSE_BUILD: "w7-r3" },
          [JSON.stringify({ id: tokenId, cwd: workDir, argv: ["script", "jump/../s.js"] })],
        );
        expect(res.code, res.report()).toBe(0);
        const parsed = JSON.parse(res.stdout.trim()) as Record<string, unknown>;
        expect(parsed["id"]).toBe(tokenId);
        expect(parsed["out"]).toBe("stdin:real-script\n");
      }

      const fifoPath = path.join(tmpRoot, "out.fifo");
      execFileSync("mkfifo", [fifoPath], { timeout: 10_000 });
      const readFd = fs.openSync(fifoPath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
      const writeFd = fs.openSync(fifoPath, fs.constants.O_WRONLY);
      try {
        const child = Bun.spawn([CORE, "browse", "--session", "s-r3", "stdio"], {
          env: { ...process.env, ARDIA_DATA_DIR: srv.dir, ARDIA_BROWSE_BUILD: "w7-r3", NO_COLOR: "1" },
          stdin: Buffer.from(`${JSON.stringify({ id: "drain-int", argv: ["big"] })}\n`, "utf8"),
          stdout: writeFd,
          stderr: "pipe",
        });
        fs.closeSync(writeFd);
        let exited: number | null = null;
        const exitPromise = child.exited.then((code) => {
          exited = code;
          return code;
        });
        await new Promise((r) => setTimeout(r, 350));
        expect(exited).toBeNull();
        const t0 = Date.now();
        child.kill("SIGINT");
        const exitCode = await Promise.race([
          exitPromise,
          new Promise<number>((resolve) => {
            setTimeout(() => {
              child.kill("SIGKILL");
              resolve(-1);
            }, 2000);
          }),
        ]);
        const stderr = await new Response(child.stderr).text();
        const sigintReport = `exit ${exitCode}, signal ${child.signalCode ?? "none"}, mock daemon received ${srv.stats.receivedLines} requests and sent ${srv.stats.sent} replies, stderr ${JSON.stringify(stderr.slice(-2000))}`;
        expect(exitCode, sigintReport).toBe(130);
        expect(child.signalCode, sigintReport).toBeNull();
        expect(Date.now() - t0).toBeLessThan(1500);
      } finally {
        fs.closeSync(readFd);
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
      await srv.close();
    }
  });
});
