import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import "./libc-loaded.ts";
import "../src/browse/commands/all.ts";
import { dispatch } from "../src/browse/commands/index.ts";
import { Ctx } from "../src/browse/commands/ctx.ts";
import { BrowseError, ConnectionLost, StaleRef, Usage } from "../src/browse/daemon-errors.ts";
import { answerFields, begin } from "../src/browse/metrics.ts";
import { cleanMetrics } from "../src/browse/answer.ts";
import { pyValue } from "../src/browse/daemon/render.ts";
import { Page } from "../src/browse/state/page.ts";
import { Registry } from "../src/browse/state/registry.ts";
import * as temptabs from "../src/browse/state/temptabs.ts";
import { openReader } from "../src/browse/read/pages.ts";
import type { State } from "../src/browse/state/state.ts";
import type { Browser } from "../src/browse/cdp/browser.ts";
import type { Ref } from "../src/browse/state/refs.ts";

function defer<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("Wave 11 batch --parallel", () => {
  function makeBatchState(handler: (fn: string, args: unknown[]) => Promise<unknown>, extra?: Partial<State>): State {
    const readsShown = new Map<string, { origin: string; text: string }>();
    const page = {
      targetId: "T1",
      url: "https://example.test/page",
      title: "Example",
      mainFrame: "F1",
      sessionId: "S1",
      crashed: false,
      dialog: null,
      inFlight: false,
      oopifs: new Map(),
      frames: new Map([["F1", { id: "F1", url: "https://example.test/page", loader: "L1", parent: null, name: "", origin: "https://example.test" }]]),
      refreshFrames: async () => new Map(),
      call: handler,
      callOn: async () => "Healed Heading",
      loader: () => "L1",
      sessionFor: () => "S1",
      send: async () => ({}),
    } as unknown as Page;
    return {
      current: "T1",
      pages: new Map([["T1", page]]),
      targetInfos: new Map([["T1", { targetId: "T1", url: "https://example.test/page", title: "Example", type: "page" }]]),
      refs: new Map(),
      navigatedRefs: new Map(),
      readsShown,
      rememberRead(key: string, origin: string, text: string) {
        readsShown.set(key, { origin, text });
      },
      listeners: [],
      pendingShown: null,
      connect: async () => {},
      page: async () => page,
      frameFor: () => "F1",
      tabId: (id: string) => id,
      ...extra,
    } as unknown as State;
  }

  test("runs up to 6 read-only lines concurrently, preserves output and text order, and emits batch_parallel through cleanMetrics", async () => {
    let inflight = 0;
    let peak = 0;
    const wave1Ready = defer();
    const wave2Ready = defer();
    const resolvers: { idx: number; finish: () => void }[] = [];
    const state = makeBatchState(async (_fn, args) => {
      const sel = String(args[0] ?? "");
      const idx = Number(sel.replace("#item-", ""));
      inflight += 1;
      if (inflight > peak) peak = inflight;
      return await new Promise<number>((resolve, reject) => {
        resolvers.push({
          idx,
          finish: () => {
            inflight -= 1;
            if (idx === 2) reject(new BrowseError("failed item 2", null, "page_script_error"));
            else resolve((idx + 1) * 10);
          },
        });
        if (resolvers.length === 6 && peak === 6) wave1Ready.resolve();
        if (resolvers.length === 4 && idx >= 6) wave2Ready.resolve();
      });
    });
    const commands = Array.from({ length: 10 }, (_, idx) => `get count #item-${idx}`);
    await begin({ argv: ["batch", "--parallel"] }, async (metrics) => {
      const ctx = new Ctx(state, {}, process.cwd(), {}, null, "batch");
      const running = dispatch(ctx, "batch", ["--parallel", ...commands]);
      await wave1Ready.promise;
      expect(peak).toBe(6);
      expect(resolvers.length).toBe(6);
      for (const item of resolvers.splice(0).reverse()) item.finish();
      await wave2Ready.promise;
      expect(peak).toBe(6);
      expect(resolvers.length).toBe(4);
      for (const item of resolvers.splice(0).reverse()) item.finish();
      const result = await running;
      expect(result.failed).toBe(true);
      const rows = (result.data as { results: { success: boolean; result: { count: number } | null; error: string | null }[] }).results;
      expect(rows.length).toBe(10);
      expect(rows[0]?.success).toBe(true);
      expect(rows[0]?.result?.count).toBe(10);
      expect(rows[2]?.success).toBe(false);
      expect(rows[2]?.error).toContain("failed item 2");
      expect(rows[9]?.success).toBe(true);
      expect(rows[9]?.result?.count).toBe(100);
      const lines = (result.text ?? "").split("\n\n");
      expect(lines[0]).toBe("10");
      expect(lines[1]).toBe("20");
      expect(lines[2]).toContain("failed item 2");
      expect(lines[9]).toBe("100");
      const emitted = answerFields(metrics);
      expect(emitted.metrics?.get("batch_parallel")).toBe(true);
      const cleaned = cleanMetrics(pyValue(Object.fromEntries(emitted.metrics ?? [])));
      expect(cleaned.get("batch_parallel")).toBe(true);
    });
  });

  test("rejects --bail, close, mutating commands, eval, read --scroll/--match, and symlink or leading-option duplicate --out", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ardia-w11-out-"));
    try {
      const real = path.join(tmp, "target.txt");
      const link = path.join(tmp, "alias.txt");
      fs.writeFileSync(real, "");
      fs.symlinkSync(real, link);
      const state = makeBatchState(async () => 1);
      const ctx = new Ctx(state, {}, tmp, {}, null, "batch");
      await expect(dispatch(ctx, "batch", ["--parallel", "--bail", "get url"])).rejects.toBeInstanceOf(Usage);
      await expect(dispatch(ctx, "batch", ["--parallel", "get url", "close"])).rejects.toBeInstanceOf(Usage);
      await expect(dispatch(ctx, "batch", ["--parallel", "click #btn"])).rejects.toBeInstanceOf(Usage);
      await expect(dispatch(ctx, "batch", ["--parallel", "eval 1+1"])).rejects.toBeInstanceOf(Usage);
      await expect(dispatch(ctx, "batch", ["--parallel", "snapshot -i"])).rejects.toBeInstanceOf(Usage);
      await expect(dispatch(ctx, "batch", ["--parallel", "read --scroll -s .list"])).rejects.toBeInstanceOf(Usage);
      await expect(dispatch(ctx, "batch", ["--parallel", "read --match hello"])).rejects.toBeInstanceOf(Usage);
      await expect(dispatch(ctx, "batch", ["--parallel", "read --filter -- --scroll -s .list"])).rejects.toBeInstanceOf(Usage);
      await expect(dispatch(ctx, "batch", ["--parallel", `get url --out ${real}`, `get title --out ${link}`])).rejects.toBeInstanceOf(Usage);
      await expect(dispatch(ctx, "batch", ["--parallel", `--full get url --out ${real}`, `get title --out ${real}`])).rejects.toBeInstanceOf(Usage);
      await expect(dispatch(ctx, "batch", ["--parallel", "--out", real, `get url --out ${link}`])).rejects.toBeInstanceOf(Usage);
      if (process.platform === "darwin" || process.platform === "win32") {
        await expect(dispatch(ctx, "batch", ["--parallel", `get url --out ${path.join(tmp, "CaseOut.txt")}`, `get title --out ${path.join(tmp, "caseout.txt")}`])).rejects.toBeInstanceOf(Usage);
      }

      const helpResult = await dispatch(ctx, "batch", ["--parallel", "read --help --scroll"]);
      expect(helpResult.failed).toBe(false);
      expect(helpResult.text).toContain("ardia browse read");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("invalid read-urls does not prebind the session tab in parallel mode", async () => {
    let connectCalled = false;
    const state = makeBatchState(async () => 1, {
      current: null,
      connect: async () => {
        connectCalled = true;
      },
    } as unknown as Partial<State>);
    const ctx = new Ctx(state, {}, process.cwd(), {}, null, "batch");
    const result = await dispatch(ctx, "batch", ["--parallel", "read-urls"]);
    expect(result.failed).toBe(true);
    expect(connectCalled).toBe(false);
    expect(state.current).toBeNull();
  });

  test("fatal non-BrowseError aborts queue, drains all in-flight workers before rejecting, and records failedStep", async () => {
    const started: number[] = [];
    const finished: number[] = [];
    const allSixStarted = defer();
    const siblingGate = defer();
    const state = makeBatchState(async (_fn, args) => {
      const idx = Number(String(args[0] ?? "").replace("#f-", ""));
      started.push(idx);
      if (started.length === 6) allSixStarted.resolve();
      if (idx === 0) {
        await allSixStarted.promise;
        throw new Error("boom-fatal");
      }
      await siblingGate.promise;
      finished.push(idx);
      return idx;
    });
    const commands = Array.from({ length: 10 }, (_, idx) => `get count #f-${idx}`);
    await begin({ argv: ["batch", "--parallel"] }, async (metrics) => {
      const ctx = new Ctx(state, {}, process.cwd(), {}, null, "batch");
      let settled = false;
      const running = dispatch(ctx, "batch", ["--parallel", ...commands]).then(
        () => {
          settled = true;
          return "resolved";
        },
        (err) => {
          settled = true;
          return err;
        },
      );
      await allSixStarted.promise;
      await Promise.resolve();
      await Promise.resolve();
      expect(settled).toBe(false);
      siblingGate.resolve();
      const caught = await running;
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toBe("boom-fatal");
      expect(started.length).toBe(6);
      expect(finished.length).toBe(5);
      expect(metrics.values.get("failed_step_index")).toBe(0);
      expect(metrics.failedStepCommand).toBe("get");
    });
  });

  test("heals stale refs and reports candidate lists in parallel batches, including healed read lines", async () => {
    const refOld: Ref = { id: "e1", role: "heading", name: "Title", backend: 10, target: "T1", frame: "F1", loader: "L1", scope: "", unique: true, instance: "inst", generation: 1, context: [] };
    const refNew: Ref = { id: "e2", role: "heading", name: "Title", backend: 20, target: "T1", frame: "F1", loader: "L1", scope: "", unique: true, instance: "inst", generation: 2, context: [] };
    const refs = new Map<string, Ref>([
      ["e1", refOld],
      ["e2", refNew],
    ]);
    const state = makeBatchState(
      async (_fn, args) => {
        if (args[0] === "@e1") {
          const err = new StaleRef("e1", "heading \"Title\" is now @e2");
          err.successor = "e2";
          throw err;
        }
        if (args[0] === "@e2") return { matched: 1, text: "Healed Scoped Body" };
        return "Healed Heading";
      },
      {
        refs,
        locate: async (selector: string) => {
          if (selector === "@e1") {
            const err = new StaleRef("e1", "heading \"Title\" is now @e2");
            err.successor = "e2";
            throw err;
          }
          if (selector === "@e9") {
            const err = new StaleRef("e9", "2 match it");
            err.matches = ["e1", "e2"];
            err.ambiguous = true;
            throw err;
          }
          return [state.pages.get("T1")!, { frame: "F1", objectId: "OBJ2", backendId: 20, label: "@e2" }];
        },
      } as unknown as Partial<State>,
    );
    const ctx = new Ctx(state, {}, process.cwd(), {}, null, "batch");
    const result = await dispatch(ctx, "batch", ["--parallel", "get text @e1", "get text @e9", "read -s @e1"]);
    const rows = (result.data as { results: { success: boolean; healed?: string[]; matches?: string[]; result?: { text?: string; content?: string } | null }[] }).results;
    expect(rows[0]?.success).toBe(true);
    expect(rows[0]?.healed).toEqual(["@e1→@e2"]);
    expect(rows[0]?.result?.text).toBe("Healed Heading");
    expect(rows[1]?.success).toBe(false);
    expect(rows[1]?.matches).toEqual(["e1", "e2"]);
    expect(rows[2]?.success).toBe(true);
    expect(rows[2]?.healed).toEqual(["@e1→@e2"]);
    expect(rows[2]?.result?.content).toBe("Healed Scoped Body");
    const blocks = (result.text ?? "").split("\n\n");
    expect(blocks[0]).toContain("↻ @e1→@e2");
    expect(blocks[1]).toContain("2 match it now");
    expect(blocks[2]).toContain("↻ @e1→@e2");
    expect(blocks[2]).toContain("Healed Scoped Body");
  });

  test("applies read delta caching in input order even when a later read finishes first", async () => {
    const firstGate = defer();
    const secondDone = defer();
    let callNum = 0;
    const bodyText = Array.from({ length: 12 }, (_, i) => `Paragraph line ${i} with enough stable article text to trigger delta caching cleanly.`).join("\n");
    const state = makeBatchState(async (fn) => {
      if (fn.includes("readPage")) {
        callNum += 1;
        const mine = callNum;
        if (mine === 1) await firstGate.promise;
        else secondDone.resolve();
        return { text: bodyText };
      }
      return "";
    });
    const ctx = new Ctx(state, {}, process.cwd(), {}, null, "batch");
    const running = dispatch(ctx, "batch", ["--parallel", "read", "read"]);
    await secondDone.promise;
    firstGate.resolve();
    const result = await running;
    expect(result.failed).toBe(false);
    const blocks = (result.text ?? "").split("\n\n");
    expect(blocks[0]).toContain("Paragraph line 0");
    expect(blocks[0]).not.toContain("unchanged since last read");
    expect(blocks[1]).toContain("unchanged since last read");
  });

  test("stops queued lines on ConnectionLost", async () => {
    let started = 0;
    const gate = defer();
    const state = makeBatchState(async () => {
      started += 1;
      if (started === 1) {
        gate.resolve();
        throw new ConnectionLost();
      }
      await gate.promise;
      return 1;
    });
    const ctx = new Ctx(state, {}, process.cwd(), {}, null, "batch");
    const commands = Array.from({ length: 10 }, (_, idx) => `get count #c-${idx}`);
    const result = await dispatch(ctx, "batch", ["--parallel", ...commands]);
    expect(result.lost).toBeInstanceOf(ConnectionLost);
    expect(started).toBeLessThanOrEqual(6);
    const rows = (result.data as { results: { code?: string | null }[] }).results;
    expect(rows.some((row) => row.code === "not_run")).toBe(true);
  });
});

describe("Wave 11 event-driven temptabs close", () => {
  test("closeOne and closeAll wake on Target.targetDestroyed without extra poll loops, and finalize confirmed events when inventory fails", async () => {
    const finished: string[] = [];
    const released: string[] = [];
    const registry = {
      reserveClose: () => true,
      finishClose: (_inst: unknown, id: string) => {
        finished.push(id);
      },
      releaseClose: (_inst: unknown, id: string) => {
        released.push(id);
      },
    } as unknown as Registry;
    const listeners: State["listeners"] = [];
    let getTargetsCalls = 0;
    let failInventory = false;
    const browser = {
      send: async (method: string, params: Record<string, unknown> | null) => {
        if (method === "Target.getTargets") {
          getTargetsCalls += 1;
          if (failInventory) throw new BrowseError("inventory failed", null, "cdp_error");
          return { targetInfos: [{ targetId: "T-ONE" }, { targetId: "T-A" }, { targetId: "T-B" }] };
        }
        if (method === "Target.closeTarget") {
          const targetId = String(params?.["targetId"] ?? "");
          queueMicrotask(() => {
            for (const fn of [...listeners]) fn(null, "Target.targetDestroyed", { targetId });
          });
          return { success: true };
        }
        return {};
      },
    } as unknown as Browser;
    let isConnected = true;
    const state: temptabs.TempTabState = {
      registry,
      instance: "ws://127.0.0.1:9222",
      get connected() {
        return isConnected;
      },
      browser,
      mustClose: new Set(),
      mustCloseTask: null,
      listeners,
      forgetTarget: () => {},
    };
    await temptabs.closeOne(state, "T-ONE");
    expect(getTargetsCalls).toBe(1);
    expect(listeners.length).toBe(0);
    expect(finished).toEqual(["T-ONE"]);

    const owned = ["T-A", "T-B"];
    await temptabs.closeAll(state, owned);
    expect(getTargetsCalls).toBe(2);
    expect(listeners.length).toBe(0);
    expect(owned.length).toBe(0);
    expect(finished).toEqual(["T-ONE", "T-A", "T-B"]);

    failInventory = true;
    const ownedFail = ["T-C", "T-D"];
    await temptabs.closeAll(state, ownedFail);
    expect(finished).toEqual(["T-ONE", "T-A", "T-B", "T-C", "T-D"]);
    expect(released).toEqual([]);

    const origSend = browser.send;
    browser.send = (async (method: string, params: Record<string, unknown> | null) => {
      if (method === "Target.closeTarget") {
        const targetId = String(params?.["targetId"] ?? "");
        for (const fn of [...listeners]) fn(null, "Target.targetDestroyed", { targetId });
        isConnected = false;
        return { success: true };
      }
      return origSend(method, params);
    }) as Browser["send"];
    const ownedDisconnect = ["T-E", "T-F"];
    await temptabs.closeAll(state, ownedDisconnect);
    expect(finished).toEqual(["T-ONE", "T-A", "T-B", "T-C", "T-D", "T-E", "T-F"]);
    expect(released).toEqual([]);
  });
});

describe("Wave 11 pipelined Page.enablePage & openReader", () => {
  test("pipelines Page.getLayoutMetrics on fresh attach, defers on needsRestore, handles early rejection without unhandled rejection, and rejects crashed attach", async () => {
    const sent: string[] = [];
    const framesGate = defer<Record<string, unknown>>();
    const framesSent = defer();
    let restoreOverrideDone = false;
    let layoutDuringRestore = false;
    let sessionNum = 0;
    let failViewport = false;
    let crashAfterViewport = false;
    let activePage: Page;
    const state = {
      sessions: new Map(),
      endedSessions: new Set(),
      opened: new Set(),
      endpoint: null,
      listeners: [],
      claims: { has: () => false },
      noteUsed: () => {},
    } as unknown as State;
    const page = new Page(state, "T1");
    activePage = page;
    const browser = {
      alive: true,
      send: (method: string) => {
        sent.push(method);
        if (method === "Target.attachToTarget") {
          sessionNum += 1;
          return Promise.resolve({ sessionId: `S${sessionNum}` });
        }
        if (method === "Page.getFrameTree") {
          if (sessionNum === 1) {
            framesSent.resolve();
            return framesGate.promise;
          }
          if (sessionNum === 3) {
            return new Promise<Record<string, unknown>>((resolve) =>
              setTimeout(() => resolve({ frameTree: { frame: { id: "F1", url: "https://example.test/", loaderId: `L${sessionNum}` } } }), 5),
            );
          }
          return Promise.resolve({ frameTree: { frame: { id: "F1", url: "https://example.test/", loaderId: `L${sessionNum}` } } });
        }
        if (method === "Page.getLayoutMetrics") {
          if (sessionNum === 2 && !restoreOverrideDone) layoutDuringRestore = true;
          if (failViewport) return Promise.reject(new ConnectionLost());
          return Promise.resolve({ cssVisualViewport: { clientWidth: 1200, clientHeight: 700 } });
        }
        if (method === "Emulation.setDeviceMetricsOverride") {
          restoreOverrideDone = true;
          return Promise.resolve({});
        }
        if (method === "Network.enable" && crashAfterViewport) {
          activePage.crashed = true;
          return Promise.resolve({});
        }
        return Promise.resolve({});
      },
    } as unknown as Browser;

    const attaching = page.attach(browser);
    await framesSent.promise;
    expect(sent).toContain("Page.getFrameTree");
    expect(sent).toContain("Page.getLayoutMetrics");
    framesGate.resolve({ frameTree: { frame: { id: "F1", url: "https://example.test/", loaderId: "L1" } } });
    await attaching;
    expect(page.sessionId).toBe("S1");
    expect(page.needsEnable).toBe(false);

    page.overrides.set("Emulation.setDeviceMetricsOverride", { width: 800, height: 600, deviceScaleFactor: 1, mobile: false });
    await page.attach(browser);
    expect(restoreOverrideDone).toBe(true);
    expect(layoutDuringRestore).toBe(false);
    expect(page.sessionId).toBe("S2");

    failViewport = true;
    const freshRejectPage = new Page(state, "T3");
    activePage = freshRejectPage;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      await expect(freshRejectPage.attach(browser)).rejects.toBeInstanceOf(ConnectionLost);
      await new Promise((r) => setTimeout(r, 10));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }

    failViewport = false;
    crashAfterViewport = true;
    const freshCrashPage = new Page(state, "T4");
    activePage = freshCrashPage;
    await expect(freshCrashPage.attach(browser, { network: true })).rejects.toMatchObject({ code: "tab_crashed" });
    expect(freshCrashPage.needsEnable).toBe(true);
  });

  test("openReader passes network and awake options and throws tab_crashed if page crashes during attach", async () => {
    const calls: string[] = [];
    let crashOnProbe = false;
    let createdPage: Page | null = null;
    const browser = {
      alive: true,
      send: async (method: string) => {
        calls.push(method);
        if (method === "Target.createTarget") return { targetId: "T-READ" };
        if (method === "Target.attachToTarget") return { sessionId: "S-READ" };
        if (method === "Inspector.enable") {
          if (crashOnProbe && createdPage) createdPage.crashed = true;
          return {};
        }
        if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "F1", url: "about:blank", loaderId: "L1" } } };
        if (method === "Page.getLayoutMetrics") return { cssVisualViewport: { clientWidth: 1200, clientHeight: 800 } };
        return {};
      },
    } as unknown as Browser;
    const state = {
      browser,
      connected: true,
      instance: "ws://127.0.0.1:9222",
      endpoint: { explicit: true },
      registry: {
        reserveTemporary: () => "slot-1",
        commitTemporary: () => {},
        releaseTemporary: () => {},
        noteTemporary: () => {},
      },
      mustClose: new Set(),
      mustCloseTask: null,
      opened: new Set(),
      sessions: new Map(),
      endedSessions: new Set(),
      targetInfos: new Map(),
      pages: new Map(),
      listeners: [],
      noteUsed: () => {},
    } as unknown as State;
    const origSet = state.pages.set.bind(state.pages);
    state.pages.set = (key: string, value: Page) => {
      createdPage = value;
      return origSet(key, value);
    };
    const ctx = new Ctx(state, {}, process.cwd(), {}, null, "read");
    const opened: string[] = [];
    const reader = await openReader(ctx, opened);
    expect(reader.networkOn).toBe(true);
    expect(reader.awake).toBe(true);
    expect(calls).toContain("Network.enable");
    expect(calls).toContain("Emulation.setFocusEmulationEnabled");

    crashOnProbe = true;
    await expect(openReader(ctx, opened)).rejects.toMatchObject({ code: "tab_crashed" });
  });
});
