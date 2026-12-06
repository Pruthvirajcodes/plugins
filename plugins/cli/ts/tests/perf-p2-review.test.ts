import { afterEach, describe, expect, spyOn, test } from "bun:test";
import "./libc-loaded.ts";
import fs from "node:fs";
import * as drift from "../src/browse/act/drift.ts";
import * as pointer from "../src/browse/act/pointer.ts";
import * as dialogs from "../src/browse/changes/dialogs.ts";
import * as observeModule from "../src/browse/changes/observe.ts";
import { arrival } from "../src/browse/changes/observe.ts";
import { entry, foldSameOriginChrome, type Row, type View } from "../src/browse/changes/report.ts";
import "../src/browse/commands/act.ts";
import { rebound } from "../src/browse/commands/batch.ts";
import { cmdOpen } from "../src/browse/commands/core.ts";
import * as findAct from "../src/browse/commands/find-act.ts";
import { Ctx } from "../src/browse/commands/ctx.ts";
import * as commandsIndex from "../src/browse/commands/index.ts";
import { cmdRead } from "../src/browse/commands/read-page.ts";
import { cmdSet } from "../src/browse/commands/settings.ts";
import { INSTANT_MOTION_RATE, setInstantMotion, setLeanMode } from "../src/browse/commands/setup.ts";
import { BrowseError, CdpError, ConnectionLost, StaleRef, Usage } from "../src/browse/daemon-errors.ts";
import { Result } from "../src/browse/daemon/render.ts";
import { capturePng, cmdScreenshot, imageFormat, screenshotFormat, screenshotQuality } from "../src/browse/media/commands.ts";
import { metaCharset, run as fetchRun } from "../src/browse/read/fetch.ts";
import {
  AUTO_HTTP_ONLY,
  AUTO_NEEDS_BROWSER,
  collectLinks,
  hashRouted,
  needsBrowserShell,
  type PageRecord,
  readAuto,
  readers,
  readLocal,
  resultFor,
  run as readRun,
  scrubUserinfo,
  withoutUserinfo,
} from "../src/browse/read/pages.ts";
import { cmdScript } from "../src/browse/script/script.ts";
import { refsOf } from "../src/browse/snapshot/collect.ts";
import { foldLines } from "../src/browse/snapshot/fold.ts";
import type { Line } from "../src/browse/snapshot/take.ts";
import { type AxNode, buildTree, Node, walk } from "../src/browse/snapshot/tree.ts";
import { browseDir, closeFd, takeLock } from "../src/browse/paths.ts";
import { Element, type Page } from "../src/browse/state/page.ts";
import { type Ref, Refs, type Snapshots } from "../src/browse/state/refs.ts";
import { State } from "../src/browse/state/state.ts";
import { cleanup, cleanups, rig, scratchDir } from "./m3/capture-helpers.ts";
import { FakeBrowser, stateWith } from "./m3/core-helpers.ts";

const origReadIn = readers.readIn;
const origReadHttpOne = readers.readHttpOne;
const origMakePage = readers.makePage;
const origLinksIn = readers.linksIn;
const origSnapshots = Refs.snapshots;

afterEach(() => {
  readers.readIn = origReadIn;
  readers.readHttpOne = origReadHttpOne;
  readers.makePage = origMakePage;
  readers.linksIn = origLinksIn;
  Refs.snapshots = origSnapshots;
  cleanup();
});

function ax(nodeId: string, role: string, backend: number, childIds: string[] = [], extra: Record<string, unknown> = {}): AxNode {
  return { nodeId, role: { value: role }, backendDOMNodeId: backend, childIds, ...extra };
}

function framedTree(nodes: Node[], refs: Readonly<Record<number, string>>): Node[] {
  for (const node of walk(nodes)) {
    node.frame = "F";
    if (node.backend !== null && refs[node.backend] !== undefined) node.ref = refs[node.backend] as string;
  }
  return nodes;
}

class HealRefs extends Refs {
  instance: string | null = "i";
  readonly pages = new Map<string, Page>();
  targetInfos = new Map<string, Record<string, unknown>>([["T", {}]]);
  constructor(private readonly live: Page) {
    super();
  }
  async page(): Promise<Page> {
    return this.live;
  }
}

function livePage(connected: ReadonlySet<number>): Page {
  return {
    targetId: "T",
    loader: () => "L",
    frameSessions: new Map(),
    frames: new Map([["F", { loader: "L" }]]),
    refreshFrames: async () => {},
    resolveBackend: async (backend: number, frame: string, label: string) => (connected.has(backend) ? new Element(frame, `OBJ${backend}`, backend, label) : null),
    call: async () => true,
  } as unknown as Page;
}

function snapshotsOf(nodes: Node[]): Snapshots {
  return {
    collect: async () => nodes,
    refsOf: (state, page, given) => refsOf(state, page, given as Node[]),
    walk: (given) => walk(given as Node[]),
  };
}

function withParents(nodes: AxNode[]): AxNode[] {
  const parentOf = new Map<string, string>();
  for (const node of nodes) {
    const id = String(node["nodeId"] ?? "");
    const kids = Array.isArray(node["childIds"]) ? (node["childIds"] as unknown[]) : [];
    for (const childId of kids) parentOf.set(String(childId), id);
  }
  return nodes.map((node) => {
    const id = String(node["nodeId"] ?? "");
    return parentOf.has(id) ? { ...node, parentId: parentOf.get(id) } : node;
  });
}

async function healAcross(before: AxNode[], after: AxNode[], connected: number[]): Promise<{ old: Ref; error: StaleRef; followable: string | null }> {
  const page = livePage(new Set(connected));
  const state = new HealRefs(page);
  state.setRefs(refsOf(state, page, framedTree(buildTree(withParents(before)), { 101: "e1" })), null, page);
  const old = state.refs.get("e1") as Ref;
  Refs.snapshots = snapshotsOf(framedTree(buildTree(withParents(after)), { 102: "e2", 201: "e2", 401: "e2" }));
  const found = await state.redrawnAll(page, old);
  expect(found.unique?.id).toBe("e2");
  const error = (await state.resolveRef("e1").catch((caught: unknown) => caught)) as StaleRef;
  expect(error).toBeInstanceOf(StaleRef);
  return { old, error, followable: found.followable?.id ?? null };
}

describe("P1-1 a redrawn ref heals only inside the same live container", () => {
  test("a button removed from one unnamed container never heals onto a same-named button in a sibling container", async () => {
    const before = [ax("r", "RootWebArea", 1, ["m"]), ax("m", "main", 10, ["a", "b"]), ax("a", "generic", 100, ["s1"]), ax("s1", "button", 101, [], { name: { value: "Save" } }), ax("b", "generic", 200, [])];
    const after = [ax("r", "RootWebArea", 1, ["m"]), ax("m", "main", 10, ["a", "b"]), ax("a", "generic", 100, []), ax("b", "generic", 200, ["s2"]), ax("s2", "button", 201, [], { name: { value: "Save" } })];
    const { old, error, followable } = await healAcross(before, after, [1, 10, 100, 200]);
    expect(old.ancestors?.slice(0, 3)).toEqual([100, 10, 1]);
    expect(old.context).toEqual([]);
    expect(followable).toBeNull();
    expect(error.successor).toBeNull();
    expect(rebound(["click", "@e1"], error.staleRef, error.successor ?? "e1")).toEqual(["click", "@e1"]);
  });

  test("ignored wrappers and distinct shadow hosts count as containers even though the snapshot drops them", async () => {
    const before = [
      ax("r", "RootWebArea", 1, ["m"]),
      ax("m", "main", 10, ["h1", "h2"]),
      ax("h1", "generic", 300, ["s1"], { ignored: true }),
      ax("s1", "button", 101, [], { name: { value: "Save" } }),
      ax("h2", "generic", 400, [], { ignored: true }),
    ];
    const after = [
      ax("r", "RootWebArea", 1, ["m"]),
      ax("m", "main", 10, ["h1", "h2"]),
      ax("h1", "generic", 300, [], { ignored: true }),
      ax("h2", "generic", 400, ["s2"], { ignored: true }),
      ax("s2", "button", 401, [], { name: { value: "Save" } }),
    ];
    const { old, error, followable } = await healAcross(before, after, [1, 10, 300, 400]);
    expect(old.ancestors?.[0]).toBe(300);
    expect(followable).toBeNull();
    expect(error.successor).toBeNull();
  });

  test("a button redrawn inside the same live container still heals, and so does one whose whole container was replaced", async () => {
    const before = [ax("r", "RootWebArea", 1, ["m"]), ax("m", "main", 10, ["a"]), ax("a", "generic", 100, ["s1"]), ax("s1", "button", 101, [], { name: { value: "Save" } })];
    const sameContainer = [ax("r", "RootWebArea", 1, ["m"]), ax("m", "main", 10, ["a"]), ax("a", "generic", 100, ["s2"]), ax("s2", "button", 102, [], { name: { value: "Save" } })];
    const kept = await healAcross(before, sameContainer, [1, 10, 100]);
    expect(kept.followable).toBe("e2");
    expect(kept.error.successor).toBe("e2");
    const replaced = [ax("r", "RootWebArea", 1, ["m"]), ax("m", "main", 10, ["b"]), ax("b", "generic", 200, ["s2"]), ax("s2", "button", 201, [], { name: { value: "Save" } })];
    const swapped = await healAcross(before, replaced, [1, 10, 200]);
    expect(swapped.followable).toBe("e2");
  });
});

function fakeReaderCtx(connect?: () => Promise<never>): Ctx {
  const fakePage = {
    targetId: "T_TMP",
    sessionId: "S_TMP",
    navigationsSent: 0,
    attach: async () => {},
    keepAwake: async () => {},
    enableNetwork: async () => {},
    detach: () => {},
    state: { targetInfos: new Map() },
  } as unknown as Page;
  const state = new State({} as never, {} as never);
  (state as unknown as { registry: Record<string, unknown> }).registry = {
    claimOrphans: () => [],
    reserveTemporary: () => "slot-1",
    noteTemporary: () => {},
    dropTemporary: () => {},
    reserveClose: () => false,
    nonces: () => new Map(),
  };
  const fakeBrowser = {
    closed: false,
    send: async (method: string) => {
      if (method === "Target.createTarget") return { targetId: "T_TMP" };
      if (method === "Target.getTargets") return { targetInfos: [] };
      return {};
    },
    sendToTarget: async () => ({}),
  };
  state.browser = fakeBrowser as never;
  state.connect = connect ?? (async () => fakeBrowser as never);
  readers.makePage = () => fakePage;
  return { state, options: {}, stdin: null } as unknown as Ctx;
}

const SHELL = "Please enable JavaScript to run this app.";
const LONG = "Static documentation body that reads fine over HTTP. ".repeat(6);

