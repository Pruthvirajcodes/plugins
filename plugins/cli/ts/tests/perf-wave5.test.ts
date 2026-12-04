import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { hasHelpFlag, splitGlobals as splitCliGlobals } from "../src/browse/args.ts";
import { splitGlobals as splitBatchGlobals } from "../src/browse/commands/batch.ts";
import { cmdGet } from "../src/browse/commands/read.ts";
import { cmdWait } from "../src/browse/commands/wait.ts";
import { BrowseError, StaleRef, Usage } from "../src/browse/daemon-errors.ts";
import { cmdScreenshot } from "../src/browse/media/commands.ts";
import { pairedCapture } from "../src/browse/media/paired.ts";
import { encodePng, Image } from "../src/browse/media/png.ts";
import { take } from "../src/browse/snapshot/take.ts";
import { Element, type Page } from "../src/browse/state/page.ts";
import type { Ref } from "../src/browse/state/refs.ts";
import { hasDocumentSecrets, markSecret, SECRET_FIELDS_PER_DOCUMENT } from "../src/browse/state/secrets.ts";
import { State } from "../src/browse/state/state.ts";
import { cleanup, rig } from "./m3/capture-helpers.ts";

const TS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PRELUDE_PATH = path.join(TS_DIR, "src", "browse", "script", "prelude.js.txt");

afterEach(cleanup);

function png(width: number, height: number): Uint8Array {
  return encodePng(new Image(width, height, new Uint8Array(width * height * 4).fill(240)));
}

function makePreludeHost(handler: (req: Record<string, unknown>) => Record<string, unknown>) {
  const sent: Record<string, unknown>[] = [];
  let inbound: ((kind: string, first: unknown, second?: unknown) => void) | null = null;
  const ctx = vm.createContext({
    console,
    URL,
    RegExp,
    Error,
    TypeError,
    RangeError,
    Map,
    Set,
    WeakMap,
    WeakSet,
    Promise,
    JSON,
    Object,
    Array,
    Number,
    String,
    Boolean,
    Math,
    Date,
    Reflect,
    Symbol,
    queueMicrotask,
  });
  const factory = vm.runInContext(fs.readFileSync(PRELUDE_PATH, "utf8"), ctx) as (
    bridge: (kind: string, payload: string) => string | undefined,
    configText: string,
  ) => (kind: string, first: unknown, second?: unknown) => void;
  const bridge = (kind: string, payload: string): string | undefined => {
    if (kind === "request") {
      const req = JSON.parse(payload) as Record<string, unknown>;
      sent.push(req);
      const reply = handler(req);
      queueMicrotask(() => {
        inbound?.("reply", req["id"], JSON.stringify(reply));
      });
    }
    return undefined;
  };
  inbound = factory(
    bridge,
    JSON.stringify({
      source: "test.js",
      readBatch: 10,
      stateLimit: 65536,
      argsLimit: 1048576,
      repl: false,
      state: "{}",
      args: {},
    }),
  );
  return {
    page: (ctx as Record<string, unknown>)["page"] as Record<string, (...args: unknown[]) => Promise<unknown>>,
    sent,
  };
}

