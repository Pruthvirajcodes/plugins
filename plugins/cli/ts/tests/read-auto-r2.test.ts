import "./libc-loaded.ts";
import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { untilCancelled } from "../src/browse/cdp/cancel.ts";
import type { Ctx } from "../src/browse/commands/ctx.ts";
import { cmdRead } from "../src/browse/commands/read-page.ts";
import { BrowseError, CdpTimeout, OutcomeUnknown, Usage } from "../src/browse/daemon-errors.ts";
import { renderPlain, Result } from "../src/browse/daemon/render.ts";
import { READPAGES_EXTRACT, READPAGES_SETTLE_PROBE } from "../src/browse/js/index.ts";
import { hopGuard, type Pinned, type PinnedInit } from "../src/browse/read/netguard.ts";
import * as pages from "../src/browse/read/pages.ts";
import { AUTO_NEEDS_BROWSER, type LinkSource, type PageRecord, readAuto, readers } from "../src/browse/read/pages.ts";
import * as pdftext from "../src/browse/read/pdftext.ts";
import { htmlLinks } from "../src/browse/read/readurl.ts";
import { LOADER, MAIN } from "./m3/core-helpers.ts";
import type { Page } from "../src/browse/state/page.ts";
import { State } from "../src/browse/state/state.ts";
import { monotonic } from "../src/browse/state/wait.ts";
import { cleanup, rig } from "./m3/capture-helpers.ts";

const origReadIn = readers.readIn;
const origReadHttpOne = readers.readHttpOne;
const origMakePage = readers.makePage;
const origLinksIn = readers.linksIn;
const origOsascript = pdftext.tools.osascript;
const origRequest = http.request;
const servers: { stop: (force?: boolean) => void }[] = [];
const temps: string[] = [];

afterEach(() => {
  readers.readIn = origReadIn;
  readers.readHttpOne = origReadHttpOne;
  readers.makePage = origMakePage;
  readers.linksIn = origLinksIn;
  pdftext.tools.osascript = origOsascript;
  http.request = origRequest;
  cleanup();
});

afterAll(() => {
  for (const server of servers) server.stop(true);
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

function serve(handler: (request: Request, base: string) => Response | Promise<Response>): { base: string; hits: string[] } {
  const hits: string[] = [];
  let base = "";
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request) => {
      hits.push(new URL(request.url).pathname);
      return handler(request, base);
    },
  });
  base = `http://127.0.0.1:${server.port}`;
  servers.push(server);
  return { base, hits };
}

function scratch(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ardia-r2-")));
  temps.push(dir);
  return dir;
}

function noTabs(): string[] {
  const tabs: string[] = [];
  readers.readIn = async (_page, url) => {
    tabs.push(url);
    return untilCancelled(new Promise<PageRecord>(() => {}));
  };
  readers.linksIn = async (_page, listing) => {
    tabs.push(listing);
    return untilCancelled(new Promise<string[]>(() => {}));
  };
  return tabs;
}

function fakeReaderCtx(extra: Record<string, unknown> = {}): Ctx {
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
  state.connect = async () => fakeBrowser as never;
  readers.makePage = () => fakePage;
  return { state, options: extra, stdin: null } as unknown as Ctx;
}

const LONG = "Static documentation body that reads fine over HTTP. ".repeat(6);
const SHELL = `<html><head><title>App</title></head><body><div id="root"></div><noscript>Please enable JavaScript to run this app.</noscript></body></html>`;
const ARTICLE = `<html><head><title>Article</title></head><body><main><p>${"Readable article text for the HTTP reader. ".repeat(10)}</p></main></body></html>`;
const html = (body: string) => new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } });

