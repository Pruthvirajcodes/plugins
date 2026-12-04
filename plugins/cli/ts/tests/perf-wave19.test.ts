import { describe, expect, test } from "bun:test";
import "./libc-loaded.ts";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { settleReaction, watchReaction } from "../src/browse/changes/observe.ts";
import { CdpError, CdpTimeout } from "../src/browse/daemon-errors.ts";
import { SOCKET_FILE } from "../src/browse/daemon/announce.ts";
import { Element } from "../src/browse/state/page.ts";
import { cleanup, rig } from "./m3/capture-helpers.ts";

function attachControlSocketDir(state: { endpoint: unknown }, dir: string): void {
  Object.defineProperty(state, "dataDir", { value: dir, configurable: true });
  state.endpoint = {
    ws: "ws://127.0.0.1:9222/devtools/browser/1",
    source: "--port 9222",
    explicit: true,
    active: null,
    instance: "127.0.0.1:9222/devtools/browser/1",
  };
}

describe("Wave 19: Ardia.pageScriptId reaction listener filtering", () => {
  test("ignores Ardia internal page_script listeners while keeping real page listeners and clearing on forgetWorlds/attach", async () => {
    const tmpDir = fs.mkdtempSync(path.join("/tmp", "acw19-react-"));
    const sockPath = path.join(tmpDir, SOCKET_FILE);
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(sockPath, () => { fs.chmodSync(sockPath, 0o600); resolve(); }));

    let pageScriptCalls = 0;
    let includeMainListener = false;
    let watchStart = performance.now();
    const { ctx } = rig((method, params) => {
      if (method === "Ardia.pageScriptId") {
        pageScriptCalls += 1;
        return { scriptId: "3" };
      }
      if (method === "Runtime.callFunctionOn") {
        const fn = String(params["functionDeclaration"] ?? "");
        if (fn.includes("sinceInput")) {
          return { result: { value: { sinceInput: performance.now() - watchStart, sinceLast: null, busy: false } } };
        }
        if (fn.includes("const out = []")) return { result: { type: "object", objectId: "arr-1" } };
        if (fn.includes("watch.stop()")) return { result: { value: true } };
        if (fn.includes("ardiaBrowseQuietWatch")) {
          watchStart = performance.now();
          return { result: { value: "check" } };
        }
        return { result: { value: true } };
      }
      if (method === "Page.createIsolatedWorld") return { executionContextId: 1 };
      if (method === "Runtime.evaluate") return { result: { type: "object", objectId: "win-1" } };
      if (method === "Runtime.getProperties") return { result: [{ name: "0", value: { objectId: "el-1" } }] };
      if (method === "DOM.describeNode") return { node: { backendNodeId: 10 } };
      if (method === "DOM.resolveNode") return { object: { objectId: "main-10" } };
      if (method === "DOMDebugger.getEventListeners") {
        const listeners: Record<string, unknown>[] = [
          { type: "input", scriptId: "3", lineNumber: 42 },
          { type: "keydown", scriptId: "3", lineNumber: 1230 },
        ];
        if (includeMainListener) listeners.push({ type: "input", scriptId: "9", lineNumber: 1 });
        return { listeners };
      }
      if (method === "Runtime.releaseObjectGroup") return {};
      return undefined;
    });
    try {
      const page = await ctx.state.page();
      const el = new Element(page.mainFrame as string, "obj-10", 10, "#q");
      await watchReaction(ctx.state, page, [el, null]);
      expect(pageScriptCalls).toBe(0);

      attachControlSocketDir(ctx.state, tmpDir);
      await watchReaction(ctx.state, page, [el, null]);
      expect(pageScriptCalls).toBe(1);
      const t0 = performance.now();
      await settleReaction(ctx.state, "click", ["#go"]);
      expect(performance.now() - t0).toBeLessThan(200);
      expect(pageScriptCalls).toBe(1);

      includeMainListener = true;
      await watchReaction(ctx.state, page, [el, null]);
      expect(pageScriptCalls).toBe(1);
      const t1 = performance.now();
      await settleReaction(ctx.state, "click", ["#go"]);
      expect(performance.now() - t1).toBeGreaterThanOrEqual(450);

      page.forgetWorlds(page.session);
      expect(page.pageScriptId).toBeNull();
      expect(page.pageScriptLoader).toBeNull();
    } finally {
      cleanup();
      server.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("marks unsupported only on CDP -32601, retries null replies, clears on same-loader navigation, and never marks tab busy on timeout", async () => {
    const tmpDir = fs.mkdtempSync(path.join("/tmp", "acw19-unsup-"));
    const sockPath = path.join(tmpDir, SOCKET_FILE);
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(sockPath, () => { fs.chmodSync(sockPath, 0o600); resolve(); }));
    let pageScriptCalls = 0;
    let mode: "other_not_found" | "null_id" | "id_7" | "id_11" | "timeout" | "method_not_found" = "other_not_found";
    const { ctx } = rig((method, params) => {
      if (method === "Ardia.pageScriptId") {
        pageScriptCalls += 1;
        if (mode === "other_not_found") throw new CdpError("Ardia.pageScriptId", "Target with given id not found.", null, -32000);
        if (mode === "null_id") return { scriptId: null };
        if (mode === "id_7") return { scriptId: "7" };
        if (mode === "id_11") return { scriptId: "11" };
        if (mode === "timeout") throw new CdpTimeout("Ardia.pageScriptId", 0.5);
        throw new CdpError("Ardia.pageScriptId", "'Ardia.pageScriptId' wasn't found", null, -32601);
      }
      if (method === "Runtime.callFunctionOn") {
        const fn = String(params["functionDeclaration"] ?? "");
        if (fn.includes("const out = []")) return { result: { type: "object", objectId: "arr-1" } };
        if (fn.includes("watch.stop()")) return { result: { value: true } };
        if (fn.includes("ardiaBrowseQuietWatch")) return { result: { value: "check" } };
        return { result: { value: true } };
      }
      if (method === "Page.createIsolatedWorld") return { executionContextId: 1 };
      if (method === "Runtime.evaluate") return { result: { type: "object", objectId: "win-1" } };
      if (method === "Runtime.getProperties") return { result: [{ name: "0", value: { objectId: "el-1" } }] };
      if (method === "DOM.describeNode") return { node: { backendNodeId: 10 } };
      if (method === "DOM.resolveNode") return { object: { objectId: "main-10" } };
      if (method === "DOMDebugger.getEventListeners") return { listeners: [] };
      if (method === "Runtime.releaseObjectGroup") return {};
      return undefined;
    });
    try {
      attachControlSocketDir(ctx.state, tmpDir);
      const page = await ctx.state.page();
      page.frames.set(page.mainFrame as string, { id: page.mainFrame as string, parent: null, name: "", url: "http://127.0.0.1/", origin: "http://127.0.0.1", loader: "L1" });
      page.worlds.set(page.mainFrame as string, ["L1", 1, "world-1"]);
      const el = new Element(page.mainFrame as string, "obj-10", 10, "#q");
      await watchReaction(ctx.state, page, [el, null]);
      expect(pageScriptCalls).toBe(1);
      expect(page.pageScriptUnsupported).toBe(false);

      mode = "null_id";
      await watchReaction(ctx.state, page, [el, null]);
      expect(pageScriptCalls).toBe(2);
      expect(page.pageScriptId).toBeNull();

      mode = "id_7";
      await watchReaction(ctx.state, page, [el, null]);
      await watchReaction(ctx.state, page, [el, null]);
      expect(pageScriptCalls).toBe(3);
      expect(page.pageScriptId).toBe("7");

      page.onEvent("Page.frameNavigated", { frame: { id: page.mainFrame, loaderId: "L1", url: "http://127.0.0.1/replaced", securityOrigin: "http://127.0.0.1" } });
      page.worlds.set(page.mainFrame as string, ["L1", 1, "world-1"]);
      expect(page.pageScriptId).toBeNull();
      mode = "id_11";
      await watchReaction(ctx.state, page, [el, null]);
      expect(pageScriptCalls).toBe(4);
      expect(page.pageScriptId).toBe("11");

      page.forgetWorlds(page.session);
      page.worlds.set(page.mainFrame as string, ["L1", 1, "world-1"]);
      mode = "timeout";
      await watchReaction(ctx.state, page, [el, null]);
      expect(pageScriptCalls).toBe(5);
      expect(page.unansweredAt).toBe(0);

      mode = "method_not_found";
      await watchReaction(ctx.state, page, [el, null]);
      await watchReaction(ctx.state, page, [el, null]);
      expect(pageScriptCalls).toBe(6);
      expect(page.pageScriptUnsupported).toBe(true);
    } finally {
      cleanup();
      server.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("discards Ardia.pageScriptId when document navigates mid-flight so another document's listeners are never filtered", async () => {
    const tmpDir = fs.mkdtempSync(path.join("/tmp", "acw19-nav-"));
    const sockPath = path.join(tmpDir, SOCKET_FILE);
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(sockPath, () => { fs.chmodSync(sockPath, 0o600); resolve(); }));
    let watchStart = performance.now();
    let bumpNav: (() => void) | null = null;
    const { ctx } = rig((method, params) => {
      if (method === "Ardia.pageScriptId") {
        bumpNav?.();
        return { scriptId: "3" };
      }
      if (method === "Runtime.callFunctionOn") {
        const fn = String(params["functionDeclaration"] ?? "");
        if (fn.includes("sinceInput")) {
          return { result: { value: { sinceInput: performance.now() - watchStart, sinceLast: null, busy: false } } };
        }
        if (fn.includes("const out = []")) return { result: { type: "object", objectId: "arr-1" } };
        if (fn.includes("watch.stop()")) return { result: { value: true } };
        if (fn.includes("ardiaBrowseQuietWatch")) {
          watchStart = performance.now();
          return { result: { value: "check" } };
        }
        return { result: { value: true } };
      }
      if (method === "Page.createIsolatedWorld") return { executionContextId: 1 };
      if (method === "Runtime.evaluate") return { result: { type: "object", objectId: "win-1" } };
      if (method === "Runtime.getProperties") return { result: [{ name: "0", value: { objectId: "el-1" } }] };
      if (method === "DOM.describeNode") return { node: { backendNodeId: 10 } };
      if (method === "DOM.resolveNode") return { object: { objectId: "main-10" } };
      if (method === "DOMDebugger.getEventListeners") return { listeners: [{ type: "input", scriptId: "3", lineNumber: 1 }] };
      if (method === "Runtime.releaseObjectGroup") return {};
      return undefined;
    });
    try {
      attachControlSocketDir(ctx.state, tmpDir);
      const page = await ctx.state.page();
      page.frames.set(page.mainFrame as string, { id: page.mainFrame as string, parent: null, name: "", url: "http://127.0.0.1/", origin: "http://127.0.0.1", loader: "L1" });
      page.worlds.set(page.mainFrame as string, ["L1", 1, "world-1"]);
      const el = new Element(page.mainFrame as string, "obj-10", 10, "#q");
      bumpNav = () => { page.navigations += 1; };
      await watchReaction(ctx.state, page, [el, null]);
      expect(page.pageScriptId).toBeNull();
      const t0 = performance.now();
      await settleReaction(ctx.state, "click", ["#go"]);
      expect(performance.now() - t0).toBeGreaterThanOrEqual(450);
    } finally {
      cleanup();
      server.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
