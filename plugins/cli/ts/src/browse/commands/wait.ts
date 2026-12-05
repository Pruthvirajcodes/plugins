import { formatG } from "../../pylib/format.ts";
import { reprStr } from "../../py.ts";
import { dumps } from "../../json.ts";
import { evaluateMain } from "../act/react.ts";
import { evaluateIsolated } from "./pagejs.ts";
import { pyTruthy } from "../cdp/pyvalue.ts";
import { sleep } from "../cdp/cancel.ts";
import { BrowseError, Usage } from "../daemon-errors.ts";
import { pyValue, Result } from "../daemon/render.ts";
import { MAX_GIVEN, plainNumber } from "../limits.ts";
import { flag } from "../metrics.ts";
import * as pierce from "../state/pierce.ts";
import { isBareRef, parseRef } from "../state/refs.ts";
import { NTH_SUFFIX } from "../state/state.ts";
import type { Element, Page } from "../state/page.ts";
import { monotonic, waitPageEvents, waitUntil } from "../state/wait.ts";
import { waitDownload } from "./act.ts";
import { globMatch, waitForLoad } from "./core.ts";
import { type Ctx } from "./ctx.ts";
import { register } from "./index.ts";
import { need, parse } from "./parse.ts";
import { frameOrMain } from "./shared.ts";

const URL_EVENTS = new Set(["Page.frameNavigated", "Page.navigatedWithinDocument"]);
const WAIT_BACKOFF = [0.025, 0.05, 0.1];
const VALID_STATES = new Set(["visible", "hidden", "attached", "detached"]);

const STATE_BY_SELECTOR = `(s, needVisible) => {
  const el = ardiaBrowse.query(s);
  if (!el) return null;
  if (!needVisible) return "present";
  return ardiaBrowse.visible(el) ? "visible" : "hidden";
}`;

const TEXT_BY_SELECTOR = `(s, wanted, exact) => {
  const el = ardiaBrowse.query(s);
  if (!el) return null;
  const text = (el.innerText != null ? el.innerText : el.textContent || "").trim();
  return { matched: exact ? text === wanted : text.includes(wanted), text };
}`;
const REGEX_BY_SELECTOR = `(s, source, flags) => {
  const el = ardiaBrowse.query(s);
  if (!el) return null;
  const text = (el.innerText != null ? el.innerText : el.textContent || "").trim();
  const re = new RegExp(source, flags);
  re.lastIndex = 0;
  return { matched: re.test(text), text };
}`;
const TEXT_OF_ELEMENT = `(el, wanted, exact) => {
  const text = (el.innerText != null ? el.innerText : el.textContent || "").trim();
  return { matched: exact ? text === wanted : text.includes(wanted), text };
}`;
const REGEX_OF_ELEMENT = `(el, source, flags) => {
  const text = (el.innerText != null ? el.innerText : el.textContent || "").trim();
  const re = new RegExp(source, flags);
  re.lastIndex = 0;
  return { matched: re.test(text), text };
}`;
const BODY_REGEX = `(source, flags) => {
  const text = document.body ? document.body.innerText : "";
  const re = new RegExp(source, flags);
  re.lastIndex = 0;
  const hit = re.exec(text);
  return hit ? { text: hit[0] } : null;
}`;

type TextQuery =
  | { kind: "text"; wanted: string; exact: boolean }
  | { kind: "regex"; source: string; flags: string };

function validatedRegex(source: string, rawFlags: unknown): [string, string] {
  const flags = typeof rawFlags === "string" ? rawFlags : "";
  try {
    new RegExp(source, flags);
  } catch (error) {
    throw new Usage(`Invalid --regex pattern: ${error instanceof Error ? error.message : String(error)}`);
  }
  return [source, flags];
}