describe("R3 P1-1 a guarded read never hands a page to the browser", () => {
  test("read --auto on a page that needs JavaScript reports auto_needs_browser and opens no tab", async () => {
    const site = serve(() => html(SHELL));
    const tabs = noTabs();
    const started = monotonic();
    const result = await pages.run(fakeReaderCtx(), { auto: true }, [`${site.base}/app`]);
    const record = (result.data as { pages: PageRecord[] }).pages[0] as PageRecord;
    expect(tabs).toEqual([]);
    expect(record["code"]).toBe(AUTO_NEEDS_BROWSER);
    expect(String(record["error"])).toContain("read it without --auto");
    expect(result.failed).toBe(true);
    expect(monotonic() - started).toBeLessThan(3);
  }, 10000);

  test("a named --links listing under --auto is fetched over pinned HTTP, never in a tab, and its private cross-host link is refused", async () => {
    const site = serve((request) => {
      const where = new URL(request.url).pathname;
      if (where === "/list") return html(`<html><body><a href="/a">A</a> <a href="http://10.0.0.5:9/internal">internal</a> <a href="/list">self</a></body></html>`);
      return html(ARTICLE);
    });
    const tabs = noTabs();
    const result = await pages.run(fakeReaderCtx(), { auto: true, links: "*" }, [`${site.base}/list`]);
    const records = (result.data as { pages: PageRecord[] }).pages;
    expect(tabs).toEqual([]);
    expect(records.map((record) => record["url"])).toEqual([`${site.base}/a`, "http://10.0.0.5:9/internal"]);
    expect(String(records[0]?.["text"])).toContain("Readable article text");
    expect(String(records[1]?.["error"])).toContain("private, local or link-local");
    expect(site.hits).toEqual(["/list", "/a"]);
  });

  test("a named private listing that redirects elsewhere on the private network is refused before the redirect is fetched", async () => {
    const site = serve((request, base) => {
      if (new URL(request.url).pathname === "/list") return new Response(null, { status: 302, headers: { location: `${base}/other` } });
      return html(`<html><body><a href="/secret">secret</a></body></html>`);
    });
    const tabs = noTabs();
    const error = await pages.run(fakeReaderCtx(), { auto: true, links: "*" }, [`${site.base}/list`]).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BrowseError);
    expect((error as BrowseError).text).toContain("private, local or link-local");
    expect(tabs).toEqual([]);
    expect(site.hits).toEqual(["/list"]);
  });

  test("links on a named private listing are pinned to the exact address the listing was fetched from", async () => {
    const site = serve(() => html(`<html><body><a href="/a">A</a></body></html>`));
    const sources = new Map<string, LinkSource>();
    const [, , picked] = await pages.collectLinksOverHttp([`${site.base}/list`], "*", 3, sources);
    expect(picked).toEqual([`${site.base}/a`]);
    expect(sources.get(`${site.base}/a`)).toEqual({ url: `${site.base}/list`, address: "127.0.0.1" });
  });
});

describe("R3 P1-2 read --auto never touches the browser's Fetch interception", () => {
  test("a page that needs the browser sends no Fetch, Target or Page command", async () => {
    const site = serve(() => html(SHELL));
    const { browser, ctx } = rig();
    noTabs();
    await pages.run(ctx, { auto: true }, [`${site.base}/app`]);
    expect(browser.sent.filter((entry) => /^(Fetch|Target|Page)\./u.test(entry.method))).toEqual([]);
  });
});

describe("R3 P2-3 a declared PDF is refused before its body is read", () => {
  test("a PDF whose body stalls is refused at once with auto_pdf and never opened in the browser", async () => {
    pdftext.tools.osascript = "/nonexistent/should-not-run";
    const site = serve(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("%PDF-1.4\n"));
            },
          }),
          { headers: { "content-type": "Application/PDF; name=report.pdf" } },
        ),
    );
    const tabs = noTabs();
    const started = monotonic();
    const out = await readAuto([`${site.base}/report.pdf`], 3, {});
    expect(monotonic() - started).toBeLessThan(1.5);
    expect(tabs).toEqual([]);
    expect(String(out[0]?.["error"])).toContain("--auto doesn't extract PDFs");
    expect(out[0]?.["text"]).toBeUndefined();
  }, 10000);

  test("a PDF found by sniffing a generic type is still refused and never opened in the browser", async () => {
    pdftext.tools.osascript = "/nonexistent/should-not-run";
    const site = serve(() => new Response(Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n")));
    const tabs = noTabs();
    const out = await readAuto([`${site.base}/doc`], 3, {});
    expect(tabs).toEqual([]);
    expect(String(out[0]?.["error"] ?? "")).toContain("--auto doesn't extract PDFs");
  }, 10000);
});

