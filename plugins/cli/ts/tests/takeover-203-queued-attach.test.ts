import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Browser, claimedAttach, MAX_LATE_ATTACHES } from "../src/browse/cdp/browser.ts";
import { Cancelled } from "../src/browse/cdp/cancel.ts";
import { MAX_IN_FLIGHT } from "../src/browse/cdp/link.ts";
import { BrowseError, CdpTimeout, OutcomeUnknown } from "../src/browse/daemon-errors.ts";
import { type Conn, RawPeer, until } from "./m3/rawpeer.ts";

setDefaultTimeout(30_000);
const browsers: Browser[] = [];
const peers: RawPeer[] = [];

afterEach(async () => {
  for (const browser of browsers.splice(0)) await browser.close();
  for (const peer of peers.splice(0)) await peer.stop();
});

async function full(): Promise<{ browser: Browser; peer: RawPeer; seen: { id: number; conn: Conn; method: string }[]; held: Promise<unknown>[] }> {
  const seen: { id: number; conn: Conn; method: string }[] = [];
  const peer = await new RawPeer((message, conn) => {
    seen.push({ id: message["id"], conn, method: message["method"] });
  }).start();
  peers.push(peer);
  const browser = new Browser({ ws: peer.url }, () => {}, (error) => `can't connect (${(error as Error).message})`);
  browsers.push(browser);
  await browser.open();
  const held = Array.from({ length: MAX_IN_FLIGHT }, () => browser.send("Test.never", {}, { timeout: 60, signal: null }).catch((error: unknown) => error));
  await until(() => seen.length === MAX_IN_FLIGHT);
  return { browser, peer, seen, held };
}

async function caught(run: Promise<unknown>): Promise<unknown> {
  try {
    return await run;
  } catch (error) {
    return error;
  }
}

describe("an attach still queued behind the in-flight cap is withdrawn when its caller gives up", () => {
  test("cancelled, timed out, or timed out with an unknown outcome allowed, it never reaches the peer and frees its reservation", async () => {
    const { browser, peer, seen } = await full();
    const stop = new AbortController();
    const cancelled = caught(claimedAttach(browser, "Target.attachToTarget", { targetId: "A" }, { wait: 30, signal: stop.signal }));
    await Bun.sleep(20);
    stop.abort();
    expect(await cancelled).toBeInstanceOf(Cancelled);
    expect(await caught(claimedAttach(browser, "Target.attachToTarget", { targetId: "B" }, { wait: 0.05, signal: null }))).toBeInstanceOf(CdpTimeout);
    const unknownAllowed = await caught(claimedAttach(browser, "Target.attachToTarget", { targetId: "C" }, { wait: 0.05, signal: null, unknown: true }));
    expect(unknownAllowed).toBeInstanceOf(CdpTimeout);
    expect(unknownAllowed).not.toBeInstanceOf(OutcomeUnknown);
    expect(browser.link?.attaching.size).toBe(0);
    for (const entry of seen.slice(0, 3)) entry.conn.send({ id: entry.id, result: {} });
    await Bun.sleep(80);
    expect(peer.methods("Target.attachToTarget")).toEqual([]);
    expect(peer.methods("Target.detachFromTarget")).toEqual([]);
  });

  test("an attach that was already sent keeps its outcome-unknown report and late-answer detach", async () => {
    const { browser, peer, seen } = await full();
    seen[0]?.conn.send({ id: seen[0].id, result: {} });
    await Bun.sleep(30);
    const late = await caught(claimedAttach(browser, "Target.attachToTarget", { targetId: "D" }, { wait: 0.05, signal: null, unknown: true }));
    expect(late).toBeInstanceOf(OutcomeUnknown);
    const sent = peer.methods("Target.attachToTarget");
    expect(sent.length).toBe(1);
    seen.find((entry) => entry.method === "Target.attachToTarget")?.conn.send({ id: sent[0]?.["id"], result: { sessionId: "S-late" } });
    await until(() => peer.methods("Target.detachFromTarget").length === 1);
  });

  test("a queued attach's reservation is free the moment its abort returns, so a replacement started in the same turn isn't refused", async () => {
    const { browser, peer } = await full();
    const controllers = Array.from({ length: MAX_LATE_ATTACHES }, () => new AbortController());
    const queued = controllers.map((controller, index) => caught(claimedAttach(browser, "Target.attachToTarget", { targetId: `Q${index}` }, { wait: 30, signal: controller.signal })));
    expect(browser.link?.attaching.size).toBe(MAX_LATE_ATTACHES);
    const replacementStop = new AbortController();
    (controllers[0] as AbortController).abort();
    const replacement = caught(claimedAttach(browser, "Target.attachToTarget", { targetId: "R" }, { wait: 30, signal: replacementStop.signal }));
    replacementStop.abort();
    for (const controller of controllers) controller.abort();
    const refused = await replacement;
    expect(refused).not.toBeInstanceOf(BrowseError);
    expect(refused).toBeInstanceOf(Cancelled);
    for (const outcome of await Promise.all(queued)) expect(outcome).toBeInstanceOf(Cancelled);
    expect(browser.link?.attaching.size).toBe(0);
    expect(peer.methods("Target.attachToTarget")).toEqual([]);
  });
});
