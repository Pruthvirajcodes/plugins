import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import { cmdScreenshot } from "../src/browse/media/commands.ts";
import { imageSize } from "../src/browse/media/marks.ts";
import { cmdSnapshot } from "../src/browse/commands/snapshot.ts";
import { fitWithNotice, isBare } from "../src/browse/snapshot/budget.ts";
import { itemRuns, type Row } from "../src/browse/changes/report.ts";
import { foldLines } from "../src/browse/snapshot/fold.ts";
import { lastSeen, newIndexes, rememberSeen } from "../src/browse/snapshot/fresh.ts";
import { line as renderLine } from "../src/browse/snapshot/render.ts";
import { scopeOf } from "../src/browse/snapshot/since.ts";
import { type Line, lineRefs, refsLeftOut } from "../src/browse/snapshot/take.ts";
import { Node } from "../src/browse/snapshot/tree.ts";
import { cleanup, rig } from "./m3/capture-helpers.ts";

afterEach(cleanup);

function writeU32le(buf: Uint8Array, at: number, value: number): void {
  buf[at] = value & 0xff;
  buf[at + 1] = (value >>> 8) & 0xff;
  buf[at + 2] = (value >>> 16) & 0xff;
  buf[at + 3] = (value >>> 24) & 0xff;
}

function makeVp8Webp(width: number, height: number, opts: { keyframe?: boolean; syncValid?: boolean; riffSize?: number; chunkSize?: number } = {}): Uint8Array {
  const { keyframe = true, syncValid = true, riffSize = 22, chunkSize = 10 } = opts;
  const buf = new Uint8Array(30);
  buf.set([0x52, 0x49, 0x46, 0x46], 0);
  writeU32le(buf, 4, riffSize);
  buf.set([0x57, 0x45, 0x42, 0x50], 8);
  buf.set([0x56, 0x50, 0x38, 0x20], 12);
  writeU32le(buf, 16, chunkSize);
  buf[20] = keyframe ? 0x00 : 0x01;
  buf.set(syncValid ? [0x9d, 0x01, 0x2a] : [0x00, 0x00, 0x00], 23);
  buf[26] = width & 0xff;
  buf[27] = (width >>> 8) & 0x3f;
  buf[28] = height & 0xff;
  buf[29] = (height >>> 8) & 0x3f;
  return buf;
}

function makeVp8lWebp(width: number, height: number, opts: { signatureValid?: boolean; riffSize?: number; chunkSize?: number } = {}): Uint8Array {
  const { signatureValid = true, riffSize = 17, chunkSize = 5 } = opts;
  const buf = new Uint8Array(25);
  buf.set([0x52, 0x49, 0x46, 0x46], 0);
  writeU32le(buf, 4, riffSize);
  buf.set([0x57, 0x45, 0x42, 0x50], 8);
  buf.set([0x56, 0x50, 0x38, 0x4c], 12);
  writeU32le(buf, 16, chunkSize);
  buf[20] = signatureValid ? 0x2f : 0x00;
  const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  writeU32le(buf, 21, bits);
  return buf;
}

function makeVp8xWebp(width: number, height: number, opts: { riffSize?: number; chunkSize?: number } = {}): Uint8Array {
  const { riffSize = 22, chunkSize = 10 } = opts;
  const buf = new Uint8Array(30);
  buf.set([0x52, 0x49, 0x46, 0x46], 0);
  writeU32le(buf, 4, riffSize);
  buf.set([0x57, 0x45, 0x42, 0x50], 8);
  buf.set([0x56, 0x50, 0x38, 0x58], 12);
  writeU32le(buf, 16, chunkSize);
  const w = width - 1;
  const h = height - 1;
  buf[24] = w & 0xff;
  buf[25] = (w >>> 8) & 0xff;
  buf[26] = (w >>> 16) & 0xff;
  buf[27] = h & 0xff;
  buf[28] = (h >>> 8) & 0xff;
  buf[29] = (h >>> 16) & 0xff;
  return buf;
}

function makeNode(role: string, name: string, opts: { ref?: string | null; value?: string; props?: Record<string, unknown>; hints?: string[]; url?: string | null; children?: Node[] } = {}): Node {
  return new Node(
    role,
    name,
    opts.value ?? "",
    new Map(Object.entries(opts.props ?? {})),
    null,
    opts.children ?? [],
    opts.ref ?? null,
    opts.hints ?? null,
    opts.url ?? null,
    "main",
  );
}

