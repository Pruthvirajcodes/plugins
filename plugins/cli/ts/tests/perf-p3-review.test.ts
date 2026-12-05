import { afterEach, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { splitGlobals } from "../src/browse/args.ts";
import { parseConfig } from "../src/browse/daemon/config.ts";
import { encodeAnswer } from "../src/browse/daemon/render.ts";
import { Daemon } from "../src/browse/daemon/server.ts";
import { spawnDaemon } from "../src/browse/daemon/spawn.ts";
import { BrowseError } from "../src/browse/errors.ts";
import { PathError, browseDir, closeFd, takeLock } from "../src/browse/paths.ts";
import { openPersistentSession } from "../src/browse/serve.ts";
import { AUTO_SESSION_CAP, deriveAutoSession, openBrowseDir, withRegistry } from "../src/browse/session.ts";
import { endpointChoice, endpointKey, namespaceName, rootOf, sessionKey, wsKey } from "../src/browse/request.ts";
import { dumps } from "../src/json.ts";
import { loadLibc } from "../src/libc.ts";
import { closeDir } from "../src/privatefs.ts";
import { Secrets } from "../src/redact.ts";
import { Call } from "../src/telemetry.ts";

const TS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = path.join(TS_DIR, "dist", "ardia-ts");
const CORE = path.join(TS_DIR, "dist", "ardia-core");

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop() as string;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join("/tmp", prefix)));
  tempDirs.push(dir);
  return dir;
}

function sessionKeyFor(dir: string, session: string, build: string): string {
  const seed = Buffer.from(`\0token:${dir}\0${session}\0build:${build}`, "utf8");
  return crypto.createHash("sha256").update(seed).digest("hex").slice(0, 24);
}

function makeSocketServer(
  session: string,
  build: string,
  onRequest: (
    req: Record<string, unknown>,
    send: (reply: Record<string, unknown>) => void,
    socket: net.Socket,
    connIndex: number,
  ) => void,
): Promise<{ dir: string; sockPath: string; key: string; connections: () => number; close: () => Promise<void> }> {
  const dir = makeTempDir("ardia-p3r-");
  const browseDir = path.join(dir, "Browse");
  fs.mkdirSync(browseDir, { mode: 0o700, recursive: true });
  fs.chmodSync(dir, 0o700);
  const key = sessionKeyFor(dir, session, build);
  const sockPath = path.join(browseDir, `${key}.sock`);
  let connCount = 0;
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    connCount += 1;
    const idx = connCount;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let buf = "";
    const send = (reply: Record<string, unknown>) => {
      if (!socket.destroyed) socket.write(`${JSON.stringify(reply)}\n`);
    };
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      for (;;) {
        const nl = buf.indexOf("\n");
        if (nl < 0) break;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        const req = JSON.parse(line) as Record<string, unknown>;
        onRequest(req, send, socket, idx);
      }
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(sockPath, () => {
      fs.chmodSync(sockPath, 0o600);
      resolve({
        dir,
        sockPath,
        key,
        connections: () => connCount,
        close: async () => {
          server.close();
          for (const s of sockets) s.destroy();
          server.unref();
        },
      });
    });
  });
}

