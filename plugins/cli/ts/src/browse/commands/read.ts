import { roundTo, formatG } from "../../pylib/format.ts";
import { unifiedDiff } from "../../pylib/difflib.ts";
import { splitlines } from "../../pylib/str.ts";
import { urlsplit } from "../../pylib/urllib.ts";
import { BrowseError, Usage } from "../daemon-errors.ts";
import { Result } from "../daemon/render.ts";
import { hydration } from "../act/react.ts";
import { capturePng, comparison, diffScreenshot } from "../media/commands.ts";
import { take } from "../snapshot/take.ts";
import type { Element, Page } from "../state/page.ts";
import { frameOffset } from "../state/offsets.ts";
import * as pierce from "../state/pierce.ts";
import { record } from "../state/records.ts";
import { parseRef } from "../state/refs.ts";
import { hasDocumentSecrets, isSecret, masked } from "../state/secrets.ts";
import { flag } from "../metrics.ts";
import { navigate, pageTitle } from "./core.ts";
import type { Ctx } from "./ctx.ts";
import { register } from "./index.ts";
import { need, normalizeUrl, parse, SELECTOR_ALIAS, SELECTOR_FLAG, withSelector } from "./parse.ts";
import { readTextPy } from "./pyfile.ts";
import { currentOrNew, frameOrMain, originOf, pyIntArg, refuseOnBorrowed, resolve } from "./shared.ts";
import "../snapshot/collect.ts";
import { siteToolsHeader } from "./tool.ts";

export type Header = { key: string; data: unknown; line: string };
export const toolsHeader = (_ctx: Ctx, page: Page): Promise<Header | null> => siteToolsHeader(page);
export const snapshotHeaders: ((ctx: Ctx, page: Page) => Promise<Header | null>)[] = [];
export const mediaHooks: {
  diffScreenshot: (ctx: Ctx, argv: string[]) => Promise<Result>;
  capturePng: (page: Page, full: boolean) => Promise<Uint8Array>;
  comparePngs: (a: Uint8Array, b: Uint8Array) => unknown;
  hydration: (page: Page) => Promise<unknown>;
} = {
  diffScreenshot: (ctx, argv) => diffScreenshot(ctx, argv),
  capturePng: (page, full) => capturePng(page, full, null, "png", null, 1, true, true),
  comparePngs: (before, after) => comparison(before, after, 0.1, null),
  hydration: (page) => hydration(page),
};

const TEXT_OF = "(el) => (el.innerText != null ? el.innerText : el.textContent || '').trim()";
const BULK_VALUES = `(s) => ardiaBrowse.queryAll(s).slice(0, 1000).map(${pierce.MASKED_VALUE_EXPR})`;
const BULK_VALUE_ELEMENTS = "(s) => ardiaBrowse.queryAll(s).slice(0, 1000)";
const VALUES_OF_ELEMENTS = `(...els) => els.map(${pierce.MASKED_VALUE_EXPR})`;
const BULK_ATTRS = "(s, n) => ardiaBrowse.queryAll(s).slice(0, 1000).map((el) => el.getAttribute(n))";
const BULK_BOXES = "(s) => ardiaBrowse.queryAll(s).slice(0, 1000).map((el) => ardiaBrowse.rect(el))";

function intOption(value: unknown): number | null {
  return value !== undefined && value !== null ? pyIntArg(String(value)) : null;
}

function boxText(value: number): string {
  return Number.isInteger(value) ? String(value) : String(value);
}