function makeLine(node: Node, level: number, opts: { tier?: 1 | 2 | 3; near?: string | null; note?: string | null; urls?: boolean } = {}): Line {
  return {
    text: renderLine(node, level, Boolean(opts.urls), opts.near, opts.note),
    level,
    ref: node.ref,
    near: opts.near ?? null,
    note: opts.note ?? null,
    node,
    tier: opts.tier ?? (node.ref ? 1 : 3),
  };
}

describe("WebP screenshots and imageSize parsing", () => {
  test("imageSize parses VP8, VP8L, and VP8X WebP headers and rejects malformed or undersized RIFF/chunk streams", () => {
    expect(imageSize(makeVp8Webp(1280, 720))).toEqual({ width: 1280, height: 720 });
    expect(imageSize(makeVp8Webp(640, 480, { keyframe: false }))).toBeNull();
    expect(imageSize(makeVp8Webp(640, 480, { syncValid: false }))).toBeNull();
    expect(imageSize(makeVp8Webp(0, 480))).toBeNull();
    expect(imageSize(makeVp8Webp(640, 360, { chunkSize: 0 }))).toBeNull();
    expect(imageSize(makeVp8Webp(640, 360, { chunkSize: 9 }))).toBeNull();
    expect(imageSize(makeVp8Webp(640, 360, { riffSize: 16 }))).toBeNull();
    expect(imageSize(makeVp8Webp(640, 360, { chunkSize: 20 }))).toBeNull();

    expect(imageSize(makeVp8lWebp(1440, 900))).toEqual({ width: 1440, height: 900 });
    expect(imageSize(makeVp8lWebp(1, 1))).toEqual({ width: 1, height: 1 });
    expect(imageSize(makeVp8lWebp(1440, 900, { signatureValid: false }))).toBeNull();
    expect(imageSize(makeVp8lWebp(1440, 900, { chunkSize: 4 }))).toBeNull();
    expect(imageSize(makeVp8lWebp(1440, 900, { riffSize: 12 }))).toBeNull();

    expect(imageSize(makeVp8xWebp(3840, 2160))).toEqual({ width: 3840, height: 2160 });
    expect(imageSize(makeVp8xWebp(800, 600, { chunkSize: 6 }))).toBeNull();
    expect(imageSize(makeVp8xWebp(800, 600, { riffSize: 18 }))).toBeNull();
  });

  test("cmdScreenshot supports webp format, quality, .webp target path, default extension, and scaled coordinate frames", async () => {
    const vp8 = makeVp8Webp(640, 360);
    const { browser, ctx } = rig((method) => {
      if (method === "Page.captureScreenshot") return { data: Buffer.from(vp8).toString("base64") };
      if (method === "Page.getLayoutMetrics") {
        return {
          cssVisualViewport: { clientWidth: 1280, clientHeight: 720, pageX: 0, pageY: 0 },
          visualViewport: { clientWidth: 2560, clientHeight: 1440 },
          cssContentSize: { width: 1280, height: 1800 },
        };
      }
      if (method === "Runtime.callFunctionOn") return { result: { value: 2 } };
      return undefined;
    });

    const explicit = await cmdScreenshot(ctx, ["page.webp", "--screenshot-format", "webp", "--screenshot-quality", "75"]);
    expect(explicit.text).toBe("✓ Screenshot saved to page.webp");
    expect(fs.readFileSync(ctx.path("page.webp"))).toEqual(Buffer.from(vp8));
    expect(browser.sent.filter((entry) => entry.method === "Page.captureScreenshot").at(-1)?.params).toEqual({
      format: "webp",
      fromSurface: true,
      quality: 75,
      optimizeForSpeed: true,
    });

    const scaled = await cmdScreenshot(ctx, ["--scale", "0.5", "--screenshot-format", "webp", "--screenshot-quality", "70", "--screenshot-dir", "shots"]);
    const scaledData = scaled.data as Record<string, unknown>;
    expect(scaledData["image"]).toEqual({ width: 640, height: 360 });
    expect(scaled.text).toMatch(/^✓ Screenshot saved to .*\/shots\/screenshot-\d+\.webp\n/u);
    expect(fs.readFileSync(String(scaledData["path"]))).toEqual(Buffer.from(vp8));

    await expect(cmdScreenshot(ctx, ["--annotate", "--screenshot-format", "webp"])).rejects.toThrow("--annotate draws on a PNG; drop --screenshot-format webp");
    await expect(cmdScreenshot(ctx, ["--marks", "--screenshot-format", "webp"])).rejects.toThrow("--marks draws on a PNG; drop --screenshot-format webp");
    await expect(cmdScreenshot(ctx, ["--with-snapshot", "--screenshot-format", "webp"])).rejects.toThrow("screenshot --with-snapshot pairs the whole viewport");
  });

  test("--if-changed refuses a nonzero --threshold for WebP and JPEG before capturing, and still compares their exact bytes", async () => {
    const vp8 = makeVp8Webp(640, 360);
    const { browser, ctx } = rig((method) => {
      if (method === "Page.captureScreenshot") return { data: Buffer.from(vp8).toString("base64") };
      return undefined;
    });
    const captures = () => browser.sent.filter((entry) => entry.method === "Page.captureScreenshot").length;

    await expect(cmdScreenshot(ctx, ["--if-changed", "--threshold", "2", "--screenshot-format", "webp"])).rejects.toThrow(
      "--threshold counts changed PNG pixels; a webp screenshot compares exact bytes, so drop --threshold (or give --threshold 0) or use --screenshot-format png",
    );
    await expect(cmdScreenshot(ctx, ["shot.jpg", "--if-changed", "--threshold", "1%", "--screenshot-format", "jpeg"])).rejects.toThrow("a jpeg screenshot compares exact bytes");
    await expect(cmdScreenshot(ctx, ["--scale", "0.5", "--if-changed", "--threshold", "3", "--screenshot-format", "webp"])).rejects.toThrow("a webp screenshot compares exact bytes");
    expect(captures()).toBe(0);

    await cmdScreenshot(ctx, ["first.webp", "--if-changed", "--threshold", "0", "--screenshot-format", "webp"]);
    const again = await cmdScreenshot(ctx, ["second.webp", "--if-changed", "--screenshot-format", "webp"]);
    expect(again.data).toEqual({ path: null, unchanged: true });
    expect(captures()).toBe(2);
  });
});

