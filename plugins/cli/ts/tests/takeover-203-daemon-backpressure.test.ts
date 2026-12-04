import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import "./libc-loaded.ts";
import { Daemon, PRODUCERS_PER_LANE, ResponseBudget, type ResponseLimits, type Timers, WRITE_SLICE } from "../src/browse/daemon/server.ts";
import { parseConfig } from "../src/browse/daemon/config.ts";
import { dumps } from "../src/json.ts";

type Held = { release: () => void };
type Rig = {
  daemon: Daemon;
  sock: string;
  calls: Record<string, unknown>[];
  held: Held[];
  connect: () => Promise<Client>;
  dropped: () => boolean;
};
type Client = {
  socket: net.Socket;
  received: () => number;
  closed: () => boolean;
  whenClosed: Promise<void>;
  send: (request: Record<string, unknown>) => void;
};

const BIG: ResponseLimits = { connection: 512 * 1024 * 1024, daemon: 1024 * 1024 * 1024, highWater: 256 * 1024 * 1024, lowWater: 128 * 1024 * 1024, progressTimeout: 3600 };
const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  for (const step of cleanups.splice(0).reverse()) await step();
});

function tick(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function until(check: () => boolean, ms = 3000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await tick(5);
  }
  return check();
}

class FakeTimers implements Timers {
  readonly pending = new Map<number, () => void>();
  private next = 1;

  set(callback: () => void): unknown {
    const id = this.next++;
    this.pending.set(id, callback);
    return id;
  }

  clear(handle: unknown): void {
    this.pending.delete(handle as number);
  }

  fireAll(): void {
    const due = [...this.pending.values()];
    this.pending.clear();
    for (const callback of due) callback();
  }
}

