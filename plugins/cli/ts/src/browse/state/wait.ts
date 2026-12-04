import { formatG } from "../../pylib/format.ts";
import { Cancelled, checkCancelled, currentSignal, sleep } from "../cdp/cancel.ts";
import { BrowseError } from "../daemon-errors.ts";
import type { Page } from "./page.ts";
import type { Listener } from "./state.ts";

export function monotonic(): number {
  return performance.now() / 1000;
}

export async function waitUntil<T>(check: () => Promise<T>, timeout: number, interval = 0.1, what = "condition"): Promise<T> {
  const deadline = monotonic() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (monotonic() >= deadline) throw new BrowseError(`Timed out after ${formatG(timeout * 1000)}ms waiting for ${what}`, null, "timeout");
    await sleep(interval);
  }
}

export function waitWake(seconds: number, register: (wake: () => void) => () => void): Promise<void> {
  const signal = currentSignal();
  checkCancelled(signal);
  const ms = Math.max(1, Math.ceil(seconds * 1000));
  return new Promise<void>((resolve, reject) => {
    let done = false;
    let unregister = () => {};
    let abortAttached = false;
    const finish = (error?: unknown) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      unregister();
      if (abortAttached) signal?.removeEventListener("abort", onAbort);
      if (error !== undefined) reject(error);
      else resolve();
    };
    const onWake = () => finish();
    const onAbort = () => finish(new Cancelled());
    const timer = setTimeout(() => finish(), ms);
    const unsub = register(onWake);
    if (done) {
      unsub();
      return;
    }
    unregister = unsub;
    if (signal !== null) {
      signal.addEventListener("abort", onAbort, { once: true });
      abortAttached = true;
      if (signal.aborted) onAbort();
    }
  });
}

export async function waitPageEvents(
  page: Page,
  events: ReadonlySet<string>,
  check: () => Promise<boolean> | boolean,
  timeout: number,
  interval: number,
  what: string,
  matches?: (method: string, params: Record<string, unknown>) => boolean,
): Promise<void> {
  const deadline = monotonic() + timeout;
  let wake: (() => void) | null = null;
  let woken = false;
  const listener: Listener = (eventPage, method, params) => {
    if (eventPage !== page || !events.has(method)) return;
    if (matches !== undefined && !matches(method, params)) return;
    woken = true;
    const notify = wake;
    wake = null;
    notify?.();
  };
  const listeners = page.state?.listeners;
  listeners?.push(listener);
  try {
    for (;;) {
      checkCancelled(currentSignal());
      woken = false;
      const ready = await check();
      checkCancelled(currentSignal());
      if (ready) return;
      const left = deadline - monotonic();
      if (left <= 0) throw new BrowseError(`Timed out after ${formatG(timeout * 1000)}ms waiting for ${what}`, null, "timeout");
      if (woken) continue;
      await waitWake(Math.min(interval, left), (notify) => {
        wake = notify;
        return () => {
          if (wake === notify) wake = null;
        };
      });
    }
  } finally {
    if (listeners !== undefined) {
      const at = listeners.indexOf(listener);
      if (at >= 0) listeners.splice(at, 1);
    }
  }
}