describe("R3 P2-5 one failing page never cancels its siblings", () => {
  test("an unexpected error on one --auto page keeps the other pages' reads, in input order", async () => {
    const a = "https://a.example/";
    const b = "https://b.example/";
    const c = "https://c.example/";
    noTabs();
    readers.readHttpOne = async (url) => {
      if (url === b) throw new TypeError("reader blew up");
      if (url === c) await new Promise((resolve) => setTimeout(resolve, 30));
      return { url, finalUrl: url, source: "http", title: "Doc", text: LONG };
    };
    const out = await readAuto([a, b, c], 5, {});
    expect(out.map((record) => record["url"])).toEqual([a, b, c]);
    expect(out[0]?.["text"]).toBe(LONG);
    expect(String(out[1]?.["error"])).toContain("reader blew up");
    expect(out[2]?.["text"]).toBe(LONG);
  });

  test("an unexpected error on one --http page keeps the other pages' reads", async () => {
    const a = "https://a.example/";
    const b = "https://b.example/";
    readers.readHttpOne = async (url) => {
      if (url === a) throw new TypeError("reader blew up");
      await new Promise((resolve) => setTimeout(resolve, 30));
      return { url, finalUrl: url, source: "http", title: "Doc", text: LONG };
    };
    const out = await pages.readHttp([a, b], { http: true });
    expect(String(out[0]?.["error"])).toContain("reader blew up");
    expect(out[1]?.["text"]).toBe(LONG);
  });
});

describe("R3 P2-6 a guarded read ends at the page's deadline", () => {
  test("a server that never answers ends the --auto read at its timeout and opens no tab", async () => {
    const site = serve(() => new Promise<Response>(() => {}));
    const tabs = noTabs();
    const started = monotonic();
    const out = await readAuto([`${site.base}/slow`], 0.4, {});
    expect(monotonic() - started).toBeLessThan(1.5);
    expect(tabs).toEqual([]);
    expect(String(out[0]?.["error"])).toContain("timed out");
  }, 10000);

  test("a named listing that never answers ends at its timeout", async () => {
    const site = serve(() => new Promise<Response>(() => {}));
    const started = monotonic();
    const [, , , failures] = await pages.collectLinksOverHttp([`${site.base}/list`], "*", 0.4);
    expect(monotonic() - started).toBeLessThan(1.5);
    expect(failures[0]?.error).toContain("timed out");
  }, 10000);
});

describe("P1-2 --links --http keeps the links' source-bound guard", () => {
  function listingSite(link: string): { base: string; hits: string[] } {
    return serve((request) => (new URL(request.url).pathname === "/list" ? html(`<html><body><a href="${link}">link</a></body></html>`) : html(ARTICLE)));
  }

  test("the batch path refuses a private cross-host link found on a listing without fetching it", async () => {
    const site = listingSite("http://10.0.0.5:9/internal");
    const result = await pages.run(fakeReaderCtx(), { http: true, links: "*" }, [`${site.base}/list`]);
    const records = (result.data as { pages: PageRecord[] }).pages;
    expect(site.hits).toEqual(["/list"]);
    expect(String(records[0]?.["error"] ?? "")).toContain("private, local or link-local");
  });

  test("the single --out path refuses a private cross-host link found on a listing without fetching it", async () => {
    const site = listingSite("http://10.0.0.5:9/internal.txt");
    const result = await pages.run(fakeReaderCtx({ out_body: "saved.txt" }), { http: true, links: "*", limit: "1" }, [`${site.base}/list`]);
    expect(site.hits).toEqual(["/list"]);
    expect(JSON.stringify(result.data)).toContain("private, local or link-local");
  });

  test("a link on a listing that was verified at a private peer is still fetched", async () => {
    const site = serve(() => html(`<html><body><main><p>${"Intranet wiki page body. ".repeat(20)}</p></main></body></html>`));
    const guardFor = pages.sourceGuards(new Map([[`${site.base}/page`, { url: `${site.base}/list`, address: "127.0.0.1" }]]));
    const records = await pages.readHttp([`${site.base}/page`], { http: true }, guardFor);
    expect(String(records[0]?.["text"] ?? "")).toContain("Intranet wiki page body");
  });
});

describe("P2-7 spill files carry no terminal control sequences", () => {
  function savedPath(text: string): string {
    const found = /full output: ([^)\]\s]+)/u.exec(text);
    expect(found).not.toBeNull();
    return (found as RegExpExecArray)[1] as string;
  }

  test("CSI and OSC sequences in page text are escaped in the spilled artifact", () => {
    const previous = process.env["TMPDIR"];
    process.env["TMPDIR"] = scratch();
    try {
      const hostile = "\x1b[2J\x1b[31mred\x1b]0;owned title\x07 \x9b31m \x9d8;;https://evil.example\x9c link";
      const records: PageRecord[] = [{ url: "https://a.example/", title: "A", text: `${hostile}\n${"line of page text\n".repeat(2000)}` }];
      const saved = fs.readFileSync(savedPath(pages.render(records, {})), "utf8");
      expect(saved).not.toMatch(/[\x1b\x07\x9b\x9c\x9d]/u);
      expect(saved).toContain("\\u001b[2J");
      const [, out, err] = renderPlain({ max_output: 200 }, new Result({}, `${hostile}\n${"page text line\n".repeat(200)}`, true), null, "read");
      const plain = fs.readFileSync(savedPath(out + err), "utf8");
      expect(plain).not.toMatch(/[\x1b\x07\x9b\x9c\x9d]/u);
    } finally {
      if (previous === undefined) delete process.env["TMPDIR"];
      else process.env["TMPDIR"] = previous;
    }
  });
});