describe("Wave 5 parallel snapshot linkAll", () => {
  test("resolves links across multiple frames concurrently without cross-frame collisions", async () => {
    let active = 0;
    let maxActive = 0;
    const resolvedCalls: string[] = [];
    const frames = new Map([
      ["F1", { id: "F1", parent: null, url: "https://example.com/", loader: "L1", origin: "https://example.com" }],
      ["F2", { id: "F2", parent: "F1", url: "https://sub.example.com/", loader: "L2", origin: "https://sub.example.com" }],
    ]);
    const page = {
      targetId: "T1",
      mainFrame: "F1",
      frames,
      frameSessions: new Map<string, string>(),
      oopifs: new Map(),
      session: null,
      url: "https://example.com/",
      title: "Home",
      loader: (f: string | null) => (f === "F2" ? "L2" : "L1"),
      sessionFor: () => null,
      refreshFrames: async () => {},
      frameTreeSettled: true,
      elementsFrom: async () => [],
      send: async (method: string, params: Record<string, unknown>) => {
        if (method === "DOM.describeNode" && Number(params["backendNodeId"]) === 11) {
          return { node: { frameId: "F2" } };
        }
        if (method === "Accessibility.getFullAXTree") {
          const fid = String(params["frameId"]);
          if (fid === "F1") {
            return {
              nodes: [
                { nodeId: "1", role: { value: "RootWebArea" }, name: { value: "Home" }, childIds: ["2", "3"], backendDOMNodeId: 1 },
                { nodeId: "2", parentId: "1", role: { value: "link" }, name: { value: "Main Link" }, childIds: [], backendDOMNodeId: 10 },
                { nodeId: "3", parentId: "1", role: { value: "Iframe" }, name: { value: "Sub" }, childIds: [], backendDOMNodeId: 11 },
              ],
            };
          }
          return {
            nodes: [
              { nodeId: "1", role: { value: "RootWebArea" }, name: { value: "Sub" }, childIds: ["2"], backendDOMNodeId: 2 },
              { nodeId: "2", parentId: "1", role: { value: "link" }, name: { value: "Frame Link" }, childIds: [], backendDOMNodeId: 10 },
            ],
          };
        }
        return {};
      },
      resolveBackend: async (backend: number, frame: string) => {
        resolvedCalls.push(`${frame}:${backend}`);
        active += 1;
        if (active > maxActive) maxActive = active;
        await Bun.sleep(frame === "F1" ? 30 : 5);
        active -= 1;
        return new Element(frame, `obj-${frame}-${backend}`, backend, "link");
      },
      call: async (fn: string, args: unknown[]) => {
        if (fn === "(el) => el.href || null") {
          const el = args[0] as Element;
          return el.frame === "F1" ? "https://example.com/a" : "https://sub.example.com/b";
        }
        return { known: [], hints: [], fresh: 0, title: "Home" };
      },
    } as unknown as Page;
    const state = new State({} as never, {} as never);
    const [text] = await take(state, page, { urls: true, interactive: true });
    expect(maxActive).toBeGreaterThanOrEqual(2);
    expect([...new Set(resolvedCalls)].sort()).toEqual(["F1:10", "F2:10"]);
    expect(text).toContain("https://example.com/a");
    expect(text).toContain("https://sub.example.com/b");
  });
});

