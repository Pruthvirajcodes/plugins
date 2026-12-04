import { describe, expect, test } from "bun:test";
import { Cancelled, withSignal } from "../src/browse/cdp/cancel.ts";
import { NetworkWatch } from "../src/browse/changes/observe.ts";
import { cmdReload } from "../src/browse/commands/nav.ts";
import type { Ctx } from "../src/browse/commands/ctx.ts";
import { settle, SETTLE_MIN_PROBE_GAP, SETTLE_QUIET } from "../src/browse/read/settle.ts";
import type { Page } from "../src/browse/state/page.ts";
import { State } from "../src/browse/state/state.ts";
import { monotonic, waitPageEvents, waitWake } from "../src/browse/state/wait.ts";

function makeState(session: string): State {
  return new State({ session, key: session, browseFd: null, noAutoDialog: false, pinTab: false }, async () => {
    throw new Error("no browser");
  });
}

describe("Wave 13: shared waitWake and waitPageEvents", () => {
  test("waitWake rejects with Cancelled when a bare AbortController aborts", async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 10);
    let caught: unknown = null;
    try {
      await withSignal(controller.signal, () => waitWake(2, () => () => {}));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Cancelled);
  });

  test("waitWake cleans up unregister and abort listener when register wakes synchronously", async () => {
    const controller = new AbortController();
    let unregistered = false;
    await withSignal(controller.signal, () =>
      waitWake(2, (wake) => {
        wake();
        return () => {
          unregistered = true;
        };
      }),
    );
    expect(unregistered).toBe(true);
  });

  test("waitPageEvents checks cancellation even under continuous event bursts or after check resolves", async () => {
    const state = makeState("nav-cancel-burst");
    const page = { state, targetId: "t1" } as unknown as Page;
    const events = new Set(["Page.lifecycleEvent"]);
    const controller = new AbortController();
    let caught: unknown = null;
    try {
      await withSignal(controller.signal, () =>
        waitPageEvents(
          page,
          events,
          async () => {
            controller.abort();
            return true;
          },
          2,
          0.05,
          "reload",
        ),
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Cancelled);
  });

  test("cmdReload wakes on main-frame load and ignores iframe networkIdle bursts", async () => {
    const state = makeState("reload-wake");
    let navChecks = 0;
    const page = {
      state,
      targetId: "t-reload",
      url: "https://example.com/page",
      mainFrame: "f1",
      crashed: false,
      navigations: 1,
      lifecycle: new Map<string, { loader: string; names: Set<string> }>(),
      loader: () => {
        navChecks += 1;
        return "L2";
      },
      refreshFrames: async () => new Map(),
      send: async (method: string) => {
        if (method === "Page.reload") {
          for (let i = 0; i < 10; i += 1) {
            setTimeout(() => {
              for (const listener of [...state.listeners]) {
                listener(page, "Page.lifecycleEvent", { frameId: "iframe-99", loaderId: "L9", name: "networkIdle" });
              }
            }, i);
          }
          setTimeout(() => {
            page.navigations = 2;
            page.lifecycle.set("f1", { loader: "L2", names: new Set(["load"]) });
            for (const listener of [...state.listeners]) {
              listener(page, "Page.lifecycleEvent", { frameId: "f1", loaderId: "L2", name: "load" });
            }
          }, 12);
        }
        return {};
      },
    } as unknown as Page;
    const ctx = {
      state: Object.assign(state, { page: async () => page }),
      timeout: 2,
      command: "reload",
      options: {},
      env: {},
    } as unknown as Ctx;

    const started = performance.now();
    const res = await cmdReload(ctx, []);
    const elapsed = performance.now() - started;
    expect(res.text).toBe("https://example.com/page");
    expect(elapsed).toBeLessThan(80);
    expect(navChecks).toBeLessThanOrEqual(3);
  });
});

