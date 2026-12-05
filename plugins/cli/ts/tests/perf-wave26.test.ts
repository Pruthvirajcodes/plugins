import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cmdSnapshot } from "../src/browse/commands/snapshot.ts";
import { BrowseError, CdpError, ConnectionLost } from "../src/browse/daemon-errors.ts";
import { collect, fieldValues, linkUrls, stitchFrames } from "../src/browse/snapshot/collect.ts";
import { Prober } from "../src/browse/snapshot/probe.ts";
import { disambiguators } from "../src/browse/snapshot/take.ts";
import { Node, walk } from "../src/browse/snapshot/tree.ts";
import { childFrames } from "../src/browse/state/oopif.ts";
import { Element, type Frame, type Page } from "../src/browse/state/page.ts";
import { State } from "../src/browse/state/state.ts";

describe("Wave 26: parallel OOPIF childFrames", () => {
  test("fetches multiple OOPIF frame trees concurrently while preserving insertion order", async () => {
    let active = 0;
    let maxActive = 0;
    const page = {
      session: "MAIN",
      oopifs: new Map([
        ["S-A", { root: "FA", parentSession: "MAIN" }],
        ["S-B", { root: "FB", parentSession: "MAIN" }],
        ["S-C", { root: "FC", parentSession: "MAIN" }],
      ]),
      frameSessions: new Map(),
      frames: new Map(),
      worlds: new Map(),
      state: { sessions: new Map() },
      send: async (_method: string, _params: unknown, opts?: { session?: string }) => {
        active += 1;
        if (active > maxActive) maxActive = active;
        const delay = opts?.session === "S-A" ? 35 : opts?.session === "S-B" ? 15 : 5;
        await Bun.sleep(delay);
        active -= 1;
        const id = opts?.session === "S-A" ? "FA" : opts?.session === "S-B" ? "FB" : "FC";
        return { frameTree: { frame: { id, url: `https://${id.toLowerCase()}.test`, loaderId: `L-${id}` }, childFrames: [] } };
      },
    } as unknown as Page;

    const frames = new Map<string, Frame>();
    const kept = await childFrames(page, frames, (raw, parent) => ({
      id: String(raw["id"]),
      parent,
      url: String(raw["url"]),
      origin: String(raw["url"]),
      loader: String(raw["loaderId"]),
      name: "",
    }));

    expect(maxActive).toBeGreaterThanOrEqual(3);
    expect([...frames.keys()]).toEqual(["FA", "FB", "FC"]);
    expect([...kept.entries()]).toEqual([
      ["FA", "S-A"],
      ["FB", "S-B"],
      ["FC", "S-C"],
    ]);
  });

  test("does not add ghost frames for a nested OOPIF whose parent failed and detached it", async () => {
    const page = {
      session: "MAIN",
      oopifs: new Map([
        ["S-PARENT", { root: "FP", parentSession: "MAIN" }],
        ["S-CHILD", { root: "FN", parentSession: "S-PARENT" }],
      ]),
      frameSessions: new Map([
        ["FP", "S-PARENT"],
        ["FN", "S-CHILD"],
      ]),
      frames: new Map(),
      worlds: new Map(),
      state: { sessions: new Map() },
      send: async (_method: string, _params: unknown, opts?: { session?: string }) => {
        if (opts?.session === "S-PARENT") throw new CdpError("Page.getFrameTree", "Session with given id not found.");
        return { frameTree: { frame: { id: "FN", url: "https://nested.test", loaderId: "L-FN" }, childFrames: [] } };
      },
    } as unknown as Page;

    const frames = new Map<string, Frame>();
    const kept = await childFrames(page, frames, (raw, parent) => ({
      id: String(raw["id"]),
      parent,
      url: String(raw["url"]),
      origin: String(raw["url"]),
      loader: String(raw["loaderId"]),
      name: "",
    }));

    expect([...frames.keys()]).toEqual([]);
    expect([...kept.keys()]).toEqual([]);
  });

  test("stops scheduling remaining OOPIF lookups on terminal ConnectionLost", async () => {
    let calls = 0;
    const oopifs = new Map<string, { root: string; parentSession: string }>();
    for (let i = 0; i < 24; i += 1) oopifs.set(`S-${i}`, { root: `F-${i}`, parentSession: "MAIN" });
    const page = {
      session: "MAIN",
      oopifs,
      frameSessions: new Map(),
      frames: new Map(),
      worlds: new Map(),
      state: { sessions: new Map() },
      send: async () => {
        calls += 1;
        throw new ConnectionLost();
      },
    } as unknown as Page;

    let caught: unknown = null;
    try {
      await childFrames(page, new Map(), () => ({ id: "", parent: null, url: "", origin: "", loader: "", name: "" }));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ConnectionLost);
    expect(calls).toBeLessThan(24);
  });
});

