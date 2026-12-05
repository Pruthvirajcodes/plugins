import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import "./libc-loaded.ts";
import "../src/browse/commands/all.ts";
import { drag } from "../src/browse/act/drag.ts";
import { click, PREPARE_ACTION } from "../src/browse/act/pointer.ts";
import { Ctx } from "../src/browse/commands/ctx.ts";
import { dispatch } from "../src/browse/commands/index.ts";
import { currentOrNew } from "../src/browse/commands/shared.ts";
import { elementBox } from "../src/browse/commands/tabs.ts";
import { Element } from "../src/browse/state/page.ts";
import { FakeBrowser, LOADER, MAIN, stateWith } from "./m3/core-helpers.ts";

describe("open after tab <user-tab-id> never navigates the user's tab", () => {
  function browserWithUserTab(): [FakeBrowser, ReturnType<typeof stateWith>] {
    const browser = new FakeBrowser((method, params) => {
      if (method === "Target.createTarget") return { targetId: "MINE" };
      if (method === "Target.getTargets") {
        return {
          targetInfos: [
            { targetId: "USER", type: "page", url: "https://user.example/doc", title: "User Doc" },
            ...(params["filter"] === undefined ? [{ targetId: "MINE", type: "page", url: "about:blank", title: "" }] : []),
          ],
        };
      }
      if (method === "Page.navigate") return { frameId: MAIN, loaderId: LOADER };
      if (method === "Runtime.callFunctionOn") {
        const source = String(params["functionDeclaration"]);
        if (source.includes("readyState")) return { result: { value: "complete" } };
        if (source.includes("visibilityState")) return { result: { value: false } };
        if (source.includes("document.title")) return { result: { value: "Opened" } };
      }
      return undefined;
    });
    const state = stateWith(browser, ["USER"]);
    state.tabIds.set("USER", "t1");
    return [browser, state];
  }

  test("batch tab <user-tab-id> then open <url> opens a new background tab and leaves the user's tab untouched", async () => {
    const [browser, state] = browserWithUserTab();
    const ctx = new Ctx(state, { no_changes: true }, "/", {}, null, "batch");
    const result = await dispatch(ctx, "batch", ["tab t1", "open https://dest.example/page"]);
    expect(result.failed).toBe(false);
    expect(browser.methods()).toContain("Target.createTarget");
    expect(state.current).toBe("MINE");
    expect(state.opened.has("MINE")).toBe(true);
    expect(state.opened.has("USER")).toBe(false);
    const userSession = browser.sent.find((entry) => entry.method === "Target.attachToTarget" && entry.params["targetId"] === "USER");
    expect(userSession).toBeDefined();
    expect(browser.sent.filter((entry) => entry.method === "Page.navigate" && entry.session === "SESSION-1")).toEqual([]);
    const results = (result.data as { results: { result: Record<string, unknown> | null }[] }).results;
    expect(results[1]?.result?.["left"]).toBe("t1");
    expect(results[1]?.result?.["background"]).toBe(true);
  });

  test("tab <own-tab-id> then open <url> still navigates the session's own tab", async () => {
    const [browser, state] = browserWithUserTab();
    state.opened.add("USER");
    await dispatch(new Ctx(state, { no_changes: true }, "/", {}, null, "tab"), "tab", ["t1"]);
    const result = await dispatch(new Ctx(state, { no_changes: true }, "/", {}, null, "open"), "open", ["https://dest.example/page"]);
    expect(browser.methods()).not.toContain("Target.createTarget");
    expect(state.current).toBe("USER");
    expect((result.data as Record<string, unknown>)["left"]).toBeUndefined();
    expect(browser.sent.filter((entry) => entry.method === "Page.navigate" && entry.session === "SESSION-1")).toHaveLength(1);
  });

  test("currentOrNew after tab <user-tab-id> opens a new background tab instead of reusing the user's tab", async () => {
    const [browser, state] = browserWithUserTab();
    await dispatch(new Ctx(state, { no_changes: true }, "/", {}, null, "tab"), "tab", ["t1"]);
    const page = await currentOrNew(new Ctx(state, { no_changes: true }, "/", {}, null, "vitals"));
    expect(browser.methods()).toContain("Target.createTarget");
    expect(page.targetId).toBe("MINE");
    expect(state.current).toBe("MINE");
  });
});

describe("pointerdown preventDefault triggers count as delivered for clicks and pointer drags", () => {
  function pointerOnlyBrowser(): [FakeBrowser, ReturnType<typeof stateWith>] {
    const counts = { mousedown: 0, mouseup: 0, pointerdown: 0, pointerup: 0, click: 0, mousemove: 0, keydown: 0, keyup: 0, wheel: 0, beforeinput: 0, input: 0, dragstart: 0, dragend: 0, drop: 0, activeFrame: false };
    const browser = new FakeBrowser((method, params) => {
      if (method === "Input.dispatchMouseEvent") {
        if (params["type"] === "mousePressed") counts.pointerdown += 1;
        if (params["type"] === "mouseReleased") counts.pointerup += 1;
        if (params["type"] === "mouseMoved") counts.mousemove += 1;
        return {};
      }
      if (method === "DOM.getContentQuads") return { quads: [[10, 10, 90, 10, 90, 40, 10, 40]] };
      if (method === "Runtime.callFunctionOn") {
        const source = String(params["functionDeclaration"]);
        if (source === PREPARE_ACTION) {
          return {
            result: {
              value: { connected: true, native: false, aria: false, shown: true, width: 1280, height: 800, moved: false, animating: false, box: true, cover: null, x: 50, y: 25, top: [50, 25], counts: { ...counts } },
            },
          };
        }
        if (source.includes("ardiaBrowseInputWatch")) return { result: { value: { ...counts } } };
        if (source.includes("draggable")) return { result: { value: false } };
        if (source.includes("visibilityState")) return { result: { value: false } };
        if (source.includes("isConnected")) return { result: { value: true } };
      }
      return undefined;
    });
    const state = stateWith(browser, ["T1"]);
    state.current = "T1";
    state.opened.add("T1");
    return [browser, state];
  }

  test("click on a Radix-style trigger that cancels pointerdown succeeds without mousedown or mouseup", async () => {
    const [, state] = pointerOnlyBrowser();
    const page = await state.page("T1");
    const trigger = new Element(page.mainFrame as string, "OBJ-TRIGGER", 101, "@e1");
    await expect(click(page, trigger, false)).resolves.toBeUndefined();
  });

  test("pointer-event drag that cancels pointerdown succeeds without mousedown or mouseup", async () => {
    const [, state] = pointerOnlyBrowser();
    const page = await state.page("T1");
    const source = new Element(page.mainFrame as string, "OBJ-SRC", 101, "@e1");
    const target = new Element(page.mainFrame as string, "OBJ-DST", 102, "@e2");
    await expect(drag(page, source, target, false)).resolves.toEqual({ html5: false });
  });
});

