import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { deflateSync, inflateSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { Cancelled, withSignal } from "../src/browse/cdp/cancel.ts";
import { fillBatchField } from "../src/browse/act/fields.ts";
import { NetworkWatch, REACTION_QUIET, REACTION_WINDOW, settleReaction, watchReaction } from "../src/browse/changes/observe.ts";
import { REACTION_STATE, UNWATCH_REACTION, WATCH_REACTION } from "../src/browse/changes/noise.ts";
import { BrowseError, OutcomeUnknown } from "../src/browse/daemon-errors.ts";
import { drawAnnotations } from "../src/browse/media/draw.ts";
import { comparePixels, crc32, decodePng, encodePng, Image, PngCorrupt } from "../src/browse/media/png.ts";
import { begin } from "../src/browse/metrics.ts";
import { Element, type Page } from "../src/browse/state/page.ts";
import { Input } from "../src/browse/input/input.ts";
import { isSecret } from "../src/browse/state/secrets.ts";
import { State } from "../src/browse/state/state.ts";
import { loadLibc, NativePngRefused, pngCompareNative, pngPackRgbaNative, pngUnfilterNative } from "../src/libc.ts";

const TS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BUILT_LIBC = path.join(TS_DIR, "dist", "ardia-libc.so");

function makeChunk(kind: string, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + body.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, body.length);
  for (let i = 0; i < 4; i += 1) out[4 + i] = kind.charCodeAt(i);
  out.set(body, 8);
  view.setUint32(8 + body.length, crc32(out.subarray(4, 8 + body.length)));
  return out;
}

function paethRef(a: number, b: number, c: number): number {
  let pa = b - c;
  let pb = a - c;
  let pc = pa + pb;
  if (pa < 0) pa = -pa;
  if (pb < 0) pb = -pb;
  if (pc < 0) pc = -pc;
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function encodeFilteredPng(width: number, height: number, channels: 3 | 4, rawPixels: Uint8Array, filters: readonly number[]): Uint8Array {
  const stride = width * channels;
  const rows = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const kind = filters[y % filters.length] ?? 0;
    const rowOut = y * (stride + 1);
    rows[rowOut] = kind;
    for (let x = 0; x < stride; x += 1) {
      const cur = rawPixels[y * stride + x] ?? 0;
      const a = x >= channels ? (rawPixels[y * stride + x - channels] ?? 0) : 0;
      const b = y > 0 ? (rawPixels[(y - 1) * stride + x] ?? 0) : 0;
      const c = x >= channels && y > 0 ? (rawPixels[(y - 1) * stride + x - channels] ?? 0) : 0;
      let pred = 0;
      if (kind === 1) pred = a;
      else if (kind === 2) pred = b;
      else if (kind === 3) pred = (a + b) >> 1;
      else if (kind === 4) pred = paethRef(a, b, c);
      rows[rowOut + 1 + x] = (cur - pred) & 255;
    }
  }
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = channels === 4 ? 6 : 2;
  const sig = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([sig, makeChunk("IHDR", ihdr), makeChunk("IDAT", deflateSync(rows, { level: 1 })), makeChunk("IEND", new Uint8Array(0))]);
}

function jsCompareReference(a: Image, b: Image, threshold: number): { changed: number; pixels: Uint8Array } {
  const limit = (threshold * 441.67) ** 2;
  const out = new Uint8Array(a.width * a.height * 4);
  const out32 = new Uint32Array(out.buffer);
  let changed = 0;
  for (let p = 0, i = 0; p < a.width * a.height; p += 1, i += 4) {
    const r = b.pixels[i] as number;
    const g = b.pixels[i + 1] as number;
    const bl = b.pixels[i + 2] as number;
    const dr = (a.pixels[i] as number) - r;
    const dg = (a.pixels[i + 1] as number) - g;
    const db = (a.pixels[i + 2] as number) - bl;
    if (dr * dr + dg * dg + db * db > limit) {
      changed += 1;
      out32[p] = 0xff0000ff;
    } else {
      const light = 255 - ((255 - Math.floor((r + g + bl) / 3)) >> 2);
      out32[p] = (light | (light << 8) | (light << 16) | 0xff000000) >>> 0;
    }
  }
  return { changed, pixels: out };
}

