import { createHash } from "node:crypto";
import { dumps, Float, type JsonObject, type Value } from "../../json.ts";
import { strOf, truthy } from "../../py.ts";
import { groupThousands } from "../../pylib/format.ts";
import { BrowseError } from "../daemon-errors.ts";
import { closeFd, entryInfo, listNames, lockWithin, lockHeld, openPrivateFile, PathError, readPrivateJson, unlinkQuietly, writePrivateJson } from "../paths.ts";
import { tokenHex, wallSeconds } from "../tokens.ts";

export const LOCK = "tabs.lock";
export const STALE_FILE_SECONDS = 3 * 24 * 3600;
export const VERSION = 3n;
export const MAX_IDS = 1500;
export const MAX_TEMPORARIES = 32;
export const MAX_FILE = 8 * 1024 * 1024;
export const FILE_BUDGET = 1024 * 1024;
export const CLOSE_HOLD = 30.0;
export const HOLD_MARK = "#";
export const SESSION_TABS = "session-tabs.json";
export const SESSION_TABS_VERSION = 2n;
export const MAX_SESSION_TABS = 64;
export const MAX_SESSIONS = 32;
export const MOTION_CLAIMS = "motion-claims.json";
export const MAX_MOTION_TARGETS = 64;

export type Instance = string | null;
type Data = JsonObject;
type Table = "opened" | "using" | "closing" | "ids";

function table(data: Data, name: Table): JsonObject {
  return data.get(name) as JsonObject;
}

export function nonceOf(slot: string): string {
  return slot.slice("SLOT".length).toLowerCase();
}

export function temporaryLimit(): BrowseError {
  return new BrowseError(
    `Ardia already has ${MAX_TEMPORARIES} tabs open for ardia browse reads and scripts; let them finish, or end ` +
      "idle sessions with `ardia browse close --all`",
    null,
    "temporary_limit",
  );
}

function map(value: Value | undefined): JsonObject {
  return value instanceof Map ? value : new Map();
}

function num(value: Value | undefined): number {
  if (typeof value === "bigint") return Number(value);
  if (value instanceof Float) return value.value;
  if (typeof value === "boolean") return value ? 1 : 0;
  return 0;
}

function text(value: Value | undefined, fallback = ""): string {
  return typeof value === "string" ? value : value === undefined ? fallback : strOf(value);
}

function now(): Float {
  return new Float(wallSeconds());
}

function encodedSize(value: Value): number {
  return Buffer.byteLength(dumps(value, "spaced"), "utf8");
}

function fresh(instance: Instance): Data {
  return new Map<string, Value>([
    ["version", VERSION],
    ["instance", instance],
    ["next", 1n],
    ["ids", new Map()],
    ["opened", new Map()],
    ["using", new Map()],
    ["closing", new Map()],
  ]);
}

function wellShaped(data: Value | undefined, instance: Instance): data is Data {
  if (!(data instanceof Map) || data.get("instance") !== instance || data.get("version") !== VERSION) return false;
  return ["ids", "opened", "using", "closing"].every((key) => data.get(key) instanceof Map) && data.has("next");
}

function sessionTabsShaped(data: Value | undefined): data is Data {
  if (!(data instanceof Map) || data.get("version") !== SESSION_TABS_VERSION) return false;
  const sessions = data.get("sessions");
  return sessions instanceof Map && [...sessions.values()].every((tabs) => tabs instanceof Map && [...tabs.values()].every((entry) => entry instanceof Map));
}

function moveSessionTabs(sessions: JsonObject, handoffs: readonly Handoff[]): void {
  for (const { target, to } of handoffs) {
    const moved: string[] = [];
    for (const [session, tabs] of [...sessions]) {
      if (session === to || !(tabs instanceof Map)) continue;
      const leaving = [...tabs].filter(([, entry]) => text(map(entry).get("target")) === target).map(([app]) => app);
      if (leaving.length === 0) continue;
      moved.push(...leaving);
      const kept = new Map([...tabs].filter(([app]) => !leaving.includes(app)));
      if (kept.size > 0) sessions.set(session, kept);
      else sessions.delete(session);
    }
    if (moved.length === 0) continue;
    const dest = new Map(map(sessions.get(to)));
    for (const app of moved) dest.set(app, new Map<string, Value>([["run", ""], ["target", target], ["at", now()]]));
    sessions.set(to, dest);
  }
}

