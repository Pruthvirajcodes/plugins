import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import "./libc-loaded.ts";
import { cleanMetrics as cleanAnswerMetrics } from "../src/browse/answer.ts";
import { Cancelled, withSignal } from "../src/browse/cdp/cancel.ts";
import { BrowseError, CdpError, CdpTimeout, ConnectionLost, Gated, PageBusy } from "../src/browse/daemon-errors.ts";
import { begin } from "../src/browse/metrics.ts";
import { goto, linksIn, openReader, readIn, readTabs } from "../src/browse/read/pages.ts";
import { cleanMetrics as cleanTelemetryMetrics, isMetricFlag } from "../src/command-metrics.ts";
import { announcePath } from "../src/browse/daemon/announce.ts";
import { controlSocket } from "../src/browse/state/apptabs.ts";
import { LINUX } from "../src/paths.ts";
import { cleanup, rig } from "./m3/capture-helpers.ts";

afterEach(cleanup);

function makeTempSocket(): Promise<{ sock: string; close: () => Promise<void> }> {
  const dir = fs.mkdtempSync("/tmp/acw23-");
  const sock = path.join(dir, "ArdiaControl.sock");
  const server = net.createServer();
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(sock, () => {
      fs.chmodSync(sock, 0o600);
      resolve({
        sock,
        close: () =>
          new Promise((done) => {
            server.close(() => {
              fs.rmSync(dir, { recursive: true, force: true });
              done();
            });
          }),
      });
    });
  });
}

function controlFileBeside(sock: string, linux: boolean = LINUX): string {
  const root = path.dirname(sock);
  return path.join(linux ? root : path.join(root, "Chromium"), "ArdiaControl.json");
}

function attachEndpoint(ctx: { state: { endpoint: unknown } }, sock: string, instance: string): void {
  ctx.state.endpoint = {
    ws: `ws://127.0.0.1:1/devtools/browser/${instance}`,
    active: "http://127.0.0.1:1/ardia/active",
    source: controlFileBeside(sock),
    explicit: false,
    instance,
  };
}

async function catchRejection(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  return null;
}

