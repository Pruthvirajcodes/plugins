import { pyLen, pyStrip } from "../../pylib/str.ts";
import { redact } from "../../redact.ts";
import { Cancelled, checkCancelled, currentSignal, later, shield, sleep, untilCancelled, withSignal } from "../cdp/cancel.ts";
import type { Ctx } from "../commands/ctx.ts";
import { parse } from "../commands/parse.ts";
import { BrowseError, CdpError, ConnectionLost, Gated, Usage } from "../daemon-errors.ts";
import { refusedRetry } from "../act/retry.ts";
import { raceDialog, ReceiptWatch, refuseIfDialog } from "./dialogs.ts";
import { REACTION_PATH, REACTION_STATE, reactionExpiry, UNWATCH_REACTION, WATCH_REACTION, WATCH_REACTION_FOCUSED } from "./noise.ts";
import { fetching } from "../read/settle.ts";
import { budget, throttleOf } from "./throttle.ts";
import { Result } from "../daemon/render.ts";
import { CHANGES_TEXT_JS } from "../js/index.ts";
import { clock, count, flag, spent } from "../metrics.ts";
import { type Node, walk } from "../snapshot/tree.ts";
import { controlSocket, socketProblem } from "../state/apptabs.ts";
import { Element, type Page } from "../state/page.ts";
import type { Json } from "../state/records.ts";
import { Refs } from "../state/refs.ts";
import { activeTarget, type Listener, type State } from "../state/state.ts";
import { monotonic, waitWake } from "../state/wait.ts";
import { tokenHex } from "../tokens.ts";
import { backendsOf, collectedTitles, linkUrls, sameIdentity } from "../snapshot/collect.ts";
import { capture, readableType, type WatchLike } from "../flows/flowlog.ts";
import { hint } from "../flows/flows.ts";
import { noteHeader } from "../../notes-files.ts";
import { pageSite } from "../../notes.ts";
import { background, knownCollector } from "./background.ts";
import { cleanUrl } from "./urls.ts";
import { chromeLinks, diff, foldsArrivalChrome, foldSameOriginChrome, freshRows, moved, NAVIGATED_TEXT, OPENED_TEXT, type Report, type TextBlock, type View, type Write } from "./report.ts";
import { addsText, asData, openedAnchors, renderReport } from "./text.ts";
import { markBack, markShown, noteShownRows, remember, titleOf, view, viewFrame, viewOf } from "./views.ts";

async function collect(state: State, page: Page): Promise<Node[]> {
  const snapshots = Refs.snapshots;
  if (snapshots === null) throw new Error("the snapshot collector isn't registered");
  return (await snapshots.collect(state, page)) as Node[];
}

function adoptRefs(state: State, page: Page, nodes: Node[]): void {
  const snapshots = Refs.snapshots;
  if (snapshots !== null) state.setRefs(snapshots.refsOf(state, page, nodes), null, page);
}

export const SETTLE_LIMIT = 1.5;
export const REACTION_WINDOW = 0.6;
export const UNWIRED_REACTION_WINDOW = 0.025;
export const REACTION_QUIET = 0.15;
export const REACTION_LIMIT = 1.5;
export const REACTION_CALL_TIMEOUT = 1.0;
export const FIRST_QUIET = 0.05;
export const QUIET = 0.12;
export const POLL = 0.025;
export const STOP_TIMEOUT = 2.0;
export const STALE_REQUEST = 1.5;
export const SWEPT_TYPES = new Set(["XHR", "Fetch", "Ping", "Other", "Preflight", "CSPViolationReport", "Manifest", "Prefetch"]);
export const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
export const LONG_LIVED = new Set(["EventSource", "WebSocket"]);
export const BODY_TYPES = new Set(["XHR", "Fetch", "Document"]);
export const WATCH_BUFFER = 1024 * 1024;
export const MAX_TEXT_MARKS = 200;
export const MIN_FRAME_TEXT = 200;
const MARKER = /\x01([0-9]+)\x01/gu;

export type ObserveHooks = {
  arrivalNotes: (state: State, before: View | null, after: View) => string | null;
  capture: (page: Page, watch: WatchLike) => Promise<void>;
};

export function verifiedOrigin(state: State, target: string): string | null {
  const page = state.pages.get(target);
  if (page === undefined || page.mainFrame === null) return null;
  return page.frames.get(page.mainFrame)?.origin || null;
}

export function siteNotes(state: State, before: View | null, after: View): string | null {
  const root = state.dataRoot;
  if (!root || (before !== null && pageSite(before.url) === pageSite(after.url))) return null;
  const origin = verifiedOrigin(state, after.target);
  const lines = [origin === null ? null : noteHeader(root, origin, state.session)[1], hint(state, after.url)];
  return lines.filter((line) => line).join("\n") || null;
}

export const observeHooks: ObserveHooks = {
  arrivalNotes: (state, before, after) => siteNotes(state, before, after),
  capture: (page, watch) => capture(page, watch),
};

export class TimedOut extends Error {}

export function within<T>(work: Promise<T>, seconds: number): Promise<T> {
  let stop = () => {};
  const timer = new Promise<never>((_, reject) => {
    stop = later(seconds * 1000, () => reject(new TimedOut()));
  });
  const raced = Promise.race([work, timer]);
  raced.catch(() => {});
  return untilCancelled(raced).finally(stop);
}

type RequestRecord = {
  method: string;
  url: string;
  raw: string;
  headers: unknown;
  type: string;
  statuses: unknown[];
  done: boolean;
  answered?: boolean;
  mime?: string;
  failed?: string;
  background: boolean;
  listed: boolean;
  wrote?: { method: string; url: string };
  started: number;
  frame: string | null;
  hop?: string;
};

function dict(value: unknown): Json {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {};
}

export const activeWatch = new WeakMap<Page, NetworkWatch>();

export class NetworkWatch {
  enabledHere = false;
  watching = false;
  readonly records = new Map<string, RequestRecord>();
  readonly order: string[] = [];
  lastEvent = 0;
  counting = false;
  ignored = 0;
  readonly earlier = new Set<string>();
  navigationError: string | null = null;
  readonly limit: number;
  readonly stale: number;
  private readonly wakeWaiters = new Set<() => void>();
  readonly listener: Listener = (eventPage, method, params) => this.onEvent(eventPage, method, params);

  constructor(readonly page: Page) {
    this.limit = budget(page, SETTLE_LIMIT);
    this.stale = (this.limit / SETTLE_LIMIT) * STALE_REQUEST;
  }

  private notify(): void {
    if (this.wakeWaiters.size === 0) return;
    const waiters = [...this.wakeWaiters];
    this.wakeWaiters.clear();
    for (const wake of waiters) wake();
  }

  private waitOrWake(seconds: number): Promise<void> {
    return waitWake(seconds, (onWake) => {
      this.wakeWaiters.add(onWake);
      return () => {
        this.wakeWaiters.delete(onWake);
      };
    });
  }