describe("P1-2 read --auto keeps page-discovered links inside the HTTP network boundary", () => {
  test("a discovered link that needs the browser is never opened in a tab, cross-site or same-site", async () => {
    const tabs: string[] = [];
    readers.readHttpOne = async (url) => ({ url, finalUrl: url, source: "http", title: "App", text: SHELL });
    readers.readIn = async (_page, url) => {
      tabs.push(url);
      return { url, finalUrl: url, source: "browser", title: "App", text: LONG };
    };
    const listing = "http://93.184.216.34/list";
    const same = "http://93.184.216.34/a";
    const cross = "http://8.8.8.8/b";
    const out = await readAuto([same, cross], 5, {}, new Map([[same, listing], [cross, listing]]));
    expect(tabs).toEqual([]);
    for (const record of out) {
      expect(record["source"]).toBe("http");
      expect(record["code"]).toBe(AUTO_NEEDS_BROWSER);
      expect(String(record["error"])).toContain(AUTO_HTTP_ONLY);
    }
  });

  test("a cross-site discovered link whose HTTP read failed reports why instead of retrying in a tab, and so does -s", async () => {
    const tabs: string[] = [];
    readers.readHttpOne = async (url) => ({ url, source: "http", error: `Couldn't fetch ${url}: timed out` });
    readers.readIn = async (_page, url) => {
      tabs.push(url);
      return { url, finalUrl: url, source: "browser", title: "x", text: LONG };
    };
    const cross = "http://8.8.8.8/b";
    const out = await readAuto([cross], 5, {}, new Map([[cross, "http://93.184.216.34/list"]]));
    expect(tabs).toEqual([]);
    expect(String(out[0]?.["error"])).toContain("timed out");
    expect(String(out[0]?.["error"])).toContain(AUTO_HTTP_ONLY);
    const scoped = await cmdRead(fakeReaderCtx(), ["--auto", "-s", "main", cross]).catch((error: unknown) => error);
    expect(scoped).toBeInstanceOf(Usage);
    expect(tabs).toEqual([]);
  });

  test("a discovered link that points at a private address is refused before HTTP or the browser", async () => {
    let hits = 0;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => {
        hits += 1;
        return new Response(LONG);
      },
    });
    readers.readIn = async () => {
      throw new Error("must not open a tab");
    };
    try {
      const target = `http://127.0.0.1:${server.port}/secret`;
      const out = await readAuto([target], 5, {}, new Map([[target, "http://93.184.216.34/list"]]));
      expect(hits).toBe(0);
      expect(String(out[0]?.["error"])).toContain("private, local or link-local");
    } finally {
      server.stop(true);
    }
  });
});

describe("P2-1 hash routes are reported as needing the browser", () => {
  test("#/ and #! routes skip HTTP and open no tab, plain fragments read over HTTP", async () => {
    expect(hashRouted("https://app.example/#/article/1")).toBe(true);
    expect(hashRouted("https://app.example/#!/inbox")).toBe(true);
    expect(hashRouted("https://app.example/#!inbox")).toBe(true);
    expect(hashRouted("https://docs.example/page#section-2")).toBe(false);
    expect(hashRouted("https://docs.example/page")).toBe(false);
    const http: string[] = [];
    const tabs: string[] = [];
    readers.readHttpOne = async (url) => {
      http.push(url);
      return { url, finalUrl: url, source: "http", title: "Docs", text: LONG };
    };
    readers.readIn = async (_page, url) => {
      tabs.push(url);
      return { url, finalUrl: url, source: "browser", title: "Article", text: LONG };
    };
    const out = await readAuto(["https://app.example/#/article/1", "https://docs.example/page#section-2"], 5, {});
    expect(http).toEqual(["https://docs.example/page#section-2"]);
    expect(tabs).toEqual([]);
    expect(out[0]?.["code"]).toBe(AUTO_NEEDS_BROWSER);
    expect(out[1]?.["source"]).toBe("http");
  });
});

describe("P2-2 speculative HTTP never reports mis-decoded or cut bodies as clean text", () => {
  test("a meta charset is honored, a body that isn't valid in its charset falls back, and a body over 8 MiB falls back", async () => {
    const big = Buffer.alloc(8 * 1024 * 1024 + 10, 0x61);
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/latin") {
          const html = Buffer.concat([Buffer.from('<html><head><meta charset="windows-1252"><title>Menu</title></head><body><main><p>caf'), Buffer.from([0xe9]), Buffer.from(` ${"menu ".repeat(40)}</p></main></body></html>`)]);
          return new Response(html, { headers: { "content-type": "text/html" } });
        }
        if (path === "/broken") {
          const html = Buffer.concat([Buffer.from("<html><body><main><p>caf"), Buffer.from([0xe9]), Buffer.from(` ${"menu ".repeat(40)}</p></main></body></html>`)]);
          return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
        }
        if (path === "/big") return new Response(big, { headers: { "content-type": "text/plain" } });
        return new Response("nope", { status: 404 });
      },
    });
    try {
      const base = `http://127.0.0.1:${server.port}`;
      const latin = await fetchRun(`${base}/latin`, { speculative: true, http: true }, {});
      expect(String((latin.data as Record<string, unknown>)["content"])).toContain("café");
      const broken = await fetchRun(`${base}/broken`, { speculative: true, http: true }, {}).catch((error: unknown) => error);
      expect(broken).toBeInstanceOf(BrowseError);
      expect((broken as BrowseError).code).toBe("http_incomplete");
      const cut = await fetchRun(`${base}/big`, { speculative: true, http: true }, {}).catch((error: unknown) => error);
      expect(cut).toBeInstanceOf(BrowseError);
      expect((cut as BrowseError).code).toBe("http_incomplete");
      expect(needsBrowserShell({ url: `${base}/big`, source: "http", error: (cut as BrowseError).text })).toBe(true);
    } finally {
      server.stop(true);
    }
  });
});

describe("P2-3 and P2-4 read --auto never needs the browser and every page keeps one budget", () => {
  test("a browser that can't be reached doesn't matter: HTTP results are kept and pages that need the browser are reported", async () => {
    readers.readHttpOne = async (url) => (url.includes("static") ? { url, finalUrl: url, source: "http", title: "Docs", text: LONG } : { url, finalUrl: url, source: "http", title: "App", text: SHELL });
    const ctx = fakeReaderCtx(async () => {
      throw new ConnectionLost();
    });
    const result = await cmdRead(ctx, ["--auto", "https://static.example/a", "https://spa.example/app"]);
    const out = (result.data as { pages: PageRecord[] }).pages;
    expect(out[0]?.["source"]).toBe("http");
    expect(out[0]?.["text"]).toBe(LONG);
    expect(out[1]?.["code"]).toBe(AUTO_NEEDS_BROWSER);
    expect(result.failed).toBe(true);
  });

  test("the HTTP read gets the page's whole timeout and no tab is read", async () => {
    let httpTimeout = 0;
    let tabReads = 0;
    readers.readHttpOne = async (url, options) => {
      httpTimeout = Number(options["timeout"]);
      return { url, finalUrl: url, source: "http", title: "App", text: SHELL };
    };
    readers.readIn = async (_page, url) => {
      tabReads += 1;
      return { url, finalUrl: url, source: "browser", title: "App", text: LONG };
    };
    await readAuto(["https://spa.example/app"], 1, {});
    expect(httpTimeout).toBe(1000);
    expect(tabReads).toBe(0);
  });
});

describe("P2-5 URL credentials never reach output", () => {
  test("headers, errors, notes and saved records drop user:pass@", () => {
    expect(withoutUserinfo("see https://ana:hunter2@host.example/a?x=1")).toBe("see https://host.example/a?x=1");
    const records: PageRecord[] = [
      { url: "https://ana:hunter2@host.example/a", finalUrl: "https://ana:hunter2@host.example/a", source: "http", title: "A", text: "body" },
      { url: "https://ana:hunter2@host.example/b", source: "browser", error: "Couldn't fetch https://ana:hunter2@host.example/b: timed out" },
    ];
    const result = resultFor(records, {}, {}, "[couldn't list the links on https://ana:hunter2@host.example/: down]");
    expect(String(result.text)).not.toContain("hunter2");
    expect(JSON.stringify(result.data)).not.toContain("hunter2");
    expect(String(result.text)).toContain("https://host.example/b");
  });
});

describe("P2-6 lean mode never blocks the page's own fetches by URL", () => {
  test("plain CDP sends no URL blocking, set lean on says it's unsupported, and open --lean says lean is off", async () => {
    const { browser, ctx } = rig((method) => {
      if (method === "Page.navigate") return { frameId: "F", loaderId: "L2" };
      return {};
    });
    const page = await ctx.state.page();
    expect(await setLeanMode(ctx.state, page, true)).toEqual({ mode: "unsupported", active: false });
    await expect(cmdSet(ctx, ["lean", "on"])).rejects.toThrow("Lean mode isn't on");
    const opened = await cmdOpen(ctx, ["--lean", "--no-changes"]).catch((error: unknown) => error);
    if (opened instanceof Result) {
      expect(opened.text).toContain("--lean is off");
      expect((opened.data as Record<string, unknown>)["lean"]).toBe(false);
    }
    expect(browser.sent.some((entry) => entry.method === "Network.setBlockedURLs" || entry.method === "Fetch.enable")).toBe(false);
  });
});

function sharedSessions(): { a: State; b: State } {
  const root = scratchDir();
  const fd = browseDir(root);
  const locks = [takeLock("a.lock", fd), takeLock("b.lock", fd)];
  cleanups.push(() => {
    for (const lock of locks) if (lock !== null) closeFd(lock);
    closeFd(fd);
  });
  const make = (key: string): State => {
    const plain = stateWith(new FakeBrowser(() => ({})));
    const state = new State({ session: key, key, browseFd: fd, noAutoDialog: false, pinTab: false }, () => Promise.reject(new Error("unused")));
    state.browser = plain.browser;
    state.instance = plain.instance;
    state.endpoint = plain.endpoint;
    state.targetInfos = plain.targetInfos;
    state.current = "TARGET";
    state.hadTab = true;
    return state;
  };
  return { a: make("a"), b: make("b") };
}

function playbackRates(state: State): number[] {
  return (state.browser as unknown as FakeBrowser).sent.filter((entry) => entry.method === "Animation.setPlaybackRate").map((entry) => Number(entry.params["playbackRate"]));
}

describe("P2-7 instant motion is shared per tab and a failed open rolls it back", () => {
  test("one session turning motion normal leaves another session's instant motion on the shared tab", async () => {
    const { a, b } = sharedSessions();
    const pageA = await a.page("TARGET");
    const pageB = await b.page("TARGET");
    await setInstantMotion(a, pageA, true);
    expect(playbackRates(a)).toEqual([INSTANT_MOTION_RATE]);
    const ctxB = new Ctx(b, {}, scratchDir(), {}, null, "set");
    const released = await cmdSet(ctxB, ["motion", "normal"]);
    expect((released.data as Record<string, unknown>)["heldByOtherSession"]).toBe(true);
    expect(playbackRates(b)).toEqual([]);
    expect(await setInstantMotion(b, pageB, true)).toEqual({ active: true });
    expect(await setInstantMotion(a, pageA, false)).toEqual({ active: true });
    expect(playbackRates(a)).toEqual([INSTANT_MOTION_RATE]);
    expect(await setInstantMotion(b, pageB, false)).toEqual({ active: false });
    expect(playbackRates(b)).toEqual([INSTANT_MOTION_RATE, 1]);
  });

  test("open --instant-motion on the session's tab undoes the motion setup when the navigation fails", async () => {
    const { browser, ctx } = rig((method) => {
      if (method === "Page.navigate") throw new CdpError("Page.navigate", "Cannot navigate to invalid URL", null, -32000);
      return {};
    });
    await ctx.state.page();
    const failed = await cmdOpen(ctx, ["--instant-motion", "https://example.com/"]).catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(Error);
    const rates = browser.sent.filter((entry) => entry.method === "Animation.setPlaybackRate").map((entry) => entry.params["playbackRate"]);
    expect(rates).toEqual([INSTANT_MOTION_RATE, 1]);
    const page = await ctx.state.page();
    expect(page.overrides.has("Animation.setPlaybackRate")).toBe(false);
  });
});

