import { checkCancelled, currentSignal, sleep } from "../cdp/cancel.ts";
import { BrowseError } from "../daemon-errors.ts";
import { READPAGES_SETTLE_PROBE } from "../js/index.ts";
import { flag } from "../metrics.ts";
import type { Page } from "../state/page.ts";
import { quiet } from "../state/page.ts";
import { FETCH_FRESH } from "../state/records.ts";
import type { Listener } from "../state/state.ts";
import { monotonic, waitWake } from "../state/wait.ts";

export const SETTLE_LIMIT = 3.0;
export const SETTLE_QUIET = 0.3;
export const SETTLE_STATIC_QUIET = 0.03;
export const SETTLE_POLL = 0.1;
export const SETTLE_MIN_PROBE_GAP = 0.025;
export const SAME_DOCUMENT_WAIT = 3.0;

export type Probe = [unknown, unknown, boolean, boolean, number];

const NAV_ACTIVITY_EVENTS = new Set(["Page.loadEventFired", "Page.domContentEventFired", "Page.frameNavigated", "Page.navigatedWithinDocument"]);

function isMainFrameNav(page: Page, method: string, params: Record<string, unknown>): boolean {
  if (!NAV_ACTIVITY_EVENTS.has(method)) return false;
  if (method === "Page.frameNavigated") {
    const frame = params["frame"];
    return frame !== null && typeof frame === "object" && !(frame as Record<string, unknown>)["parentId"];
  }
  if (method === "Page.navigatedWithinDocument") {
    const frameId = typeof params["frameId"] === "string" ? params["frameId"] : null;
    return page.mainFrame === null || frameId === null || frameId === page.mainFrame;
  }
  return true;
}

export async function probe(page: Page): Promise<Probe> {
  try {
    const got = await page.call(READPAGES_SETTLE_PROBE, [], { frame: page.mainFrame, read: true });
    const list = Array.isArray(got) ? got : [];
    return [list[0] ?? null, list[1] ?? null, Boolean(list[2]), Boolean(list[3]), typeof list[4] === "number" ? list[4] : 0];
  } catch (error) {
    if (!quiet(error)) throw error;
    if ((error as BrowseError).code === "tab_detached") await page.state.reattach(page);
    return [null, null, true, false, 0];
  }
}

export function fetching(page: Page, earlier: ReadonlySet<string>): boolean {
  if (!page.networkOn) return false;
  const now = monotonic();
  const log = page.network;
  if (now < log.fetchesBusyUntil) return true;
  for (const [requestId, started] of log.fetchesStarted) if (!earlier.has(requestId) && now - started < FETCH_FRESH) return true;
  return false;
}

export async function settle(page: Page, deadline: number, earlier: ReadonlySet<string> = new Set()): Promise<void> {
  let last: string | null = null;
  let since = monotonic();
  let activityAt = 0;
  let navEvents = 0;
  let mutated = false;
  let waitingForFetch = false;
  let busyWoken = false;
  let wakeBusy: (() => void) | null = null;
  const fireBusyWake = () => {
    busyWoken = true;
    const notify = wakeBusy;
    wakeBusy = null;
    notify?.();
  };
  const listener: Listener = (eventPage, method, params) => {
    if (eventPage !== page) return;
    if (isMainFrameNav(page, method, params)) {
      navEvents += 1;
      activityAt = monotonic();
      fireBusyWake();
      return;
    }
    if ((method === "Network.loadingFinished" || method === "Network.loadingFailed") && waitingForFetch && !fetching(page, earlier)) {
      waitingForFetch = false;
      fireBusyWake();
    }
  };
  const listeners = page.state?.listeners;
  listeners?.push(listener);
  try {
    while (monotonic() < deadline) {
      checkCancelled(currentSignal());
      const probeAt = monotonic();
      const navBefore = navEvents;
      const [ready, fingerprint, probed, staticDoc, mutCount] = await probe(page);
      let busy = probed;
      let busyFromFetch = false;
      const now = monotonic();
      if (!busy && fetching(page, earlier)) {
        busy = true;
        busyFromFetch = true;
        flag("read_waited_for_requests", true);
      }
      if (navEvents !== navBefore) {
        mutated = true;
        since = Math.max(since, activityAt, now);
      } else if (activityAt > since) {
        since = activityAt;
      }
      const seen = JSON.stringify([ready, fingerprint, busy, staticDoc, mutCount]);
      if (seen !== last) {
        if (last !== null) mutated = true;
        last = seen;
        since = now;
      }
      const quietTarget = staticDoc && !mutated && navEvents === 0 ? SETTLE_STATIC_QUIET : SETTLE_QUIET;
      if (seen === last && ready === "complete" && !busy && now - since >= quietTarget) return;
      const left = Math.max(deadline - now, 0);
      if (left <= 0) return;
      const quietNow = ready === "complete" && !busy;
      const waitFor = Math.min(quietNow ? Math.min(SETTLE_POLL, Math.max(quietTarget - (now - since), 0.005)) : SETTLE_POLL, left);
      if (quietNow) {
        waitingForFetch = false;
        await waitWake(waitFor, () => () => {});
      } else {
        busyWoken = false;
        waitingForFetch = busyFromFetch;
        const minWait = Math.min(Math.max(SETTLE_MIN_PROBE_GAP - (now - probeAt), 0), waitFor);
        if (minWait > 0.002) await waitWake(minWait, () => () => {});
        const fetchDone = waitingForFetch && !fetching(page, earlier);
        if (!busyWoken && !fetchDone) {
          const rest = waitFor - (monotonic() - now);
          if (rest > 0.002) {
            await waitWake(rest, (notify) => {
              wakeBusy = notify;
              return () => {
                if (wakeBusy === notify) wakeBusy = null;
              };
            });
          }
        }
        waitingForFetch = false;
      }
    }
  } finally {
    if (listeners !== undefined) {
      const at = listeners.indexOf(listener);
      if (at >= 0) listeners.splice(at, 1);
    }
  }
}

export async function routeChanged(page: Page, before: unknown, deadline: number): Promise<void> {
  while (monotonic() < deadline) {
    const [, fingerprint, busy] = await probe(page);
    if (busy || fingerprint !== before) return;
    await sleep(SETTLE_POLL / 2);
  }
}

export function sameDocument(page: Page, url: string): boolean {
  const current = page.url || "";
  return url.includes("#") && !current.startsWith("about:") && current.split("#")[0] === url.split("#")[0];
}

export async function beforeNavigating(page: Page, url: string): Promise<unknown> {
  return sameDocument(page, url) ? (await probe(page))[1] : null;
}

export async function afterSameDocument(page: Page, before: unknown, deadline: number, earlier: ReadonlySet<string> = new Set()): Promise<void> {
  await routeChanged(page, before, Math.min(deadline, monotonic() + SAME_DOCUMENT_WAIT));
  await settle(page, Math.min(deadline, monotonic() + SETTLE_LIMIT), earlier);
}

export async function arrivedText(page: Page, loader: string): Promise<boolean> {
  let length: unknown;
  try {
    length = await page.call("() => (document.body && document.body.innerText || '').trim().length", [], { frame: page.mainFrame, read: true });
  } catch (error) {
    if (quiet(error)) return false;
    throw error;
  }
  return page.loader(page.mainFrame) === loader && Boolean(length);
}