  private touch(entry: RequestRecord): void {
    if (LONG_LIVED.has(entry.type)) {
      flag("settle_ignored_streams", true);
      return;
    }
    if (!entry.background) this.lastEvent = monotonic();
  }

  swept(entry: RequestRecord, now: number): boolean {
    return SWEPT_TYPES.has(entry.type) && READ_METHODS.has(entry.hop ?? entry.method) && now - entry.started >= this.stale;
  }

  private onEvent(eventPage: Page | null, method: string, params: Json): void {
    if (eventPage !== this.page || !method.startsWith("Network.")) return;
    const requestId = params["requestId"];
    if (typeof requestId !== "string" || !requestId) return;
    if (!this.counting || this.earlier.has(requestId)) {
      this.earlier.add(requestId);
      flag("earlier_requests_ignored", true);
      return;
    }
    if (method === "Network.requestWillBeSent") {
      let entry = this.records.get(requestId);
      const request = dict(params["request"]);
      if (entry === undefined && params["redirectResponse"]) {
        this.earlier.add(requestId);
        flag("earlier_requests_ignored", true);
        return;
      }
      if (entry !== undefined && params["redirectResponse"]) {
        const wasBackground = entry.background;
        const hop = String(request["url"] || "");
        const hopMethod = String(request["method"] || entry.method);
        entry.hop = hopMethod.toUpperCase();
        entry.background = background(String(params["type"] || entry.type), hop, hopMethod, this.page.url);
        if (!entry.listed && !READ_METHODS.has(hopMethod.toUpperCase()) && !knownCollector(hop, hopMethod, this.page.url)) {
          entry.listed = true;
          entry.wrote = { method: hopMethod.toUpperCase(), url: cleanUrl(hop) };
        }
        if (wasBackground && !entry.background) this.ignored -= 1;
        else if (!wasBackground && entry.background) this.ignored += 1;
      }
      if (entry === undefined) {
        const raw = String(request["url"] || "");
        const type = String(params["type"] || "Other");
        entry = {
          method: String(request["method"] || "GET").toUpperCase(),
          url: cleanUrl(raw),
          raw,
          headers: request["headers"] || {},
          type,
          statuses: [],
          done: false,
          background: background(type, raw, String(request["method"] || "GET"), this.page.url),
          listed: !READ_METHODS.has(String(request["method"] || "GET").toUpperCase()) && !knownCollector(raw, String(request["method"] || "GET"), this.page.url),
          started: monotonic(),
          frame: typeof params["frameId"] === "string" ? params["frameId"] : null,
        };
        this.records.set(requestId, entry);
        this.order.push(requestId);
        if (entry.background) this.ignored += 1;
      }
      this.touch(entry);
      const redirect = dict(params["redirectResponse"]);
      if (params["redirectResponse"] && redirect["status"] !== undefined && redirect["status"] !== null) entry.statuses.push(redirect["status"]);
      this.notify();
    } else {
      const entry = this.records.get(requestId);
      if (entry === undefined) return;
      this.touch(entry);
      if (method === "Network.responseReceived") {
        const response = dict(params["response"]);
        if (response["status"] !== undefined && response["status"] !== null) entry.statuses.push(response["status"]);
        entry.mime = String(response["mimeType"] || "");
        entry.answered = true;
        this.notify();
      } else if (method === "Network.loadingFinished") {
        entry.done = true;
        this.notify();
      } else if (method === "Network.loadingFailed") {
        entry.done = true;
        entry.failed = params["canceled"] ? "canceled" : [...String(params["errorText"] || "failed")].slice(0, 200).join("");
        const navigationFailed = entry.type === "Document" && !params["canceled"] && (entry.frame === null || entry.frame === this.page.mainFrame);
        if (navigationFailed && netError(entry.failed)) {
          this.navigationError = entry.failed;
          flag("navigation_net_error", true);
        }
        this.notify();
      }
    }
  }

  async start(): Promise<void> {
    this.page.state.listeners.push(this.listener);
    activeWatch.set(this.page, this);
    this.watching = true;
    this.lastEvent = monotonic();
    if (this.page.networkOn || this.page.networkWatched) {
      this.counting = true;
      return;
    }
    this.enabledHere = true;
    try {
      const session = this.page.session;
      await this.page.send("Network.enable", { maxTotalBufferSize: WATCH_BUFFER, maxResourceBufferSize: WATCH_BUFFER });
      this.counting = true;
      if (typeof session === "string" && session === this.page.session) {
        this.page.networkWatched = true;
        this.enabledHere = false;
      }
    } catch (error) {
      if (error instanceof CdpError || error instanceof Gated) this.enabledHere = false;
      await this.stop();
      if (error instanceof BrowseError && !(error instanceof ConnectionLost)) return;
      throw error;
    }
  }

  busy(): boolean {
    const now = monotonic();
    let swept = false;
    const busy = [...this.records.values()].some((entry) => {
      if (entry.done || entry.answered || entry.background || LONG_LIVED.has(entry.type)) return false;
      if (this.swept(entry, now)) {
        swept = true;
        return false;
      }
      return true;
    });
    if (swept && !busy) flag("settle_swept_stale_requests", true);
    return busy;
  }

  foreground(): boolean {
    return [...this.records.values()].some((entry) => !entry.background);
  }

  async settleLine(from: number): Promise<boolean> {
    const started = monotonic();
    const deadline = started + this.limit;
    const own = () => this.order.slice(from).some((id) => !this.records.get(id)?.background);
    for (;;) {
      const now = monotonic();
      const quietFor = own() ? QUIET : FIRST_QUIET;
      const since = now - Math.max(this.lastEvent, started);
      const pending = this.order.slice(from).some((id) => {
        const entry = this.records.get(id);
        if (entry === undefined || entry.done || entry.background || LONG_LIVED.has(entry.type) || this.swept(entry, now)) return false;
        return !entry.answered || (entry.method === "GET" && BODY_TYPES.has(entry.type) && readableType(entry) !== null);
      });
      if (!pending && since >= quietFor) return true;
      if (now >= deadline) return false;
      const left = deadline - now;
      const waitFor = pending ? Math.min(POLL, left) : Math.min(Math.max(quietFor - since, 0.002), left);
      await this.waitOrWake(waitFor);
    }
  }

  async settle(pageBusy: (() => Promise<boolean>) | null = null, fast = false): Promise<boolean> {
    const started = monotonic();
    const deadline = started + this.limit;
    const firstQuiet = fast ? 0.025 : FIRST_QUIET;
    const waitQuiet = fast ? 0.08 : QUIET;
    const step = fast ? 0.015 : POLL;
    for (;;) {
      const now = monotonic();
      const quiet = this.foreground() || this.ignored > 0 ? waitQuiet : firstQuiet;
      const busy = this.watching && this.busy();
      const since = now - Math.max(this.lastEvent, started);
      let waiting = this.watching && (busy || since < quiet);
      if (!waiting && pageBusy !== null) {
        const beforeBusy = this.lastEvent;
        waiting = await pageBusy();
        if (!waiting && this.watching && (this.busy() || this.lastEvent > beforeBusy)) waiting = true;
      }
      if (!waiting) {
        if (this.ignored > 0) flag("settle_ignored_background", true);
        return true;
      }
      if (now >= deadline) return false;
      const left = deadline - now;
      const waitFor = busy ? Math.min(step, left) : since < quiet ? Math.min(Math.max(quiet - since, 0.002), left) : Math.min(step, left);
      await this.waitOrWake(waitFor);
    }
  }