describe("cross-origin iframe DOM commands target the iframe's CDP session", () => {
  async function pageWithOopif(browser: FakeBrowser) {
    const state = stateWith(browser, ["T1"]);
    state.current = "T1";
    state.opened.add("T1");
    const page = await state.page("T1");
    page.frames.set("CHILD-FRAME", {
      id: "CHILD-FRAME",
      url: "https://upload.other.example/form",
      loader: "LOADER-CHILD",
      parent: page.mainFrame,
      name: "uploader",
      origin: "https://upload.other.example",
    });
    page.oopifs.set("OOPIF-SESSION", { root: "CHILD-FRAME", parentSession: page.session as string });
    page.frameSessions.set("CHILD-FRAME", "OOPIF-SESSION");
    state.frames.set("T1", "CHILD-FRAME");
    return { state, page };
  }

  test("upload inside an OOPIF sends DOM.setFileInputFiles to the iframe session, not the main frame", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ardia-upload-oopif-"));
    const file = path.join(dir, "sample.jpg");
    fs.writeFileSync(file, "fake-jpg");
    try {
      const seen: { method: string; params: Record<string, unknown>; session: string | null }[] = [];
      const browser = new FakeBrowser((method, params, session) => {
        seen.push({ method, params, session });
        if (method === "DOM.setFileInputFiles") {
          if (session !== "OOPIF-SESSION") throw new Error("DOM.setFileInputFiles: Node is not a file input element");
          return {};
        }
        return undefined;
      });
      const { state, page } = await pageWithOopif(browser);
      const fileInput = new Element("CHILD-FRAME", "OBJ-FILE", 4242, "#files");
      state.locate = async () => [page, fileInput];

      const ctx = new Ctx(state, { no_changes: true }, dir, {}, null, "upload");
      const result = await dispatch(ctx, "upload", ["#files", "sample.jpg"]);
      expect(result.failed).toBe(false);
      const calls = seen.filter((entry) => entry.method === "DOM.setFileInputFiles");
      expect(calls).toHaveLength(1);
      expect(calls[0]?.session).toBe("OOPIF-SESSION");
      expect(calls[0]?.params["backendNodeId"]).toBe(4242);
      expect(calls[0]?.params["files"]).toEqual([fs.realpathSync(file)]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("highlight, elementBox, and nested frame lookup inside an OOPIF send DOM/Overlay commands to the iframe session", async () => {
    const seen: { method: string; params: Record<string, unknown>; session: string | null }[] = [];
    const browser = new FakeBrowser((method, params, session) => {
      seen.push({ method, params, session });
      if (method === "DOM.getContentQuads") return { quads: [[5, 6, 45, 6, 45, 26, 5, 26]] };
      if (method === "DOM.describeNode") return { node: { frameId: "GRANDCHILD-FRAME" } };
      return undefined;
    });
    const { state, page } = await pageWithOopif(browser);
    page.frames.set("GRANDCHILD-FRAME", {
      id: "GRANDCHILD-FRAME",
      url: "https://nested.other.example/inner",
      loader: "LOADER-GRANDCHILD",
      parent: "CHILD-FRAME",
      name: "inner",
      origin: "https://nested.other.example",
    });
    const target = new Element("CHILD-FRAME", "OBJ-BTN", 777, "#btn");
    state.locate = async () => [page, target];

    await dispatch(new Ctx(state, { no_changes: true }, "/", {}, null, "highlight"), "highlight", ["#btn"]);
    const highlight = seen.filter((entry) => ["DOM.enable", "Overlay.enable", "Overlay.highlightNode"].includes(entry.method));
    expect(highlight.map((entry) => [entry.method, entry.session])).toEqual([
      ["DOM.enable", "OOPIF-SESSION"],
      ["Overlay.enable", "OOPIF-SESSION"],
      ["Overlay.highlightNode", "OOPIF-SESSION"],
    ]);

    const box = await elementBox(page, target);
    expect(box).toEqual([5, 6, 45, 26]);
    const quads = seen.filter((entry) => entry.method === "DOM.getContentQuads");
    expect(quads[0]?.session).toBe("OOPIF-SESSION");

    const frameResult = await dispatch(new Ctx(state, { no_changes: true }, "/", {}, null, "frame"), "frame", ["#btn"]);
    expect(frameResult.failed).toBe(false);
    const described = seen.filter((entry) => entry.method === "DOM.describeNode");
    expect(described[0]?.session).toBe("OOPIF-SESSION");
  });
});