const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPVP8 ")]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

describe("P2-8 WebP screenshots match their name, quality and bytes", () => {
  test("quality must be 0..100, the .webp suffix picks WebP, a mismatched suffix is refused", () => {
    expect(() => screenshotQuality("-1")).toThrow(Usage);
    expect(() => screenshotQuality("101")).toThrow(Usage);
    expect(() => screenshotQuality("7.5")).toThrow(Usage);
    expect(screenshotQuality("0")).toBe(0);
    expect(screenshotQuality("100")).toBe(100);
    expect(screenshotQuality(undefined)).toBeNull();
    expect(screenshotFormat(null, "png", "shot.webp")).toBe("webp");
    expect(screenshotFormat(null, "png", "shot.JPG")).toBe("jpeg");
    expect(screenshotFormat(null, "webp", null)).toBe("webp");
    expect(screenshotFormat("webp", "png", "shot.webp")).toBe("webp");
    expect(() => screenshotFormat("png", "png", "shot.webp")).toThrow(Usage);
  });

  test("a .webp path asks for WebP, and PNG bytes or a refusal from an older Ardia fail clearly instead of saving PNG as .webp", async () => {
    let reply: () => Record<string, unknown> = () => ({ data: WEBP.toString("base64") });
    const { browser, ctx } = rig((method) => (method === "Page.captureScreenshot" ? reply() : undefined));
    const saved = await cmdScreenshot(ctx, ["shot.webp"]);
    expect(saved.text).toContain("shot.webp");
    expect(browser.sent.find((entry) => entry.method === "Page.captureScreenshot")?.params["format"]).toBe("webp");
    expect(fs.readFileSync(ctx.path("shot.webp"))).toEqual(WEBP);
    reply = () => ({ data: PNG.toString("base64") });
    const page = await ctx.state.page();
    await expect(capturePng(page, false, null, "webp")).rejects.toThrow("can't take WebP screenshots");
    reply = () => {
      throw new CdpError("Page.captureScreenshot", "Invalid parameters: format", null, -32602);
    };
    await expect(cmdScreenshot(ctx, ["old.webp"])).rejects.toThrow("can't take WebP screenshots");
    expect(fs.existsSync(ctx.path("old.webp"))).toBe(false);
    await expect(cmdScreenshot(ctx, ["--screenshot-quality", "-1", "q.jpg"])).rejects.toThrow("0 to 100");
  });
});

function chromeLink(name: string, url: string): Row {
  return entry(0, new Node("link", name, "", new Map(), null, [], `e-${name}-${url}`, null, url), true);
}

describe("P2-9 arrival chrome folding compares link destinations", () => {
  test("links with the same names but new destinations are not folded as unchanged chrome", () => {
    const names = ["Home", "Docs", "Pricing", "Blog"];
    const before: View = { target: "T", loader: "L1", url: "https://site.example/a", title: "A", entries: names.map((name) => chromeLink(name, `https://site.example/${name}`)), containers: new Set() };
    const content = new Node("heading", "Article", "", new Map(), null, [], "e-main");
    const same = [...names.map((name) => chromeLink(name, `https://site.example/${name}`)), entry(0, content, false)];
    expect(foldSameOriginChrome(before, same, "https://site.example/b").chromePrefix).toBe(4);
    const moved = [...names.map((name) => chromeLink(name, `https://site.example/v2/${name}`)), entry(0, content, false)];
    expect(foldSameOriginChrome(before, moved, "https://site.example/b").chromePrefix).toBe(0);
  });
});