  async stop(): Promise<void> {
    if (activeWatch.get(this.page) === this) activeWatch.delete(this.page);
    const listeners = this.page.state.listeners;
    const at = listeners.indexOf(this.listener);
    if (at >= 0) listeners.splice(at, 1);
    this.watching = false;
    this.notify();
    if (!this.enabledHere) return;
    this.enabledHere = false;
    if (this.page.networkOn || this.page.sessionId === null) return;
    const cleanup = shield(() => this.disable());
    try {
      await untilCancelled(cleanup);
    } catch (error) {
      if (!(error instanceof Cancelled)) throw error;
      await cleanup;
      throw error;
    }
  }

  async disable(): Promise<void> {
    try {
      await within(this.page.send("Network.disable"), STOP_TIMEOUT);
    } catch {
      flag("network_disable_unconfirmed", true);
    }
  }

  writes(): Write[] {
    const rows: Write[] = [];
    for (const requestId of this.order) {
      const entry = this.records.get(requestId) as RequestRecord;
      if (!entry.listed) continue;
      const row: Write = { method: entry.wrote?.method ?? entry.method, url: entry.wrote?.url ?? entry.url, type: entry.type, statuses: [...entry.statuses] };
      row["status"] = entry.statuses.length > 0 ? entry.statuses.at(-1) : null;
      if (entry.failed) row["failed"] = entry.failed;
      else if (!entry.done && !entry.answered) row["pending"] = true;
      rows.push(row);
    }
    return rows;
  }
}

export function netError(text: string | undefined): boolean {
  return typeof text === "string" && text.startsWith("net::ERR_") && text !== "net::ERR_ABORTED";
}

export async function navigationBusy(page: Page, navigations: number): Promise<boolean> {
  if (page.navigations === navigations) return false;
  const main = page.mainFrame;
  const current = main === null ? undefined : page.lifecycle.get(main);
  return !(current && current.loader === page.loader(main) && current.names.has("DOMContentLoaded"));
}

export type Reaction = [Element | null, string | null];
type Pending = { page: Page; frame: string; id: string; checkListeners: boolean; sawFetch: boolean; stopFetchWatch: () => void };
const pendingReactions = new WeakMap<State, Map<string, Pending>>();

const REACTION_EVENTS = new Set([
  "input",
  "beforeinput",
  "keydown",
  "keyup",
  "keypress",
  "change",
  "search",
  "compositionend",
  "textInput",
  "focus",
  "focusin",
  "pointerdown",
  "mousedown",
  "click",
]);
const RELEASE_TIMEOUT = 0.25;

function reactionsOf(state: State): Map<string, Pending> {
  let map = pendingReactions.get(state);
  if (map === undefined) {
    map = new Map();
    pendingReactions.set(state, map);
  }
  return map;
}

async function reactionCall(page: Page, expression: string, args: unknown[], frame: string | null, timeout: number): Promise<unknown> {
  return within(page.call(expression, args, { frame, read: true, timeout }), timeout);
}

async function settledValues<T>(work: readonly Promise<T>[]): Promise<T[]> {
  const outcomes = await Promise.allSettled(work);
  const values: T[] = [];
  for (const outcome of outcomes) {
    if (outcome.status === "rejected") throw outcome.reason;
    values.push(outcome.value);
  }
  return values;
}

export type PageScriptSupport = { known: "unknown" | "supported" | "unsupported"; inflight: number; unanswered: number };

const PAGE_SCRIPT_SUPPORT = new WeakMap<object, PageScriptSupport>();
const PAGE_SCRIPT_PROBE_TIMEOUT = 0.5;
const PAGE_SCRIPT_UNANSWERED_LIMIT = 2;
export const PAGE_SCRIPT_MAX_INFLIGHT = 2;

export function pageScriptSupport(page: Page): PageScriptSupport {
  const key: object = page.browser ?? page.state;
  let found = PAGE_SCRIPT_SUPPORT.get(key);
  if (found === undefined) {
    found = { known: "unknown", inflight: 0, unanswered: 0 };
    PAGE_SCRIPT_SUPPORT.set(key, found);
  }
  return found;
}

function engineLacksPageScript(error: unknown): boolean {
  return (error instanceof CdpError && error.cdpCode === -32601) || error instanceof Gated;
}

async function pageScriptIdOf(page: Page, loader: string | null, navBefore: number, deadline: number): Promise<string | null> {
  if (page.pageScriptUnsupported) return null;
  if (loader !== null && page.pageScriptLoader === loader && page.pageScriptId !== null) return page.pageScriptId;
  const support = pageScriptSupport(page);
  if (support.known === "unsupported") {
    page.pageScriptUnsupported = true;
    return null;
  }
  if (support.inflight >= (support.known === "supported" ? PAGE_SCRIPT_MAX_INFLIGHT : 1)) return null;
  const sock = controlSocket(page.state);
  if (sock === null || socketProblem(sock) !== null) return null;
  const budgetLeft = deadline - monotonic();
  if (budgetLeft < 0.1) return null;
  const wait = Math.min(PAGE_SCRIPT_PROBE_TIMEOUT, budgetLeft);
  support.inflight += 1;
  const sending = page.send("Ardia.pageScriptId", {}, { timeout: wait, markBusy: false });
  sending.then(
    () => {
      support.inflight -= 1;
    },
    () => {
      support.inflight -= 1;
    },
  );
  try {
    const res = dict(await within(sending, wait));
    support.known = "supported";
    support.unanswered = 0;
    const currentLoader = typeof page.loader === "function" ? page.loader(page.mainFrame) : null;
    if (page.navigations !== navBefore || (loader !== null && currentLoader !== loader)) return null;
    const id = typeof res["scriptId"] === "string" && res["scriptId"] ? res["scriptId"] : null;
    if (loader !== null && id !== null) {
      page.pageScriptLoader = loader;
      page.pageScriptId = id;
    }
    return id;
  } catch (error) {
    if (error instanceof ConnectionLost || error instanceof Cancelled) throw error;
    if (engineLacksPageScript(error)) {
      support.known = "unsupported";
      page.pageScriptUnsupported = true;
    } else if (support.known === "unknown" && !(error instanceof CdpError)) {
      support.unanswered += 1;
      if (support.unanswered >= PAGE_SCRIPT_UNANSWERED_LIMIT) {
        support.known = "unsupported";
        page.pageScriptUnsupported = true;
      }
    }
    return null;
  }
}

