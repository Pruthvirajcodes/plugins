import { Cancelled, checkCancelled } from "../cdp/cancel.ts";
import { BrowseError, CdpError, ConnectionLost } from "../daemon-errors.ts";
import { SNAPSHOT_BOXLESS, SNAPSHOT_FIELD_VALUE } from "../js/index.ts";
import { add, count, flag } from "../metrics.ts";
import type { Element, Page } from "../state/page.ts";
import { quiet } from "../state/page.ts";
import * as pierce from "../state/pierce.ts";
import { record } from "../state/records.ts";
import { parseRef, type Ref, Refs, type Snapshots } from "../state/refs.ts";
import { isSecret, masked, secretVersion } from "../state/secrets.ts";
import type { State } from "../state/state.ts";
import { SNAPSHOT_FROM, snapshotBackends, snapshotRefused } from "./domsnapshot.ts";
import { Prober, pruneHidden } from "./probe.ts";
import { axReader, maskSensitive } from "./mask.ts";
import { ancestryOf, buildTree, clipped, INTERACTIVE, isAxList, MAX_SCOPES, Node, REF_ROLES, walk, walkInContext } from "./tree.ts";

export const CLICKABLES = `() => {
  if (!globalThis.ardiaBrowseBackends) Object.defineProperty(globalThis, "ardiaBrowseBackends", { value: new WeakMap() });
  const backends = globalThis.ardiaBrowseBackends;
  const found = ardiaBrowse.clickables();
  const known = [];
  const fresh = [];
  const hints = [];
  found.elements.forEach((el, index) => {
    const backend = backends.get(el);
    if (backend) known.push([backend, found.hints[index]]);
    else {
      fresh.push(el);
      hints.push(found.hints[index]);
    }
  });
  globalThis.ardiaBrowseFresh = fresh;
  return { known, hints, fresh: fresh.length, title: document.title };
}`;
const FRESH_ELEMENTS = "() => globalThis.ardiaBrowseFresh || []";
const KEEP_BACKENDS = "(ids, ...els) => { els.forEach((el, index) => globalThis.ardiaBrowseBackends.set(el, ids[index])); globalThis.ardiaBrowseFresh = null; return els.length; }";
const BACKENDS_OF = `(name, limit) => {
  if (!globalThis.ardiaBrowseBackends) Object.defineProperty(globalThis, "ardiaBrowseBackends", { value: new WeakMap() });
  const backends = globalThis.ardiaBrowseBackends;
  const fresh = [];
  const ids = Array.from(globalThis[name] || []).slice(0, limit).map((el) => {
    const backend = (el && backends.get(el)) || 0;
    if (!backend) fresh.push(el);
    return backend;
  });
  globalThis.ardiaBrowseFresh = fresh;
  return ids;
}`;

async function freshBackends(page: Page, frame: string, limit: number, count: number): Promise<number[]> {
  if (count >= SNAPSHOT_FROM && !snapshotRefused(page)) {
    const ids = await snapshotBackends(page, frame, limit);
    if (ids !== null) return ids;
  }
  const remote = await page.call(FRESH_ELEMENTS, [], { frame, byValue: false, read: true });
  const elements = await page.elementsFrom(remote, frame, "element", limit);
  if (elements.length > 0) await page.call(KEEP_BACKENDS, [elements.map((element) => element.backendId), ...elements], { frame, read: true });
  return elements.map((element) => element.backendId);
}

export async function backendsOf(page: Page, frame: string, name: string, limit: number): Promise<number[]> {
  const found = await page.call(BACKENDS_OF, [name, limit], { frame, read: true });
  const ids = (Array.isArray(found) ? found : []).map((id) => (typeof id === "number" && id > 0 ? id : 0));
  const missing = ids.filter((id) => id === 0).length;
  if (missing === 0) return ids;
  const fresh = await freshBackends(page, frame, limit, missing);
  let at = 0;
  return ids.map((id) => (id > 0 ? id : (fresh[at++] ?? 0)));
}
export const INNER_TEXT = "(el) => (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim()";
const BATCH_INNER_TEXT = "(...els) => els.map((el) => { try { return (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim(); } catch { return ''; } })";
const BATCH_LINK_URLS = "(...els) => els.map((el) => { try { return el.href || null; } catch { return null; } })";
const BATCH_FIELD_VALUES = `(...els) => { const one = ${SNAPSHOT_FIELD_VALUE}; return els.map((el) => { try { return one(el); } catch { return null; } }); }`;
const BATCH_CHUNK = 64;

function isTimeoutError(error: unknown): boolean {
  return (error instanceof BrowseError && error.code === "timeout") || (error instanceof CdpError && /timed out|timeout|busy/iu.test(error.cdpMessage));
}

export async function settledAll(work: Promise<unknown>[]): Promise<void> {
  await Promise.allSettled(work);
  checkCancelled();
}

export const collectedTitles = new WeakMap<Node[], string>();
const frameTitles = new WeakMap<Map<number, string[]>, string>();