describe("Wave 4 native C PNG engine", () => {
  loadLibc(BUILT_LIBC);

  test("unfilters all 5 PNG filter types + unknown filter across RGB and RGBA and odd widths", () => {
    for (const channels of [3, 4] as const) {
      for (const [width, height] of [
        [1, 1],
        [3, 5],
        [17, 13],
        [64, 37],
      ] as const) {
        const rawPixels = new Uint8Array(width * height * channels);
        let seed = width * 997 + height * 31 + channels;
        for (let i = 0; i < rawPixels.length; i += 1) {
          seed = (seed * 1664525 + 1013904223) >>> 0;
          rawPixels[i] = (seed >>> 24) & 255;
        }
        const png = encodeFilteredPng(width, height, channels, rawPixels, [0, 1, 2, 3, 4, 9]);
        const decoded = decodePng(png);
        expect(decoded.width).toBe(width);
        expect(decoded.height).toBe(height);
        for (let p = 0; p < width * height; p += 1) {
          expect(decoded.pixels[p * 4]).toBe(rawPixels[p * channels]);
          expect(decoded.pixels[p * 4 + 1]).toBe(rawPixels[p * channels + 1]);
          expect(decoded.pixels[p * 4 + 2]).toBe(rawPixels[p * channels + 2]);
          expect(decoded.pixels[p * 4 + 3]).toBe(channels === 4 ? rawPixels[p * 4 + 3] : 255);
        }
      }
    }
  });

  test("rejects truncated data, huge zero-width heights, and oversized IHDR dims cleanly", () => {
    expect(() => pngUnfilterNative(new Uint8Array(5), 4, 4, 4)).toThrow(NativePngRefused);
    expect(() => pngPackRgbaNative(new Uint8Array(4), 4, 4)).toThrow(NativePngRefused);
    expect(() => pngPackRgbaNative(new Uint8Array(0), 0, 300_000_000)).toThrow(NativePngRefused);
    expect(() => pngUnfilterNative(new Uint8Array(0), 0x80000000, 1, 4)).toThrow(NativePngRefused);
    expect(() => pngCompareNative(new Uint8Array(4), new Uint8Array(4), 4, 4, 1)).toThrow(NativePngRefused);

    const sig = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const ihdr = new Uint8Array(13);
    const view = new DataView(ihdr.buffer);
    view.setUint32(0, 4);
    view.setUint32(4, 4);
    ihdr[8] = 8;
    ihdr[9] = 6;
    const truncated = Buffer.concat([sig, makeChunk("IHDR", ihdr), makeChunk("IDAT", deflateSync(new Uint8Array(10))), makeChunk("IEND", new Uint8Array(0))]);
    expect(() => decodePng(truncated)).toThrow(PngCorrupt);

    const hugeIhdr = new Uint8Array(13);
    const hugeView = new DataView(hugeIhdr.buffer);
    hugeView.setUint32(0, 0x80000000);
    hugeView.setUint32(4, 1);
    hugeIhdr[8] = 8;
    hugeIhdr[9] = 6;
    const crafted = Buffer.concat([sig, makeChunk("IHDR", hugeIhdr), makeChunk("IDAT", deflateSync(new Uint8Array(10))), makeChunk("IEND", new Uint8Array(0))]);
    expect(() => decodePng(crafted)).toThrow(PngCorrupt);
  });

  test("encodePng keeps exact filter-0 inflated scanlines and drawAnnotations clips cleanly", () => {
    const width = 23;
    const height = 19;
    const pixels = new Uint8Array(width * height * 4).fill(180);
    const png = encodePng(new Image(width, height, pixels));
    const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
    let offset = 8;
    const idat: Uint8Array[] = [];
    while (offset < png.length) {
      const length = view.getUint32(offset);
      const kind = String.fromCharCode(...png.subarray(offset + 4, offset + 8));
      if (kind === "IDAT") idat.push(png.subarray(offset + 8, offset + 8 + length));
      offset += 12 + length;
    }
    const inflated = inflateSync(Buffer.concat(idat));
    expect(inflated.length).toBe((width * 4 + 1) * height);
    for (let y = 0; y < height; y += 1) expect(inflated[y * (width * 4 + 1)]).toBe(0);
    const annotated = drawAnnotations(png, [{ number: 42, box: { x: 2, y: 2, width: 15, height: 10 } }], { clientWidth: width }, null);
    const roundtrip = decodePng(annotated);
    expect(roundtrip.width).toBe(width);
    expect(roundtrip.height).toBe(height);
    expect(roundtrip.pixels[2 * width * 4 + 2 * 4]).toBe(230);
    expect(roundtrip.pixels[2 * width * 4 + 2 * 4 + 1]).toBe(30);
    expect(roundtrip.pixels[2 * width * 4 + 2 * 4 + 2]).toBe(60);
  });

  test("comparePixels native C matches JS reference pixel-for-pixel including non-finite thresholds", () => {
    const width = 31;
    const height = 29;
    const a = new Uint8Array(width * height * 4);
    const b = new Uint8Array(width * height * 4);
    let seed = 42;
    for (let i = 0; i < a.length; i += 4) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      a[i] = (seed >>> 24) & 255;
      a[i + 1] = (seed >>> 16) & 255;
      a[i + 2] = (seed >>> 8) & 255;
      a[i + 3] = 255;
      b[i] = a[i] as number;
      b[i + 1] = a[i + 1] as number;
      b[i + 2] = a[i + 2] as number;
      b[i + 3] = 255;
      if ((i / 4) % 11 === 0) b[i] = ((a[i] as number) + 80) & 255;
    }
    const imgA = new Image(width, height, a);
    const imgB = new Image(width, height, b);
    const got = comparePixels(imgA, imgB, 0.05);
    const ref = jsCompareReference(imgA, imgB, 0.05);
    expect(got.result.diffPixels).toBe(ref.changed);
    expect(got.result.match).toBe(false);
    expect(Buffer.from(got.diff!.pixels).equals(Buffer.from(ref.pixels))).toBe(true);

    for (const threshold of [Number.POSITIVE_INFINITY, Number.NaN, 1e308]) {
      const special = comparePixels(imgA, imgB, threshold);
      const specialRef = jsCompareReference(imgA, imgB, threshold);
      expect(special.result.diffPixels).toBe(specialRef.changed);
      expect(special.result.match).toBe(true);
    }
  });
});