describe("R-A guarded requests never reuse a pooled socket", () => {
  test("every guarded request opts out of the keep-alive agent and connects to its own pin", async () => {
    const site = serve(() => new Response("hi"));
    const agents: unknown[] = [];
    http.request = ((url: unknown, options: Record<string, unknown>, callback: unknown) => {
      agents.push(options["agent"]);
      return (origRequest as unknown as (...args: unknown[]) => http.ClientRequest)(url, options, callback);
    }) as typeof http.request;
    const url = `http://pinned.test:${new URL(site.base).port}/`;
    const guard = hopGuard(url, async () => ["127.0.0.1"]);
    const init = (): PinnedInit => ({ headers: {}, signal: AbortSignal.timeout(3000) });
    const first = await guard.request({ url, address: "127.0.0.1" } as Pinned, init());
    await first.arrayBuffer();
    const second = await guard
      .request({ url, address: "::1" } as Pinned, init())
      .then((response) => response.status)
      .catch((error: unknown) => String((error as { code?: string }).code ?? error));
    expect(agents).toEqual([false, false]);
    expect(second).toBe("ECONNREFUSED");
  });
});

describe("R4-1 current-tab links keep the provenance of the document they came from", () => {
  function navigatingPage(navigates: boolean): Page {
    const frames = new Map([["M", { id: "M", url: "https://public.example/list", loader: "L1", parent: null, name: "", origin: "https://public.example" }]]);
    const page = {
      url: "https://public.example/list",
      mainFrame: "M",
      frames,
      network: {
        requests: new Map([
          ["L1", { url: "https://public.example/list", remoteIPAddress: "93.184.216.34" }],
          ["L2", { url: "https://intranet.example/home", remoteIPAddress: "10.0.0.5" }],
        ]),
      },
      refreshFrames: async () => frames,
      settledFrames: async () => frames,
      sessionFor: () => "S1",
      call: async () => {
        if (navigates) {
          frames.set("M", { id: "M", url: "https://intranet.example/home", loader: "L2", parent: null, name: "", origin: "https://intranet.example" });
          page.url = "https://intranet.example/home";
        }
        return ["https://intranet.example/admin"];
      },
    };
    return page as unknown as Page;
  }

  test("a navigation while the links are read fails the read instead of pinning old links to the new document's address", async () => {
    const page = navigatingPage(true);
    const ctx = { state: { page: async () => page, frameFor: () => null } } as unknown as Ctx;
    const error = await pages.collectLinks(ctx, "*").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BrowseError);
    expect((error as BrowseError).code).toBe("page_navigated");
  });

  test("a page that stays put keeps its own document's provenance", async () => {
    const page = navigatingPage(false);
    const ctx = { state: { page: async () => page, frameFor: () => null } } as unknown as Ctx;
    const got = await pages.collectLinks(ctx, "*");
    expect(got[3]).toEqual({ url: "https://public.example/list", address: "93.184.216.34" });
  });
});

describe("R4-2 --auto is never silently ignored", () => {
  function untouchedTab(): Ctx {
    const ctx = fakeReaderCtx();
    (ctx.state as unknown as { page: () => Promise<Page> }).page = async () => {
      throw new Error("touched the session's tab");
    };
    return ctx;
  }

  for (const [name, argv, said] of [
    ["--data", ["--auto", "--data"], "--data"],
    ["--scroll", ["--auto", "--scroll"], "--scroll"],
    ["--match", ["--auto", "--match", "x"], "--scroll"],
    ["no URL and no --links", ["--auto"], "needs URLs"],
  ] as const) {
    test(`read --auto with ${name} is a usage error`, async () => {
      const error = await cmdRead(untouchedTab(), [...argv]).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(Usage);
      expect((error as Usage).text).toContain(said);
    });
  }
});