export async function clickableMap(page: Page, frame: string): Promise<Map<number, string[]>> {
  const out = new Map<number, string[]>();
  try {
    const found = record(await page.call(CLICKABLES, [], { frame, read: true }));
    if (typeof found["title"] === "string") frameTitles.set(out, found["title"]);
    for (const pair of Array.isArray(found["known"]) ? found["known"] : []) {
      if (Array.isArray(pair) && typeof pair[0] === "number" && Array.isArray(pair[1])) out.set(pair[0], pair[1] as string[]);
    }
    const hints = Array.isArray(found["hints"]) ? found["hints"] : [];
    if (Number(found["fresh"]) > 0) {
      const ids = await freshBackends(page, frame, 300, Number(found["fresh"]));
      ids.forEach((id, index) => {
        if (id > 0 && index < hints.length) out.set(id, hints[index] as string[]);
      });
    }
  } catch (error) {
    if (quiet(error)) return out;
    throw error;
  }
  return out;
}

export async function boxless(page: Page, frame: string): Promise<Set<number>> {
  try {
    const remote = await page.call(SNAPSHOT_BOXLESS, [], { frame, byValue: false, read: true });
    return new Set((await page.elementsFrom(remote, frame, "control")).map((element) => element.backendId));
  } catch (error) {
    if (quiet(error)) return new Set();
    throw error;
  }
}

export async function linkUrls(page: Page, nodes: readonly Node[], frame: string): Promise<void> {
  const seen = new Set<Node>();
  const links: Node[] = [];
  for (const node of walk(nodes)) {
    if (seen.has(node)) continue;
    seen.add(node);
    if (node.role === "link" && node.backend !== null && node.frame === frame) links.push(node);
  }
  if (links.length === 0) return;
  const readOne = async (node: Node, element: Element): Promise<void> => {
    node.url = (await page.call("(el) => el.href || null", [element], { frame, read: true })) as string | null;
  };
  if (links.length === 1) {
    const node = links[0]!;
    const element = await page.resolveBackend(node.backend as number, frame, "link");
    if (element !== null) await readOne(node, element);
    return;
  }
  const resolved = await mapLimited(links, 16, async (node) => {
    try {
      return { node, element: await page.resolveBackend(node.backend as number, frame, "link") };
    } catch (error) {
      if (!quiet(error)) throw error;
      return { node, element: null };
    }
  });
  const present = resolved.filter((item): item is { node: Node; element: Element } => item.element !== null);
  for (let start = 0; start < present.length; start += BATCH_CHUNK) {
    const chunk = present.slice(start, start + BATCH_CHUNK);
    try {
      const urls = await page.call(BATCH_LINK_URLS, chunk.map((item) => item.element), { frame, read: true });
      if (Array.isArray(urls)) {
        chunk.forEach((item, index) => {
          item.node.url = (urls[index] ?? null) as string | null;
        });
        continue;
      }
    } catch (error) {
      if (error instanceof ConnectionLost || error instanceof Cancelled) throw error;
      if (isTimeoutError(error)) break;
    }
    await mapLimited(chunk, 16, async (item) => {
      try {
        await readOne(item.node, item.element);
      } catch (error) {
        if (!quiet(error)) throw error;
      }
    });
  }
}

export type CollectOptions = { modal?: boolean; visible?: boolean; cached?: boolean };
export type Collected = { modal: Node | null; hiddenDropped: number; closedRoots: number; oopifFrames: number };
export const collectedInfo = new WeakMap<Node[], Collected>();
type CollectSink = { loaders: Map<string, string | null>; identity: Identity; tally: { dropped: number } | null };

const SNAPSHOT_CACHE_TTL_MS = 5000;
const SNAPSHOT_CACHE_MAX = 4;

type DomEpoch = {
  epoch: number;
  url: string;
  title: string;
  sx: number;
  sy: number;
  vw: number;
  vh: number;
  activeTag: string;
  activeId: string;
  formHash: number;
  styleHash: number;
};

type CachedSnapshot = {
  state: State;
  nodes: Node[];
  title: string | undefined;
  info: Collected | null;
  identity: Identity;
  loader: string | null;
  session: string | null;
  mutationEpoch: number;
  secretVer: number;
  domEpoch: DomEpoch;
  at: number;
};

const snapshotCache = new WeakMap<Page, Map<string, CachedSnapshot>>();