function heldElsewhere(sessions: JsonObject, owner: string, app: string): boolean {
  for (const [session, tabs] of sessions) if (session !== owner && tabs instanceof Map && tabs.has(app)) return true;
  return false;
}

function newest<T>(entries: Iterable<[string, T]>, at: (value: T) => number, keep: number): [string, T][] {
  return [...entries].sort((a, b) => at(b[1]) - at(a[1])).slice(0, keep);
}

function latest(tabs: Value): number {
  return Math.max(0, ...[...map(tabs).values()].map((entry) => num(map(entry).get("at"))));
}

export type SessionTab = { run: string; target: string; at: number };

type Handoff = { target: string; to: string };
type NextOwner = { key: string; session: string; owner: string };

export class Registry {
  readonly run: string;
  readonly instances = new Set<Instance>();

  constructor(
    readonly browseFd: number | null,
    readonly key: string,
    readonly session: string,
    readonly owner: string = key,
  ) {
    this.run = tokenHex(8);
  }

  static fileFor(instance: Instance): string {
    return `tabs-${createHash("sha256").update(Buffer.from(strOf(instance), "utf8")).digest("hex").slice(0, 20)}.json`;
  }

  private pruneFiles(dir: number, keep: string): void {
    const cutoff = wallSeconds() - STALE_FILE_SECONDS;
    for (const name of listNames(dir)) {
      if (!name.startsWith("tabs-") || !name.endsWith(".json") || name === keep) continue;
      try {
        if (entryInfo(dir, name).mtime < cutoff) unlinkQuietly(name, dir);
      } catch {}
    }
  }

  private handoffs: Handoff[] | null = null;

  private locked<T>(use: () => T): T {
    const lock = openPrivateFile(LOCK, this.browseFd as number);
    try {
      lockWithin(lock, "The tab registry");
      return use();
    } finally {
      closeFd(lock);
    }
  }

  private open<T>(instance: Instance, use: (data: Data) => T): T {
    this.instances.add(instance);
    return this.locked(() => this.openLocked(instance, use));
  }

  private openLocked<T>(instance: Instance, use: (data: Data) => T): T {
    const handoffs: Handoff[] = [];
    this.handoffs = handoffs;
    let result: [T, (() => void) | null];
    try {
      result = this.openHeld(instance, use);
    } finally {
      this.handoffs = null;
    }
    if (handoffs.length > 0) this.sessionTabsHeld((sessions) => moveSessionTabs(sessions, handoffs));
    result[1]?.();
    return result[0];
  }

  private openHeld<T>(instance: Instance, use: (data: Data) => T): [T, (() => void) | null] {
    const dir = this.browseFd as number;
    const name = Registry.fileFor(instance);
    {
      let loaded: Value | undefined;
      try {
        loaded = readPrivateJson(name, dir, MAX_FILE);
      } catch (error) {
        if (!(error instanceof PathError)) throw error;
        loaded = undefined;
      }
      let data: Data;
      if (wellShaped(loaded, instance) && this.withinCaps(loaded)) data = loaded;
      else {
        this.pruneFiles(dir, name);
        data = fresh(instance);
      }
      const before = dumps(data, "compact");
      const result = use(data);
      if (dumps(data, "compact") === before) return [result, null];
      this.compact(data);
      return [result, () => this.persistRegistry(name, dir, data)];
    }
  }

  private persistRegistry(name: string, dir: number, data: Data): void {
    writePrivateJson(name, dir, data);
  }

  private liveUserOwnedBy(data: Data, target: string, owner: string): NextOwner | null {
    for (const [key, entry] of table(data, "using")) {
      const fields = map(entry);
      if (fields.get("target") !== target || text(fields.get("owner")) !== owner || !this.live(key)) continue;
      return { key: Registry.owner(key), session: text(fields.get("session")), owner };
    }
    return null;
  }