describe("P2-10 script helpers forward within and refuse options they would drop", () => {
  test("fill, type, focus, check, uncheck and select pass --within; an unknown option throws", async () => {
    const { ctx } = rig();
    const calls: string[][] = [];
    const spy = spyOn(commandsIndex, "dispatch").mockImplementation(async (_sub: Ctx, name: string, argv: string[]) => {
      calls.push([name, ...argv]);
      return new Result({}, "✓ Done");
    });
    try {
      const code = [
        'await page.fill("#name", "Ana", { within: "@e1" });',
        'await page.type("#name", "x", { within: "@e1" });',
        'await page.focus("#name", { within: "@e1" });',
        'await page.check("#agree", { within: "@e1" });',
        'await page.uncheck("#agree", { within: "@e1" });',
        'await page.select("#size", "M", { within: "@e1" });',
        'try { await page.fill("#name", "Ana", { timeout: 5 }); return "no"; } catch (e) { return String(e.message); }',
      ].join(" ");
      const res = await cmdScript(new Ctx(ctx.state, ctx.options, ctx.cwd, ctx.env, code, "script"), []);
      expect(String((res.data as Record<string, unknown>)["value"])).toContain("doesn't take timeout");
      expect(calls).toEqual([
        ["fill", "#name", "Ana", "--within", "@e1"],
        ["type", "#name", "x", "--within", "@e1"],
        ["focus", "#name", "--within", "@e1"],
        ["check", "#agree", "--within", "@e1"],
        ["uncheck", "#agree", "--within", "@e1"],
        ["select", "#size", "M", "--within", "@e1"],
      ]);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("P3 small fixes", () => {
  test("a ref after -- heals like any other selector", () => {
    expect(rebound(["click", "--", "@e1"], "e1", "e9")).toEqual(["click", "--", "@e9"]);
    expect(rebound(["fill", "--", "@e1", "@e1"], "e1", "e9")).toEqual(["fill", "--", "@e9", "@e1"]);
    expect(rebound(["fill", "-s", "@e1", "--", "@e1"], "e1", "e9")).toEqual(["fill", "-s", "@e9", "--", "@e1"]);
  });

  test("--auto refuses --http and the HTTP-only modifiers instead of silently losing to them", async () => {
    const ctx = fakeReaderCtx();
    await expect(cmdRead(ctx, ["--auto", "--http", "https://docs.example/a"])).rejects.toThrow("--auto picks HTTP or the browser");
    await expect(readLocal({ auto: true, raw: true }, ["https://docs.example/a"], null, {})).rejects.toThrow("--raw");
  });

  test("fold walks a deep chain by index ranges and keeps every line object", () => {
    const depth = 3000;
    const lines: Line[] = [];
    for (let level = 0; level < depth; level += 1) lines.push({ text: `${"  ".repeat(level)}- generic`, level, ref: null, node: new Node("generic"), tier: 3 });
    const started = performance.now();
    const out = foldLines(lines, false);
    expect(performance.now() - started).toBeLessThan(2000);
    expect(out.length).toBe(depth);
    expect(out.every((line, index) => line === lines[index])).toBe(true);
  });
});

describe("R2-1 read --auto never hands a page to the browser", () => {
  test("same-origin shells and hash routes found through --links stay on pinned HTTP, and so does a URL the user named", async () => {
    const tabs: string[] = [];
    const http: string[] = [];
    readers.readHttpOne = async (url) => {
      http.push(url);
      return { url, finalUrl: url, source: "http", title: "App", text: SHELL };
    };
    readers.readIn = async (_page, url) => {
      tabs.push(url);
      return { url, finalUrl: url, source: "browser", title: "App", text: LONG };
    };
    const listing = "http://93.184.216.34/list";
    const shell = "http://93.184.216.34/app";
    const routed = "http://93.184.216.34/#/inbox";
    const named = "http://93.184.216.34/named";
    const out = await readAuto([shell, routed], 5, {}, new Map([[shell, listing], [routed, listing]]));
    expect(tabs).toEqual([]);
    expect(http).toEqual([shell]);
    expect(out.map((record) => record["code"])).toEqual([AUTO_NEEDS_BROWSER, AUTO_NEEDS_BROWSER]);
    const own = await readAuto([named], 5, {});
    expect(tabs).toEqual([]);
    expect(own[0]?.["code"]).toBe(AUTO_NEEDS_BROWSER);
  });
});

describe("R2-2 a ref never heals into a sibling when its own container was removed", () => {
  async function healed(before: AxNode[], beforeRefs: Record<number, string>, after: AxNode[], afterRefs: Record<number, string>, connected: number[]): Promise<{ unique: string | null; followable: string | null; error: StaleRef }> {
    const page = livePage(new Set(connected));
    const state = new HealRefs(page);
    state.setRefs(refsOf(state, page, framedTree(buildTree(withParents(before)), beforeRefs)), null, page);
    const old = state.refs.get("e1") as Ref;
    Refs.snapshots = snapshotsOf(framedTree(buildTree(withParents(after)), afterRefs));
    const found = await state.redrawnAll(page, old);
    const error = (await state.resolveRef("e1").catch((caught: unknown) => caught)) as StaleRef;
    expect(error).toBeInstanceOf(StaleRef);
    return { unique: found.unique?.id ?? null, followable: found.followable?.id ?? null, error };
  }

  test("container A holding Save is removed while sibling B already has its own Save: the ref stays stale", async () => {
    const before = [
      ax("r", "RootWebArea", 1, ["m"]),
      ax("m", "main", 10, ["a", "b"]),
      ax("a", "generic", 100, ["s1"]),
      ax("s1", "button", 101, [], { name: { value: "Save" } }),
      ax("b", "generic", 200, ["s2"]),
      ax("s2", "button", 201, [], { name: { value: "Save" } }),
    ];
    const after = [ax("r", "RootWebArea", 1, ["m"]), ax("m", "main", 10, ["b"]), ax("b", "generic", 200, ["s2"]), ax("s2", "button", 201, [], { name: { value: "Save" } })];
    const got = await healed(before, { 101: "e1", 201: "e3" }, after, { 201: "e3" }, [1, 10, 200, 201]);
    expect(got.unique).toBe("e3");
    expect(got.followable).toBeNull();
    expect(got.error.successor).toBeNull();
    expect(rebound(["click", "@e1"], got.error.staleRef, got.error.successor ?? "e1")).toEqual(["click", "@e1"]);
  });

  test("container A holding Save is removed and a Save shows up in sibling B, which the old snapshot already had: the ref stays stale", async () => {
    const before = [ax("r", "RootWebArea", 1, ["m"]), ax("m", "main", 10, ["a", "b"]), ax("a", "generic", 100, ["s1"]), ax("s1", "button", 101, [], { name: { value: "Save" } }), ax("b", "generic", 200, [])];
    const after = [ax("r", "RootWebArea", 1, ["m"]), ax("m", "main", 10, ["b"]), ax("b", "generic", 200, ["s2"]), ax("s2", "button", 201, [], { name: { value: "Save" } })];
    const got = await healed(before, { 101: "e1" }, after, { 201: "e2" }, [1, 10, 200, 201]);
    expect(got.unique).toBe("e2");
    expect(got.followable).toBeNull();
    expect(got.error.successor).toBeNull();
  });

  test("a new Save that appears inside a sibling the old snapshot already knew is not the removed container's button", async () => {
    const before = [
      ax("r", "RootWebArea", 1, ["m"]),
      ax("m", "main", 10, ["a", "b"]),
      ax("a", "generic", 100, ["s1"]),
      ax("s1", "button", 101, [], { name: { value: "Save" } }),
      ax("b", "generic", 200, ["c1"]),
      ax("c1", "button", 202, [], { name: { value: "Cancel" } }),
    ];
    const after = [
      ax("r", "RootWebArea", 1, ["m"]),
      ax("m", "main", 10, ["b"]),
      ax("b", "generic", 200, ["c1", "s2"]),
      ax("c1", "button", 202, [], { name: { value: "Cancel" } }),
      ax("s2", "button", 203, [], { name: { value: "Save" } }),
    ];
    const got = await healed(before, { 101: "e1", 202: "e4" }, after, { 202: "e4", 203: "e2" }, [1, 10, 200, 202, 203]);
    expect(got.unique).toBe("e2");
    expect(got.followable).toBeNull();
    expect(got.error.successor).toBeNull();
  });
});

describe("R2-3 -s with read --auto fails instead of returning the whole page", () => {
  test("read --auto -s is refused before any fetch or tab", async () => {
    let httpCalls = 0;
    const tabs: string[] = [];
    readers.readHttpOne = async (url) => {
      httpCalls += 1;
      return { url, finalUrl: url, source: "http", title: "Docs", text: LONG };
    };
    readers.readIn = async (_page, url) => {
      tabs.push(url);
      return { url, finalUrl: url, source: "browser", title: "Docs", text: LONG };
    };
    const listing = "http://93.184.216.34/list";
    const cross = "http://8.8.8.8/b";
    const same = "http://93.184.216.34/a";
    const refused = await cmdRead(fakeReaderCtx(), ["--auto", "-s", "#missing", "--links", "*", listing, cross, same]).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(Usage);
    expect(String((refused as Usage).text)).toContain("-s needs the browser's DOM");
    expect(httpCalls).toBe(0);
    expect(tabs).toEqual([]);
  });
});

describe("R2-4 a page whose HTTP attempt used its whole budget opens no tab", () => {
  test("a 50 ms page whose HTTP attempt used the whole budget opens no tab and reports why", async () => {
    let tabsMade = 0;
    let readsStarted = 0;
    readers.readHttpOne = async (url) => {
      await Bun.sleep(120);
      return { url, finalUrl: url, source: "http", title: "App", text: SHELL };
    };
    readers.readIn = async (_page, url) => {
      readsStarted += 1;
      return { url, finalUrl: url, source: "browser", title: "App", text: LONG };
    };
    const makePage = readers.makePage;
    readers.makePage = (state, targetId) => {
      tabsMade += 1;
      return makePage(state, targetId);
    };
    const out = await readAuto(["https://spa.example/app"], 0.05, {});
    expect(tabsMade).toBe(0);
    expect(readsStarted).toBe(0);
    expect(out[0]?.["code"]).toBe(AUTO_NEEDS_BROWSER);
  });
});

describe("R2-5 HTML charset comes only from real meta declarations", () => {
  test("data-charset, comments and other attributes are ignored; http-equiv works; a UTF-8 body labelled windows-1252 falls back", async () => {
    const tail = ` ${"menu ".repeat(40)}</p></main></body></html>`;
    const utf8Body = (head: string) => Buffer.from(`<html><head>${head}<title>Menu</title></head><body><main><p>Café${tail}`, "utf8");
    const latinBody = (head: string) => Buffer.concat([Buffer.from(`<html><head>${head}<title>Menu</title></head><body><main><p>caf`), Buffer.from([0xe9]), Buffer.from(tail)]);
    const pages: Record<string, Buffer> = {
      "/data-attr": utf8Body('<meta name="x" data-charset="windows-1252"><meta charset="utf-8">'),
      "/same-tag": utf8Body('<meta data-charset="windows-1252" charset="utf-8">'),
      "/comment": utf8Body('<!-- <meta charset="windows-1252"> --><meta charset="utf-8">'),
      "/equiv": latinBody('<meta http-equiv="Content-Type" content="text/html; charset=windows-1252">'),
      "/mislabeled": utf8Body('<meta charset="windows-1252">'),
    };
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const body = pages[new URL(req.url).pathname];
        return body ? new Response(body, { headers: { "content-type": "text/html" } }) : new Response("nope", { status: 404 });
      },
    });
    try {
      const base = `http://127.0.0.1:${server.port}`;
      for (const path of ["/data-attr", "/same-tag", "/comment"]) {
        const got = await fetchRun(`${base}${path}`, { speculative: true, http: true }, {});
        const content = String((got.data as Record<string, unknown>)["content"]);
        expect(content).toContain("Café");
        expect(content).not.toContain("CafÃ©");
      }
      const equiv = await fetchRun(`${base}/equiv`, { speculative: true, http: true }, {});
      expect(String((equiv.data as Record<string, unknown>)["content"])).toContain("café");
      const mislabeled = await fetchRun(`${base}/mislabeled`, { speculative: true, http: true }, {}).catch((error: unknown) => error);
      expect(mislabeled).toBeInstanceOf(BrowseError);
      expect((mislabeled as BrowseError).code).toBe("http_incomplete");
    } finally {
      server.stop(true);
    }
    expect(metaCharset(Buffer.from('<div data-charset="koi8-r"></div><meta charset="utf-8">'))).toBe("utf-8");
    expect(metaCharset(Buffer.from('<meta content="x; charset=koi8-r" name="description">'))).toBeNull();
    expect(metaCharset(Buffer.from("<p>charset=koi8-r</p>"))).toBeNull();
  });
});

describe("R2-6 URL credentials never reach any read output", () => {
  test("a password with a raw @ is dropped whole, and failedListings, --list and errors carry no user:pass@", async () => {
    expect(withoutUserinfo("https://ana:p@ss@host.example/a")).toBe("https://host.example/a");
    expect(withoutUserinfo("Couldn't fetch https://ana:p@ss@host.example/a?x=@y: timed out")).toBe("Couldn't fetch https://host.example/a?x=@y: timed out");
    expect(withoutUserinfo("https://host.example/@ana/repo")).toBe("https://host.example/@ana/repo");
    expect(scrubUserinfo({ failedListings: [{ url: "https://ana:p@ss@bad.example/", error: "down at https://ana:p@ss@bad.example/" }] })).toEqual({
      failedListings: [{ url: "https://bad.example/", error: "down at https://bad.example/" }],
    });
    const result = resultFor([{ url: "https://good.example/a", source: "http", title: "A", text: "body" }], {}, {}, "", {
      listing: "https://ana:p@ss@good.example/",
      failedListings: [{ url: "https://ana:hunter2@bad.example/", error: "Couldn't open https://ana:hunter2@bad.example/: down" }],
    });
    expect(JSON.stringify(result.data)).not.toContain("hunter2");
    expect(JSON.stringify(result.data)).not.toContain("p@ss");

    const good = "https://ana:p@ss@good.example/";
    const bad = "https://ana:hunter2@bad.example/";
    readers.linksIn = async (_page, listing) => {
      if (listing.includes("bad.example")) throw new BrowseError(`Couldn't open ${listing}: down`);
      return ["https://ana:p@ss@good.example/item-1"];
    };
    readers.readHttpOne = async (url) => ({ url, finalUrl: url, source: "http", title: "Item", text: LONG });
    try {
      const listed = await readRun(fakeReaderCtx(), { links: "item", list: true }, [good, bad]);
      const read = await readRun(fakeReaderCtx(), { links: "item", auto: true }, [good, bad]).catch((error: unknown) => error as BrowseError);
      for (const out of [listed, read]) {
        const shown = `${out.text}\n${JSON.stringify(out.data)}`;
        expect(shown).not.toContain("hunter2");
        expect(shown).not.toContain("p@ss");
        expect(shown).not.toContain("ana:");
      }
      expect(JSON.stringify(listed.data)).toContain("https://bad.example/");
    } finally {
      readers.linksIn = origLinksIn;
    }
  });
});

describe("R2-7 instant motion updates on one tab run in order and end on the leased state", () => {
  test("session A releasing while session B acquires leaves the tab fast for B", async () => {
    const root = scratchDir();
    const fd = browseDir(root);
    const locks = [takeLock("a.lock", fd), takeLock("b.lock", fd)];
    cleanups.push(() => {
      for (const lock of locks) if (lock !== null) closeFd(lock);
      closeFd(fd);
    });
    const applied: number[] = [];
    const make = (key: string, slowEnable: boolean): State => {
      const browser = new FakeBrowser((method, params) => {
        if (method === "Animation.setPlaybackRate") applied.push(Number(params["playbackRate"]));
        if (method === "Animation.enable" && slowEnable) return () => Bun.sleep(40).then(() => ({}));
        return {};
      });
      const plain = stateWith(browser);
      const state = new State({ session: key, key, browseFd: fd, noAutoDialog: false, pinTab: false }, () => Promise.reject(new Error("unused")));
      state.browser = plain.browser;
      state.instance = plain.instance;
      state.endpoint = plain.endpoint;
      state.targetInfos = plain.targetInfos;
      state.current = "TARGET";
      state.hadTab = true;
      return state;
    };
    const a = make("a", true);
    const b = make("b", false);
    const pageA = await a.page("TARGET");
    const pageB = await b.page("TARGET");
    await setInstantMotion(a, pageA, true);
    applied.length = 0;
    const releasing = setInstantMotion(a, pageA, false);
    await Bun.sleep(5);
    const acquiring = setInstantMotion(b, pageB, true);
    await Promise.all([releasing, acquiring]);
    expect(b.leases.has("motion")).toBe(true);
    expect(applied.at(-1)).toBe(INSTANT_MOTION_RATE);
    expect(await setInstantMotion(b, pageB, false)).toEqual({ active: false });
    expect(applied.at(-1)).toBe(1);
  });
});

describe("R2-8 every screenshot format checks the bytes it got", () => {
  const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
  test("PNG bytes for a .jpg and JPEG bytes for a .png are refused and nothing is saved; matching bytes save", async () => {
    let reply = PNG;
    const { ctx } = rig((method) => (method === "Page.captureScreenshot" ? { data: reply.toString("base64") } : undefined));
    await expect(cmdScreenshot(ctx, ["shot.jpg"])).rejects.toThrow("png bytes for a jpeg screenshot");
    expect(fs.existsSync(ctx.path("shot.jpg"))).toBe(false);
    reply = JPEG;
    await expect(cmdScreenshot(ctx, ["shot.png"])).rejects.toThrow("jpeg bytes for a png screenshot");
    expect(fs.existsSync(ctx.path("shot.png"))).toBe(false);
    reply = Buffer.from("not an image");
    const page = await ctx.state.page();
    await expect(capturePng(page, false, null, "png")).rejects.toThrow("aren't an image");
    reply = JPEG;
    await cmdScreenshot(ctx, ["ok.jpg"]);
    expect(fs.readFileSync(ctx.path("ok.jpg"))).toEqual(JPEG);
    reply = PNG;
    await cmdScreenshot(ctx, ["ok.png"]);
    expect(fs.readFileSync(ctx.path("ok.png"))).toEqual(PNG);
  });
});

describe("R2-9 arrival reads chrome link destinations before folding", () => {
  function navTree(): Record<string, unknown>[] {
    return [
      { nodeId: "root", role: { value: "RootWebArea" }, childIds: ["nav", "main"], backendDOMNodeId: 1 },
      { nodeId: "nav", parentId: "root", role: { value: "navigation" }, childIds: ["h1", "h2", "h3"], backendDOMNodeId: 2 },
      { nodeId: "h1", parentId: "nav", role: { value: "link" }, name: { value: "Home" }, childIds: [], backendDOMNodeId: 10 },
      { nodeId: "h2", parentId: "nav", role: { value: "link" }, name: { value: "Docs" }, childIds: [], backendDOMNodeId: 11 },
      { nodeId: "h3", parentId: "nav", role: { value: "link" }, name: { value: "Pricing" }, childIds: [], backendDOMNodeId: 12 },
      { nodeId: "main", parentId: "root", role: { value: "main" }, childIds: ["b"], backendDOMNodeId: 4 },
      { nodeId: "b", parentId: "main", role: { value: "button" }, name: { value: "Buy" }, childIds: [], backendDOMNodeId: 14 },
    ];
  }
  const NAMES: Record<number, string> = { 10: "Home", 11: "Docs", 12: "Pricing" };

  test("links whose destinations moved stay visible, unchanged ones fold, and the reads actually happen", async () => {
    let prefix = "https://shop.example/";
    let reads = 0;
    const { ctx } = rig((method, params) => {
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main", url: "https://shop.example/item-b", securityOrigin: "https://shop.example", loaderId: "loader-2" }, childFrames: [] } };
      if (method === "Accessibility.getFullAXTree") return { nodes: navTree() };
      if (method === "DOM.describeNode") return { node: { nodeName: "DIV" } };
      if (method === "DOM.resolveNode") return { object: { objectId: `obj-${String(params["backendNodeId"])}` } };
      if (method === "Runtime.callFunctionOn") {
        const args = (params["arguments"] as { objectId?: string }[] | undefined) ?? [];
        const backends = args.map((arg) => Number(String(arg?.objectId ?? "").replace("obj-", "")));
        const declaration = String(params["functionDeclaration"]);
        if (declaration.includes("el.href") && declaration.includes("els.map")) {
          return { result: { value: backends.map((backend) => (NAMES[backend] !== undefined ? ((reads += 1), `${prefix}${NAMES[backend]}`) : null)) } };
        }
        if (declaration.includes("el.href") && NAMES[backends[0] as number] !== undefined) {
          reads += 1;
          return { result: { value: `${prefix}${NAMES[backends[0] as number]}` } };
        }
        return { result: { value: null } };
      }
      return undefined;
    });
    const page = await ctx.state.page();
    const priorRow = (backend: number) => entry(0, new Node("link", NAMES[backend] as string, "", new Map(), null, [], `p${backend}`, null, `https://shop.example/${NAMES[backend]}`), true);
    const prior: View = { target: page.targetId, loader: "loader-1", url: "https://shop.example/item-a", title: "A", entries: [10, 11, 12].map(priorRow), containers: new Set() };
    const same = await arrival(ctx, page, prior.url, prior);
    expect(reads).toBe(3);
    expect(same?.chromePrefix).toBe(3);
    prefix = "https://shop.example/v2/";
    reads = 0;
    const moved = await arrival(ctx, page, prior.url, prior);
    expect(reads).toBe(3);
    expect(moved?.chromePrefix).toBeUndefined();
    const unknown: View = { ...prior, entries: [10, 11, 12].map((backend) => entry(0, new Node("link", NAMES[backend] as string, "", new Map(), null, [], `q${backend}`), true)) };
    prefix = "https://shop.example/";
    const blind = await arrival(ctx, page, unknown.url, unknown);
    expect(blind?.chromePrefix).toBeUndefined();
  });
});

describe("R2-10 select({ index }) looks the option up inside within", () => {
  test("the index goes to the select command, which resolves it on the element --within found, with no unscoped page lookup", async () => {
    const { ctx } = rig();
    const calls: string[][] = [];
    const spy = spyOn(commandsIndex, "dispatch").mockImplementation(async (_sub: Ctx, name: string, argv: string[]) => {
      calls.push([name, ...argv]);
      return new Result({}, "✓ Done");
    });
    try {
      const code = 'await page.select("#size", { index: 1 }, { within: "@e7" }); await page.selectOption("#size", [{ index: 0 }, { index: 2 }]); return "ok";';
      await cmdScript(new Ctx(ctx.state, ctx.options, ctx.cwd, ctx.env, code, "script"), []);
      expect(calls).toEqual([
        ["select", "#size", "--index", "1", "--within", "@e7"],
        ["select", "#size", "--index", "0,2"],
      ]);
    } finally {
      spy.mockRestore();
    }
  });

  test("select --index refuses positions that aren't whole numbers before touching the page", async () => {
    const { ctx } = rig();
    await expect(commandsIndex.dispatch(ctx, "select", ["#size", "--index", "one"])).rejects.toThrow("--index takes 0-based option positions");
    await expect(commandsIndex.dispatch(ctx, "select", ["#size", "--index", "-1"])).rejects.toThrow();
  });
});

describe("R3-1 a stale ref never heals once its document's snapshot history is gone", () => {
  test("16 other documents evict the history, and a Save in a sibling the old snapshot knew stays stale", async () => {
    const before = [ax("r", "RootWebArea", 1, ["m"]), ax("m", "main", 10, ["a", "b"]), ax("a", "generic", 100, ["s1"]), ax("s1", "button", 101, [], { name: { value: "Save" } }), ax("b", "generic", 200, [])];
    const after = [ax("r", "RootWebArea", 1, ["m"]), ax("m", "main", 10, ["b"]), ax("b", "generic", 200, ["s2"]), ax("s2", "button", 201, [], { name: { value: "Save" } })];
    const page = livePage(new Set([1, 10, 200, 201]));
    const state = new HealRefs(page);
    state.setRefs(refsOf(state, page, framedTree(buildTree(withParents(before)), { 101: "e1" })), null, page);
    const old = state.refs.get("e1") as Ref;
    for (let other = 0; other < 16; other += 1) state.noteSeen({ targetId: `OTHER${other}`, loader: () => "L" } as unknown as Page, "F", [1, 10, 200]);
    Refs.snapshots = snapshotsOf(framedTree(buildTree(withParents(after)), { 201: "e2" }));
    const found = await state.redrawnAll(page, old);
    expect(found.unique?.id).toBe("e2");
    expect(found.followable).toBeNull();
    const error = (await state.resolveRef("e1").catch((caught: unknown) => caught)) as StaleRef;
    expect(error).toBeInstanceOf(StaleRef);
    expect(error.successor).toBeNull();
    expect(rebound(["click", "@e1"], error.staleRef, error.successor ?? "e1")).toEqual(["click", "@e1"]);
  });
});

class FakeSelectElement {
  readonly tagName = "SELECT";
  readonly events: string[] = [];
  isConnected = true;
  constructor(
    readonly options: { value: string; label: string; textContent: string; selected: boolean }[],
    readonly multiple = false,
  ) {}
  dispatchEvent(event: Event): boolean {
    this.events.push(event.type);
    return true;
  }
}

describe("R3-3 select --index picks the option at that position even when values repeat", () => {
  test("index 1 of two options that share a value selects the second option and fires input and change", async () => {
    const { ctx } = rig();
    const select = new FakeSelectElement([
      { value: "same", label: "First", textContent: "First", selected: true },
      { value: "same", label: "Second", textContent: "Second", selected: false },
      { value: "other", label: "Third", textContent: "Third", selected: false },
    ]);
    const globals = globalThis as unknown as Record<string, unknown>;
    globals["HTMLSelectElement"] = FakeSelectElement;
    globals["ardiaBrowse"] = {
      comboKind: (el: FakeSelectElement) => (el.tagName === "SELECT" ? "select" : null),
      selectOptions: (el: FakeSelectElement, values: string[]) => {
        const picked = values.map((value) => el.options.find((option) => option.value === value));
        for (const option of el.options) option.selected = picked.includes(option);
        el.dispatchEvent(new Event("input"));
        el.dispatchEvent(new Event("change"));
        return picked.map((option) => option?.value);
      },
    };
    const element = new Element("F", "OBJ-select", 50, "select");
    const fakePage = {
      targetId: "TARGET",
      focusElement: async () => {},
      call: async (declaration: string, args: unknown[]) => {
        const given = args.map((arg) => (arg === element ? select : arg));
        try {
          return (0, eval)(`(${declaration})`)(...given);
        } catch (error) {
          throw new BrowseError(String(error));
        }
      },
    } as unknown as Page;
    const spies = [
      spyOn(findAct, "resolveWithin").mockImplementation(async () => [fakePage, element]),
      spyOn(dialogs, "refuseIfDialogFor").mockImplementation(async () => {}),
      spyOn(drift, "guardDrift").mockImplementation(async () => {}),
      spyOn(pointer, "waitEnabled").mockImplementation(async () => {}),
      spyOn(observeModule, "observe").mockImplementation((async (_ctx: Ctx, _page: Page, run: () => Promise<unknown>) => [await run(), null]) as typeof observeModule.observe),
    ];
    try {
      await commandsIndex.dispatch(new Ctx(ctx.state, ctx.options, ctx.cwd, ctx.env, null, "select"), "select", ["#size", "--index", "1", "--within", "@e7"]);
      expect(select.options.map((option) => option.selected)).toEqual([false, true, false]);
      expect(select.events).toEqual(["input", "change"]);
      await expect(commandsIndex.dispatch(ctx, "select", ["#size", "M", "--index", "1"])).rejects.toThrow("not both");
    } finally {
      for (const spy of spies) spy.mockRestore();
      delete globals["HTMLSelectElement"];
      delete globals["ardiaBrowse"];
    }
  });
});

describe("R2 P2-4 select --index checks every index after focus and before changing the control", () => {
  function indexRig(onFocus: (select: FakeSelectElement) => void) {
    const select = new FakeSelectElement(
      [
        { value: "s", label: "Small", textContent: "Small", selected: true },
        { value: "", label: "Medium", textContent: " Medium ", selected: false },
        { value: "l", label: "Large", textContent: "Large", selected: false },
      ],
      true,
    );
    const globals = globalThis as unknown as Record<string, unknown>;
    globals["HTMLSelectElement"] = FakeSelectElement;
    const element = new Element("F", "OBJ-select", 50, "select");
    const fakePage = {
      targetId: "TARGET",
      focusElement: async () => onFocus(select),
      call: async (declaration: string, args: unknown[]) => {
        const given = args.map((arg) => (arg === element ? select : arg));
        try {
          return (0, eval)(`(${declaration})`)(...given);
        } catch (error) {
          throw new BrowseError(String(error));
        }
      },
    } as unknown as Page;
    const spies = [
      spyOn(findAct, "resolveWithin").mockImplementation(async () => [fakePage, element]),
      spyOn(dialogs, "refuseIfDialogFor").mockImplementation(async () => {}),
      spyOn(drift, "guardDrift").mockImplementation(async () => {}),
      spyOn(pointer, "waitEnabled").mockImplementation(async () => {}),
      spyOn(observeModule, "observe").mockImplementation((async (_ctx: Ctx, _page: Page, run: () => Promise<unknown>) => [await run(), null]) as typeof observeModule.observe),
    ];
    const restore = () => {
      for (const spy of spies) spy.mockRestore();
      delete globals["HTMLSelectElement"];
    };
    return { select, restore };
  }

  test("a focus handler that removes options makes an index fail with nothing changed and no input or change events", async () => {
    const { ctx } = rig();
    const { select, restore } = indexRig((fake) => {
      fake.options.splice(2);
    });
    try {
      await expect(commandsIndex.dispatch(new Ctx(ctx.state, ctx.options, ctx.cwd, ctx.env, null, "select"), "select", ["#size", "--index", "1,2", "--within", "@e7"])).rejects.toThrow("no option at index 2");
      expect(select.options.map((option) => option.selected)).toEqual([true, false]);
      expect(select.events).toEqual([]);
    } finally {
      restore();
    }
  });

  test("the result reports the options actually selected after focus", async () => {
    const { ctx } = rig();
    const { select, restore } = indexRig((fake) => {
      fake.options.splice(0, 0, { value: "xs", label: "Extra small", textContent: "Extra small", selected: false });
    });
    try {
      const result = await commandsIndex.dispatch(new Ctx(ctx.state, ctx.options, ctx.cwd, ctx.env, null, "select"), "select", ["#size", "--index", "0,2", "--within", "@e7"]);
      expect((result.data as Record<string, unknown>)["selected"]).toEqual(["xs", "Medium"]);
      expect(select.options.map((option) => option.selected)).toEqual([true, false, true, false]);
      expect(select.events).toEqual(["input", "change"]);
    } finally {
      restore();
    }
  });

  test("a focus handler that swaps the select for a clone fails with the detached one untouched and no events", async () => {
    const { ctx } = rig();
    const { select, restore } = indexRig((fake) => {
      fake.isConnected = false;
    });
    try {
      await expect(commandsIndex.dispatch(new Ctx(ctx.state, ctx.options, ctx.cwd, ctx.env, null, "select"), "select", ["#size", "--index", "2", "--within", "@e7"])).rejects.toThrow("nothing was selected");
      expect(select.options.map((option) => option.selected)).toEqual([true, false, false]);
      expect(select.events).toEqual([]);
    } finally {
      restore();
    }
  });
});

describe("R3-4 a hash route found through --links is reported as needing the browser", () => {
  test("a discovered #/ or #! link opens no tab, fetches nothing, and fails instead of returning the base page", async () => {
    const http: string[] = [];
    const tabs: string[] = [];
    readers.readHttpOne = async (url) => {
      http.push(url);
      return { url, finalUrl: url, source: "http", title: "Home", text: LONG };
    };
    readers.readIn = async (_page, url) => {
      tabs.push(url);
      return { url, finalUrl: url, source: "browser", title: "Inbox", text: LONG };
    };
    const listing = "http://93.184.216.34/list";
    const routes = ["http://93.184.216.34/#/inbox", "http://93.184.216.34/#!inbox"];
    const out = await readAuto(routes, 5, {}, new Map(routes.map((url) => [url, listing])));
    expect(http).toEqual([]);
    expect(tabs).toEqual([]);
    for (const record of out) {
      expect(record["text"]).toBeUndefined();
      expect(String(record["error"])).toContain("hash route");
      expect(String(record["error"])).toContain(AUTO_HTTP_ONLY);
    }
    expect(resultFor(out, {}, {}).failed).toBe(true);
  });
});

describe("R3-5 an HTTP charset that doesn't fit the bytes falls back instead of passing or throwing", () => {
  test("UTF-8 bytes labelled windows-1252 and an unknown charset both end as http_incomplete; real windows-1252 still decodes", async () => {
    const tail = ` ${"menu ".repeat(40)}</p></main></body></html>`;
    const pages: Record<string, [Buffer, string]> = {
      "/mislabeled": [Buffer.from(`<html><head><title>Menu</title></head><body><main><p>Café${tail}`, "utf8"), "text/html; charset=windows-1252"],
      "/bogus": [Buffer.from(`<html><head><title>Menu</title></head><body><main><p>Cafe${tail}`, "utf8"), "text/html; charset=bogus-999"],
      "/latin": [Buffer.concat([Buffer.from("<html><head><title>Menu</title></head><body><main><p>caf"), Buffer.from([0xe9]), Buffer.from(tail)]), "text/html; charset=windows-1252"],
    };
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const page = pages[new URL(req.url).pathname];
        return page ? new Response(page[0], { headers: { "content-type": page[1] } }) : new Response("nope", { status: 404 });
      },
    });
    try {
      const base = `http://127.0.0.1:${server.port}`;
      for (const path of ["/mislabeled", "/bogus"]) {
        const failed = await fetchRun(`${base}${path}`, { speculative: true, http: true }, {}).catch((error: unknown) => error);
        expect(failed).toBeInstanceOf(BrowseError);
        expect((failed as BrowseError).code).toBe("http_incomplete");
        const record = await origReadHttpOne(`${base}${path}`, { speculative: true, http: true });
        expect(record["text"]).toBeUndefined();
        expect(needsBrowserShell(record, `${base}${path}`)).toBe(true);
      }
      const latin = await fetchRun(`${base}/latin`, { speculative: true, http: true }, {});
      expect(String((latin.data as Record<string, unknown>)["content"])).toContain("café");
    } finally {
      server.stop(true);
    }
  });
});