export async function cmdWait(ctx: Ctx, argv: string[]): Promise<Result> {
  const [options, args] = parse(
    argv,
    { "--text": "value", "--exact": "bool", "--regex": "value", "--flags": "value", "--url": "value", "--load": "value", "--fn": "value", "--state": "value", "--timeout": "value", "--download": "bool", "--isolated": "bool", "--main-world": "bool" },
    { "-t": "--text", "-u": "--url", "-l": "--load", "-f": "--fn" },
  );
  if (options["text"] !== undefined && options["regex"] !== undefined) throw new Usage("give --text or --regex, not both");
  if (options["flags"] !== undefined && options["regex"] === undefined) throw new Usage("--flags only goes with --regex");
  if (options["exact"] && options["text"] === undefined) throw new Usage("--exact only goes with --text");
  if (options["state"] !== undefined && (options["text"] !== undefined || options["regex"] !== undefined)) throw new Usage("--state doesn't go with --text or --regex");
  if ((options["text"] !== undefined || options["regex"] !== undefined) && args.length > 1) throw new Usage("wait --text/--regex takes at most one selector");
  const rawTimeout = options["timeout"];
  const timeout = rawTimeout !== undefined ? Number(rawTimeout) / 1000 : ctx.timeout;
  if (rawTimeout !== undefined && (String(rawTimeout).trim() === "" || !Number.isFinite(timeout) || timeout < 0)) {
    throw new Usage(`--timeout takes milliseconds, not ${rawTimeout}`);
  }
  const plain = Object.keys(options).length === 0 && args.length > 0 ? plainNumber(args[0] as string) : undefined;
  if ((rawTimeout !== undefined && timeout > MAX_GIVEN) || (plain !== undefined && plain / 1000 > MAX_GIVEN)) {
    throw new Usage(`waits are capped at one day (${Math.trunc(MAX_GIVEN * 1000)} ms); wait again for longer`);
  }
  if (options["download"]) {
    const path = args.length > 0 ? ctx.path(args[0] as string) : null;
    const saved = await waitDownload(ctx, null, path, timeout);
    return new Result({ path: saved, waited: "download" }, `✓ Downloaded to ${saved}`);
  }
  if (plain !== undefined) {
    await sleep(plain / 1000);
    return new Result({ ms: Math.trunc(plain), waited: "timeout" });
  }
  const page = await ctx.state.page();
  if ((options["text"] !== undefined || options["regex"] !== undefined) && args.length > 0) {
    const selector = args[0] as string;
    if (!parseRef(selector) && NTH_SUFFIX.test(selector)) flag("selector_nth", true);
    let query: TextQuery;
    let label: string;
    if (options["regex"] !== undefined) {
      const [source, flags] = validatedRegex(options["regex"] as string, options["flags"]);
      query = { kind: "regex", source, flags };
      label = `${selector} text matching /${source}/${flags}`;
    } else {
      const wanted = options["text"] as string;
      const exact = Boolean(options["exact"]);
      query = { kind: "text", wanted, exact };
      label = `${selector} text ${reprStr(wanted)}`;
    }
    const found = (await waitProgressive((tries, deadline) => selectorText(ctx, page, selector, query, tries, deadline), timeout, label)) as { text: string };
    return new Result({ selector, text: found.text, waited: "text" }, found.text, true);
  }
  if (options["regex"] !== undefined) {
    const [source, flags] = validatedRegex(options["regex"] as string, options["flags"]);
    const found = (await waitUntil(
      async () => {
        try {
          const hit = await page.call(BODY_REGEX, [source, flags], { frame: page.mainFrame, read: true });
          return hit !== null && typeof hit === "object" && "text" in hit ? { text: String((hit as { text: unknown }).text ?? "") } : null;
        } catch (error) {
          if (error instanceof BrowseError && error.code === "document_changed") return null;
          throw error;
        }
      },
      timeout,
      0.1,
      `text matching /${source}/${flags}`,
    )) as { text: string };
    return new Result({ text: found.text, waited: "text" }, found.text, true);
  }
  if (options["text"] !== undefined) {
    const wanted = options["text"] as string;
    const exact = Boolean(options["exact"]);
    await waitUntil(
      () =>
        page.call(
          exact ? "(t) => !!document.body && document.body.innerText.trim() === t" : "(t) => !!document.body && document.body.innerText.includes(t)",
          [wanted],
          { frame: page.mainFrame, read: true },
        ),
      timeout,
      0.1,
      `text ${reprStr(wanted)}`,
    );
    return new Result({ text: wanted, waited: "text" }, wanted);
  }
  if (options["url"] !== undefined) {
    const pattern = options["url"] as string;
    let fromEvent = false;
    await waitPageEvents(
      page,
      URL_EVENTS,
      async () => {
        if (fromEvent) {
          fromEvent = false;
          if (page.mainFrame !== null) return globMatch(pattern, page.url);
        }
        await page.refreshFrames();
        return globMatch(pattern, page.url);
      },
      timeout,
      0.1,
      `the URL to match ${pattern}`,
      (method, params) => {
        if (method === "Page.frameNavigated") {
          const frame = params["frame"];
          if (typeof frame === "object" && frame !== null && (frame as Record<string, unknown>)["parentId"]) return false;
        } else if (method === "Page.navigatedWithinDocument") {
          if (page.mainFrame !== null && params["frameId"] !== page.mainFrame) return false;
        }
        fromEvent = true;
        return true;
      },
    );
    return new Result({ url: page.url, waited: "url" }, page.url);
  }
  if (options["load"] !== undefined) {
    const until = options["load"] as string;
    if (!["load", "domcontentloaded", "networkidle"].includes(until)) throw new Usage("--load takes load, domcontentloaded or networkidle");
    await page.refreshFrames();
    await waitForLoad(page, page.loader(page.mainFrame), timeout, until);
    return new Result({ state: until });
  }
  if (options["fn"] !== undefined) {
    const expression = options["fn"] as string;
    const found = (await waitUntil(
      async () => {
        const value = options["isolated"] ? await evaluateIsolated(page, expression) : await evaluateMain(page, expression);
        return pyTruthy(value) ? { value } : null;
      },
      timeout,
      0.1,
      `${expression} to be truthy`,
    )) as { value: unknown };
    return new Result({ result: found.value }, dumps(pyValue(found.value), "indented"));
  }
  need(args, 1, "wait <selector|ms> | --text | --url | --load | --fn");
  const selector = args[0] as string;
  const wanted = options["state"] === undefined ? "visible" : String(options["state"]);
  if (!VALID_STATES.has(wanted)) throw new Usage(`--state takes visible, hidden, attached or detached, not ${wanted}`);
  if (!parseRef(selector) && NTH_SUFFIX.test(selector)) flag("selector_nth", true);
  await waitProgressive((tries, deadline) => selectorState(ctx, page, selector, wanted, tries, deadline), timeout, `${selector} to be ${wanted}`);
  return new Result({ selector, waited: "selector" });
}