  private settleOwners(data: Data, records: ReadonlyMap<string, string>): void {
    const opened = table(data, "opened");
    for (const [target, entry] of [...opened]) {
      const fields = map(entry);
      if (truthy(fields.get("temporary"))) continue;
      const ownerKey = text(fields.get("key"));
      if (!this.live(ownerKey)) {
        const next = this.nextOwner(data, target, ownerKey);
        if (next !== null) this.handOff(data, target, next);
        else opened.delete(target);
        continue;
      }
      const holder = records.get(target);
      const named = text(fields.get("owner")) || (ownerKey === this.key ? this.owner : "");
      if (holder === undefined || holder === named) continue;
      if (holder === this.owner) {
        this.handOff(data, target, { key: this.key, session: this.session, owner: this.owner });
        continue;
      }
      if (ownerKey !== this.key) continue;
      const next = this.liveUserOwnedBy(data, target, holder);
      if (next !== null) this.handOff(data, target, next);
      else opened.delete(target);
    }
  }

  private recordOwners(): Map<string, string> {
    return this.sessionTabsHeld((sessions) => {
      const owners = new Map<string, string>();
      for (const [owner, tabs] of sessions) for (const entry of map(tabs).values()) owners.set(text(map(entry).get("target")), owner);
      return owners;
    });
  }

  private handOff(data: Data, target: string, next: NextOwner): void {
    const entry = new Map<string, Value>([["key", next.key], ["session", next.session], ["at", now()]]);
    if (next.owner) entry.set("owner", next.owner);
    table(data, "opened").set(target, entry);
    if (next.owner) this.handoffs?.push({ target, to: next.owner });
  }

  readoptOwned(instance: Instance, target: string, app: string): boolean {
    if (this.browseFd === null) return true;
    this.instances.add(instance);
    return this.locked(() => {
      const records = this.recordOwners();
      this.openLocked(instance, (data) => this.settleOwners(data, records));
      if (!this.sessionTabsHeld((sessions) => map(sessions.get(this.owner)).has(app))) return false;
      return this.openLocked(instance, (data) => {
        const current = table(data, "opened").get(target);
        const named = current instanceof Map && current.size > 0 ? text(current.get("key")) : "";
        if (current instanceof Map && current.size > 0) {
          if (truthy(current.get("temporary")) || (named !== this.key && this.live(named))) return false;
        }
        for (const [key, entry] of named === this.key ? [] : table(data, "using")) {
          if (map(entry).get("target") === target && Registry.owner(key) !== this.key && this.live(key)) return false;
        }
        table(data, "opened").set(target, new Map<string, Value>([["key", this.key], ["session", this.session], ["owner", this.owner], ["at", now()]]));
        return true;
      });
    });
  }

  private withinCaps(data: Data): boolean {
    let temporaries = 0;
    for (const owner of table(data, "opened").values()) if (truthy(map(owner).get("temporary"))) temporaries += 1;
    return temporaries <= MAX_TEMPORARIES;
  }

  static owner(key: string): string {
    const cut = key.indexOf(HOLD_MARK);
    return cut < 0 ? key : key.slice(0, cut);
  }

  live(given: string): boolean {
    const key = Registry.owner(given);
    return key === this.key || lockHeld(`${key}.lock`, this.browseFd as number);
  }

  private nextOwner(data: Data, target: string, excludeKey: string): NextOwner | null {
    let fallback: NextOwner | null = null;
    for (const [key, entry] of table(data, "using")) {
      const owner = Registry.owner(key);
      if (owner === excludeKey || map(entry).get("target") !== target || !this.live(key)) continue;
      const candidate = { key: owner, session: text(map(entry).get("session")), owner: text(map(entry).get("owner")) };
      if (!key.includes(HOLD_MARK)) return candidate;
      if (fallback === null) fallback = candidate;
    }
    return fallback;
  }