describe("Wave 5 pipelined screenshot marks and paired capture", () => {
  test("framedScreenshot with --marks calls Page.getLayoutMetrics once, while --full re-measures growing pages", async () => {
    const ax = [
      { nodeId: "1", role: { value: "RootWebArea" }, name: { value: "App" }, childIds: ["2"], backendDOMNodeId: 1 },
      { nodeId: "2", parentId: "1", role: { value: "button" }, name: { value: "Save" }, childIds: [], backendDOMNodeId: 10 },
    ];
    const image = png(400, 300);
    let contentHeight = 100;
    let buttonY = 100;
    const { browser, ctx } = rig((method, params) => {
      if (method === "Page.captureScreenshot") return { data: Buffer.from(image).toString("base64") };
      if (method === "Page.getLayoutMetrics") {
        return {
          cssContentSize: { width: 800, height: contentHeight },
          cssVisualViewport: { clientWidth: 800, clientHeight: 600, pageX: 0, pageY: 0 },
          visualViewport: { clientWidth: 800 },
        };
      }
      if (method === "Accessibility.getFullAXTree") {
        contentHeight = 200;
        return { nodes: ax };
      }
      if (method === "DOM.getContentQuads" && Number(params["backendNodeId"]) === 10) {
        if (buttonY === 150) contentHeight = 400;
        return { quads: [[100, buttonY, 200, buttonY, 200, buttonY + 40, 100, buttonY + 40]] };
      }
      return undefined;
    });
    await ctx.state.page();
    browser.sent.length = 0;
    const result = await cmdScreenshot(ctx, ["marked.png", "--marks", "--scale", "0.5"]);
    expect(browser.sent.filter((entry) => entry.method === "Page.getLayoutMetrics").length).toBe(1);
    const data = result.data as Record<string, unknown>;
    expect(Array.isArray(data["marks"])).toBe(true);
    expect((data["marks"] as unknown[]).length).toBe(1);

    contentHeight = 100;
    buttonY = 150;
    browser.sent.length = 0;
    const fullResult = await cmdScreenshot(ctx, ["full-marked.png", "--full", "--marks", "--scale", "0.5"]);
    expect(browser.sent.filter((entry) => entry.method === "Page.getLayoutMetrics").length).toBe(2);
    const capture = browser.sent.find((entry) => entry.method === "Page.captureScreenshot");
    expect((capture?.params["clip"] as Record<string, unknown>)["height"]).toBe(200);
    const fullData = fullResult.data as Record<string, unknown>;
    expect((fullData["marks"] as unknown[]).length).toBe(1);
    expect((fullData["region"] as Record<string, unknown>)["height"]).toBe(200);
  });

  test("pairedCapture overlaps quads and layout metrics before capturePng", async () => {
    let inFlight = 0;
    let peakBeforeShot = 0;
    let captureStartedAfterQuads = false;
    let quadsDone = false;
    const image = png(800, 600);
    const page = {
      targetId: "T1",
      mainFrame: "F1",
      frameSessions: new Map<string, string>(),
      oopifs: new Map(),
      session: null,
      loader: () => "L1",
      sessionFor: () => null,
      call: async () => true,
      send: async (method: string) => {
        if (method === "DOM.getContentQuads" || method === "Page.getLayoutMetrics") {
          inFlight += 1;
          if (inFlight > peakBeforeShot) peakBeforeShot = inFlight;
          await Bun.sleep(20);
          inFlight -= 1;
          if (method === "DOM.getContentQuads") quadsDone = true;
        }
        if (method === "DOM.getContentQuads") return { quads: [[10, 20, 110, 20, 110, 60, 10, 60]] };
        if (method === "Page.getLayoutMetrics") return { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } };
        if (method === "Page.captureScreenshot") {
          captureStartedAfterQuads = quadsDone;
          return { data: Buffer.from(image).toString("base64") };
        }
        return {};
      },
    } as unknown as Page;
    const ref: Ref = { id: "e1", role: "button", name: "Go", backend: 42, frame: "F1", target: "T1", loader: "L1", instance: "", generation: 0, unique: true, context: [] };
    const paired = await pairedCapture(page, async () => ({ refs: [ref] }));
    expect(peakBeforeShot).toBeGreaterThanOrEqual(2);
    expect(captureStartedAfterQuads).toBe(true);
    expect(paired.stable).toBe(true);
    expect(paired.boxes).toEqual([{ ref: "e1", role: "button", name: "Go", x: 10, y: 20, width: 100, height: 40 }]);
  });
});

