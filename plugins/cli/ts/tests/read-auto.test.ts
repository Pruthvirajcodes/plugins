import { afterEach, describe, expect, test } from "bun:test";
import { cmdRead } from "../src/browse/commands/read-page.ts";
import { clean as cleanMetrics } from "../src/browse/metrics.ts";
import { hopGuard } from "../src/browse/read/netguard.ts";
import { AUTO_NEEDS_BROWSER, type PageRecord, fetchOneOrPage, needsBrowserShell, readAuto, readers } from "../src/browse/read/pages.ts";
import type { Page } from "../src/browse/state/page.ts";
import { State } from "../src/browse/state/state.ts";
import { cleanup } from "./m3/capture-helpers.ts";

const origReadIn = readers.readIn;
const origReadHttpOne = readers.readHttpOne;
const origMakePage = readers.makePage;

afterEach(() => {
  readers.readIn = origReadIn;
  readers.readHttpOne = origReadHttpOne;
  readers.makePage = origMakePage;
});

describe("read --auto speculative HTTP router", () => {
  test("read --auto serves static pages via HTTP and reports SPA shells as needing the browser without opening a tab", async () => {
    const httpCalls: string[] = [];
    const tabCalls: string[] = [];
    const longStatic = "Static documentation body. ".repeat(12);

    readers.readHttpOne = async (url: string): Promise<PageRecord> => {
      httpCalls.push(url);
      if (url.includes("static.example")) {
        return { url, finalUrl: url, source: "http", title: "Docs", text: longStatic };
      }
      return { url, finalUrl: url, source: "http", title: "App", text: "Please enable JavaScript to run this app." };
    };
    readers.readIn = async (_page: Page, url: string): Promise<PageRecord> => {
      tabCalls.push(url);
      return { url, finalUrl: url, source: "browser", title: "Hydrated SPA", text: "Hydrated dashboard content." };
    };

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

    const ctx = { state, options: {}, stdin: null } as never;
    const first = await cmdRead(ctx, ["--auto", "https://static.example/a", "https://spa.example/app"]);
    const firstPages = (first.data as Record<string, unknown>)["pages"] as PageRecord[];
    expect(firstPages.length).toBe(2);
    expect(firstPages[0]?.["source"]).toBe("http");
    expect(firstPages[1]?.["code"]).toBe(AUTO_NEEDS_BROWSER);
    expect(String(firstPages[1]?.["error"])).toContain("read it without --auto");
    expect(first.failed).toBe(true);
    expect(httpCalls).toEqual(["https://static.example/a", "https://spa.example/app"]);
    expect(tabCalls).toEqual([]);
  });

  test("read --auto preserves --nav and reports a 404 or a login redirect as needing the browser", async () => {
    const httpSrv = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/missing") return new Response("Not found", { status: 404 });
        if (url.pathname === "/article") {
          return new Response(
            `<html><head><title>Article</title></head><body><nav>NAV_MARKER_UNIQUE</nav><main><p>${"Article content body text here. ".repeat(12)}</p></main></body></html>`,
            { headers: { "content-type": "text/html; charset=utf-8" } },
          );
        }
        if (url.pathname === "/private") {
          return Response.redirect(`${url.origin}/login`, 302);
        }
        if (url.pathname === "/login") {
          return new Response(
            `<html><head><title>Sign in</title></head><body><main><p>${"Please sign in with your account credentials to continue. ".repeat(8)}</p></main></body></html>`,
            { headers: { "content-type": "text/html; charset=utf-8" } },
          );
        }
        return new Response("ok");
      },
    });
    const tabCalls: string[] = [];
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
    readers.readIn = async (_page: Page, url: string): Promise<PageRecord> => {
      tabCalls.push(url);
      return { url, finalUrl: url, source: "browser", title: "Browser", text: "Browser content" };
    };

    try {
      const ctx = { state, options: {}, stdin: null } as never;
      const base = `http://127.0.0.1:${httpSrv.port}`;
      const missing = await cmdRead(ctx, ["--auto", `${base}/missing`]);
      const missingPages = (missing.data as Record<string, unknown>)["pages"] as PageRecord[];
      expect(missingPages[0]?.["code"]).toBe(AUTO_NEEDS_BROWSER);
      expect(String(missingPages[0]?.["error"])).toContain("HTTP 404");
      expect(tabCalls).toEqual([]);

      const withNav = await cmdRead(ctx, ["--auto", "--nav", `${base}/article`]);
      const navPages = (withNav.data as Record<string, unknown>)["pages"] as PageRecord[];
      expect(navPages[0]?.["source"]).toBe("http");
      expect(String(navPages[0]?.["text"])).toContain("NAV_MARKER_UNIQUE");
      expect(tabCalls).toEqual([]);

      const localRedirect = await cmdRead(ctx, ["--auto", `${base}/private`]);
      const localPages = (localRedirect.data as Record<string, unknown>)["pages"] as PageRecord[];
      expect(localPages[0]?.["source"]).toBe("http");
      expect(String(localPages[0]?.["error"])).toContain("private, local or link-local");
      expect(tabCalls).toEqual([]);

      readers.readHttpOne = async (url: string): Promise<PageRecord> => ({ url, finalUrl: "https://login.example/login", source: "http", title: "Sign in", text: "Please sign in with your account credentials to continue. ".repeat(8) });
      const loginRedirect = await cmdRead(ctx, ["--auto", "https://app.example/private"]);
      const loginPages = (loginRedirect.data as Record<string, unknown>)["pages"] as PageRecord[];
      expect(loginPages[0]?.["code"]).toBe(AUTO_NEEDS_BROWSER);
      expect(tabCalls).toEqual([]);
    } finally {
      httpSrv.stop(true);
    }
  });

  test("a page with a widget mount reads over HTTP and a challenge page is reported, never opened in a tab", async () => {
    const httpSrv = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/widget") {
          return new Response(
            `<html><head><title>Post</title></head><body><div id="app"></div><main><p>${"Full static article body content here. ".repeat(25)}</p></main></body></html>`,
            { headers: { "content-type": "text/html; charset=utf-8" } },
          );
        }
        if (url.pathname === "/challenge") {
          return new Response(
            "<html><head><title>Just a moment...</title></head><body><p>Checking your browser before accessing.</p></body></html>",
            { headers: { "content-type": "text/html; charset=utf-8" } },
          );
        }
        return new Response("ok");
      },
    });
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
    const tabCalls: string[] = [];
    readers.readIn = async (_page: Page, url: string): Promise<PageRecord> => {
      tabCalls.push(url);
      return { url, finalUrl: url, source: "browser", title: "Browser", text: "Browser fallback body" };
    };
    try {
      const ctx = { state, options: {}, stdin: null } as never;
      const base = `http://127.0.0.1:${httpSrv.port}`;
      const widgetRes = await cmdRead(ctx, ["--auto", `${base}/widget`]);
      const widgetPages = (widgetRes.data as Record<string, unknown>)["pages"] as PageRecord[];
      expect(widgetPages[0]?.["source"]).toBe("http");

      const chalRes = await cmdRead(ctx, ["--auto", `${base}/challenge`]);
      const chalPages = (chalRes.data as Record<string, unknown>)["pages"] as PageRecord[];
      expect(chalPages[0]?.["code"]).toBe(AUTO_NEEDS_BROWSER);
      expect(String(chalPages[0]?.["note"])).toContain("bot check");
      expect(tabCalls).toEqual([]);
    } finally {
      httpSrv.stop(true);
    }
  });
});