describe("Wave 26: parallel collect draining and stitchFrames terminal precedence", () => {
  test("preloads boxless and clickables in parallel with AX fetch on modal pages and drains them if stitchFrames fails", async () => {
    let active = 0;
    let maxActive = 0;
    let boxlessFinished = false;
    const state = new State({} as never, {} as never);
    const page = {
      state,
      targetId: "T-drain",
      mainFrame: "F1",
      frames: new Map([
        ["F1", { id: "F1", loader: "L1", url: "https://example.com", origin: "https://example.com" }],
        ["F2", { id: "F2", loader: "L2", url: "https://example.com/sub", origin: "https://example.com" }],
      ]),
      frameSessions: new Map(),
      mutationEpoch: 0,
      loader: () => "L1",
      sessionFor: () => "S1",
      refreshFrames: async () => {},
      elementsFrom: async () => [],
      send: async (method: string) => {
        if (method === "Accessibility.getFullAXTree") {
          active += 1;
          if (active > maxActive) maxActive = active;
          await Bun.sleep(10);
          active -= 1;
          return {
            nodes: [
              { nodeId: "1", role: { value: "RootWebArea" }, name: { value: "App" }, childIds: ["2"] },
              { nodeId: "2", parentId: "1", role: { value: "Iframe" }, name: { value: "Sub" }, backendDOMNodeId: 50, childIds: [] },
            ],
          };
        }
        if (method === "DOM.describeNode") throw new ConnectionLost();
        return {};
      },
      call: async (fn: string) => {
        if (fn.includes("ardiaBrowseScopeElements")) return { modal: false, hits: 0, hidden: 0, closedHosts: 0 };
        active += 1;
        if (active > maxActive) maxActive = active;
        if (fn.includes("ardiaBrowse.clickables")) {
          await Bun.sleep(15);
          active -= 1;
          return { known: [], hints: [], fresh: 0, title: "App" };
        }
        await Bun.sleep(40);
        boxlessFinished = true;
        active -= 1;
        return { objectId: "boxless-empty" };
      },
    } as unknown as Page;

    let caught: unknown = null;
    try {
      await collect(state, page, null, true, { modal: true, visible: true });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ConnectionLost);
    expect(maxActive).toBeGreaterThanOrEqual(3);
    expect(boxlessFinished).toBe(true);
  });

  test("stitchFrames drains a started child probe and gives ConnectionLost precedence over quiet probe errors", async () => {
    let probeFinished = false;
    const page = {
      frames: new Map([
        ["F1", { id: "F1", loader: "L1", url: "https://example.com", origin: "https://example.com" }],
        ["F2", { id: "F2", loader: "L2", url: "https://example.com/sub", origin: "https://example.com" }],
      ]),
      frameSessions: new Map(),
      loader: () => "L2",
      sessionFor: () => "S1",
      send: async (method: string) => {
        if (method === "DOM.describeNode") return { node: { frameId: "F2" } };
        if (method === "Accessibility.getFullAXTree") {
          await Bun.sleep(5);
          throw new ConnectionLost();
        }
        return {};
      },
      call: async () => {
        await Bun.sleep(25);
        probeFinished = true;
        throw new BrowseError("frame gone", null, "frame_gone");
      },
    } as unknown as Page;

    const iframeNode = new Node("Iframe", "", "", new Map(), 50, [], null, null, null, "F1");
    const prober = new Prober(page, async () => []);
    let caught: unknown = null;
    try {
      await stitchFrames(page, [iframeNode], "F1", prober);
    } catch (error) {
      caught = error;
    }
    expect(probeFinished).toBe(true);
    expect(caught).toBeInstanceOf(ConnectionLost);
  });
});

