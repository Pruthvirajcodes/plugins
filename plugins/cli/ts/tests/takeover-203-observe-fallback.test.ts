import { describe, expect, test } from "bun:test";
import "./libc-loaded.ts";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PAGE_SCRIPT_MAX_INFLIGHT, pageScriptSupport, settleReaction, watchReaction } from "../src/browse/changes/observe.ts";
import { CdpError, CdpTimeout } from "../src/browse/daemon-errors.ts";
import { SOCKET_FILE } from "../src/browse/daemon/announce.ts";
import { Element, type Page } from "../src/browse/state/page.ts";
import { cleanup, rig } from "./m3/capture-helpers.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));

type Engine = "old" | "silent" | "new";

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

async function controlDir(prefix: string): Promise<{ dir: string; close: () => void }> {
  const dir = fs.mkdtempSync(path.join("/tmp", prefix));
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(path.join(dir, SOCKET_FILE), () => resolve()));
  fs.chmodSync(path.join(dir, SOCKET_FILE), 0o600);
  return {
    dir,
    close: () => {
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function engineRig(engine: () => Engine) {
  const counts = { probes: 0, inflight: 0, peak: 0 };
  const { ctx } = rig((method, params) => {
    if (method === "Ardia.pageScriptId") {
      counts.probes += 1;
      counts.inflight += 1;
      counts.peak = Math.max(counts.peak, counts.inflight);
      const mode = engine();
      return async () => {
        try {
          if (mode === "old") throw new CdpError("Ardia.pageScriptId", "'Ardia.pageScriptId' wasn't found", null, -32601);
          if (mode === "silent") {
            await new Promise((resolve) => setTimeout(resolve, 520));
            throw new CdpTimeout("Ardia.pageScriptId", 0.5);
          }
          await new Promise((resolve) => setTimeout(resolve, 20));
          return { scriptId: "3" };
        } finally {
          counts.inflight -= 1;
        }
      };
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
  return { ctx, counts };
}

function freshDocument(page: Page, loader: string): void {
  page.frames.set(page.mainFrame as string, { id: page.mainFrame as string, parent: null, name: "", url: "http://127.0.0.1/", origin: "http://127.0.0.1", loader });
  page.worlds.set(page.mainFrame as string, [loader, 1, "world-1"]);
  page.pageScriptLoader = null;
  page.pageScriptId = null;
}

describe("takeover #203: Ardia.pageScriptId falls back on engines that predate it", () => {
  test("a method-not-found engine is probed once per browser connection, not once per tab", async () => {
    const sock = await controlDir("t203-old-");
    const { ctx, counts } = engineRig(() => "old");
    try {
      attachControlSocketDir(ctx.state, sock.dir);
      const page = await ctx.state.page();
      freshDocument(page, "L1");
      const el = new Element(page.mainFrame as string, "obj-10", 10, "#q");
      await watchReaction(ctx.state, page, [el, null]);
      expect(counts.probes).toBe(1);
      expect(pageScriptSupport(page).known).toBe("unsupported");

      page.pageScriptUnsupported = false;
      freshDocument(page, "L2");
      const started = performance.now();
      for (let i = 0; i < 5; i += 1) await watchReaction(ctx.state, page, [el, null]);
      expect(counts.probes).toBe(1);
      expect(page.pageScriptUnsupported).toBe(true);
      expect(performance.now() - started).toBeLessThan(1000);

      const reconnected = { browser: {}, state: ctx.state } as unknown as Page;
      expect(pageScriptSupport(reconnected).known).toBe("unknown");
    } finally {
      cleanup();
      sock.close();
    }
  });

  test("an engine that never answers holds at most one probe, gives up after two, and never blocks reactions", async () => {
    const sock = await controlDir("t203-silent-");
    const { ctx, counts } = engineRig(() => "silent");
    try {
      attachControlSocketDir(ctx.state, sock.dir);
      const page = await ctx.state.page();
      freshDocument(page, "L1");
      const el = new Element(page.mainFrame as string, "obj-10", 10, "#q");
      const started = performance.now();
      await Promise.all(Array.from({ length: 12 }, () => watchReaction(ctx.state, page, [el, null])));
      expect(performance.now() - started).toBeLessThan(450);
      expect(counts.peak).toBe(1);
      expect(counts.probes).toBe(1);

      for (let round = 0; round < 6 && pageScriptSupport(page).known !== "unsupported"; round += 1) {
        await new Promise((resolve) => setTimeout(resolve, 560));
        await watchReaction(ctx.state, page, [el, null]);
      }
      await new Promise((resolve) => setTimeout(resolve, 560));
      expect(pageScriptSupport(page).known).toBe("unsupported");
      expect(counts.probes).toBe(2);
      expect(counts.peak).toBe(1);

      const after = performance.now();
      await Promise.all(Array.from({ length: 12 }, () => watchReaction(ctx.state, page, [el, null])));
      await settleReaction(ctx.state, "click", ["#go"]);
      expect(counts.probes).toBe(2);
      expect(counts.inflight).toBe(0);
      expect(performance.now() - after).toBeLessThan(2000);
    } finally {
      cleanup();
      sock.close();
    }
  });

  test("a supporting engine keeps concurrent probes within the bound the control slots allow", async () => {
    const sock = await controlDir("t203-new-");
    const { ctx, counts } = engineRig(() => "new");
    try {
      attachControlSocketDir(ctx.state, sock.dir);
      const page = await ctx.state.page();
      freshDocument(page, "L1");
      const el = new Element(page.mainFrame as string, "obj-10", 10, "#q");
      await watchReaction(ctx.state, page, [el, null]);
      expect(pageScriptSupport(page).known).toBe("supported");
      await Promise.all(
        Array.from({ length: 16 }, async (_, index) => {
          page.pageScriptId = null;
          freshDocument(page, `L${index + 2}`);
          await watchReaction(ctx.state, page, [el, null]);
        }),
      );
      expect(counts.peak).toBeLessThanOrEqual(PAGE_SCRIPT_MAX_INFLIGHT);
      expect(PAGE_SCRIPT_MAX_INFLIGHT).toBeLessThan(8);
      expect(counts.inflight).toBe(0);
    } finally {
      cleanup();
      sock.close();
    }
  });

  test("a bun process that drives observe, settle and wait on an old engine exits by itself with no open handles", async () => {
    const dir = fs.mkdtempSync(path.join("/tmp", "t203-exit-"));
    const script = path.join(dir, "drive.ts");
    const imports = (file: string) => JSON.stringify(path.join(HERE, file));
    fs.writeFileSync(
      script,
      [
        `import ${imports("libc-loaded.ts")};`,
        `import fs from "node:fs";`,
        `import net from "node:net";`,
        `import path from "node:path";`,
        `import { settleReaction, watchReaction } from ${imports("../src/browse/changes/observe.ts")};`,
        `import { CdpError } from ${imports("../src/browse/daemon-errors.ts")};`,
        `import { SOCKET_FILE } from ${imports("../src/browse/daemon/announce.ts")};`,
        `import { settle } from ${imports("../src/browse/read/settle.ts")};`,
        `import { waitPageEvents, waitWake } from ${imports("../src/browse/state/wait.ts")};`,
        `import { Element } from ${imports("../src/browse/state/page.ts")};`,
        `import { cleanup, rig } from ${imports("m3/capture-helpers.ts")};`,
        `const dir = fs.mkdtempSync(path.join("/tmp", "t203-child-"));`,
        `const server = net.createServer();`,
        `await new Promise((resolve) => server.listen(path.join(dir, SOCKET_FILE), () => resolve(undefined)));`,
        `fs.chmodSync(path.join(dir, SOCKET_FILE), 0o600);`,
        `const { ctx } = rig((method, params) => {`,
        `  if (method === "Ardia.pageScriptId") return new CdpError(method, "'Ardia.pageScriptId' wasn't found", null, -32601);`,
        `  if (method === "Runtime.callFunctionOn") {`,
        `    const fn = String(params["functionDeclaration"] ?? "");`,
        `    if (fn.includes("const out = []")) return { result: { type: "object", objectId: "arr-1" } };`,
        `    if (fn.includes("ardiaBrowseQuietWatch")) return { result: { value: "check" } };`,
        `    if (fn.includes("readyState")) return { result: { value: ["complete", "fp", false, true, 0] } };`,
        `    return { result: { value: true } };`,
        `  }`,
        `  if (method === "Runtime.evaluate") return { result: { type: "object", objectId: "win-1" } };`,
        `  if (method === "Runtime.getProperties") return { result: [{ name: "0", value: { objectId: "el-1" } }] };`,
        `  if (method === "DOM.describeNode") return { node: { backendNodeId: 10 } };`,
        `  if (method === "DOM.resolveNode") return { object: { objectId: "main-10" } };`,
        `  if (method === "DOMDebugger.getEventListeners") return { listeners: [] };`,
        `  return undefined;`,
        `});`,
        `Object.defineProperty(ctx.state, "dataDir", { value: dir, configurable: true });`,
        `ctx.state.endpoint = { ws: "ws://127.0.0.1:9222/devtools/browser/1", source: "--port 9222", explicit: true, active: null, instance: "127.0.0.1:9222/devtools/browser/1" };`,
        `const page = await ctx.state.page();`,
        `const el = new Element(page.mainFrame, "obj-10", 10, "#q");`,
        `await watchReaction(ctx.state, page, [el, null]);`,
        `await settleReaction(ctx.state, "click", ["#go"]);`,
        `await watchReaction(ctx.state, page, [el, null]);`,
        `await settle(page, performance.now() / 1000 + 0.4);`,
        `await waitPageEvents(page, new Set(["Page.loadEventFired"]), () => true, 1, 0.05, "load");`,
        `await waitWake(0.02, () => () => {});`,
        `cleanup();`,
        `server.close();`,
        `fs.rmSync(dir, { recursive: true, force: true });`,
        `process.stdout.write("driven\\n");`,
      ].join("\n"),
    );
    try {
      const child = spawn(process.execPath, [script], { stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      let err = "";
      child.stdout.on("data", (chunk) => (out += String(chunk)));
      child.stderr.on("data", (chunk) => (err += String(chunk)));
      let drivenAt = 0;
      const watchDriven = setInterval(() => {
        if (drivenAt === 0 && out.includes("driven")) drivenAt = performance.now();
      }, 5);
      const exited = await new Promise<number | null | "hung">((resolve) => {
        const hung = setTimeout(() => {
          child.kill("SIGKILL");
          resolve("hung");
        }, 15_000);
        child.on("exit", (code) => {
          clearTimeout(hung);
          resolve(code);
        });
      });
      clearInterval(watchDriven);
      if (drivenAt === 0 && out.includes("driven")) drivenAt = performance.now();
      expect({ exited, err: exited === 0 ? "" : err }).toEqual({ exited: 0, err: "" });
      expect(out).toContain("driven");
      expect(performance.now() - drivenAt).toBeLessThan(1500);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});
