import { describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseConfig } from "../src/browse/daemon/config.ts";
import { Daemon } from "../src/browse/daemon/server.ts";
import { unsupportedReason } from "../src/browse/stdio-client.ts";
import { ALIASES, VALUE_FLAGS } from "../src/browse/tables.ts";
import { dumps } from "../src/json.ts";
import { loadLibc } from "../src/libc.ts";

const TS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = path.join(TS_DIR, "dist", "ardia-ts");
const CORE = path.join(TS_DIR, "dist", "ardia-core");

describe("Wave 18: stdio and thin client hardening", () => {
  test("daemon handlePersistent drains in-flight requests cleanly on client half-close", async () => {
    loadLibc(path.join(TS_DIR, "dist", "ardia-libc.so"));
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join("/tmp", "ardia-w18-half-")));
    const browse = path.join(tmp, "Browse");
    fs.mkdirSync(browse, { recursive: true, mode: 0o700 });
    fs.chmodSync(tmp, 0o700);
    fs.chmodSync(browse, 0o700);
    const key = "0123456789abcdef01234567";
    const cfg = new Map<string, unknown>([
      ["session", "w18-half"],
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
    (daemon as unknown as { encodeRequest: (req: Record<string, unknown>, stop: AbortController, reqId: number | null) => Promise<Buffer> }).encodeRequest = async (_req, _stop, reqId) => {
      await new Promise((r) => setTimeout(r, 40));
      return Buffer.from(`${JSON.stringify({ exit: 0, out: "drained-ok\n", err: "", req_id: reqId })}\n`, "utf8");
    };
    const written: string[] = [];
    let ended = false;
    let destroyed = false;
    const fakeSocket = Object.assign(new EventEmitter(), {
      destroyed: false,
      readableEnded: false,
      resume() {},
      write(chunk: Buffer | string, cb?: (err?: Error | null) => void) {
        written.push(Buffer.isBuffer(chunk) ? chunk.toString("utf8") : chunk);
        cb?.(null);
        return true;
      },
      end() {
        ended = true;
      },
      destroy() {
        destroyed = true;
        this.destroyed = true;
      },
    });
    try {
      const firstReq = { keep_alive: true, req_id: 7, argv: ["get", "title"], options: {}, cwd: tmp, env: {} };
      const run = (daemon as unknown as { handlePersistent: (s: unknown, req: Record<string, unknown>, tail: Buffer) => Promise<void> }).handlePersistent(
        fakeSocket,
        firstReq,
        Buffer.alloc(0),
      );
      fakeSocket.readableEnded = true;
      fakeSocket.emit("end");
      await run;
      const joined = written.join("");
      expect(joined).toContain('"req_id":7');
      expect(joined).toContain("drained-ok");
      expect(ended).toBe(true);
      expect(destroyed).toBe(true);
    } finally {
      if (daemon.lockFd !== null) fs.closeSync(daemon.lockFd);
      fs.closeSync(daemon.dirFd);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("native C thin client stays in sync with TypeScript VALUE_FLAGS and ALIASES", () => {
    const thinDir = path.join(TS_DIR, "native", "thin");
    const thinC = fs
      .readdirSync(thinDir)
      .filter((name) => name.endsWith(".c") || name.endsWith(".h"))
      .map((name) => fs.readFileSync(path.join(thinDir, name), "utf8"))
      .join("\n");
    for (const flag of VALUE_FLAGS) {
      expect(thinC).toContain(`"${flag}"`);
    }
    for (const [alias] of Object.entries(ALIASES)) {
      expect(thinC).toContain(`"${alias}"`);
    }
  });

  test("stdio unsupportedReason allows opaque value slots, --selector=, VALUE_FLAGS, and diff -o while rejecting --out", () => {
    expect(unsupportedReason(["fill", "@e1", "-o"], false)).toBeNull();
    expect(unsupportedReason(["fill", "@e1", "--out"], false)).toBeNull();
    expect(unsupportedReason(["fill", "--selector=input", "-o"], false)).toBeNull();
    expect(unsupportedReason(["fill", "-s", "input", "-o"], false)).toBeNull();
    expect(unsupportedReason(["fill", "--tab", "t1", "@e1", "-o"], false)).toBeNull();
    expect(unsupportedReason(["type", "@e1", "-o"], false)).toBeNull();
    expect(unsupportedReason(["keyboard", "type", "-o"], false)).toBeNull();
    expect(unsupportedReason(["diff", "screenshot", "-b", "a.png", "-o", "b.png"], false)).toBeNull();
    expect(unsupportedReason(["snapshot", "-o", "out.txt"], false)).toBe("--out is not supported in stdio mode");
    expect(unsupportedReason(["open", "https://example.com", "--out", "out.txt"], false)).toBe("--out is not supported in stdio mode");
  });

  test("TS stdio cancels request during pending connect before dispatching to daemon and rejects NUL cwd", async () => {
    const rawDir = fs.mkdtempSync(path.join("/tmp", "ardia-w18-stdio-"));
    const dir = fs.realpathSync(rawDir);
    const browseDir = path.join(dir, "Browse");
    fs.mkdirSync(browseDir, { mode: 0o700, recursive: true });
    const session = "w18s";
    const build = "w18-build";
    const seed = Buffer.from(`\0token:${dir}\0${session}\0build:${build}`, "utf8");
    const key = crypto.createHash("sha256").update(seed).digest("hex").slice(0, 24);
    const sockPath = path.join(browseDir, `${key}.sock`);
    const seen: Record<string, unknown>[] = [];
    const server = net.createServer((socket) => {
      let buf = "";
      socket.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (!line.trim()) continue;
          const req = JSON.parse(line) as Record<string, unknown>;
          seen.push(req);
          if (typeof req["req_id"] === "number") {
            socket.write(`${JSON.stringify({ req_id: req["req_id"], exit: 0, out: "ok\n", err: "" })}\n`);
          }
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
      const payload = [
        JSON.stringify({ id: "c1", argv: ["get", "title"] }),
        JSON.stringify({ cancel: "c1" }),
        JSON.stringify({ id: "c2", argv: ["fill", "@e1", "-o"] }),
        JSON.stringify({ id: "c2b", argv: ["fill", "--selector=input", "-o"] }),
        JSON.stringify({ id: "c2c", argv: ["fill", "--tab", "t1", "@e1", "-o"] }),
        JSON.stringify({ id: "c3", argv: ["get", "title"], cwd: "/tmp/bad\u0000path" }),
      ].join("\n") + "\n";

      for (const exe of [CORE, BIN]) {
        if (!fs.existsSync(exe)) continue;
        seen.length = 0;
        const res = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
          const child = spawn(exe, ["browse", "--session", session, "stdio"], {
            env: {
              ...process.env,
              ARDIA_DATA_DIR: dir,
              ARDIA_BROWSE_BUILD: build,
              ARDIA_NO_TELEMETRY: "1",
            },
            stdio: ["pipe", "pipe", "pipe"],
          });
          let stdout = "";
          let stderr = "";
          child.stdout.on("data", (c: Buffer) => { stdout += c.toString("utf8"); });
          child.stderr.on("data", (c: Buffer) => { stderr += c.toString("utf8"); });
          child.once("error", reject);
          child.once("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
          child.stdin.end(payload);
        });
        expect(res.code).toBe(0);
        const rows = res.stdout.trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
        const byId = new Map(rows.map((r) => [String(r["id"]), r]));
        expect(byId.get("c2")?.["ok"]).toBe(true);
        expect(byId.get("c2b")?.["ok"]).toBe(true);
        expect(byId.get("c2c")?.["ok"]).toBe(true);
        expect(byId.get("c3")?.["ok"]).toBe(false);
        expect(byId.get("c3")?.["code"]).toBe("usage_error");
        if (exe === CORE) {
          expect(byId.get("c1")?.["code"]).toBe("interrupted");
          expect(seen.some((r) => Array.isArray(r["argv"]) && r["argv"][0] === "get")).toBe(false);
        }
      }
    } finally {
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("native C11 stdio reconnects cleanly if daemon closes idle probe_fd before first request", async () => {
    if (!fs.existsSync(BIN)) return;
    const rawDir = fs.mkdtempSync(path.join("/tmp", "ardia-w18-idle-"));
    const dir = fs.realpathSync(rawDir);
    const browseDir = path.join(dir, "Browse");
    fs.mkdirSync(browseDir, { mode: 0o700, recursive: true });
    const session = "w18idle";
    const build = "w18-idle";
    const seed = Buffer.from(`\0token:${dir}\0${session}\0build:${build}`, "utf8");
    const key = crypto.createHash("sha256").update(seed).digest("hex").slice(0, 24);
    const sockPath = path.join(browseDir, `${key}.sock`);
    let connections = 0;
    const server = net.createServer((socket) => {
      connections += 1;
      if (connections === 1) {
        socket.end();
        return;
      }
      let buf = "";
      socket.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (!line.trim()) continue;
          const req = JSON.parse(line) as Record<string, unknown>;
          if (typeof req["req_id"] === "number") {
            socket.write(`${JSON.stringify({ req_id: req["req_id"], exit: 0, out: "reconnected\n", err: "" })}\n`);
          }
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
      const res = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
        const child = spawn(BIN, ["browse", "--session", session, "stdio"], {
          env: {
            ...process.env,
            ARDIA_DATA_DIR: dir,
            ARDIA_BROWSE_BUILD: build,
            ARDIA_NO_TELEMETRY: "1",
          },
          stdio: ["pipe", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (c: Buffer) => { stdout += c.toString("utf8"); });
        child.stderr.on("data", (c: Buffer) => { stderr += c.toString("utf8"); });
        child.once("error", reject);
        child.once("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
        setTimeout(() => {
          child.stdin.end(`${JSON.stringify({ id: "after-idle", argv: ["get", "title"] })}\n`);
        }, 80);
      });
      expect(connections).toBeGreaterThanOrEqual(2);
      expect(res.code).toBe(0);
      const row = JSON.parse(res.stdout.trim()) as Record<string, unknown>;
      expect(row["id"]).toBe("after-idle");
      expect(row["ok"]).toBe(true);
      expect(row["out"]).toBe("reconnected\n");
    } finally {
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("TS stdio closes retired socket on idle EOF before reconnecting", async () => {
    if (!fs.existsSync(CORE)) return;
    const rawDir = fs.mkdtempSync(path.join("/tmp", "ardia-w18-ts-idle-"));
    const dir = fs.realpathSync(rawDir);
    const browseDir = path.join(dir, "Browse");
    fs.mkdirSync(browseDir, { mode: 0o700, recursive: true });
    const session = "w18tsidle";
    const build = "w18-ts-idle";
    const seed = Buffer.from(`\0token:${dir}\0${session}\0build:${build}`, "utf8");
    const key = crypto.createHash("sha256").update(seed).digest("hex").slice(0, 24);
    const sockPath = path.join(browseDir, `${key}.sock`);
    let connections = 0;
    let firstClosed = false;
    const server = net.createServer((socket) => {
      connections += 1;
      const idx = connections;
      if (idx === 1) {
        socket.on("close", () => {
          firstClosed = true;
        });
      }
      let buf = "";
      socket.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (!line.trim()) continue;
          const req = JSON.parse(line) as Record<string, unknown>;
          if (typeof req["req_id"] === "number") {
            socket.write(`${JSON.stringify({ req_id: req["req_id"], exit: 0, out: `conn-${idx}\n`, err: "" })}\n`);
            if (idx === 1) socket.end();
          }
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
      const res = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
        const child = spawn(CORE, ["browse", "--session", session, "stdio"], {
          env: {
            ...process.env,
            ARDIA_DATA_DIR: dir,
            ARDIA_BROWSE_BUILD: build,
            ARDIA_NO_TELEMETRY: "1",
          },
          stdio: ["pipe", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        let sentSecond = false;
        child.stdout.on("data", (c: Buffer) => {
          stdout += c.toString("utf8");
          if (!sentSecond && stdout.includes("conn-1")) {
            sentSecond = true;
            setTimeout(() => {
              child.stdin.end(`${JSON.stringify({ id: "r2", argv: ["get", "title"] })}\n`);
            }, 60);
          }
        });
        child.stderr.on("data", (c: Buffer) => { stderr += c.toString("utf8"); });
        child.once("error", reject);
        child.once("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
        child.stdin.write(`${JSON.stringify({ id: "r1", argv: ["get", "title"] })}\n`);
      });
      expect(res.code).toBe(0);
      expect(connections).toBe(2);
      expect(firstClosed).toBe(true);
      const rows = res.stdout.trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(rows.map((r) => r["out"])).toEqual(["conn-1\n", "conn-2\n"]);
    } finally {
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