async function hasReactionListener(page: Page, frame: string | null, watchId: string, deadline: number): Promise<boolean> {
  const outer = currentSignal();
  checkCancelled(outer);
  if (frame !== null && page.mainFrame !== null && frame !== page.mainFrame) return true;
  const session = page.sessionFor(frame);
  const objectGroup = `ardia-react-${watchId}-${tokenHex(3)}`;
  const left = () => deadline - monotonic();
  const initialLeft = left();
  if (initialLeft <= 0) return true;
  const controller = new AbortController();
  let timedOut = false;
  const onOuterAbort = () => controller.abort();
  outer?.addEventListener("abort", onOuterAbort, { once: true });
  const stopDeadline = later(initialLeft * 1000, () => {
    timedOut = true;
    controller.abort();
  });
  let groupUsed = false;
  let inflight: Promise<unknown> | null = null;
  const track = <T>(work: Promise<T>): Promise<T> => {
    work.catch(() => {});
    inflight = work;
    return work;
  };
  const releaseGroup = () =>
    shield(async () => {
      try {
        await within(page.send("Runtime.releaseObjectGroup", { objectGroup }, { session, timeout: RELEASE_TIMEOUT }), RELEASE_TIMEOUT);
      } catch {}
    });
  try {
    return await withSignal(controller.signal, async () => {
      const budget0 = left();
      if (budget0 <= 0) return true;
      groupUsed = true;
      const loaderBefore = typeof page.loader === "function" ? page.loader(page.mainFrame) : null;
      const navBefore = page.navigations;
      let pageScriptDone = false;
      let pageScriptValue: string | null = null;
      let pageScriptError: unknown = null;
      const pageScriptWork = pageScriptIdOf(page, loaderBefore, navBefore, deadline).then(
        (id) => {
          pageScriptDone = true;
          pageScriptValue = id;
        },
        (error) => {
          pageScriptDone = true;
          pageScriptError = error;
        },
      );
      const firstWave = Promise.allSettled([
        page.call(REACTION_PATH, [watchId], { frame, byValue: false, read: true, timeout: budget0, objectGroup }),
        page.send("Runtime.evaluate", { expression: "window", objectGroup, silent: true }, { session, timeout: budget0 }),
      ]);
      const [rawRemote, rawWin] = await settledValues(
        (await within(track(firstWave), budget0)).map((outcome) => (outcome.status === "fulfilled" ? Promise.resolve(outcome.value) : Promise.reject(outcome.reason))),
      );
      const remote = dict(rawRemote);
      const arrayId = remote["objectId"];
      if (typeof arrayId !== "string" || !arrayId) return true;
      const winId = dict(dict(rawWin)["result"])["objectId"];
      if (typeof winId !== "string" || !winId) return true;
      const budget1 = left();
      if (budget1 <= 0) return true;
      const props = await within(
        track(page.send("Runtime.getProperties", { objectId: arrayId, ownProperties: true }, { session, timeout: budget1 })),
        budget1,
      );
      const indexed: [number, string][] = [];
      for (const prop of Array.isArray(props["result"]) ? props["result"] : []) {
        const entry = dict(prop);
        const name = String(entry["name"] ?? "");
        const objectId = dict(entry["value"])["objectId"];
        if (/^[0-9]+$/u.test(name) && typeof objectId === "string" && objectId) indexed.push([Number(name), objectId]);
      }
      indexed.sort((a, b) => a[0] - b[0]);
      if (indexed.length === 0 || indexed.length >= 256) return true;
      const budget2 = left();
      if (budget2 <= 0) return true;
      const describeBatch = Promise.allSettled(
        indexed.map(([, objectId]) => page.send("DOM.describeNode", { objectId }, { session, timeout: budget2 })),
      );
      const described = await settledValues(
        (await within(track(describeBatch), budget2)).map((outcome) => (outcome.status === "fulfilled" ? Promise.resolve(outcome.value) : Promise.reject(outcome.reason))),
      );
      const backendIds: number[] = [];
      for (const item of described) {
        const bnid = dict(item["node"])["backendNodeId"];
        if (typeof bnid !== "number" || bnid <= 0) return true;
        backendIds.push(bnid);
      }
      const budget3 = left();
      if (budget3 <= 0) return true;
      const resolveBatch = Promise.allSettled(
        backendIds.map((backendNodeId) => page.send("DOM.resolveNode", { backendNodeId, objectGroup }, { session, timeout: budget3 })),
      );
      const resolvedAll = await settledValues(
        (await within(track(resolveBatch), budget3)).map((outcome) => (outcome.status === "fulfilled" ? Promise.resolve(outcome.value) : Promise.reject(outcome.reason))),
      );
      const mainIds: string[] = [];
      for (let i = 0; i < backendIds.length; i += 1) {
        const objectId = dict(resolvedAll[i]?.["object"])["objectId"];
        if (typeof objectId !== "string" || !objectId) return true;
        mainIds.push(objectId);
      }
      mainIds.push(winId);
      const budget4 = left();
      if (budget4 <= 0) return true;
      const listenBatch = Promise.allSettled(
        mainIds.map((objectId) => page.send("DOMDebugger.getEventListeners", { objectId, depth: 1 }, { session, timeout: budget4 })),
      );
      const responses = await settledValues(
        (await within(track(listenBatch), budget4)).map((outcome) => (outcome.status === "fulfilled" ? Promise.resolve(outcome.value) : Promise.reject(outcome.reason))),
      );
      inflight = null;
      if (!pageScriptDone) {
        const waitLeft = left();
        if (waitLeft > 0) await within(pageScriptWork, Math.min(0.05, waitLeft)).catch(() => {});
        checkCancelled(outer);
      }
      if (pageScriptError instanceof ConnectionLost || pageScriptError instanceof Cancelled) throw pageScriptError;
      const currentLoader = typeof page.loader === "function" ? page.loader(page.mainFrame) : null;
      const sameDoc = page.navigations === navBefore && currentLoader === loaderBefore && page.sessionFor(frame) === session;
      const internalScriptId = sameDoc && typeof pageScriptValue === "string" && pageScriptValue ? pageScriptValue : null;
      for (const resp of responses) {
        const listeners = resp?.["listeners"];
        if (!Array.isArray(listeners)) return true;
        for (const raw of listeners) {
          const entry = dict(raw);
          if (internalScriptId !== null && String(entry["scriptId"] || "") === internalScriptId) continue;
          const type = String(entry["type"] || "");
          if (REACTION_EVENTS.has(type)) return true;
        }
      }
      return false;
    });
  } catch (error) {
    if (error instanceof ConnectionLost) throw error;
    if (error instanceof Cancelled) {
      if (outer?.aborted || !timedOut) throw error;
      return true;
    }
    return true;
  } finally {
    stopDeadline();
    outer?.removeEventListener("abort", onOuterAbort);
    if (groupUsed) {
      const pendingWork = inflight as Promise<unknown> | null;
      let settled = pendingWork === null;
      if (pendingWork !== null) {
        await shield(async () => {
          try {
            await within(pendingWork.then(() => {}, () => {}), RELEASE_TIMEOUT);
            settled = true;
          } catch {}
        });
      }
      await releaseGroup();
      if (!settled && pendingWork !== null) {
        pendingWork.then(() => releaseGroup(), () => releaseGroup());
      }
    }
  }
}