describe("R3-6 releasing shared instant motion forgets the reduced-motion override", () => {
  test("after both sessions release, restoring the first session's tab sends no prefers-reduced-motion: reduce", async () => {
    const { a, b } = sharedSessions();
    const pageA = await a.page("TARGET");
    const pageB = await b.page("TARGET");
    await setInstantMotion(a, pageA, true);
    await setInstantMotion(b, pageB, true);
    expect(await setInstantMotion(a, pageA, false)).toEqual({ active: true });
    expect(await setInstantMotion(b, pageB, false)).toEqual({ active: false });
    expect(JSON.stringify(pageA.overrides.get("Emulation.setEmulatedMedia") ?? null)).not.toContain("reduce");
    const sentA = (a.browser as unknown as FakeBrowser).sent;
    const before = sentA.length;
    await pageA.restoreSetup();
    const media = sentA.slice(before).filter((entry) => entry.method === "Emulation.setEmulatedMedia");
    expect(JSON.stringify(media)).not.toContain("reduce");
  });
});

describe("R3-7 screenshot bytes need each format's whole signature", () => {
  test("PNG needs all 8 signature bytes, JPEG 3 and WebP 12", () => {
    expect(imageFormat(PNG)).toBe("png");
    expect(imageFormat(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0x00, 0x00]))).toBeNull();
    expect(imageFormat(Buffer.from([0x89, 0x50, 0x4e, 0x47]))).toBeNull();
    expect(imageFormat(Buffer.from([0xff, 0xd8, 0xff]))).toBe("jpeg");
    expect(imageFormat(Buffer.from([0xff, 0xd8]))).toBeNull();
    expect(imageFormat(WEBP)).toBe("webp");
    expect(imageFormat(WEBP.subarray(0, 11))).toBeNull();
    expect(imageFormat(Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WAVE")]))).toBeNull();
  });

  test("a capture whose PNG signature stops after 4 bytes is refused", async () => {
    const { ctx } = rig((method) => (method === "Page.captureScreenshot" ? { data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02, 0x03, 0x04]).toString("base64") } : undefined));
    await expect(cmdScreenshot(ctx, ["cut.png"])).rejects.toThrow("aren't an image");
    expect(fs.existsSync(ctx.path("cut.png"))).toBe(false);
  });
});

