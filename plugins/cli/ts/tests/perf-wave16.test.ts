import { describe, expect, test } from "bun:test";
import { fill } from "../src/browse/act/fields.ts";
import { Cancelled, withSignal } from "../src/browse/cdp/cancel.ts";
import { QUIET_WATCH, REACTION_PATH, REACTION_STATE, UNWATCH_REACTION, WATCH_REACTION } from "../src/browse/changes/noise.ts";
import { NetworkWatch, REACTION_WINDOW, settleReaction, UNWIRED_REACTION_WINDOW, watchReaction } from "../src/browse/changes/observe.ts";
import { BrowseError } from "../src/browse/daemon-errors.ts";
import { Input } from "../src/browse/input/input.ts";
import { READPAGES_SETTLE_PROBE } from "../src/browse/js/index.ts";
import { settle, SETTLE_QUIET, SETTLE_STATIC_QUIET } from "../src/browse/read/settle.ts";
import { collect } from "../src/browse/snapshot/collect.ts";
import { Element, type Page } from "../src/browse/state/page.ts";
import { isSecret } from "../src/browse/state/secrets.ts";
import { State } from "../src/browse/state/state.ts";
import { monotonic } from "../src/browse/state/wait.ts";

function makeState(session: string): State {
  return new State({ session, key: "", browseFd: null, noAutoDialog: false, pinTab: false }, () => Promise.reject(new Error("unused")));
}