describe("R4-3 auto_pdf keeps its code and is decided before any decoding", () => {
  test("the page record of a refused PDF carries code auto_pdf", async () => {
    const site = serve(() => new Response(Buffer.from("%PDF-1.4\n"), { headers: { "content-type": "application/pdf" } }));
    const record = await readers.readHttpOne(`${site.base}/doc.pdf`, { http: true, speculative: true, timeout: 3000 }, hopGuard(`${site.base}/doc.pdf`));
    expect(record["code"]).toBe("auto_pdf");
    const result = pages.resultFor([record], {}, { json: true });
    expect(JSON.stringify(result.data)).toContain('"code":"auto_pdf"');
  });

  test("a PDF sent in an encoding read doesn't decode is still refused as a PDF", async () => {
    const site = serve(() => new Response(Buffer.from("not really compressed"), { headers: { "content-type": "Application/PDF", "content-encoding": "x-unheard-of" } }));
    noTabs();
    const out = await readAuto([`${site.base}/doc.pdf`], 3, {});
    expect(out[0]?.["code"]).toBe("auto_pdf");
    expect(String(out[0]?.["error"])).toContain("--auto doesn't extract PDFs");
  });
});

describe("R5-2 every terminal PDF answer is screened before decoding", () => {
  test("a 403 PDF in an encoding read doesn't decode is refused as auto_pdf", async () => {
    const site = serve(() => new Response(Buffer.from("not really compressed"), { status: 403, headers: { "content-type": "application/pdf; name=x.pdf", "content-encoding": "x-unheard-of" } }));
    noTabs();
    const out = await readAuto([`${site.base}/doc.pdf`], 3, {});
    expect(out[0]?.["code"]).toBe("auto_pdf");
    expect(String(out[0]?.["error"])).toContain("--auto doesn't extract PDFs");
  });

  test("a redirect that calls itself a PDF is still followed", async () => {
    const site = serve((request, base) => {
      if (new URL(request.url).pathname === "/start") return new Response(null, { status: 302, headers: { location: `${base}/doc`, "content-type": "application/pdf" } });
      return html(ARTICLE);
    });
    const out = await readAuto([`${site.base}/start`], 3, {});
    expect(out[0]?.["code"]).toBeUndefined();
    expect(site.hits).toEqual(["/start"]);
    expect(String(out[0]?.["error"])).toContain("private, local or link-local");
  });
});

describe("CodeRabbit r4809843182 --auto classifies the page before --outline or --filter", () => {
  test("a static article whose outline is short is still read over HTTP", async () => {
    const body = `<html><head><title>Guide</title></head><body><main><h1>Guide</h1><p>${"Readable article text for the HTTP reader. ".repeat(10)}</p><h2>Setup</h2><p>${"More readable text here. ".repeat(10)}</p></main></body></html>`;
    const site = serve(() => html(body));
    const out = await readAuto([`${site.base}/guide`], 3, { outline: true });
    expect(out[0]?.["code"]).toBeUndefined();
    expect(out[0]?.["source"]).toBe("http");
    expect(String(out[0]?.["text"])).toContain("Setup");
    expect(String(out[0]?.["text"])).not.toContain("More readable text here");
  });

  test("a genuinely thin page is still refused under --outline", async () => {
    const site = serve(() => html(SHELL));
    const out = await readAuto([`${site.base}/app`], 3, { outline: true });
    expect(out[0]?.["code"]).toBe(AUTO_NEEDS_BROWSER);
  });
});

describe("CodeRabbit r4809843188 URL credentials in any spelling never reach output", () => {
  test("parser-accepted userinfo spellings are dropped from records, text and JSON", async () => {
    const spellings = ["https:user:pass@example.com/", "https:\\\\user:pass@example.com/", "https:/user:pass@example.com/"];
    const out = await readAuto(spellings, 3, {});
    const result = pages.resultFor(out, {}, {});
    const shown = `${result.text}\n${JSON.stringify(result.data)}`;
    expect(shown).not.toContain("pass@");
    expect(shown).not.toContain("user:");
    for (const record of out) expect(String(record["url"])).toBe("https://example.com/");
    expect(pages.withoutUserinfo("Couldn't fetch https:user:pass@example.com/a: timed out")).toBe("Couldn't fetch https://example.com/a: timed out");
  });
});

