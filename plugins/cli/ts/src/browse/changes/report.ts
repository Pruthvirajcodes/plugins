import { pyStr, truthy } from "../../pylib/plain.ts";
import { reprText } from "../../pylib/str.ts";
import { attrs, line } from "../snapshot/render.ts";
import { type Node, walk } from "../snapshot/tree.ts";
import type { DialogSeen, DownloadSeen } from "./dialogs.ts";
import type { Throttle } from "./throttle.ts";

export const MAX_ADDED = 40;
export const MAX_NAVIGATED = 150;
export const COLLAPSE_RUN = 6;
export const COLLAPSE_LONG_RUN = 12;
export const RUN_LABEL = 40;
export const COLLAPSED_ROLES: Readonly<Record<string, number>> = {
  option: COLLAPSE_RUN, link: COLLAPSE_RUN, menuitem: COLLAPSE_RUN, menuitemradio: COLLAPSE_RUN, menuitemcheckbox: COLLAPSE_RUN, treeitem: COLLAPSE_RUN,
  generic: COLLAPSE_RUN, button: COLLAPSE_LONG_RUN, radio: COLLAPSE_LONG_RUN, checkbox: COLLAPSE_LONG_RUN, switch: COLLAPSE_LONG_RUN, tab: COLLAPSE_LONG_RUN,
};
export const KEPT_STATES = new Set(["selected", "pressed", "expanded=true"]);
export const RUN_HINT = "(a run of the same role is one line; `snapshot -i` lists each, `find role <role> <action> --name <text>` acts on one)";
export const MAX_REMOVED_LINES = 5;
export const MAX_REMOVED_REFS = 30;
export const MAX_WRITES = 20;
export const OPENED_TEXT = 1200;
export const NAVIGATED_TEXT = 3000;
export const NAVIGATED_REPORT = 5400;
export const MIN_NAVIGATED_LIST = 1200;
export const OPENED_LEVEL = 2;
export const CONTAINER_ROLES = new Set(["dialog", "alertdialog", "article", "region"]);
export const MIN_NEW_TEXT = 40;

export type Row = { ref: string; level: number; role: string; name: string; value: string; attrs: string[]; line: string };
export type Write = Record<string, unknown>;
export type View = { target: string; loader: string; url: string; title: string; entries: Row[]; containers: Set<string> };
export type TextBlock = { lines: string[]; more?: unknown; where?: string | null; refs: string[] };
export type Report = {
  rerendered: [Row, Row][];
  document: string;
  url: { from: string; to: string } | null;
  title: { from: string; to: string } | null;
  added: Row[];
  removed: Row[];
  changed: [Row, Row][];
  network: Write[];
  context: Row[];
  chromePrefix?: number;
  chromeSuffix?: number;
  back?: string[];
  text?: TextBlock | null;
  notes?: string | null;
  unsettled?: boolean;
  error?: string | null;
  dialogs?: DialogSeen[];
  downloads?: DownloadSeen[];
  throttle?: Throttle | null;
  navigationError?: string | null;
  settleLimit?: number;
};

const CHROME_LANDMARKS = new Set(["banner", "navigation", "contentinfo"]);
const rowChrome = new WeakMap<Row, boolean>();
const rowDestination = new WeakMap<Row, string>();

export function markRowChrome(row: Row, inChrome: boolean): Row {
  rowChrome.set(row, inChrome);
  return row;
}

export function entry(level: number, node: Node, chrome?: boolean): Row {
  const row: Row = {
    ref: node.ref as string,
    level,
    role: node.role,
    name: node.name,
    value: node.value,
    attrs: attrs(node, false).filter((attr) => !attr.startsWith("ref=")),
    line: line(node, 0, false).slice(2),
  };
  if (chrome !== undefined) rowChrome.set(row, chrome);
  if (node.url) rowDestination.set(row, node.url);
  return row;
}

export function entriesOf(nodes: readonly Node[]): Row[] {
  const rows: Row[] = [];
  const visit = (node: Node, level: number, inChrome: boolean, inMain: boolean) => {
    const insideMain = inMain || node.role === "main";
    const chrome = !insideMain && (inChrome || CHROME_LANDMARKS.has(node.role));
    let here = level;
    if (node.ref) {
      rows.push(entry(here, node, chrome));
      here += 1;
    }
    for (const child of node.children) visit(child, here, chrome, insideMain);
  };
  for (const node of nodes) visit(node, 0, false, false);
  return rows;
}