describe("R-C arrival never stores old rows under a document that committed while it was reading the page", () => {
  async function arriveWithCommit(during: "rows" | "links" | "title", loaderAfter: string): Promise<{ committed: boolean; saved: View | undefined; report: unknown; titleReads: number }> {
    const names: Record<number, string> = { 10: "Home", 11: "Docs" };
    const tree = [
      { nodeId: "root", role: { value: "RootWebArea" }, childIds: ["nav", "main"], backendDOMNodeId: 1 },
      { nodeId: "nav", parentId: "root", role: { value: "navigation" }, childIds: ["h1", "h2"], backendDOMNodeId: 2 },
      { nodeId: "h1", parentId: "nav", role: { value: "link" }, name: { value: "Home" }, childIds: [], backendDOMNodeId: 10 },
      { nodeId: "h2", parentId: "nav", role: { value: "link" }, name: { value: "Docs" }, childIds: [], backendDOMNodeId: 11 },
      { nodeId: "main", parentId: "root", role: { value: "main" }, childIds: ["b"], backendDOMNodeId: 4 },
      { nodeId: "b", parentId: "main", role: { value: "button" }, name: { value: "Old buy" }, childIds: [], backendDOMNodeId: 14 },
    ];
    let page: Page | null = null;
    let committed = false;
    let titleReads = 0;
    const commit = () => {
      if (page === null || committed) return;
      committed = true;
      const current = page.frames.get("main")!;
      page.frames.set("main", { ...current, url: "https://shop.example/new", loader: loaderAfter });
      page.url = "https://shop.example/new";
      page.framesChanged();
    };
    const { ctx } = rig((method, params) => {
      if (method === "Page.getFrameTree") {
        const [url, loaderId] = committed ? ["https://shop.example/new", loaderAfter] : ["https://shop.example/old", "loader-old"];
        return { frameTree: { frame: { id: "main", url, securityOrigin: "https://shop.example", loaderId }, childFrames: [] } };
      }
      if (method === "Accessibility.getFullAXTree") {
        if (during === "rows") commit();
        return { nodes: tree };
      }
      if (method === "DOM.describeNode") return { node: { nodeName: "DIV" } };
      if (method === "DOM.resolveNode") return { object: { objectId: `obj-${String(params["backendNodeId"])}` } };
      if (method === "Runtime.callFunctionOn" || method === "Runtime.evaluate") {
        const declaration = String(params["functionDeclaration"] ?? params["expression"] ?? "");
        const args = (params["arguments"] as { objectId?: string }[] | undefined) ?? [];
        const backends = args.map((arg) => Number(String(arg?.objectId ?? "").replace("obj-", "")));
        if (declaration.includes("=> document.title")) {
          titleReads += 1;
          if (during === "title") commit();
          return { result: { value: "Old page" } };
        }
        if (method === "Runtime.evaluate") return undefined;
        if (declaration.includes("el.href || null") && during === "links") commit();
        if (declaration.includes("el.href") && declaration.includes("els.map")) return { result: { value: backends.map((backend) => (names[backend] !== undefined ? `https://shop.example/${names[backend]}` : null)) } };
        if (declaration.includes("el.href") && names[backends[0] as number] !== undefined) return { result: { value: `https://shop.example/${names[backends[0] as number]}` } };
        return { result: { value: null } };
      }
      return undefined;
    });
    page = await ctx.state.page();
    const report = await arrival(ctx, page, "about:blank", null);
    return { committed, saved: ctx.state.views.get(page.targetId) as View | undefined, report, titleReads };
  }

  for (const [during, loaderAfter, what] of [["links", "loader-new", "link destinations are"], ["rows", "loader-old", "rows are"], ["title", "loader-new", "title is"]] as const) {
    test(`a commit while the ${what} being read leaves no saved view and no report`, async () => {
      const got = await arriveWithCommit(during, loaderAfter);
      expect(got.committed).toBe(true);
      if (during === "title") expect(got.titleReads).toBe(1);
      expect(got.saved).toBeUndefined();
      expect(got.report).toBeNull();
    });
  }

  function childFrameRig(commit: "cached" | "invalidated" | "session" | "text-session" | "text-oop" | "none") {
    let page: Page | null = null;
    let childLoader = "child-old";
    let textCommitted = false;
    let titleReads = 0;
    const mainTree = [
      { nodeId: "root", role: { value: "RootWebArea" }, childIds: ["main"], backendDOMNodeId: 1 },
      { nodeId: "main", parentId: "root", role: { value: "main" }, childIds: ["b", "frame"], backendDOMNodeId: 4 },
      { nodeId: "b", parentId: "main", role: { value: "button" }, name: { value: "Top buy" }, childIds: [], backendDOMNodeId: 14 },
      { nodeId: "frame", parentId: "main", role: { value: "Iframe" }, childIds: [], backendDOMNodeId: 15 },
    ];
    const childTree = [
      { nodeId: "croot", role: { value: "RootWebArea" }, childIds: ["cb"], backendDOMNodeId: 101 },
      { nodeId: "cb", parentId: "croot", role: { value: "button" }, name: { value: "Pay now" }, childIds: [], backendDOMNodeId: 102 },
    ];
    const { ctx } = rig((method, params) => {
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "main", url: "https://shop.example/a", securityOrigin: "https://shop.example", loaderId: "loader-main" },
            childFrames: [{ frame: { id: "child", parentId: "main", url: "https://shop.example/pay", securityOrigin: "https://shop.example", loaderId: childLoader, name: "" } }],
          },
        };
      }
      if (method === "Accessibility.getFullAXTree") return { nodes: params["frameId"] === "child" ? childTree : mainTree };
      if (method === "DOM.describeNode") return params["backendNodeId"] === 15 ? { node: { nodeName: "IFRAME", frameId: "child" } } : { node: { nodeName: "DIV" } };
      if (method === "DOM.resolveNode") return { object: { objectId: `obj-${String(params["backendNodeId"])}` } };
      if (method === "Runtime.callFunctionOn" || method === "Runtime.evaluate") {
        const declaration = String(params["functionDeclaration"] ?? params["expression"] ?? "");
        if (declaration.includes("(budget, ...anchors) =>") && commit === "text-session") {
          page!.sessionId = "SESSION-SWAPPED";
          return { result: { value: { text: "Pay now on the new page", kinds: [], names: [], more: false, where: "" } } };
        }
        if (declaration.includes("(budget, ...anchors) =>") && commit === "text-oop") {
          if (!textCommitted) {
            textCommitted = true;
            childLoader = "child-new";
            page!.framesChanged();
          }
          return { result: { value: { text: "Pay now", kinds: [], names: [], more: false, where: "" } } };
        }
        if (declaration.includes("=> document.title")) {
          titleReads += 1;
          if (commit === "session") page!.sessionId = "SESSION-SWAPPED";
          else if (commit === "cached" || commit === "invalidated") {
            childLoader = "child-new";
            if (commit === "cached") {
              const current = page!.frames.get("child")!;
              page!.frames.set("child", { ...current, loader: "child-new" });
            }
            page!.framesChanged();
          }
          return { result: { value: "Shop" } };
        }
        if (method === "Runtime.evaluate") return undefined;
        return { result: { value: null } };
      }
      return undefined;
    });
    return {
      ctx,
      titleReads: () => titleReads,
      bind: async () => {
        page = await ctx.state.page();
        return page;
      },
    };
  }

  test("an out-of-process child navigation during the text read is caught by a settled refresh, and the rejected arrival leaves ref state and the flow hint untouched", async () => {
    const { ctx, bind } = childFrameRig("text-oop");
    const page = await bind();
    let hintsTaken = 0;
    const arrivalNotes = observeModule.observeHooks.arrivalNotes;
    observeModule.observeHooks.arrivalNotes = () => {
      hintsTaken += 1;
      return "# saved flows for shop.example";
    };
    const refState = () => ({
      issued: ctx.state.issuedRefs,
      keys: [...ctx.state.refKeys.keys()],
      refs: [...ctx.state.refs.keys()],
      ordinals: [...ctx.state.frameOrdinals.entries()],
      tabs: [...ctx.state.framesPerTab.entries()],
    });
    try {
      const before = refState();
      const rejected = await arrival(ctx, page, "about:blank", null);
      expect(rejected).toBeNull();
      expect(ctx.state.views.get(page.targetId)).toBeUndefined();
      expect(hintsTaken).toBe(0);
      expect(refState()).toEqual(before);
      expect(page.frames.get("child")?.loader).toBe("child-new");
      const accepted = await arrival(ctx, page, "about:blank", null);
      expect(accepted).not.toBeNull();
      expect(accepted!.notes).toBe("# saved flows for shop.example");
      expect(hintsTaken).toBe(1);
      const shown = accepted!.added.map((row) => row.ref);
      expect(shown.every((ref) => ctx.state.refs.has(ref))).toBe(true);
      expect(shown.length).toBeGreaterThan(0);
    } finally {
      observeModule.observeHooks.arrivalNotes = arrivalNotes;
    }
  });

  test("a child the snapshot skipped but the text reader read, navigating during the text read, rejects the arrival with nothing published", async () => {
    let page: Page | null = null;
    let childLoader = "child-old";
    const textReads: string[] = [];
    const mainTree = [
      { nodeId: "root", role: { value: "RootWebArea" }, childIds: ["main"], backendDOMNodeId: 1 },
      { nodeId: "main", parentId: "root", role: { value: "main" }, childIds: ["b", "frame"], backendDOMNodeId: 4 },
      { nodeId: "b", parentId: "main", role: { value: "button" }, name: { value: "Top buy" }, childIds: [], backendDOMNodeId: 14 },
      { nodeId: "frame", parentId: "main", role: { value: "Iframe" }, childIds: [], backendDOMNodeId: 15 },
    ];
    const { ctx } = rig((method, params) => {
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "main", url: "https://shop.example/a", securityOrigin: "https://shop.example", loaderId: "loader-main" },
            childFrames: [{ frame: { id: "child", parentId: "main", url: "https://pay.example/embed", securityOrigin: "https://pay.example", loaderId: childLoader, name: "" } }],
          },
        };
      }
      if (method === "Accessibility.getFullAXTree") return { nodes: mainTree };
      if (method === "DOM.describeNode") return params["backendNodeId"] === 900 ? { node: { nodeName: "IFRAME", frameId: "child" } } : { node: { nodeName: "DIV" } };
      if (method === "DOM.resolveNode") return { object: { objectId: `obj-${String(params["backendNodeId"])}` } };
      if (method === "Runtime.callFunctionOn" || method === "Runtime.evaluate") {
        const declaration = String(params["functionDeclaration"] ?? params["expression"] ?? "");
        const args = (params["arguments"] as { value?: unknown }[] | undefined) ?? [];
        if (declaration.includes("(budget, ...anchors) =>")) {
          textReads.push(String(params["executionContextId"] ?? params["sessionId"] ?? ""));
          if (textReads.length === 1) return { result: { value: { text: "Checkout\n\x010\x01", kinds: ["frame"], names: ["Pay"], more: false, where: "" } } };
          childLoader = "child-new";
          page!.framesChanged();
          return { result: { value: { text: "Card number", kinds: [], names: [], more: false, where: "" } } };
        }
        if (declaration.includes("ardiaBrowseBackends") && args[0]?.value === "ardiaBrowseTextEls") return { result: { value: [900] } };
        if (declaration.includes("=> document.title")) return { result: { value: "Shop" } };
        if (method === "Runtime.evaluate") return undefined;
        return { result: { value: null } };
      }
      return undefined;
    });
    page = await ctx.state.page();
    const batch = observeModule.beginBatch(ctx.state);
    try {
      const report = await arrival(ctx, page, "about:blank", null);
      expect(textReads.length).toBe(2);
      expect(report).toBeNull();
      expect(ctx.state.views.get(page.targetId)).toBeUndefined();
      expect([...ctx.state.refs.values()]).toEqual([]);
      expect(batch.current).toBeNull();
      expect(page.frames.get("child")?.loader).toBe("child-new");
    } finally {
      await observeModule.endBatch(ctx.state, batch);
    }
  });

  test("a rejected journal that allocated two child-frame ordinals in a fresh tab leaves no tab counter behind", async () => {
    const { ctx } = rig();
    const page = await ctx.state.page();
    const tab = JSON.stringify([ctx.state.instance, page.targetId]);
    expect(ctx.state.framesPerTab.has(tab)).toBe(false);
    const journal = ctx.state.beginRefJournal(page);
    ctx.state.refForNode(page, "child-a", 5);
    ctx.state.refForNode(page, "child-b", 6);
    expect(ctx.state.framesPerTab.get(tab)).toBe(2);
    ctx.state.endRefJournal(journal, false);
    expect(ctx.state.framesPerTab.has(tab)).toBe(false);
    expect(ctx.state.frameOrdinals.size).toBe(0);
  });

  test("a rejected arrival's journal undoes inline image and frame refs from the text read, restoring an overwritten one, and a kept journal leaves them", async () => {
    const { ctx } = rig();
    const page = await ctx.state.page();
    const existing = ctx.state.addRef(page, new Element(page.mainFrame as string, "", 77, "text"), "button", "Kept");
    const before = { issued: ctx.state.issuedRefs, refs: new Map(ctx.state.refs), keys: [...ctx.state.refKeys.keys()] };
    const journal = ctx.state.beginRefJournal(page);
    ctx.state.addRef(page, new Element(page.mainFrame as string, "", 78, "text"), "image", "Logo");
    ctx.state.addRef(page, new Element(page.mainFrame as string, "", 77, "text"), "Iframe", "Pay");
    expect(ctx.state.refs.get(existing)?.role).toBe("Iframe");
    ctx.state.endRefJournal(journal, false);
    expect(ctx.state.issuedRefs).toBe(before.issued);
    expect([...ctx.state.refKeys.keys()]).toEqual(before.keys);
    expect(ctx.state.refs).toEqual(before.refs);
    const kept = ctx.state.beginRefJournal(page);
    const logo = ctx.state.addRef(page, new Element(page.mainFrame as string, "", 78, "text"), "image", "Logo");
    ctx.state.endRefJournal(kept, true);
    expect(ctx.state.refs.get(logo)?.role).toBe("image");
  });

  test("a session swap while the arrival text is read publishes no view, no refs, no batch state and no report", async () => {
    const { ctx, bind } = childFrameRig("text-session");
    const page = await bind();
    const batch = observeModule.beginBatch(ctx.state);
    try {
      const report = await arrival(ctx, page, "about:blank", null);
      expect(page.session).toBe("SESSION-SWAPPED");
      expect(ctx.state.views.get(page.targetId)).toBeUndefined();
      expect([...ctx.state.refs.values()]).toEqual([]);
      expect(batch.current).toBeNull();
      expect(report).toBeNull();
    } finally {
      await observeModule.endBatch(ctx.state, batch);
    }
  });

  test("a top-level session swap during the title lookup, with every loader unchanged, leaves no saved view, no report and no refs", async () => {
    const { ctx, titleReads, bind } = childFrameRig("session");
    const page = await bind();
    const report = await arrival(ctx, page, "about:blank", null);
    expect(titleReads()).toBe(1);
    expect(page.session).toBe("SESSION-SWAPPED");
    expect(ctx.state.views.get(page.targetId)).toBeUndefined();
    expect(report).toBeNull();
    expect([...ctx.state.refs.values()]).toEqual([]);
  });

  for (const [commit, what] of [["cached", "updates the cached loader"], ["invalidated", "only invalidates the frame cache, as an out-of-process child does"]] as const) {
    test(`a child frame that commits a new document during the title lookup and ${what} leaves no saved view, no report and no refs`, async () => {
      const { ctx, titleReads, bind } = childFrameRig(commit);
      const page = await bind();
      const report = await arrival(ctx, page, "about:blank", null);
      expect(titleReads()).toBe(1);
      expect(ctx.state.views.get(page.targetId)).toBeUndefined();
      expect(report).toBeNull();
      expect([...ctx.state.refs.values()].filter((ref) => ref.frame === "child")).toEqual([]);
    });
  }

  for (const failure of ["exception", "lost"] as const) {
    test(`a single chrome link whose destination can't be read ${failure === "exception" ? "keeps the arrival report with the link shown" : "still propagates a lost connection"}`, async () => {
      const tree = [
        { nodeId: "root", role: { value: "RootWebArea" }, childIds: ["nav", "main"], backendDOMNodeId: 1 },
        { nodeId: "nav", parentId: "root", role: { value: "navigation" }, childIds: ["h1"], backendDOMNodeId: 2 },
        { nodeId: "h1", parentId: "nav", role: { value: "link" }, name: { value: "Home" }, childIds: [], backendDOMNodeId: 10 },
        { nodeId: "main", parentId: "root", role: { value: "main" }, childIds: ["b"], backendDOMNodeId: 4 },
        { nodeId: "b", parentId: "main", role: { value: "button" }, name: { value: "Buy" }, childIds: [], backendDOMNodeId: 14 },
      ];
      const { ctx } = rig((method, params) => {
        if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main", url: "https://shop.example/a", securityOrigin: "https://shop.example", loaderId: "loader-a" }, childFrames: [] } };
        if (method === "Accessibility.getFullAXTree") return { nodes: tree };
        if (method === "DOM.describeNode") return { node: { nodeName: "DIV" } };
        if (method === "DOM.resolveNode") return { object: { objectId: `obj-${String(params["backendNodeId"])}` } };
        if (method === "Runtime.callFunctionOn") {
          if (String(params["functionDeclaration"]).includes("el.href || null")) {
            return failure === "exception" ? new BrowseError("the link's destination couldn't be read") : new ConnectionLost("the browser connection dropped");
          }
          return { result: { value: null } };
        }
        return undefined;
      });
      const page = await ctx.state.page();
      if (failure === "lost") {
        await expect(arrival(ctx, page, "about:blank", null)).rejects.toBeInstanceOf(ConnectionLost);
        return;
      }
      const report = await arrival(ctx, page, "about:blank", null);
      expect(report).not.toBeNull();
      expect(report!.added.map((row) => row.name)).toContain("Home");
      expect((ctx.state.views.get(page.targetId) as View | undefined)?.url).toBe("https://shop.example/a");
    });
  }

  test("the view, the refs and the batch state are committed with no await between them", async () => {
    const { ctx, bind } = childFrameRig("none");
    const page = await bind();
    const batch = observeModule.beginBatch(ctx.state);
    let refsPublished = false;
    const setRefs = ctx.state.setRefs.bind(ctx.state);
    ctx.state.setRefs = (...args: Parameters<typeof setRefs>) => {
      refsPublished = true;
      return setRefs(...args);
    };
    const seenAfterView: { refs: boolean; batch: boolean }[] = [];
    const views = ctx.state.views;
    const set = views.set.bind(views);
    views.set = (key: string, value: unknown) => {
      queueMicrotask(() => seenAfterView.push({ refs: refsPublished, batch: batch.current?.view === value }));
      return set(key, value as never);
    };
    try {
      const report = await arrival(ctx, page, "about:blank", null);
      expect(report).not.toBeNull();
      expect(seenAfterView).toEqual([{ refs: true, batch: true }]);
      expect([...ctx.state.refs.values()].some((ref) => ref.frame === "child")).toBe(true);
    } finally {
      await observeModule.endBatch(ctx.state, batch);
    }
  });
});