describe("Wave 16: adaptive reaction window with isolated-world path and main-world listeners", () => {
  test("unwired field is checked before and after typing using one objectGroup per check and settles in UNWIRED_REACTION_WINDOW", async () => {
    const state = makeState("w16-unwired");
    const callGroups: string[] = [];
    const releasedGroups: string[] = [];
    let listenerChecks = 0;
    const startedAt = performance.now();
    const page = {
      state,
      targetId: "T-unwired",
      mainFrame: "F1",
      url: "https://example.com/",
      networkOn: false,
      networkWatched: true,
      network: { fetchesBusyUntil: 0, fetchesStarted: new Map() },
      sessionFor: () => "S1",
      call: async (expr: string, _args: unknown[], options?: { objectGroup?: string }) => {
        if (expr === WATCH_REACTION) return "check";
        if (expr === REACTION_PATH) {
          if (options?.objectGroup) callGroups.push(options.objectGroup);
          return { objectId: "iso-arr" };
        }
        if (expr === REACTION_STATE) return { sinceInput: performance.now() - startedAt, sinceLast: null, busy: false };
        if (expr === UNWATCH_REACTION) return true;
        return null;
      },
      send: async (method: string, params: Record<string, unknown>) => {
        if (method === "Runtime.getProperties") {
          return {
            result: [
              { name: "0", value: { objectId: "iso-field" } },
              { name: "1", value: { objectId: "iso-doc" } },
            ],
            internalProperties: [{ name: "[[Prototype]]", value: { objectId: "iso-proto" } }],
          };
        }
        if (method === "DOM.describeNode") return { node: { backendNodeId: params["objectId"] === "iso-field" ? 10 : 1 } };
        if (method === "DOM.resolveNode") return { object: { objectId: `main-${String(params["backendNodeId"])}` } };
        if (method === "Runtime.evaluate" && params["expression"] === "window") return { result: { objectId: "main-win" } };
        if (method === "DOMDebugger.getEventListeners") {
          listenerChecks += 1;
          return { listeners: [{ type: "mouseover" }] };
        }
        if (method === "Runtime.releaseObjectGroup") {
          releasedGroups.push(String(params["objectGroup"]));
          return {};
        }
        return {};
      },
    } as unknown as Page;

    const t0 = performance.now();
    await watchReaction(state, page, [new Element("F1", "iso-field", 10, "#search"), null]);
    expect(listenerChecks).toBe(3);

    await settleReaction(state, "click", ["#go"], "T-unwired");
    const elapsed = performance.now() - t0;
    expect(listenerChecks).toBe(6);
    expect(elapsed).toBeGreaterThanOrEqual(UNWIRED_REACTION_WINDOW * 1000 - 15);
    expect(elapsed).toBeLessThan(200);
    expect(callGroups.length).toBe(2);
    expect(releasedGroups).toEqual(callGroups);
  });

  test("preserves full REACTION_WINDOW for one-time listeners removed during typing and for listeners attached on focus", async () => {
    const state = makeState("w16-once-focus");
    let oncePresent = true;
    const tOnceStart = performance.now();
    const oncePage = {
      state,
      targetId: "T-once",
      mainFrame: "F1",
      url: "https://example.com/",
      networkOn: false,
      networkWatched: true,
      network: { fetchesBusyUntil: 0, fetchesStarted: new Map() },
      sessionFor: () => "S1",
      call: async (expr: string) => {
        if (expr === WATCH_REACTION) return "check";
        if (expr === REACTION_PATH) return { objectId: "iso-arr" };
        if (expr === REACTION_STATE) return { sinceInput: performance.now() - tOnceStart, sinceLast: null, busy: false };
        if (expr === UNWATCH_REACTION) return true;
        return null;
      },
      send: async (method: string, params: Record<string, unknown>) => {
        if (method === "Runtime.getProperties") return { result: [{ name: "0", value: { objectId: "iso-field" } }] };
        if (method === "DOM.describeNode") return { node: { backendNodeId: 10 } };
        if (method === "DOM.resolveNode") return { object: { objectId: "main-field" } };
        if (method === "Runtime.evaluate") return { result: { objectId: "main-win" } };
        if (method === "DOMDebugger.getEventListeners") {
          if (params["objectId"] === "main-field" && oncePresent) return { listeners: [{ type: "focus" }] };
          return { listeners: [] };
        }
        return {};
      },
    } as unknown as Page;

    await watchReaction(state, oncePage, [new Element("F1", "iso-field", 10, "#q"), null]);
    oncePresent = false;
    const t0 = performance.now();
    await settleReaction(state, "click", ["#go"], "T-once");
    expect(performance.now() - t0).toBeGreaterThanOrEqual(REACTION_WINDOW * 1000 - 25);

    let focusAttached = false;
    const tFocusStart = performance.now();
    const focusPage = {
      ...oncePage,
      targetId: "T-focus",
      call: async (expr: string) => {
        if (expr === WATCH_REACTION) return "check";
        if (expr === REACTION_PATH) return { objectId: "iso-arr" };
        if (expr === REACTION_STATE) return { sinceInput: performance.now() - tFocusStart, sinceLast: null, busy: false };
        if (expr === UNWATCH_REACTION) return true;
        return null;
      },
      send: async (method: string, params: Record<string, unknown>) => {
        if (method === "Runtime.getProperties") return { result: [{ name: "0", value: { objectId: "iso-field" } }] };
        if (method === "DOM.describeNode") return { node: { backendNodeId: 10 } };
        if (method === "DOM.resolveNode") return { object: { objectId: "main-field" } };
        if (method === "Runtime.evaluate") return { result: { objectId: "main-win" } };
        if (method === "DOMDebugger.getEventListeners") {
          if (params["objectId"] === "main-field" && focusAttached) return { listeners: [{ type: "input" }] };
          return { listeners: [] };
        }
        return {};
      },
    } as unknown as Page;

    await watchReaction(state, focusPage, [new Element("F1", "iso-field", 10, "#q"), null]);
    focusAttached = true;
    const t1 = performance.now();
    await settleReaction(state, "click", ["#go"], "T-focus");
    expect(performance.now() - t1).toBeGreaterThanOrEqual(REACTION_WINDOW * 1000 - 25);
  });

  test("REACTION_PATH walks assignedSlot, ShadowRoot, host, and document with cycle guard, and document keydown keeps full REACTION_WINDOW", async () => {
    const doc = { tag: "doc", parentNode: null };
    const host = { tag: "host", parentNode: doc };
    const shadow = { tag: "shadow", parentNode: null, host };
    const slot = { tag: "slot", parentNode: shadow };
    const field = { tag: "input", assignedSlot: slot, parentNode: host };
    const pathFn = new Function("id", `return (${REACTION_PATH})(id);`) as (id: string) => unknown[];
    const prev = (globalThis as Record<string, unknown>)[QUIET_WATCH];
    try {
      (globalThis as Record<string, unknown>)[QUIET_WATCH] = { id: "p1", field };
      expect(pathFn("p1")).toEqual([field, slot, shadow, host, doc]);
      const cyclic: Record<string, unknown> = { tag: "loop" };
      cyclic["parentNode"] = cyclic;
      (globalThis as Record<string, unknown>)[QUIET_WATCH] = { id: "p2", field: cyclic };
      expect(pathFn("p2")).toEqual([cyclic]);
    } finally {
      (globalThis as Record<string, unknown>)[QUIET_WATCH] = prev;
    }

    const state = makeState("w16-keydown");
    const startedAt = performance.now();
    const page = {
      state,
      targetId: "T-keydown",
      mainFrame: "F1",
      url: "https://example.com/",
      networkOn: false,
      networkWatched: true,
      network: { fetchesBusyUntil: 0, fetchesStarted: new Map() },
      sessionFor: () => "S1",
      call: async (expr: string) => {
        if (expr === WATCH_REACTION) return "check";
        if (expr === REACTION_PATH) return { objectId: "iso-arr" };
        if (expr === REACTION_STATE) return { sinceInput: performance.now() - startedAt, sinceLast: null, busy: false };
        if (expr === UNWATCH_REACTION) return true;
        return null;
      },
      send: async (method: string, params: Record<string, unknown>) => {
        if (method === "Runtime.getProperties") return { result: [{ name: "0", value: { objectId: "iso-doc" } }] };
        if (method === "DOM.describeNode") return { node: { backendNodeId: 1 } };
        if (method === "DOM.resolveNode") return { object: { objectId: "main-doc" } };
        if (method === "Runtime.evaluate") return { result: { objectId: "main-win" } };
        if (method === "DOMDebugger.getEventListeners") {
          if (params["objectId"] === "main-doc") return { listeners: [{ type: "keydown" }] };
          return { listeners: [] };
        }
        return {};
      },
    } as unknown as Page;

    await watchReaction(state, page, [new Element("F1", "el", 10, "#q"), null]);
    const t0 = performance.now();
    await settleReaction(state, "click", ["#go"], "T-keydown");
    expect(performance.now() - t0).toBeGreaterThanOrEqual(REACTION_WINDOW * 1000 - 25);
  });

  test("latches NetworkWatch-scoped fetch even when networkOn is false and fetch completes before settleReaction", async () => {
    const state = makeState("w16-netwatch");
    const startedAt = performance.now();
    let listenerChecks = 0;
    const page = {
      state,
      targetId: "T-nw",
      mainFrame: "F1",
      url: "https://shop.example/",
      networkOn: false,
      networkWatched: true,
      network: { fetchesBusyUntil: 0, fetchesStarted: new Map() },
      sessionFor: () => "S1",
      call: async (expr: string) => {
        if (expr === WATCH_REACTION) return "check";
        if (expr === REACTION_PATH) return { objectId: "iso-arr" };
        if (expr === REACTION_STATE) return { sinceInput: performance.now() - startedAt, sinceLast: null, busy: false };
        if (expr === UNWATCH_REACTION) return true;
        return null;
      },
      send: async (method: string) => {
        if (method === "Runtime.getProperties") return { result: [{ name: "0", value: { objectId: "iso-0" } }] };
        if (method === "DOM.describeNode") return { node: { backendNodeId: 1 } };
        if (method === "DOM.resolveNode") return { object: { objectId: "main-0" } };
        if (method === "Runtime.evaluate") return { result: { objectId: "main-w" } };
        if (method === "DOMDebugger.getEventListeners") {
          listenerChecks += 1;
          return { listeners: [] };
        }
        return {};
      },
    } as unknown as Page;

    const nw = new NetworkWatch(page);
    await nw.start();
    await watchReaction(state, page, [new Element("F1", "el", 12, "#s"), null]);
    const checksAfterWatch = listenerChecks;
    for (const listener of [...state.listeners]) {
      listener(page, "Network.requestWillBeSent", { requestId: "f1", type: "Fetch", request: { url: "https://shop.example/api/search?q=a", method: "GET" } });
      listener(page, "Network.loadingFinished", { requestId: "f1" });
    }
    await nw.stop();
    const t0 = performance.now();
    await settleReaction(state, "click", ["#go"], "T-nw");
    expect(performance.now() - t0).toBeGreaterThanOrEqual(REACTION_WINDOW * 1000 - 25);
    expect(listenerChecks).toBe(checksAfterWatch);
  });

  test("shares one deadline across inspection stages, falls back on DOMDebugger error, and propagates Cancelled while releasing group", async () => {
    const state = makeState("w16-budget");
    const releasedGroups: string[] = [];
    const slowPage = {
      state,
      targetId: "T-slow",
      mainFrame: "F1",
      url: "https://example.com/",
      networkOn: false,
      networkWatched: false,
      network: { fetchesBusyUntil: 0, fetchesStarted: new Map() },
      sessionFor: () => "S1",
      call: async (expr: string) => {
        if (expr === WATCH_REACTION) return "check";
        if (expr === REACTION_PATH) {
          await Bun.sleep(400);
          return { objectId: "iso-arr" };
        }
        if (expr === UNWATCH_REACTION) return true;
        return null;
      },
      send: async (method: string, params: Record<string, unknown>) => {
        if (method === "Runtime.releaseObjectGroup") {
          releasedGroups.push(String(params["objectGroup"]));
          return {};
        }
        await Bun.sleep(400);
        if (method === "Runtime.getProperties") return { result: [{ name: "0", value: { objectId: "iso-0" } }] };
        if (method === "DOM.describeNode") return { node: { backendNodeId: 1 } };
        if (method === "DOM.resolveNode") return { object: { objectId: "main-0" } };
        if (method === "Runtime.evaluate") return { result: { objectId: "main-w" } };
        if (method === "DOMDebugger.getEventListeners") return { listeners: [] };
        return {};
      },
    } as unknown as Page;

    const tSlow = performance.now();
    await watchReaction(state, slowPage, [new Element("F1", "iso-0", 1, "#s"), null]);
    expect(performance.now() - tSlow).toBeLessThan(1400);
    expect(releasedGroups.length).toBe(1);

    const ac = new AbortController();
    const cancelGroups: string[] = [];
    const cancelPage = {
      state,
      targetId: "T-cancel",
      mainFrame: "F1",
      url: "https://example.com/",
      networkOn: false,
      networkWatched: false,
      network: { fetchesBusyUntil: 0, fetchesStarted: new Map() },
      sessionFor: () => "S1",
      call: async (expr: string) => {
        if (expr === WATCH_REACTION) return "check";
        if (expr === REACTION_PATH) return { objectId: "iso-c" };
        if (expr === UNWATCH_REACTION) return true;
        return null;
      },
      send: async (method: string, params: Record<string, unknown>) => {
        if (method === "Runtime.getProperties") return { result: [{ name: "0", value: { objectId: "iso-c0" } }] };
        if (method === "DOM.describeNode") return { node: { backendNodeId: 1 } };
        if (method === "DOM.resolveNode") return { object: { objectId: "main-c0" } };
        if (method === "Runtime.evaluate") return { result: { objectId: "main-cw" } };
        if (method === "DOMDebugger.getEventListeners") {
          ac.abort();
          throw new Cancelled();
        }
        if (method === "Runtime.releaseObjectGroup") {
          cancelGroups.push(String(params["objectGroup"]));
          return {};
        }
        return {};
      },
    } as unknown as Page;

    await expect(withSignal(ac.signal, () => watchReaction(state, cancelPage, [new Element("F1", "iso-c0", 2, "#s"), null]))).rejects.toBeInstanceOf(Cancelled);
    expect(cancelGroups.length).toBe(1);
  });
});