describe("Wave 4 event-driven settle and reaction window safety", () => {
  test("NetworkWatch.settle catches delayed 35ms normal and 18ms fast writes, supports concurrent waiters, and aborts cleanly", async () => {
    const page = { state: { listeners: [] as unknown[] }, networkOn: true, networkWatched: false } as unknown as Page;

    const normal = new NetworkWatch(page);
    await normal.start();
    setTimeout(() => normal.listener(page, "Network.requestWillBeSent", { requestId: "n1", type: "Fetch", request: { url: "https://shop.example/api/normal", method: "POST" } }), 35);
    setTimeout(() => normal.listener(page, "Network.loadingFinished", { requestId: "n1" }), 55);
    const [ok1, ok2] = await Promise.all([normal.settle(), normal.settle()]);
    expect(ok1).toBe(true);
    expect(ok2).toBe(true);
    expect(normal.writes().map((w) => w.url)).toEqual(["https://shop.example/api/normal"]);
    await normal.stop();

    const fast = new NetworkWatch(page);
    await fast.start();
    setTimeout(() => fast.listener(page, "Network.requestWillBeSent", { requestId: "f1", type: "Fetch", request: { url: "https://shop.example/api/fast", method: "POST" } }), 18);
    setTimeout(() => fast.listener(page, "Network.loadingFinished", { requestId: "f1" }), 35);
    expect(await fast.settle(null, true)).toBe(true);
    expect(fast.writes().map((w) => w.url)).toEqual(["https://shop.example/api/fast"]);
    await fast.stop();

    const abortWatch = new NetworkWatch(page);
    await abortWatch.start();
    abortWatch.listener(page, "Network.requestWillBeSent", { requestId: "r2", type: "Fetch", request: { url: "https://shop.example/api/slow", method: "POST" } });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 15);
    await expect(withSignal(ac.signal, () => abortWatch.settle())).rejects.toBeInstanceOf(Cancelled);
    await abortWatch.stop();
  });

  test("settleReaction preserves REACTION_WINDOW for two-phase debounced search reactions", async () => {
    const state = new State({ session: "w4", key: "", browseFd: null, noAutoDialog: false, pinTab: false }, () => Promise.reject(new Error("unused")));
    state.current = "T1";
    const started = performance.now();
    let unwatched = false;
    const page = {
      targetId: "T1",
      mainFrame: "F1",
      networkOn: false,
      network: { fetchesStarted: new Map<string, number>(), fetchesBusyUntil: 0 },
      call: async (expr: string) => {
        if (expr === WATCH_REACTION) return true;
        if (expr === REACTION_STATE) {
          const sinceInput = performance.now() - started;
          const sinceLast = sinceInput >= 350 ? sinceInput - 350 : sinceInput >= 45 ? sinceInput - 45 : null;
          return { sinceInput, sinceLast, busy: false };
        }
        if (expr === UNWATCH_REACTION) {
          unwatched = true;
          return true;
        }
        return null;
      },
    } as unknown as Page;
    const el = new Element("F1", "O1", 10, "#search");
    await watchReaction(state, page, [el, null]);
    const waitedFlag = await begin({ argv: ["click"] }, async (metrics) => {
      await settleReaction(state, "click", ["#go"], "T1");
      return metrics.values.get("waited_for_reaction");
    });
    expect(performance.now() - started).toBeGreaterThanOrEqual(REACTION_WINDOW * 1000 - 15);
    expect(unwatched).toBe(true);
    expect(waitedFlag).toBe(true);
  });
});