export async function cmdGet(ctx: Ctx, argv: string[]): Promise<Result> {
  const [options, given] = parse(argv, SELECTOR_FLAG, SELECTOR_ALIAS);
  const args = withSelector(options, given, 1, given[0] === "attr" || given[0] === "attribute" || given[0] === "attrs" ? 1 : 0);
  need(args, 1, "get text|html|value|attr|title|url|count|box|styles|cdp-url [selector]");
  if (args[0] === "attribute") {
    args[0] = "attr";
    flag("guessed_syntax", true);
  }
  const what = args[0] as string;
  if (what === "cdp-url") {
    await ctx.state.connect();
    const endpoint = ctx.state.endpoint;
    const url = endpoint?.ws ?? "";
    const parts = urlsplit(url);
    if (!endpoint?.explicit || parts.query || parts.netloc.includes("@") || url.toLowerCase().includes("token")) {
      throw new BrowseError("This CDP URL carries a control token, so ardia browse never prints it; drive the page with ardia browse commands (`eval` for JavaScript)");
    }
    return new Result({ cdpUrl: url }, url);
  }
  let page = await ctx.state.page();
  if (what === "title") {
    const title = await pageTitle(page);
    return new Result({ title }, title, true);
  }
  if (what === "url") {
    await page.refreshFrames();
    return new Result({ url: page.url }, page.url);
  }
  if (what === "count") {
    need(args, 2, "get count <selector>");
    const frame = frameOrMain(ctx, page);
    let count = Number(await page.call("(s) => ardiaBrowse.queryAll(s).length", [args[1]], { frame, read: true }));
    if (count === 0) count = await pierce.countAll(page, frame, args[1] as string);
    return new Result({ count, selector: args[1] }, String(count));
  }
  if (what === "texts") {
    need(args, 2, "get texts <selector>");
    const frame = frameOrMain(ctx, page);
    const raw = await page.call("(s) => ardiaBrowse.queryAll(s).slice(0, 1000).map((el) => (el.innerText != null ? el.innerText : el.textContent || '').trim())", [args[1]], { frame, read: true });
    let texts = Array.isArray(raw) ? raw.map((item) => String(item ?? "")) : [];
    if (texts.length === 0) texts = await pierce.textsAll(page, frame, args[1] as string);
    return new Result({ texts, selector: args[1] }, texts.join("\n"), true);
  }
  if (what === "attrs") {
    need(args, 3, "get attrs <selector> <name>");
    const sel = args[1] as string;
    const name = args[2] as string;
    let attrs: (string | null)[];
    if (parseRef(sel)) {
      const [owner, el] = await resolve(ctx, sel);
      const val = await owner.call("(el, n) => el.getAttribute(n)", [el, name], { frame: el.frame, read: true });
      attrs = [val === null || val === undefined ? null : String(val)];
    } else {
      const frame = frameOrMain(ctx, page);
      const raw = await page.call(BULK_ATTRS, [sel, name], { frame, read: true });
      attrs = Array.isArray(raw) ? raw.map((item) => (item === null || item === undefined ? null : String(item))) : [];
      if (attrs.length === 0) attrs = await pierce.attrsAll(page, frame, sel, name);
    }
    return new Result({ attrs, attribute: name, selector: sel }, attrs.map((v) => v ?? "").join("\n"), true);
  }
  if (what === "values") {
    need(args, 2, "get values <selector>");
    const sel = args[1] as string;
    let values: (string | null)[];
    if (parseRef(sel)) {
      const [owner, el] = await resolve(ctx, sel);
      const raw = await owner.call(pierce.MASKED_VALUE_EXPR, [el], { frame: el.frame, read: true });
      let val = raw === null || raw === undefined ? null : String(raw);
      if (val !== null && (!(Number.isSafeInteger(el.backendId) && el.backendId > 0) || isSecret(ctx.state, owner, el.frame, owner.loader(el.frame), el.backendId))) val = masked(val);
      values = [val];
    } else {
      const frame = frameOrMain(ctx, page);
      const loader = page.loader(frame);
      if (hasDocumentSecrets(ctx.state, page, frame, loader)) {
        const remote = await page.call(BULK_VALUE_ELEMENTS, [sel], { frame, byValue: false, read: true });
        let els = await page.elementsFrom(remote, frame, "field", 1000);
        if (els.length === 0) els = await pierce.queryAll(page, frame, sel, 1000);
        if (els.length === 0) {
          values = [];
        } else {
          const raw = await page.call(VALUES_OF_ELEMENTS, els, { frame, read: true });
          const list = Array.isArray(raw) ? raw : [];
          values = els.map((el, idx) => {
            const item = list[idx];
            if (item === null || item === undefined) return null;
            const val = String(item);
            if (!(Number.isSafeInteger(el.backendId) && el.backendId > 0) || isSecret(ctx.state, page, frame, loader, el.backendId)) return masked(val);
            return val;
          });
        }
      } else {
        const raw = await page.call(BULK_VALUES, [sel], { frame, read: true });
        values = Array.isArray(raw) ? raw.map((item) => (item === null || item === undefined ? null : String(item))) : [];
        if (values.length === 0) values = await pierce.valuesAll(page, frame, sel);
      }
    }
    return new Result({ values, selector: sel }, values.map((v) => v ?? "").join("\n"), true);
  }
  if (what === "boxes") {
    need(args, 2, "get boxes <selector>");
    const sel = args[1] as string;
    let boxes: { x: number; y: number; width: number; height: number }[];
    if (parseRef(sel)) {
      const [owner, el] = await resolve(ctx, sel);
      const [rawRect, [ox, oy]] = await Promise.all([owner.call("(el) => ardiaBrowse.rect(el)", [el], { frame: el.frame, read: true }), frameOffset(owner, el.frame)]);
      const r = record(rawRect);
      boxes = [{ x: (Number(r["x"]) || 0) + ox, y: (Number(r["y"]) || 0) + oy, width: Number(r["width"]) || 0, height: Number(r["height"]) || 0 }];
    } else {
      const frame = frameOrMain(ctx, page);
      const [raw, [ox, oy]] = await Promise.all([page.call(BULK_BOXES, [sel], { frame, read: true }), frameOffset(page, frame)]);
      let rects = Array.isArray(raw)
        ? raw.map((item) => {
            const r = record(item);
            return { x: Number(r["x"]) || 0, y: Number(r["y"]) || 0, width: Number(r["width"]) || 0, height: Number(r["height"]) || 0 };
          })
        : [];
      if (rects.length === 0) rects = await pierce.boxesAll(page, frame, sel);
      boxes = rects.map((r) => ({ x: (r["x"] ?? 0) + ox, y: (r["y"] ?? 0) + oy, width: r["width"] ?? 0, height: r["height"] ?? 0 }));
    }
    return new Result({ boxes, selector: sel }, boxes.map((b) => `${boxText(b.x)},${boxText(b.y)} ${boxText(b.width)}x${boxText(b.height)}`).join("\n"), true);
  }
  need(args, 2, `get ${what} <selector>`);
  let element: Element;
  [page, element] = await resolve(ctx, args[1] as string);
  let origin = originOf(page, element.frame);
  origin = origin && !origin.endsWith("/") ? `${origin}/` : origin;
  const frame = element.frame;
  if (what === "text") {
    const value = await page.call(TEXT_OF, [element], { frame });
    return new Result({ origin, text: value }, String(value ?? ""), true);
  }
  if (what === "html") {
    const value = await page.call("(el) => el.innerHTML", [element], { frame });
    return new Result({ origin, html: value }, String(value ?? ""), true);
  }
  if (what === "value") {
    const value = await page.call("(el) => 'value' in el ? el.value : (el.isContentEditable ? el.innerText : null)", [element], { frame });
    return new Result({ value }, value === null || value === undefined ? "" : String(value), true);
  }
  if (what === "attr") {
    need(args, 3, "get attr <selector> <name>");
    const value = await page.call("(el, n) => el.getAttribute(n)", [element, args[2]], { frame });
    return new Result({ attribute: args[2], value }, value === null || value === undefined ? "" : String(value), true);
  }
  if (what === "box") {
    const rect = record(await page.call("(el) => ardiaBrowse.rect(el)", [element], { frame }));
    const [ox, oy] = await frameOffset(page, frame);
    const box: Record<string, number> = { x: Number(rect["x"]) + ox, y: Number(rect["y"]) + oy, width: Number(rect["width"]), height: Number(rect["height"]) };
    const text = ["x", "y", "width", "height"].map((key) => `${`${key}:`.padEnd(8)}${boxText(box[key] as number)}`).join("\n");
    return new Result(box, text);
  }
  if (what === "styles") {
    const styles = record(await page.call("(el) => ardiaBrowse.styles(el)", [element], { frame }));
    return new Result({ styles }, Object.entries(styles).map(([key, value]) => `${key}: ${value}`).join("\n"));
  }
  throw new Usage(`Unknown get subcommand: ${what}`);
}