  private compact(data: Data): void {
    const using = table(data, "using");
    const opened = table(data, "opened");
    const closing = table(data, "closing");
    const liveCache = new Map<string, boolean>();
    const isLive = (given: string): boolean => {
      const owner = Registry.owner(given);
      const cached = liveCache.get(owner);
      if (cached !== undefined) return cached;
      const alive = this.live(owner);
      liveCache.set(owner, alive);
      return alive;
    };
    for (const key of [...using.keys()]) if (!isLive(key)) using.delete(key);
    for (const [target, owner] of [...opened]) {
      const fields = map(owner);
      const ownerKey = text(fields.get("key"));
      if (!truthy(fields.get("temporary")) && !isLive(ownerKey)) {
        const next = this.nextOwner(data, target, ownerKey);
        if (next !== null) this.handOff(data, target, next);
        else opened.delete(target);
      }
    }
    const at = wallSeconds();
    for (const [target, entry] of [...closing]) {
      const fields = map(entry);
      const key = text(fields.get("key"));
      if (!isLive(key) || at - num(fields.get("at")) > CLOSE_HOLD || (fields.get("key") === this.key && fields.get("run") !== this.run)) {
        closing.delete(target);
      }
    }
    const ids = table(data, "ids");
    if (ids.size > MAX_IDS) {
      const keep = new Set<string>([...opened.keys()]);
      for (const entry of using.values()) keep.add(text(map(entry).get("target")));
      const order = [...ids.keys()].sort((a, b) => num(seenOf(ids, a)) - num(seenOf(ids, b)));
      for (const target of order) {
        if (ids.size <= MAX_IDS) break;
        if (!keep.has(target)) ids.delete(target);
      }
    }
    this.fit(data);
  }

  private fit(data: Data): void {
    let size = encodedSize(data);
    const ids = table(data, "ids");
    const labels = table(data, "opened");
    const protectedTargets = new Set<string>();
    for (const [target, owner] of labels) if (truthy(map(owner).get("temporary"))) protectedTargets.add(target);
    for (const target of table(data, "closing").keys()) protectedTargets.add(target);
    for (const entry of table(data, "using").values()) protectedTargets.add(text(map(entry).get("target")));
    const unused = [...ids.keys()]
      .filter((target) => !protectedTargets.has(target) && !labels.has(target))
      .map((target): [number, string] => [num(seenOf(ids, target)), target])
      .sort(byPair);
    const attributed = [...labels]
      .filter(([target]) => !protectedTargets.has(target))
      .map(([target, owner]): [number, string] => [num(map(owner).get("at") ?? 0n), target])
      .sort(byPair);
    for (const [table, order] of [
      [ids, unused],
      [labels, attributed],
    ] as const) {
      for (const [, target] of order) {
        if (size <= FILE_BUDGET) break;
        size -= encodedSize(new Map([[target, table.get(target) ?? null]]));
        table.delete(target);
        if (table === labels) ids.delete(target);
      }
      size = encodedSize(data);
    }
    if (size > FILE_BUDGET) {
      throw new BrowseError(
        `The tab registry would be ${groupThousands(String(size))} bytes with only owned tabs left (the limit is ${groupThousands(String(FILE_BUDGET))})`,
        null,
        "registry_full",
      );
    }
  }

  numbers(instance: Instance, targets: Iterable<string>, present?: Iterable<string> | null, takenAt?: number | null): Map<string, string> {
    const wanted = [...targets];
    if (this.browseFd === null) return new Map();
    const at = wallSeconds();
    return this.open(instance, (data) => {
      const ids = table(data, "ids");
      if (present !== undefined && present !== null && takenAt !== undefined && takenAt !== null) {
        const alive = new Set([...present, ...wanted]);
        for (const [target, entry] of [...ids]) {
          if (!alive.has(target) && num(seenOf(ids, target, entry)) < takenAt) {
            ids.delete(target);
            table(data, "opened").delete(target);
          }
        }
      }
      for (const target of wanted) {
        const entry = ids.get(target);
        if (entry === undefined) {
          ids.set(target, [data.get("next") ?? 1n, new Float(at)]);
          data.set("next", (typeof data.get("next") === "bigint" ? (data.get("next") as bigint) : 1n) + 1n);
        } else if (takenAt !== undefined && takenAt !== null && Array.isArray(entry) && num(entry[1]) < takenAt) {
          entry[1] = new Float(takenAt);
        }
      }
      const out = new Map<string, string>();
      for (const target of wanted) {
        const entry = ids.get(target);
        if (Array.isArray(entry)) out.set(target, `t${strOf(entry[0] ?? null)}`);
      }
      return out;
    });
  }

  targetOf(instance: Instance, tab: string): string | null {
    if (this.browseFd === null || !/^[0-9]+$/.test(tab.slice(1))) return null;
    return this.open(instance, (data) => {
      const number = BigInt(tab.slice(1));
      for (const [target, entry] of table(data, "ids")) if (Array.isArray(entry) && entry[0] === number) return target;
      return null;
    });
  }