export async function watchReaction(state: State, page: Page, react: Reaction): Promise<void> {
  const [element, given] = react;
  let frame = given;
  const watchId = tokenHex(6);
  const expiry = reactionExpiry(budget(page, REACTION_LIMIT), REACTION_CALL_TIMEOUT);
  let started: unknown;
  try {
    if (element !== null) {
      frame = element.frame;
      started = await reactionCall(page, WATCH_REACTION, [element, watchId, expiry], frame, REACTION_CALL_TIMEOUT);
    } else {
      started = await reactionCall(page, WATCH_REACTION_FOCUSED, [watchId, expiry], frame, REACTION_CALL_TIMEOUT);
    }
  } catch (error) {
    if (error instanceof ConnectionLost) throw error;
    if (error instanceof BrowseError || error instanceof TimedOut) return;
    throw error;
  }
  if (started) {
    const targetFrame = (frame || page.mainFrame) as string;
    const wiredBefore = started === "check" ? await hasReactionListener(page, targetFrame, watchId, monotonic() + REACTION_CALL_TIMEOUT) : true;
    const map = reactionsOf(state);
    map.get(page.targetId)?.stopFetchWatch();
    const pending: Pending = {
      page,
      frame: targetFrame,
      id: watchId,
      checkListeners: !wiredBefore,
      sawFetch: false,
      stopFetchWatch: () => {},
    };
    const listeners = page.state?.listeners;
    if (listeners !== undefined) {
      let stopped = false;
      const onNet: Listener = (eventPage, method, params) => {
        if (eventPage !== page || method !== "Network.requestWillBeSent") return;
        const request = dict(params["request"]);
        const raw = String(request["url"] || "");
        const type = String(params["type"] || "Other");
        const reqMethod = String(request["method"] || "GET");
        if (!background(type, raw, reqMethod, page.url)) pending.sawFetch = true;
      };
      const timer = setTimeout(() => pending.stopFetchWatch(), expiry + 1000);
      if (typeof timer === "object" && "unref" in timer && typeof timer.unref === "function") timer.unref();
      pending.stopFetchWatch = () => {
        if (stopped) return;
        stopped = true;
        clearTimeout(timer);
        const at = listeners.indexOf(onNet);
        if (at >= 0) listeners.splice(at, 1);
      };
      listeners.push(onNet);
    }
    map.set(page.targetId, pending);
  }
}

export function reactionWaits(name: string | null, argv: readonly string[]): boolean {
  if (name !== null && ["keyboard", "keydown", "keyup", "tab", "notes", "frame", "dialog"].includes(name)) return false;
  if (name === "get" && (argv[0] === "url" || argv[0] === "title")) return false;
  if (name !== "press") return true;
  try {
    return parse(argv, { "--no-humanize": "bool" })[1].length >= 2;
  } catch (error) {
    if (error instanceof Usage) return true;
    throw error;
  }
}

export function hasPendingReaction(state: State, target: string | null = null): boolean {
  const key = target ?? activeTarget(state);
  return key !== null && Boolean(pendingReactions.get(state)?.has(key));
}

export async function settleReaction(state: State, name: string | null = null, argv: readonly string[] = [], target: string | null = null): Promise<void> {
  const key = target ?? activeTarget(state);
  const map = key === null ? undefined : pendingReactions.get(state);
  const pending = key === null ? undefined : map?.get(key);
  if (pending === undefined || !reactionWaits(name, argv)) return;
  map?.delete(key as string);
  const { page, frame, id } = pending;
  const limit = budget(page, REACTION_LIMIT);
  const deadline = monotonic() + limit + REACTION_CALL_TIMEOUT;
  try {
    const wired = pending.sawFetch || !pending.checkListeners ? true : await hasReactionListener(page, frame, id, Math.min(deadline, monotonic() + REACTION_CALL_TIMEOUT));
    let waited = true;
    let sawFetch = pending.sawFetch;
    while (monotonic() < deadline) {
      const budget = Math.max(Math.min(REACTION_CALL_TIMEOUT, deadline - monotonic()), 0.05);
      const watch = dict(await reactionCall(page, REACTION_STATE, [id], frame, budget));
      if (Object.keys(watch).length === 0) {
        waited = false;
        break;
      }
      const reacted = watch["sinceLast"] !== null && watch["sinceLast"] !== undefined;
      const sinceInput = Number(watch["sinceInput"]);
      const sinceLast = reacted ? Number(watch["sinceLast"]) : 0;
      if (pending.sawFetch || fetching(page, new Set())) sawFetch = true;
      const windowSec = !wired && !reacted && !watch["busy"] && !sawFetch ? UNWIRED_REACTION_WINDOW : REACTION_WINDOW;
      if (sinceInput >= limit * 1000) break;
      if (sinceInput >= windowSec * 1000 && !watch["busy"] && (!reacted || sinceLast >= REACTION_QUIET * 1000)) {
        if (reacted) flag("waited_for_reaction", true);
        waited = false;
        break;
      }
      const needInputMs = Math.max(0, windowSec * 1000 - sinceInput);
      const needQuietMs = reacted ? Math.max(0, REACTION_QUIET * 1000 - sinceLast) : 0;
      const targetMs = Math.max(needInputMs, needQuietMs);
      const waitFor = watch["busy"] || targetMs <= 0 ? POLL * 2 : Math.min(POLL * 2, Math.max(targetMs / 1000, 0.005));
      await sleep(waitFor);
    }
    if (waited) flag("waited_for_reaction", true);
  } catch (error) {
    if (!(error instanceof BrowseError) && !(error instanceof TimedOut)) throw error;
  } finally {
    pending.stopFetchWatch();
    if (!currentSignal()?.aborted) {
      try {
        await reactionCall(page, UNWATCH_REACTION, [id], frame, REACTION_CALL_TIMEOUT);
      } catch (error) {
        if (!(error instanceof BrowseError) && !(error instanceof TimedOut)) throw error;
      }
    }
  }
}

function errorView(page: Page): View {
  return { target: page.targetId, loader: "", url: page.url, title: "", entries: [], containers: new Set() };
}

export type Seen = { page: Page; view: View; frame: string; loader: string | null; navigations: number };
type Group = { page: Page; session: string | null; before: View | null; watch: NetworkWatch; navigations: number; receipts: ReceiptWatch };

export class BatchObserve {
  previous: Seen | null = null;
  current: Seen | null = null;
  defer = false;
  pending: Group | null = null;
  flushed: Report | null = null;
  flushedPartly = false;

  nextLine(defer: boolean): void {
    this.previous = this.current;
    this.current = null;
    this.defer = defer;
  }
}