export function chromeLinks(nodes: readonly Node[]): Node[] {
  const links: Node[] = [];
  const visit = (node: Node, inChrome: boolean) => {
    if (node.role === "main") return;
    const chrome = inChrome || CHROME_LANDMARKS.has(node.role);
    if (chrome && node.ref && node.role === "link" && node.backend !== null) links.push(node);
    for (const child of node.children) visit(child, chrome);
  };
  for (const node of nodes) visit(node, false);
  return links;
}

export function foldsArrivalChrome(prior: View | null, url: string, loader: string): prior is View {
  return prior !== null && prior.loader !== loader && prior.url !== url && sameOrigin(prior.url, url);
}

export function containerKey(frame: string | null, backend: number): string {
  return JSON.stringify([frame, backend]);
}

export function containersOf(nodes: readonly Node[]): Set<string> {
  const out = new Set<string>();
  for (const node of walk(nodes)) if (CONTAINER_ROLES.has(node.role) && node.backend !== null) out.add(containerKey(node.frame, node.backend));
  return out;
}

export function rowKey(row: Row): string {
  return JSON.stringify([row.role, row.name, row.value, row.attrs]);
}

export function rerendered(added: readonly Row[], removed: readonly Row[]): [Row, Row][] {
  const waiting = new Map<string, Row[]>();
  for (const row of removed) {
    const key = JSON.stringify([row.level, rowKey(row)]);
    const list = waiting.get(key) ?? [];
    list.push(row);
    waiting.set(key, list);
  }
  const pairs: [Row, Row][] = [];
  for (const row of added) {
    const same = waiting.get(JSON.stringify([row.level, rowKey(row)]));
    if (same && same.length) pairs.push([same.shift() as Row, row]);
  }
  return pairs;
}

const CHROME_ROLES = new Set(["link", "button", "menuitem", "tab", "searchbox", "textbox"]);

function sameOrigin(a: string, b: string): boolean {
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    return ua.origin !== "null" && ua.origin === ub.origin;
  } catch {
    return false;
  }
}

function sameChromeRow(a: Row, b: Row): boolean {
  return (
    rowChrome.get(a) === true &&
    rowChrome.get(b) === true &&
    a.role === b.role &&
    a.name === b.name &&
    a.value === b.value &&
    a.attrs.length === b.attrs.length &&
    a.attrs.every((item, index) => item === b.attrs[index]) &&
    (a.role !== "link" || rowDestination.has(a)) &&
    rowDestination.get(a) === rowDestination.get(b) &&
    CHROME_ROLES.has(a.role)
  );
}

export function foldSameOriginChrome(before: View, added: readonly Row[], afterUrl: string): { chromePrefix: number; chromeSuffix: number } {
  if (!sameOrigin(before.url, afterUrl) || before.entries.length === 0 || added.length === 0) return { chromePrefix: 0, chromeSuffix: 0 };
  let prefix = 0;
  const maxPrefix = Math.min(before.entries.length, added.length);
  while (prefix < maxPrefix && sameChromeRow(before.entries[prefix] as Row, added[prefix] as Row)) prefix += 1;
  if (prefix < 3) prefix = 0;
  let suffix = 0;
  const maxSuffix = Math.min(before.entries.length - prefix, added.length - prefix);
  while (
    suffix < maxSuffix &&
    sameChromeRow(before.entries[before.entries.length - 1 - suffix] as Row, added[added.length - 1 - suffix] as Row)
  ) suffix += 1;
  if (suffix < 2) suffix = 0;
  if (prefix + suffix >= added.length) return { chromePrefix: 0, chromeSuffix: 0 };
  return { chromePrefix: prefix, chromeSuffix: suffix };
}

export function diff(before: View | null, after: View, writes: readonly Write[] | null = null, foldChrome = false): Report {
  const newDocument = before === null || before.loader !== after.loader;
  const old = new Map<string, Row>();
  if (!newDocument) for (const row of before.entries) old.set(row.ref, row);
  const now = new Map<string, Row>();
  for (const row of after.entries) now.set(row.ref, row);
  const added = after.entries.filter((row) => !old.has(row.ref));
  const { chromePrefix, chromeSuffix } = foldChrome && newDocument && before !== null ? foldSameOriginChrome(before, added, after.url) : { chromePrefix: 0, chromeSuffix: 0 };
  const removed = newDocument ? [] : before.entries.filter((row) => !now.has(row.ref));
  const changed: [Row, Row][] = [];
  for (const row of after.entries) {
    const was = old.get(row.ref);
    if (was !== undefined && rowKey(was) !== rowKey(row)) changed.push([was, row]);
  }
  return {
    rerendered: rerendered(added, removed),
    document: newDocument ? "new" : "same",
    url: before !== null && before.url !== after.url ? { from: before.url, to: after.url } : null,
    title: before !== null && before.title !== after.title ? { from: before.title, to: after.title } : null,
    added,
    removed,
    changed,
    network: [...(writes ?? [])],
    context: after.entries,
    ...(chromePrefix > 0 ? { chromePrefix } : {}),
    ...(chromeSuffix > 0 ? { chromeSuffix } : {}),
  };
}