describe("R5-1 collectLinks checks the source document against a settled frame tree on both sides of the read", () => {
  function linkRig(during: "navigate" | "unsettle" | "stay" | "drop-frame") {
    let url = "https://public.example/list";
    let loaderId = "L1";
    let unsettled = false;
    let child = true;
    let page: Page | null = null;
    const { ctx } = rig((method, params) => {
      if (method === "Page.getFrameTree") {
        if (unsettled) page?.framesChanged();
        const childFrames = during === "drop-frame" && child ? [{ frame: { id: "picked", parentId: "main", url: "https://public.example/embed", securityOrigin: "https://public.example", loaderId: "LF", name: "" } }] : [];
        return { frameTree: { frame: { id: "main", url, securityOrigin: new URL(url).origin, loaderId }, childFrames } };
      }
      if (method === "Runtime.callFunctionOn" || method === "Runtime.evaluate") {
        const declaration = String(params["functionDeclaration"] ?? params["expression"] ?? "");
        if (declaration.includes('querySelectorAll("a[href]")')) {
          if (during === "navigate") {
            url = "https://public.example/other";
            loaderId = "L2";
          }
          if (during === "unsettle") unsettled = true;
          if (during === "drop-frame") child = false;
          return { result: { value: ["https://public.example/a"] } };
        }
      }
      return undefined;
    });
    return {
      ctx,
      bind: async () => {
        page = await ctx.state.page();
        return page;
      },
    };
  }

  test("a picked frame that vanishes while the links are being read fails with page_navigated, and one gone before the read keeps frame_gone", async () => {
    const { ctx, bind } = linkRig("stay");
    const page = await bind();
    await page.refreshFrames(true);
    page.frames.set("picked", { id: "picked", url: "https://public.example/embed", loader: "LF", parent: "main", name: "", origin: "https://public.example" });
    ctx.state.frames.set(page.targetId, "picked");
    const settled = spyOn(page, "settledFrames").mockImplementation(async () => page.frames);
    const call = spyOn(page, "call").mockImplementation(async () => {
      page.frames.delete("picked");
      throw new BrowseError("That frame is gone. Run `ardia browse frame main` or snapshot again", null, "frame_gone");
    });
    try {
      const during = await collectLinks(ctx, "*").catch((caught: unknown) => caught);
      expect(during).toBeInstanceOf(BrowseError);
      expect((during as BrowseError).code).toBe("page_navigated");
      const before = await collectLinks(ctx, "*").catch((caught: unknown) => caught);
      expect(before).toBeInstanceOf(BrowseError);
      expect((before as BrowseError).code).toBe("frame_gone");
      expect(call).toHaveBeenCalledTimes(1);
    } finally {
      call.mockRestore();
      settled.mockRestore();
    }
  });

  test("a frame picked with `frame` that is gone after the read fails with page_navigated, not frame_gone", async () => {
    const { ctx, bind } = linkRig("drop-frame");
    const page = await bind();
    await page.refreshFrames(true);
    ctx.state.frames.set(page.targetId, "picked");
    const error = await collectLinks(ctx, "*").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BrowseError);
    expect((error as BrowseError).code).toBe("page_navigated");
  });

  test("a navigation that keeps the frame id but changes its loader and URL during the read fails with page_navigated", async () => {
    const { ctx, bind } = linkRig("navigate");
    await bind();
    const error = await collectLinks(ctx, "*").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BrowseError);
    expect((error as BrowseError).code).toBe("page_navigated");
  });

  test("a frame tree that never settles after the read fails with page_navigated instead of trusting the cache", async () => {
    const { ctx, bind } = linkRig("unsettle");
    await bind();
    const error = await collectLinks(ctx, "*").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BrowseError);
    expect((error as BrowseError).code).toBe("page_navigated");
  });

  test("a page that stays put returns its links", async () => {
    const { ctx, bind } = linkRig("stay");
    await bind();
    const got = await collectLinks(ctx, "*");
    expect(got[0]).toBe("https://public.example/list");
    expect(got[1]).toEqual(["https://public.example/a"]);
  });
});

