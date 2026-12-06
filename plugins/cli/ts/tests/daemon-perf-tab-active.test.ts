import { describe, expect, test } from "bun:test";
import { BrowseError, CdpError } from "../src/browse/daemon-errors.ts";
import { type State } from "../src/browse/state/state.ts";
import { FakeBrowser, stateWith } from "./m3/core-helpers.ts";

describe("active tab lookup via tab targets", () => {
  function manyTabsBrowser(
    count: number,
    activeIndexes: readonly number[],
    focusedIndex: number | null,
    options: { sameUrl?: boolean; blankActive?: boolean } = {},
  ): { browser: FakeBrowser; state: State } {
    const pages = Array.from({ length: count }, (_, i) => ({
      targetId: `P${i}`,
      type: "page",
      url: options.blankActive && activeIndexes.includes(i) ? "about:blank" : options.sameUrl ? "https://example.test/same" : `https://example.test/${i}`,
      title: `Tab ${i}`,
    }));
    const tabs = pages.map((p, i) => ({
      targetId: `TAB${i}`,
      type: "tab",
      url: p.url,
      title: p.title,
      embedderData: { tabActive: activeIndexes.includes(i), tabPinned: false, tabStripIndex: i },
    }));
    let state!: State;
    const browser = new FakeBrowser((method, params, session) => {
      if (method === "Target.getTargets") {
        const filter = params["filter"];
        if (Array.isArray(filter) && (filter[0] as Record<string, unknown> | undefined)?.["type"] === "tab") {
          return { targetInfos: tabs };
        }
        return { targetInfos: pages };
      }
      if (method === "Target.attachToTarget") {
        return { sessionId: `S-${String(params["targetId"])}` };
      }
      if (method === "Target.setAutoAttach" && typeof session === "string" && session.startsWith("S-TAB")) {
        const idx = Number(session.slice("S-TAB".length));
        state.onEvent("Target.attachedToTarget", { sessionId: `CHILD-${idx}`, targetInfo: pages[idx] }, session);
        return {};
      }
      if (method === "Runtime.evaluate") {
        const idx = typeof session === "string" && session.startsWith("S-P") ? Number(session.slice("S-P".length)) : -1;
        return { result: { value: [activeIndexes.includes(idx), idx === focusedIndex] } };
      }
      return undefined;
    });
    state = stateWith(browser, pages.map((p) => p.targetId));
    return { browser, state };
  }

  test("resolves the active tab among 100 identical-URL tabs in O(windows) attaches", async () => {
    const { browser, state } = manyTabsBrowser(100, [73], 73, { sameUrl: true });
    const target = await state.takeActive();
    expect(target).toBe("P73");
    expect(state.current).toBe("P73");
    expect(state.attached).toBe("P73");
    const attaches = browser.sent.filter((entry) => entry.method === "Target.attachToTarget");
    expect(attaches.map((entry) => entry.params["targetId"])).toEqual(["TAB73", "P73"]);
    const detaches = browser.sent.filter((entry) => entry.method === "Target.detachFromTarget");
    expect(detaches.map((entry) => entry.params["sessionId"])).toContain("S-TAB73");
  });

  test("probes only the windows' active tabs and takes the one that reports focus", async () => {
    const { browser, state } = manyTabsBrowser(80, [12, 65], 65);
    const target = await state.takeActive();
    expect(target).toBe("P65");
    const attaches = browser.sent.filter((entry) => entry.method === "Target.attachToTarget");
    expect(attaches).toHaveLength(4);
  });

  test("returns no_tab immediately when the only active tab is about:blank", async () => {
    const { browser, state } = manyTabsBrowser(60, [5], 5, { blankActive: true });
    const error = (await state.takeActive().catch((e: unknown) => e)) as BrowseError;
    expect(error).toBeInstanceOf(BrowseError);
    expect(error.code).toBe("no_tab");
    const attaches = browser.sent.filter((entry) => entry.method === "Target.attachToTarget");
    expect(attaches).toHaveLength(1);
  });

  test("falls back to shownTarget when Target.getTargets has no tabActive metadata", async () => {
    const targets = Array.from({ length: 12 }, (_, i) => `P${i}`);
    const browser = new FakeBrowser((method, params, session) => {
      if (method === "Target.getTargets") {
        const filter = params["filter"];
        if (Array.isArray(filter) && (filter[0] as Record<string, unknown> | undefined)?.["type"] === "tab") {
          return { targetInfos: [] };
        }
        return { targetInfos: targets.map((targetId) => ({ targetId, type: "page", url: `https://example.test/${targetId}` })) };
      }
      if (method === "Target.attachToTarget") return { sessionId: `S-${String(params["targetId"])}` };
      if (method === "Runtime.evaluate") return { result: { value: [session === "S-P9", session === "S-P9"] } };
      return undefined;
    });
    const state = stateWith(browser, targets);
    expect(await state.takeActive()).toBe("P9");
    expect(browser.sent.filter((entry) => entry.method === "Target.attachToTarget")).toHaveLength(12);
  });

  function plainBrowser(tabTargets: (pages: { targetId: string; type: string; url: string }[]) => Record<string, unknown>): { browser: FakeBrowser; state: State } {
    const pages = Array.from({ length: 12 }, (_, i) => ({ targetId: `P${i}`, type: "page", url: `https://example.test/P${i}` }));
    const browser = new FakeBrowser((method, params, session) => {
      if (method === "Target.getTargets") {
        const filter = params["filter"];
        if (Array.isArray(filter) && (filter[0] as Record<string, unknown> | undefined)?.["type"] === "tab") return tabTargets(pages);
        return { targetInfos: pages };
      }
      if (method === "Target.attachToTarget") return { sessionId: `S-${String(params["targetId"])}` };
      if (method === "Runtime.evaluate") return { result: { value: [session === "S-P9", session === "S-P9"] } };
      return undefined;
    });
    return { browser, state: stateWith(browser, pages.map((page) => page.targetId)) };
  }

  test("probes every page as before when tab targets carry no embedderData", async () => {
    const { browser, state } = plainBrowser((pages) => ({ targetInfos: pages.map((page, i) => ({ targetId: `TAB${i}`, type: "tab", url: page.url })) }));
    expect(await state.takeActive()).toBe("P9");
    const attaches = browser.sent.filter((entry) => entry.method === "Target.attachToTarget").map((entry) => String(entry.params["targetId"]));
    expect(attaches.sort()).toEqual(Array.from({ length: 12 }, (_, i) => `P${i}`).sort());
  });

  test("probes every page as before when the browser rejects the tab target filter", async () => {
    const { browser, state } = plainBrowser(() => {
      throw new CdpError("Target.getTargets", "Invalid parameters");
    });
    expect(await state.takeActive()).toBe("P9");
    expect(browser.sent.filter((entry) => entry.method === "Target.attachToTarget")).toHaveLength(12);
  });

  test("skips a prerendered page attached under the active tab", async () => {
    const pages = [
      { targetId: "P0", type: "page", url: "https://example.test/0", title: "zero" },
      { targetId: "P1", type: "page", url: "https://example.test/1", title: "one" },
      { targetId: "PRE", type: "page", subtype: "prerender", url: "https://example.test/next", title: "next" },
    ];
    let state!: State;
    const browser = new FakeBrowser((method, params, session) => {
      if (method === "Target.getTargets") {
        const filter = params["filter"];
        if (Array.isArray(filter) && (filter[0] as Record<string, unknown> | undefined)?.["type"] === "tab") {
          return { targetInfos: [0, 1].map((i) => ({ targetId: `TAB${i}`, type: "tab", url: pages[i]?.url, embedderData: { tabActive: i === 1 } })) };
        }
        return { targetInfos: pages };
      }
      if (method === "Target.attachToTarget") return { sessionId: `S-${String(params["targetId"])}` };
      if (method === "Target.setAutoAttach" && session === "S-TAB1") {
        state.onEvent("Target.attachedToTarget", { sessionId: "C-PRE", targetInfo: pages[2] }, session);
        state.onEvent("Target.attachedToTarget", { sessionId: "C-P1", targetInfo: pages[1] }, session);
        return {};
      }
      if (method === "Runtime.evaluate") return { result: { value: [true, false] } };
      return undefined;
    });
    state = stateWith(browser, pages.map((page) => page.targetId));
    expect(await state.takeActive()).toBe("P1");
  });
});
