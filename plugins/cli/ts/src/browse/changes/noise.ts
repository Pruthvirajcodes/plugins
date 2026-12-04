export const STYLE_THROTTLE_MS = 200;
export const REACTION_EXPIRY_MS = 3000;

export function reactionExpiry(limitSeconds: number, callSeconds: number): number {
  return Math.max(REACTION_EXPIRY_MS, Math.ceil((limitSeconds + callSeconds) * 1000));
}

export const QUIET_WATCH = "ardiaBrowseQuietWatch";

export const MUTATION_NOISE_FILTER = `(record, seen, now) => {
  if (record.type === "attributes") {
    const name = record.attributeName;
    const target = record.target;
    const value = target && target.getAttribute ? target.getAttribute(name) : null;
    if (value === record.oldValue) return false;
    if (name === "style") {
      const last = seen.get(target);
      if (last !== undefined && now - last < ${STYLE_THROTTLE_MS}) return false;
      seen.set(target, now);
    }
    return true;
  }
  if (record.type === "characterData") return !record.target || record.target.data !== record.oldValue;
  return (record.addedNodes ? record.addedNodes.length : 0) > 0 || (record.removedNodes ? record.removedNodes.length : 0) > 0;
}`;

const STOP_QUIET = `const stopQuiet = (watch) => {
    watch.observer.disconnect();
    clearTimeout(watch.timer);
    watch.field.removeEventListener("input", watch.onInput, true);
    watch.field.removeEventListener("keydown", watch.onInput, true);
    if (globalThis.${QUIET_WATCH} === watch) globalThis.${QUIET_WATCH} = null;
  };`;

export const WATCH_REACTION_SOURCE = `(given, id, expiry) => {
  const api = ardiaBrowse;
  const field = given || document.activeElement;
  if (!api.filterField(field)) return false;
  ${STOP_QUIET}
  const keep = ${MUTATION_NOISE_FILTER};
  if (!Object.getOwnPropertyDescriptor(globalThis, "${QUIET_WATCH}")) Object.defineProperty(globalThis, "${QUIET_WATCH}", { value: null, writable: true, enumerable: false });
  if (globalThis.${QUIET_WATCH}) stopQuiet(globalThis.${QUIET_WATCH});
  const watch = { id, field, lastInput: performance.now(), last: 0, observer: null, timer: 0, onInput: null, stop: null };
  watch.stop = () => stopQuiet(watch);
  const expire = () => {
    clearTimeout(watch.timer);
    watch.timer = setTimeout(() => { if (globalThis.${QUIET_WATCH} === watch) stopQuiet(watch); }, Math.max(${REACTION_EXPIRY_MS}, Number(expiry) || 0));
  };
  watch.onInput = () => { watch.lastInput = performance.now(); expire(); };
  field.addEventListener("input", watch.onInput, true);
  field.addEventListener("keydown", watch.onInput, true);
  const results = api.popupIds(field).map((name) => document.getElementById(name)).filter(Boolean);
  const relevant = (record) => !field.contains(record.target)
    && (!results.length || results.some((node) => !node.isConnected || node === record.target || node.contains(record.target)));
  const seen = new WeakMap();
  watch.observer = new MutationObserver((records) => {
    const now = performance.now();
    if (records.some((record) => relevant(record) && keep(record, seen, now))) watch.last = now;
  });
  const options = { subtree: true, childList: true, characterData: true, attributes: true, attributeOldValue: true, characterDataOldValue: true };
  watch.observer.observe(document.documentElement, options);
  for (const frame of document.querySelectorAll("iframe, frame")) {
    try {
      const inner = frame.contentDocument;
      if (inner && inner.documentElement) watch.observer.observe(inner.documentElement, options);
    } catch (error) {}
  }
  const hasInlineAttr = (node) => {
    if (!node || !node.hasAttribute) return false;
    for (const prop of ["oninput", "onbeforeinput", "onkeyup", "onkeydown", "onkeypress", "onchange", "onsearch", "onfocus", "onfocusin", "onpointerdown", "onmousedown", "onclick"]) {
      if (node.hasAttribute(prop)) return true;
    }
    return false;
  };
  let wired = Boolean(
    results.length
    || field.getAttribute("aria-controls")
    || field.getAttribute("aria-owns")
    || field.getAttribute("aria-autocomplete")
    || field.getAttribute("aria-haspopup")
    || field.hasAttribute("aria-expanded")
    || field.getAttribute("list")
    || (field.getAttribute("role") || "").toLowerCase() === "combobox"
  );
  if (!wired) {
    const visited = new Set();
    let cur = field;
    while (cur && visited.size < 256 && !visited.has(cur)) {
      visited.add(cur);
      if (hasInlineAttr(cur)) {
        wired = true;
        break;
      }
      if (cur.assignedSlot) cur = cur.assignedSlot;
      else if (cur.parentNode) cur = cur.parentNode;
      else if (cur.host) cur = cur.host;
      else cur = null;
    }
  }
  expire();
  globalThis.${QUIET_WATCH} = watch;
  return wired ? true : "check";
}`;

export const WATCH_REACTION = `(el, id, expiry) => (${WATCH_REACTION_SOURCE})(el, id, expiry)`;
export const WATCH_REACTION_FOCUSED = `(id, expiry) => (${WATCH_REACTION_SOURCE})(null, id, expiry)`;

export const REACTION_PATH = `(id) => {
  const watch = globalThis.${QUIET_WATCH};
  if (!watch || watch.id !== id || !watch.field) return null;
  const out = [];
  const seen = new Set();
  let cur = watch.field;
  while (cur && out.length < 256 && !seen.has(cur)) {
    seen.add(cur);
    out.push(cur);
    if (cur.assignedSlot) cur = cur.assignedSlot;
    else if (cur.parentNode) cur = cur.parentNode;
    else if (cur.host) cur = cur.host;
    else cur = null;
  }
  return out;
}`;

export const REACTION_STATE = `(id) => {
  const watch = globalThis.${QUIET_WATCH};
  if (!watch || watch.id !== id) return null;
  const now = performance.now();
  const busy = watch.field.getAttribute("aria-busy") === "true" || Boolean(document.querySelector("[aria-busy=true]"));
  return { sinceInput: now - watch.lastInput, sinceLast: watch.last > watch.lastInput ? now - watch.last : null, busy };
}`;

export const UNWATCH_REACTION = `(id) => {
  const watch = globalThis.${QUIET_WATCH};
  if (watch && watch.id === id) watch.stop();
  return true;
}`;