const DOM_EPOCH_PROBE = `() => {
  const key = "__ardiaDomEpoch";
  const seqKey = "__ardiaDomEpochSeq";
  let state = globalThis[key];
  if (!state) {
    const base = (Number(globalThis[seqKey]) || 0) + 1000000;
    globalThis[seqKey] = base;
    const next = { epoch: base + 1, timer: 0 };
    const bump = () => { next.epoch += 1; };
    const events = ["input", "change", "focus", "blur", "toggle", "scroll", "resize", "hashchange", "popstate", "transitionend", "animationend", "load", "pointerover", "play", "pause", "ended"];
    try {
      const obs = new MutationObserver(bump);
      obs.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
      for (const ev of events) window.addEventListener(ev, bump, { capture: true, passive: true });
      next.obs = obs;
      next.stop = () => {
        try { obs.disconnect(); } catch {}
        for (const ev of events) {
          try { window.removeEventListener(ev, bump, { capture: true }); } catch {}
        }
        try { delete globalThis[key]; } catch {}
      };
    } catch {
      return null;
    }
    Object.defineProperty(globalThis, key, { value: next, configurable: true });
    state = next;
  }
  if (state.timer) clearTimeout(state.timer);
  state.timer = setTimeout(() => { state.stop && state.stop(); }, 6000);
  if (typeof document.getAnimations === "function" && document.getAnimations().length > 0) return null;
  const all = document.querySelectorAll("*");
  if (all.length > 4000) return null;
  for (let i = 0; i < all.length; i += 1) {
    const el = all[i];
    if (el.shadowRoot || (el.localName && el.localName.includes("-"))) return null;
  }
  const fields = document.querySelectorAll("input,textarea,select,form,fieldset");
  let formHash = 2166136261;
  if (fields.length > 256) {
    formHash = -1;
  } else {
    for (let i = 0; i < fields.length; i += 1) {
      const el = fields[i];
      const sel = el.multiple && el.selectedOptions ? Array.from(el.selectedOptions, (o) => o.index).join(",") : String(el.selectedIndex ?? -1);
      const valid = el.validity ? (el.validity.valid ? "1" : "0") : typeof el.matches === "function" ? (el.matches(":invalid") ? "0" : "1") : "";
      const s = (el.tagName || "") + "|" + (el.type || "") + "|" + (el.value ?? "") + "|" + (el.checked ? "1" : "0") + (el.indeterminate ? "m" : "") + "|" + sel + "|" + (el.disabled ? "1" : "0") + "|" + valid;
      for (let j = 0; j < s.length; j += 1) {
        formHash ^= s.charCodeAt(j);
        formHash = Math.imul(formHash, 16777619) >>> 0;
      }
    }
  }
  let styleHash = 2166136261;
  let ruleCount = 0;
  const hashSheet = (sheet, mustRead) => {
    const head = (sheet.disabled ? "1" : "0") + "|" + (sheet.href || "");
    for (let j = 0; j < head.length; j += 1) {
      styleHash ^= head.charCodeAt(j);
      styleHash = Math.imul(styleHash, 16777619) >>> 0;
    }
    try {
      const rules = sheet.cssRules;
      if (rules) {
        ruleCount += rules.length;
        if (ruleCount > 512) return false;
        for (let r = 0; r < rules.length; r += 1) {
          const text = rules[r].cssText || "";
          for (let j = 0; j < text.length; j += 1) {
            styleHash ^= text.charCodeAt(j);
            styleHash = Math.imul(styleHash, 16777619) >>> 0;
          }
        }
      }
    } catch {
      if (mustRead) return false;
    }
    return true;
  };
  const sheets = document.styleSheets;
  for (let i = 0; i < sheets.length; i += 1) {
    if (!hashSheet(sheets[i], false)) return null;
  }
  const adopted = document.adoptedStyleSheets;
  if (adopted && adopted.length) {
    styleHash ^= adopted.length;
    styleHash = Math.imul(styleHash, 16777619) >>> 0;
    for (let i = 0; i < adopted.length; i += 1) {
      if (!hashSheet(adopted[i], true)) return null;
    }
  }
  const active = document.activeElement;
  return {
    epoch: state.epoch,
    url: String(location.href || ""),
    title: String(document.title || ""),
    sx: Math.round(window.scrollX || 0),
    sy: Math.round(window.scrollY || 0),
    vw: Math.round(window.innerWidth || 0),
    vh: Math.round(window.innerHeight || 0),
    activeTag: active ? String(active.tagName || "") : "",
    activeId: active ? String(active.id || "") : "",
    formHash,
    styleHash,
  };
}`;

function cloneNode(node: Node): Node {
  return new Node(
    node.role,
    node.name,
    node.value,
    new Map(node.props),
    node.backend,
    node.children.map(cloneNode),
    node.ref,
    node.hints === null ? null : [...node.hints],
    node.url,
    node.frame,
    node.boxless,
  );
}

function cloneNodes(nodes: readonly Node[]): Node[] {
  return nodes.map(cloneNode);
}

function parseDomEpoch(raw: unknown): DomEpoch | null {
  if (raw === null || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj["epoch"] !== "number" ||
    typeof obj["url"] !== "string" ||
    typeof obj["title"] !== "string" ||
    typeof obj["sx"] !== "number" ||
    typeof obj["sy"] !== "number" ||
    typeof obj["vw"] !== "number" ||
    typeof obj["vh"] !== "number" ||
    typeof obj["activeTag"] !== "string" ||
    typeof obj["activeId"] !== "string" ||
    typeof obj["formHash"] !== "number" ||
    typeof obj["styleHash"] !== "number"
  ) {
    return null;
  }
  return obj as DomEpoch;
}

function sameDomEpoch(a: DomEpoch, b: DomEpoch): boolean {
  return (
    a.epoch === b.epoch &&
    a.url === b.url &&
    a.title === b.title &&
    a.sx === b.sx &&
    a.sy === b.sy &&
    a.vw === b.vw &&
    a.vh === b.vh &&
    a.activeTag === b.activeTag &&
    a.activeId === b.activeId &&
    a.formHash === b.formHash &&
    a.formHash >= 0 &&
    a.styleHash === b.styleHash
  );
}