describe("Wave 26: batched per-node lookups with partial-failure isolation and timeout stop", () => {
  test("isolates resolveBackend errors in linkUrls and recovers healthy siblings when one handle breaks a batch", async () => {
    let batchLinks = 0;
    let batchFields = 0;
    let batchClues = 0;
    const page = {
      resolveBackend: async (backend: number, frame: string, label: string) => {
        if (backend === 99) throw new CdpError("DOM.resolveNode", "No node with given id found");
        return new Element(frame, `obj-${backend}`, backend, label);
      },
      call: async (fn: string, args: unknown[]) => {
        const els = args as Element[];
        if (fn.includes("el.href")) {
          if (els.length > 1) {
            batchLinks += 1;
            if (els.some((el) => el.backendId === 2)) throw new CdpError("Runtime.callFunctionOn", "Cannot find object");
            return els.map((el) => (el.backendId === 4 ? { baseVal: "https://svg.test/4" } : `https://example.com/${el.backendId}`));
          }
          const el = els[0]!;
          if (el.backendId === 2) throw new CdpError("Runtime.callFunctionOn", "Cannot find object");
          return el.backendId === 4 ? { baseVal: "https://svg.test/4" } : `https://example.com/${el.backendId}`;
        }
        if (fn.includes("el.required === true")) {
          if (els.length > 1) {
            batchFields += 1;
            throw new CdpError("Runtime.callFunctionOn", "Rehome failed");
          }
          const el = els[0]!;
          if (el.backendId === 11) throw new CdpError("Runtime.callFunctionOn", "Stale");
          return { type: "email", value: `v-${el.backendId}`, required: true };
        }
        if (fn.includes("data-testid")) {
          if (els.length > 1) {
            batchClues += 1;
            throw new CdpError("Runtime.callFunctionOn", "Stale");
          }
          const el = els[0]!;
          if (el.backendId === 21) throw new CdpError("Runtime.callFunctionOn", "Stale");
          return { testid: `tid-${el.backendId}`, icon: null, alt: null };
        }
        return null;
      },
    } as unknown as Page;

    const links = [1, 99, 2, 3, 4].map((id) => new Node("link", `L${id}`, "", new Map(), id, [], `e${id}`, null, null, "F1"));
    await linkUrls(page, links, "F1");
    expect(batchLinks).toBe(1);
    expect(links[0]!.url).toBe("https://example.com/1");
    expect(links[1]!.url).toBe(null);
    expect(links[2]!.url).toBe(null);
    expect(links[3]!.url).toBe("https://example.com/3");
    expect(links[4]!.url).toEqual({ baseVal: "https://svg.test/4" } as unknown as string);

    const fields = [10, 11, 12].map((id) => new Node("textbox", `F${id}`, "", new Map([["inputType", "text"]]), id, [], `e${id}`, null, null, "F1"));
    await fieldValues(page, fields);
    expect(batchFields).toBe(1);
    expect(fields[0]!.value).toBe("v-10");
    expect(fields[1]!.value).toBe("");
    expect(fields[2]!.value).toBe("v-12");

    const buttons = [20, 21, 22].map((id) => new Node("button", "Edit", "", new Map(), id, [], `e${id}`, null, null, "F1"));
    const notes = await disambiguators(page, buttons, false);
    expect(batchClues).toBe(1);
    expect(notes.get(buttons[0]!)).toBe('testid "tid-20"');
    expect(notes.has(buttons[1]!)).toBe(false);
    expect(notes.get(buttons[2]!)).toBe('testid "tid-22"');
  });

  test("stops chunking without per-element fallback when a batch call times out on a hung page", async () => {
    let linkCalls = 0;
    let fieldCalls = 0;
    const page = {
      resolveBackend: async (backend: number, frame: string, label: string) => new Element(frame, `obj-${backend}`, backend, label),
      call: async (fn: string) => {
        if (fn.includes("el.href")) {
          linkCalls += 1;
          throw new BrowseError("timed out", null, "timeout");
        }
        if (fn.includes("el.required === true")) {
          fieldCalls += 1;
          throw new CdpError("Runtime.callFunctionOn", "page busy");
        }
        return null;
      },
    } as unknown as Page;

    const links = Array.from({ length: 130 }, (_, i) => new Node("link", `L${i}`, "", new Map(), i + 1, [], `e${i + 1}`, null, null, "F1"));
    await linkUrls(page, links, "F1");
    expect(linkCalls).toBe(1);

    const fields = Array.from({ length: 130 }, (_, i) => new Node("textbox", `F${i}`, "", new Map([["inputType", "text"]]), i + 1, [], `e${i + 1}`, null, null, "F1"));
    await fieldValues(page, fields);
    expect(fieldCalls).toBe(1);
  });
});