  noteOpened(instance: Instance, target: string): void {
    if (this.browseFd === null) return;
    this.open(instance, (data) => {
      table(data, "opened").set(target, new Map<string, Value>([["key", this.key], ["session", this.session], ["owner", this.owner], ["at", now()]]));
    });
  }

  sessionTabs(): Map<string, SessionTab> {
    if (this.browseFd === null) return new Map();
    return this.withSessionTabs((sessions) => {
      const found = new Map<string, SessionTab>();
      for (const [app, entry] of map(sessions.get(this.owner))) {
        const fields = map(entry);
        found.set(app, { run: text(fields.get("run")), target: text(fields.get("target")), at: num(fields.get("at")) });
      }
      return found;
    });
  }

  updateSessionTabs(put: ReadonlyMap<string, { run: string; target: string }>, drop: readonly string[], touch: readonly string[] = []): void {
    if (this.browseFd === null || (put.size === 0 && drop.length === 0 && touch.length === 0)) return;
    this.withSessionTabs((sessions) => {
      const tabs = new Map(map(sessions.get(this.owner)));
      for (const app of drop) tabs.delete(app);
      for (const [app, entry] of put) {
        if (!heldElsewhere(sessions, this.owner, app)) tabs.set(app, new Map<string, Value>([["run", entry.run], ["target", entry.target], ["at", now()]]));
      }
      for (const app of touch) {
        const entry = tabs.get(app);
        if (entry instanceof Map) tabs.set(app, new Map([...entry, ["at", now()]]));
      }
      const kept = new Map(newest(tabs, (entry) => num(map(entry).get("at")), MAX_SESSION_TABS));
      if (kept.size > 0) sessions.set(this.owner, kept);
      else sessions.delete(this.owner);
      const capped = newest(sessions, latest, MAX_SESSIONS);
      sessions.clear();
      for (const [session, entry] of capped) sessions.set(session, entry);
    });
  }

  motionClaim(target: string, claim: "hold" | "release" | "peek"): number {
    if (this.browseFd === null) return 0;
    const dir = this.browseFd;
    const lock = openPrivateFile(LOCK, dir);
    try {
      lockWithin(lock, "The tab registry");
      let loaded: Value | undefined;
      try {
        loaded = readPrivateJson(MOTION_CLAIMS, dir, FILE_BUDGET);
      } catch (error) {
        if (!(error instanceof PathError)) throw error;
        loaded = undefined;
      }
      const targets = new Map<string, Value>();
      for (const [tab, holders] of map(loaded instanceof Map ? loaded.get("targets") : undefined)) {
        const live = [...map(holders)].filter(([key]) => this.live(key) && !(tab === target && key === this.key && claim === "release"));
        if (live.length > 0) targets.set(tab, new Map(live));
      }
      const others = [...map(targets.get(target)).keys()].filter((key) => key !== this.key).length;
      if (claim === "hold") targets.set(target, new Map([...map(targets.get(target)), [this.key, now()]]));
      const kept = new Map(newest(targets, (holders) => Math.max(0, ...[...map(holders).values()].map(num)), MAX_MOTION_TARGETS));
      writePrivateJson(MOTION_CLAIMS, dir, new Map<string, Value>([["targets", kept]]));
      return others;
    } finally {
      closeFd(lock);
    }
  }

  private withSessionTabs<T>(use: (sessions: JsonObject) => T): T {
    return this.locked(() => this.sessionTabsHeld(use));
  }

  private sessionTabsHeld<T>(use: (sessions: JsonObject) => T): T {
    const dir = this.browseFd as number;
    {
      let loaded: Value | undefined;
      try {
        loaded = readPrivateJson(SESSION_TABS, dir, FILE_BUDGET);
      } catch (error) {
        if (!(error instanceof PathError)) throw error;
        loaded = undefined;
      }
      const data: Data = sessionTabsShaped(loaded) ? loaded : new Map<string, Value>([["version", SESSION_TABS_VERSION], ["sessions", new Map()]]);
      const sessions = data.get("sessions") as JsonObject;
      const before = dumps(data, "compact");
      const cutoff = wallSeconds() - STALE_FILE_SECONDS;
      for (const [session, tabs] of [...sessions]) {
        const fresh = [...map(tabs)].filter(([, entry]) => num(map(entry).get("at")) >= cutoff);
        if (fresh.length > 0) sessions.set(session, new Map(fresh));
        else sessions.delete(session);
      }
      const result = use(sessions);
      if (dumps(data, "compact") !== before) writePrivateJson(SESSION_TABS, dir, data);
      return result;
    }
  }

