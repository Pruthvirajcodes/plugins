import { describe, expect, test } from "bun:test";
import "./libc-loaded.ts";
import { Cancelled, withSignal } from "../src/browse/cdp/cancel.ts";
import { NetworkWatch, QUIET } from "../src/browse/changes/observe.ts";
import { waitForLoad } from "../src/browse/commands/core.ts";
import { cleanup, rig } from "./m3/capture-helpers.ts";

describe("Wave 21: event-driven waitForLoad and NetworkWatch post-busy recheck", () => {
  test("waitForLoad wakes on matching lifecycle, load, DOMContentLoaded and frameNavigated events without waking on mismatched frame or loader", async () => {
    const { ctx } = rig(() => ({}));
    try {
      const page = await ctx.state.page();
      page.mainFrame = "F1";
      page.frames.set("F1", { id: "F1", url: "https://example.com/", loader: "L1", parent: null, name: "", origin: "https://example.com" });

      const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

      let readyReads = 0;
      let dispatching = false;
      const origGet = page.lifecycle.get.bind(page.lifecycle);
      page.lifecycle.get = ((key: string) => {
        if (!dispatching) readyReads += 1;
        return origGet(key);
      }) as typeof page.lifecycle.get;

      let lifecycleDone = false;
      const waiting = waitForLoad(page, "L2", 2, "networkidle").then(() => {
        lifecycleDone = true;
      });
      await tick();
      expect(lifecycleDone).toBe(false);
      expect(readyReads).toBe(1);
      dispatching = true;
      page.onEvent("Page.lifecycleEvent", { frameId: "F2", loaderId: "L2", name: "networkIdle" });
      page.onEvent("Page.lifecycleEvent", { frameId: "F1", loaderId: "L1", name: "networkIdle" });
      dispatching = false;
      await tick();
      expect(lifecycleDone).toBe(false);
      expect(readyReads).toBe(1);
      dispatching = true;
      page.onEvent("Page.lifecycleEvent", { frameId: "F1", loaderId: "L2", name: "networkIdle" });
      dispatching = false;
      await tick();
      expect(lifecycleDone).toBe(true);
      await waiting;
      page.lifecycle.get = origGet;
      expect(readyReads).toBe(2);

      let evalCount = 0;
      let readyState = "loading";
      const origCall = page.call.bind(page);
      page.call = (async () => {
        evalCount += 1;
        return readyState;
      }) as typeof page.call;
      try {
        let loadDone = false;
        const loadWait = waitForLoad(page, "L1", 2, "load").then(() => {
          loadDone = true;
        });
        await tick();
        expect(loadDone).toBe(false);
        expect(evalCount).toBe(1);
        readyState = "complete";
        page.onEvent("Page.loadEventFired", {});
        await tick();
        expect(loadDone).toBe(true);
        await loadWait;
        expect(evalCount).toBe(2);

        evalCount = 0;
        readyState = "loading";
        let dclDone = false;
        const dclWait = waitForLoad(page, "L1", 2, "domcontentloaded").then(() => {
          dclDone = true;
        });
        await tick();
        expect(dclDone).toBe(false);
        expect(evalCount).toBe(1);
        readyState = "interactive";
        page.onEvent("Page.domContentEventFired", {});
        await tick();
        expect(dclDone).toBe(true);
        await dclWait;
        expect(evalCount).toBe(2);

        evalCount = 0;
        readyState = "loading";
        let navDone = false;
        const navWait = waitForLoad(page, "L3", 2, "load").then(() => {
          navDone = true;
        });
        await tick();
        expect(navDone).toBe(false);
        expect(evalCount).toBe(1);
        readyState = "complete";
        page.onEvent("Page.frameNavigated", { frame: { id: "F1", url: "https://example.com/next", loaderId: "L3", name: "", securityOrigin: "https://example.com" } });
        await tick();
        expect(navDone).toBe(true);
        await navWait;
        expect(evalCount).toBe(2);
      } finally {
        page.call = origCall;
      }

      const listenersBefore = ctx.state.listeners.length;
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 8);
      await expect(withSignal(ac.signal, () => waitForLoad(page, "L4", 2, "networkidle"))).rejects.toBeInstanceOf(Cancelled);
      expect(ctx.state.listeners.length).toBe(listenersBefore);
    } finally {
      cleanup();
    }
  });

  test("NetworkWatch.settle rechecks network state if a request starts while pageBusy is awaiting", async () => {
    const { ctx } = rig((method) => (method === "Network.enable" || method === "Network.disable" ? {} : undefined));
    try {
      const page = await ctx.state.page();
      page.url = "https://example.com/";
      page.mainFrame = "F1";

      const watch = new NetworkWatch(page);
      await watch.start();
      let injected = false;
      let finishedAt = 0;
      const settledOk = await watch.settle(async () => {
        if (!injected) {
          injected = true;
          await new Promise((r) => setTimeout(r, 15));
          page.onEvent("Network.requestWillBeSent", { requestId: "r1", type: "Fetch", frameId: "F1", request: { url: "https://example.com/api", method: "GET", headers: {} } });
          setTimeout(() => {
            page.onEvent("Network.responseReceived", { requestId: "r1", response: { status: 200, mimeType: "application/json" } });
            page.onEvent("Network.loadingFinished", { requestId: "r1" });
            finishedAt = performance.now();
          }, 20);
        }
        return false;
      });
      const doneAt = performance.now();
      await watch.stop();
      expect(settledOk).toBe(true);
      expect(finishedAt).toBeGreaterThan(0);
      expect(doneAt - finishedAt).toBeGreaterThanOrEqual(QUIET * 1000 - 15);
    } finally {
      cleanup();
    }
  });
});
