import { afterEach, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { listenPrivate } from "./private-socket.ts";

const TS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = path.join(TS_DIR, "dist", "ardia-ts");
const CORE = path.join(TS_DIR, "dist", "ardia-core");
const ADDON = path.join(TS_DIR, "dist", "ardia-libc.so");

const tempDirs: string[] = [];
const cleanups: (() => void)[] = [];

afterEach(() => {
  while (cleanups.length > 0) {
    try {
      (cleanups.pop() as () => void)();
    } catch {}
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop() as string;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function startFakeCdp(): { port: number; stop: () => void } {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, srv) {
      const u = new URL(req.url);
      if (u.pathname === "/json/version") {
        return Response.json({
          Browser: "FakeArdia/1.0",
          webSocketDebuggerUrl: `ws://127.0.0.1:${srv.port}/devtools/browser/fake`,
        });
      }
      if (u.pathname === "/devtools/browser/fake") {
        if (srv.upgrade(req)) return undefined;
      }
      return new Response("not found", { status: 404 });
    },
    websocket: {
      message(ws, raw) {
        const msg = JSON.parse(String(raw)) as { id: number; method: string };
        if (msg.method === "Target.setDiscoverTargets") {
          ws.send(JSON.stringify({ id: msg.id, result: {} }));
        } else if (msg.method === "Target.getTargets") {
          ws.send(
            JSON.stringify({
              id: msg.id,
              result: {
                targetInfos: [
                  { targetId: "T1", type: "page", title: "Wave29 Tab", url: "https://example.test/", attached: false },
                ],
              },
            }),
          );
        } else {
          ws.send(JSON.stringify({ id: msg.id, result: {} }));
        }
      },
    },
  });
  const stop = () => server.stop(true);
  cleanups.push(stop);
  return { port: server.port as number, stop };
}

function runBin(bin: string, args: string[], env: Record<string, string | undefined>, timeoutMs = 15000): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const killChild = () => {
      try {
        child.kill("SIGKILL");
      } catch {}
    };
    const timer = setTimeout(killChild, timeoutMs);
    cleanups.push(killChild);
    child.stdout.on("data", (d) => (out += d.toString("utf8")));
    child.stderr.on("data", (d) => (err += d.toString("utf8")));
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, out, err });
    });
  });
}

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join("/tmp", prefix)));
  tempDirs.push(dir);
  return dir;
}

function sessionKey(ns: string, endpointKey: string, session: string, build: string): string {
  return crypto.createHash("sha256").update(Buffer.from(`${ns}\0${endpointKey}\0${session}\0build:${build}`, "utf8")).digest("hex").slice(0, 24);
}

function makeWrappedThinBin(): { thin: string; logFile: string } {
  const dir = makeTempDir("ardia-w29wrap-");
  const thin = path.join(dir, "ardia-ts");
  const wrappedCore = path.join(dir, "ardia-core");
  const logFile = path.join(dir, "core-calls.log");
  fs.copyFileSync(BIN, thin);
  fs.chmodSync(thin, 0o755);
  fs.symlinkSync(ADDON, path.join(dir, "ardia-libc.so"));
  const script = `#!/bin/sh\nprintf '%s\\n' "$*" >> "${logFile}"\nexec "${CORE}" "$@"\n`;
  fs.writeFileSync(wrappedCore, script, { mode: 0o755 });
  return { thin, logFile };
}