async function rig(limits: Partial<ResponseLimits>, timers?: Timers): Promise<Rig> {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join("/tmp", "ardia-bp-")));
  fs.mkdirSync(path.join(tmp, "Browse"), { recursive: true, mode: 0o700 });
  fs.chmodSync(tmp, 0o700);
  const key = "0123456789abcdef01234567";
  const cfg = new Map<string, unknown>([
    ["session", "bp"],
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
  daemon.responseLimits = { ...BIG, ...limits };
  if (timers) daemon.timers = timers;
  const calls: Record<string, unknown>[] = [];
  const held: Held[] = [];
  (daemon as unknown as { encodeRequest: (request: Record<string, unknown>, stop: AbortController, reqId: number | null) => Promise<Buffer> }).encodeRequest = async (request, stop) => {
    calls.push(request);
    if (request["hold"] === true) {
      await new Promise<void>((resolve) => {
        held.push({ release: resolve });
        stop.signal.addEventListener("abort", () => resolve(), { once: true });
      });
    }
    const size = typeof request["size"] === "number" ? request["size"] : 16;
    const body = Buffer.alloc(size + 1, 0x61);
    body[size] = 0x0a;
    return body;
  };
  const sock = path.join(tmp, "d.sock");
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    void daemon.handle(socket);
  });
  await new Promise<void>((resolve) => server.listen(sock, resolve));
  const clients: net.Socket[] = [];
  cleanups.push(async () => {
    for (const item of held) item.release();
    for (const client of clients) client.destroy();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (daemon.lockFd !== null) fs.closeSync(daemon.lockFd);
    fs.closeSync(daemon.dirFd);
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const connect = async (): Promise<Client> => {
    const socket = net.connect(sock);
    clients.push(socket);
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    socket.pause();
    let received = 0;
    let closed = false;
    socket.on("data", (chunk: Buffer) => {
      received += chunk.length;
    });
    socket.on("error", () => {});
    const whenClosed = new Promise<void>((resolve) => {
      socket.once("close", () => {
        closed = true;
        resolve();
      });
    });
    return {
      socket,
      received: () => received,
      closed: () => closed,
      whenClosed,
      send: (request) => {
        socket.write(`${JSON.stringify(request)}\n`);
      },
    };
  };
  const dropped = () => sockets.size > 0 && [...sockets].every((socket) => socket.destroyed);
  return { daemon, sock, calls, held, connect, dropped };
}

describe("daemon response byte budgets and backpressure", () => {
  test("a response over the per-connection budget disconnects the peer without queueing it", async () => {
    const { daemon, connect, dropped } = await rig({ connection: 64 * 1024 });
    const client = await connect();
    client.send({ keep_alive: true, req_id: 1, size: 200 * 1024 });
    expect(await until(dropped)).toBe(true);
    client.socket.resume();
    expect(await until(client.closed)).toBe(true);
    expect(client.received()).toBe(0);
    expect(daemon.responses.total).toBe(0);
  });

  test("a one-shot response over the per-connection budget is dropped too", async () => {
    const { daemon, connect } = await rig({ connection: 64 * 1024 });
    const client = await connect();
    client.send({ size: 200 * 1024 });
    client.socket.end();
    expect(await until(client.closed)).toBe(true);
    expect(client.received()).toBe(0);
    expect(daemon.responses.total).toBe(0);
  });

  test("the daemon-wide budget drops the slow reader holding the most bytes and keeps the other", async () => {
    const { daemon, connect } = await rig({ connection: 4 * 1024 * 1024, daemon: 1536 * 1024 });
    const hog = await connect();
    const other = await connect();
    hog.send({ keep_alive: true, req_id: 1, size: 1000 * 1024 });
    expect(await until(() => daemon.responses.total >= 900 * 1024)).toBe(true);
    other.send({ keep_alive: true, req_id: 1, size: 700 * 1024 });
    expect(await until(() => daemon.responses.total <= 1536 * 1024 && daemon.responses.total >= 700 * 1024)).toBe(true);
    hog.socket.resume();
    expect(await until(hog.closed)).toBe(true);
    expect(hog.received()).toBeLessThan(1000 * 1024 + 1);
    expect(other.closed()).toBe(false);
    other.socket.resume();
    expect(await until(() => other.received() === 700 * 1024 + 1)).toBe(true);
    expect(other.closed()).toBe(false);
  });

  test("duplicate request id replies count toward the per-connection budget", async () => {
    const { connect, dropped } = await rig({ connection: 128 * 1024 });
    const client = await connect();
    client.send({ keep_alive: true, req_id: 7, hold: true });
    const lines: string[] = [];
    for (let index = 0; index < 8000; index += 1) lines.push(JSON.stringify({ req_id: 7, argv: ["x"] }));
    client.socket.write(`${lines.join("\n")}\n`);
    expect(await until(dropped, 5000)).toBe(true);
    client.socket.resume();
    expect(await until(() => client.closed() || client.socket.readyState === "closed")).toBe(true);
  });

  test("busy replies count toward the per-connection budget", async () => {
    const { connect, held, dropped } = await rig({ connection: 128 * 1024 });
    const client = await connect();
    client.send({ keep_alive: true, req_id: 1, hold: true });
    const holds: string[] = [];
    for (let index = 2; index <= 64; index += 1) holds.push(JSON.stringify({ req_id: index, hold: true }));
    client.socket.write(`${holds.join("\n")}\n`);
    expect(await until(() => held.length === PRODUCERS_PER_LANE, 5000)).toBe(true);
    const lines: string[] = [];
    for (let index = 65; index < 8065; index += 1) lines.push(JSON.stringify({ req_id: index, argv: ["x"] }));
    client.socket.write(`${lines.join("\n")}\n`);
    expect(await until(dropped, 5000)).toBe(true);
    client.socket.resume();
    expect(await until(() => client.closed() || client.socket.readyState === "closed")).toBe(true);
    expect(held.length).toBe(PRODUCERS_PER_LANE);
  });

  test("reads pause while queued bytes are over the high-water mark and resume once drained", async () => {
    const { daemon, connect, calls } = await rig({ highWater: 256 * 1024, lowWater: 64 * 1024 });
    const client = await connect();
    client.send({ keep_alive: true, req_id: 1, size: 2 * 1024 * 1024 });
    expect(await until(() => daemon.responses.total > 256 * 1024)).toBe(true);
    for (let index = 2; index <= 21; index += 1) client.send({ req_id: index, size: 8 });
    await tick(150);
    expect(calls.length).toBe(1);
    expect(client.closed()).toBe(false);
    client.socket.resume();
    expect(await until(() => calls.length === 21)).toBe(true);
    expect(await until(() => client.received() === 2 * 1024 * 1024 + 1 + 20 * 9)).toBe(true);
    expect(client.closed()).toBe(false);
  });

  test("a peer that makes no write progress before the deadline is disconnected", async () => {
    const timers = new FakeTimers();
    const { daemon, connect } = await rig({ progressTimeout: 5 }, timers);
    const client = await connect();
    client.send({ keep_alive: true, req_id: 1, size: 3 * 1024 * 1024 });
    expect(await until(() => daemon.responses.total > 0)).toBe(true);
    expect(timers.pending.size).toBe(1);
    await tick(50);
    expect(client.closed()).toBe(false);
    timers.fireAll();
    expect(daemon.responses.total).toBe(0);
    client.socket.resume();
    expect(await until(client.closed)).toBe(true);
    expect(client.received()).toBeLessThan(3 * 1024 * 1024 + 1);
    expect(timers.pending.size).toBe(0);
  });

  test("a reader that keeps making progress re-arms the deadline and is never dropped", async () => {
    const timers = new FakeTimers();
    const { daemon, connect } = await rig({ progressTimeout: 5 }, timers);
    const client = await connect();
    client.send({ keep_alive: true, req_id: 1, size: 3 * 1024 * 1024 });
    expect(await until(() => daemon.responses.total > 0)).toBe(true);
    client.socket.resume();
    expect(await until(() => client.received() === 3 * 1024 * 1024 + 1)).toBe(true);
    expect(await until(() => timers.pending.size === 0)).toBe(true);
    expect(client.closed()).toBe(false);
    expect(daemon.responses.total).toBe(0);
  });
});

describe("queued response bytes stay counted until the whole buffer is written", () => {
  test("a partly written response still counts its full size against both budgets", async () => {
    const callbacks: ((error?: Error | null) => void)[] = [];
    const fake = {
      destroyed: false,
      once: () => fake,
      write: (_slice: Buffer, done: (error?: Error | null) => void) => {
        callbacks.push(done);
        return true;
      },
      destroy: () => {
        fake.destroyed = true;
      },
    };
    const limits: ResponseLimits = { ...BIG, highWater: 4 * WRITE_SLICE, lowWater: WRITE_SLICE };
    const budget = new ResponseBudget(
      () => limits,
      () => new FakeTimers(),
    );
    const outbound = budget.open(fake as unknown as net.Socket);
    const size = 3 * WRITE_SLICE;
    let finished = false;
    const written = outbound.write(Buffer.alloc(size, 0x61)).then(() => {
      finished = true;
    });
    expect(callbacks.length).toBe(1);
    callbacks.shift()?.();
    expect(callbacks.length).toBe(1);
    expect(outbound.queued).toBe(size);
    expect(budget.total).toBe(size);
    callbacks.shift()?.();
    expect(budget.total).toBe(size);
    callbacks.shift()?.();
    await written;
    expect(finished).toBe(true);
    expect(outbound.queued).toBe(0);
    expect(budget.total).toBe(0);
    outbound.close();
  });
});