describe("CodeRabbit r4809843162 lean extraction stays inside the page's deadline", () => {
  test("an extraction that never answers ends near the page's timeout, not the 30 s call default", async () => {
    const made = rig((method, params) => {
      if (method === "Page.navigate") return { frameId: MAIN, loaderId: LOADER };
      if (method !== "Runtime.callFunctionOn") return undefined;
      const fn = String(params["functionDeclaration"]);
      if (fn === READPAGES_SETTLE_PROBE) return { result: { type: "object", value: ["complete", "fp", false, true, 0] } };
      if (fn === "() => document.readyState") return { result: { type: "string", value: "complete" } };
      if (fn === "() => document.contentType") return { result: { type: "string", value: "text/html" } };
      if (fn === READPAGES_EXTRACT) return () => new Promise<Record<string, unknown>>(() => {});
      return undefined;
    });
    const send = made.browser.send.bind(made.browser);
    made.browser.send = (method, params, options = {}) => {
      const seconds = (options as { timeout?: number | null }).timeout ?? null;
      const sent = send(method, params, options);
      if (seconds === null) return sent;
      return Promise.race([sent, new Promise<Record<string, unknown>>((_, reject) => setTimeout(() => reject(new CdpTimeout(method, seconds)), seconds * 1000))]);
    };
    const page = await made.ctx.state.page();
    const started = monotonic();
    const got = await pages.readIn(page, "https://example.com/page", null, 0.6, { lean: true });
    expect(monotonic() - started).toBeLessThan(3);
    expect(String(got["error"] ?? "")).not.toBe("");
  }, 10000);
});

describe("CodeRabbit r4809843176 a redirect to a hash route is reported", () => {
  test("a page that redirects to a #/ route returns auto_needs_browser, not the base page", async () => {
    const site = serve((request, base) => {
      if (new URL(request.url).pathname === "/start") return new Response(null, { status: 302, headers: { location: `${base}/#/inbox` } });
      return html(ARTICLE);
    });
    const start = `${site.base}/start`;
    const out = await readAuto([start], 3, {}, new Map([[start, { url: `${site.base}/list`, address: "127.0.0.1" }]]));
    expect(out[0]?.["code"]).toBe(AUTO_NEEDS_BROWSER);
    expect(String(out[0]?.["error"])).toContain("hash route");
    expect(out[0]?.["text"]).toBeUndefined();
  });
});

describe("CodeRabbit r4809843190 and r4809843195 HTTP listings find links the way the browser does", () => {
  test("every anchor resolves against the document's first <base>, even one before it", () => {
    const found = htmlLinks('<html><body><a href="early">e</a><base href="https://cdn.example/docs/"><a href="late">l</a></body></html>', "https://site.example/list");
    expect(found).toEqual(["https://cdn.example/docs/early", "https://cdn.example/docs/late"]);
  });

  test("anchors and a <base> inside <template> are ignored, nested templates included", () => {
    const found = htmlLinks(
      '<template><a href="/t1">t</a><template><a href="/t2">t</a></template><base href="https://evil.example/"><a href="/t3">t</a></template><a href="/real">r</a>',
      "https://site.example/list",
    );
    expect(found).toEqual(["https://site.example/real"]);
  });
});

function stalledRig(extract: () => unknown, navigate: () => unknown = () => ({ frameId: MAIN, loaderId: LOADER })): ReturnType<typeof rig> {
  const made = rig((method, params) => {
    if (method === "Page.navigate") return navigate() as Record<string, unknown>;
    if (method !== "Runtime.callFunctionOn") return undefined;
    const fn = String(params["functionDeclaration"]);
    if (fn === READPAGES_SETTLE_PROBE) return { result: { type: "object", value: ["complete", "fp", false, true, 0] } };
    if (fn === "() => document.readyState") return { result: { type: "string", value: "complete" } };
    if (fn === "() => document.contentType") return { result: { type: "string", value: "text/html" } };
    if (fn === READPAGES_EXTRACT) return extract() as Record<string, unknown>;
    return undefined;
  });
  const send = made.browser.send.bind(made.browser);
  made.browser.send = (method, params, options = {}) => {
    const seconds = (options as { timeout?: number | null }).timeout ?? null;
    const sent = send(method, params, options);
    if (seconds === null) return sent;
    return Promise.race([sent, new Promise<Record<string, unknown>>((_, reject) => setTimeout(() => reject(new CdpTimeout(method, seconds)), seconds * 1000))]);
  };
  return made;
}