describe("Wave 5 bulk get attrs, values, boxes", () => {
  test("get attrs returns all attributes in one call and supports -s flag", async () => {
    const calls: string[] = [];
    const state = new State({} as never, {} as never);
    const page = {
      targetId: "T1",
      mainFrame: "F1",
      frames: new Map([["F1", { id: "F1", parent: null, url: "https://example.com", loader: "L1", origin: "https://example.com" }]]),
      loader: () => "L1",
      call: async (fn: string, args: unknown[]) => {
        calls.push(fn);
        expect(args).toEqual(["a.nav", "href"]);
        return ["/home", null, "/about"];
      },
    } as unknown as Page;
    state.page = async () => page;
    const ctx = { state } as never;
    const res = await cmdGet(ctx, ["attrs", "a.nav", "href"]);
    expect(calls.length).toBe(1);
    expect(res.data).toEqual({ attrs: ["/home", null, "/about"], attribute: "href", selector: "a.nav" });
    expect(res.text).toBe("/home\n\n/about");
    const withFlag = await cmdGet(ctx, ["attrs", "-s", "a.nav", "href"]);
    expect(withFlag.data).toEqual({ attrs: ["/home", null, "/about"], attribute: "href", selector: "a.nav" });
  });

  test("concurrent get values with latched secrets bind values to their own element handles and fail closed on backend 0", async () => {
    const state = new State({} as never, {} as never);
    const valuesByHandle: Record<string, string> = {
      "obj-otp": "hunter2",
      "obj-name": "alice",
      "obj-unknown": "mystery",
    };
    const page = {
      targetId: "T1",
      mainFrame: "F1",
      frames: new Map([["F1", { id: "F1", parent: null, url: "https://example.com", loader: "L1", origin: "https://example.com" }]]),
      loader: () => "L1",
      call: async (fn: string, args: unknown[]) => {
        if (fn.startsWith("(s) => ardiaBrowse.queryAll")) {
          return { objectId: `arr:${String(args[0])}` };
        }
        const els = args as Element[];
        if (els[0]?.objectId === "obj-otp") await Bun.sleep(20);
        return els.map((el) => valuesByHandle[el.objectId] ?? null);
      },
      elementsFrom: async (remote: unknown) => {
        const oid = (remote as { objectId: string }).objectId;
        if (oid === "arr:.otp") return [new Element("F1", "obj-otp", 202, "field"), new Element("F1", "obj-unknown", Number.NaN, "field")];
        return [new Element("F1", "obj-name", 101, "field")];
      },
    } as unknown as Page;
    state.page = async () => page;
    markSecret(state, page, "F1", "L1", 202);
    expect(hasDocumentSecrets(state, page, "F1", "L1")).toBe(true);
    const [otpRes, nameRes] = await Promise.all([cmdGet({ state } as never, ["values", ".otp"]), cmdGet({ state } as never, ["values", ".name"])]);
    expect(otpRes.data).toEqual({ values: ["•••••••", "•••••••"], selector: ".otp" });
    expect(nameRes.data).toEqual({ values: ["alice"], selector: ".name" });
  });

  test("get values masks all fields when document secret set is saturated", async () => {
    const state = new State({} as never, {} as never);
    const page = {
      targetId: "T1",
      mainFrame: "F1",
      frames: new Map([["F1", { id: "F1", parent: null, url: "https://example.com", loader: "L1", origin: "https://example.com" }]]),
      loader: () => "L1",
      call: async (fn: string) => {
        if (fn.startsWith("(s) => ardiaBrowse.queryAll")) return { objectId: "arr" };
        return ["secret-text"];
      },
      elementsFrom: async () => [new Element("F1", "obj-1", 99999, "field")],
    } as unknown as Page;
    state.page = async () => page;
    for (let i = 1; i <= SECRET_FIELDS_PER_DOCUMENT + 1; i += 1) markSecret(state, page, "F1", "L1", i);
    const res = await cmdGet({ state } as never, ["values", "input"]);
    expect(res.data).toEqual({ values: ["•••••••••••"], selector: "input" });
  });

  test("get boxes offsets rects by iframe offset in parallel", async () => {
    const state = new State({} as never, {} as never);
    state.frames.set("T1", "F2");
    const page = {
      targetId: "T1",
      mainFrame: "F1",
      frames: new Map([
        ["F1", { id: "F1", parent: null, url: "https://example.com", loader: "L1", origin: "https://example.com" }],
        ["F2", { id: "F2", parent: "F1", url: "https://example.com/sub", loader: "L2", origin: "https://example.com" }],
      ]),
      frameSessions: new Map<string, string>(),
      oopifs: new Map(),
      session: null,
      loader: () => "L2",
      sessionFor: () => null,
      send: async (method: string) => {
        if (method === "DOM.getFrameOwner") return { backendNodeId: 50 };
        if (method === "DOM.getContentQuads") return { quads: [[100, 200, 500, 200, 500, 600, 100, 600]] };
        return {};
      },
      call: async () => [
        { x: 10, y: 20, width: 30, height: 40 },
        { x: 50, y: 60, width: 70, height: 80 },
      ],
    } as unknown as Page;
    state.page = async () => page;
    const res = await cmdGet({ state } as never, ["boxes", ".card"]);
    expect(res.data).toEqual({
      boxes: [
        { x: 110, y: 220, width: 30, height: 40 },
        { x: 150, y: 260, width: 70, height: 80 },
      ],
      selector: ".card",
    });
  });

  test("get attrs/values/boxes resolve @ref locators and propagate StaleRef", async () => {
    const state = new State({} as never, {} as never);
    const el = new Element("F1", "obj-1", 77, "@e1");
    const page = {
      targetId: "T1",
      mainFrame: "F1",
      frames: new Map([["F1", { id: "F1", parent: null, url: "https://example.com", loader: "L1", origin: "https://example.com" }]]),
      frameSessions: new Map<string, string>(),
      oopifs: new Map(),
      session: null,
      loader: () => "L1",
      sessionFor: () => null,
      call: async (fn: string) => {
        if (fn === "(el, n) => el.getAttribute(n)") return "https://example.com/x";
        if (fn === "(el) => ardiaBrowse.rect(el)") return { x: 5, y: 6, width: 7, height: 8 };
        return "top-secret";
      },
    } as unknown as Page;
    state.page = async () => page;
    state.resolveRef = async (refId: string) => {
      if (refId === "e9") throw new StaleRef("e9", "gone");
      return [page, el];
    };
    markSecret(state, page, "F1", "L1", 77);
    const a = await cmdGet({ state } as never, ["attrs", "@e1", "href"]);
    expect(a.data).toEqual({ attrs: ["https://example.com/x"], attribute: "href", selector: "@e1" });
    const v = await cmdGet({ state } as never, ["values", "@e1"]);
    expect(v.data).toEqual({ values: ["••••••••••"], selector: "@e1" });
    const b = await cmdGet({ state } as never, ["boxes", "@e1"]);
    expect(b.data).toEqual({ boxes: [{ x: 5, y: 6, width: 7, height: 8 }], selector: "@e1" });
    await expect(cmdGet({ state } as never, ["attrs", "@e9", "href"])).rejects.toBeInstanceOf(StaleRef);
    await expect(cmdGet({ state } as never, ["values", "@e9"])).rejects.toBeInstanceOf(StaleRef);
    await expect(cmdGet({ state } as never, ["boxes", "@e9"])).rejects.toBeInstanceOf(StaleRef);
  });
});