describe("opt-in lean reader tabs", () => {
  test("the mock control endpoint sits where controlSocket and announcePath look on macOS and on Linux", async () => {
    const temp = await makeTempSocket();
    try {
      for (const linux of [false, true]) expect(announcePath(controlFileBeside(temp.sock, linux), linux)).toBe(temp.sock);
      const { ctx } = rig();
      attachEndpoint(ctx, temp.sock, "inst-path");
      expect(controlSocket(ctx.state)).toBe(temp.sock);
    } finally {
      await temp.close();
    }
  });

  test("read_lean_mode passes through all telemetry allowlists and cleanMetrics filters", () => {
    expect(isMetricFlag("read_lean_mode")).toBe(true);
    const sample = new Map<string, boolean>([["read_lean_mode", true]]);
    expect(cleanAnswerMetrics(sample).get("read_lean_mode")).toBe(true);
    expect(cleanTelemetryMetrics(sample).get("read_lean_mode")).toBe(true);
  });

  test("default read without --lean sends zero lean or block calls; --lean uses Ardia.setLeanMode, never blocks URLs by name on -32601 or plain CDP, and keeps Gated target-local", async () => {
    const temp = await makeTempSocket();
    try {
      let leanCalls = 0;
      let blockedCalls = 0;
      let leanReply: () => Record<string, unknown> = () => ({ enabled: true });
      const { browser, ctx } = rig((method) => {
        if (method === "Target.createTarget") return { targetId: `T-${leanCalls + blockedCalls + 1}` };
        if (method === "Ardia.setLeanMode") {
          leanCalls += 1;
          return leanReply();
        }
        if (method === "Network.setBlockedURLs") {
          blockedCalls += 1;
          return {};
        }
        return undefined;
      });
      attachEndpoint(ctx, temp.sock, "inst-1");

      await openReader(ctx, []);
      expect(leanCalls).toBe(0);
      expect(blockedCalls).toBe(0);

      const opened: string[] = [];
      let sawLeanMetric = false;
      await begin({ argv: ["read", "--lean"] }, async (metrics) => {
        await openReader(ctx, opened, true);
        sawLeanMetric = metrics.values.get("read_lean_mode") === true;
      });
      expect(leanCalls).toBe(1);
      expect(blockedCalls).toBe(0);
      expect(sawLeanMetric).toBe(true);
      expect(browser.sent.filter((entry) => entry.method === "Ardia.setLeanMode").at(-1)?.params).toEqual({ enabled: true });

      leanReply = () => {
        throw new Gated("Ardia.setLeanMode");
      };
      await openReader(ctx, opened, true);
      expect(leanCalls).toBe(2);
      expect(blockedCalls).toBe(0);

      leanReply = () => ({ enabled: true });
      await openReader(ctx, opened, true);
      expect(leanCalls).toBe(3);

      leanReply = () => {
        throw new CdpError("Ardia.setLeanMode", "Method not found", null, -32601);
      };
      await openReader(ctx, opened, true);
      expect(leanCalls).toBe(4);
      expect(blockedCalls).toBe(0);
      await openReader(ctx, opened, true);
      expect(leanCalls).toBe(4);
      expect(blockedCalls).toBe(0);

      let freshCalls = 0;
      const fresh = rig((method) => {
        if (method === "Target.createTarget") return { targetId: "T-FRESH" };
        if (method === "Ardia.setLeanMode") {
          freshCalls += 1;
          return { enabled: true };
        }
        return undefined;
      });
      attachEndpoint(fresh.ctx, temp.sock, "inst-fresh");
      await openReader(fresh.ctx, [], true);
      expect(freshCalls).toBe(1);

      let plainBlocked = 0;
      const plain = rig((method) => {
        if (method === "Target.createTarget") return { targetId: "T-PLAIN" };
        if (method === "Network.setBlockedURLs") {
          plainBlocked += 1;
          return {};
        }
        return undefined;
      });
      await openReader(plain.ctx, [], true);
      expect(plain.browser.sent.some((entry) => entry.method === "Ardia.setLeanMode")).toBe(false);
      expect(plainBlocked).toBe(0);
    } finally {
      await temp.close();
    }
  });

  test("openReader tolerates CdpTimeout, PageBusy and transient CdpError while propagating detach, crash, ConnectionLost and Cancelled", async () => {
    const temp = await makeTempSocket();
    try {
      let attempt = 0;
      let mode: "timeout" | "busy" | "cdp" | "detach" | "crash" | "lost" | "cancel" = "timeout";
      const { ctx } = rig((method) => {
        if (method === "Target.createTarget") return { targetId: "T-ERR" };
        if (method === "Ardia.setLeanMode") {
          attempt += 1;
          if (mode === "timeout") throw new CdpTimeout("Ardia.setLeanMode", 2);
          if (mode === "busy") throw new PageBusy("Ardia.setLeanMode", 2, "busy");
          if (mode === "cdp") throw new CdpError("Ardia.setLeanMode", "non-inspectable", null, -32000);
          if (mode === "detach") {
            if (attempt === 4) throw new BrowseError("detached", null, "tab_detached");
            return { enabled: true };
          }
          if (mode === "crash") throw new BrowseError("crashed", null, "tab_crashed");
          if (mode === "lost") throw new ConnectionLost();
          if (mode === "cancel") throw new Cancelled();
        }
        return undefined;
      });
      attachEndpoint(ctx, temp.sock, "inst-err");
      ctx.state.targetInfos.set("T-ERR", { targetId: "T-ERR", url: "about:blank", title: "", type: "page" });

      mode = "timeout";
      expect((await openReader(ctx, [], true)).sessionId).not.toBeNull();
      mode = "busy";
      expect((await openReader(ctx, [], true)).sessionId).not.toBeNull();
      mode = "cdp";
      expect((await openReader(ctx, [], true)).sessionId).not.toBeNull();
      mode = "detach";
      expect((await openReader(ctx, [], true)).sessionId).not.toBeNull();
      expect(attempt).toBe(5);

      mode = "crash";
      const crashErr = await catchRejection(() => openReader(ctx, [], true));
      expect(crashErr).toBeInstanceOf(BrowseError);
      expect((crashErr as BrowseError).code).toBe("tab_crashed");

      mode = "lost";
      expect(await catchRejection(() => openReader(ctx, [], true))).toBeInstanceOf(ConnectionLost);

      mode = "cancel";
      expect(await catchRejection(() => openReader(ctx, [], true))).toBeInstanceOf(Cancelled);
    } finally {
      await temp.close();
    }
  });

  test("armReaderLean attempts at most once per CDP session and passes only remaining page budget to navigation", async () => {
    const temp = await makeTempSocket();
    try {
      let leanCalls = 0;
      const leanTimeouts: number[] = [];
      const navTimeouts: number[] = [];
      const { ctx } = rig((method, params) => {
        if (method === "Target.createTarget") return { targetId: "T-BUDGET" };
        if (method === "Page.navigate") return { frameId: "F1" };
        if (method === "Runtime.callFunctionOn") {
          const fn = String(params["functionDeclaration"] ?? "");
          if (fn.includes("document.contentType")) return { result: { value: "text/html" } };
          if (fn.includes("ardiaBrowse.readable")) {
            return { result: { value: { title: "Budget", text: "X".repeat(200), matched: 1, status: 200, scope: "", navSections: 0, navChars: 0 } } };
          }
          return { result: { value: ["complete", "fp", false, true, 0] } };
        }
        return undefined;
      });
      attachEndpoint(ctx, temp.sock, "inst-budget");
      ctx.state.targetInfos.set("T-BUDGET", { targetId: "T-BUDGET", url: "https://example.com/", title: "", type: "page" });

      const origSend = ctx.state.browser!.send.bind(ctx.state.browser!);
      ctx.state.browser!.send = async (method, params, opts) => {
        if (method === "Ardia.setLeanMode") {
          leanCalls += 1;
          if (typeof opts?.timeout === "number") leanTimeouts.push(opts.timeout);
          await new Promise((r) => setTimeout(r, 150));
          throw new CdpTimeout("Ardia.setLeanMode", opts?.timeout ?? 0.25);
        }
        if (method === "Page.navigate" && typeof opts?.timeout === "number") navTimeouts.push(opts.timeout);
        return origSend(method, params, opts);
      };

      const recs = await readTabs(ctx, ["https://example.com/a"], null, 0.25, { lean: true });
      expect(recs[0]?.["title"]).toBe("Budget");
      expect(leanCalls).toBe(1);
      expect(leanTimeouts.length).toBe(1);
      expect(leanTimeouts[0] as number).toBeGreaterThan(0);
      expect(leanTimeouts[0] as number).toBeLessThanOrEqual(0.25);
      expect(navTimeouts.length).toBe(1);
      expect(navTimeouts[0] as number).toBeLessThanOrEqual(0.15);
    } finally {
      await temp.close();
    }
  });

  test("plain linksIn preserves the full post-navigation scan window for late-rendered links after a slow navigation", async () => {
    let navDoneAt = 0;
    let linkChecks = 0;
    const { ctx } = rig((method, params) => {
      if (method === "Target.createTarget") return { targetId: "T-LINKS" };
      if (method === "Runtime.callFunctionOn") {
        const fn = String(params["functionDeclaration"] ?? "");
        if (fn.includes("querySelectorAll") || fn.includes("links")) {
          linkChecks += 1;
          if (performance.now() - navDoneAt < 350) return { result: { value: [] } };
          return { result: { value: ["https://example.com/article/late"] } };
        }
        return { result: { value: ["complete", "fp", false, true, 0] } };
      }
      return undefined;
    });
    ctx.state.targetInfos.set("T-LINKS", { targetId: "T-LINKS", url: "https://example.com/list", title: "", type: "page" });

    const origSend = ctx.state.browser!.send.bind(ctx.state.browser!);
    ctx.state.browser!.send = async (method, params, opts) => {
      if (method === "Page.navigate") {
        await new Promise((r) => setTimeout(r, 900));
        navDoneAt = performance.now();
        return { frameId: "F1" };
      }
      return origSend(method, params, opts);
    };

    const page = await openReader(ctx, []);
    page.url = "https://example.com/list";
    const found = await linksIn(page, "https://example.com/list#page", "/article/", 1.1, (links) => links.some((u) => u.includes("/article/")));
    expect(found).toEqual(["https://example.com/article/late"]);
    expect(linkChecks).toBeGreaterThanOrEqual(2);
  });

  test("reader re-arms Ardia.setLeanMode BEFORE resending Page.navigate after a mid-navigation detach", async () => {
    const temp = await makeTempSocket();
    try {
      const events: string[] = [];
      let nextAttach = 0;
      let navAttempt = 0;
      let probeCalls = 0;
      const { ctx } = rig((method, _params, session) => {
        if (method === "Target.createTarget") return { targetId: "T-REATTACH" };
        if (method === "Target.attachToTarget") {
          nextAttach += 1;
          return { sessionId: `S-REATTACH-${nextAttach}` };
        }
        if (method === "Ardia.setLeanMode") {
          events.push(`lean:${session}`);
          return { enabled: true };
        }
        if (method === "Page.navigate") {
          navAttempt += 1;
          events.push(`nav:${session}`);
          if (navAttempt === 1) throw new BrowseError("detached", null, "tab_detached");
          return { frameId: "F1" };
        }
        if (method === "Runtime.callFunctionOn") {
          probeCalls += 1;
          return { result: { value: ["complete", probeCalls <= 1 ? "before" : "after", false, true, 0] } };
        }
        return undefined;
      });
      attachEndpoint(ctx, temp.sock, "inst-reattach");
      ctx.state.targetInfos.set("T-REATTACH", { targetId: "T-REATTACH", url: "about:blank", title: "", type: "page" });

      const page = await openReader(ctx, [], true);
      page.url = "https://example.com/page";
      await goto(page, "https://example.com/page#section", 5, true, true);
      expect(events).toEqual(["lean:S-REATTACH-1", "nav:S-REATTACH-1", "lean:S-REATTACH-2", "nav:S-REATTACH-2"]);
    } finally {
      await temp.close();
    }
  });

  test("readIn never sends Ardia.setLeanMode or Network.setBlockedURLs unless options.lean is set, and never retries fragment URLs", async () => {
    const temp = await makeTempSocket();
    try {
      let leanCalls = 0;
      let navCalls = 0;
      const { ctx } = rig((method, params) => {
        if (method === "Target.createTarget") return { targetId: "T-DEF" };
        if (method === "Ardia.setLeanMode" || method === "Network.setBlockedURLs") {
          leanCalls += 1;
          return { enabled: true };
        }
        if (method === "Page.navigate") {
          navCalls += 1;
          return { frameId: "F1" };
        }
        if (method === "Runtime.callFunctionOn") {
          const fn = String(params["functionDeclaration"] ?? "");
          if (fn.includes("document.contentType")) return { result: { value: "text/html" } };
          if (fn.includes("ardiaBrowse.readable")) {
            return { result: { value: { title: "Short", text: "OK", matched: 1, status: 200, scope: "", navSections: 0, navChars: 0 } } };
          }
          return { result: { value: ["complete", `fp-${navCalls}`, false, true, 0] } };
        }
        return undefined;
      });
      attachEndpoint(ctx, temp.sock, "inst-def");
      ctx.state.targetInfos.set("T-DEF", { targetId: "T-DEF", url: "https://example.com/", title: "", type: "page" });

      const page = await openReader(ctx, []);
      page.url = "https://example.com/page";
      const rec = await readIn(page, "https://example.com/page#frag", null, 0.4, {});
      expect(rec["text"]).toBe("OK");
      expect(leanCalls).toBe(0);
      expect(navCalls).toBe(1);

      const leanPage = await openReader(ctx, [], true);
      leanPage.url = "https://example.com/page";
      const leanRec = await readIn(leanPage, "https://example.com/page#frag", null, 0.4, { lean: true });
      expect(leanRec["text"]).toBe("OK");
      expect(leanCalls).toBe(1);
      expect(navCalls).toBe(2);
    } finally {
      await temp.close();
    }
  });
});