describe("R6-1 failed listings and refusals never show userinfo with a raw quote", () => {
  const quoted = 'https://us"er:pa"ss@example.com/';

  test("the scrubbers drop userinfo that holds a raw quote", () => {
    for (const text of [pages.withoutUserinfo(`Couldn't open ${quoted}: down`), pages.urlWithoutCredentials(quoted)]) {
      expect(text).not.toContain("pa");
      expect(text).toContain("https://example.com/");
    }
  });

  test("a listing with quoted userinfo is reported without it in text and --json", async () => {
    const site = serve(() => html(`<html><body><a href="/a">A</a></body></html>`));
    const result = await pages.run(fakeReaderCtx(), { http: true, links: "*", list: true }, [`${site.base}/list`, quoted]);
    const shown = `${result.text}\n${JSON.stringify(result.data)}`;
    expect(shown).toContain("https://example.com/");
    expect(shown).not.toMatch(/us"er|pa"ss|us%22er|pa%22ss/u);
    const error = await pages.run(fakeReaderCtx(), { auto: true, links: "*" }, [quoted]).catch((caught: unknown) => caught as BrowseError);
    expect(`${error.text}${JSON.stringify(error.data)}`).not.toMatch(/us"er|pa"ss|%22/u);
  });

  test("an --auto refusal of a quoted-userinfo URL shows no userinfo", async () => {
    const out = await readAuto([quoted], 3, {});
    const result = pages.resultFor(out, {}, {});
    const shown = `${result.text}\n${JSON.stringify(result.data)}`;
    expect(String(out[0]?.["url"])).toBe("https://example.com/");
    expect(shown).not.toMatch(/us"er|pa"ss|%22/u);
  });
});

describe("R6-3 a terminal 304 PDF is screened too", () => {
  test("a 304 that says it is a PDF is refused as auto_pdf", async () => {
    const site = serve(() => new Response(null, { status: 304, headers: { "content-type": "application/pdf" } }));
    const out = await readAuto([`${site.base}/doc.pdf`], 3, {});
    expect(out[0]?.["code"]).toBe("auto_pdf");
  });
});

describe("R6-6 a silent site keeps its unknown navigation outcome", () => {
  test("a navigation the site never answers fails the read command-wide with the site advice", async () => {
    const made = stalledRig(
      () => ({ result: { type: "object", value: { title: "x", text: LONG, status: 200, matched: true } } }),
      () => () => new Promise<Record<string, unknown>>(() => {}),
    );
    const page = await made.ctx.state.page();
    const error = await pages.readIn(page, "https://silent.example/", null, 0.3, {}).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OutcomeUnknown);
    expect((error as OutcomeUnknown).text).toContain("sent nothing back");
  }, 10000);
});

describe("R6-7 lean reads keep one absolute deadline", () => {
  test("a lean extraction that never answers ends at the page's deadline, with no 1 s floor", async () => {
    const made = stalledRig(() => () => new Promise<Record<string, unknown>>(() => {}));
    const page = await made.ctx.state.page();
    const started = monotonic();
    const got = await pages.readIn(page, "https://example.com/page", null, 0.3, { lean: true });
    expect(monotonic() - started).toBeLessThan(0.9);
    expect(String(got["error"] ?? "")).not.toBe("");
  }, 10000);

  test("local PDF text extraction stops at the deadline it is given", async () => {
    const dir = scratch();
    const slow = path.join(dir, "slow.sh");
    fs.writeFileSync(slow, "#!/bin/sh\nexec sleep 5\n", { mode: 0o700 });
    pdftext.tools.osascript = slow;
    const started = monotonic();
    const error = await pdftext.textFromBytes(Buffer.from("%PDF-1.4\n"), monotonic() + 0.3).catch((caught: unknown) => caught);
    expect(monotonic() - started).toBeLessThan(2);
    expect((error as BrowseError).code).toBe("timeout");
    const expired = await pdftext.textFromBytes(Buffer.from("%PDF-1.4\n"), monotonic() - 1).catch((caught: unknown) => caught);
    expect((expired as BrowseError).code).toBe("timeout");
  }, 10000);
});

describe("R6-8 hash-route landings never expose base-page text", () => {
  test("a thin base page reached through a hash-route redirect returns no text", async () => {
    const site = serve((request, base) => {
      if (new URL(request.url).pathname === "/start") return new Response(null, { status: 302, headers: { location: `${base}/#/inbox` } });
      return html(SHELL);
    });
    const start = `${site.base}/start`;
    const out = await readAuto([start], 3, {}, new Map([[start, { url: `${site.base}/list`, address: "127.0.0.1" }]]));
    expect(out[0]?.["code"]).toBe(AUTO_NEEDS_BROWSER);
    expect(String(out[0]?.["error"])).toContain("hash route");
    expect(out[0]?.["text"]).toBeUndefined();
  });

  test("an HTTP listing at a hash route discovers no links from the base page", async () => {
    const site = serve(() => html(`<html><body><a href="/base-link">base</a></body></html>`));
    const [, links, picked, failures] = await pages.collectLinksOverHttp([`${site.base}/list#/items`], "*", 3);
    expect(links).toEqual([]);
    expect(picked).toEqual([]);
    expect(failures[0]?.error).toContain("hash route");
  });
});