export const ELEMENT_STATES = ["visible", "hidden", "enabled", "disabled", "checked", "unchecked", "editable", "required"];
const REQUIRED = "(el) => el.required === true || el.getAttribute('aria-required') === 'true'";

export function checkedState(what: string, context: string): void {
  if (!ELEMENT_STATES.includes(what)) throw new Usage(`Unknown ${context}: ${what} (${ELEMENT_STATES.join(", ")})`);
}

export async function elementIs(page: Page, element: Element, what: string): Promise<boolean> {
  if (what === "visible" || what === "hidden") {
    const visible = Boolean(await page.call("(el) => ardiaBrowse.visible(el)", [element], { frame: element.frame }));
    return what === "visible" ? visible : !visible;
  }
  if (what === "required") return Boolean(await page.call(REQUIRED, [element], { frame: element.frame }));
  const facts = record(await page.call("(el) => ardiaBrowse.info(el)", [element], { frame: element.frame }));
  if (what === "enabled") return !facts["disabled"];
  if (what === "disabled") return Boolean(facts["disabled"]);
  if (what === "checked") return Boolean(facts["checked"]);
  if (what === "unchecked") return !facts["checked"];
  return Boolean(facts["editable"]) && !facts["disabled"];
}

export async function cmdIs(ctx: Ctx, argv: string[]): Promise<Result> {
  const [, args] = parse(argv);
  need(args, 2, "is visible|enabled|checked <selector>");
  const what = args[0] as string;
  checkedState(what, "is subcommand");
  const [page, element] = await resolve(ctx, args[1] as string);
  const origin = originOf(page, element.frame);
  const value = await elementIs(page, element, what);
  return new Result({ origin: origin ? `${origin}/` : origin, [what]: value }, value ? "true" : "false");
}

function ms(value: unknown): string {
  if (value === null || value === undefined) return "-";
  const number = Number(value);
  return number < 10 ? `${number.toFixed(1)}ms` : `${roundTo(number, 0).toFixed(0)}ms`;
}

