import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import "./libc-loaded.ts";
import { DAEMON_PRODUCERS_PER_LANE, Daemon, PendingWrites, ResponseBudget, type ResponseLimits, type Timers } from "../src/browse/daemon/server.ts";
import { parseConfig } from "../src/browse/daemon/config.ts";
import { encodeAnswer, MAX_RESPONSE, replyBytes, replyFloorBytes } from "../src/browse/daemon/render.ts";
import { dumps, Float, type Value } from "../src/json.ts";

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

function daemonIn(tmp: string): Daemon {
  fs.mkdirSync(path.join(tmp, "Browse"), { recursive: true, mode: 0o700 });
  fs.chmodSync(tmp, 0o700);
  const key = "0123456789abcdef01234567";
  const cfg = new Map<string, unknown>([
    ["session", "adm"],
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
  cleanups.push(() => {
    if (daemon.lockFd !== null) fs.closeSync(daemon.lockFd);
    fs.closeSync(daemon.dirFd);
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  return daemon;
}

function scratch(): string {
  return fs.realpathSync(fs.mkdtempSync(path.join("/tmp", "ardia-adm-")));
}

type Encoder = (request: Record<string, unknown>, stop: AbortController, reqId: number | null, socketClosed?: () => boolean, admit?: (bytes: number) => Promise<void>) => Promise<Buffer>;

describe("reply production is admitted daemon-wide", () => {
  test("one-shot connections count against the daemon-wide producer limit", async () => {
    const tmp = scratch();
    const daemon = daemonIn(tmp);
    const held: (() => void)[] = [];
    let running = 0;
    let peak = 0;
    const ended: string[] = [];
    (daemon as unknown as { encodeRequest: Encoder }).encodeRequest = async (_request, stop) => {
      running += 1;
      peak = Math.max(peak, running);
      try {
        await new Promise<void>((resolve) => {
          held.push(resolve);
          stop.signal.addEventListener(
            "abort",
            () => {
              ended.push(String(stop.signal.reason));
              resolve();
            },
            { once: true },
          );
        });
        return Buffer.from('{"exit": 0, "out": "", "err": ""}\n');
      } finally {
        running -= 1;
      }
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
      for (const release of held) release();
      for (const client of clients) client.destroy();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const total = DAEMON_PRODUCERS_PER_LANE + 3;
    for (let index = 0; index < total; index += 1) {
      const client = net.connect(sock);
      client.on("error", () => {});
      clients.push(client);
      client.write(`${JSON.stringify({ argv: ["x"], options: {} })}\n`);
    }
    expect(await until(() => running === DAEMON_PRODUCERS_PER_LANE)).toBe(true);
    await tick(150);
    expect([peak, running, ended]).toEqual([DAEMON_PRODUCERS_PER_LANE, DAEMON_PRODUCERS_PER_LANE, []]);
    expect(daemon.producing.other).toBe(DAEMON_PRODUCERS_PER_LANE);
    const before = held.length;
    (held[0] as () => void)();
    expect(await until(() => held.length === before + 1 && running === DAEMON_PRODUCERS_PER_LANE)).toBe(true);
    expect(peak).toBe(DAEMON_PRODUCERS_PER_LANE);
  });

  test("under a burst of one-shot and persistent requests the daemon never runs more producers than its limit", async () => {
    const tmp = scratch();
    const daemon = daemonIn(tmp);
    const held: (() => void)[] = [];
    let running = 0;
    let peak = 0;
    let finished = 0;
    (daemon as unknown as { encodeRequest: Encoder }).encodeRequest = async (_request, stop, reqId) => {
      running += 1;
      peak = Math.max(peak, running);
      try {
        await new Promise<void>((resolve) => {
          held.push(resolve);
          stop.signal.addEventListener("abort", () => resolve(), { once: true });
        });
        finished += 1;
        const fields = reqId === null ? "" : `, "req_id": ${reqId}`;
        return Buffer.from(`{"exit": 0, "out": "", "err": ""${fields}}\n`);
      } finally {
        running -= 1;
      }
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
      for (const release of held) release();
      for (const client of clients) client.destroy();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const oneShots = 64;
    const persistent = 4;
    const perConnection = 6;
    for (let index = 0; index < oneShots; index += 1) {
      const client = net.connect(sock);
      client.on("error", () => {});
      clients.push(client);
      client.write(`${JSON.stringify({ argv: ["x"], options: {} })}\n`);
    }
    for (let index = 0; index < persistent; index += 1) {
      const client = net.connect(sock);
      client.on("error", () => {});
      clients.push(client);
      const lines: string[] = [];
      for (let req = 1; req <= perConnection; req += 1) lines.push(JSON.stringify({ keep_alive: true, req_id: req, argv: ["x"], options: {} }));
      client.write(`${lines.join("\n")}\n`);
    }
    const total = oneShots + persistent * perConnection;
    expect(await until(() => running === DAEMON_PRODUCERS_PER_LANE)).toBe(true);
    let released = 0;
    while (finished < total) {
      const next = held[released];
      if (next === undefined) {
        expect(await until(() => held.length > released, 5000)).toBe(true);
        continue;
      }
      next();
      released += 1;
      await tick(released % 7 === 0 ? 2 : 0);
      expect(running).toBeLessThanOrEqual(DAEMON_PRODUCERS_PER_LANE);
    }
    expect(peak).toBe(DAEMON_PRODUCERS_PER_LANE);
    expect(daemon.producing.other + daemon.producing.read).toBeLessThanOrEqual(DAEMON_PRODUCERS_PER_LANE);
  });

  test("a body too large to send is refused before any base64 is built, and keeps its req_id", async () => {
    const daemon = daemonIn(scratch());
    const body = new Uint8Array(Math.ceil((MAX_RESPONSE * 3) / 4) + 1024);
    (daemon as unknown as { execute: () => Promise<unknown> }).execute = async () => [0, "", "", body];
    const realToString = Buffer.prototype.toString;
    let base64Bytes = 0;
    Buffer.prototype.toString = function (this: Buffer, encoding?: BufferEncoding, start?: number, end?: number) {
      if (encoding === "base64") base64Bytes += this.length;
      return realToString.call(this, encoding, start, end);
    } as typeof Buffer.prototype.toString;
    let admitted = -1;
    let reply: Buffer;
    try {
      reply = await (daemon as unknown as { encodeRequest: Encoder }).encodeRequest({ argv: ["x"], options: {} }, new AbortController(), 7, undefined, async (bytes) => {
        admitted = bytes;
      });
    } finally {
      Buffer.prototype.toString = realToString;
    }
    expect(base64Bytes).toBe(0);
    expect(admitted).toBe(-1);
    const answer = JSON.parse(reply.toString("utf8")) as Record<string, unknown>;
    expect(answer["exit"]).not.toBe(0);
    expect(String(answer["err"])).toContain("too large");
    expect(answer["req_id"]).toBe(7);
  });

  test("the reservation covers a reply whose JSON escaping makes it larger than its text", async () => {
    const daemon = daemonIn(scratch());
    const out = "\u0001\"\\\n".repeat(50_000);
    (daemon as unknown as { execute: () => Promise<unknown> }).execute = async () => [0, out, "", null];
    let admitted = -1;
    const reply = await (daemon as unknown as { encodeRequest: Encoder }).encodeRequest({ argv: ["x"], options: {} }, new AbortController(), 3, undefined, async (bytes) => {
      admitted = bytes;
    });
    expect(reply.length).toBeGreaterThan(Buffer.byteLength(out, "utf8") * 2);
    expect(admitted).toBeGreaterThanOrEqual(reply.length);
    expect(admitted).toBeLessThan(reply.length + 1024);
  });
});

describe("a reply's floor counts the JSON escapes every encoding makes", () => {
  test("control characters count at their escaped size, so a reply they push past the limit is refused before it is built", () => {
    const controls = "\u0001".repeat(1000);
    expect(replyFloorBytes(controls, "", [])).toBe(6000);
    expect(replyFloorBytes('a"b\\c\n', "\t", [["code", "x\r"]])).toBe(14);
    const refused = JSON.parse(encodeAnswer(0, controls, "", [["req_id", 7n]], 2000).toString("utf8")) as Record<string, unknown>;
    expect(refused["exit"]).not.toBe(0);
    expect(String(refused["err"])).toContain("(6000 bytes, the limit is 2000)");
    expect(refused["req_id"]).toBe(7);
  });

  test("the floor is never above the encoded reply and the estimate never below it, lone surrogates and their stripped separators included", () => {
    const alphabet = ["a", "é", "\u0001", "\n", '"', "\\", "\ud800", "\udbff", "\udc00", "\uffff", "😀", "\u0085", "\u007f"];
    let seed = 12345;
    const next = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff);
    const empty = encodeAnswer(0, "", "", [], 1 << 30).length;
    const over: string[] = [];
    const under: string[] = [];
    for (let round = 0; round < 20_000; round += 1) {
      let text = "";
      const length = next() % 14;
      for (let index = 0; index < length; index += 1) text += alphabet[next() % alphabet.length];
      const body = encodeAnswer(0, text, "", [], 1 << 30).length - empty;
      if (replyFloorBytes(text, "", []) > body) over.push(JSON.stringify(text));
      const fields: [string, Value][] = [["req_id", 7n], ["code", text]];
      if (replyBytes(1, text, text, fields) < encodeAnswer(1, text, text, fields, 1 << 30).length) under.push(JSON.stringify(text));
    }
    expect(over.slice(0, 5)).toEqual([]);
    expect(under.slice(0, 5)).toEqual([]);
  });

  test("surrogates are sized the same on every platform, whatever Buffer.byteLength makes of a lone one", () => {
    expect(replyFloorBytes("\ud800\uffff\udc00", "", [])).toBe(4);
    expect(replyFloorBytes("\ud800\udc00", "", [])).toBe(4);
    expect(replyFloorBytes("\udbff", "", [])).toBe(2);
    expect(replyFloorBytes("\udc00", "", [])).toBe(2);
    expect(replyFloorBytes("\uffff", "", [])).toBe(3);
    expect(replyBytes(0, "\udc00", "", []) - replyBytes(0, "", "", [])).toBe(6);
    expect(replyBytes(0, "\ud800\udc00", "", []) - replyBytes(0, "", "", [])).toBe(4);
    const empty = encodeAnswer(0, "", "", [], 1 << 30).length;
    for (const text of [
      ' 😀\n\udc00"\udbff\r\udbff\uffff\udc00\na',
      "é\u0001\r\udbff\ud800😀\udbff\ud800\uffff\udc00",
      '\ud800\uffff\udc00\u0001é  \\"😀',
      "😀a\ud800a\udbff\uffff\udc00\udbfféa",
      '\ud800\u0001\uffff\udbff\uffff\udc00\ud800"',
    ]) {
      expect(replyFloorBytes(text, "", [])).toBeLessThanOrEqual(encodeAnswer(0, text, "", [], 1 << 30).length - empty);
    }
  });

  test("a reply whose escaped encoding fits is still sent whole", () => {
    const controls = "\u0001".repeat(300);
    const sent = JSON.parse(encodeAnswer(0, controls, "", [["req_id", 8n]], 2000).toString("utf8")) as Record<string, unknown>;
    expect(sent["out"]).toBe(controls);
    expect(sent["exit"]).toBe(0);
  });
});

const NO_TIMERS: Timers = { set: () => 0, clear: () => {} };

function stuckSocket(): net.Socket {
  const fake = {
    destroyed: false,
    once: () => fake,
    write: () => true,
    destroy: () => {
      fake.destroyed = true;
    },
  };
  return fake as unknown as net.Socket;
}

describe("a reply admitted under its reservation is never evicted for another write", () => {
  const limits: ResponseLimits = { connection: 1000, daemon: 100, highWater: 10_000, lowWater: 5_000, progressTimeout: 3600 };

  test("a reply that outgrows its reservation drops itself, not a connection holding an admitted reply", async () => {
    const budget = new ResponseBudget(
      () => limits,
      () => NO_TIMERS,
    );
    const signal = new AbortController().signal;
    const admittedHolder = budget.open(stuckSocket());
    const heldRelease = await budget.reserve(admittedHolder, 60, signal);
    void admittedHolder.write(Buffer.alloc(60), { bytes: 60, release: heldRelease }).catch(() => {});
    const overrun = budget.open(stuckSocket());
    const overrunRelease = await budget.reserve(overrun, 40, signal);
    void overrun.write(Buffer.alloc(45), { bytes: 40, release: overrunRelease }).catch(() => {});
    expect(admittedHolder.dead).toBe(false);
    expect(overrun.dead).toBe(true);
    expect(budget.total).toBe(60);
    expect(budget.reserved).toBe(0);
  });

  test("an unadmitted write that would eat into a reservation drops its own connection, and the admitted reply then lands", async () => {
    const budget = new ResponseBudget(
      () => limits,
      () => NO_TIMERS,
    );
    const signal = new AbortController().signal;
    const admittedHolder = budget.open(stuckSocket());
    const heldRelease = await budget.reserve(admittedHolder, 60, signal);
    void admittedHolder.write(Buffer.alloc(60), { bytes: 60, release: heldRelease }).catch(() => {});
    const reserving = budget.open(stuckSocket());
    const reservingRelease = await budget.reserve(reserving, 30, signal);
    const intruder = budget.open(stuckSocket());
    void intruder.write(Buffer.alloc(20)).catch(() => {});
    void reserving.write(Buffer.alloc(30), { bytes: 30, release: reservingRelease }).catch(() => {});
    expect(intruder.dead).toBe(true);
    expect(admittedHolder.dead).toBe(false);
    expect(reserving.dead).toBe(false);
    expect(budget.total).toBe(90);
    expect(budget.total + budget.reserved).toBeLessThanOrEqual(limits.daemon);
  });
});

describe("a connection holding an admitted reply is never shed for unadmitted bytes", () => {
  const limits: ResponseLimits = { connection: 1000, daemon: 100, highWater: 10_000, lowWater: 5_000, progressTimeout: 3600 };

  test("another connection's unadmitted write that needs room drops itself, not the connection with an admitted reply and unadmitted bytes", async () => {
    const budget = new ResponseBudget(
      () => limits,
      () => NO_TIMERS,
    );
    const signal = new AbortController().signal;
    const mixed = budget.open(stuckSocket());
    const release = await budget.reserve(mixed, 30, signal);
    void mixed.write(Buffer.alloc(30), { bytes: 30, release }).catch(() => {});
    void mixed.write(Buffer.alloc(50)).catch(() => {});
    const other = budget.open(stuckSocket());
    const refused = await other.write(Buffer.alloc(25)).then(
      () => null,
      (error: unknown) => error,
    );
    expect(refused).not.toBeNull();
    expect(mixed.dead).toBe(false);
    expect(mixed.admittedQueued).toBe(30);
    expect(other.dead).toBe(true);
    expect(budget.total).toBe(80);
  });

  test("a connection's own terminal reply that doesn't fit yet waits behind its admitted reply instead of being dropped", async () => {
    const budget = new ResponseBudget(
      () => limits,
      () => NO_TIMERS,
    );
    const signal = new AbortController().signal;
    const held: (() => void)[] = [];
    const written: number[] = [];
    const socket = {
      destroyed: false,
      once: () => socket,
      write: (chunk: Buffer, done: (error?: Error | null) => void) => {
        written.push(chunk.length);
        held.push(() => done(null));
        return true;
      },
      destroy: () => {
        socket.destroyed = true;
      },
    };
    const holder = budget.open(socket as unknown as net.Socket);
    const release = await budget.reserve(holder, 60, signal);
    const admittedWrite = holder.write(Buffer.alloc(60), { bytes: 60, release });
    let outcome: unknown = "pending";
    const cancelled = holder.write(Buffer.alloc(50)).then(
      () => (outcome = "written"),
      (error: unknown) => (outcome = error),
    );
    await Bun.sleep(10);
    expect(outcome).toBe("pending");
    expect(holder.dead).toBe(false);
    expect(holder.admittedQueued).toBe(60);
    expect(budget.total).toBe(60);
    held.shift()?.();
    await admittedWrite;
    await Bun.sleep(10);
    held.shift()?.();
    await cancelled;
    expect(outcome).toBe("written");
    expect(written).toEqual([60, 50]);
    expect(holder.dead).toBe(false);
    expect(budget.total).toBe(0);
  });

  test("waiting replies woken together claim room one at a time, so the connection never passes its cap", async () => {
    const capped: ResponseLimits = { connection: 100, daemon: 10_000, highWater: 10_000, lowWater: 5_000, progressTimeout: 3600 };
    const budget = new ResponseBudget(
      () => capped,
      () => NO_TIMERS,
    );
    const signal = new AbortController().signal;
    const held: (() => void)[] = [];
    const socket = {
      destroyed: false,
      once: () => socket,
      write: (_chunk: Buffer, done: (error?: Error | null) => void) => {
        held.push(() => done(null));
        return true;
      },
      destroy: () => {
        socket.destroyed = true;
      },
    };
    const holder = budget.open(socket as unknown as net.Socket);
    const release = await budget.reserve(holder, 80, signal);
    const admittedWrite = holder.write(Buffer.alloc(80), { bytes: 80, release });
    const states = ["pending", "pending"];
    const waiting = [0, 1].map((index) =>
      holder.write(Buffer.alloc(60)).then(
        () => (states[index] = "written"),
        () => (states[index] = "refused"),
      ),
    );
    await Bun.sleep(10);
    expect(states).toEqual(["pending", "pending"]);
    held.shift()?.();
    await admittedWrite;
    await Bun.sleep(10);
    expect(holder.dead).toBe(false);
    expect(holder.queued).toBeLessThanOrEqual(capped.connection);
    expect(holder.queued).toBe(60);
    held.shift()?.();
    await Bun.sleep(10);
    expect(holder.queued).toBe(60);
    held.shift()?.();
    await Promise.all(waiting);
    expect(states).toEqual(["written", "written"]);
    expect(holder.dead).toBe(false);
    expect(budget.total).toBe(0);
  });

  test("draining waits for every reply still waiting for room, not only the last one written", async () => {
    const pending = new PendingWrites();
    let finishEarlier: () => void = () => {};
    pending.track(
      new Promise<void>((resolve) => {
        finishEarlier = resolve;
      }),
    );
    pending.track(Promise.resolve());
    pending.track(Promise.reject(new Error("refused")));
    let drained = false;
    const draining = pending.settled().then(() => {
      drained = true;
    });
    await Bun.sleep(10);
    expect(drained).toBe(false);
    expect(pending.size).toBe(1);
    finishEarlier();
    await draining;
    expect(drained).toBe(true);
    expect(pending.size).toBe(0);
  });

  test("a connection's unadmitted write larger than any budget can never be sent, so it fails the connection instead of hanging it", async () => {
    const budget = new ResponseBudget(
      () => limits,
      () => NO_TIMERS,
    );
    const signal = new AbortController().signal;
    const holder = budget.open(stuckSocket());
    const release = await budget.reserve(holder, 60, signal);
    void holder.write(Buffer.alloc(60), { bytes: 60, release }).catch(() => {});
    const refused = await holder.write(Buffer.alloc(150)).then(
      () => null,
      (error: unknown) => error,
    );
    expect(refused).not.toBeNull();
    expect(holder.dead).toBe(true);
    expect(budget.total).toBe(0);
  });

  test("the reply estimate is never below the encoded reply, a zero-length body included", () => {
    const longText = "x".repeat(70_000);
    const replies: { code: number; out: string; err: string; fields: [string, Value][]; body: Uint8Array | null }[] = [
      { code: 0, out: "", err: "", fields: [], body: new Uint8Array(0) },
      { code: 0, out: "", err: "", fields: [["req_id", 7n], ["daemon", "ts/0.0.0"]], body: new Uint8Array(0) },
      { code: 1, out: "", err: "✗ nope\n", fields: [["code", "outcome_unknown"], ["req_id", 123456789n], ["daemon", "ts/0.0.0.dev0"]], body: new Uint8Array(0) },
      { code: 0, out: "ok\n", err: "", fields: [], body: new Uint8Array(1) },
      { code: 0, out: "ok\n", err: "", fields: [], body: new Uint8Array(2) },
      { code: 0, out: "", err: "", fields: [], body: new Uint8Array(3) },
      { code: 0, out: '"\\\n\r\t\b\f\u0001\u001f', err: "\u0000", fields: [], body: null },
      { code: 0, out: "\ud800 lone high, \udc00 lone low, \ud83d\ude00 pair", err: "", fields: [], body: null },
      { code: 0, out: "héllo — ✓ 中文", err: "", fields: [["active_tab", new Map<string, Value>([["id", "T1"], ["title", "Tab \"one\""]])]], body: null },
      {
        code: 0,
        out: longText,
        err: "",
        fields: [
          ["metrics", new Map<string, Value>([["output_chars", 70_000n], ["settle_ms", new Float(1234.5678)], ["did_you_mean", true]])],
          ["display", [new Map<string, Value>([["kind", "image"], ["path", "/tmp/a b.png"]]), "two"]],
          ["busy_elsewhere", true],
          ["req_id", 1n],
          ["daemon", "ts/1.2.3"],
        ],
        body: new Uint8Array(4097),
      },
    ];
    for (const reply of replies) {
      const fields: [string, Value][] = [...reply.fields];
      if (reply.body) fields.unshift(["body", Buffer.from(reply.body).toString("base64")], ["body_bytes", BigInt(reply.body.length)]);
      const encoded = encodeAnswer(reply.code, reply.out, reply.err, fields);
      const estimate = replyBytes(reply.code, reply.out, reply.err, reply.fields, reply.body ? reply.body.length : null);
      expect([reply.out.slice(0, 40), reply.body?.length ?? null, estimate >= encoded.length]).toEqual([reply.out.slice(0, 40), reply.body?.length ?? null, true]);
    }
  });
});

describe("a command word that can't be turned into text stays request-scoped", () => {
  test("it gets an internal_error answer, leaves nothing registered and the connection keeps serving", async () => {
    const tmp = scratch();
    const daemon = daemonIn(tmp);
    (daemon as unknown as { encodeRequest: Encoder }).encodeRequest = async (_request, _stop, reqId) =>
      Buffer.from(`${JSON.stringify({ exit: 0, out: "ok\n", err: "", req_id: reqId })}\n`);
    const sock = path.join(tmp, "d.sock");
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      void daemon.handle(socket);
    });
    await new Promise<void>((resolve) => server.listen(sock, resolve));
    const client = net.connect(sock);
    client.on("error", () => {});
    cleanups.push(async () => {
      client.destroy();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const answers: Record<string, unknown>[] = [];
    let buffered = "";
    client.on("data", (chunk: Buffer) => {
      buffered += chunk.toString("utf8");
      for (let at = buffered.indexOf("\n"); at >= 0; at = buffered.indexOf("\n")) {
        answers.push(JSON.parse(buffered.slice(0, at)) as Record<string, unknown>);
        buffered = buffered.slice(at + 1);
      }
    });
    client.write('{"keep_alive": true, "req_id": 1, "argv": [{"toString": 1}]}\n');
    expect(await until(() => answers.length >= 1)).toBe(true);
    const failed = answers.find((answer) => answer["req_id"] === 1) as Record<string, unknown>;
    expect(failed["code"]).toBe("internal_error");
    expect(await until(() => (daemon as unknown as { pending: number }).pending === 0)).toBe(true);
    client.write('{"req_id": 2, "argv": ["get", "title"], "options": {}}\n');
    expect(await until(() => answers.some((answer) => answer["req_id"] === 2))).toBe(true);
    expect(answers.find((answer) => answer["req_id"] === 2)?.["out"]).toBe("ok\n");
    expect(client.destroyed).toBe(false);
  });
});

describe("the reply size check rejects only what the encoded reply can't fit", () => {
  test("a reply whose conservative estimate is over the limit but whose encoding fits is sent", async () => {
    const daemon = daemonIn(scratch());
    const out = `${"x".repeat(2000)}${"\ud800".repeat(500)}`;
    (daemon as unknown as { execute: () => Promise<unknown> }).execute = async () => [0, out, "", null];
    const encode = (daemon as unknown as { encodeRequest: Encoder }).encodeRequest.bind(daemon);
    let estimate = -1;
    daemon.replyLimit = 1 << 30;
    const exact = (
      await encode({ argv: ["x"], options: {} }, new AbortController(), 3, undefined, async (bytes) => {
        estimate = bytes;
      })
    ).length;
    expect(estimate).toBeGreaterThan(exact);
    daemon.replyLimit = exact;
    let admitted = -1;
    const reply = await encode({ argv: ["x"], options: {} }, new AbortController(), 3, undefined, async (bytes) => {
      admitted = bytes;
    });
    const answer = JSON.parse(reply.toString("utf8")) as Record<string, unknown>;
    expect(answer["exit"]).toBe(0);
    expect(reply.length).toBe(exact);
    expect(admitted).toBe(exact);
  });

  test("a reply whose smallest possible encoding is over the limit is refused before any base64 is built", async () => {
    const daemon = daemonIn(scratch());
    daemon.replyLimit = 4096;
    const body = new Uint8Array(4000);
    (daemon as unknown as { execute: () => Promise<unknown> }).execute = async () => [0, "", "", body];
    const realToString = Buffer.prototype.toString;
    let base64Bytes = 0;
    Buffer.prototype.toString = function (this: Buffer, encoding?: BufferEncoding, start?: number, end?: number) {
      if (encoding === "base64") base64Bytes += this.length;
      return realToString.call(this, encoding, start, end);
    } as typeof Buffer.prototype.toString;
    let admitted = -1;
    let reply: Buffer;
    try {
      reply = await (daemon as unknown as { encodeRequest: Encoder }).encodeRequest({ argv: ["x"], options: {} }, new AbortController(), 9, undefined, async (bytes) => {
        admitted = bytes;
      });
    } finally {
      Buffer.prototype.toString = realToString;
    }
    expect(base64Bytes).toBe(0);
    expect(admitted).toBe(-1);
    expect(reply.length).toBeLessThanOrEqual(4096);
    const answer = JSON.parse(reply.toString("utf8")) as Record<string, unknown>;
    expect(String(answer["err"])).toContain("too large");
    expect(answer["req_id"]).toBe(9);
  });
});

describe("uncovered control replies never drop a connection holding an admitted reply", () => {
  const limits: ResponseLimits = { connection: 1000, daemon: 120, highWater: 10_000, lowWater: 5_000, progressTimeout: 3600 };
  const controlReply = (reqId: number) => Buffer.from(`${JSON.stringify({ exit: 1, out: "", err: "duplicate request id", code: "usage", req_id: reqId })}\n`);

  test("with the daemon budget nearly full, control replies on holders wait, a bystander's is refused, and every admitted reply stays", async () => {
    const budget = new ResponseBudget(
      () => limits,
      () => NO_TIMERS,
    );
    const signal = new AbortController().signal;
    const holder = budget.open(stuckSocket());
    const holderRelease = await budget.reserve(holder, 50, signal);
    void holder.write(Buffer.alloc(50), { bytes: 50, release: holderRelease }).catch(() => {});
    const mixed = budget.open(stuckSocket());
    const mixedRelease = await budget.reserve(mixed, 40, signal);
    void mixed.write(Buffer.alloc(40), { bytes: 40, release: mixedRelease }).catch(() => {});
    void mixed.write(Buffer.alloc(20)).catch(() => {});
    expect(budget.total).toBe(110);
    const outcomes: unknown[] = ["pending", "pending"];
    for (const [index, [outbound, reqId]] of ([[holder, 1], [mixed, 2]] as const).entries()) {
      void outbound.write(controlReply(reqId)).then(
        () => (outcomes[index] = "written"),
        (error: unknown) => (outcomes[index] = error),
      );
    }
    const oneShot = budget.open(stuckSocket());
    const bystander = await oneShot.write(Buffer.from(`${JSON.stringify({ recorded: false })}\n`)).then(() => null, (error: unknown) => error);
    await Bun.sleep(10);
    expect(outcomes).toEqual(["pending", "pending"]);
    expect(bystander).not.toBeNull();
    expect(holder.dead).toBe(false);
    expect(mixed.dead).toBe(false);
    expect(holder.admittedQueued).toBe(50);
    expect(mixed.admittedQueued).toBe(40);
    expect(oneShot.dead).toBe(true);
    expect(budget.total).toBe(110);
  });
});