describe("repeated-list snapshot folding (--fold)", () => {
  test("folds repeated multi-node sibling subtrees while preserving all refs, attrs, values, notes, and shrinking output", () => {
    const lines: Line[] = [makeLine(makeNode("list", ""), 0, { tier: 2 })];
    for (let i = 1; i <= 6; i += 1) {
      const heading = makeNode("heading", `Widget ${i}`, { props: { level: 3 } });
      const price = makeNode("StaticText", `$${i * 10}.00`);
      const viewLink = makeNode("link", "View", { ref: `e${i * 2 - 1}`, url: `/item/${i}` });
      const buyBtn = makeNode("button", "Add to cart", { ref: `e${i * 2}`, props: i === 2 ? { disabled: true } : {} });
      const item = makeNode("listitem", "", { children: [heading, price, viewLink, buyBtn] });
      lines.push(makeLine(item, 1, { tier: 3 }));
      lines.push(makeLine(heading, 2, { tier: 2 }));
      lines.push(makeLine(price, 2, { tier: 3 }));
      lines.push(makeLine(viewLink, 2, { tier: 1 }));
      lines.push(makeLine(buyBtn, 2, { tier: 1, near: `Widget ${i}` }));
    }

    const folded = foldLines(lines, true);
    expect(folded.length).toBe(8);
    expect(folded[0]?.text).toBe("- list");
    expect(folded[1]?.text).toBe("  - 6× listitem [heading, StaticText, link, button]:");
    expect(folded[1]?.bare).toBe(true);
    expect(folded[2]?.bare).toBe(false);
    expect(folded[2]?.text).toBe('    - "Widget 1" [level=3] | "$10.00" | "View" [@e1, url=/item/1] | "Add to cart" [@e2]');
    expect(folded[2]?.refs).toEqual(["e1", "e2"]);
    expect(folded[2]?.tier).toBe(1);
    expect(folded[3]?.text).toContain("[disabled, @e4]");

    const beforeLen = lines.map((entry) => entry.text).join("\n").length;
    const afterLen = folded.map((entry) => entry.text).join("\n").length;
    expect(afterLen).toBeLessThan(beforeLen);
  });

  test("keeps non-ref folded text rows when budget-trimmed and counts true underlying tiers without inflating headers", () => {
    const lines: Line[] = [makeLine(makeNode("list", "", { children: [makeNode("listitem", "")] }), 0, { tier: 2 })];
    for (let i = 1; i <= 10; i += 1) {
      const heading = makeNode("heading", `Article title number ${i}`);
      const summary = makeNode("StaticText", `Summary text for article ${i} in the feed`);
      const item = makeNode("listitem", "", { children: [heading, summary] });
      lines.push(makeLine(item, 1, { tier: 3 }));
      lines.push(makeLine(heading, 2, { tier: 2 }));
      lines.push(makeLine(summary, 2, { tier: 3 }));
    }
    const folded = foldLines(lines, false);
    const rows = folded.map((entry) => ({
      text: entry.text,
      level: entry.level,
      tier: entry.tier,
      ref: entry.ref,
      refs: entry.refs,
      bare: entry.bare ?? isBare(entry.node, entry.ref),
      counts: entry.counts,
    }));
    const fitted = fitWithNotice(rows, 360, 0);
    expect(fitted.trimmed).toBe(true);
    expect(fitted.text).toContain("Article title number 1");
    expect(fitted.text).toContain("10× listitem [heading, StaticText]:");
    expect(fitted.shown[1]).toBeGreaterThan(0);
    expect(fitted.total[1]).toBe(11);
  });

  test("does not misgroup flat sequences with a leading sibling and preserves tree ancestry and leaf roles", () => {
    const ambiguous: Line[] = [makeLine(makeNode("button", "Close", { ref: "e0" }), 0, { tier: 1 })];
    for (let i = 1; i <= 4; i += 1) {
      ambiguous.push(makeLine(makeNode("heading", `Product ${i}`, { ref: `e${i * 2 - 1}` }), 0, { tier: 1 }));
      ambiguous.push(makeLine(makeNode("button", "Buy", { ref: `e${i * 2}` }), 0, { tier: 1, near: `Product ${i}` }));
    }
    expect(foldLines(ambiguous, false)).toEqual(ambiguous);

    const nested: Line[] = [];
    const sibling: Line[] = [];
    for (let i = 1; i <= 4; i += 1) {
      const btnA = makeNode("button", "Edit", { ref: `e${i}` });
      const grpA = makeNode("group", `Section ${i}`, { children: [btnA] });
      nested.push(makeLine(makeNode("listitem", "", { children: [grpA] }), 0, { tier: 3 }));
      nested.push(makeLine(grpA, 1, { tier: 2 }));
      nested.push(makeLine(btnA, 2, { tier: 1 }));

      const grpB = makeNode("group", `Section ${i}`);
      const btnB = makeNode("button", "Edit", { ref: `e${i}` });
      const sepB = makeNode("separator", "");
      sibling.push(makeLine(makeNode("listitem", "", { children: [grpB, sepB, btnB] }), 0, { tier: 3 }));
      sibling.push(makeLine(grpB, 1, { tier: 2 }));
      sibling.push(makeLine(sepB, 1, { tier: 3 }));
      sibling.push(makeLine(btnB, 1, { tier: 1 }));
    }
    const foldedNested = foldLines(nested, false);
    const foldedSibling = foldLines(sibling, false);
    expect(foldedNested[0]?.text).toBe("- 4× listitem [group, group > button]:");
    expect(foldedSibling[0]?.text).toBe("- 4× listitem [group, separator, button]:");
    expect(foldedSibling[1]?.text).toBe('  - "Section 1" | separator | "Edit" [@e1]');

    const tableSameCell: Line[] = [];
    const tableSplitCell: Line[] = [];
    for (let i = 1; i <= 4; i += 1) {
      const txtA = makeNode("StaticText", `User ${i}`);
      const delA = makeNode("button", "Delete", { ref: `e${i}` });
      const cA1 = makeNode("cell", "", { children: [txtA, delA] });
      const cA2 = makeNode("cell", "");
      tableSameCell.push(makeLine(makeNode("row", "", { children: [cA1, cA2] }), 0, { tier: 2 }));
      tableSameCell.push(makeLine(cA1, 1, { tier: 3 }));
      tableSameCell.push(makeLine(txtA, 2, { tier: 3 }));
      tableSameCell.push(makeLine(delA, 2, { tier: 1 }));
      tableSameCell.push(makeLine(cA2, 1, { tier: 3 }));

      const txtB = makeNode("StaticText", `User ${i}`);
      const delB = makeNode("button", "Delete", { ref: `e${i}` });
      const cB1 = makeNode("cell", "", { children: [txtB] });
      const cB2 = makeNode("cell", "", { children: [delB] });
      tableSplitCell.push(makeLine(makeNode("row", "", { children: [cB1, cB2] }), 0, { tier: 2 }));
      tableSplitCell.push(makeLine(cB1, 1, { tier: 3 }));
      tableSplitCell.push(makeLine(txtB, 2, { tier: 3 }));
      tableSplitCell.push(makeLine(cB2, 1, { tier: 3 }));
      tableSplitCell.push(makeLine(delB, 2, { tier: 1 }));
    }
    const foldedSameCell = foldLines(tableSameCell, false);
    const foldedSplitCell = foldLines(tableSplitCell, false);
    expect(foldedSameCell[0]?.text).not.toBe(foldedSplitCell[0]?.text);
    expect(foldedSameCell[0]?.text).toContain("cell[1] > button");
    expect(foldedSplitCell[0]?.text).toContain("cell[2] > button");

    const crossParentButtons: Line[] = [];
    const roots: Node[] = [];
    for (let i = 1; i <= 4; i += 1) {
      const btn = makeNode("button", `Action button ${i}`, { ref: `e${i}` });
      roots.push(makeNode("region", `Section ${i}`, { children: [btn] }));
      crossParentButtons.push(makeLine(btn, 0, { tier: 1 }));
    }
    expect(foldLines(crossParentButtons, false, roots)).toEqual(crossParentButtons);
  });

  test("drops empty structural wrappers, quotes pipes and trailing quotes in values and URLs, and handles empty singleSelf items", () => {
    const lines: Line[] = [];
    for (let i = 1; i <= 5; i += 1) {
      const box = makeNode("textbox", "Notes", { ref: `e${i}`, value: i === 1 ? 'a | b "1"' : `note ${i}` });
      const link = makeNode("link", "Open", { ref: `e${i + 10}`, url: `https://example.com/?a=1|2&i=${i}` });
      lines.push(makeLine(makeNode("row", "", { children: [makeNode("cell", "", { children: [box] }), makeNode("cell", "", { children: [link] })] }), 0, { tier: 2 }));
      lines.push(makeLine(makeNode("cell", "", { children: [box] }), 1, { tier: 3 }));
      lines.push(makeLine(box, 2, { tier: 1, urls: true }));
      lines.push(makeLine(makeNode("cell", "", { children: [link] }), 1, { tier: 3 }));
      lines.push(makeLine(link, 2, { tier: 1, urls: true }));
    }

    const folded = foldLines(lines, true);
    expect(folded[0]?.text).toBe("- 5× row [cell[1] > textbox, cell[2] > link]:");
    expect(folded[1]?.text).toBe('  - "Notes" [@e1]: "a | b \\"1\\"" | "Open" [@e11, url="https://example.com/?a=1|2&i=1"]');

    const mixedSelf: Line[] = [
      makeLine(makeNode("button", "First action", { ref: "e1" }), 0, { tier: 1 }),
      makeLine(makeNode("button", "Second action", { ref: "e2" }), 0, { tier: 1 }),
      makeLine(makeNode("button", "", { ref: null }), 0, { tier: 3 }),
      makeLine(makeNode("button", "Fourth action", { ref: "e4" }), 0, { tier: 1 }),
      makeLine(makeNode("button", "Fifth action", { ref: "e5" }), 0, { tier: 1 }),
    ];
    const foldedSelf = foldLines(mixedSelf, false);
    expect(foldedSelf[0]?.text).toBe("- 5× button:");
    expect(foldedSelf[3]?.text).not.toBe("  - ");
  });

  test("rejected large runs execute in linear time without quadratic rescanning", () => {
    const emptyRows: Line[] = [];
    for (let i = 0; i < 4000; i += 1) {
      emptyRows.push(makeLine(makeNode("separator", ""), 0, { tier: 3 }));
    }
    const start = performance.now();
    const out = foldLines(emptyRows, false);
    const elapsed = performance.now() - start;
    expect(out.length).toBe(4000);
    expect(elapsed).toBeLessThan(200);
  });

  test("folding reads each line a bounded number of times on deep chains and wide nested lists alike", () => {
    const deepChain: Line[] = [];
    for (let level = 0; level < 3000; level += 1) deepChain.push(makeLine(makeNode("generic", ""), level, { tier: 3 }));
    const nestedLists: Line[] = [];
    for (let depth = 0; depth < 600; depth += 1) {
      nestedLists.push(makeLine(makeNode("list", ""), depth, { tier: 2 }));
      for (let item = 0; item < 5; item += 1) nestedLists.push(makeLine(makeNode("link", `Item ${depth}.${item}`, { ref: `e${depth * 5 + item}` }), depth + 1));
    }
    for (const lines of [deepChain, nestedLists]) {
      let lineReads = 0;
      const counted = new Proxy(lines, {
        get(target, key, receiver) {
          if (typeof key === "string" && /^\d+$/.test(key)) lineReads += 1;
          return Reflect.get(target, key, receiver);
        },
      });
      const out = foldLines(counted, false);
      expect(out.length).toBeGreaterThan(0);
      expect(lineReads).toBeLessThan(lines.length * 40);
    }
  });

  test("change-report runs read each row a bounded number of times on deep chains and long sibling lists", () => {
    const row = (index: number, level: number, role: string): Row => ({ ref: `e${index}`, level, role, name: `Row ${index}`, value: "", attrs: [], line: role });
    const deepChain = Array.from({ length: 3000 }, (_, index) => row(index, index, "generic"));
    const longHeadings = Array.from({ length: 3000 }, (_, index) => row(index, 0, "heading"));
    for (const rows of [deepChain, longHeadings]) {
      let rowReads = 0;
      const counted = new Proxy(rows, {
        get(target, key, receiver) {
          if (typeof key === "string" && /^\d+$/.test(key)) rowReads += 1;
          return Reflect.get(target, key, receiver);
        },
      });
      expect(itemRuns(counted).length).toBe(rows.length);
      expect(rowReads).toBeLessThan(rows.length * 40);
    }
  });

  test("does not fold runs under 4 items or disabled summary lines", () => {
    const short: Line[] = [];
    for (let i = 1; i <= 3; i += 1) {
      short.push(makeLine(makeNode("link", `Item ${i}`, { ref: `e${i}` }), 0, { tier: 1 }));
    }
    expect(foldLines(short, false)).toEqual(short);

    const withSummary: Line[] = [
      { text: "- 5 disabled options (A … E)", level: 0, ref: null, node: null, tier: 2 },
      { text: "- 5 disabled options (F … J)", level: 0, ref: null, node: null, tier: 2 },
      { text: "- 5 disabled options (K … O)", level: 0, ref: null, node: null, tier: 2 },
      { text: "- 5 disabled options (P … T)", level: 0, ref: null, node: null, tier: 2 },
    ];
    expect(foldLines(withSummary, false)).toEqual(withSummary);
  });

  test("budget trimming excludes ALL refs from dropped multi-ref folded rows and avoids orphan headers", () => {
    const lines: Line[] = [];
    for (let i = 1; i <= 6; i += 1) {
      const link = makeNode("link", `Product number ${i}`, { ref: `e${i * 2 - 1}` });
      const btn = makeNode("button", `Buy product ${i}`, { ref: `e${i * 2}` });
      lines.push(makeLine(makeNode("listitem", "", { children: [link, btn] }), 0, { tier: 3 }));
      lines.push(makeLine(link, 1, { tier: 1 }));
      lines.push(makeLine(btn, 1, { tier: 1 }));
    }
    const folded = foldLines(lines, false);
    expect(folded.length).toBe(7);

    const rows = folded.map((entry) => ({
      text: entry.text,
      level: entry.level,
      tier: entry.tier,
      ref: entry.ref,
      refs: entry.refs,
      bare: entry.bare ?? isBare(entry.node, entry.ref),
      counts: entry.counts,
    }));
    const fitted = fitWithNotice(rows, 260, 0);
    expect(fitted.trimmed).toBe(true);
    expect(fitted.kept[0]).toBe(true);
    expect(fitted.total[0]).toBe(12);
    const dropped = refsLeftOut(folded, fitted.kept);
    for (let idx = 1; idx < folded.length; idx += 1) {
      const entry = folded[idx] as Line;
      for (const ref of lineRefs(entry)) {
        expect(dropped.has(ref)).toBe(!fitted.kept[idx]);
      }
    }

    const tiny = fitWithNotice(rows, 45, 0);
    expect(tiny.kept[0]).toBe(false);
    expect(refsLeftOut(folded, tiny.kept).size).toBe(12);
  });

  test("rememberSeen records every ref from multi-ref folded rows and tracks unfolded content keys", () => {
    const state = {};
    const page = { targetId: "t1", mainFrame: "main", loader: () => "L1" } as unknown as Parameters<typeof rememberSeen>[1];
    const lines: Line[] = [];
    for (let i = 1; i <= 4; i += 1) {
      const link = makeNode("link", `Row ${i}`, { ref: `e${i * 2 - 1}` });
      const btn = makeNode("button", `Go ${i}`, { ref: `e${i * 2}` });
      lines.push(makeLine(makeNode("listitem", "", { children: [link, btn] }), 0, { tier: 3 }));
      lines.push(makeLine(link, 1, { tier: 1 }));
      lines.push(makeLine(btn, 1, { tier: 1 }));
    }
    const folded = foldLines(lines, false);
    const expanded = folded.flatMap((entry) => (entry.source ? entry.source : [entry]));
    rememberSeen(state, page, folded, 1, expanded);
    const seen = lastSeen(state, page);
    expect(seen).not.toBeNull();
    expect([...(seen?.refs ?? [])]).toEqual(["e1", "e2", "e3", "e4", "e5", "e6", "e7", "e8"]);
    expect(newIndexes(seen!, lines)).toEqual([]);
  });

  test("cmdSnapshot saves unfolded baseline for diff snapshot, rejects --fold with --diff/--diff-new, and isolates scopeOf", async () => {
    expect(scopeOf({ interactive: true, fold: true }, null, null)).toBe("interactive fold");
    const { ctx } = rig((method) => {
      if (method === "Accessibility.getFullAXTree") {
        const nodes: Record<string, unknown>[] = [
          { nodeId: "root", role: { value: "RootWebArea" }, childIds: ["list1"], backendDOMNodeId: 1 },
          { nodeId: "list1", role: { value: "list" }, childIds: ["i1", "i2", "i3", "i4"], backendDOMNodeId: 2 },
        ];
        let bid = 10;
        for (let i = 1; i <= 4; i += 1) {
          const itemId = `i${i}`;
          const hId = `h${i}`;
          const tId = `t${i}`;
          nodes.push(
            { nodeId: itemId, role: { value: "listitem" }, childIds: [hId, tId], backendDOMNodeId: bid++ },
            { nodeId: hId, role: { value: "heading" }, name: { value: `Title ${i}` }, childIds: [], backendDOMNodeId: bid++ },
            { nodeId: tId, role: { value: "StaticText" }, name: { value: `Body text ${i}` }, childIds: [], backendDOMNodeId: bid++ },
          );
        }
        return { nodes };
      }
      if (method === "DOM.describeNode") return { node: { nodeName: "DIV" } };
      if (method === "Runtime.callFunctionOn") return { result: { value: null } };
      return undefined;
    });
    await expect(cmdSnapshot(ctx, ["--fold", "--diff"])).rejects.toThrow("snapshot --fold compacts the full snapshot");
    await expect(cmdSnapshot(ctx, ["--fold", "--diff-new"])).rejects.toThrow("snapshot --fold compacts the full snapshot");

    const foldedResult = await cmdSnapshot(ctx, ["--fold"]);
    expect(foldedResult.text).toContain("4× listitem [heading, StaticText]:");
    expect(ctx.state.lastSnapshot).not.toContain("4× listitem");
    expect(ctx.state.lastSnapshot).toContain('- heading "Title 1"');
  });

  test("prelude snapshot helpers forward fold and page.screenshot forwards format and quality", () => {
    const prelude = fs.readFileSync(new URL("../src/browse/script/prelude.js.txt", import.meta.url), "utf8");
    const block = prelude.slice(prelude.indexOf("const snapshot = async"), prelude.indexOf("const annotatedScreenshot = async"));
    expect(block).toContain("fold: given.fold");
    expect(prelude).toContain('all: "--all", cached: "--cached", fold: "--fold" }');
    expect(prelude).toContain('format: "--screenshot-format", quality: "--screenshot-quality" }');
  });
});