async function probeDomEpoch(page: Page, frame: string): Promise<DomEpoch | null> {
  try {
    return parseDomEpoch(await page.call(DOM_EPOCH_PROBE, [], { frame, read: true }));
  } catch (error) {
    if (quiet(error)) return null;
    throw error;
  }
}

type RawAxFrame = { raw: Record<string, unknown>[]; read: { loader: string | null; session: string | null } };

async function fetchAxTree(page: Page, frame: string): Promise<RawAxFrame> {
  const session = page.sessionFor(frame);
  const read = { loader: page.loader(frame), session };
  const result = await page.send("Accessibility.getFullAXTree", { frameId: frame }, { timeout: 60, session });
  return { raw: isAxList(result["nodes"]) ? result["nodes"] : [], read };
}

function buildFrameNodes(
  frame: string,
  ax: RawAxFrame,
  scopes: number[] | null = null,
  hidden: ReadonlySet<number> | null = null,
  sink: CollectSink | null = null,
): Node[] {
  let raw = ax.raw;
  if (hidden !== null && hidden.size > 0) {
    const cut = pruneHidden(raw, hidden);
    raw = cut.nodes;
    if (sink?.tally !== null && sink?.tally !== undefined) sink.tally.dropped += cut.dropped;
  }
  let nodes: Node[];
  if (scopes === null) nodes = buildTree(raw);
  else {
    nodes = [];
    const seen = new Set<number | null>();
    for (const backend of scopes) {
      if (seen.has(backend)) continue;
      const found = buildTree(raw, backend);
      for (const node of walk(found)) seen.add(node.backend);
      nodes.push(...found);
    }
  }
  for (const node of walk(nodes)) node.frame = frame;
  sink?.loaders.set(frame, ax.read.loader);
  sink?.identity.set(frame, ax.read);
  return nodes;
}

export async function frameNodes(page: Page, frame: string, scopes: number[] | null = null, hidden: ReadonlySet<number> | null = null): Promise<Node[]> {
  return buildFrameNodes(frame, await fetchAxTree(page, frame), scopes, hidden);
}

export async function scopeElements(state: State, page: Page, selector: string): Promise<[string, Element[]]> {
  if (parseRef(selector)) {
    const [, element] = await state.locate(selector, page);
    return [element.frame, [element]];
  }
  const frame = (state.frameFor(page) || page.mainFrame) as string;
  let remote: unknown;
  try {
    remote = await page.call("(s) => ardiaBrowse.queryAll(s)", [selector], { frame, byValue: false, read: true });
  } catch (error) {
    if (error instanceof BrowseError && !(error instanceof ConnectionLost)) throw new BrowseError(`Invalid selector ${selector}: ${error.text}`);
    throw error;
  }
  let elements = await page.elementsFrom(remote, frame, selector, MAX_SCOPES);
  if (elements.length === 0) elements = await pierce.queryAll(page, frame, selector, MAX_SCOPES);
  if (elements.length === 0) {
    throw new BrowseError(`Element not found: ${selector}. Verify the selector, role, or name is correct and the element exists in the DOM.`, null, "not_found");
  }
  return [frame, elements];
}

function applyFieldValue(node: Node, raw: unknown): void {
  if (raw === null || typeof raw !== "object") return;
  const found = record(raw);
  if (found["type"]) node.props.set("inputType", found["type"]);
  if (found["value"] !== null && found["value"] !== undefined) node.value = clipped(String(found["value"]));
  if (found["required"]) node.props.set("required", true);
}

export async function fieldValues(page: Page, nodes: readonly Node[]): Promise<void> {
  const fields = [...walk(nodes)].filter((node) => node.props.get("inputType") && node.backend !== null);
  if (fields.length === 0) return;
  const byFrame = new Map<string, Node[]>();
  for (const node of fields) {
    const frame = node.frame as string;
    let list = byFrame.get(frame);
    if (list === undefined) {
      list = [];
      byFrame.set(frame, list);
    }
    list.push(node);
  }
  await settledAll(
    [...byFrame].map(async ([frame, list]) => {
      if (list.length === 1) {
        const node = list[0]!;
        const element = await page.resolveBackend(node.backend as number, frame, "field");
        if (element === null) return;
        applyFieldValue(node, await page.call(SNAPSHOT_FIELD_VALUE, [element], { frame, read: true }));
        return;
      }
      const resolved = new Array<{ node: Node; element: Element } | null>(list.length).fill(null);
      await settledAll(
        list.map(async (node, index) => {
          const element = await page.resolveBackend(node.backend as number, frame, "field");
          if (element !== null) resolved[index] = { node, element };
        }),
      );
      const present = resolved.filter((item): item is { node: Node; element: Element } => item !== null);
      for (let start = 0; start < present.length; start += BATCH_CHUNK) {
        const chunk = present.slice(start, start + BATCH_CHUNK);
        try {
          const found = await page.call(BATCH_FIELD_VALUES, chunk.map((item) => item.element), { frame, read: true });
          if (Array.isArray(found)) {
            chunk.forEach((item, index) => applyFieldValue(item.node, found[index]));
            continue;
          }
        } catch (error) {
          if (error instanceof ConnectionLost || error instanceof Cancelled) throw error;
          if (isTimeoutError(error)) break;
        }
        await settledAll(
          chunk.map(async (item) => {
            applyFieldValue(item.node, await page.call(SNAPSHOT_FIELD_VALUE, [item.element], { frame, read: true }));
          }),
        );
      }
    }),
  );
}

