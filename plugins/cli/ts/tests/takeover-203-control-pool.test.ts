import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import "./libc-loaded.ts";
import { ControlRefused, controlCall, onPoolWake, resetControlPool } from "../src/browse/state/apptabs.ts";

type SerialEngine = { file: string; stuck: Set<string>; stats: { connections: number; live: number; peakLive: number; refused: number }; close: () => Promise<void> };

const SLOTS = 8;
const opened: SerialEngine[] = [];

async function serialEngine(): Promise<SerialEngine> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ardia-pool-"));
  const file = path.join(dir, "ArdiaControl.sock");
  const stuck = new Set<string>();
  const stats = { connections: 0, live: 0, peakLive: 0, refused: 0 };
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    stats.connections += 1;
    if (stats.live >= SLOTS) {
      stats.refused += 1;
      socket.destroy();
      return;
    }
    stats.live += 1;
    stats.peakLive = Math.max(stats.peakLive, stats.live);
    sockets.add(socket);
    socket.on("close", () => {
      stats.live -= 1;
      sockets.delete(socket);
    });
    socket.on("error", () => {});
    const queue: { id: number; method: string; params?: { stuck?: boolean } }[] = [];
    let busy = false;
    let buffer = "";
    const next = () => {
      if (busy) return;
      const request = queue.shift();
      if (request === undefined) return;
      busy = true;
      if (stuck.has(request.method) || request.params?.stuck) return;
      setTimeout(() => {
        if (!socket.destroyed) socket.write(`${JSON.stringify({ id: request.id, result: { ok: request.method } })}\n`);
        busy = false;
        next();
      }, 5);
    };
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
        const message = JSON.parse(buffer.slice(0, at)) as { id: number; method: string; params?: { stuck?: boolean } };
        buffer = buffer.slice(at + 1);
        if (message.method === "hello") {
          socket.write(`${JSON.stringify({ id: message.id, result: { app: "Ardia", version: "0.7.0", protocol: 4 } })}\n`);
          continue;
        }
        queue.push(message);
        next();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(file, resolve));
  const engine: SerialEngine = {
    file,
    stuck,
    stats,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
  opened.push(engine);
  return engine;
}

afterEach(async () => {
  resetControlPool();
  for (const engine of opened.splice(0)) await engine.close();
});