describe("Wave 5 selector wait --text and --regex", () => {
  test("wait <selector> --text/--regex runs in-page, preserves sticky y, recovers from document_changed, validates flags, and propagates StaleRef", async () => {
    const state = new State({} as never, {} as never);
    let step = 0;
    const page = {
      targetId: "T1",
      mainFrame: "F1",
      frames: new Map([["F1", { id: "F1", parent: null, url: "https://example.com", loader: "L1", origin: "https://example.com" }]]),
      loader: () => "L1",
      call: async (fn: string, args: unknown[]) => {
        step += 1;
        if (step === 1) throw new BrowseError("document changed", null, "document_changed");
        if (fn.includes("document.body")) {
          const re = new RegExp(String(args[0]), String(args[1]));
          re.lastIndex = 0;
          const hit = re.exec("prefix Ready 42 suffix");
          return hit ? { text: hit[0] } : null;
        }
        const text = step === 2 ? "Loading..." : "Status: Ready 42";
        if (fn.includes("new RegExp")) {
          const re = new RegExp(String(args[1]), String(args[2]));
          re.lastIndex = 0;
          return { matched: re.test(text), text };
        }
        const wanted = String(args[1]);
        const exact = Boolean(args[2]);
        return { matched: exact ? text === wanted : text.includes(wanted), text };
      },
    } as unknown as Page;
    state.page = async () => page;
    state.locate = async (sel: string) => {
      if (sel === "@e9") throw new StaleRef("e9", "gone");
      if (sel === "@e8") throw new BrowseError("ref from earlier page", null, "vocab_superseded");
      throw new BrowseError("not found", null, "not_found");
    };

    const sub = await cmdWait({ state, timeout: 2 } as never, ["--text=Ready", "--", "#status"]);
    expect(sub.text).toBe("Status: Ready 42");
    expect(step).toBe(3);

    const reg = await cmdWait({ state, timeout: 2 } as never, ["--regex=ready\\s+\\d+", "--flags=ig", "--", "#status"]);
    expect(reg.text).toBe("Status: Ready 42");

    await expect(cmdWait({ state, timeout: 0.15 } as never, ["--regex=Ready", "--flags=y", "--", "#status"])).rejects.toThrow("Timed out");
    await expect(cmdWait({ state, timeout: 0.15 } as never, ["--text=Ready", "--exact", "--", "#status"])).rejects.toThrow("Timed out");
    await expect(cmdWait({ state, timeout: 1 } as never, ["--regex=[unclosed", "--", "#status"])).rejects.toBeInstanceOf(Usage);
    await expect(cmdWait({ state, timeout: 1 } as never, ["--regex=Ready", "--flags=gg", "--", "#status"])).rejects.toBeInstanceOf(Usage);
    await expect(cmdWait({ state, timeout: 1 } as never, ["--text=a", "--regex=b", "--", "#status"])).rejects.toBeInstanceOf(Usage);
    await expect(cmdWait({ state, timeout: 1 } as never, ["--flags=i", "--text=a"])).rejects.toBeInstanceOf(Usage);
    await expect(cmdWait({ state, timeout: 1 } as never, ["--exact", "--regex=a"])).rejects.toBeInstanceOf(Usage);
    await expect(cmdWait({ state, timeout: 1 } as never, ["--text=Ready", "@e9"])).rejects.toBeInstanceOf(StaleRef);
    await expect(cmdWait({ state, timeout: 1 } as never, ["--text=Ready", "@e8"])).rejects.toThrow("ref from earlier page");

    step = 0;
    const bodyReg = await cmdWait({ state, timeout: 2 } as never, ["--regex=Ready\\s+\\d+"]);
    expect(bodyReg.text).toBe("Ready 42");
    expect(step).toBe(2);
  });

  test("splitGlobals and hasHelpFlag preserve flag-like operands of wait --regex and --text", () => {
    const cli = splitCliGlobals(["wait", "--regex", "--json", "--", "#status"]);
    expect(cli.found.flag("json")).toBeUndefined();
    expect(cli.rest).toEqual(["wait", "--regex", "--json", "--", "#status"]);
    const [batchFlags, batchRest] = splitBatchGlobals(["wait", "--regex", "--json", "--", "#status"]);
    expect(batchFlags.has("json")).toBe(false);
    expect(batchRest).toEqual(["wait", "--regex", "--json", "--", "#status"]);
    expect(hasHelpFlag(["wait", "--regex", "--help", "--", "#status"])).toBe(false);
    expect(hasHelpFlag(["wait", "--text", "--help", "#status"])).toBe(false);
    expect(hasHelpFlag(["wait", "--text", "-h", "#status"])).toBe(false);
    expect(hasHelpFlag(["wait", "--regex", "foo", "--help"])).toBe(true);
    expect(hasHelpFlag(["wait", "--help"])).toBe(true);
  });
});

