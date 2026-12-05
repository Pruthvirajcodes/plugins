import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Cancelled } from "../src/browse/cdp/cancel.ts";
import { CdpLink, CommandTimeout, ConnectionLost, MAX_IN_FLIGHT } from "../src/browse/cdp/link.ts";
import { type Conn, RawPeer } from "./m3/rawpeer.ts";

setDefaultTimeout(30_000);
const peers: RawPeer[] = [];
const links: CdpLink[] = [];

afterEach(async () => {
  for (const link of links.splice(0)) await link.close();
  for (const one of peers.splice(0)) await one.stop();
});

async function linkedTo(onMessage: (message: Record<string, any>, conn: Conn) => void): Promise<{ on: RawPeer; link: CdpLink }> {
  const on = await new RawPeer(onMessage).start();
  peers.push(on);
  const link = new CdpLink(on.url);
  links.push(link);
  await link.open(5);
  return { on, link };
}

describe("the CDP link keeps a bounded number of commands in flight", () => {
  test("thousands of pipelined commands all come back in order while the peer never sees more than the cap unanswered", async () => {
    let unanswered = 0;
    let peak = 0;
    const held: (() => void)[] = [];
    let flushing = false;
    const { on, link } = await linkedTo((message, conn) => {
      unanswered += 1;
      peak = Math.max(peak, unanswered);
      held.push(() => {
        unanswered -= 1;
        conn.send({ id: message["id"], result: { echo: message["params"] ?? null } });
      });
      if (!flushing) {
        flushing = true;
        setTimeout(() => {
          flushing = false;
          for (const reply of held.splice(0)) reply();
        }, 1);
      }
    });
    const total = 2000;
    const replies = await Promise.all(Array.from({ length: total }, (_, index) => link.execute({ method: "Test.echo", params: { index } })));
    expect(replies.every((reply, index) => (reply["result"] as any).echo.index === index)).toBe(true);
    expect(on.messages.map((message) => message["params"].index)).toEqual(Array.from({ length: total }, (_, index) => index));
    expect(peak).toBeGreaterThan(0);
    expect(peak).toBeLessThanOrEqual(MAX_IN_FLIGHT);
    expect(link.pending.size).toBe(0);
  });

  test("queued commands that are aborted or time out are never sent, and a close fails the rest", async () => {
    const { on, link } = await linkedTo(() => {});
    const sent = Array.from({ length: MAX_IN_FLIGHT }, () => link.execute({ method: "Test.never" }).catch((error: unknown) => error));
    const stop = new AbortController();
    const aborted = Array.from({ length: 5 }, () => link.execute({ method: "Test.queuedAbort" }, 60, undefined, stop.signal).catch((error: unknown) => error));
    const timedOut = link.execute({ method: "Test.queuedTimeout" }, 0.05).catch((error: unknown) => error);
    const waiting = Array.from({ length: 5 }, () => link.execute({ method: "Test.queuedClose" }).catch((error: unknown) => error));
    await Bun.sleep(50);
    expect(on.methods("Test.never").length).toBe(MAX_IN_FLIGHT);
    stop.abort();
    for (const error of await Promise.all(aborted)) expect(error).toBeInstanceOf(Cancelled);
    expect(await timedOut).toBeInstanceOf(CommandTimeout);
    await Bun.sleep(30);
    expect(on.methods("Test.queuedAbort")).toEqual([]);
    expect(on.methods("Test.queuedTimeout")).toEqual([]);
    expect(on.methods("Test.queuedClose")).toEqual([]);
    await link.close();
    for (const error of await Promise.all([...waiting, ...sent])) expect(error).toBeInstanceOf(ConnectionLost);
    expect(link.pending.size).toBe(0);
  });

  test("a slot freed by a reply sends the oldest queued command next", async () => {
    const order: number[] = [];
    let release: (() => void) | null = null;
    const { link } = await linkedTo((message, conn) => {
      if (message["method"] === "Test.block") {
        release = () => conn.send({ id: message["id"], result: {} });
        return;
      }
      order.push(message["params"].index);
      conn.send({ id: message["id"], result: {} });
    });
    const blockers = Array.from({ length: MAX_IN_FLIGHT }, () => link.execute({ method: "Test.block" }));
    const queued = Array.from({ length: 10 }, (_, index) => link.execute({ method: "Test.after", params: { index } }));
    await Bun.sleep(30);
    expect(order).toEqual([]);
    (release as unknown as () => void)();
    await Promise.all(queued.slice(0, 1));
    await Bun.sleep(30);
    expect(order[0]).toBe(0);
    link.close();
    await Promise.allSettled([...blockers, ...queued]);
  });

  test("a sent command that is aborted or times out keeps its slot until its reply arrives", async () => {
    const seen: { id: number; conn: Conn; method: string }[] = [];
    const { on, link } = await linkedTo((message, conn) => {
      seen.push({ id: message["id"], conn, method: message["method"] });
    });
    const stop = new AbortController();
    const aborted = link.execute({ method: "Test.abortAfterSend" }, 60, undefined, stop.signal).catch((error: unknown) => error);
    const timedOut = link.execute({ method: "Test.timeoutAfterSend" }, 0.05).catch((error: unknown) => error);
    const rest = Array.from({ length: MAX_IN_FLIGHT - 2 }, () => link.execute({ method: "Test.never" }).catch((error: unknown) => error));
    await Bun.sleep(30);
    expect(seen.length).toBe(MAX_IN_FLIGHT);
    stop.abort();
    expect(await aborted).toBeInstanceOf(Cancelled);
    const timeout = (await timedOut) as CommandTimeout;
    expect(timeout).toBeInstanceOf(CommandTimeout);
    expect(timeout.sent).toBe(true);
    const next = link.execute({ method: "Test.next" }).catch((error: unknown) => error);
    await Bun.sleep(50);
    expect(on.methods("Test.next")).toEqual([]);
    const first = seen.find((entry) => entry.method === "Test.abortAfterSend") as { id: number; conn: Conn };
    first.conn.send({ id: first.id, result: {} });
    await Bun.sleep(50);
    expect(on.methods("Test.next").length).toBe(1);
    await link.close();
    expect(await next).toBeInstanceOf(ConnectionLost);
    await Promise.all(rest);
  });

  test("a command that times out while still queued says it was never sent", async () => {
    const { link } = await linkedTo(() => {});
    const full = Array.from({ length: MAX_IN_FLIGHT }, () => link.execute({ method: "Test.never" }).catch((error: unknown) => error));
    const queued = (await link.execute({ method: "Test.queuedTimeout" }, 0.05).catch((error: unknown) => error)) as CommandTimeout;
    expect(queued).toBeInstanceOf(CommandTimeout);
    expect(queued.sent).toBe(false);
    await link.close();
    await Promise.all(full);
  });

  test("cancelling a queued attach gives its reservation back", async () => {
    const { link } = await linkedTo(() => {});
    const full = Array.from({ length: MAX_IN_FLIGHT }, () => link.execute({ method: "Test.never" }).catch((error: unknown) => error));
    for (const ending of ["abort", "timeout"] as const) {
      const ident = link.reserveAttach(1);
      expect(ident).not.toBeNull();
      expect(link.reserveAttach(1)).toBeNull();
      const stop = new AbortController();
      const attach = link.execute({ method: "Target.attachToTarget", params: { targetId: "T", flatten: true } }, ending === "timeout" ? 0.05 : 60, ident as number, stop.signal).catch((error: unknown) => error);
      if (ending === "abort") stop.abort();
      expect(await attach).toBeInstanceOf(ending === "abort" ? Cancelled : CommandTimeout);
      expect(link.attaching.size).toBe(0);
      const again = link.reserveAttach(1);
      expect(again).not.toBeNull();
      link.execute({ method: "Target.attachToTarget", params: { targetId: "T", flatten: true } }, 0.01, again as number).catch(() => {});
      await Bun.sleep(30);
    }
    await link.close();
    await Promise.all(full);
  });

  test("executeNoWait waits for a free slot like any other command", async () => {
    const seen: { id: number; conn: Conn; method: string }[] = [];
    const { on, link } = await linkedTo((message, conn) => {
      seen.push({ id: message["id"], conn, method: message["method"] });
    });
    const full = Array.from({ length: MAX_IN_FLIGHT }, () => link.execute({ method: "Test.never" }).catch((error: unknown) => error));
    let sentNoWait = false;
    const noWait = link.executeNoWait({ method: "Test.noWait" }).then(() => {
      sentNoWait = true;
    });
    await Bun.sleep(50);
    expect(sentNoWait).toBe(false);
    expect(on.methods("Test.noWait")).toEqual([]);
    const first = seen[0] as { id: number; conn: Conn };
    first.conn.send({ id: first.id, result: {} });
    await noWait;
    await Bun.sleep(20);
    expect(on.methods("Test.noWait").length).toBe(1);
    await link.close();
    await Promise.all(full);
  });
});