export function public_(row: Row): Pick<Row, "ref" | "role" | "name" | "value" | "attrs"> {
  return { ref: row.ref, role: row.role, name: row.name, value: row.value, attrs: row.attrs };
}

export function was(old: Row, now: Row): string {
  if (old.value !== now.value) return old.value ? ` (was ${reprText(old.value)})` : " (was empty)";
  if (old.name !== now.name) return ` (was named ${reprText(old.name)})`;
  if (JSON.stringify(old.attrs) !== JSON.stringify(now.attrs)) return old.attrs.length ? ` (was [${old.attrs.join(", ")}])` : " (was plain)";
  return "";
}

export function networkLine(write: Write): string {
  const list = write.statuses;
  const statuses = truthy(list) && Array.isArray(list) ? list.map(pyStr).join(" → ") : "";
  const failed = write.failed;
  const outcome = truthy(failed) ? pyStr(failed) : statuses || "pending";
  return `${pyStr(write.method)} ${pyStr(write.url)} → ${outcome}`;
}

export function plural(role: string, count: number): string {
  if (count === 1) return role;
  return role + (role.endsWith("x") || role.endsWith("s") || role.endsWith("ch") ? "es" : "s");
}

export function keptWhole(row: Row): boolean {
  return row.attrs.some((attr) => KEPT_STATES.has(attr) || attr.startsWith("checked=true") || attr === "checked=mixed");
}

export type Part = { kind: "row"; row: Row } | { kind: "run"; rows: Row[]; items: Row[]; parent: Row | undefined };

function rowSubtreeEnds(rows: readonly Row[]): number[] {
  const ends = new Array<number>(rows.length).fill(rows.length);
  const open: number[] = [];
  for (let index = 0; index < rows.length; index += 1) {
    const level = (rows[index] as Row).level;
    while (open.length > 0 && (rows[open.at(-1) as number] as Row).level >= level) ends[open.pop() as number] = index;
    open.push(index);
  }
  return ends;
}

export function itemRuns(rows: readonly Row[], parents: ReadonlyMap<string, Row> = new Map()): Part[] {
  const out: Part[] = [];
  const ends = rowSubtreeEnds(rows);
  let index = 0;
  while (index < rows.length) {
    const row = rows[index] as Row;
    const run = Object.hasOwn(COLLAPSED_ROLES, row.role) ? (COLLAPSED_ROLES[row.role] as number) : null;
    if (run === null) {
      out.push({ kind: "row", row });
      index += 1;
      continue;
    }
    const items: Row[] = [row];
    let end = ends[index] as number;
    while (end < rows.length) {
      const other = rows[end] as Row;
      if (other.level !== row.level || other.role !== row.role) break;
      items.push(other);
      end = ends[end] as number;
    }
    if (items.length >= run) {
      out.push({ kind: "run", rows: rows.slice(index, end), items, parent: parents.get(row.ref) });
      index = end;
    } else {
      out.push({ kind: "row", row });
      index += 1;
    }
  }
  return out;
}

export function parentsOf(rows: readonly Row[]): Map<string, Row> {
  const stack: Row[] = [];
  const out = new Map<string, Row>();
  for (const row of rows) {
    while (stack.length && (stack.at(-1) as Row).level >= row.level) stack.pop();
    if (stack.length) out.set(row.ref, stack.at(-1) as Row);
    stack.push(row);
  }
  return out;
}

export function moved(report: Report): boolean {
  return report.document === "new" || truthy(report.url) || truthy(report.title);
}

export function freshRows(report: Report): Row[] {
  const back = new Set(report.back ?? []);
  const redrawn = new Set((report.rerendered ?? []).map(([, now]) => now.ref));
  return report.added.filter((row) => !back.has(row.ref) && !redrawn.has(row.ref));
}

export function plainRow(row: Row): boolean {
  return !row.value && row.attrs.every((attr) => attr.startsWith("level="));
}