const batches = new WeakMap<State, BatchObserve>();

export function beginBatch(state: State): BatchObserve {
  const batch = new BatchObserve();
  batches.set(state, batch);
  return batch;
}

export async function endBatch(state: State, batch: BatchObserve): Promise<void> {
  if (batches.get(state) === batch) batches.delete(state);
  const group = batch.pending;
  batch.pending = null;
  if (group !== null) {
    group.receipts.stop();
    await group.watch.stop();
  }
}

export function deferring(state: State): boolean {
  return Boolean(batches.get(state)?.defer);
}

export function reusable(state: State, page: Page, seen: Seen | null): View | null {
  if (seen === null || seen.page !== page || seen.navigations !== page.navigations) return null;
  const frame = viewFrame(state, page);
  const loader = page.loader(frame);
  return frame === seen.frame && loader === seen.loader && (loader || "") === seen.view.loader ? seen.view : null;
}

async function viewBefore(state: State, page: Page, action: string): Promise<View | null> {
  try {
    return await raceDialog(page, () => view(state, page), action, false);
  } catch (error) {
    if (error instanceof ConnectionLost || !(error instanceof BrowseError) || error.code === "dialog_blocked") throw error;
    return null;
  }
}

export function dialogReport(page: Page, why: string): Report {
  flag("action_landed_settle_lost", true);
  const report = diff(null, errorView(page));
  report.document = "unknown";
  report.error = `it landed, but ${why}, so what it changed wasn't checked (it wasn't sent again)`;
  const { dialogs } = new ReceiptWatch(page).receipt();
  if (dialogs.length > 0) report.dialogs = dialogs;
  return report;
}

export async function flushBatch(ctx: Ctx, batch: BatchObserve): Promise<Report | null> {
  const group = batch.pending;
  batch.pending = null;
  if (group === null) return null;
  const unknown = async (why: string) => {
    group.receipts.stop();
    await group.watch.stop();
    const report = diff(null, errorView(group.page), group.watch.writes());
    report.document = "unknown";
    report.error = why;
    return report;
  };
  if (group.session !== group.page.session) return unknown("Ardia detached the tab during these lines, so their changes couldn't be followed");
  try {
    return await finishGuarded(ctx, group.page, group.before, group.watch, group.navigations, batch, null, group.receipts);
  } catch (error) {
    if (!(error instanceof BrowseError)) throw error;
    return unknown(error.message);
  }
}

export function decorate(report: Report, page: Page, watch: NetworkWatch, receipts: ReceiptWatch | null): Report {
  if (receipts !== null) {
    receipts.stop();
    const { dialogs, downloads } = receipts.receipt();
    if (dialogs.length > 0) report.dialogs = dialogs;
    if (downloads.length > 0) report.downloads = downloads;
  }
  if (watch.navigationError) report.navigationError = watch.navigationError;
  const throttle = throttleOf(page);
  if (throttle !== null) report.throttle = throttle;
  if (watch.limit !== SETTLE_LIMIT) report.settleLimit = watch.limit;
  return report;
}

export function landedReport(page: Page, watch: NetworkWatch, why: string): Report {
  flag("action_landed_settle_lost", true);
  const report = diff(null, errorView(page), watch.writes());
  report.document = "unknown";
  report.error = `it landed, but ${why.replace(/\.$/u, "")}, so what it changed wasn't checked (it wasn't sent again)`;
  return report;
}

export function actionName(ctx: Ctx): string {
  return ctx.command ? `\`${ctx.command}\`` : "the action";
}

export async function guarded<T>(ctx: Ctx, page: Page, run: () => Promise<T>): Promise<T> {
  try {
    return await raceDialog(page, run, actionName(ctx));
  } catch (error) {
    if (error instanceof BrowseError) throw refusedRetry(ctx.command, error);
    throw error;
  }
}

export function dialogAfterwards(error: unknown): string | null {
  if (!(error instanceof BrowseError) || error.code !== "dialog_blocked") return null;
  const dialog = (error.data?.["dialog"] ?? {}) as Record<string, unknown>;
  return `a JavaScript ${String(dialog["type"] ?? "dialog")} dialog opened afterwards and froze the page`;
}

async function finishGuarded(
  ctx: Ctx,
  page: Page,
  before: View | null,
  watch: NetworkWatch,
  navigations: number,
  batch: BatchObserve | undefined,
  captureFrom: number | null,
  receipts: ReceiptWatch,
  afterSettle?: () => Promise<boolean>,
): Promise<Report> {
  try {
    return decorate(await raceDialog(page, () => finish(ctx, page, before, watch, navigations, batch, captureFrom, afterSettle), actionName(ctx)), page, watch, receipts);
  } catch (error) {
    const why = dialogAfterwards(error);
    if (why === null) throw error;
    await watch.stop();
    return decorate(landedReport(page, watch, why), page, watch, receipts);
  }
}

function lineOf(watch: NetworkWatch, from: number): WatchLike {
  return { records: watch.records, order: watch.order.slice(from) };
}

async function finish(
  ctx: Ctx,
  page: Page,
  before: View | null,
  watch: NetworkWatch,
  navigations: number,
  batch: BatchObserve | undefined,
  captureFrom: number | null,
  afterSettle?: () => Promise<boolean>,
): Promise<Report> {
  const state = ctx.state;
  let settledNow: boolean;
  try {
    const settling = clock();
    settledNow = await watch.settle(() => navigationBusy(page, navigations));
    if (afterSettle !== undefined && (await afterSettle())) {
      settledNow = await watch.settle(() => navigationBusy(page, navigations));
    }
    spent("settle_ms", settling);
    if (captureFrom !== null) await observeHooks.capture(page, lineOf(watch, captureFrom));
  } finally {
    await watch.stop();
  }
  let nodes: Node[];
  let after: View;
  try {
    await state.reattach(page);
    nodes = await collect(state, page);
    adoptRefs(state, page, nodes);
    after = await remember(state, page, nodes);
  } catch (error) {
    if (error instanceof ConnectionLost || !(error instanceof BrowseError)) throw error;
    const report = diff(null, errorView(page), watch.writes());
    report.document = "unknown";
    report.error = error.message;
    return report;
  }
  if (batch !== undefined) {
    const frame = viewFrame(state, page);
    batch.current = { page, view: after, frame, loader: page.loader(frame), navigations: page.navigations };
  }
  const report = diff(before, after, watch.writes(), true);
  report.notes = report.document === "new" ? arrivalNotes(state, before, after) : null;
  markShown(state, report, after);
  if (!settledNow) report.unsettled = true;
  if (before === null) report.document = "unknown";
  await addText(ctx, page, nodes, report, before);
  return report;
}