function isOopif(page: Page, frame: string): boolean {
  return page.frameSessions.has(frame);
}

export const MAX_FRAME_DEPTH = 8;

export type Stitched = { oopifs: number; frames: number };

async function mapLimited<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  let failure: { error: unknown } | null = null;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length && failure === null) {
      const index = next++;
      try {
        results[index] = await work(items[index]!);
      } catch (error) {
        if (failure === null) failure = { error };
      }
    }
  });
  await Promise.allSettled(workers);
  if (failure !== null) throw (failure as { error: unknown }).error;
  return results;
}

export async function stitchFrames(page: Page, nodes: Node[], frame: string, prober: Prober | null = null, sink: CollectSink | null = null): Promise<Stitched> {
  let frontier: Node[] = [...walk(nodes)].filter((node) => (node.role === "Iframe" || node.role === "iframe") && node.backend !== null);
  const seen = new Set<string>([frame]);
  let crossings = 0;
  let stitched = 0;
  for (let depth = 0; depth < MAX_FRAME_DEPTH && frontier.length > 0; depth += 1) {
    const described = await mapLimited(frontier, 16, async (node) => {
      try {
        const info = await page.send("DOM.describeNode", { backendNodeId: node.backend }, { session: page.sessionFor(node.frame) });
        return { node, child: record(info["node"])["frameId"] };
      } catch (error) {
        if (!quiet(error)) throw error;
        return { node, child: null };
      }
    });
    const targets: { node: Node; child: string; ok: boolean }[] = [];
    for (const item of described) {
      if (typeof item.child !== "string" || !item.child || !page.frames.has(item.child) || seen.has(item.child)) continue;
      seen.add(item.child);
      targets.push({ node: item.node, child: item.child, ok: false });
    }
    const nextFrontier: Node[] = [];
    await mapLimited(targets, 16, async (target) => {
      const [probeOutcome, axOutcome] = await Promise.allSettled([
        prober === null ? Promise.resolve(null) : prober.frame(target.child),
        fetchAxTree(page, target.child),
      ]);
      for (const outcome of [probeOutcome, axOutcome]) {
        if (outcome.status === "rejected" && !quiet(outcome.reason)) throw outcome.reason;
      }
      if (probeOutcome.status === "rejected" || axOutcome.status === "rejected") return;
      const probed = probeOutcome.value;
      const hidden = probed === null ? null : (probed.extras.get(target.child)?.hidden ?? null);
      target.node.children = buildFrameNodes(target.child, axOutcome.value, null, hidden, sink);
      target.ok = true;
    });
    for (const { node, child, ok } of targets) {
      if (!ok) continue;
      stitched += 1;
      if (isOopif(page, child)) crossings += 1;
      for (const inner of walk(node.children)) {
        if ((inner.role === "Iframe" || inner.role === "iframe") && inner.backend !== null) nextFrontier.push(inner);
      }
    }
    frontier = nextFrontier;
  }
  if (crossings > 0) flag("snapshot_oopif_frames", true);
  if (stitched > 0) {
    flag("snapshot_child_frames", true);
    count("snapshot_child_frame_count", stitched);
  }
  return { oopifs: crossings, frames: stitched };
}

export const SNAPSHOT_MOVED = "The page changed document while the snapshot was being taken, so its refs would point into two documents; snapshot again";

export type Identity = Map<string, { loader: string | null; session: string | null }>;
export const collectedIdentity = new WeakMap<Node[], Identity>();

export async function verifyIdentity(page: Page, nodes: Node[]): Promise<void> {
  await page.refreshFrames(true);
  if (!page.frameTreeSettled) {
    flag("snapshot_document_changed", true);
    throw new BrowseError(SNAPSHOT_MOVED, null, "document_changed");
  }
  sameIdentity(page, nodes);
}

export function sameIdentity(page: Page, nodes: Node[]): void {
  const identity = collectedIdentity.get(nodes);
  if (identity === undefined) return;
  for (const [frame, known] of identity) {
    if (page.loader(frame) !== known.loader || page.sessionFor(frame) !== known.session) {
      flag("snapshot_document_changed", true);
      throw new BrowseError(SNAPSHOT_MOVED, null, "document_changed");
    }
  }
}

function sameDocuments(page: Page, loaders: ReadonlyMap<string, string | null>): void {
  for (const [frame, loader] of loaders) {
    if (page.loader(frame) !== loader) {
      flag("snapshot_document_changed", true);
      throw new BrowseError(SNAPSHOT_MOVED, null, "document_changed");
    }
  }
}