describe("Wave 13: event-driven read settle and NetworkWatch.settleLine", () => {
  test("settle wakes right after min probe gap even when busy fetch finishes during the gap", async () => {
    const state = makeState("settle-busy-gap");
    const fetches = new Map<string, number>([["r1", monotonic()]]);
    const page = {
      state,
      targetId: "t-settle",
      mainFrame: "f1",
      networkOn: true,
      network: { fetchesBusyUntil: 0, fetchesStarted: fetches },
      call: async () => ["complete", "420:12345:0:0", false],
    } as unknown as Page;

    setTimeout(() => {
      fetches.clear();
      for (const listener of [...state.listeners]) {
        listener(page, "Network.loadingFinished", { requestId: "r1" });
      }
    }, 10);

    const started = performance.now();
    await settle(page, monotonic() + 2.0);
    const elapsed = performance.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(SETTLE_QUIET * 1000 + SETTLE_MIN_PROBE_GAP * 1000 - 10);
    expect(elapsed).toBeLessThan(SETTLE_QUIET * 1000 + 85);
  });

  test("settle does not extend past 300ms for periodic background analytics fetches or iframe navigations", async () => {
    const state = makeState("settle-analytics");
    const page = {
      state,
      targetId: "t-analytics",
      mainFrame: "f1",
      networkOn: false,
      network: { fetchesBusyUntil: 0, fetchesStarted: new Map() },
      call: async () => ["complete", "420:12345:0:0", false],
    } as unknown as Page;

    const timer = setInterval(() => {
      for (const listener of [...state.listeners]) {
        listener(page, "Network.requestWillBeSent", { requestId: "bg", type: "Fetch" });
        listener(page, "Page.frameNavigated", { frame: { id: "child-1", parentId: "f1" } });
        listener(page, "Page.navigatedWithinDocument", { frameId: "child-1" });
      }
    }, 40);
    try {
      const started = performance.now();
      await settle(page, monotonic() + 2.0);
      const elapsed = performance.now() - started;
      expect(elapsed).toBeLessThan(650);
    } finally {
      clearInterval(timer);
    }
  });

  test("settle restarts quiet clock when a main-frame load event arrives during probe", async () => {
    const state = makeState("settle-probe-event");
    let probes = 0;
    const page = {
      state,
      targetId: "t-probe",
      mainFrame: "f1",
      networkOn: false,
      network: { fetchesBusyUntil: 0, fetchesStarted: new Map() },
      call: async () => {
        probes += 1;
        if (probes === 3) {
          for (const listener of [...state.listeners]) {
            listener(page, "Page.loadEventFired", {});
          }
        }
        return ["complete", "420:12345:0:0", false];
      },
    } as unknown as Page;

    const started = performance.now();
    await settle(page, monotonic() + 2.0);
    const elapsed = performance.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(SETTLE_QUIET * 1000 + 150);
  });

  test("settle ignores unrelated image completions and never probe-storms", async () => {
    const state = makeState("settle-images");
    let probes = 0;
    const page = {
      state,
      targetId: "t-images",
      mainFrame: "f1",
      networkOn: false,
      network: { fetchesBusyUntil: 0, fetchesStarted: new Map() },
      call: async () => {
        probes += 1;
        return ["loading", "10:1:0:0", true];
      },
    } as unknown as Page;

    const storm = setInterval(() => {
      for (const listener of [...state.listeners]) {
        listener(page, "Network.loadingFinished", { requestId: "img" });
      }
    }, 5);
    try {
      await settle(page, monotonic() + 0.16);
    } finally {
      clearInterval(storm);
    }
    expect(probes).toBeLessThanOrEqual(3);
  });

  test("settle rejects with Cancelled on bare AbortController abort", async () => {
    const state = makeState("settle-abort");
    const page = {
      state,
      targetId: "t-abort",
      mainFrame: "f1",
      networkOn: false,
      network: { fetchesBusyUntil: 0, fetchesStarted: new Map() },
      call: async () => ["complete", "420:12345:0:0", false],
    } as unknown as Page;
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 15);
    let caught: unknown = null;
    try {
      await withSignal(controller.signal, () => settle(page, monotonic() + 2.0));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Cancelled);
  });

  test("settleLine wakes directly on Network.loadingFinished instead of polling POLL", async () => {
    const state = makeState("settle-line");
    const page = {
      state,
      targetId: "t-line",
      mainFrame: "f1",
      networkOn: true,
      networkWatched: true,
      session: "s1",
      sessionId: "s1",
      send: async () => ({}),
    } as unknown as Page;
    const watch = new NetworkWatch(page);
    await watch.start();
    let wakes = 0;
    const orig = (watch as unknown as { waitOrWake: (s: number) => Promise<void> }).waitOrWake.bind(watch);
    (watch as unknown as { waitOrWake: (s: number) => Promise<void> }).waitOrWake = async (s: number) => {
      wakes += 1;
      return orig(s);
    };
    try {
      watch.listener(page, "Network.requestWillBeSent", {
        requestId: "r1",
        type: "Fetch",
        request: { url: "https://example.com/api", method: "POST" },
      });
      setTimeout(() => {
        watch.listener(page, "Network.responseReceived", {
          requestId: "r1",
          response: { status: 200, mimeType: "application/json" },
        });
        watch.listener(page, "Network.loadingFinished", { requestId: "r1" });
      }, 10);
      const ok = await watch.settleLine(0);
      expect(ok).toBe(true);
      expect(wakes).toBeLessThanOrEqual(3);
    } finally {
      await watch.stop();
    }
  });
});