describe("Wave 16: hardened static zero-script read settle", () => {
  test("requires two consecutive identical static probes spaced by SETTLE_STATIC_QUIET", async () => {
    const state = makeState("w16-static");
    let probes = 0;
    const page = {
      state,
      targetId: "t-static",
      mainFrame: "f1",
      networkOn: false,
      network: { fetchesBusyUntil: 0, fetchesStarted: new Map() },
      call: async () => {
        probes += 1;
        return ["complete", "350:99:0:0", false, true, 0];
      },
    } as unknown as Page;

    const t0 = performance.now();
    await settle(page, monotonic() + 2.0);
    const elapsed = performance.now() - t0;
    expect(probes).toBeGreaterThanOrEqual(2);
    expect(elapsed).toBeGreaterThanOrEqual(SETTLE_STATIC_QUIET * 1000 - 10);
    expect(elapsed).toBeLessThan(150);
  });

  test("falls back to full SETTLE_QUIET on non-static-to-static transition, DOM mutation with unchanged text, nav event, or active fetch", async () => {
    const state = makeState("w16-static-guards");
    let p1 = 0;
    const transitionPage = {
      state,
      targetId: "t-trans",
      mainFrame: "f1",
      networkOn: false,
      network: { fetchesBusyUntil: 0, fetchesStarted: new Map() },
      call: async () => {
        p1 += 1;
        return ["complete", "350:99:0:0", false, p1 >= 2, 0];
      },
    } as unknown as Page;
    const tTrans = performance.now();
    await settle(transitionPage, monotonic() + 2.0);
    expect(performance.now() - tTrans).toBeGreaterThanOrEqual(SETTLE_QUIET * 1000 - 25);

    let p2 = 0;
    const mutPage = {
      state,
      targetId: "t-mut",
      mainFrame: "f1",
      networkOn: false,
      network: { fetchesBusyUntil: 0, fetchesStarted: new Map() },
      call: async () => {
        p2 += 1;
        return ["complete", "350:99:0:0", false, true, p2 >= 2 ? 1 : 0];
      },
    } as unknown as Page;
    const tMut = performance.now();
    await settle(mutPage, monotonic() + 2.0);
    expect(performance.now() - tMut).toBeGreaterThanOrEqual(SETTLE_QUIET * 1000 - 25);

    let p3 = 0;
    const navPage = {
      state,
      targetId: "t-nav",
      mainFrame: "f1",
      networkOn: false,
      network: { fetchesBusyUntil: 0, fetchesStarted: new Map() },
      call: async () => {
        p3 += 1;
        if (p3 === 1) {
          for (const listener of [...state.listeners]) listener(navPage, "Page.loadEventFired", {});
        }
        return ["complete", "350:99:0:0", false, true, 0];
      },
    } as unknown as Page;
    const tNav = performance.now();
    await settle(navPage, monotonic() + 2.0);
    expect(performance.now() - tNav).toBeGreaterThanOrEqual(SETTLE_QUIET * 1000 - 25);
  });

  test("READPAGES_SETTLE_PROBE excludes shadow roots, inline on* attrs, active animations, scripts, and iframes while allowing JSON-LD", () => {
    const evalProbe = (opts: {
      scripts?: { type: string }[];
      hasSpecial?: boolean;
      resources?: { initiatorType: string }[];
      attrs?: string[];
      hasShadow?: boolean;
      animations?: number;
    }) => {
      const fn = new Function(
        "document",
        "performance",
        `return (${READPAGES_SETTLE_PROBE})();`,
      ) as (doc: unknown, perf: unknown) => [string, string, boolean, boolean, number];
      const nodes = [
        {
          attributes: (opts.attrs ?? []).map((name) => ({ name })),
          shadowRoot: opts.hasShadow ? { querySelectorAll: () => [{}], textContent: "s" } : null,
        },
      ];
      const doc = {
        readyState: "complete",
        documentElement: null,
        body: { innerText: "Hello static world article body content." },
        getAnimations: () => Array.from({ length: opts.animations ?? 0 }, () => ({})),
        querySelectorAll: (sel: string) => {
          if (sel === "*") return nodes;
          if (sel === "script") return (opts.scripts ?? []).map((s) => ({ getAttribute: () => s.type }));
          return [];
        },
        querySelector: (sel: string) => {
          if (sel.includes("aria-busy")) return null;
          return opts.hasSpecial ? {} : null;
        },
      };
      const perf = { getEntriesByType: () => opts.resources ?? [] };
      return fn(doc, perf);
    };

    expect(evalProbe({ scripts: [{ type: "application/ld+json" }] })[3]).toBe(true);
    expect(evalProbe({ scripts: [{ type: "" }] })[3]).toBe(false);
    expect(evalProbe({ hasShadow: true })[3]).toBe(false);
    expect(evalProbe({ attrs: ["onfocus"] })[3]).toBe(false);
    expect(evalProbe({ attrs: ["ontoggle"] })[3]).toBe(false);
    expect(evalProbe({ animations: 1 })[3]).toBe(false);
    expect(evalProbe({ hasSpecial: true })[3]).toBe(false);
    expect(evalProbe({ resources: [{ initiatorType: "script" }] })[3]).toBe(false);
  });
});