describe("R3-8 the first page saves its chrome link destinations so the next arrival folds them", () => {
  async function arriveTwice(axUrls: boolean): Promise<{ firstReads: number; chromePrefix: number | undefined }> {
    let frameUrl = "https://shop.example/item-a";
    let loader = "loader-1";
    const names: Record<number, string> = { 10: "Home", 11: "Docs", 12: "Pricing" };
    const link = (nodeId: string, backend: number) => ({
      nodeId,
      parentId: "nav",
      role: { value: "link" },
      name: { value: names[backend] },
      childIds: [],
      backendDOMNodeId: backend,
      ...(axUrls ? { properties: [{ name: "url", value: { type: "string", value: `https://shop.example/${names[backend]}` } }] } : {}),
    });
    const tree = [
      { nodeId: "root", role: { value: "RootWebArea" }, childIds: ["nav", "main"], backendDOMNodeId: 1 },
      { nodeId: "nav", parentId: "root", role: { value: "navigation" }, childIds: ["h1", "h2", "h3"], backendDOMNodeId: 2 },
      link("h1", 10),
      link("h2", 11),
      link("h3", 12),
      { nodeId: "main", parentId: "root", role: { value: "main" }, childIds: ["b"], backendDOMNodeId: 4 },
      { nodeId: "b", parentId: "main", role: { value: "button" }, name: { value: "Buy" }, childIds: [], backendDOMNodeId: 14 },
    ];
    let reads = 0;
    const { ctx } = rig((method, params) => {
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main", url: frameUrl, securityOrigin: "https://shop.example", loaderId: loader }, childFrames: [] } };
      if (method === "Accessibility.getFullAXTree") return { nodes: tree };
      if (method === "DOM.describeNode") return { node: { nodeName: "DIV" } };
      if (method === "DOM.resolveNode") return { object: { objectId: `obj-${String(params["backendNodeId"])}` } };
      if (method === "Runtime.callFunctionOn") {
        const args = (params["arguments"] as { objectId?: string }[] | undefined) ?? [];
        const backends = args.map((arg) => Number(String(arg?.objectId ?? "").replace("obj-", "")));
        const declaration = String(params["functionDeclaration"]);
        if (declaration.includes("el.href") && declaration.includes("els.map")) {
          return { result: { value: backends.map((backend) => (names[backend] !== undefined ? ((reads += 1), `https://shop.example/${names[backend]}`) : null)) } };
        }
        if (declaration.includes("el.href") && names[backends[0] as number] !== undefined) {
          reads += 1;
          return { result: { value: `https://shop.example/${names[backends[0] as number]}` } };
        }
        return { result: { value: null } };
      }
      return undefined;
    });
    const page = await ctx.state.page();
    await arrival(ctx, page, "about:blank", null);
    const firstReads = reads;
    const saved = ctx.state.views.get(page.targetId) as View;
    expect(saved.url).toBe("https://shop.example/item-a");
    frameUrl = "https://shop.example/item-b";
    loader = "loader-2";
    page.framesChanged();
    const second = await arrival(ctx, page, saved.url, saved);
    return { firstReads, chromePrefix: second?.chromePrefix };
  }

  test("the second same-site page folds unchanged header links, read from the page when the tree has no url", async () => {
    expect(await arriveTwice(false)).toEqual({ firstReads: 3, chromePrefix: 3 });
  });

  test("links whose url the accessibility tree already gives fold with no extra page reads", async () => {
    expect(await arriveTwice(true)).toEqual({ firstReads: 0, chromePrefix: 3 });
  });
});