  private temporaryRecord(): JsonObject {
    return new Map<string, Value>([
      ["key", this.key],
      ["session", this.session],
      ["temporary", true],
      ["run", this.run],
      ["at", now()],
    ]);
  }

  reserveTemporary(instance: Instance): string | null {
    if (this.browseFd === null) return null;
    return this.open(instance, (data) => {
      const opened = table(data, "opened");
      if ([...opened.values()].filter((owner) => truthy(map(owner).get("temporary"))).length >= MAX_TEMPORARIES) throw temporaryLimit();
      const slot = `SLOT${tokenHex(14).toUpperCase()}`;
      opened.set(slot, new Map([...this.temporaryRecord(), ["nonce", nonceOf(slot)]]));
      return slot;
    });
  }

  noteTemporary(instance: Instance, target: string, slot: string | null = null): void {
    if (this.browseFd === null) return;
    this.open(instance, (data) => {
      const opened = table(data, "opened");
      const held = [...opened].filter(([other, owner]) => truthy(map(owner).get("temporary")) && other !== target && other !== slot);
      if (held.length >= MAX_TEMPORARIES) throw temporaryLimit();
      if (slot !== null) opened.delete(slot);
      opened.set(target, this.temporaryRecord());
    });
  }

  temporaries(instance: Instance): string[] {
    if (this.browseFd === null) return [];
    return this.open(instance, (data) =>
      [...table(data, "opened")].filter(([, owner]) => truthy(map(owner).get("temporary")) && map(owner).get("key") === this.key).map(([target]) => target),
    );
  }

  nonces(instance: Instance): Map<string, string> {
    if (this.browseFd === null) return new Map();
    return this.open(instance, (data) => {
      const found = new Map<string, string>();
      for (const [slot, owner] of table(data, "opened")) {
        const fields = map(owner);
        const nonce = fields.get("nonce");
        if (truthy(fields.get("temporary")) && fields.get("key") === this.key && typeof nonce === "string") found.set(slot, nonce);
      }
      return found;
    });
  }

  claimOrphans(instance: Instance): string[] {
    if (this.browseFd === null) return [];
    return this.open(instance, (data) => {
      const claimed: string[] = [];
      for (const [target, owner] of table(data, "opened")) {
        const fields = map(owner);
        if (!truthy(fields.get("temporary"))) continue;
        if (fields.get("key") !== this.key && !this.live(text(fields.get("key")))) {
          fields.set("key", this.key);
          fields.set("session", this.session);
          fields.set("run", null);
        }
        if (fields.get("key") === this.key && fields.get("run") !== this.run) claimed.push(target);
      }
      return claimed;
    });
  }

  dropTemporary(instance: Instance, target: string): void {
    if (this.browseFd === null) return;
    this.open(instance, (data) => {
      const opened = table(data, "opened");
      const owner = opened.get(target);
      if (owner instanceof Map && owner.size > 0 && truthy(owner.get("temporary")) && owner.get("key") === this.key) opened.delete(target);
    });
  }

  private refusal(data: Data, target: string): string | null {
    const closing = table(data, "closing").get(target);
    if (closing instanceof Map && closing.size > 0 && closing.get("key") !== this.key && this.live(text(closing.get("key")))) {
      return `session ${strOf(closing.get("session") ?? null)} is closing it`;
    }
    const owner = table(data, "opened").get(target);
    if (owner instanceof Map && owner.size > 0 && truthy(owner.get("temporary")) && owner.get("key") !== this.key) {
      return `session ${strOf(owner.get("session") ?? null)} opened it only to read it and will close it`;
    }
    return null;
  }