describe("R6-9 a self-closing <template/> still hides its links", () => {
  test("anchors after <template/> up to its end tag are ignored", () => {
    const found = htmlLinks('<template/><a href="/inert">x</a></template><a href="/real">r</a>', "https://site.example/list");
    expect(found).toEqual(["https://site.example/real"]);
  });
});

describe("R7-1 a silent site's error never shows URL userinfo", () => {
  test("the command-wide error for a quoted-userinfo URL is clean in text and --json", async () => {
    const quoted = 'https://us"er:pa"ss@example.com/';
    const made = stalledRig(
      () => ({ result: { type: "object", value: { title: "x", text: LONG, status: 200, matched: true } } }),
      () => () => new Promise<Record<string, unknown>>(() => {}),
    );
    const page = await made.ctx.state.page();
    const error = (await pages.readIn(page, quoted, null, 0.3, {}).catch((caught: unknown) => caught)) as OutcomeUnknown;
    expect(error).toBeInstanceOf(OutcomeUnknown);
    const [, plainOut, plainErr] = renderPlain({}, null, error, "read");
    const [, jsonOut] = renderPlain({ json: true }, null, error, "read");
    for (const shown of [error.text, plainOut + plainErr, jsonOut]) {
      expect(shown).not.toMatch(/us"er|pa"ss|us%22er|pa%22ss|us\\"er/u);
      expect(shown).toContain("example.com");
    }
  }, 10000);
});

describe("R7-3 only a redirect that is actually followed skips the PDF screen", () => {
  test("a PDF-labelled redirect at the hop limit is refused as auto_pdf", async () => {
    const site = serve((_request, base) => new Response(null, { status: 302, headers: { location: `${base}/loop`, "content-type": "application/pdf" } }));
    const out = await readAuto([`${site.base}/loop`], 3, {});
    expect(out[0]?.["code"]).toBe("auto_pdf");
    expect(site.hits.length).toBe(11);
  });

  test("a PDF-labelled redirect to a location read won't follow is refused as auto_pdf", async () => {
    const site = serve(() => new Response(null, { status: 302, headers: { location: "ftp://files.example/doc.pdf", "content-type": "application/pdf" } }));
    const out = await readAuto([`${site.base}/doc`], 3, {});
    expect(out[0]?.["code"]).toBe("auto_pdf");
  });
});

describe("R7-6 PDF extraction stays inside its absolute deadline", () => {
  test("a deadline that passes while the PDF is written never starts the extractor", async () => {
    const dir = scratch();
    const marker = path.join(dir, "started");
    const script = path.join(dir, "extract.sh");
    fs.writeFileSync(script, `#!/bin/sh\ntouch "${marker}"\nexec sleep 5\n`, { mode: 0o700 });
    pdftext.tools.osascript = script;
    const write = fs.writeSync;
    const slowWrite = spyOn(fs, "writeSync").mockImplementation(((...args: Parameters<typeof fs.writeSync>) => {
      Bun.sleepSync(400);
      return (write as (...given: Parameters<typeof fs.writeSync>) => number)(...args);
    }) as typeof fs.writeSync);
    try {
      const error = await pdftext.textFromBytes(Buffer.from("%PDF-1.4\n"), monotonic() + 0.2).catch((caught: unknown) => caught);
      expect((error as BrowseError).code).toBe("timeout");
      expect((error as BrowseError).text).toContain("before its PDF text could be read");
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(fs.existsSync(marker)).toBe(false);
    } finally {
      slowWrite.mockRestore();
    }
  }, 10000);

  test("the browser PDF fetch is bounded while its isolated world is still being set up", async () => {
    let hang = false;
    const made = rig((method) => (hang && method === "Page.createIsolatedWorld" ? () => new Promise<Record<string, unknown>>(() => {}) : undefined));
    const page = await made.ctx.state.page();
    hang = true;
    (page as unknown as { worlds: Map<string, unknown> }).worlds.clear();
    const started = monotonic();
    const error = await pdftext.pageText(page, monotonic() + 0.3).catch((caught: unknown) => caught);
    expect(monotonic() - started).toBeLessThan(1.5);
    expect((error as BrowseError).code).toBe("timeout");
  }, 10000);
});