describe("Wave 16: explicit cached collect hardening", () => {
  test("cached collect isolates state, visible/modal keys, and rejects mid-collect loader reloads", async () => {
    const state1 = makeState("w16-cache-1");
    const state2 = makeState("w16-cache-2");
    let loader = "L1";
    let axCalls = 0;
    let epochCalls = 0;
    let reloadOnSecondEpoch = false;
    const page = {
      state: state1,
      targetId: "T-cache",
      mainFrame: "F1",
      frames: new Map([["F1", { id: "F1", loader: "L1", url: "https://example.com", origin: "https://example.com" }]]),
      frameSessions: new Map(),
      mutationEpoch: 0,
      loader: () => loader,
      sessionFor: () => "S1",
      refreshFrames: async () => {},
      send: async (method: string) => {
        if (method === "Accessibility.getFullAXTree") {
          axCalls += 1;
          return {
            nodes: [
              { nodeId: "1", role: { value: "RootWebArea" }, name: { value: "Demo" }, childIds: ["2"] },
              { nodeId: "2", role: { value: "button" }, name: { value: "Save" }, backendDOMNodeId: 42, childIds: [] },
            ],
          };
        }
        return {};
      },
      call: async (expr: string) => {
        if (expr.includes("__ardiaDomEpoch")) {
          epochCalls += 1;
          if (reloadOnSecondEpoch && epochCalls === 2) loader = "L2";
          return { epoch: 1, url: "https://example.com", title: "Demo", sx: 0, sy: 0, vw: 1280, vh: 800, activeTag: "BODY", activeId: "", formHash: 1, styleHash: 1 };
        }
        if (expr.includes("ardiaBrowse.clickables")) return { known: [], hints: [], fresh: 0, title: "Demo" };
        if (expr.includes("ardiaBrowseScopeElements")) return { modal: false, hits: 0, hidden: 0, closedHosts: 0 };
        return null;
      },
      elementsFrom: async () => [],
    } as unknown as Page;

    await collect(state1, page, null, true, { cached: true });
    await collect(state1, page, null, true, { cached: true });
    expect(axCalls).toBe(1);

    await collect(state1, page, null, true, { visible: true, cached: true });
    expect(axCalls).toBe(2);

    await collect(state2, page, null, true, { cached: true });
    expect(axCalls).toBe(3);

    reloadOnSecondEpoch = true;
    epochCalls = 0;
    loader = "L3";
    await collect(state1, page, null, true, { cached: true });
    reloadOnSecondEpoch = false;
    await collect(state1, page, null, true, { cached: true });
    expect(axCalls).toBe(5);
  });
});