describe("Wave 26: authoritative commit verify, zero pre-commit ref mutation, and safe paired screenshot", () => {
  test("cmdSnapshot calls refreshFrames(true) once and does not mutate existing ref uniqueness when commit verify fails", async () => {
    let forcedRefreshes = 0;
    let loader = "L1";
    let flipOnCommit = false;
    const state = new State({} as never, {} as never);
    const page = {
      state,
      targetId: "T-snap",
      mainFrame: "F1",
      url: "https://example.com/page",
      frameTreeSettled: true,
      frames: new Map([["F1", { id: "F1", loader: "L1", url: "https://example.com/page", origin: "https://example.com" }]]),
      frameSessions: new Map(),
      mutationEpoch: 0,
      loader: () => loader,
      sessionFor: () => "S1",
      refreshFrames: async (force = false) => {
        if (force) {
          forcedRefreshes += 1;
          if (flipOnCommit) loader = `L-nav-${forcedRefreshes}`;
        }
      },
      elementsFrom: async (remote: unknown, frame: string, label: string) => {
        const oid = String((remote as Record<string, unknown>)?.["objectId"] ?? "");
        return oid === "boxless-7" ? [new Element(frame, "el-7", 7, label)] : [];
      },
      send: async (method: string) => {
        if (method === "Accessibility.getFullAXTree") {
          return {
            nodes: [
              { nodeId: "1", role: { value: "RootWebArea" }, name: { value: "Page" }, childIds: ["2", "3"] },
              { nodeId: "2", parentId: "1", role: { value: "button" }, name: { value: "Submit" }, backendDOMNodeId: 7, childIds: [] },
              ...(flipOnCommit ? [{ nodeId: "3", parentId: "1", role: { value: "button" }, name: { value: "Submit" }, backendDOMNodeId: 8, childIds: [] }] : []),
            ],
          };
        }
        return {};
      },
      call: async (fn: string) => {
        if (fn.includes("ardiaBrowseScopeElements")) return { modal: false, hits: 0, hidden: 0, closedHosts: 0 };
        if (fn.includes("ardiaBrowse.clickables")) return { known: [], hints: [], fresh: 0, title: "Page" };
        if (fn.includes("document.body")) return "";
        return { objectId: flipOnCommit ? "boxless-7" : "empty" };
      },
    } as unknown as Page;
    state.page = async () => page;

    const ctx = {
      state,
      options: {},
      env: {},
      path: (p: string) => p,
    } as never;

    const result = await cmdSnapshot(ctx, ["-i"]);
    expect(result.text).toContain("Submit");
    expect(forcedRefreshes).toBe(1);
    const knownBefore = state.knownRef(page, "F1", 7);
    expect(knownBefore?.unique).toBe(true);

    flipOnCommit = true;
    forcedRefreshes = 0;
    let caught: unknown = null;
    try {
      await cmdSnapshot(ctx, ["-i"]);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(String((caught as Error).message)).toContain("changed document");
    expect(knownBefore?.unique).toBe(true);
  });

  test("paired snapshot verifies identity before writing the screenshot file", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ardia-w26-pair-"));
    const target = path.join(tmp, "shot.png");
    let loader = "L1";
    let refreshes = 0;
    const state = new State({} as never, {} as never);
    const png1x1 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64");
    const page = {
      state,
      targetId: "T-pair",
      mainFrame: "F1",
      url: "https://example.com/page",
      frameTreeSettled: true,
      frames: new Map([["F1", { id: "F1", loader: "L1", url: "https://example.com/page", origin: "https://example.com" }]]),
      frameSessions: new Map(),
      mutationEpoch: 0,
      loader: () => loader,
      sessionFor: () => "S1",
      refreshFrames: async (force = false) => {
        if (force) {
          refreshes += 1;
          if (refreshes % 2 === 0) loader = `L-changed-${refreshes}`;
        }
      },
      elementsFrom: async () => [],
      send: async (method: string) => {
        if (method === "Accessibility.getFullAXTree") {
          return {
            nodes: [
              { nodeId: "1", role: { value: "RootWebArea" }, name: { value: "Page" }, childIds: ["2"] },
              { nodeId: "2", parentId: "1", role: { value: "button" }, name: { value: "Submit" }, backendDOMNodeId: 7, childIds: [] },
            ],
          };
        }
        if (method === "Page.getLayoutMetrics") return { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } };
        if (method === "Page.captureScreenshot") return { data: png1x1.toString("base64") };
        if (method === "DOM.getContentQuads") return { quads: [[0, 0, 10, 0, 10, 10, 0, 10]] };
        return {};
      },
      call: async (fn: string) => {
        if (fn.includes("ardiaBrowseScopeElements")) return { modal: false, hits: 0, hidden: 0, closedHosts: 0 };
        if (fn.includes("ardiaBrowse.clickables")) return { known: [], hints: [], fresh: 0, title: "Page" };
        if (fn.includes("ardiaPairWatch")) return true;
        if (fn.includes("document.body")) return "";
        return { objectId: "empty" };
      },
    } as unknown as Page;
    state.page = async () => page;

    const ctx = {
      state,
      options: {},
      env: {},
      path: (p: string) => p,
    } as never;

    let caught: unknown = null;
    try {
      await cmdSnapshot(ctx, ["--with-screenshot", target]);
    } catch (error) {
      caught = error;
    } finally {
      const wrote = fs.existsSync(target);
      fs.rmSync(tmp, { recursive: true, force: true });
      expect(caught).toBeInstanceOf(Error);
      expect(String((caught as Error).message)).toContain("changed document");
      expect(wrote).toBe(false);
    }
  });
});