async function waitProgressive<T>(check: (tries: number, deadline: number) => Promise<T>, timeout: number, what: string): Promise<T> {
  const deadline = monotonic() + timeout;
  for (let tries = 0; ; tries += 1) {
    const value = await check(tries, deadline);
    if (value) return value;
    const left = deadline - monotonic();
    if (left <= 0) throw new BrowseError(`Timed out after ${formatG(timeout * 1000)}ms waiting for ${what}`, null, "timeout");
    const step = WAIT_BACKOFF[Math.min(tries, WAIT_BACKOFF.length - 1)] as number;
    await sleep(Math.min(step, left));
  }
}

async function selectorText(ctx: Ctx, page: Page, selector: string, query: TextQuery, tries = 0, deadline = 0): Promise<{ text: string } | null> {
  const ref = parseRef(selector);
  let owner: Page;
  let element: Element;
  if (!ref) {
    const frame = frameOrMain(ctx, page);
    try {
      const fast =
        query.kind === "regex"
          ? await page.call(REGEX_BY_SELECTOR, [selector, query.source, query.flags], { frame, read: true })
          : await page.call(TEXT_BY_SELECTOR, [selector, query.wanted, query.exact], { frame, read: true });
      if (fast !== null && typeof fast === "object" && "matched" in fast) {
        const hit = fast as { matched: unknown; text: unknown };
        return hit.matched ? { text: String(hit.text ?? "") } : null;
      }
    } catch (error) {
      if (error instanceof BrowseError && error.code === "page_script_error") throw new BrowseError(`Invalid selector ${selector}: ${error.text}`, null, error.code);
      if (error instanceof BrowseError && (error.code === "document_changed" || error.code === "not_found")) return null;
      throw error;
    }
    if (tries === 1 && monotonic() < deadline) return null;
    let pierced: Element | null;
    try {
      pierced = await pierce.queryOne(page, frame, selector);
    } catch (error) {
      if (error instanceof BrowseError && (error.code === "document_changed" || error.code === "not_found")) return null;
      throw error;
    }
    if (pierced === null) return null;
    owner = page;
    element = pierced;
  } else {
    try {
      [owner, element] = await ctx.state.locate(selector, page);
    } catch (error) {
      if (error instanceof BrowseError && (error.code === "not_found" || error.code === "document_changed")) return null;
      throw error;
    }
  }
  try {
    const checked =
      query.kind === "regex"
        ? await owner.call(REGEX_OF_ELEMENT, [element, query.source, query.flags], { frame: element.frame, read: true })
        : await owner.call(TEXT_OF_ELEMENT, [element, query.wanted, query.exact], { frame: element.frame, read: true });
    if (checked !== null && typeof checked === "object" && "matched" in checked) {
      const hit = checked as { matched: unknown; text: unknown };
      return hit.matched ? { text: String(hit.text ?? "") } : null;
    }
    return null;
  } catch (error) {
    if (error instanceof BrowseError && (error.code === "document_changed" || error.code === "not_found")) return null;
    throw error;
  }
}