describe("Wave 29: direct thin-client daemon spawn and deferred command load", () => {
  test("cold explicit session spawns ardia-core daemon directly without CLI fallback", async () => {
    if (!fs.existsSync(BIN) || !fs.existsSync(CORE) || !fs.existsSync(ADDON)) return;
    const cdp = startFakeCdp();
    const data = makeTempDir("ardia-w29-");
    const build = "0.0.0.dev0+wave29test";
    const env = { ARDIA_DATA_DIR: data, ARDIA_BROWSE_BUILD: build };
    const key = sessionKey("", `port:${cdp.port}`, "direct1", build);
    const { thin, logFile } = makeWrappedThinBin();
    try {
      const res = await runBin(thin, ["browse", "--json", "--port", String(cdp.port), "--session", "direct1", "tab", "list"], env);
      expect(res.code).toBe(0);
      const parsed = JSON.parse(res.out) as { success: boolean; data: { tabs: { title: string }[] } };
      expect(parsed.success).toBe(true);
      expect(parsed.data.tabs.some((t) => t.title === "Wave29 Tab")).toBe(true);

      const calls = fs.readFileSync(logFile, "utf8").trim().split("\n");
      expect(calls).toEqual(["daemon"]);

      const metaPath = path.join(data, "Browse", `${key}.json`);
      expect(fs.existsSync(metaPath)).toBe(true);
      const meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as { session: string; endpoint: string; pid: number };
      expect(meta.session).toBe("direct1");
      expect(meta.endpoint).toBe(`--port ${cdp.port}`);
      expect(meta.pid).toBeGreaterThan(0);

      const closed = await runBin(thin, ["browse", "--port", String(cdp.port), "--session", "direct1", "close"], env);
      expect(closed.code).toBe(0);
    } finally {
      await runBin(BIN, ["browse", "--port", String(cdp.port), "--session", "direct1", "close"], env);
    }
  });

  test("detached daemon closes inherited caller fds and unblocks caller SIGTERM mask", async () => {
    if (!fs.existsSync(BIN) || !fs.existsSync(CORE)) return;
    const cdp = startFakeCdp();
    const data = makeTempDir("ardia-w29fd-");
    const build = "0.0.0.dev0+wave29fd";
    const key = sessionKey("", `port:${cdp.port}`, "fdtest1", build);
    const env = { ARDIA_DATA_DIR: data, ARDIA_BROWSE_BUILD: build };
    const py = [
      "import os, signal, subprocess, sys, select",
      "r, w = os.pipe()",
      "os.set_inheritable(w, True)",
      "signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGTERM})",
      `p = subprocess.Popen([${JSON.stringify(BIN)}, 'browse', '--json', '--port', '${cdp.port}', '--session', 'fdtest1', 'tab', 'list'], pass_fds=(w,), stdout=subprocess.PIPE, stderr=subprocess.PIPE)`,
      "os.close(w)",
      "out, err = p.communicate(timeout=15)",
      "ready, _, _ = select.select([r], [], [], 2.0)",
      "data = os.read(r, 16) if ready else b'STUCK'",
      "os.close(r)",
      "sys.stdout.write(f'{p.returncode}:{len(data)}:{data.decode()}')",
    ].join("\n");
    try {
      const pyRes = await runBin("python3", ["-c", py], env, 20000);
      expect(pyRes.code).toBe(0);
      expect(pyRes.out).toBe("0:0:");

      const metaPath = path.join(data, "Browse", `${key}.json`);
      const meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as { pid: number };
      process.kill(meta.pid, "SIGTERM");
      const deadline = Date.now() + 5000;
      let alive = true;
      while (Date.now() < deadline) {
        try {
          process.kill(meta.pid, 0);
        } catch {
          alive = false;
          break;
        }
        await Bun.sleep(20);
      }
      expect(alive).toBe(false);
    } finally {
      await runBin(BIN, ["browse", "--port", String(cdp.port), "--session", "fdtest1", "close"], env);
    }
  });

  test("8 concurrent cold stdio clients on one session all succeed across rounds", async () => {
    if (!fs.existsSync(BIN) || !fs.existsSync(CORE)) return;
    const cdp = startFakeCdp();
    const build = "0.0.0.dev0+wave29race";
    for (let round = 0; round < 3; round++) {
      const data = makeTempDir(`ardia-w29c${round}-`);
      const env = { ARDIA_DATA_DIR: data, ARDIA_BROWSE_BUILD: build };
      const session = `race${round}`;
      try {
        const results = await Promise.all(
          Array.from({ length: 8 }, (_, idx) =>
            new Promise<{ code: number; line: string }>((resolve) => {
              const child = spawn(BIN, ["browse", "--port", String(cdp.port), "--session", session, "stdio"], {
                env: { ...process.env, ...env },
                stdio: ["pipe", "pipe", "pipe"],
              });
              const killChild = () => {
                try {
                  child.kill("SIGKILL");
                } catch {}
              };
              const timer = setTimeout(killChild, 15000);
              cleanups.push(killChild);
              let out = "";
              child.stdout.on("data", (d) => {
                out += d.toString("utf8");
                if (out.includes("\n")) child.stdin.end();
              });
              child.on("close", (code) => {
                clearTimeout(timer);
                resolve({ code: code ?? 1, line: out.split("\n")[0] ?? "" });
              });
              child.stdin.write(`${JSON.stringify({ id: idx + 1, argv: ["tab", "list"] })}\n`);
            }),
          ),
        );
        for (const r of results) {
          expect(r.code).toBe(0);
          const parsed = JSON.parse(r.line) as { ok: boolean; exit: number; out: string };
          expect(parsed.ok).toBe(true);
          expect(parsed.exit).toBe(0);
          expect(parsed.out).toContain("Wave29 Tab");
        }
      } finally {
        await runBin(BIN, ["browse", "--port", String(cdp.port), "--session", session, "close"], env);
      }
    }
  }, 30000);

  test("cold stdio spawns lazily, ignores empty EOF, repairs 0644 log, and respawns with 0ms delay after close", async () => {
    if (!fs.existsSync(BIN) || !fs.existsSync(CORE) || !fs.existsSync(ADDON)) return;
    const cdp = startFakeCdp();
    const data = makeTempDir("ardia-w29s-");
    const build = "0.0.0.dev0+wave29stdio";
    const env = { ARDIA_DATA_DIR: data, ARDIA_BROWSE_BUILD: build };
    const key = sessionKey("", `port:${cdp.port}`, "stdio1", build);
    const { thin, logFile } = makeWrappedThinBin();
    try {
      const emptyRes = await new Promise<number>((resolve) => {
        const child = spawn(thin, ["browse", "--port", String(cdp.port), "--session", "stdio1", "stdio"], {
          env: { ...process.env, ...env },
          stdio: ["pipe", "pipe", "pipe"],
        });
        const killChild = () => {
          try {
            child.kill("SIGKILL");
          } catch {}
        };
        const timer = setTimeout(killChild, 10000);
        cleanups.push(killChild);
        child.stdin.end();
        child.on("close", (code) => {
          clearTimeout(timer);
          resolve(code ?? 1);
        });
      });
      expect(emptyRes).toBe(0);
      expect(fs.existsSync(logFile)).toBe(false);
      expect(fs.existsSync(path.join(data, "Browse", `${key}.json`))).toBe(false);

      const browseDir = path.join(data, "Browse");
      fs.mkdirSync(browseDir, { mode: 0o700 });
      const logPath = path.join(browseDir, `${key}.log`);
      fs.writeFileSync(logPath, "old log\n", { mode: 0o644 });
      fs.chmodSync(logPath, 0o644);

      const replies = await new Promise<{ code: number; lines: string[]; pids: number[] }>((resolve) => {
        const child = spawn(thin, ["browse", "--port", String(cdp.port), "--session", "stdio1", "stdio"], {
          env: { ...process.env, ...env },
          stdio: ["pipe", "pipe", "pipe"],
        });
        const killChild = () => {
          try {
            child.kill("SIGKILL");
          } catch {}
        };
        const timer = setTimeout(killChild, 15000);
        cleanups.push(killChild);
        let buf = "";
        const lines: string[] = [];
        const pids: number[] = [];
        const metaPath = path.join(browseDir, `${key}.json`);
        child.stdout.on("data", (d) => {
          buf += d.toString("utf8");
          while (buf.includes("\n")) {
            const idx = buf.indexOf("\n");
            const line = buf.slice(0, idx);
            buf = buf.slice(idx + 1);
            lines.push(line);
            if (lines.length === 1 || lines.length === 3 || lines.length === 5) {
              pids.push((JSON.parse(fs.readFileSync(metaPath, "utf8")) as { pid: number }).pid);
              if (lines.length < 5) child.stdin.write(`${JSON.stringify({ id: lines.length + 1, argv: ["close"] })}\n`);
              else child.stdin.end();
            } else if (lines.length === 2 || lines.length === 4) {
              child.stdin.write(`${JSON.stringify({ id: lines.length + 1, argv: ["tab", "list"] })}\n`);
            }
          }
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          resolve({ code: code ?? 1, lines, pids });
        });
        child.stdin.write(`${JSON.stringify({ id: 1, argv: ["tab", "list"] })}\n`);
      });

      expect(replies.code).toBe(0);
      expect(replies.lines.length).toBe(5);
      expect(fs.statSync(logPath).mode & 0o777).toBe(0o600);
      for (const idx of [0, 2, 4]) {
        const r = JSON.parse(replies.lines[idx] as string) as { ok: boolean; exit: number; out: string };
        expect(r.ok).toBe(true);
        expect(r.exit).toBe(0);
        expect(r.out).toContain("Wave29 Tab");
      }
      expect(new Set(replies.pids).size).toBe(3);
      const calls = fs.readFileSync(logFile, "utf8").trim().split("\n");
      expect(calls).toEqual(["daemon", "daemon", "daemon"]);
    } finally {
      await runBin(BIN, ["browse", "--port", String(cdp.port), "--session", "stdio1", "close"], env);
    }
  });

  test("cold stdio keeps reading malformed lines and cancels pending requests while startup lock is held", async () => {
    if (!fs.existsSync(BIN) || !fs.existsSync(CORE)) return;
    const cdp = startFakeCdp();
    const data = makeTempDir("ardia-w29nb-");
    const build = "0.0.0.dev0+wave29nb";
    const env = { ARDIA_DATA_DIR: data, ARDIA_BROWSE_BUILD: build };
    const key = sessionKey("", `port:${cdp.port}`, "held1", build);
    const browseDir = path.join(data, "Browse");
    fs.mkdirSync(browseDir, { mode: 0o700 });
    const lockPath = path.join(browseDir, `${key}.lock`);

    const locker = spawn("python3", [
      "-c",
      `import fcntl, os, sys, time\nfd = os.open(${JSON.stringify(lockPath)}, os.O_CREAT | os.O_RDWR, 0o600)\nfcntl.flock(fd, fcntl.LOCK_EX)\nsys.stdout.write('L\\n'); sys.stdout.flush()\ntime.sleep(30)\n`,
    ], { stdio: ["ignore", "pipe", "ignore"] });
    const killLocker = () => {
      try {
        locker.kill("SIGKILL");
      } catch {}
    };
    cleanups.push(killLocker);
    await new Promise<void>((resolve) => locker.stdout.once("data", () => resolve()));

    try {
      const t0 = performance.now();
      const res = await new Promise<{ code: number; lines: string[]; elapsedMs: number }>((resolve) => {
        const child = spawn(BIN, ["browse", "--port", String(cdp.port), "--session", "held1", "stdio"], {
          env: { ...process.env, ...env },
          stdio: ["pipe", "pipe", "pipe"],
        });
        const killChild = () => {
          try {
            child.kill("SIGKILL");
          } catch {}
        };
        const timer = setTimeout(killChild, 8000);
        cleanups.push(killChild);
        let buf = "";
        const lines: string[] = [];
        child.stdout.on("data", (d) => {
          buf += d.toString("utf8");
          while (buf.includes("\n")) {
            const idx = buf.indexOf("\n");
            lines.push(buf.slice(0, idx));
            buf = buf.slice(idx + 1);
            if (lines.length === 2) child.stdin.end();
          }
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          resolve({ code: code ?? 1, lines, elapsedMs: performance.now() - t0 });
        });
        child.stdin.write(`${JSON.stringify({ id: 1, argv: ["tab", "list"] })}\n`);
        child.stdin.write("not-json\n");
        child.stdin.write(`${JSON.stringify({ cancel: 1 })}\n`);
      });

      expect(res.code).toBe(0);
      expect(res.elapsedMs).toBeLessThan(2000);
      expect(res.lines.length).toBe(2);
      const first = JSON.parse(res.lines[0] as string) as { code: string };
      const second = JSON.parse(res.lines[1] as string) as { id: number; exit: number; code: string };
      expect(first.code).toBe("usage_error");
      expect(second.id).toBe(1);
      expect(second.exit).toBe(130);
      expect(second.code).toBe("interrupted");
    } finally {
      killLocker();
    }
  });

  test("refuses symlinked log, FIFO log/lock, wrong-mode Browse dir, and out-of-range ports without hanging", async () => {
    if (!fs.existsSync(BIN) || !fs.existsSync(CORE)) return;
    const cdp = startFakeCdp();
    const data = makeTempDir("ardia-w29sec-");
    const build = "0.0.0.dev0+wave29sec";
    const env = { ARDIA_DATA_DIR: data, ARDIA_BROWSE_BUILD: build };

    const browseDir = path.join(data, "Browse");
    fs.mkdirSync(browseDir, { mode: 0o700 });
    const targetFile = path.join(data, "sentinel.txt");
    fs.writeFileSync(targetFile, "untouched");
    const key = sessionKey("", `port:${cdp.port}`, "symlink1", build);
    fs.symlinkSync(targetFile, path.join(browseDir, `${key}.log`));

    const symRes = await runBin(BIN, ["browse", "--json", "--port", String(cdp.port), "--session", "symlink1", "tab", "list"], env);
    expect(symRes.code).not.toBe(0);
    expect(fs.readFileSync(targetFile, "utf8")).toBe("untouched");

    const fifoKey = sessionKey("", `port:${cdp.port}`, "fifo1", build);
    spawnSync("mkfifo", ["-m", "0600", path.join(browseDir, `${fifoKey}.log`)], { timeout: 10_000 });
    const t0 = performance.now();
    const fifoRes = await runBin(BIN, ["browse", "--json", "--port", String(cdp.port), "--session", "fifo1", "tab", "list"], env, 5000);
    expect(fifoRes.code).not.toBe(0);
    expect(performance.now() - t0).toBeLessThan(4000);

    const fifoLockKey = sessionKey("", `port:${cdp.port}`, "fifolock1", build);
    spawnSync("mkfifo", ["-m", "0600", path.join(browseDir, `${fifoLockKey}.lock`)], { timeout: 10_000 });
    const t1 = performance.now();
    const fifoLockRes = await runBin(BIN, ["browse", "--json", "--port", String(cdp.port), "--session", "fifolock1", "tab", "list"], env, 5000);
    expect(fifoLockRes.code).not.toBe(0);
    expect(performance.now() - t1).toBeLessThan(4000);

    const badDir = makeTempDir("ardia-w29mode-");
    fs.mkdirSync(path.join(badDir, "Browse"), { mode: 0o755 });
    fs.chmodSync(path.join(badDir, "Browse"), 0o755);
    const modeRes = await runBin(BIN, ["browse", "--json", "--port", String(cdp.port), "--session", "mode1", "tab", "list"], {
      ARDIA_DATA_DIR: badDir,
      ARDIA_BROWSE_BUILD: build,
    });
    expect(modeRes.code).not.toBe(0);

    const badPort = await runBin(BIN, ["browse", "--json", "--port", "70000", "--session", "portbad", "tab", "list"], {
      ARDIA_DATA_DIR: makeTempDir("ardia-w29port-"),
      ARDIA_BROWSE_BUILD: build,
    });
    expect(badPort.code).not.toBe(0);
  });

  test("daemon installs SIGTERM handler before ready_fd across 15/15 immediate-signal runs", async () => {
    if (!fs.existsSync(CORE)) return;
    for (let i = 0; i < 15; i++) {
      const data = makeTempDir(`ardia-w29rdy${i}-`);
      fs.mkdirSync(path.join(data, "Browse"), { mode: 0o700 });
      const key = `0123456789abcdef012345${String(i).padStart(2, "0")}`;
      const cfg = JSON.stringify({
        key,
        data_root: data,
        session: `rdy${i}`,
        port: 19999,
        idle_timeout_ms: null,
        ready_fd: 3,
        namespace: "",
        ws: null,
        data_dir: null,
      });
      const child = Bun.spawn(["/bin/sh", "-c", 'exec "$0" daemon 3>&1 1>&2', CORE], {
        stdin: Buffer.from(cfg, "utf8"),
        stdout: "pipe",
        stderr: "pipe",
        cwd: "/",
        env: { ...process.env },
      });
      const killChild = () => {
        try {
          child.kill("SIGKILL");
        } catch {}
      };
      const timer = setTimeout(killChild, 8000);
      cleanups.push(killChild);
      const reader = child.stdout.getReader();
      const first = await reader.read();
      const byte = first.done ? "" : new TextDecoder().decode(first.value);
      if (byte.length > 0) child.kill("SIGTERM");
      reader.releaseLock();
      const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      clearTimeout(timer);
      const res = { byte, code, signal: child.signalCode ?? null, stderr };
      expect(res.byte, res.stderr).toBe("R");
      expect(res.signal, res.stderr).toBeNull();
      expect(res.code, res.stderr).toBe(0);
      expect(fs.existsSync(path.join(data, "Browse", `${key}.sock`))).toBe(false);
      expect(fs.existsSync(path.join(data, "Browse", `${key}.json`))).toBe(false);
    }
  }, 30000);

  test("cancel during cold startup preserves request order and concurrent close+command reconnects cleanly", async () => {
    if (!fs.existsSync(BIN) || !fs.existsSync(CORE)) return;
    const cdp = startFakeCdp();
    const data = makeTempDir("ardia-w29ord-");
    const build = "0.0.0.dev0+wave29ord";
    const env = { ARDIA_DATA_DIR: data, ARDIA_BROWSE_BUILD: build };
    const key = sessionKey("", `port:${cdp.port}`, "ord1", build);
    const browseDir = path.join(data, "Browse");
    fs.mkdirSync(browseDir, { mode: 0o700 });
    const lockPath = path.join(browseDir, `${key}.lock`);
    const sockPath = path.join(browseDir, `${key}.sock`);

    const locker = spawn("python3", [
      "-c",
      `import fcntl, os, sys\nfd = os.open(${JSON.stringify(lockPath)}, os.O_CREAT | os.O_RDWR, 0o600)\nfcntl.flock(fd, fcntl.LOCK_EX)\nsys.stdout.write('L\\n'); sys.stdout.flush()\nsys.stdin.read()\n`,
    ], { stdio: ["pipe", "pipe", "ignore"] });
    const killLocker = () => {
      try {
        locker.kill("SIGKILL");
      } catch {}
    };
    cleanups.push(killLocker);
    await new Promise<void>((resolve) => locker.stdout.once("data", () => resolve()));

    const seenArgvs: string[][] = [];
    const mockServer = net.createServer((sock) => {
      let buf = "";
      sock.on("data", (d) => {
        buf += d.toString("utf8");
        while (buf.includes("\n")) {
          const idx = buf.indexOf("\n");
          const msg = JSON.parse(buf.slice(0, idx)) as { req_id: number; argv: string[] };
          buf = buf.slice(idx + 1);
          seenArgvs.push(msg.argv);
          sock.write(`${JSON.stringify({ req_id: msg.req_id, exit: 0, out: `${msg.argv[1] ?? "ok"}\n`, err: "" })}\n`);
        }
      });
    });
    cleanups.push(() => {
      try {
        mockServer.close();
      } catch {}
    });

    try {
      const orderRes = await new Promise<{ code: number; lines: string[] }>((resolve, reject) => {
        const child = spawn(BIN, ["browse", "--port", String(cdp.port), "--session", "ord1", "stdio"], {
          env: { ...process.env, ...env },
          stdio: ["pipe", "pipe", "pipe"],
        });
        const killChild = () => {
          try {
            child.kill("SIGKILL");
          } catch {}
        };
        const timer = setTimeout(killChild, 10000);
        cleanups.push(killChild);
        let buf = "";
        const lines: string[] = [];
        let stage = 0;
        child.stdout.on("data", (d) => {
          buf += d.toString("utf8");
          while (buf.includes("\n")) {
            const idx = buf.indexOf("\n");
            lines.push(buf.slice(0, idx));
            buf = buf.slice(idx + 1);
            if (stage === 0 && lines.length === 1) {
              stage = 1;
              child.stdin.write(`${JSON.stringify({ id: 3, argv: ["open", "https://c.test"] })}\n`);
              listenPrivate(mockServer, sockPath).then(
                () => locker.stdin.end(),
                (error: unknown) => {
                  clearTimeout(timer);
                  killChild();
                  killLocker();
                  reject(error);
                },
              );
            } else if (stage === 1 && lines.length === 3) {
              child.stdin.end();
            }
          }
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          resolve({ code: code ?? 1, lines });
        });
        child.stdin.write(`${JSON.stringify({ id: 1, argv: ["open", "https://a.test"] })}\n`);
        child.stdin.write(`${JSON.stringify({ id: 2, argv: ["open", "https://b.test"] })}\n`);
        child.stdin.write(`${JSON.stringify({ cancel: 1 })}\n`);
      });
      mockServer.close();
      expect(orderRes.code).toBe(0);
      expect(seenArgvs).toEqual([["open", "https://b.test"], ["open", "https://c.test"]]);

      const data2 = makeTempDir("ardia-w29cc-");
      const env2 = { ARDIA_DATA_DIR: data2, ARDIA_BROWSE_BUILD: build };
      try {
        const ccRes = await new Promise<{ code: number; lines: string[] }>((resolve) => {
          const child = spawn(BIN, ["browse", "--port", String(cdp.port), "--session", "cc1", "stdio"], {
            env: { ...process.env, ...env2 },
            stdio: ["pipe", "pipe", "pipe"],
          });
          const killChild = () => {
            try {
              child.kill("SIGKILL");
            } catch {}
          };
          const timer = setTimeout(killChild, 15000);
          cleanups.push(killChild);
          let buf = "";
          const lines: string[] = [];
          let stage = 0;
          child.stdout.on("data", (d) => {
            buf += d.toString("utf8");
            while (buf.includes("\n")) {
              const idx = buf.indexOf("\n");
              lines.push(buf.slice(0, idx));
              buf = buf.slice(idx + 1);
              if (stage === 0 && lines.length === 1) {
                stage = 1;
                child.stdin.write(`${JSON.stringify({ id: 2, argv: ["close"] })}\n${JSON.stringify({ id: 3, argv: ["tab", "list"] })}\n`);
              } else if (stage === 1 && lines.length === 3) {
                stage = 2;
                child.stdin.write(`${JSON.stringify({ id: 4, argv: ["tab", "list"] })}\n`);
              } else if (stage === 2 && lines.length === 4) {
                child.stdin.end();
              }
            }
          });
          child.on("close", (code) => {
            clearTimeout(timer);
            resolve({ code: code ?? 1, lines });
          });
          child.stdin.write(`${JSON.stringify({ id: 1, argv: ["tab", "list"] })}\n`);
        });
        expect(ccRes.code).toBe(0);
        const byId = new Map(ccRes.lines.map((l) => {
          const p = JSON.parse(l) as { id: number; ok: boolean; exit: number; out?: string };
          return [p.id, p] as const;
        }));
        expect(byId.get(4)?.ok).toBe(true);
        expect(byId.get(4)?.exit).toBe(0);
        expect(byId.get(4)?.out).toContain("Wave29 Tab");
      } finally {
        await runBin(BIN, ["browse", "--port", String(cdp.port), "--session", "cc1", "close"], env2);
      }
    } finally {
      killLocker();
    }
  }, 20000);
});
