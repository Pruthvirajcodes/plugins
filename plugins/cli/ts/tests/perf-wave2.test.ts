import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import "./libc-loaded.ts";
import { controlCall, resetControlPool } from "../src/browse/state/apptabs.ts";
import { encodeAnswer } from "../src/browse/daemon/render.ts";
import { fastRead, type Fetched, type Fetcher } from "../src/browse/read/fastpath.ts";
import { Found } from "../src/browse/args.ts";
import { SessionDaemon } from "../src/mcp/index.ts";

async function startMockControl(socketPath: string): Promise<{ connections: number; hellos: number; dropClients: () => void; close: () => Promise<void> }> {
  const stats = { connections: 0, hellos: 0 };
  const sockets = new Set<net.Socket>();
  const server = net.createServer((conn) => {
    stats.connections += 1;
    sockets.add(conn);
    conn.on("close", () => sockets.delete(conn));
    let buf = "";
    conn.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
        const msg = JSON.parse(buf.slice(0, nl)) as { id: number; method: string; params?: Record<string, unknown> };
        buf = buf.slice(nl + 1);
        if (msg.method === "hello") {
          stats.hellos += 1;
          conn.write(`${JSON.stringify({ id: msg.id, result: { app: "Ardia", protocol: 4 } })}\n`);
        } else {
          conn.write(`${JSON.stringify({ id: msg.id, result: { echo: msg.method, seq: msg.params?.["n"] ?? 0 } })}\n`);
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  return {
    get connections() {
      return stats.connections;
    },
    get hellos() {
      return stats.hellos;
    },
    dropClients: () => {
      for (const s of sockets) s.destroy();
    },
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe("Wave 2 control-socket pooling", () => {
  test("reuses one verified connection, detects live pathname replacement, and shares retries", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ardia-w2-ctrl-"));
    const sockPath = path.join(dir, "control.sock");
    const first = await startMockControl(sockPath);
    let second: Awaited<ReturnType<typeof startMockControl>> | null = null;
    try {
      const a = await controlCall(sockPath, null, "windows", { n: 1 }, 5);
      const b = await controlCall(sockPath, null, "windows", { n: 2 }, 5);
      const [c, d] = await Promise.all([controlCall(sockPath, null, "windows", { n: 3 }, 5), controlCall(sockPath, null, "windows", { n: 4 }, 5)]);
      expect(a).toEqual({ echo: "windows", seq: 1 });
      expect(b).toEqual({ echo: "windows", seq: 2 });
      expect(c).toEqual({ echo: "windows", seq: 3 });
      expect(d).toEqual({ echo: "windows", seq: 4 });
      expect(first.connections).toBe(1);
      expect(first.hellos).toBe(1);

      fs.rmSync(sockPath, { force: true });
      second = await startMockControl(sockPath);
      const e = await controlCall(sockPath, null, "windows", { n: 5 }, 5);
      expect(e).toEqual({ echo: "windows", seq: 5 });
      expect(second.connections).toBe(1);
      expect(second.hellos).toBe(1);

      second.dropClients();
      const [f, g] = await Promise.all([controlCall(sockPath, null, "windows", { n: 6 }, 5), controlCall(sockPath, null, "windows", { n: 7 }, 5)]);
      expect(f).toEqual({ echo: "windows", seq: 6 });
      expect(g).toEqual({ echo: "windows", seq: 7 });
      expect(second.connections).toBe(2);

      const abortWin = new AbortController();
      const pWin = controlCall(sockPath, null, "windows", { n: 8 }, 5, abortWin.signal).catch((error: unknown) => error);
      const pInput = controlCall(sockPath, null, "tabs.input", { n: 9 }, 5);
      abortWin.abort();
      await pWin;
      expect(await pInput).toEqual({ echo: "tabs.input", seq: 9 });
    } finally {
      resetControlPool();
      await first.close();
      if (second !== null) await second.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Wave 2 persistent MCP daemon socket", () => {
  test("missing socket returns daemon_unreachable without unhandled rejection", async () => {
    const missing = path.join(os.tmpdir(), `ardia-w2-missing-${process.pid}-${Date.now()}.sock`);
    const daemon = new SessionDaemon(new Found(), missing);
    try {
      const ans = await daemon.run({ argv: ["ping"], stdin: null, json: false, full: false, maxOutput: null });
      expect(ans.exit).toBe(1);
      expect(ans.code).toBe("daemon_unreachable");
    } finally {
      daemon.close();
    }
  });

  test("multiplexes over one socket, cancels per req_id, aborts queued probe wait, and preserves req_id on oversized answers", async () => {
    const oversized = encodeAnswer(0, "x".repeat(500), "", [["req_id", 42n], ["daemon", "ts/test"]], 260, "get", false);
    const parsedOver = JSON.parse(oversized.toString("utf8")) as Record<string, unknown>;
    expect(parsedOver["req_id"]).toBe(42);
    expect(parsedOver["exit"]).toBe(1);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ardia-w2-mcp-"));
    const sockPath = path.join(dir, "d.sock");
    let connections = 0;
    let resolveCancelled: (id: number) => void = () => {};
    const cancelledId = new Promise<number>((resolve) => {
      resolveCancelled = resolve;
    });
    const sockets = new Set<net.Socket>();
    const server = net.createServer((conn) => {
      connections += 1;
      sockets.add(conn);
      conn.on("close", () => sockets.delete(conn));
      let buf = "";
      conn.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
          const req = JSON.parse(buf.slice(0, nl)) as Record<string, unknown>;
          buf = buf.slice(nl + 1);
          if (typeof req["cancel"] === "number") {
            resolveCancelled(req["cancel"]);
            continue;
          }
          const reqId = req["req_id"] as number;
          const argv = req["argv"] as string[];
          if (argv[0] === "probe-slow") {
            setTimeout(() => {
              if (!conn.destroyed) conn.write(`${JSON.stringify({ exit: 0, out: "probed\n", err: "", req_id: reqId })}\n`);
            }, 150);
          } else if (argv[0] === "links") {
            setTimeout(() => {
              if (!conn.destroyed) conn.write(`${JSON.stringify({ exit: 0, out: "late\n", err: "", req_id: reqId })}\n`);
            }, 400);
          } else {
            conn.write(`${JSON.stringify({ exit: 0, out: `ok:${argv[0]}\n`, err: "", req_id: reqId })}\n`);
          }
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(sockPath, resolve));
    const daemon = new SessionDaemon(new Found(), sockPath);
    try {
      const probeWaitAbort = new AbortController();
      const firstProbe = daemon.run({ argv: ["probe-slow"], stdin: null, json: false, full: false, maxOutput: null });
      const startedAbort = performance.now();
      const queued = daemon.run({ argv: ["two"], stdin: null, json: false, full: false, maxOutput: null }, probeWaitAbort.signal);
      setTimeout(() => probeWaitAbort.abort(), 15);
      const queuedAns = await queued;
      expect(queuedAns.code).toBe("interrupted");
      expect(performance.now() - startedAbort).toBeLessThan(100);
      expect((await firstProbe).out).toBe("probed\n");

      const stop = new AbortController();
      const slow = daemon.run({ argv: ["links"], stdin: null, json: false, full: false, maxOutput: null }, stop.signal);
      const fast = daemon.run({ argv: ["fast"], stdin: null, json: false, full: false, maxOutput: null });
      setTimeout(() => stop.abort(), 15);
      const [slowAns, fastAns] = await Promise.all([slow, fast]);
      expect(slowAns.code).toBe("interrupted");
      expect(fastAns.out).toBe("ok:fast\n");
      expect(connections).toBe(1);
      expect(await cancelledId).toBeGreaterThan(0);
    } finally {
      daemon.close();
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("falls back cleanly to one-shot requests for legacy daemons omitting req_id", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ardia-w2-legacy-"));
    const sockPath = path.join(dir, "legacy.sock");
    let connections = 0;
    const sockets = new Set<net.Socket>();
    const server = net.createServer((conn) => {
      connections += 1;
      sockets.add(conn);
      conn.on("close", () => sockets.delete(conn));
      let buf = "";
      conn.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const nl = buf.indexOf("\n");
        if (nl < 0) return;
        const req = JSON.parse(buf.slice(0, nl)) as Record<string, unknown>;
        const argv = req["argv"] as string[];
        conn.end(`${JSON.stringify({ exit: 0, out: `legacy:${argv[0]}\n`, err: "" })}\n`);
      });
    });
    await new Promise<void>((resolve) => server.listen(sockPath, resolve));
    const daemon = new SessionDaemon(new Found(), sockPath);
    try {
      const r1 = await daemon.run({ argv: ["a"], stdin: null, json: false, full: false, maxOutput: null });
      const r2 = await daemon.run({ argv: ["b"], stdin: null, json: false, full: false, maxOutput: null });
      expect(r1.out).toBe("legacy:a\n");
      expect(r2.out).toBe("legacy:b\n");
      expect(connections).toBe(2);
    } finally {
      daemon.close();
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("retires closing socket without dropping in-flight replies", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ardia-w2-drain-"));
    const sockPath = path.join(dir, "drain.sock");
    let connections = 0;
    const sockets = new Set<net.Socket>();
    const server = net.createServer((conn) => {
      const connNo = ++connections;
      sockets.add(conn);
      conn.on("close", () => sockets.delete(conn));
      let buf = "";
      conn.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
          const req = JSON.parse(buf.slice(0, nl)) as Record<string, unknown>;
          buf = buf.slice(nl + 1);
          const reqId = req["req_id"] as number;
          const argv = req["argv"] as string[];
          if (argv[0] === "wait") {
            setTimeout(() => {
              if (!conn.destroyed) conn.write(`${JSON.stringify({ exit: 0, out: "waited\n", err: "", req_id: reqId })}\n`);
            }, 80);
          } else if (argv[0] === "get" && connNo === 1) {
            conn.write(`${JSON.stringify({ exit: 1, out: "", err: "closing\n", code: "session_closing", req_id: reqId })}\n`);
          } else {
            conn.write(`${JSON.stringify({ exit: 0, out: `ok:${argv[0]}:${connNo}\n`, err: "", req_id: reqId })}\n`);
          }
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(sockPath, resolve));
    const daemon = new SessionDaemon(new Found(), sockPath);
    try {
      expect((await daemon.run({ argv: ["probe"], stdin: null, json: false, full: false, maxOutput: null })).out).toBe("ok:probe:1\n");
      const inFlight = daemon.run({ argv: ["wait"], stdin: null, json: false, full: false, maxOutput: null });
      const late = daemon.run({ argv: ["get"], stdin: null, json: false, full: false, maxOutput: null });
      const [waitAns, lateAns] = await Promise.all([inFlight, late]);
      expect(waitAns.out).toBe("waited\n");
      expect(lateAns.out).toBe("ok:get:2\n");
      expect(connections).toBe(2);
    } finally {
      daemon.close();
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Wave 2 fastRead parallel llms_txt probes", () => {
  test("runs llmsCandidates concurrently while keeping .md and ard.json stage boundaries honest", async () => {
    let inFlight = 0;
    let peak = 0;
    const requested: string[] = [];
    const fetcher: Fetcher = async (url) => {
      requested.push(url);
      if (url === "https://docs.example.com/a/b/guide") {
        return [200, "text/html", "<html><body><main><h1>Guide</h1><p>Hello world documentation page content.</p></main></body></html>", url] as Fetched;
      }
      if (url.endsWith("llms.txt")) {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 20));
        inFlight -= 1;
      }
      if (url === "https://docs.example.com/llms.txt") {
        return [200, "text/plain", "# Docs\n- [Guide](https://docs.example.com/a/b/guide.md)", url] as Fetched;
      }
      if (url === "https://docs.example.com/a/b/guide.md" && requested.filter((u) => u === url).length > 1) {
        return [200, "text/markdown", "# From llms", url] as Fetched;
      }
      return [404, "", "", url] as Fetched;
    };
    const found = await fastRead("https://docs.example.com/a/b/guide", 2, fetcher);
    expect(found?.method).toBe("llms_txt");
    expect(found?.content).toBe("# From llms");
    expect(found?.tried).toEqual(["markdown", "llms_txt"]);
    expect(peak).toBeGreaterThanOrEqual(2);
    expect(requested.some((u) => u.includes("ard.json"))).toBe(false);
  });
});