async function runStdioProcess(
  exe: string,
  args: string[],
  env: Record<string, string>,
  lines: string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([exe, ...args], {
    env: { ...process.env, ...env },
    stdin: Buffer.from(lines.map((line) => `${line}\n`).join(""), "utf8"),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code, stdout, stderr };
}

describe("PR P3 review hardening regressions", () => {
  test("P1-1: encodeAnswer preserves req_id on oversized replies so subsequent requests succeed", async () => {
    const encoded = encodeAnswer(0, "x".repeat(4096), "", [["req_id", 42n], ["daemon", "ts/test"]], 512, "eval", false);
    const parsed = JSON.parse(encoded.toString("utf8")) as Record<string, unknown>;
    expect(parsed["req_id"]).toBe(42);
    expect(parsed["exit"]).toBe(1);

    loadLibc(path.join(TS_DIR, "dist", "ardia-libc.so"));
    const tmp = makeTempDir("ardia-p3r-oversize-");
    const browse = path.join(tmp, "Browse");
    fs.mkdirSync(browse, { recursive: true, mode: 0o700 });
    fs.chmodSync(tmp, 0o700);
    const key = "112233445566778899aabbcc";
    const cfg = new Map<string, unknown>([
      ["session", "p3r-oversize"],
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
    (daemon as unknown as { encodeRequest: (req: Record<string, unknown>, stop: AbortController, reqId: number | null) => Promise<Buffer> }).encodeRequest = async (req, _stop, reqId) => {
      const argv = req["argv"] as string[];
      if (argv[0] === "big") {
        return encodeAnswer(0, "a".repeat(2048), "", [["req_id", BigInt(reqId ?? 0)], ["daemon", "ts/test"]], 512, "eval", false);
      }
      return encodeAnswer(0, "second-ok\n", "", [["req_id", BigInt(reqId ?? 0)], ["daemon", "ts/test"]], 512, "eval", false);
    };
    const written: string[] = [];
    const fakeSocket = Object.assign(new EventEmitter(), {
      destroyed: false,
      readableEnded: false,
      pause() {},
      resume() {},
      write(chunk: Buffer | string, cb?: (err?: Error | null) => void) {
        written.push(Buffer.isBuffer(chunk) ? chunk.toString("utf8") : chunk);
        cb?.(null);
        return true;
      },
      end() {},
      destroy() {
        this.destroyed = true;
      },
    });
    try {
      const firstReq = { keep_alive: true, req_id: 1, argv: ["big"], options: {}, cwd: tmp, env: {} };
      const secondReq = Buffer.from(`${JSON.stringify({ keep_alive: true, req_id: 2, argv: ["small"], options: {}, cwd: tmp, env: {} })}\n`, "utf8");
      const run = (daemon as unknown as { handlePersistent: (s: unknown, req: Record<string, unknown>, tail: Buffer) => Promise<void> }).handlePersistent(
        fakeSocket,
        firstReq,
        secondReq,
      );
      fakeSocket.readableEnded = true;
      fakeSocket.emit("end");
      await run;
      const replies = written
        .join("")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      const r1 = replies.find((r) => r["req_id"] === 1);
      const r2 = replies.find((r) => r["req_id"] === 2);
      expect(r1).toBeDefined();
      expect(r1?.["exit"]).toBe(1);
      expect(r2).toBeDefined();
      expect(r2?.["exit"]).toBe(0);
      expect(r2?.["out"]).toBe("second-ok\n");
    } finally {
      if (daemon.lockFd !== null) fs.closeSync(daemon.lockFd);
      fs.closeSync(daemon.dirFd);
    }
  });

  test("P1-2: daemon handlePersistent pauses socket reads on outbound write backlog and resumes on drain", async () => {
    loadLibc(path.join(TS_DIR, "dist", "ardia-libc.so"));
    const tmp = makeTempDir("ardia-p3r-bp-");
    const browse = path.join(tmp, "Browse");
    fs.mkdirSync(browse, { recursive: true, mode: 0o700 });
    fs.chmodSync(tmp, 0o700);
    const key = "2233445566778899aabbccdd";
    const cfg = new Map<string, unknown>([
      ["session", "p3r-bp"],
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
    const bigPayload = Buffer.from(`${JSON.stringify({ exit: 0, out: "z".repeat(5 * 1024 * 1024), err: "", req_id: 1 })}\n`, "utf8");
    (daemon as unknown as { encodeRequest: (req: Record<string, unknown>, stop: AbortController, reqId: number | null) => Promise<Buffer> }).encodeRequest = async (_req, _stop, reqId) => {
      if (reqId === 1 || reqId === 2) return bigPayload;
      return Buffer.from(`${JSON.stringify({ exit: 0, out: "ok\n", err: "", req_id: reqId })}\n`, "utf8");
    };
    let pauses = 0;
    let resumes = 0;
    const pendingCallbacks: (() => void)[] = [];
    const fakeSocket = Object.assign(new EventEmitter(), {
      destroyed: false,
      readableEnded: false,
      pause() {
        pauses += 1;
      },
      resume() {
        resumes += 1;
      },
      write(_chunk: Buffer | string, cb?: (err?: Error | null) => void) {
        if (cb) pendingCallbacks.push(() => cb(null));
        return true;
      },
      end() {},
      destroy() {
        this.destroyed = true;
      },
    });
    try {
      const firstReq = { keep_alive: true, req_id: 1, argv: ["a"], options: {}, cwd: tmp, env: {} };
      const tail = Buffer.from(`${JSON.stringify({ keep_alive: true, req_id: 2, argv: ["b"], options: {}, cwd: tmp, env: {} })}\n`, "utf8");
      const run = (daemon as unknown as { handlePersistent: (s: unknown, req: Record<string, unknown>, tail: Buffer) => Promise<void> }).handlePersistent(
        fakeSocket,
        firstReq,
        tail,
      );
      await new Promise((r) => setTimeout(r, 40));
      expect(pauses).toBeGreaterThanOrEqual(1);
      const resumesBefore = resumes;
      while (pendingCallbacks.length > 0) {
        pendingCallbacks.shift()!();
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(resumes).toBeGreaterThan(resumesBefore);
      fakeSocket.readableEnded = true;
      fakeSocket.emit("end");
      await run;
    } finally {
      if (daemon.lockFd !== null) fs.closeSync(daemon.lockFd);
      fs.closeSync(daemon.dirFd);
    }
  });

  test("P2-1: TS fallback retires closing connection after close and session_closing and opens fresh socket", async () => {
    const build = "p3r-close";
    const srv = await makeSocketServer("p3r-close-s", build, (req, send) => {
      const reqId = req["req_id"] as number;
      const argv = req["argv"] as string[];
      if (argv[0] === "close") {
        send({ req_id: reqId, exit: 0, out: "closed\n", err: "" });
        return;
      }
      if (argv[0] === "closing-err") {
        send({ req_id: reqId, exit: 1, out: "", err: "closing\n", code: "session_closing" });
        return;
      }
      send({ req_id: reqId, exit: 0, out: `ok-${reqId}\n`, err: "" });
    });
    try {
      const child = spawn(CORE, ["browse", "--session", "p3r-close-s", "--data-dir", srv.dir, "stdio"], {
        env: { ...process.env, ARDIA_BROWSE_BUILD: build, ARDIA_TELEMETRY: "off" },
        stdio: ["pipe", "pipe", "pipe"],
      });
      const replies: Record<string, unknown>[] = [];
      let buf = "";
      let notify: (() => void) | null = null;
      child.stdout.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        for (;;) {
          const nl = buf.indexOf("\n");
          if (nl < 0) break;
          replies.push(JSON.parse(buf.slice(0, nl)) as Record<string, unknown>);
          buf = buf.slice(nl + 1);
        }
        notify?.();
      });
      const waitForCount = async (n: number) => {
        const deadline = Date.now() + 5000;
        while (replies.length < n && Date.now() < deadline) {
          await new Promise<void>((r) => {
            notify = r;
            setTimeout(r, 25);
          });
        }
      };
      child.stdin.write(`${JSON.stringify({ id: 1, argv: ["close"] })}\n`);
      await waitForCount(1);
      child.stdin.write(`${JSON.stringify({ id: 2, argv: ["closing-err"] })}\n`);
      await waitForCount(2);
      child.stdin.write(`${JSON.stringify({ id: 3, argv: ["get", "title"] })}\n`);
      await waitForCount(3);
      child.stdin.end();
      const exitCode = await new Promise<number>((r) => child.once("close", (c) => r(c ?? -1)));
      expect(exitCode).toBe(0);
      expect(replies.map((r) => [r["id"], r["ok"]])).toEqual([
        [1, true],
        [2, false],
        [3, true],
      ]);
      expect(srv.connections()).toBe(3);
    } finally {
      await srv.close();
    }
  });

  test("P2-2: TS fallback resolves cancelled request immediately while connect is pending", async () => {
    const dir = makeTempDir("ardia-p3r-cancel-");
    const browseDir = path.join(dir, "Browse");
    fs.mkdirSync(browseDir, { mode: 0o700, recursive: true });
    fs.chmodSync(dir, 0o700);
    const build = "p3r-cancel";
    const session = "p3r-cancel-s";
    const key = sessionKeyFor(dir, session, build);
    const lockPath = path.join(browseDir, `${key}.lock`);
    const sockPath = path.join(browseDir, `${key}.sock`);
    const holder = spawn(
      "python3",
      ["-c", "import fcntl, sys, time; f = open(sys.argv[1], 'w'); fcntl.flock(f, fcntl.LOCK_EX); print('locked', flush=True); time.sleep(30)", lockPath],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    await new Promise<void>((resolve) => {
      holder.stdout.once("data", () => resolve());
    });
    let server: net.Server | null = null;
    try {
      const child = spawn(CORE, ["browse", "--session", session, "--data-dir", dir, "stdio"], {
        env: { ...process.env, ARDIA_BROWSE_BUILD: build, ARDIA_TELEMETRY: "off" },
        stdio: ["pipe", "pipe", "pipe"],
      });
      const replies: Record<string, unknown>[] = [];
      let buf = "";
      let notify: (() => void) | null = null;
      child.stdout.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        for (;;) {
          const nl = buf.indexOf("\n");
          if (nl < 0) break;
          replies.push(JSON.parse(buf.slice(0, nl)) as Record<string, unknown>);
          buf = buf.slice(nl + 1);
        }
        notify?.();
      });
      const waitForCount = async (n: number, ms = 3000) => {
        const deadline = Date.now() + ms;
        while (replies.length < n && Date.now() < deadline) {
          await new Promise<void>((r) => {
            notify = r;
            setTimeout(r, 20);
          });
        }
      };
      const t0 = Date.now();
      child.stdin.write(`${JSON.stringify({ id: "c1", argv: ["get", "title"] })}\n`);
      child.stdin.write(`${JSON.stringify({ id: "k2", argv: ["get", "url"] })}\n`);
      child.stdin.write(`${JSON.stringify({ cancel: "c1" })}\n`);
      await waitForCount(1, 2000);
      const cancelElapsed = Date.now() - t0;
      expect(replies.length).toBe(1);
      expect(replies[0]?.["id"]).toBe("c1");
      expect(replies[0]?.["code"]).toBe("interrupted");
      expect(replies[0]?.["exit"]).toBe(130);
      expect(cancelElapsed).toBeLessThan(2000);

      server = net.createServer((socket) => {
        let sbuf = "";
        socket.on("data", (chunk) => {
          sbuf += chunk.toString("utf8");
          for (;;) {
            const nl = sbuf.indexOf("\n");
            if (nl < 0) break;
            const req = JSON.parse(sbuf.slice(0, nl)) as Record<string, unknown>;
            sbuf = sbuf.slice(nl + 1);
            socket.write(`${JSON.stringify({ req_id: req["req_id"], exit: 0, out: "kept-ok\n", err: "" })}\n`);
          }
        });
      });
      await new Promise<void>((resolve, reject) => {
        server!.once("error", reject);
        server!.listen(sockPath, () => {
          fs.chmodSync(sockPath, 0o600);
          resolve();
        });
      });
      await waitForCount(2, 4000);
      child.stdin.end();
      const exitCode = await new Promise<number>((r) => child.once("close", (c) => r(c ?? -1)));
      expect(exitCode).toBe(0);
      expect(replies.length).toBe(2);
      expect(replies[1]?.["id"]).toBe("k2");
      expect(replies[1]?.["ok"]).toBe(true);
      expect(replies[1]?.["out"]).toBe("kept-ok\n");
    } finally {
      holder.kill("SIGKILL");
      if (server !== null) {
        await new Promise<void>((r) => server!.close(() => r()));
      }
    }
  });

  test("P2-4: native C11 stdio exits 1 at once and says why when stdin fd 0 is closed", () => {
    const dir = makeTempDir("ardia-p3r-nval-");
    const t0 = Date.now();
    const res = spawnSync("sh", ["-c", 'exec "$1" browse --session p3r-nval --data-dir "$2" stdio 0<&-', "sh", BIN, dir], {
      env: { ...process.env, ARDIA_TELEMETRY: "off" },
      encoding: "utf8",
      timeout: 5000,
    });
    expect(res.status, res.stderr).toBe(1);
    expect(res.stderr).toContain("ardia browse stdio: standard input was closed at launch, so no requests can be read");
    expect(res.stdout).toBe("");
    expect(Date.now() - t0).toBeLessThan(4000);
  });

  test("P2-5: both native C11 and TS fallback refuse FIFO script files without blocking", async () => {
    const build = "p3r-fifo";
    const srv = await makeSocketServer("p3r-fifo-s", build, (req, send) => {
      send({ req_id: req["req_id"], exit: 0, out: "ok\n", err: "" });
    });
    try {
      const fifoPath = path.join(srv.dir, "pipe.js");
      execFileSync("mkfifo", [fifoPath], { timeout: 10_000 });
      for (const exe of [BIN, CORE]) {
        const t0 = Date.now();
        const res = await runStdioProcess(
          exe,
          ["browse", "--session", "p3r-fifo-s", "--data-dir", srv.dir, "stdio"],
          { ARDIA_BROWSE_BUILD: build, ARDIA_TELEMETRY: "off" },
          [JSON.stringify({ id: 1, argv: ["script", "-f", fifoPath] })],
        );
        expect(Date.now() - t0).toBeLessThan(4000);
        expect(res.code).toBe(0);
        const line = JSON.parse(res.stdout.trim()) as Record<string, unknown>;
        expect(line["id"]).toBe(1);
        expect(line["ok"]).toBe(false);
        expect(line["code"]).toBe("usage_error");
      }
    } finally {
      await srv.close();
    }
  });

  test("P2-7: native C11 stdio uses length-aware JSON key checks so embedded NUL keys are ignored", async () => {
    const build = "p3r-nul";
    const srv = await makeSocketServer("p3r-nul-s", build, (req, send, socket) => {
      const reqId = req["req_id"] as number;
      socket.write(`{"req_id\\u0000x":999,"req_id":${reqId},"exit\\u0000x":1,"exit":0,"out":"nul-ok\\n","err":""}\n`);
    });
    try {
      const res = await runStdioProcess(
        BIN,
        ["browse", "--session", "p3r-nul-s", "--data-dir", srv.dir, "stdio"],
        { ARDIA_BROWSE_BUILD: build, ARDIA_TELEMETRY: "off" },
        [
          '{"id\\u0000x":99,"id":1,"argv\\u0000x":["bad"],"argv":["get","title"],"cancel\\u0000x":1}',
        ],
      );
      expect(res.code).toBe(0);
      const reply = JSON.parse(res.stdout.trim()) as Record<string, unknown>;
      expect(reply["id"]).toBe(1);
      expect(reply["ok"]).toBe(true);
      expect(reply["out"]).toBe("nul-ok\n");
    } finally {
      await srv.close();
    }
  });

  test("P2-8: native C11 stdio enforces MAX_RESPONSE_BYTES per frame, not across multi-reply chunks", async () => {
    const dir = makeTempDir("ardia-p3r-frame-");
    const testBin = path.join(dir, "ardia-thin-small-max");
    const thinFiles = fs
      .readdirSync(path.join(TS_DIR, "native", "thin"))
      .filter((f) => f.endsWith(".c"))
      .map((f) => path.join(TS_DIR, "native", "thin", f));
    const cc = process.platform === "darwin" ? "xcrun" : "cc";
    const ccArgs =
      process.platform === "darwin"
        ? ["clang", "-std=c11", "-Wall", "-Wextra", "-Werror", "-O2", "-DMAX_RESPONSE_BYTES=4096", "-o", testBin, ...thinFiles]
        : ["-std=c11", "-Wall", "-Wextra", "-Werror", "-O2", "-D_GNU_SOURCE", "-pthread", "-DMAX_RESPONSE_BYTES=4096", "-o", testBin, ...thinFiles, "-lm"];
    execFileSync(cc, ccArgs, { timeout: 30_000 });
    fs.copyFileSync(path.join(TS_DIR, "dist", "ardia-libc.so"), path.join(dir, "ardia-libc.so"));
    fs.copyFileSync(CORE, path.join(dir, "ardia-core"));
    fs.chmodSync(path.join(dir, "ardia-core"), 0o755);

    const build = "p3r-frame";
    const seenIds: number[] = [];
    const srv = await makeSocketServer("p3r-frame-s", build, (req, _send, socket) => {
      seenIds.push(req["req_id"] as number);
      if (seenIds.length === 2) {
        const p1 = JSON.stringify({ req_id: seenIds[0], exit: 0, out: "a".repeat(3000), err: "" });
        const p2 = JSON.stringify({ req_id: seenIds[1], exit: 0, out: "b".repeat(3000), err: "" });
        socket.write(`${p1}\n${p2}\n`);
      }
    });
    try {
      const res = await runStdioProcess(
        testBin,
        ["browse", "--session", "p3r-frame-s", "--data-dir", srv.dir, "stdio"],
        { ARDIA_BROWSE_BUILD: build, ARDIA_TELEMETRY: "off" },
        [
          JSON.stringify({ id: 1, argv: ["get", "title"] }),
          JSON.stringify({ id: 2, argv: ["get", "url"] }),
        ],
      );
      expect(res.code).toBe(0);
      const replies = res.stdout
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(replies.length).toBe(2);
      expect(replies[0]?.["ok"]).toBe(true);
      expect(replies[1]?.["ok"]).toBe(true);
    } finally {
      await srv.close();
    }
  });

  test("P2-9: TS fallback redacts payload fields before serializing envelope so JSON stays valid", async () => {
    const build = "p3r-redact";
    const secret = 'tok","evil":"1';
    const wsUrl = `ws://127.0.0.1:1/devtools/browser/p3r?k=${secret}`;
    const dir = makeTempDir("ardia-p3r-redact-");
    const browseDir = path.join(dir, "Browse");
    fs.mkdirSync(browseDir, { mode: 0o700, recursive: true });
    fs.chmodSync(dir, 0o700);
    const seed = Buffer.from(`\0${wsKey(wsUrl)}\0p3r-redact-s\0build:${build}`, "utf8");
    const key = crypto.createHash("sha256").update(seed).digest("hex").slice(0, 24);
    const sockPath = path.join(browseDir, `${key}.sock`);
    const server = net.createServer((socket) => {
      let sbuf = "";
      socket.on("data", (chunk) => {
        sbuf += chunk.toString("utf8");
        for (;;) {
          const nl = sbuf.indexOf("\n");
          if (nl < 0) break;
          const req = JSON.parse(sbuf.slice(0, nl)) as Record<string, unknown>;
          sbuf = sbuf.slice(nl + 1);
          socket.write(`${JSON.stringify({ req_id: req["req_id"], exit: 0, out: `leaked ${secret}\n`, err: "" })}\n`);
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(sockPath, () => {
        fs.chmodSync(sockPath, 0o600);
        resolve();
      });
    });
    try {
      const res = await runStdioProcess(
        CORE,
        ["browse", "--session", "p3r-redact-s", "--ws", wsUrl, "--data-dir", dir, "stdio"],
        { ARDIA_BROWSE_BUILD: build, ARDIA_TELEMETRY: "off" },
        [JSON.stringify({ id: "r1", argv: ["get", "title"] })],
      );
      expect(res.code).toBe(0);
      const reply = JSON.parse(res.stdout.trim()) as Record<string, unknown>;
      expect(reply["id"]).toBe("r1");
      expect(reply["ok"]).toBe(true);
      expect(reply["out"]).toBe("leaked ***\n");
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  test("P3-1: TS fallback defers automatic-session registry write on empty stdin", async () => {
    const dir = makeTempDir("ardia-p3r-auto-");
    const res = await runStdioProcess(
      CORE,
      ["browse", "--data-dir", dir, "stdio"],
      { ARDIA_TELEMETRY: "off" },
      [],
    );
    expect(res.code).toBe(0);
    expect(fs.existsSync(path.join(dir, "Browse"))).toBe(false);
  });

  test("P3-4: scripts/build.sh rejects --out colliding with ardia-core or ardia-libc.so", () => {
    for (const badName of ["ardia-core", "ardia-libc.so"]) {
      const res = spawnSync("sh", [path.join(TS_DIR, "scripts", "build.sh"), "--out", `/tmp/p3r-collide/${badName}`], {
        encoding: "utf8",
        timeout: 15_000,
      });
      expect(res.status).toBe(64);
      expect(res.stderr).toContain("collides with companion binary");
    }
  });

  test("R2-P1: daemon bounds reply production when persistent socket writes stall", async () => {
    loadLibc(path.join(TS_DIR, "dist", "ardia-libc.so"));
    const tmp = makeTempDir("ardia-p3r-r2-bp-");
    const browse = path.join(tmp, "Browse");
    fs.mkdirSync(browse, { recursive: true, mode: 0o700 });
    fs.chmodSync(tmp, 0o700);
    const key = "33445566778899aabbccddee";
    const cfg = new Map<string, unknown>([
      ["session", "p3r-r2-bp"],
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
    const oneMiB = "y".repeat(1024 * 1024);
    let encodedCount = 0;
    (daemon as unknown as { encodeRequest: (req: Record<string, unknown>, stop: AbortController, reqId: number | null) => Promise<Buffer> }).encodeRequest = async (_req, _stop, reqId) => {
      encodedCount += 1;
      await new Promise((r) => setTimeout(r, 2));
      return Buffer.from(`${JSON.stringify({ exit: 0, out: oneMiB, err: "", req_id: reqId })}\n`, "utf8");
    };
    const pendingCallbacks: (() => void)[] = [];
    const fakeSocket = Object.assign(new EventEmitter(), {
      destroyed: false,
      readableEnded: false,
      pause() {},
      resume() {},
      write(_chunk: Buffer | string, cb?: (err?: Error | null) => void) {
        if (cb) pendingCallbacks.push(() => cb(null));
        return true;
      },
      end() {},
      destroy() {
        this.destroyed = true;
      },
    });
    try {
      const firstReq = { keep_alive: true, req_id: 1, argv: ["get", "title"], options: {}, cwd: tmp, env: {} };
      const tailLines: string[] = [];
      for (let i = 2; i <= 16; i += 1) {
        tailLines.push(JSON.stringify({ keep_alive: true, req_id: i, argv: ["get", "title"], options: {}, cwd: tmp, env: {} }));
      }
      const run = (daemon as unknown as { handlePersistent: (s: unknown, req: Record<string, unknown>, tail: Buffer) => Promise<void> }).handlePersistent(
        fakeSocket,
        firstReq,
        Buffer.from(`${tailLines.join("\n")}\n`, "utf8"),
      );
      await new Promise((r) => setTimeout(r, 80));
      expect(encodedCount).toBeLessThanOrEqual(8);
      expect(encodedCount).toBeGreaterThanOrEqual(4);
      const deadline = Date.now() + 5000;
      while ((encodedCount < 16 || pendingCallbacks.length > 0) && Date.now() < deadline) {
        while (pendingCallbacks.length > 0) pendingCallbacks.shift()!();
        await new Promise((r) => setTimeout(r, 5));
      }
      fakeSocket.readableEnded = true;
      fakeSocket.emit("end");
      await run;
      expect(encodedCount).toBe(16);
    } finally {
      if (daemon.lockFd !== null) fs.closeSync(daemon.lockFd);
      fs.closeSync(daemon.dirFd);
    }
  });

  test("R2-P2: TS fallback drains retired socket after replacement socket closes post-stdin-EOF", async () => {
    const build = "p3r-r2-drain";
    let releaseOld: (() => void) | null = null;
    const srv = await makeSocketServer("p3r-r2-drain-s", build, (req, send, socket, connIndex) => {
      const reqId = req["req_id"] as number;
      const argv = req["argv"] as string[];
      if (connIndex === 1 && argv[0] === "slow") {
        releaseOld = () => {
          send({ req_id: reqId, exit: 0, out: "old-drained\n", err: "" });
          socket.end();
        };
        return;
      }
      if (connIndex === 1 && argv[0] === "close") {
        send({ req_id: reqId, exit: 0, out: "closed\n", err: "" });
        return;
      }
      if (connIndex === 2) {
        send({ req_id: reqId, exit: 0, out: "new-ok\n", err: "" });
        socket.end();
        setTimeout(() => releaseOld?.(), 60);
      }
    });
    try {
      const child = Bun.spawn([CORE, "browse", "--session", "p3r-r2-drain-s", "--data-dir", srv.dir, "stdio"], {
        env: { ...process.env, ARDIA_BROWSE_BUILD: build, ARDIA_TELEMETRY: "off" },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
      const replies: Record<string, unknown>[] = [];
      let buf = "";
      let notify = null as (() => void) | null;
      const decoder = new TextDecoder();
      const pumped = (async () => {
        for await (const chunk of child.stdout) {
          buf += decoder.decode(chunk, { stream: true });
          for (;;) {
            const nl = buf.indexOf("\n");
            if (nl < 0) break;
            replies.push(JSON.parse(buf.slice(0, nl)) as Record<string, unknown>);
            buf = buf.slice(nl + 1);
          }
          notify?.();
        }
      })();
      const waitForCount = async (n: number) => {
        const deadline = Date.now() + 5000;
        while (replies.length < n && Date.now() < deadline) {
          await new Promise<void>((r) => {
            notify = r;
            setTimeout(r, 20);
          });
        }
      };
      child.stdin.write(`${JSON.stringify({ id: "old", argv: ["slow"] })}\n`);
      child.stdin.write(`${JSON.stringify({ id: "cls", argv: ["close"] })}\n`);
      await child.stdin.flush();
      await waitForCount(1);
      child.stdin.write(`${JSON.stringify({ id: "new", argv: ["get", "url"] })}\n`);
      await child.stdin.flush();
      await child.stdin.end();
      const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text(), pumped]);
      expect(exitCode, `signal ${child.signalCode ?? "none"}, replies ${JSON.stringify(replies)}, stderr ${JSON.stringify(stderr.slice(-2000))}`).toBe(0);
      expect(srv.connections()).toBe(2);
      const byId = new Map(replies.map((r) => [r["id"], r]));
      expect(byId.get("cls")?.["ok"]).toBe(true);
      expect(byId.get("new")?.["ok"]).toBe(true);
      expect(byId.get("old")?.["ok"]).toBe(true);
      expect(byId.get("old")?.["out"]).toBe("old-drained\n");
    } finally {
      await srv.close();
    }
  });

  test("R2-P3: TS fallback spawnDaemon refuses hard-linked log without truncating or chmodding target", () => {
    loadLibc(path.join(TS_DIR, "dist", "ardia-libc.so"));
    const tmp = makeTempDir("ardia-p3r-r2-link-");
    const browse = path.join(tmp, "Browse");
    fs.mkdirSync(browse, { recursive: true, mode: 0o700 });
    fs.chmodSync(tmp, 0o700);
    const key = "445566778899aabbccddeeff";
    const target = path.join(tmp, "victim.txt");
    fs.writeFileSync(target, "keep-my-data", { mode: 0o644 });
    fs.chmodSync(target, 0o644);
    fs.linkSync(target, path.join(browse, `${key}.log`));
    const dirFd = browseDir(tmp, false);
    try {
      const cfg = new Map<string, unknown>([
        ["session", "p3r-r2-link"],
        ["namespace", "default"],
        ["key", key],
        ["data_root", tmp],
      ]);
      expect(() => spawnDaemon(dirFd, key, cfg as never, { kind: "ts", program: CORE })).toThrow(PathError);
      expect(fs.readFileSync(target, "utf8")).toBe("keep-my-data");
      expect(fs.statSync(target).mode & 0o777).toBe(0o644);
    } finally {
      closeFd(dirFd);
    }
  });

  test("R3-P2: read-lane session info answers immediately while 4 scripts occupy the write-lane encoder slots, and duplicate req_id stays rejected while cancel reply drains", async () => {
    loadLibc(path.join(TS_DIR, "dist", "ardia-libc.so"));
    const tmp = makeTempDir("ardia-p3r-r3-lane-");
    const browse = path.join(tmp, "Browse");
    fs.mkdirSync(browse, { recursive: true, mode: 0o700 });
    fs.chmodSync(tmp, 0o700);
    const key = "5566778899aabbccddeeff00";
    const cfg = new Map<string, unknown>([
      ["session", "p3r-r3-lane"],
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
    const releaseScripts: (() => void)[] = [];
    const seenReplies: Record<string, unknown>[] = [];
    (daemon as unknown as { encodeRequest: (req: Record<string, unknown>, stop: AbortController, reqId: number | null) => Promise<Buffer> }).encodeRequest = async (req, stop, reqId) => {
      const argv = req["argv"] as string[];
      if (argv[0] === "script") {
        await new Promise<void>((resolve, reject) => {
          releaseScripts.push(resolve);
          stop.signal.addEventListener("abort", () => reject(stop.signal.reason), { once: true });
        });
        return Buffer.from(`${JSON.stringify({ exit: 0, out: "script-done\n", err: "", req_id: reqId })}\n`, "utf8");
      }
      return Buffer.from(`${JSON.stringify({ exit: 0, out: "session-info-ok\n", err: "", req_id: reqId })}\n`, "utf8");
    };
    let stallWrites = false;
    const stalledCallbacks: (() => void)[] = [];
    const fakeSocket = Object.assign(new EventEmitter(), {
      destroyed: false,
      readableEnded: false,
      pause() {},
      resume() {},
      write(chunk: Buffer | string, cb?: (err?: Error | null) => void) {
        const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : chunk;
        for (const line of text.trim().split("\n")) {
          if (line) seenReplies.push(JSON.parse(line) as Record<string, unknown>);
        }
        if (stallWrites && cb) {
          stalledCallbacks.push(() => cb(null));
        } else {
          cb?.(null);
        }
        return true;
      },
      end() {},
      destroy() {
        this.destroyed = true;
      },
    });
    try {
      const firstReq = { keep_alive: true, req_id: 1, argv: ["script", "-c", "1"], options: {}, cwd: tmp, env: {} };
      const tail = [
        JSON.stringify({ keep_alive: true, req_id: 2, argv: ["script", "-c", "2"], options: {}, cwd: tmp, env: {} }),
        JSON.stringify({ keep_alive: true, req_id: 3, argv: ["script", "-c", "3"], options: {}, cwd: tmp, env: {} }),
        JSON.stringify({ keep_alive: true, req_id: 4, argv: ["script", "-c", "4"], options: {}, cwd: tmp, env: {} }),
        JSON.stringify({ keep_alive: true, req_id: 5, argv: ["session", "info"], options: {}, cwd: tmp, env: {} }),
      ].join("\n");
      const run = (daemon as unknown as { handlePersistent: (s: unknown, req: Record<string, unknown>, tail: Buffer) => Promise<void> }).handlePersistent(
        fakeSocket,
        firstReq,
        Buffer.from(`${tail}\n`, "utf8"),
      );
      await new Promise((r) => setTimeout(r, 40));
      expect(seenReplies.some((r) => r["req_id"] === 5 && r["out"] === "session-info-ok\n")).toBe(true);

      stallWrites = true;
      fakeSocket.emit("data", Buffer.from(`${JSON.stringify({ cancel: 1 })}\n`, "utf8"));
      await new Promise((r) => setTimeout(r, 20));
      fakeSocket.emit("data", Buffer.from(`${JSON.stringify({ keep_alive: true, req_id: 1, argv: ["session", "info"], options: {}, cwd: tmp, env: {} })}\n`, "utf8"));
      await new Promise((r) => setTimeout(r, 20));
      stallWrites = false;
      while (stalledCallbacks.length > 0) stalledCallbacks.shift()!();
      while (releaseScripts.length > 0) releaseScripts.shift()!();
      fakeSocket.readableEnded = true;
      fakeSocket.emit("end");
      await run;
      const req1Replies = seenReplies.filter((r) => r["req_id"] === 1);
      expect(req1Replies.some((r) => r["code"] === "interrupted")).toBe(true);
      expect(req1Replies.some((r) => r["code"] === "usage")).toBe(true);
    } finally {
      if (daemon.lockFd !== null) fs.closeSync(daemon.lockFd);
      fs.closeSync(daemon.dirFd);
    }
  });

  test("CR-1: daemon cleanup bounds persistent-socket drain and continues browser cleanup", async () => {
    const tmp = makeTempDir("p3-cr1-");
    const cfg = new Map<string, unknown>([
      ["session", "cr1-test"],
      ["namespace", "default"],
      ["key", "0123456789abcdef01234567"],
      ["data_root", tmp],
      ["ws", null],
      ["port", null],
      ["data_dir", tmp],
      ["endpoint_label", "local"],
      ["idle_timeout_ms", null],
      ["debug", false],
      ["no_auto_dialog", false],
      ["pin_tab", null],
      ["for_plugin", false],
      ["owner", "0123456789abcdef01234567"],
    ]);
    const daemon = new Daemon(parseConfig(dumps(cfg as never, "spaced")));
    let stopped = false;
    let destroyed = false;
    let holdsClosed = false;
    let disconnected = false;
    (daemon as unknown as { persistentSockets: Set<unknown> }).persistentSockets.add({
      stopAccepting() {
        stopped = true;
      },
      drain() {
        return new Promise<void>(() => {});
      },
      destroy() {
        destroyed = true;
      },
    });
    (daemon as unknown as { holds: { close: () => Promise<void> } }).holds.close = async () => {
      holdsClosed = true;
    };
    (daemon as unknown as { state: { disconnect: () => Promise<void>; connected: boolean } }).state.disconnect = async () => {
      disconnected = true;
    };
    try {
      const start = Date.now();
      await (daemon as unknown as { cleanupInner: () => Promise<void> }).cleanupInner();
      const elapsed = Date.now() - start;
      expect(elapsed).toBeGreaterThanOrEqual(1900);
      expect(elapsed).toBeLessThan(3500);
      expect(stopped).toBe(true);
      expect(destroyed).toBe(true);
      expect(holdsClosed).toBe(true);
      expect(disconnected).toBe(true);
    } finally {
      if (daemon.lockFd !== null) fs.closeSync(daemon.lockFd);
      fs.closeSync(daemon.dirFd);
    }
  });

  test("CR-1b: full settle and cleanup shutdown unblocks stalled persistent socket writes instead of burning cleanupTimeout", async () => {
    const tmp = makeTempDir("p3-cr1b-");
    const cfg = new Map<string, unknown>([
      ["session", "cr1b-test"],
      ["namespace", "default"],
      ["key", "1123456789abcdef01234567"],
      ["data_root", tmp],
      ["ws", null],
      ["port", null],
      ["data_dir", tmp],
      ["endpoint_label", "local"],
      ["idle_timeout_ms", null],
      ["debug", false],
      ["no_auto_dialog", false],
      ["pin_tab", null],
      ["for_plugin", false],
      ["owner", "1123456789abcdef01234567"],
    ]);
    const daemon = new Daemon(parseConfig(dumps(cfg as never, "spaced")));
    (daemon as unknown as { settleTimeout: number }).settleTimeout = 0.2;
    (daemon as unknown as { cleanupTimeout: number }).cleanupTimeout = 5;
    let holdsClosed = false;
    let disconnected = false;
    (daemon as unknown as { holds: { close: () => Promise<void> } }).holds.close = async () => {
      holdsClosed = true;
    };
    (daemon as unknown as { state: { disconnect: () => Promise<void>; connected: boolean } }).state.disconnect = async () => {
      disconnected = true;
    };
    (daemon as unknown as { encodeRequest: (req: Record<string, unknown>, stop: AbortController, reqId: number | null) => Promise<Buffer> }).encodeRequest = async (_req, _stop, reqId) =>
      Buffer.from(`${JSON.stringify({ exit: 0, out: "ok\n", err: "", req_id: reqId })}\n`, "utf8");
    const fakeSocket = Object.assign(new EventEmitter(), {
      destroyed: false,
      readableEnded: false,
      pause() {},
      resume() {},
      write(_chunk: Buffer | string, _cb?: (err?: Error | null) => void) {
        return false;
      },
      end() {},
      destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        fakeSocket.emit("close");
      },
    });
    try {
      const persistentRun = (daemon as unknown as { handlePersistent: (s: unknown, req: Record<string, unknown>, tail: Buffer) => Promise<void> }).handlePersistent(
        fakeSocket,
        { keep_alive: true, req_id: 1, argv: ["session", "info"], options: {}, cwd: tmp, env: {} },
        Buffer.alloc(0),
      );
      await new Promise((r) => setTimeout(r, 40));
      const start = Date.now();
      await daemon.settle();
      await daemon.cleanup();
      await persistentRun;
      const elapsed = Date.now() - start;
      expect(elapsed).toBeLessThan(1500);
      expect(fakeSocket.destroyed).toBe(true);
      expect(holdsClosed).toBe(true);
      expect(disconnected).toBe(true);
    } finally {
      if (daemon.lockFd !== null) fs.closeSync(daemon.lockFd);
      fs.closeSync(daemon.dirFd);
    }
  });

  test("CR-2: openPersistentSession re-runs auto-session admission on reconnect after eviction", async () => {
    const tmp = makeTempDir("p3-cr2-");
    const savedSession = process.env["ARDIA_SESSION"];
    const savedAgentSession = process.env["AGENT_BROWSER_SESSION"];
    const savedAuto = process.env["ARDIA_BROWSE_AUTO_SESSION"];
    const savedPlugin = process.env["ARDIA_BROWSE_FOR_PLUGIN"];
    delete process.env["ARDIA_SESSION"];
    delete process.env["AGENT_BROWSER_SESSION"];
    process.env["ARDIA_BROWSE_AUTO_SESSION"] = "1";
    delete process.env["ARDIA_BROWSE_FOR_PLUGIN"];
    const lockFds: number[] = [];
    const dir = openBrowseDir(tmp);
    const sockets = new Set<net.Socket>();
    let server: net.Server | null = null;
    try {
      const { found } = splitGlobals(["--data-dir", tmp, "stdio"]);
      const autoId = deriveAutoSession(process.cwd());
      const ep = endpointChoice(found);
      const root = rootOf(ep);
      const key = sessionKey(namespaceName(found), endpointKey(ep, root), autoId, false);
      const sockPath = path.join(tmp, "Browse", `${key}.sock`);
      server = net.createServer((s) => {
        sockets.add(s);
        s.on("close", () => sockets.delete(s));
      });
      await new Promise<void>((resolve, reject) => {
        server!.once("error", reject);
        server!.listen(sockPath, () => {
          fs.chmodSync(sockPath, 0o600);
          resolve();
        });
      });

      const persistent = await openPersistentSession(found, new Secrets(), new Call(["stdio"]), "/nonexistent/no-daemon");
      const firstLink = await persistent.connect();
      firstLink.destroy();
      server.close();
      for (const s of sockets) s.destroy();
      server.unref();
      server = null;
      fs.rmSync(sockPath, { force: true });
      expect(persistent.isAuto()).toBe(true);

      const now = Math.trunc(Date.now() / 1000);
      const liveKeys: Record<string, number> = {};
      for (let i = 0; i < AUTO_SESSION_CAP; i += 1) {
        const liveKey = `cr2-live-${i}`;
        const fd = takeLock(`${liveKey}.lock`, dir.fd, false);
        if (fd === null) throw new Error(`could not lock ${liveKey}`);
        lockFds.push(fd);
        liveKeys[liveKey] = now;
      }
      withRegistry(dir, () => ({
        registry: { sessions: liveKeys, evicted: { [key]: now } },
        value: null,
      }));

      let caught: unknown = null;
      try {
        await persistent.connect();
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(BrowseError);
      expect(["session_limit", "session_busy"]).toContain((caught as BrowseError).code ?? "");
    } finally {
      if (server !== null) {
        server.close();
        for (const s of sockets) s.destroy();
        server.unref();
      }
      for (const fd of lockFds) closeFd(fd);
      closeDir(dir);
      if (savedSession === undefined) delete process.env["ARDIA_SESSION"];
      else process.env["ARDIA_SESSION"] = savedSession;
      if (savedAgentSession === undefined) delete process.env["AGENT_BROWSER_SESSION"];
      else process.env["AGENT_BROWSER_SESSION"] = savedAgentSession;
      if (savedAuto === undefined) delete process.env["ARDIA_BROWSE_AUTO_SESSION"];
      else process.env["ARDIA_BROWSE_AUTO_SESSION"] = savedAuto;
      if (savedPlugin === undefined) delete process.env["ARDIA_BROWSE_FOR_PLUGIN"];
      else process.env["ARDIA_BROWSE_FOR_PLUGIN"] = savedPlugin;
    }
  });

  test("CR-3: stdio client discards buffered tail and exits nonzero on stdin read error", () => {
    const tmp = makeTempDir("p3-cr3-");
    const script = [
      `import { splitGlobals } from ${JSON.stringify(path.join(TS_DIR, "src/browse/args.ts"))};`,
      `import { runStdio } from ${JSON.stringify(path.join(TS_DIR, "src/browse/stdio-client.ts"))};`,
      `import { Secrets } from ${JSON.stringify(path.join(TS_DIR, "src/redact.ts"))};`,
      `import { Call } from ${JSON.stringify(path.join(TS_DIR, "src/telemetry.ts"))};`,
      `const { found } = splitGlobals(["--data-dir", ${JSON.stringify(tmp)}, "--session", "cr3-test", "stdio"]);`,
      `const run = runStdio(found, new Secrets(), new Call(["stdio"]), null);`,
      `process.stdin.emit("data", Buffer.from(JSON.stringify({ id: "tail", argv: ["help"] }), "utf8"));`,
      `process.stdin.emit("error", new Error("stdin broke"));`,
      `const code = await run;`,
      `process.exit(code);`,
    ].join("\n");
    const result = spawnSync(process.execPath, ["-e", script], {
      cwd: TS_DIR,
      encoding: "utf8",
      timeout: 10000,
    });
    expect(result.status).toBe(1);
    expect(result.stdout.trim()).toBe("");
  });
});