  noteUsing(instance: Instance, target: string | null): void {
    if (this.browseFd === null) return;
    this.open(instance, (data) => {
      if (target === null) {
        table(data, "using").delete(this.key);
        return;
      }
      const why = this.refusal(data, target);
      if (why) throw new BrowseError(`That tab can't be used: ${why}`, { targetId: target }, "tab_closing");
      table(data, "using").set(this.key, new Map<string, Value>([["session", this.session], ["owner", this.owner], ["target", target]]));
    });
  }

  private readonly holdCounts = new Map<string, number>();

  async holding<T>(instance: Instance, target: string, run: () => Promise<T>): Promise<T> {
    if (this.browseFd === null) return run();
    const hold = `${this.key}${HOLD_MARK}${target}`;
    const countKey = `${instance}\0${hold}`;
    const prev = this.holdCounts.get(countKey) ?? 0;
    if (prev === 0) {
      this.open(instance, (data) => {
        const why = this.refusal(data, target);
        if (why) throw new BrowseError(`That tab can't be used: ${why}`, { targetId: target }, "tab_closing");
        table(data, "using").set(hold, new Map<string, Value>([["session", this.session], ["owner", this.owner], ["target", target]]));
      });
    }
    this.holdCounts.set(countKey, prev + 1);
    try {
      return await run();
    } finally {
      const next = (this.holdCounts.get(countKey) ?? 1) - 1;
      if (next <= 0) {
        this.holdCounts.delete(countKey);
        this.open(instance, (data) => {
          table(data, "using").delete(hold);
        });
      } else {
        this.holdCounts.set(countKey, next);
      }
    }
  }

  reserveClose(instance: Instance, target: string): boolean {
    if (this.browseFd === null) return true;
    return this.open(instance, (data) => {
      const held = map(table(data, "closing").get(target));
      if (this.refusal(data, target) || (held.get("key") === this.key && held.get("run") === this.run)) return false;
      for (const [key, entry] of table(data, "using")) {
        if (Registry.owner(key) !== this.key && map(entry).get("target") === target && this.live(key)) return false;
      }
      table(data, "closing").set(
        target,
        new Map<string, Value>([["key", this.key], ["session", this.session], ["run", this.run], ["at", now()]]),
      );
      return true;
    });
  }

  reserveCloseOrHandoff(instance: Instance, target: string): { reserved: boolean; users: string[]; handedTo: string | null } {
    if (this.browseFd === null) return { reserved: true, users: [], handedTo: null };
    this.instances.add(instance);
    return this.locked(() => {
      const users = this.openLocked(instance, (data): string[] | null => {
        const held = map(table(data, "closing").get(target));
        if (this.refusal(data, target) || (held.get("key") === this.key && held.get("run") === this.run)) return null;
        const using = table(data, "using");
        const others: string[] = [];
        for (const [key, entry] of using) {
          if (Registry.owner(key) !== this.key && map(entry).get("target") === target && this.live(key)) {
            const session = text(map(entry).get("session"));
            if (!others.includes(session)) others.push(session);
          }
        }
        if (others.length === 0) {
          table(data, "closing").set(target, new Map<string, Value>([["key", this.key], ["session", this.session], ["run", this.run], ["at", now()]]));
          return others;
        }
        for (const [key, entry] of [...using]) {
          if (Registry.owner(key) === this.key && map(entry).get("target") === target) using.delete(key);
        }
        return others;
      });
      if (users === null) return { reserved: false, users: [], handedTo: null };
      if (users.length === 0) return { reserved: true, users: [], handedTo: null };
      const handedTo = this.openLocked(instance, (data) => {
        const next = this.nextOwner(data, target, this.key);
        const owner = table(data, "opened").get(target);
        if (next !== null && owner instanceof Map && !truthy(owner.get("temporary")) && owner.get("key") === this.key) this.handOff(data, target, next);
        return next?.session ?? null;
      });
      return { reserved: false, users, handedTo };
    });
  }

  adoptOwned(instance: Instance, closing = false): string[] {
    if (this.browseFd === null) return [];
    this.instances.add(instance);
    return this.locked(() => {
      const records = this.recordOwners();
      return this.openLocked(instance, (data) => this.adoptSettled(data, records, closing));
    });
  }