export function maskSecretValues(state: object, page: Pick<Page, "targetId" | "loader" | "frames">, nodes: readonly Node[]): void {
  for (const node of walk(nodes)) {
    if (node.backend !== null && node.value && isSecret(state, page, node.frame, page.loader(node.frame), node.backend)) node.value = masked(node.value);
  }
}

export async function collect(state: State, page: Page, selector: string | null = null, cursor = true, options: CollectOptions = {}): Promise<Node[]> {
  const loaders = new Map<string, string | null>();
  const identity: Identity = new Map();
  const shaping = Boolean(options.visible || options.modal);
  const sink: CollectSink = { loaders, identity, tally: shaping ? { dropped: 0 } : null };
  const nodes = await collectInto(state, page, selector, cursor, sink, shaping ? options : options.cached ? { cached: true } : {});
  collectedIdentity.set(nodes, identity);
  return nodes;
}

async function collectInto(state: State, page: Page, selector: string | null, cursor: boolean, sink: CollectSink, options: CollectOptions): Promise<Node[]> {
  const { loaders, identity } = sink;
  await page.refreshFrames();
  let frame = (state.frameFor(page) || page.mainFrame) as string;
  const cacheKey = options.cached ? JSON.stringify([frame, selector, cursor, Boolean(options.modal), Boolean(options.visible)]) : null;
  const startMutationEpoch = page.mutationEpoch;
  const startSecretVer = secretVersion(state);
  const startLoader = page.loader(frame);
  const startSession = page.sessionFor(frame);
  let beforeDomEpoch: DomEpoch | null = null;
  if (cacheKey !== null && page.frames.size <= 1) {
    beforeDomEpoch = await probeDomEpoch(page, frame);
    const cached = snapshotCache.get(page)?.get(cacheKey);
    if (
      cached !== undefined &&
      cached.state === state &&
      beforeDomEpoch !== null &&
      cached.loader === startLoader &&
      cached.session === startSession &&
      page.loader(frame) === startLoader &&
      page.sessionFor(frame) === startSession &&
      cached.mutationEpoch === startMutationEpoch &&
      cached.secretVer === startSecretVer &&
      performance.now() - cached.at <= SNAPSHOT_CACHE_TTL_MS &&
      sameDomEpoch(beforeDomEpoch, cached.domEpoch) &&
      page.mutationEpoch === startMutationEpoch &&
      secretVersion(state) === startSecretVer
    ) {
      const cloned = cloneNodes(cached.nodes);
      for (const [f, id] of cached.identity) {
        identity.set(f, id);
        loaders.set(f, id.loader);
      }
      if (cached.title !== undefined) collectedTitles.set(cloned, cached.title);
      if (cached.info !== null) {
        collectedInfo.set(cloned, {
          ...cached.info,
          modal: cached.info.modal !== null ? (cloned[0] ?? null) : null,
        });
      }
      add("snapshot_cache_hit", 1);
      return cloned;
    }
  }
  let scopes: number[] | null = null;
  if (selector) {
    const [found, elements] = await scopeElements(state, page, selector);
    frame = found;
    scopes = elements.map((element) => element.backendId);
  }
  const prober = options.visible || options.modal ? new Prober(page, backendsOf) : null;
  const top = prober === null ? null : await prober.frame(frame, Boolean(options.modal && !selector));
  const hidden = options.visible && top !== null ? (top.extras.get(frame)?.hidden ?? null) : null;
  let modalScoped = false;
  let nodes: Node[];
  const clickable = new Map<string, Map<number, string[]>>();
  const unclickable = new Map<string, Set<number>>();
  let preloadedFrame: string | null = null;
  let preloadedProbes: Promise<PromiseSettledResult<unknown>[]> | null = null;
  let preloadedDrained = false;
  let oopifFrames = 0;
  try {
    if (!scopes) {
      preloadedFrame = frame;
      const preTasks: Promise<unknown>[] = [boxless(page, frame).then((set) => unclickable.set(frame, set))];
      if (cursor) preTasks.push(clickableMap(page, frame).then((map) => clickable.set(frame, map)));
      preloadedProbes = Promise.allSettled(preTasks);
    }
    const ax = await fetchAxTree(page, frame);
    if (top !== null && top.modal !== null && !scopes) {
      const savedDropped = sink.tally?.dropped ?? 0;
      nodes = buildFrameNodes(frame, ax, [top.modal], hidden, sink);
      modalScoped = nodes.length > 0;
      if (!modalScoped) {
        if (sink.tally !== null) sink.tally.dropped = savedDropped;
        nodes = buildFrameNodes(frame, ax, null, hidden, sink);
      }
    } else if (scopes) {
      nodes = buildFrameNodes(frame, ax, scopes, hidden, sink);
    } else {
      nodes = buildFrameNodes(frame, ax, null, hidden, sink);
    }
    if (scopes && nodes.length === 0) {
      const many = scopes.length > 1 ? `all ${scopes.length} elements matching it are` : "the element matching it is";
      throw new BrowseError(`Nothing in the accessibility tree under ${selector}: ${many} hidden or empty`);
    }
    oopifFrames = (await stitchFrames(page, nodes, frame, options.visible ? prober : null, sink)).oopifs;
    if (oopifFrames > 0) count("snapshot_oopif_count", oopifFrames);
    const framesUsed = [...new Set([...walk(nodes)].map((node) => node.frame as string))];
    const remainingFrames = preloadedFrame === null ? framesUsed : framesUsed.filter((used) => used !== preloadedFrame);
    const clickResults = cursor ? remainingFrames.map((used) => clickableMap(page, used).then((map) => clickable.set(used, map))) : [];
    const boxlessResults = remainingFrames.map((used) => boxless(page, used).then((set) => unclickable.set(used, set)));
    const [preOutcomes, restOutcomes] = await Promise.all([
      preloadedProbes ?? Promise.resolve([]),
      Promise.allSettled([...clickResults, ...boxlessResults]),
    ]);
    preloadedDrained = true;
    for (const outcome of [...preOutcomes, ...restOutcomes]) if (outcome.status === "rejected") throw outcome.reason;
  } finally {
    if (!preloadedDrained && preloadedProbes !== null) await preloadedProbes;
  }
  if (cursor && prober !== null) {
    for (const probed of prober.probed.values()) {
      for (const [used, extras] of (await probed).extras) {
        const map = clickable.get(used);
        if (map === undefined) continue;
        for (const [backend, hints] of extras.clicks) if (!map.has(backend)) map.set(backend, hints);
      }
    }
  }
  sameDocuments(page, loaders);
  const mainHints = page.mainFrame === null ? undefined : clickable.get(page.mainFrame);
  const mainTitle = mainHints === undefined ? undefined : frameTitles.get(mainHints);
  const unnamedClickables: Node[] = [];
  for (const node of walk(nodes)) {
    const hints = node.backend === null ? undefined : clickable.get(node.frame as string)?.get(node.backend);
    if (hints && hints.length && !INTERACTIVE.has(node.role)) {
      node.hints = hints;
      if (!node.name) unnamedClickables.push(node);
    }
  }
  if (unnamedClickables.length > 0) {
    const unnamedByFrame = new Map<string, Node[]>();
    for (const node of unnamedClickables) {
      const used = node.frame as string;
      let list = unnamedByFrame.get(used);
      if (list === undefined) {
        list = [];
        unnamedByFrame.set(used, list);
      }
      list.push(node);
    }
    await mapLimited([...unnamedByFrame], 16, async ([used, list]) => {
      if (list.length === 1) {
        const node = list[0]!;
        try {
          const element = await page.resolveBackend(node.backend as number, used, "clickable");
          if (element !== null) {
            const text = await page.call(INNER_TEXT, [element], { frame: used, read: true });
            node.name = clipped(typeof text === "string" ? text : text ? String(text) : "");
          }
        } catch (error) {
          if (!quiet(error)) throw error;
        }
        return;
      }
      const resolved = await mapLimited(list, 16, async (node) => {
        try {
          return { node, element: await page.resolveBackend(node.backend as number, used, "clickable") };
        } catch (error) {
          if (!quiet(error)) throw error;
          return { node, element: null };
        }
      });
      const present = resolved.filter((item): item is { node: Node; element: Element } => item.element !== null);
      for (let start = 0; start < present.length; start += BATCH_CHUNK) {
        const chunk = present.slice(start, start + BATCH_CHUNK);
        try {
          const texts = await page.call(BATCH_INNER_TEXT, chunk.map((item) => item.element), { frame: used, read: true });
          if (Array.isArray(texts)) {
            chunk.forEach((item, index) => {
              const text = texts[index];
              item.node.name = clipped(typeof text === "string" ? text : text ? String(text) : "");
            });
            continue;
          }
        } catch (error) {
          if (error instanceof ConnectionLost || error instanceof Cancelled) throw error;
          if (isTimeoutError(error)) break;
        }
        await mapLimited(chunk, 16, async (item) => {
          try {
            const text = await page.call(INNER_TEXT, [item.element], { frame: used, read: true });
            item.node.name = clipped(typeof text === "string" ? text : text ? String(text) : "");
          } catch (error) {
            if (!quiet(error)) throw error;
          }
        });
      }
    });
    checkCancelled();
  }
  sameDocuments(page, loaders);
  await fieldValues(page, nodes);
  await maskSensitive(nodes, axReader);
  sameDocuments(page, loaders);
  for (const node of walk(nodes)) {
    if (REF_ROLES.has(node.role) || (node.hints && node.hints.length)) {
      if ((node.role === "heading" && !node.name) || node.backend === null) continue;
      if (node.role !== "heading" && unclickable.get(node.frame as string)?.has(node.backend)) {
        flag("snapshot_boxless_skipped", true);
        node.boxless = true;
        continue;
      }
      node.ref = state.refForNode(page, node.frame as string, node.backend);
    }
  }
  const maskedSecretVer = secretVersion(state);
  maskSecretValues(state, page, nodes);
  if (mainTitle !== undefined) collectedTitles.set(nodes, mainTitle);
  let info: Collected | null = null;
  if (prober !== null) {
    const dropped = sink.tally?.dropped ?? 0;
    if (dropped > 0) flag("snapshot_hidden_text_dropped", true);
    info = { modal: modalScoped ? (nodes[0] ?? null) : null, hiddenDropped: dropped, closedRoots: prober.closedRootsSeen, oopifFrames };
    collectedInfo.set(nodes, info);
  }
  if (
    cacheKey !== null &&
    beforeDomEpoch !== null &&
    beforeDomEpoch.formHash >= 0 &&
    page.frames.size <= 1 &&
    oopifFrames === 0 &&
    (prober === null || prober.closedRootsSeen === 0) &&
    page.loader(frame) === startLoader &&
    page.sessionFor(frame) === startSession &&
    page.mutationEpoch === startMutationEpoch &&
    secretVersion(state) === startSecretVer
  ) {
    const domEpoch = await probeDomEpoch(page, frame);
    if (
      domEpoch !== null &&
      sameDomEpoch(beforeDomEpoch, domEpoch) &&
      page.loader(frame) === startLoader &&
      page.sessionFor(frame) === startSession &&
      page.mutationEpoch === startMutationEpoch &&
      secretVersion(state) === startSecretVer
    ) {
      let entries = snapshotCache.get(page);
      if (entries === undefined) {
        entries = new Map();
        snapshotCache.set(page, entries);
      }
      entries.delete(cacheKey);
      entries.set(cacheKey, {
        state,
        nodes: cloneNodes(nodes),
        title: mainTitle,
        info: info === null ? null : { ...info },
        identity: new Map(identity),
        loader: page.loader(frame),
        session: page.sessionFor(frame),
        mutationEpoch: startMutationEpoch,
        secretVer: startSecretVer,
        domEpoch,
        at: performance.now(),
      });
      while (entries.size > SNAPSHOT_CACHE_MAX) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
    }
  }
  if (secretVersion(state) !== maskedSecretVer) maskSecretValues(state, page, nodes);
  return nodes;
}