describe("read --auto address guards", () => {
  test("read --auto treats unsafe_address as terminal, never falls back to browser tabs, and leaks no errorCode", async () => {
    const prevReadIn = readers.readIn;
    let tabReadCalled = false;
    readers.readIn = async () => {
      tabReadCalled = true;
      return { url: "http://127.0.0.1/secret", title: "oops", text: "secret" };
    };
    try {
      const guard = hopGuard("https://public.example/");
      const one = await fetchOneOrPage("http://127.0.0.1/secret", {}, {}, guard);
      expect(typeof (one as Record<string, unknown>)["error"]).toBe("string");
      expect("errorCode" in (one as Record<string, unknown>)).toBe(false);
      expect(needsBrowserShell(one as Record<string, unknown>, "http://127.0.0.1/secret")).toBe(false);

      const out = await readAuto(["http://127.0.0.1/secret"], 5, {}, new Map([["http://127.0.0.1/secret", "https://public.example/"]]));
      expect(tabReadCalled).toBe(false);
      expect(out.length).toBe(1);
      expect(typeof out[0]?.["error"]).toBe("string");
      expect("errorCode" in (out[0] as Record<string, unknown>)).toBe(false);
    } finally {
      readers.readIn = prevReadIn;
      cleanup();
    }
  });

  test("metrics allowlist keeps read_auto_http and read_auto_browser", () => {
    const cleaned = cleanMetrics(
      new Map<string, unknown>([
        ["read_auto_http", 4],
        ["read_auto_browser", 2],
      ]),
    );
    expect(cleaned.get("read_auto_http")).toBe(4);
    expect(cleaned.get("read_auto_browser")).toBe(2);
  });
});