describe("pooled control calls on an engine that answers each connection serially", () => {
  test("a devtools call the engine never answers does not hold up windows", async () => {
    const engine = await serialEngine();
    engine.stuck.add("devtools.styles");
    const stalled = controlCall(engine.file, null, "devtools.styles", { tab: "t1" }, 3).catch((error: unknown) => error);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const started = performance.now();
    expect(await controlCall(engine.file, null, "windows", null, 1)).toEqual({ ok: "windows" });
    expect(performance.now() - started).toBeLessThan(500);
    resetControlPool();
    expect(await stalled).toBeInstanceOf(ControlRefused);
  });

  test("a call that times out retires its connection, so later calls are not queued behind it", async () => {
    const engine = await serialEngine();
    const first = controlCall(engine.file, null, "windows", { stuck: true }, 0.15).catch((error: unknown) => error);
    const behind = controlCall(engine.file, null, "windows", null, 5).catch((error: unknown) => error);
    expect(((await first) as ControlRefused).code).toBe("timeout");
    const started = performance.now();
    expect(await controlCall(engine.file, null, "windows", null, 1)).toEqual({ ok: "windows" });
    expect(performance.now() - started).toBeLessThan(500);
    resetControlPool();
    const settled = await Promise.race([behind.then(() => "settled"), new Promise<string>((resolve) => setTimeout(() => resolve("leaked"), 1000))]);
    expect(settled).toBe("settled");
  });

  test("a burst of read-only calls stays within two pooled connections and never exhausts the engine's slots", async () => {
    const engine = await serialEngine();
    const answers = await Promise.all(Array.from({ length: 40 }, (_, index) => controlCall(engine.file, null, index % 2 === 0 ? "windows" : "devtools.issues", { tab: "t1" }, 10)));
    expect(answers.length).toBe(40);
    expect(engine.stats.refused).toBe(0);
    expect(engine.stats.peakLive).toBeLessThanOrEqual(4);
  });

  test("retired sockets still open count against the two sockets a class may hold", async () => {
    const engine = await serialEngine();
    const settle = (call: Promise<unknown>) => call.catch((error: unknown) => error);
    const firstTimeout = settle(controlCall(engine.file, null, "windows", { stuck: true }, 0.15));
    const firstHolder = settle(controlCall(engine.file, null, "windows", { stuck: true }, 1.5));
    expect(((await firstTimeout) as ControlRefused).code).toBe("timeout");
    const secondTimeout = settle(controlCall(engine.file, null, "windows", { stuck: true }, 0.15));
    const secondHolder = settle(controlCall(engine.file, null, "windows", { stuck: true }, 1.5));
    expect(((await secondTimeout) as ControlRefused).code).toBe("timeout");
    expect(engine.stats.live).toBe(2);
    const waiting = controlCall(engine.file, null, "windows", null, 4);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(engine.stats.live).toBe(2);
    expect(await waiting).toEqual({ ok: "windows" });
    expect(engine.stats.peakLive).toBe(2);
    await firstHolder;
    await secondHolder;
  });

  test("a retired socket keeps its slot until its own close event, so no third socket opens while two are still open", async () => {
    const engine = await serialEngine();
    const realConnect = net.connect;
    const open = new Set<net.Socket>();
    let openAtConnect = 0;
    (net as unknown as { connect: typeof net.connect }).connect = ((...args: Parameters<typeof net.connect>) => {
      const socket = realConnect(...args);
      if (args[0] === engine.file) {
        openAtConnect = Math.max(openAtConnect, open.size + 1);
        open.add(socket);
        socket.once("close", () => open.delete(socket));
      }
      return socket;
    }) as typeof net.connect;
    try {
      const settle = (call: Promise<unknown>) => call.catch((error: unknown) => error);
      const firstTimeout = settle(controlCall(engine.file, null, "windows", { stuck: true }, 0.15));
      const firstHolder = settle(controlCall(engine.file, null, "windows", { stuck: true }, 0.6));
      expect(((await firstTimeout) as ControlRefused).code).toBe("timeout");
      const secondTimeout = settle(controlCall(engine.file, null, "windows", { stuck: true }, 0.15));
      const secondHolder = settle(controlCall(engine.file, null, "windows", { stuck: true }, 0.6));
      expect(((await secondTimeout) as ControlRefused).code).toBe("timeout");
      expect(await controlCall(engine.file, null, "windows", null, 4)).toEqual({ ok: "windows" });
      await firstHolder;
      await secondHolder;
      expect(openAtConnect).toBe(2);
    } finally {
      (net as unknown as { connect: typeof net.connect }).connect = realConnect;
    }
  });

  test("a caller waiting for a slot is woken exactly once, by a retired socket's close, never before it", async () => {
    const engine = await serialEngine();
    const realConnect = net.connect;
    let closes = 0;
    const wakes: number[] = [];
    (net as unknown as { connect: typeof net.connect }).connect = ((...args: Parameters<typeof net.connect>) => {
      const socket = realConnect(...args);
      if (args[0] === engine.file) socket.once("close", () => (closes += 1));
      return socket;
    }) as typeof net.connect;
    onPoolWake(() => wakes.push(closes));
    try {
      const settle = (call: Promise<unknown>) => call.catch((error: unknown) => error);
      const firstTimeout = settle(controlCall(engine.file, null, "windows", { stuck: true }, 0.15));
      const firstHolder = settle(controlCall(engine.file, null, "windows", { stuck: true }, 0.5));
      expect(((await firstTimeout) as ControlRefused).code).toBe("timeout");
      const secondTimeout = settle(controlCall(engine.file, null, "windows", { stuck: true }, 0.15));
      const secondHolder = settle(controlCall(engine.file, null, "windows", { stuck: true }, 1.5));
      expect(((await secondTimeout) as ControlRefused).code).toBe("timeout");
      expect(closes).toBe(0);
      expect(await controlCall(engine.file, null, "windows", null, 4)).toEqual({ ok: "windows" });
      expect(wakes).toEqual([1]);
      await firstHolder;
      await secondHolder;
    } finally {
      onPoolWake(null);
      (net as unknown as { connect: typeof net.connect }).connect = realConnect;
    }
  });
});