describe("Wave 5 prelude batched select, bulk getters, and waitForText", () => {
  test("page.select batches multiple { index } entries into a single $eval call", async () => {
    const { page, sent } = makePreludeHost((req) => {
      if (req["op"] === "$eval") {
        expect(req["args"]).toEqual([[0, 2]]);
        return { ok: true, data: { result: ["alpha", "gamma"] } };
      }
      if (req["op"] === "call") {
        expect(req["argv"]).toEqual(["select", "#multi", "alpha", "beta", "gamma"]);
        return { ok: true, text: "Selected" };
      }
      return { ok: false, error: "unexpected" };
    });
    await page["select"]!("#multi", [{ index: 0 }, "beta", { index: 2 }]);
    expect(sent.filter((r) => r["op"] === "$eval").length).toBe(1);
    expect(sent.filter((r) => r["op"] === "call").length).toBe(1);
  });

  test("page.select throws RangeError on out-of-range index", async () => {
    const { page } = makePreludeHost(() => ({ ok: true, data: { result: ["alpha", null] } }));
    await expect(page["select"]!("#multi", [{ index: 0 }, { index: 9 }])).rejects.toThrow("Option index 9 out of range");
  });

  test("locator and page bulk getters send single get attrs/values/boxes commands, expose allAttributes, and never fall back to unmasked get value", async () => {
    const { page, sent } = makePreludeHost((req) => {
      const argv = req["argv"] as string[];
      if (argv[0] === "get" && argv[1] === "attrs") return { ok: true, data: { attrs: ["a", "b"] } };
      if (argv[0] === "get" && argv[1] === "values") return { ok: true, data: { values: ["1", "2"] } };
      if (argv[0] === "get" && argv[1] === "boxes") return { ok: true, data: { boxes: [{ x: 1, y: 2, width: 3, height: 4 }] } };
      return { ok: false, error: "unexpected" };
    });
    expect(await page["allAttrs"]!(".item", "data-id")).toEqual(["a", "b"]);
    expect(await page["allAttributes"]!(".item", "data-id")).toEqual(["a", "b"]);
    expect(await page["allValues"]!("input")).toEqual(["1", "2"]);
    expect(await page["allBoxes"]!(".card")).toEqual([{ x: 1, y: 2, width: 3, height: 4 }]);
    expect(sent.length).toBe(4);
    expect(sent[0]?.["argv"]).toEqual(["get", "attrs", ".item", "data-id"]);
    expect(sent[2]?.["argv"]).toEqual(["get", "values", "input"]);
    expect(sent[3]?.["argv"]).toEqual(["get", "boxes", ".card"]);

    const failHost = makePreludeHost(() => ({ ok: false, code: "usage", error: "Unknown get subcommand: values" }));
    await expect(failHost.page["allValues"]!("input")).rejects.toThrow("Unknown get subcommand: values");
    expect(failHost.sent.length).toBe(1);
  });

  test("page.box and page.boundingBox unpack direct get box data", async () => {
    const { page } = makePreludeHost(() => ({ ok: true, data: { x: 10, y: 20, width: 30, height: 40 } }));
    expect(await page["box"]!(".card")).toEqual({ x: 10, y: 20, width: 30, height: 40 });
    expect(await page["boundingBox"]!(".card")).toEqual({ x: 10, y: 20, width: 30, height: 40 });
  });

  test("page.waitForText formats string, exact, regex preserving flags, and rejects bad types", async () => {
    const { page, sent } = makePreludeHost(() => ({ ok: true, text: "Done 42" }));
    expect(await page["waitForText"]!("#status", "Done", { exact: true, timeout: 2500 })).toBe("Done 42");
    expect(await page["waitForText"]!("#status", /done\s+\d+/iy)).toBe("Done 42");
    expect(sent[0]?.["argv"]).toEqual(["wait", "--text=Done", "--exact", "--timeout", "2500", "#status"]);
    expect(sent[1]?.["argv"]).toEqual(["wait", "--regex=done\\s+\\d+", "--flags=iy", "#status"]);
    expect(() => page["waitForText"]!("#status", 123)).toThrow("waitForText() takes a string or RegExp");
  });
});