export async function cmdVitals(ctx: Ctx, argv: string[]): Promise<Result> {
  const [, args] = parse(argv);
  const page = args.length ? await currentOrNew(ctx) : await ctx.state.page();
  if (args.length) {
    refuseOnBorrowed(ctx, page, "navigate");
    await navigate(ctx, page, normalizeUrl(args[0] as string));
  }
  const data = record(await page.call("() => ardiaBrowse.vitals()", [], { frame: page.mainFrame, read: true }));
  const react = [...page.initScripts.values()].includes("react");
  data["hydration"] = react ? await mediaHooks.hydration(page) : null;
  const hydration = record(data["hydration"] ?? {});
  const text = [
    `url: ${data["url"]}`,
    `ttfb: ${ms(data["ttfb"])}  fcp: ${ms(data["fcp"])}  lcp: ${ms(data["lcp"])}  cls: ${formatG(roundTo(Number(data["cls"]), 4))}  inp: ${ms(data["inp"])}`,
    `lcp: element: ${data["lcpElement"] || "-"}`,
    `hydration: ${ms(hydration["duration"])}  phases: ${hydration["phases"] ?? 0}  hydratedComponents: ${hydration["components"] ?? 0}`,
  ].join("\n");
  return new Result(data, text);
}

export function diffResult(before: string, after: string): Result {
  const beforeLines = splitlines(before);
  const lines = unifiedDiff(beforeLines, splitlines(after), "before", "after", "", "", 3, "");
  const additions = lines.filter((line) => line.startsWith("+") && !line.startsWith("+++")).length;
  const removals = lines.filter((line) => line.startsWith("-") && !line.startsWith("---")).length;
  const unchanged = before ? beforeLines.length - removals : 0;
  const text = lines.join("\n");
  return new Result({ diff: text, additions, removals, unchanged: Math.max(unchanged, 0), changed: lines.length > 0 }, text || "No changes", true);
}

export async function cmdDiff(ctx: Ctx, argv: string[]): Promise<Result> {
  const [, args] = parse(argv.slice(0, 1));
  need(args, 1, "diff snapshot|screenshot|url ...");
  const kind = args[0] as string;
  const rest = argv.slice(1);
  if (kind === "snapshot") {
    const [options] = parse(
      rest,
      { "--baseline": "value", "--selector": "value", "--compact": "bool", "--depth": "value", "--interactive": "bool" },
      { "-b": "--baseline", "-s": "--selector", "-c": "--compact", "-d": "--depth", "-i": "--interactive" },
    );
    const before = options["baseline"] ? readTextPy(ctx.path(options["baseline"] as string)) : (ctx.state.lastSnapshot ?? "");
    const page = await ctx.state.page();
    const [after] = await take(ctx.state, page, {
      interactive: Boolean(options["interactive"]),
      compact: Boolean(options["compact"]),
      depth: options["depth"] ? pyIntArg(options["depth"] as string) : null,
      selector: (options["selector"] as string | undefined) ?? null,
    });
    return diffResult(before, after);
  }
  if (kind === "screenshot") {
    return mediaHooks.diffScreenshot(ctx, rest);
  }
  if (kind === "url") {
    const [options, positional] = parse(
      rest,
      { "--screenshot": "bool", "--full": "bool", "--wait-until": "value", "--selector": "value", "--compact": "bool", "--depth": "value" },
      { "-s": "--selector", "-c": "--compact", "-d": "--depth" },
    );
    need(positional, 2, "diff url <url1> <url2>");
    const page = await currentOrNew(ctx);
    refuseOnBorrowed(ctx, page, "navigate");
    const shots: Uint8Array[] = [];
    const texts: string[] = [];
    for (const url of positional.slice(0, 2)) {
      await navigate(ctx, page, normalizeUrl(url), (options["wait_until"] as string | undefined) || "load");
      const [text] = await take(ctx.state, page, {
        compact: Boolean(options["compact"]),
        depth: options["depth"] ? pyIntArg(options["depth"] as string) : null,
        selector: (options["selector"] as string | undefined) ?? null,
      });
      texts.push(text);
      if (options["screenshot"]) shots.push(await mediaHooks.capturePng(page, Boolean(options["full"])));
    }
    const result = diffResult(texts[0] as string, texts[1] as string);
    if (shots.length) (result.data as Record<string, unknown>)["screenshot"] = mediaHooks.comparePngs(shots[0] as Uint8Array, shots[1] as Uint8Array);
    return result;
  }
  throw new Usage(`Unknown diff kind: ${kind} (snapshot, screenshot, url)`);
}

register("get", cmdGet);
register("is", cmdIs);
register("vitals", cmdVitals);
register("diff", cmdDiff);