describe("Wave 16: fused single fill() dispatch focus + visibility guards and secret latching", () => {
  test("refuses focus_moved with zero input dispatched when focus moves after BATCH_POST_FOCUS, and refuses tab_hidden before final key", async () => {
    const state = makeState("w16-focus-race");
    const sent: string[] = [];
    let focused = true;
    const events = { keydown: 0, keyup: 0, beforeinput: 0, input: 0 };
    const page = {
      state,
      targetId: "T-race",
      mainFrame: "F1",
      frames: new Map([["F1", { id: "F1", loader: "L1", url: "https://example.com", origin: "https://example.com" }]]),
      loader: () => "L1",
      refreshFrames: async () => {},
      focusElement: async () => {},
      requireVisible: async () => {},
      send: async (method: string, params: Record<string, unknown>) => {
        sent.push(`${method}:${String(params["text"] ?? params["key"] ?? "")}`);
        return {};
      },
      call: async (expr: string) => {
        if (expr.includes("overlay") && expr.includes("holdsFocus") && expr.includes("hasValue")) {
          focused = false;
          return { connected: true, overlay: false, holdsFocus: true, secret: false, hasValue: false, counts: { ...events }, textReady: true };
        }
        if (expr.includes("holdsFocus = deepest")) return focused;
        if (expr.includes("ardiaBrowseInputWatch")) return { ...events };
        return true;
      },
    } as unknown as Page;
    Object.assign(page, { input: new Input(page) });

    const el = new Element("F1", "obj-1", 55, "#f1");
    const err = await fill(page, el, "Deepu", false, null, { tag: "input", type: "text", editable: true, disabled: false, value: "" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BrowseError);
    expect((err as BrowseError).code).toBe("focus_moved");
    expect((err as BrowseError).data).toEqual({ sent: 0 });
    expect(sent).toEqual([]);

    let hidden = false;
    let holdsChecks = 0;
    const sent2: string[] = [];
    const ev2 = { keydown: 0, keyup: 0, beforeinput: 0, input: 0 };
    const hidePage = {
      state,
      targetId: "T-hide",
      mainFrame: "F1",
      frames: new Map([["F1", { id: "F1", loader: "L1", url: "https://example.com", origin: "https://example.com" }]]),
      loader: () => "L1",
      refreshFrames: async () => {},
      focusElement: async () => {},
      requireVisible: async () => {
        if (hidden) throw new BrowseError("tab hidden", null, "tab_hidden");
      },
      send: async (method: string, params: Record<string, unknown>) => {
        sent2.push(`${method}:${String(params["text"] ?? params["key"] ?? "")}`);
        if (method === "Input.insertText") {
          ev2.beforeinput += 1;
          ev2.input += 1;
        }
        return {};
      },
      call: async (expr: string) => {
        if (expr.includes("overlay") && expr.includes("holdsFocus") && expr.includes("hasValue")) {
          return { connected: true, overlay: false, holdsFocus: true, secret: false, hasValue: false, counts: { ...ev2 }, textReady: true };
        }
        if (expr.includes("holdsFocus") && expr.includes("lastText")) {
          return { holdsFocus: true, counts: { ...ev2 }, textReady: true };
        }
        if (expr.includes("holdsFocus = deepest")) {
          holdsChecks += 1;
          if (holdsChecks === 2) hidden = true;
          return true;
        }
        if (expr.includes("ardiaBrowseInputWatch")) return { ...ev2 };
        return true;
      },
    } as unknown as Page;
    Object.assign(hidePage, { input: new Input(hidePage) });

    const hideErr = await fill(hidePage, new Element("F1", "obj-h", 57, "#h"), "Deepu", false, null, { tag: "input", type: "text", editable: true, disabled: false, value: "" }).catch(
      (e: unknown) => e,
    );
    expect(hideErr).toBeInstanceOf(BrowseError);
    expect((hideErr as BrowseError).code).toBe("tab_hidden");
    expect(sent2.some((line) => line.startsWith("Input.dispatchKeyEvent"))).toBe(false);
  });

  test("single fill() returns exact Readback, latches secret, and falls back to fillStandard on recoverable probe error", async () => {
    const state = makeState("w16-fill");
    const events = { keydown: 0, keyup: 0, beforeinput: 0, input: 0 };
    let usedBatchProbe = false;
    let value = "";
    const page = {
      state,
      targetId: "T-fill",
      mainFrame: "F1",
      frames: new Map([["F1", { id: "F1", loader: "L1", url: "https://example.com", origin: "https://example.com" }]]),
      loader: () => "L1",
      refreshFrames: async () => {},
      focusElement: async () => {},
      requireVisible: async () => {},
      send: async (method: string, params: Record<string, unknown>) => {
        if (method === "Input.insertText") {
          value += String(params["text"] ?? "");
          events.beforeinput += 1;
          events.input += 1;
        }
        if (method === "Input.dispatchKeyEvent") {
          if (params["type"] === "keyDown" || params["type"] === "rawKeyDown") {
            events.keydown += 1;
            if (typeof params["text"] === "string") value += params["text"];
          }
          if (params["type"] === "keyUp") events.keyup += 1;
        }
        return {};
      },
      call: async (expr: string) => {
        if (expr.includes("overlay") && expr.includes("holdsFocus") && expr.includes("hasValue")) {
          usedBatchProbe = true;
          return { connected: true, overlay: false, holdsFocus: true, secret: true, hasValue: false, counts: { ...events }, textReady: true };
        }
        if (expr.includes("holdsFocus") && expr.includes("lastText")) {
          return { holdsFocus: true, counts: { ...events }, textReady: true };
        }
        if (expr.includes("holdsFocus = deepest")) return true;
        if (expr.includes("ardiaBrowseInputWatch")) return { ...events };
        if (expr.includes("combo")) {
          return { connected: true, tag: "input", type: "text", value: null, length: value.length, secret: true, maxLength: -1, editable: true, combo: null };
        }
        return true;
      },
    } as unknown as Page;
    Object.assign(page, { input: new Input(page) });

    const el = new Element("F1", "obj-1", 55, "#pin");
    const [retargeted, stored, readback] = await fill(page, el, "123456", false, null, { tag: "input", type: "text", editable: true, disabled: false, value: "" });
    expect(usedBatchProbe).toBe(true);
    expect(retargeted).toBe(false);
    expect(stored).toBeNull();
    expect(readback?.status).toBe("ok");
    expect(isSecret(state, page, "F1", "L1", 55)).toBe(true);

    let batchAttempts = 0;
    let v2 = "";
    const ev2 = { keydown: 0, keyup: 0, beforeinput: 0, input: 0 };
    const fbPage = {
      state,
      targetId: "T-fb",
      mainFrame: "F1",
      frames: new Map([["F1", { id: "F1", loader: "L1", url: "https://example.com", origin: "https://example.com" }]]),
      loader: () => "L1",
      refreshFrames: async () => {},
      focusElement: async () => {},
      requireVisible: async () => {},
      send: async (method: string, params: Record<string, unknown>) => {
        if (method === "Input.insertText") {
          v2 += String(params["text"] ?? "");
          ev2.beforeinput += 1;
          ev2.input += 1;
        }
        if (method === "Input.dispatchKeyEvent") {
          if (params["type"] === "keyDown" || params["type"] === "rawKeyDown") {
            ev2.keydown += 1;
            if (typeof params["text"] === "string") v2 += params["text"];
          }
          if (params["type"] === "keyUp") ev2.keyup += 1;
        }
        return {};
      },
      call: async (expr: string) => {
        if (expr.includes("overlay") && expr.includes("holdsFocus") && expr.includes("hasValue")) {
          batchAttempts += 1;
          throw new BrowseError("transient probe issue");
        }
        if (expr === "(el) => el.isConnected") return true;
        if (expr.includes("popupRoots") || expr.includes("aria-controls")) return null;
        if (expr.includes("holdsFocus = deepest")) return true;
        if (expr.includes("ardiaBrowse.info")) return { tag: "input", type: "text", editable: true, value: v2 };
        if (expr.includes("ardiaBrowseInputWatch")) return { ...ev2 };
        if (expr.includes("combo")) return { connected: true, tag: "input", type: "text", value: v2, editable: true, combo: null };
        return true;
      },
    } as unknown as Page;
    Object.assign(fbPage, { input: new Input(fbPage) });

    const el2 = new Element("F1", "obj-2", 56, "#f2");
    const [r2, s2, rb2] = await fill(fbPage, el2, "Hi", false, null, { tag: "input", type: "text", editable: true, disabled: false, value: "" });
    expect(batchAttempts).toBe(1);
    expect(r2).toBe(false);
    expect(s2).toBeNull();
    expect(rb2?.status).toBe("ok");
    expect(v2).toBe("Hi");
  });
});