async function selectorState(ctx: Ctx, page: Page, selector: string, wanted: string, tries = 0, deadline = 0): Promise<boolean> {
  const ref = parseRef(selector);
  const absentMatches = wanted === "hidden" || wanted === "detached";
  const needVisible = wanted === "visible" || wanted === "hidden";
  if (!ref) {
    const frame = frameOrMain(ctx, page);
    try {
      const fast = await page.call(STATE_BY_SELECTOR, [selector, needVisible], { frame, read: true });
      if (fast === "present") return wanted === "attached";
      if (fast === "visible") return wanted === "visible" || wanted === "attached";
      if (fast === "hidden") return wanted === "hidden" || wanted === "attached";
    } catch (error) {
      if (error instanceof BrowseError && error.code === "page_script_error") throw new BrowseError(`Invalid selector ${selector}: ${error.text}`, null, error.code);
      if (error instanceof BrowseError && error.code === "not_found") return absentMatches;
      throw error;
    }
    if (!absentMatches && tries === 1 && monotonic() < deadline) return false;
    let pierced: Element | null;
    try {
      pierced = await pierce.queryOne(page, frame, selector);
    } catch (error) {
      if (error instanceof BrowseError && error.code === "not_found") return absentMatches;
      throw error;
    }
    if (pierced === null) return absentMatches;
    if (wanted === "attached") return true;
    if (wanted === "detached") return false;
    const visible = pyTruthy(await page.call("(el) => ardiaBrowse.visible(el)", [pierced], { frame: pierced.frame, read: true }));
    return wanted === "visible" ? visible : !visible;
  }
  let found: [Page, Element];
  try {
    found = !isBareRef(selector) ? await ctx.state.resolveRef(ref) : await ctx.state.locate(selector, page);
  } catch (error) {
    if (error instanceof BrowseError && (error.code === "not_found" || error.code === "stale_ref" || error.code === "vocab_superseded")) return absentMatches;
    throw error;
  }
  if (wanted === "attached") return true;
  if (wanted === "detached") return false;
  const [owner, element] = found;
  const visible = pyTruthy(await owner.call("(el) => ardiaBrowse.visible(el)", [element], { frame: element.frame, read: true }));
  return wanted === "visible" ? visible : !visible;
}

register("wait", cmdWait);