export const DIALOG_ROLES: ReadonlySet<string> = new Set(["dialog", "alertdialog"]);

export function dialogScopes(nodes: readonly Node[]): Map<Node, string> {
  const scopes = new Map<Node, string>();
  const visit = (list: readonly Node[], here: readonly string[]) => {
    for (const node of list) {
      scopes.set(node, JSON.stringify(here));
      visit(node.children, DIALOG_ROLES.has(node.role) ? [...here, `${node.role}#${node.frame ?? ""}#${node.backend ?? "?"}:${node.name}`] : here);
    }
  };
  visit(nodes, []);
  return scopes;
}

export function refsOf(state: Refs, page: Page, nodes: readonly Node[], wholePage = true): Ref[] {
  const placed = walkInContext(nodes).filter(([node]) => node.ref && node.backend !== null);
  const scopes = dialogScopes(nodes);
  const counts = new Map<string, number>();
  const keyOf = (node: Node) => JSON.stringify([node.role, node.name]);
  for (const node of walk(nodes)) if ((node.ref || node.boxless) && node.backend !== null) counts.set(keyOf(node), (counts.get(keyOf(node)) ?? 0) + 1);
  const ancestries = new Map(wholePage ? placed.map(([node]) => [node, ancestryOf(node)] as const) : []);
  if (wholePage) {
    const seen = new Map<string, Set<number>>();
    const note = (frame: string | null, backends: Iterable<number | null>) => {
      if (frame === null) return;
      const here = seen.get(frame) ?? new Set<number>();
      seen.set(frame, here);
      for (const backend of backends) if (backend !== null) here.add(backend);
    };
    for (const node of walk(nodes)) note(node.frame, [node.backend]);
    for (const [node] of placed) note(node.frame, ancestries.get(node) ?? []);
    for (const [frame, backends] of seen) state.noteSeen(page, frame, backends);
    for (const node of walk(nodes)) {
      const known = node.boxless && node.backend !== null ? state.knownRef(page, node.frame as string, node.backend) : null;
      if (known !== null) known.unique = counts.get(keyOf(node)) === 1;
    }
  }
  return placed.map(([node, here]) => {
    let unique: boolean;
    let context: readonly unknown[];
    let scope: string;
    let ancestors: readonly number[];
    if (wholePage) {
      unique = counts.get(keyOf(node)) === 1;
      context = here;
      scope = scopes.get(node) ?? "[]";
      ancestors = ancestries.get(node) ?? [];
    } else {
      const known = state.refs.get(node.ref as string);
      unique = known ? known.unique : false;
      context = known ? known.context : [];
      scope = known?.scope ?? scopes.get(node) ?? "[]";
      ancestors = known?.ancestors ?? [];
    }
    return {
      id: node.ref as string,
      instance: state.instance,
      target: page.targetId,
      frame: node.frame as string,
      loader: page.loader(node.frame as string) || "",
      generation: 0,
      backend: node.backend as number,
      role: node.role,
      name: node.name,
      unique,
      context,
      scope,
      ancestors,
    };
  });
}

export const snapshots: Snapshots = {
  collect: (state, page) => collect(state as State, page),
  refsOf: (state, page, nodes) => refsOf(state, page, nodes as Node[]),
  walk: (nodes) => walk(nodes as Node[]),
};

Refs.snapshots = snapshots;