export async function observe<T>(
  ctx: Ctx,
  page: Page,
  run: () => Promise<T>,
  react: Reaction | null = null,
  afterSettle?: () => Promise<boolean>,
): Promise<[T, Report | null]> {
  const state = ctx.state;
  const batch = batches.get(state);
  if (batch?.pending && (batch.pending.page !== page || batch.pending.session !== page.session)) batch.flushed = await flushBatch(ctx, batch);
  await refuseIfDialog(page, actionName(ctx));
  if (ctx.options["no_changes"] || ctx.options["settle_only"]) {
    if (batch?.pending) batch.flushed = await flushBatch(ctx, batch);
    if (react !== null) await raceDialog(page, () => watchReaction(state, page, react), actionName(ctx), false);
    if (ctx.options["no_changes"]) return [await guarded(ctx, page, run), null];
    let landed: { value: T } | null = null;
    const work = async () => {
      const value = await guarded(ctx, page, run);
      landed = { value };
      return value;
    };
    try {
      return [await raceDialog(page, () => settled(page, work, Boolean(ctx.options["settle_only"]), afterSettle), actionName(ctx)), null];
    } catch (error) {
      const why = dialogAfterwards(error);
      const done = landed as { value: T } | null;
      if (why === null || done === null) throw error;
      return [done.value, dialogReport(page, why)];
    }
  }
  const group = batch?.pending ?? null;
  const reused = group === null && batch !== undefined ? reusable(state, page, batch.previous) : null;
  const before = group !== null ? group.before : (reused ?? (await viewBefore(state, page, actionName(ctx))));
  const watch = group !== null ? group.watch : new NetworkWatch(page);
  const receipts = group !== null ? group.receipts : new ReceiptWatch(page);
  const navigations = group !== null ? group.navigations : page.navigations;
  const holding = batch !== undefined && batch.defer;
  const session = group !== null ? group.session : page.session;
  let lineStart = 0;
  let value: T;
  try {
    if (group === null) receipts.start();
    await raceDialog(
      page,
      async () => {
        if (group === null) await watch.start();
        lineStart = watch.order.length;
        if (react !== null) await watchReaction(state, page, react);
      },
      actionName(ctx),
      false,
    );
    value = await guarded(ctx, page, run);
  } catch (error) {
    if (batch !== undefined && (group !== null || holding)) batch.pending = { page, session, before, watch, navigations, receipts };
    else {
      receipts.stop();
      await watch.stop();
    }
    throw error;
  }
  if (holding) {
    batch.pending = { page, session, before, watch, navigations, receipts };
    await watch.settleLine(lineStart);
    await observeHooks.capture(page, lineOf(watch, lineStart));
    return [value, null];
  }
  if (batch !== undefined) batch.pending = null;
  try {
    return [value, await finishGuarded(ctx, page, before, watch, navigations, batch, lineStart, receipts, afterSettle)];
  } catch (error) {
    receipts.stop();
    if (error instanceof ConnectionLost) {
      await watch.stop();
      return [value, landedReport(page, watch, error.message)];
    }
    if (batch !== undefined && group !== null && error instanceof BrowseError) {
      await watch.stop();
      const report = diff(null, errorView(page), watch.writes());
      report.document = "unknown";
      report.error = error.message;
      batch.flushed = report;
      batch.flushedPartly = true;
    }
    throw error;
  }
}

export async function settled<T>(page: Page, run: () => Promise<T>, fast = false, afterSettle?: () => Promise<boolean>): Promise<T> {
  const watch = new NetworkWatch(page);
  const navigations = page.navigations;
  try {
    await watch.start();
    const value = await run();
    const settling = clock();
    await watch.settle(() => navigationBusy(page, navigations), fast);
    if (afterSettle !== undefined && (await afterSettle())) {
      await watch.settle(() => navigationBusy(page, navigations), fast);
    }
    spent("settle_ms", settling);
    await observeHooks.capture(page, watch);
    return value;
  } finally {
    await watch.stop();
  }
}

export async function arrival(ctx: Ctx, page: Page, cameFrom: string, priorView: View | null = null): Promise<Report | null> {
  const state = ctx.state;
  let nodes: Node[];
  let after: View;
  let report: Report;
  const journal = state.beginRefJournal(page);
  let committed = false;
  try {
    await page.refreshFrames();
    const frame = viewFrame(state, page);
    const url = page.url;
    const loader = page.loader(frame);
    nodes = await collect(state, page);
    await readChromeDestinations(page, nodes);
    const title = collectedTitles.get(nodes) ?? (await titleOf(page));
    if ((await page.settledFrames()) === null) return null;
    const textFrames = new Map<string, { loader: string | null; session: string | null }>();
    const unchanged: TextGuard = Object.assign(
      () => {
        sameIdentity(page, nodes);
        if (viewFrame(state, page) !== frame || page.url !== url || page.loader(frame) !== loader) throw new BrowseError(ARRIVAL_MOVED, null, "document_changed");
        for (const [read, seen] of textFrames) {
          if (!page.frames.has(read) || page.loader(read) !== seen.loader || page.sessionFor(read) !== seen.session) throw new BrowseError(ARRIVAL_MOVED, null, "document_changed");
        }
      },
      {
        reading: (read: string) => {
          if (!textFrames.has(read)) textFrames.set(read, { loader: page.loader(read), session: page.sessionFor(read) });
        },
      },
    );
    unchanged();
    after = viewOf(state, page, nodes, title);
    report = diff(null, after);
    if (foldsArrivalChrome(priorView, after.url, after.loader)) {
      const { chromePrefix, chromeSuffix } = foldSameOriginChrome(priorView, report.added, after.url);
      if (chromePrefix > 0) report.chromePrefix = chromePrefix;
      if (chromeSuffix > 0) report.chromeSuffix = chromeSuffix;
    }
    markBack(state, report);
    await addText(ctx, page, nodes, report, null, unchanged);
    if ((await page.settledFrames()) === null) throw new BrowseError(ARRIVAL_MOVED, null, "document_changed");
    unchanged();
    report.notes = arrivalNotes(state, { ...errorView(page), url: cameFrom }, after);
    state.views.set(page.targetId, after);
    adoptRefs(state, page, nodes);
    const batch = batches.get(state);
    if (batch !== undefined) batch.current = { page, view: after, frame, loader, navigations: page.navigations };
    noteShownRows(state, report, after);
    committed = true;
  } catch (error) {
    if (error instanceof ConnectionLost || !(error instanceof BrowseError)) throw error;
    return null;
  } finally {
    state.endRefJournal(journal, committed);
  }
  flag("open_report", true);
  return report;
}

async function readChromeDestinations(page: Page, nodes: readonly Node[]): Promise<void> {
  const byFrame = new Map<string, Node[]>();
  for (const link of chromeLinks(nodes)) {
    const axUrl = link.props.get("url");
    if (typeof axUrl === "string" && axUrl) {
      link.url = axUrl;
      continue;
    }
    byFrame.set(link.frame as string, [...(byFrame.get(link.frame as string) ?? []), link]);
  }
  for (const [frame, links] of byFrame) {
    try {
      await linkUrls(page, links, frame);
    } catch (error) {
      if (error instanceof ConnectionLost || error instanceof Cancelled || !(error instanceof BrowseError)) throw error;
    }
  }
}

