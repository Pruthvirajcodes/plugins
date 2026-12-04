import { type Entry, parse, replaceAll, requestForm } from "./canon.ts";

type Recorded = {
  index: number;
  id: number;
  session: string;
  form: string;
  group: number;
  consumed: boolean;
  skipped: boolean;
  liveId: number;
  response: Outgoing | null;
};
type Outgoing = { kind: "message" | "close"; text: string; respondsTo: Recorded | null; after: number; delay: number; code: number; sent: boolean; frameChange: string | null };
type Found = { hit: Recorded } | { repeat: Recorded };

export type ReplayHooks = {
  batch(work: () => void): void;
  send(text: string): void;
  close(code: number): void;
  fail(report: string): void;
  note(kind: string, form: string): void;
};

export type Elastic = { lookahead: number; repeats(form: string): boolean };

const DELAY_CAP_MS = 2000;
const STALL_MS = 10000;
const HOIST_MS = 50;
const HOIST_WINDOW = 400;
const RESPONSE_ID = /^\{"id":(\d+),/;
const TEMP_MARKER = "about:blank#ardia-temp-";
const PIERCE_DOCUMENT = "() => document";
const NO_DOCUMENT = { result: { type: "object", subtype: "null", value: null } };
const READY_STATE = "() => document.readyState";
const FRAME_TREE = "Page.getFrameTree";
const FRAME_CHANGES = new Set(["Page.frameNavigated", "Page.frameAttached", "Page.frameDetached", "Page.navigatedWithinDocument"]);
const LOADED = { result: { type: "string", value: "complete" } };
const EMPTY_DOCUMENT = { root: { nodeId: 1, backendNodeId: 1, nodeType: 9, nodeName: "#document", localName: "", nodeValue: "", childNodeCount: 0, children: [] } };

type Message = NonNullable<ReturnType<typeof parse>>;

function synthesize(message: Message): Record<string, unknown> | null {
  if (message.method === "Target.setAutoAttach") return {};
  const params = (message.params ?? {}) as Record<string, unknown>;
  if (message.method === "DOM.getDocument" && params["pierce"] === true) return EMPTY_DOCUMENT;
  if (message.method === "Runtime.callFunctionOn" && params["functionDeclaration"] === PIERCE_DOCUMENT) return NO_DOCUMENT;
  return null;
}

function answerBody(item: Outgoing | null): string | null {
  if (item === null) return null;
  const message = parse(item.text);
  if (message === null) return null;
  const { id: _id, ...rest } = message;
  return JSON.stringify(rest);
}

function sameAnswer(earlier: Outgoing | null, later: Outgoing | null): boolean {
  const body = answerBody(earlier);
  return body !== null && body === answerBody(later);
}

function handleOf(message: Message): string | null {
  const params = (message.params ?? {}) as Record<string, unknown>;
  if (typeof params["objectId"] === "string") return `object:${params["objectId"]}`;
  if (typeof params["contextId"] === "number") return `context:${params["contextId"]}`;
  if (typeof params["executionContextId"] === "number") return `context:${params["executionContextId"]}`;
  return null;
}

function loadEvidence(text: string): boolean {
  const event = parse(text);
  if (event?.method === "Page.loadEventFired") return true;
  return event?.method === "Page.lifecycleEvent" && ((event.params ?? {}) as Record<string, unknown>)["name"] === "load";
}

function frameChangeIn(text: string): string | null {
  const event = parse(text);
  return event?.method !== undefined && FRAME_CHANGES.has(event.method) ? event.sessionId ?? "" : null;
}

function readyStateProbe(message: Message): boolean {
  const params = (message.params ?? {}) as Record<string, unknown>;
  return (message.method === "Runtime.callFunctionOn" && params["functionDeclaration"] === READY_STATE) || (message.method === "Runtime.evaluate" && params["expression"] === READY_STATE);
}

function designed(message: Message): Message {
  const params = (message.params ?? {}) as Record<string, unknown>;
  if (message.method === "Target.createTarget" && String(params["url"] ?? "").startsWith(TEMP_MARKER)) return { ...message, params: { ...params, url: "about:blank" } };
  return message;
}
const WORLD_HANDLE = "globalThis";
const HANDLE_PREFIX = "ardia-world-handle:";

export class ReplayConn {
  private readonly requests: Recorded[] = [];
  private readonly outgoing: Outgoing[] = [];
  private readonly happened = new Map<number, number>();
  private readonly loadedSessions = new Set<string>();
  private readonly recordedHandles = new Set<string>();
  private readonly groups = new Map<string, number[]>();
  private readonly members = new Map<number, Recorded[]>();
  private readonly position = new Map<string, number>();
  private cursor = 0;
  private lastEmit: number;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stall: ReturnType<typeof setTimeout> | null = null;
  private hoistTimer: ReturnType<typeof setTimeout> | null = null;
  private failed = false;
  private readonly binding = new Set<string>();
  private readonly lastTree = new Map<string, string>();
  private readonly navigated = new Map<string, Map<string, Record<string, unknown>>>();

  constructor(entries: Entry[], private readonly hooks: ReplayHooks, private readonly elastic: Elastic, from: string | undefined, to: string | undefined,
              private readonly paced = false, private readonly literal = false) {
    this.lastEmit = performance.now();
    const outstanding = new Map<string, Set<number>>();
    const byId = new Map<number, Recorded>();
    let lastOut = -1;
    let daemonClosed = false;
    let previousT = entries[0]?.t ?? 0;
    entries.forEach((entry, index) => {
      const t = entry.t ?? previousT;
      const gap = Math.max(0, Math.min(t - previousT, DELAY_CAP_MS));
      previousT = t;
      if (entry.k === "out" && entry.m !== undefined) {
        const message = parse(replaceAll(entry.m, from, to));
        if (!message || message.id === undefined || !message.method) return;
        const session = message.sessionId ?? "";
        const open = outstanding.get(session) ?? new Set<number>();
        outstanding.set(session, open);
        const list = this.groups.get(session) ?? [];
        this.groups.set(session, list);
        if (open.size === 0 || list.length === 0) list.push(index);
        open.add(message.id);
        const group = list[list.length - 1] ?? index;
        const recorded: Recorded = { index, id: message.id, session, form: requestForm(designed(message)), group, consumed: false, skipped: false, liveId: -1, response: null };
        const handle = handleOf(message);
        if (handle !== null) this.recordedHandles.add(`${session}|${handle}`);
        this.requests.push(recorded);
        this.members.set(group, [...(this.members.get(group) ?? []), recorded]);
        byId.set(message.id, recorded);
        lastOut = index;
      } else if (entry.k === "in" && entry.m !== undefined) {
        const text = replaceAll(entry.m, from, to);
        const id = RESPONSE_ID.exec(text)?.[1] ?? parse(text)?.id?.toString();
        const respondsTo = id === undefined ? null : byId.get(Number(id)) ?? null;
        if (respondsTo) outstanding.get(respondsTo.session)?.delete(respondsTo.id);
        const item: Outgoing = { kind: "message", text, respondsTo, after: lastOut, delay: gap, code: 0, sent: false, frameChange: respondsTo ? null : frameChangeIn(text) };
        if (!respondsTo && loadEvidence(text)) this.loadedSessions.add(parse(text)?.sessionId ?? "");
        if (respondsTo) respondsTo.response = item;
        this.outgoing.push(item);
      } else if (entry.k === "close" && entry.by !== "browser") {
        daemonClosed = true;
      } else if (entry.k === "close" && entry.by === "browser" && !daemonClosed) {
        this.outgoing.push({ kind: "close", text: "", respondsTo: null, after: lastOut, delay: gap, code: entry.code ?? 1006, sent: false, frameChange: null });
      }
    });
  }

  start(): void {
    this.pump();
  }

  remaining(): string[] {
    return this.requests.filter((request) => !request.consumed && !request.skipped && !this.elastic.repeats(request.form)).map((request) => request.form);
  }

  request(text: string): void {
    if (this.failed) return;
    const message = parse(text);
    if (!message || message.id === undefined || !message.method) return;
    if (!this.literal && this.worldHandle(message)) return;
    const session = message.sessionId ?? "";
    if (!this.literal && this.binding.delete(session) && message.method === "Page.getFrameTree") {
      const tree = this.lastTree.get(session);
      if (tree !== undefined) {
        this.hooks.note("divergence", requestForm(message));
        this.hooks.batch(() => this.hooks.send(this.withId(this.current(session, tree), message.id ?? 0)));
        return;
      }
    }
    const form = requestForm(designed(message));
    const synthesized = this.literal ? null : synthesize(message);
    if (synthesized !== null) {
      this.hooks.note("synthesized", form);
      this.hooks.batch(() => this.hooks.send(JSON.stringify({ id: message.id, result: synthesized, ...(message.sessionId ? { sessionId: message.sessionId } : {}) })));
      return;
    }
    const found = this.find(session, form);
    if (!found && this.literal && readyStateProbe(message) && this.loadedSessions.has(session) && this.recordedHandles.has(`${session}|${handleOf(message)}`)) {
      this.hooks.note("assumed-loaded", form);
      this.hooks.batch(() => this.hooks.send(JSON.stringify({ id: message.id, result: LOADED, ...(message.sessionId ? { sessionId: message.sessionId } : {}) })));
      return;
    }
    if (!found) {
      this.fail(session, form);
      return;
    }
    const answered = "repeat" in found ? found.repeat.response : found.hit.response;
    if (message.method === "Page.getFrameTree" && answered) {
      this.lastTree.set(session, answered.text);
      this.navigated.delete(session);
    }
    if ("repeat" in found) {
      const answer = found.repeat.response;
      this.hooks.note("repeat", form);
      if (answer) this.hooks.batch(() => this.hooks.send(this.withId(answer.text, message.id ?? 0)));
      return;
    }
    found.hit.consumed = true;
    found.hit.liveId = message.id;
    this.happened.set(found.hit.index, performance.now());
    this.skipPassedProbes(found.hit.index);
    this.pump();
  }

  private observe(text: string): void {
    const event = parse(text);
    if (event?.method !== "Page.frameNavigated") return;
    const frame = ((event.params ?? {}) as Record<string, unknown>)["frame"] as Record<string, unknown> | undefined;
    if (!frame || typeof frame["id"] !== "string") return;
    const session = event.sessionId ?? "";
    const frames = this.navigated.get(session) ?? new Map<string, Record<string, unknown>>();
    frames.set(frame["id"], frame);
    this.navigated.set(session, frames);
  }

  private current(session: string, tree: string): string {
    const frames = this.navigated.get(session);
    const answer = parse(tree);
    if (!frames || !answer) return tree;
    const walk = (node: Record<string, unknown>) => {
      const frame = node["frame"] as Record<string, unknown> | undefined;
      const latest = frame && typeof frame["id"] === "string" ? frames.get(frame["id"]) : undefined;
      if (frame && latest) {
        for (const key of ["loaderId", "url", "urlFragment", "securityOrigin", "name"]) {
          if (key in latest) frame[key] = latest[key];
        }
      }
      for (const child of (node["childFrames"] as Record<string, unknown>[] | undefined) ?? []) walk(child);
    };
    walk(((answer.result ?? {}) as Record<string, unknown>)["frameTree"] as Record<string, unknown> ?? {});
    return JSON.stringify(answer);
  }

  private worldHandle(message: NonNullable<ReturnType<typeof parse>>): boolean {
    const params = (message.params ?? {}) as Record<string, unknown>;
    if (message.method === "Runtime.evaluate" && params["expression"] === WORLD_HANDLE && params["returnByValue"] === false && typeof params["contextId"] === "number") {
      const answer: Record<string, unknown> = { id: message.id, result: { result: { type: "object", className: "Window", objectId: `${HANDLE_PREFIX}${params["contextId"]}` } } };
      if (message.sessionId) answer["sessionId"] = message.sessionId;
      this.hooks.note("divergence", requestForm(message));
      this.hooks.batch(() => this.hooks.send(JSON.stringify(answer)));
      this.binding.add(message.sessionId ?? "");
      return true;
    }
    if (message.method === "Runtime.callFunctionOn" && typeof params["objectId"] === "string" && params["objectId"].startsWith(HANDLE_PREFIX)) {
      const { objectId, ...rest } = params;
      message.params = { ...rest, executionContextId: Number(String(objectId).slice(HANDLE_PREFIX.length)) };
    }
    return false;
  }

  private open(group: number): Recorded[] {
    return (this.members.get(group) ?? []).filter((request) => !request.consumed && !request.skipped);
  }

  private startOf(session: string): number {
    const list = this.groups.get(session) ?? [];
    let at = this.position.get(session) ?? 0;
    while (at < list.length && this.open(list[at] ?? -1).length === 0) at += 1;
    this.position.set(session, at);
    return at;
  }

  private find(session: string, form: string): Found | null {
    const list = this.groups.get(session) ?? [];
    const start = this.startOf(session);
    const earlier = this.literal && this.elastic.repeats(form) ? this.lastAnswered(session, form) : undefined;
    for (let at = start; at < list.length && at <= start + this.elastic.lookahead; at += 1) {
      const hit = this.open(list[at] ?? -1).find((request) => request.form === form);
      if (!hit) continue;
      if (earlier && at > start && (this.framesNotThereYet(hit) || (sameAnswer(earlier.response, hit.response) && !this.gatesEvents(hit)))) return { repeat: earlier };
      for (let before = start; before < at; before += 1) {
        for (const request of this.open(list[before] ?? -1)) {
          if (!this.elastic.repeats(request.form)) continue;
          request.skipped = true;
          this.happened.set(request.index, performance.now());
          this.hooks.note("skipped", request.form);
        }
      }
      this.startOf(session);
      return { hit };
    }
    if (!this.elastic.repeats(form)) return null;
    const same = this.requests.filter((request) => request.session === session && request.form === form && request.response);
    const repeat = [...same].reverse().find((request) => request.consumed) ?? same[0];
    return repeat ? { repeat } : null;
  }

  private framesNotThereYet(probe: Recorded): boolean {
    if (parse(probe.form)?.method !== FRAME_TREE) return false;
    return this.outgoing.some((item) => item.frameChange === probe.session && !item.sent && item.after < probe.index);
  }

  private gatesEvents(request: Recorded): boolean {
    return this.outgoing.some((item) => item.respondsTo === null && item.after === request.index);
  }

  private lastAnswered(session: string, form: string): Recorded | undefined {
    return [...this.requests].reverse().find((request) => request.session === session && request.form === form && request.consumed && request.response?.sent);
  }

  private fail(session: string, form: string): void {
    this.failed = true;
    const list = this.groups.get(session) ?? [];
    const start = this.startOf(session);
    const expected = list.slice(start, start + this.elastic.lookahead + 1).flatMap((group) => this.open(group));
    const lines = [`unexpected request on session ${JSON.stringify(session)}:`, `  actual:   ${form}`, "  expected one of:"];
    for (const request of expected.slice(0, 8)) lines.push(`    ${request.form.slice(0, 600)}`);
    if (expected.length === 0) lines.push("    (nothing more was recorded on this session)");
    this.hooks.fail(lines.join("\n"));
    this.hooks.close(4000);
  }

  private dropped(item: Outgoing): boolean {
    return item.sent || (item.respondsTo?.skipped ?? false);
  }

  private ready(item: Outgoing): number | null {
    if (item.after >= 0 && !this.happened.has(item.after)) return null;
    if (item.respondsTo && !item.respondsTo.consumed) return null;
    if (!this.paced) return 0;
    return Math.max(item.after >= 0 ? this.happened.get(item.after) ?? 0 : 0, this.lastEmit) + item.delay;
  }

  private pump(): void {
    if (this.timer || this.failed) return;
    this.hooks.batch(() => this.drain());
  }

  private drain(): void {
    while (this.cursor < this.outgoing.length) {
      const item = this.outgoing[this.cursor];
      if (!item) return;
      if (this.dropped(item)) {
        this.cursor += 1;
        continue;
      }
      const due = this.ready(item);
      if (due === null) {
        this.blocked();
        return;
      }
      const now = performance.now();
      if (due > now) {
        this.timer = setTimeout(() => {
          this.timer = null;
          this.pump();
        }, due - now);
        return;
      }
      this.clearTimers();
      this.cursor += 1;
      this.lastEmit = now;
      this.emit(item);
      if (item.kind === "close") return;
    }
  }

  private emit(item: Outgoing): void {
    item.sent = true;
    if (item.kind === "close") this.hooks.close(item.code);
    else {
      if (!item.respondsTo) this.observe(item.text);
      this.hooks.send(item.respondsTo ? this.withId(item.text, item.respondsTo.liveId) : item.text);
    }
  }

  private blocked(): void {
    const at = this.cursor;
    if (!this.hoistTimer) {
      this.hoistTimer = setTimeout(() => {
        this.hoistTimer = null;
        if (this.cursor !== at || this.failed) return;
        if (this.skipElasticBlockers(at)) {
          this.pump();
          return;
        }
        this.hooks.batch(() => {
          let reach = HOIST_WINDOW;
          for (let index = at + 1; index < this.outgoing.length && reach > 0; index += 1) {
            const item = this.outgoing[index];
            if (!item || this.dropped(item)) continue;
            reach -= 1;
            if (item.respondsTo?.consumed) {
              this.hooks.note("hoisted", item.respondsTo.form);
              this.emit(item);
            }
          }
        });
      }, HOIST_MS);
    }
    this.watchStall();
  }

  private skipPassedProbes(index: number): void {
    for (const request of this.requests) {
      if (request.index >= index) return;
      if (request.consumed || request.skipped || !this.elastic.repeats(request.form)) continue;
      request.skipped = true;
      this.happened.set(request.index, performance.now());
      this.hooks.note("skipped", request.form);
    }
  }

  private skipElasticBlockers(at: number): boolean {
    const head = this.outgoing[at];
    if (!head) return false;
    if (!this.requests.some((request) => request.consumed && request.response && !request.response.sent)) return false;
    const limit = Math.max(head.after, head.respondsTo?.index ?? -1);
    const blockers = this.requests.filter((request) => request.index <= limit && !request.consumed && !request.skipped && this.elastic.repeats(request.form));
    if (blockers.length === 0) return false;
    for (const request of blockers) {
      request.skipped = true;
      this.happened.set(request.index, performance.now());
      this.hooks.note("skipped", request.form);
    }
    return true;
  }

  private withId(text: string, id: number): string {
    if (RESPONSE_ID.test(text)) return text.replace(RESPONSE_ID, `{"id":${id},`);
    const message = parse(text) ?? {};
    return JSON.stringify({ ...message, id });
  }

  private watchStall(): void {
    if (this.stall) return;
    this.stall = setTimeout(() => {
      this.stall = null;
      const item = this.outgoing[this.cursor];
      const waiting = this.requests.filter((request) => request.consumed && !request.response?.sent);
      if (item && waiting.length > 0) {
        const blocker = this.requests.find((request) => request.index <= item.after && !request.consumed && !request.skipped);
        const own = item.respondsTo ? ` (it answers ${item.respondsTo.form.slice(0, 200)}, consumed ${item.respondsTo.consumed}, skipped ${item.respondsTo.skipped})` : "";
        const waits = waiting.map((request) => request.form.slice(0, 200)).join(" | ");
        this.failed = true;
        this.hooks.fail(`replay stalled: the daemon waits on ${waiting.length} answer(s) [${waits}], and the recording's next message${own} waits on a request it never sent: ${blocker?.form.slice(0, 600) ?? "(none)"}`);
        this.hooks.close(4001);
      }
    }, STALL_MS);
  }

  private clearTimers(): void {
    if (this.stall) clearTimeout(this.stall);
    if (this.hoistTimer) clearTimeout(this.hoistTimer);
    this.stall = null;
    this.hoistTimer = null;
  }
}