  private adoptSettled(data: Data, records: ReadonlyMap<string, string>, closing: boolean): string[] {
    this.settleOwners(data, records);
    const using = table(data, "using");
    const mine: string[] = [];
    for (const [target, owner] of table(data, "opened")) {
      const fields = map(owner);
      if (!truthy(fields.get("temporary")) && text(fields.get("key")) === this.key) mine.push(target);
    }
    if (closing) {
      const ownedSet = new Set(mine);
      for (const [key, entry] of [...using]) {
        if (Registry.owner(key) === this.key && !ownedSet.has(text(map(entry).get("target")))) using.delete(key);
      }
    }
    return mine;
  }

  isCliOpened(instance: Instance, target: string): boolean {
    if (this.browseFd === null) return false;
    return this.open(instance, (data) => {
      const owner = table(data, "opened").get(target);
      return owner instanceof Map && owner.size > 0 && !truthy(owner.get("temporary")) && this.live(text(owner.get("key")));
    });
  }

  releaseClose(instance: Instance, target: string): void {
    if (this.browseFd === null) return;
    this.open(instance, (data) => {
      if (map(table(data, "closing").get(target)).get("key") === this.key) table(data, "closing").delete(target);
      const owner = table(data, "opened").get(target);
      if (owner instanceof Map && owner.size > 0 && truthy(owner.get("temporary")) && owner.get("key") === this.key) owner.set("run", null);
    });
  }

  finishClose(instance: Instance, target: string): void {
    if (this.browseFd === null) return;
    this.open(instance, (data) => {
      const wasClosing = map(table(data, "closing").get(target)).get("key") === this.key;
      if (wasClosing) table(data, "closing").delete(target);
      const owner = table(data, "opened").get(target);
      if (owner instanceof Map && owner.size > 0 && (owner.get("key") === this.key || (wasClosing && !truthy(owner.get("temporary"))))) {
        table(data, "opened").delete(target);
      }
      if (map(table(data, "using").get(this.key)).get("target") === target) table(data, "using").delete(this.key);
    });
  }

  forget(): void {
    if (this.browseFd === null) return;
    for (const instance of [...this.instances]) {
      this.locked(() => {
        this.openLocked(instance, (data) => {
          const using = table(data, "using");
          for (const key of [...using.keys()]) if (Registry.owner(key) === this.key) using.delete(key);
        });
        this.openLocked(instance, (data) => {
          const opened = table(data, "opened");
          for (const [target, owner] of [...opened]) {
            if (map(owner).get("key") === this.key && !truthy(map(owner).get("temporary"))) {
              const next = this.nextOwner(data, target, this.key);
              if (next !== null) this.handOff(data, target, next);
              else opened.delete(target);
            }
          }
        });
      });
    }
  }

  others(instance: Instance): [Map<string, string>, Map<string, string[]>] {
    if (this.browseFd === null) return [new Map(), new Map()];
    return this.open(instance, (data) => {
      const opened = new Map<string, string>();
      for (const [target, owner] of table(data, "opened")) {
        const fields = map(owner);
        if (fields.get("key") !== this.key && !truthy(fields.get("temporary")) && this.live(text(fields.get("key")))) {
          opened.set(target, text(fields.get("session")));
        }
      }
      const using = new Map<string, string[]>();
      for (const [key, entry] of table(data, "using")) {
        if (Registry.owner(key) === this.key || !this.live(key)) continue;
        const fields = map(entry);
        const target = text(fields.get("target"));
        using.set(target, [...(using.get(target) ?? []), text(fields.get("session"))]);
      }
      return [opened, using];
    });
  }

  hidden(instance: Instance): Set<string> {
    if (this.browseFd === null) return new Set();
    return this.open(instance, (data) => {
      const out = new Set<string>();
      for (const [target, owner] of table(data, "opened")) if (truthy(map(owner).get("temporary"))) out.add(target);
      for (const [target, entry] of table(data, "closing")) if (map(entry).get("key") !== this.key) out.add(target);
      return out;
    });
  }
}

function seenOf(ids: JsonObject, target: string, entry: Value | undefined = ids.get(target)): Value | undefined {
  return Array.isArray(entry) ? entry[1] : undefined;
}

function byPair(a: [number, string], b: [number, string]): number {
  if (a[0] !== b[0]) return a[0] - b[0];
  return a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0;
}