function arrivalNotes(state: State, before: View | null, after: View): string | null {
  return observeHooks.arrivalNotes(state, before, after);
}

const ARRIVAL_MOVED = "The page changed document while its arrival was being read, so nothing from it was kept";

type TextGuard = (() => void) & { reading: (frame: string) => void };

const UNGUARDED: TextGuard = Object.assign(() => {}, { reading: () => {} });

async function addText(ctx: Ctx, page: Page, nodes: Node[], report: Report, before: View | null, unchanged: TextGuard = UNGUARDED): Promise<void> {
  if (ctx.options["no_text"] || report.document === "unknown") return;
  const frame = viewFrame(ctx.state, page);
  let anchors: Node[];
  let budget: number;
  if (moved(report)) {
    anchors = [];
    budget = NAVIGATED_TEXT;
  } else {
    anchors = openedAnchors(report, nodes, before).filter((node) => node.frame === frame);
    budget = OPENED_TEXT;
    if (anchors.length === 0) return;
  }
  const refs = new Map<string, string>();
  for (const node of walk(nodes)) if (node.ref && node.backend !== null) refs.set(JSON.stringify([node.frame, node.backend]), node.ref);
  let text: TextBlock | null;
  try {
    text = await pageText(ctx.state, page, frame, budget, anchors, refs, false, unchanged);
  } catch (error) {
    if (error instanceof ConnectionLost || !(error instanceof BrowseError)) throw error;
    return;
  }
  if (text === null || !addsText(text.lines, freshRows(report))) return;
  report.text = text;
  flag("change_text", true);
  count("change_text_chars", text.lines.reduce((total, line) => total + pyLen(line) + 1, 0));
}

const ANCHOR_CONCURRENCY = 16;

async function resolveAnchors(page: Page, anchors: readonly Node[]): Promise<Element[]> {
  if (anchors.length === 0) return [];
  const results = new Array<Element | null>(anchors.length).fill(null);
  const errors = new Array<{ error: unknown } | null>(anchors.length).fill(null);
  let next = 0;
  let failed = false;
  const workers = Array.from({ length: Math.min(ANCHOR_CONCURRENCY, anchors.length) }, async () => {
    while (next < anchors.length && !failed) {
      const index = next++;
      const node = anchors[index]!;
      try {
        results[index] = await page.resolveBackend(node.backend as number, node.frame as string, "opened content");
      } catch (error) {
        errors[index] = { error };
        failed = true;
      }
    }
  });
  await Promise.all(workers);
  for (const entry of errors) if (entry !== null) throw entry.error;
  return results.filter((element): element is Element => element !== null);
}

async function pageText(state: State, page: Page, frame: string, budget: number, anchors: readonly Node[], refs: Map<string, string>, nested = false, unchanged: TextGuard = UNGUARDED): Promise<TextBlock | null> {
  unchanged.reading(frame);
  const elements = await resolveAnchors(page, anchors);
  if (anchors.length > 0 && elements.length === 0) return null;
  const found = dict(await page.call(CHANGES_TEXT_JS, [budget, ...elements], { frame, read: true }));
  unchanged();
  if (!found["text"]) return null;
  const kinds = Array.isArray(found["kinds"]) ? (found["kinds"] as unknown[]) : [];
  const names = Array.isArray(found["names"]) ? (found["names"] as unknown[]) : [];
  let marked: Element[] = [];
  if (kinds.length > 0) {
    const ids = await backendsOf(page, frame, "ardiaBrowseTextEls", MAX_TEXT_MARKS);
    unchanged();
    const usable = ids.indexOf(0);
    marked = (usable < 0 ? ids : ids.slice(0, usable)).map((id) => new Element(frame, "", id, "text"));
  }
  const inline = new Set<string>();
  const inner = new Map<number, string>();
  const replace = (index: number): string => {
    if (index >= marked.length || index >= kinds.length) return "";
    const element = marked[index] as Element;
    const kind = kinds[index];
    let ref = refs.get(JSON.stringify([frame, element.backendId]));
    if (kind === "image") return `: screenshot @${ref || state.addRef(page, element, "image", String(names[index] ?? ""))}`;
    if (kind === "frame") {
      ref = ref || state.addRef(page, element, "Iframe", String(names[index] ?? ""));
      inner.set(index, ref);
      inline.add(ref);
      return `: frame @${ref}; read`;
    }
    if (!ref) return "";
    inline.add(ref);
    return ` [@${ref}]`;
  };
  const lines: string[] = [];
  const framesAt: [number, number][] = [];
  for (const raw of String(found["text"]).split("\n")) {
    const indexes = [...raw.matchAll(MARKER)].map((match) => Number(match[1]));
    const replaced = raw.replace(MARKER, (_, index: string) => replace(Number(index))).replaceAll("\x01", "");
    const line = pyStrip(redact(replaced).replace(/ {2,}/gu, " "));
    if (line) {
      lines.push(line);
      for (const index of indexes) if (inner.has(index)) framesAt.push([lines.length, index]);
    }
  }
  let more = Boolean(found["more"]);
  let left = budget - lines.reduce((total, line) => total + pyLen(line) + 1, 0);
  for (const [at, index] of nested ? [] : [...framesAt].reverse()) {
    const child = await frameOf(page, marked[index] as Element);
    unchanged();
    if (child === null || left < MIN_FRAME_TEXT) continue;
    const sub = await pageText(state, page, child, left, [], refs, true, unchanged);
    if (sub) {
      lines.splice(at, 0, ...sub.lines);
      for (const ref of sub.refs) inline.add(ref);
      more = more || Boolean(sub.more);
      left -= sub.lines.reduce((total, line) => total + pyLen(line) + 1, 0);
    }
  }
  if (lines.length === 0) return null;
  return { lines, refs: [...inline], more, where: typeof found["where"] === "string" ? found["where"] : "" };
}

async function frameOf(page: Page, element: Element): Promise<string | null> {
  let described: Json;
  try {
    described = await page.send("DOM.describeNode", { backendNodeId: element.backendId }, { session: page.sessionFor(element.frame) });
  } catch (error) {
    if (error instanceof BrowseError) return null;
    throw error;
  }
  const child = dict(described["node"])["frameId"];
  return typeof child === "string" && child && page.frames.has(child) ? child : null;
}

export function attach(result: Result, report: Report | null): Result {
  if (report === null) return result;
  const data = { ...(result.data as Record<string, unknown>), changes: asData(report) };
  let text = renderReport(report, report.document !== "unknown");
  if (report.document === "unknown" && report.added.length > 0) text = text.replace("changes:\n", "changes (no view of the page before, so everything shows as added):\n");
  const attached = new Result(data, `${result.text !== null ? result.text : "✓ Done"}\n${text}`, true);
  attached.failed = result.failed;
  attached.batch = result.batch;
  attached.outputCap = result.outputCap;
  return attached;
}