describe("Wave 4 fused fillBatchField", () => {
  function makeMockPage(options: {
    hasValue?: boolean;
    holdsFocus?: boolean;
    secret?: boolean;
    dropFocusAfterSelectAll?: boolean;
    dropFocusAfterInsert?: boolean;
    dropFocusOnRequireVisibleCall?: number;
    throwUnknownOnPostFocus?: boolean;
    readbackValue?: string;
    suppressEvents?: boolean;
    chrome?: boolean;
  }) {
    const state = new State({ session: "bf", key: "", browseFd: null, noAutoDialog: false, pinTab: false }, () => Promise.reject(new Error("unused")));
    const dispatched: string[] = [];
    let focused = options.holdsFocus ?? true;
    let value = options.hasValue ? "old" : "";
    let sawMetaA = false;
    let primedExpected: string | null = null;
    let focusCalls = 0;
    let requireVisibleCalls = 0;
    const counts = { activeFrame: false, keydown: 0, keyup: 0, beforeinput: 0, input: 0, mousedown: 0, mouseup: 0, pointerdown: 0, pointerup: 0, click: 0, mousemove: 0, wheel: 0, dragstart: 0, dragend: 0, drop: 0 };
    const page = {
      state,
      targetId: "T1",
      mainFrame: "F1",
      frames: new Map([["F1", { id: "F1", loader: "L1", url: "https://example.test", parent: null }]]),
      loader: () => "L1",
      refreshFrames: async () => {},
      requireVisible: async () => {
        requireVisibleCalls += 1;
        if (options.dropFocusOnRequireVisibleCall === requireVisibleCalls) focused = false;
      },
      keepAwake: async () => {},
      focusElement: async () => {
        focusCalls += 1;
      },
      send: async (method: string, params?: Record<string, unknown>) => {
        const key = String(params?.["key"] ?? "");
        const type = String(params?.["type"] ?? "");
        if (method === "Input.insertText") {
          const text = String(params?.["text"] ?? "");
          dispatched.push(`insert:${text}`);
          value += text;
          if (!options.suppressEvents) {
            counts.beforeinput += 1;
            counts.input += 1;
          }
          if (options.dropFocusAfterInsert) focused = false;
        } else if (method === "Input.dispatchKeyEvent") {
          dispatched.push(`key:${type}:${key}`);
          if (!options.suppressEvents) {
            if (type === "keyDown" || type === "rawKeyDown") counts.keydown += 1;
            if (type === "keyUp") counts.keyup += 1;
          }
          if (key === "a" && type === "keyUp") {
            sawMetaA = true;
            if (options.dropFocusAfterSelectAll) focused = false;
          }
          if (key === "Backspace" && (type === "keyDown" || type === "rawKeyDown") && sawMetaA) {
            value = "";
          }
          if (key.length === 1 && key !== "a" && type === "keyDown") {
            value += key;
          }
        }
        return {};
      },
      call: async (expr: string, args: unknown[] = []) => {
        if (expr.includes("overlay: true")) {
          if (options.throwUnknownOnPostFocus) throw new OutcomeUnknown("focus probe", "timed out");
          const initialText = typeof args[1] === "string" ? args[1] : "";
          const hasValue = Boolean(value);
          if (!hasValue && initialText) primedExpected = value + initialText;
          return {
            connected: true,
            overlay: false,
            holdsFocus: focused,
            secret: options.secret ?? false,
            hasValue,
            counts: { ...counts },
            textReady: !hasValue && Boolean(initialText),
          };
        }
        if (expr.includes("if (!held.text && initialText)")) {
          const initialText = typeof args[1] === "string" ? args[1] : "";
          if (!value && initialText) primedExpected = value + initialText;
          return {
            held: { text: value, chrome: Boolean(options.chrome) },
            holdsFocus: focused,
            counts: { ...counts },
            textReady: !value && Boolean(initialText),
          };
        }
        if (expr.includes("if (holdsFocus && lastText)")) {
          const lastText = typeof args[1] === "string" ? args[1] : "";
          if (focused && lastText) primedExpected = value + lastText;
          return { holdsFocus: focused, counts: { ...counts }, textReady: focused && Boolean(lastText) };
        }
        if (expr.includes("ardiaBrowseInsertWatch")) {
          const text = String(args[0] ?? "");
          const after = Boolean(args[1]);
          if (!after) {
            primedExpected = value + text;
            return true;
          }
          return value === primedExpected;
        }
        if (expr.includes("maxLength")) {
          const held = options.readbackValue ?? value;
          return { tag: "input", type: "text", value: options.secret ? null : held, length: held.length, secret: Boolean(options.secret), maxLength: -1, autocomplete: "", hint: "", combo: null };
        }
        if (expr.includes("ardiaBrowseInputWatch")) return { ...counts };
        if (expr.includes("holdsFocus = deepest")) return focused;
        if (expr === "(el) => el.isConnected") return true;
        return null;
      },
    } as unknown as Page;
    (page as unknown as { input: Input }).input = new Input(page);
    return { state, page, dispatched, getValue: () => value, getFocusCalls: () => focusCalls };
  }

  test("fills empty and non-empty plain inputs and records fill_cleared_beside_chrome", async () => {
    const empty = makeMockPage({ hasValue: false });
    const el = new Element("F1", "O1", 7, "#f1");
    await begin({ argv: ["fill"] }, async (metrics) => {
      expect(await fillBatchField(empty.page, el, "Deepu", false, { tag: "input", type: "text", editable: true, disabled: false })).toBe(false);
      expect(metrics.values.get("fill_inserted_text")).toBe(true);
      expect(metrics.values.get("fill_final_key")).toBe(true);
    });
    expect(empty.getValue()).toBe("Deepu");

    const filled = makeMockPage({ hasValue: true, chrome: true });
    await begin({ argv: ["fill"] }, async (metrics) => {
      await fillBatchField(filled.page, el, "Next", false, { tag: "input", type: "text", editable: true, disabled: false });
      expect(metrics.values.get("fill_cleared_beside_chrome")).toBe(true);
    });
    expect(filled.getValue()).toBe("Next");
  });

  test("stops with focus_moved before Backspace when Select All moves focus", async () => {
    const moved = makeMockPage({ hasValue: true, dropFocusAfterSelectAll: true });
    const el = new Element("F1", "O1", 8, "#f2");
    const err = await begin({ argv: ["fill"] }, () =>
      fillBatchField(moved.page, el, "Next", false, { tag: "input", type: "text", editable: true, disabled: false }).catch((e: unknown) => e),
    );
    expect((err as BrowseError).code).toBe("focus_moved");
    expect(moved.dispatched.some((item) => item.includes("Backspace"))).toBe(false);
  });

  test("stops with focus_moved before the final keystroke when insertText moves focus", async () => {
    const moved = makeMockPage({ hasValue: false, dropFocusAfterInsert: true });
    const el = new Element("F1", "O1", 8, "#otp");
    const err = await begin({ argv: ["fill"] }, () =>
      fillBatchField(moved.page, el, "123456", false, { tag: "input", type: "text", editable: true, disabled: false }).catch((e: unknown) => e),
    );
    expect((err as BrowseError).code).toBe("focus_moved");
    expect((err as BrowseError).data).toEqual({ sent: 5 });
    expect(moved.dispatched.some((item) => item.includes(":6"))).toBe(false);
  });

  test("confirms edit via text postcondition when page suppresses input events", async () => {
    const quiet = makeMockPage({ hasValue: false, suppressEvents: true });
    const el = new Element("F1", "O1", 11, "#suppressed");
    const confirmed = await begin({ argv: ["fill"] }, async (metrics) => {
      await fillBatchField(quiet.page, el, "xyz", false, { tag: "input", type: "text", editable: true, disabled: false });
      return metrics.values.get("input_confirmed_by_text");
    });
    expect(quiet.getValue()).toBe("xyz");
    expect(confirmed).toBe(true);
  });

  test("latches secrets and refuses moved focus at start", async () => {
    const sec = makeMockPage({ hasValue: false, secret: true });
    const el = new Element("F1", "O1", 9, "#otp");
    await begin({ argv: ["fill"] }, async () => {
      await fillBatchField(sec.page, el, "123456", false, { tag: "input", type: "text", editable: true, disabled: false });
    });
    expect(isSecret(sec.state, sec.page, "F1", "L1", 9)).toBe(true);

    const moved = makeMockPage({ hasValue: false, holdsFocus: false });
    const err = await begin({ argv: ["fill"] }, () =>
      fillBatchField(moved.page, el, "abc", false, { tag: "input", type: "text", editable: true, disabled: false }).catch((e: unknown) => e),
    );
    expect((err as BrowseError).code).toBe("focus_moved");
  });

  test("stops with focus_moved when focus shifts during requireVisible across clear, insert, and final key", async () => {
    const el = new Element("F1", "O1", 12, "#vis");
    for (const [label, opts, text, knownValue, expectedDispatched] of [
      ["initial-insert", { hasValue: false, dropFocusOnRequireVisibleCall: 1 }, "Deepu", "", 0],
      ["single-char", { hasValue: false, dropFocusOnRequireVisibleCall: 1 }, "x", "", 0],
      ["newline-split-null", { hasValue: false, dropFocusOnRequireVisibleCall: 1 }, "\n", "", 0],
      ["initial-clear", { hasValue: true, dropFocusOnRequireVisibleCall: 1 }, "Deepu", "old", 0],
      ["before-final-key", { hasValue: false, dropFocusOnRequireVisibleCall: 2 }, "Deepu", "", 1],
    ] as const) {
      const mock = makeMockPage(opts);
      const err = await begin({ argv: ["fill"] }, () =>
        fillBatchField(mock.page, el, text, false, { tag: "input", type: "text", editable: true, disabled: false, value: knownValue }).catch((e: unknown) => e),
      );
      expect((err as BrowseError).code, label).toBe("focus_moved");
      expect(mock.dispatched.length, label).toBe(expectedDispatched);
    }
  });

  test("surfaces OutcomeUnknown from post-focus probe without retrying fill and preserves fill_readback_mismatch", async () => {
    const el = new Element("F1", "O1", 13, "#probe");
    const unknown = makeMockPage({ throwUnknownOnPostFocus: true });
    const err = await begin({ argv: ["fill"] }, () =>
      fillBatchField(unknown.page, el, "abc", false, { tag: "input", type: "text", editable: true, disabled: false }).catch((e: unknown) => e),
    );
    expect(err).toBeInstanceOf(OutcomeUnknown);
    expect(unknown.getFocusCalls()).toBe(1);
    expect(unknown.dispatched).toEqual([]);

    const mismatch = makeMockPage({ readbackValue: "different" });
    const flagSet = await begin({ argv: ["fill"] }, async (metrics) => {
      await fillBatchField(mismatch.page, el, "Deepu", false, { tag: "input", type: "text", editable: true, disabled: false });
      return metrics.values.get("fill_readback_mismatch");
    });
    expect(flagSet).toBe(true);

    const hiddenClear = makeMockPage({ hasValue: false });
    hiddenClear.page.requireVisible = async () => {
      throw new BrowseError("tab hidden", null, "tab_hidden");
    };
    const cleared = await begin({ argv: ["fill"] }, () =>
      fillBatchField(hiddenClear.page, el, "", false, { tag: "input", type: "text", editable: true, disabled: false, value: "stale" }),
    );
    expect(cleared).toBe(false);
    expect(hiddenClear.dispatched).toEqual([]);
  });
});
