import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fillFormBatch } from "../src/browse/commands/act.ts";
import { BrowseError } from "../src/browse/daemon-errors.ts";
import { Input } from "../src/browse/input/input.ts";
import { cmdScreenshot } from "../src/browse/media/commands.ts";
import { encodePng, Image } from "../src/browse/media/png.ts";
import { clean as cleanMetrics } from "../src/browse/metrics.ts";
import { linkUrls } from "../src/browse/snapshot/collect.ts";
import { Node } from "../src/browse/snapshot/tree.ts";
import { controlCall, resetControlPool } from "../src/browse/state/apptabs.ts";
import { Element, Page } from "../src/browse/state/page.ts";
import { cleanup, rig } from "./m3/capture-helpers.ts";

describe("Wave 18: holistic CLI hardening", () => {
  test("ControlConn splits multi-line bursts exceeding MAX_LINE when each individual line is within limit", async () => {
    resetControlPool();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ardia-w18-ctl-"));
    const sockPath = path.join(tmp, "ardia.sock");
    const pad = "x".repeat(1_500_000);
    const server = net.createServer((socket) => {
      let buf = "";
      const ids: number[] = [];
      socket.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        for (let at = buf.indexOf("\n"); at >= 0; at = buf.indexOf("\n")) {
          const msg = JSON.parse(buf.slice(0, at)) as { id: number; method: string };
          buf = buf.slice(at + 1);
          if (msg.method === "hello") {
            socket.write(`${JSON.stringify({ id: msg.id, result: { app: "Ardia" } })}\n`);
          } else {
            ids.push(msg.id);
            if (ids.length === 3) {
              const burst = ids.map((id) => `${JSON.stringify({ id, result: { pad, id } })}\n`).join("");
              socket.write(burst);
            }
          }
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(sockPath, resolve));
    try {
      const results = await Promise.all([
        controlCall(sockPath, null, "devtools.styles", { tab: "t1" }, 5),
        controlCall(sockPath, null, "devtools.styles", { tab: "t2" }, 5),
        controlCall(sockPath, null, "devtools.styles", { tab: "t3" }, 5),
      ]);
      expect(results.length).toBe(3);
      for (const item of results) {
        expect(String((item as Record<string, unknown>)["pad"]).length).toBe(1_500_000);
      }
    } finally {
      resetControlPool();
      server.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("linkUrls deduplicates nested nodes and resolves each link exactly once", async () => {
    const calls: number[] = [];
    const page = {
      resolveBackend: async (backend: number) => {
        calls.push(backend);
        return { backendId: backend };
      },
      call: async (_fn: string, args: unknown[]) => `https://example.com/${(args[0] as { backendId: number }).backendId}`,
    } as unknown as Page;
    const leaf = new Node("link", "Go", "", new Map(), 42, [], "e1", null, null, "main");
    const parent = new Node("listitem", "", "", new Map(), 10, [leaf], null, null, null, "main");
    const list = new Node("list", "", "", new Map(), 9, [parent], null, null, null, "main");
    await linkUrls(page, [list, parent, leaf], "main");
    expect(calls).toEqual([42]);
    expect(leaf.url).toBe("https://example.com/42");
  });


  test("metrics allowlist preserves fill_form_repaired", () => {
    const cleaned = cleanMetrics(
      new Map<string, unknown>([
        ["fill_form_repaired", true],
      ]),
    );
    expect(cleaned.get("fill_form_repaired")).toBe(true);
  });

  test("page.forgetWorlds bumps mutationEpoch so cached snapshots cannot collide across world recreation", () => {
    const page = new Page({} as never, "t1");
    page.worlds.set("main", ["loader-1", 101, "ardia"]);
    const before = page.mutationEpoch;
    page.forgetWorlds(null, 101);
    expect(page.worlds.has("main")).toBe(false);
    expect(page.mutationEpoch).toBe(before + 1);
  });

  test("fillFormBatch repairStale rejects replacement with conflicting id/name even when placeholder matches", async () => {
    let locateCalls = 0;
    let objSeq = 0;
    let value = "";
    let sawConnectedCheck = false;
    const counts = { input: 0, beforeinput: 0, keydown: 0, keyup: 0 };
    const { ctx } = rig((method, params) => {
      if (method === "Runtime.callFunctionOn") {
        const fn = String(params["functionDeclaration"] ?? "");
        if (fn.includes("ariaLabel")) {
          const isSecond = locateCalls >= 2;
          return {
            result: {
              value: {
                tag: "input",
                type: "text",
                editable: true,
                disabled: false,
                value: isSecond ? "" : value,
                focused: true,
                connected: true,
                kind: null,
                shown: true,
                filter: false,
                ident: isSecond
                  ? { id: "other-field", name: "other", placeholder: "Enter value", ariaLabel: "", title: "" }
                  : { id: "email-field", name: "email", placeholder: "Enter value", ariaLabel: "", title: "" },
              },
            },
          };
        }
        if (fn === "(el) => Boolean(el && el.isConnected)") {
          sawConnectedCheck = true;
          return { result: { value: false } };
        }
        if (fn.includes("overlay: true")) {
          return {
            result: {
              value: {
                connected: true,
                overlay: false,
                holdsFocus: true,
                secret: false,
                hasValue: Boolean(value),
                counts: { ...counts },
                textReady: true,
              },
            },
          };
        }
        if (fn.includes("if (!held.text && initialText)")) {
          return {
            result: {
              value: {
                held: { text: value, chrome: false },
                holdsFocus: true,
                counts: { ...counts },
                textReady: true,
              },
            },
          };
        }
        if (fn.includes("if (holdsFocus && lastText)")) {
          return {
            result: {
              value: {
                holdsFocus: true,
                counts: { ...counts },
                textReady: true,
              },
            },
          };
        }
        if (fn.includes("ardiaBrowseInputWatch")) return { result: { value: { ...counts } } };
        if (fn.includes("visibilityState") || fn.includes("document.hasFocus()") || fn.includes("activeElement")) {
          return { result: { value: true } };
        }
        return { result: { value: { value, text: value, secret: false, editable: true } } };
      }
      if (method === "DOM.resolveNode") return { object: { objectId: `obj-${++objSeq}` } };
      if (method === "DOM.describeNode") return { node: { backendNodeId: locateCalls >= 2 ? 202 : 101 } };
      if (method === "Input.insertText") {
        value += String(params["text"] ?? "");
        counts.beforeinput += 1;
        counts.input += 1;
        return {};
      }
      if (method === "Input.dispatchKeyEvent") {
        const type = String(params["type"] ?? "");
        if (type === "keyDown" || type === "rawKeyDown") counts.keydown += 1;
        if (type === "keyUp") counts.keyup += 1;
        return {};
      }
      if (method === "DOM.focus") return {};
      return undefined;
    });
    const prevLocate = ctx.state.locate.bind(ctx.state);
    ctx.options["no_changes"] = false;
    ctx.options["settle_only"] = true;
    const activePage = await ctx.state.page();
    (activePage as unknown as { input: Input }).input = new Input(activePage);
    activePage.requireVisible = async () => {};
    ctx.state.locate = async (sel, pg) => {
      locateCalls += 1;
      const page = pg ?? activePage;
      return [page, { page, frame: page.mainFrame as string, backendId: locateCalls >= 2 ? 202 : 101, label: sel } as never];
    };
    try {
      let caught: unknown = null;
      try {
        await fillFormBatch(ctx, [["input:nth-of-type(1)", "a@b.com"]]);
      } catch (err) {
        caught = err;
      }
      expect(sawConnectedCheck).toBe(true);
      expect(locateCalls).toBe(2);
      expect(caught).toBeInstanceOf(BrowseError);
      expect((caught as BrowseError).code).toBe("element_replaced");
      expect((caught as BrowseError).text).toContain("different field");
    } finally {
      ctx.state.locate = prevLocate;
      cleanup();
    }
  });

  test("fillFormBatch repair stops with element_replaced if the field swaps to a different field on focus", async () => {
    let typedIntoReplacement = false;
    let value = "";
    const counts = { input: 0, beforeinput: 0, keydown: 0, keyup: 0 };
    let focusCount = 0;
    let sawFocusSwap = false;
    const argObjId = (params: Record<string, unknown>): string => {
      const args = params["arguments"];
      if (Array.isArray(args) && args.length > 0 && args[0] && typeof args[0] === "object") {
        const id = (args[0] as Record<string, unknown>)["objectId"];
        if (typeof id === "string") return id;
      }
      return String(params["objectId"] ?? "");
    };
    const { ctx } = rig((method, params) => {
      if (method === "DOM.resolveNode") {
        const backendNodeId = Number(params["backendNodeId"]);
        return { object: { objectId: `obj-${backendNodeId}` } };
      }
      if (method === "DOM.describeNode") {
        const objId = String(params["objectId"] ?? "");
        const backendNodeId = objId === "obj-200" ? 200 : objId === "obj-201" ? 201 : 202;
        return { node: { backendNodeId, nodeName: "INPUT" } };
      }
      if (method === "DOM.scrollIntoViewIfNeeded" || method === "DOM.focus") return {};
      if (method === "DOM.getBoxModel") return { model: { content: [10, 10, 110, 10, 110, 40, 10, 40] } };
      if (method === "Input.insertText") {
        if (sawFocusSwap) typedIntoReplacement = true;
        value += String(params["text"] ?? "");
        counts.beforeinput += 1;
        counts.input += 1;
        return {};
      }
      if (method === "Input.dispatchKeyEvent") {
        if (sawFocusSwap) typedIntoReplacement = true;
        const type = String(params["type"] ?? "");
        if (type === "keyDown" || type === "rawKeyDown") counts.keydown += 1;
        if (type === "keyUp") counts.keyup += 1;
        return {};
      }
      if (method === "Runtime.callFunctionOn") {
        const fn = String(params["functionDeclaration"] ?? "");
        const objId = argObjId(params);
        if (fn === "(el) => Boolean(el && el.isConnected)") {
          return { result: { value: objId !== "obj-200" } };
        }
        if (fn === "(el) => el.isConnected") {
          return { result: { value: objId !== "obj-201" } };
        }
        if (fn.includes("overlay: true")) {
          focusCount += 1;
          if (objId === "obj-201") {
            sawFocusSwap = true;
            return { result: { value: { connected: false } } };
          }
          return {
            result: {
              value: {
                connected: true,
                overlay: false,
                holdsFocus: true,
                secret: false,
                hasValue: Boolean(value),
                counts: { ...counts },
                textReady: true,
              },
            },
          };
        }
        if (fn.includes("activeElement") && fn.includes("keys.some")) {
          return { result: { type: "object", objectId: "obj-202" } };
        }
        if (fn.includes("ariaLabel")) {
          if (objId === "obj-202") {
            return {
              result: {
                value: {
                  editable: true,
                  disabled: false,
                  tag: "input",
                  type: "text",
                  kind: null,
                  secret: false,
                  value: "",
                  focused: true,
                  connected: true,
                  shown: true,
                  filter: false,
                  ident: { id: "wrong-field", name: "wrong", placeholder: "Enter value", ariaLabel: "", title: "", uniqueId: true, uniqueName: true, rootId: "doc" },
                },
              },
            };
          }
          return {
            result: {
              value: {
                editable: true,
                disabled: false,
                tag: "input",
                type: "text",
                kind: null,
                secret: false,
                value: objId === "obj-201" ? "" : value,
                focused: true,
                connected: true,
                shown: true,
                filter: false,
                ident: { id: "right-field", name: "right", placeholder: "Enter value", ariaLabel: "", title: "", uniqueId: true, uniqueName: true, rootId: "doc" },
              },
            },
          };
        }
        if (fn.includes("if (holdsFocus && lastText)")) {
          return { result: { value: { holdsFocus: true, counts: { ...counts }, textReady: true } } };
        }
        if (fn.includes("ardiaBrowseInputWatch")) return { result: { value: { ...counts } } };
        if (fn.includes("visibilityState") || fn.includes("document.hasFocus()") || fn.includes("activeElement")) {
          return { result: { value: true } };
        }
        return { result: { value: { value, text: value, secret: false, editable: true } } };
      }
      return undefined;
    });
    const prevLocate = ctx.state.locate.bind(ctx.state);
    ctx.options["no_changes"] = false;
    ctx.options["settle_only"] = true;
    try {
      const page = await ctx.state.page();
      (page as unknown as { input: Input }).input = new Input(page);
      page.requireVisible = async () => {};
      let locateCalls = 0;
      ctx.state.locate = async (sel, pg) => {
        locateCalls += 1;
        const targetPage = pg ?? page;
        const backendId = locateCalls === 1 ? 200 : 201;
        return [targetPage, new Element(targetPage.mainFrame as string, `obj-${backendId}`, backendId, sel)];
      };
      let thrown: unknown = null;
      try {
        await fillFormBatch(ctx, [["#right-field", "secret-token"]]);
      } catch (error) {
        thrown = error;
      }
      expect(focusCount).toBe(2);
      expect(sawFocusSwap).toBe(true);
      expect(thrown).toBeInstanceOf(BrowseError);
      expect((thrown as BrowseError).code).toBe("element_replaced");
      expect(typedIntoReplacement).toBe(false);
    } finally {
      ctx.state.locate = prevLocate;
      cleanup();
    }
  });

  test("cmdScreenshot --annotate and --marks finish annotations before starting Page.captureScreenshot", async () => {
    const order: string[] = [];
    const png2x2 = Buffer.from(encodePng(new Image(2, 2, new Uint8Array(16).fill(255)))).toString("base64");
    const shotDir = fs.mkdtempSync(path.join(os.tmpdir(), "ardia-w18-shot-"));
    const { ctx } = rig((method) => {
      if (method === "Page.getLayoutMetrics") {
        return {
          cssVisualViewport: { clientWidth: 800, clientHeight: 600, pageX: 0, pageY: 0, scale: 1 },
          cssLayoutViewport: { clientWidth: 800, clientHeight: 600, pageX: 0, pageY: 0 },
          cssContentSize: { width: 800, height: 600 },
          visualViewport: { clientWidth: 800, clientHeight: 600, pageX: 0, pageY: 0, scale: 1 },
        };
      }
      if (method === "Accessibility.getFullAXTree") {
        order.push("ax_done");
        return { nodes: [] };
      }
      if (method === "Page.captureScreenshot") {
        order.push("capture");
        return { data: png2x2 };
      }
      if (method === "Runtime.callFunctionOn" || method === "Runtime.evaluate") {
        return { result: { value: { clientWidth: 800, clientHeight: 600, scrollX: 0, scrollY: 0, dpr: 1 } } };
      }
      return undefined;
    });
    try {
      const page = await ctx.state.page();
      const origSend = page.send.bind(page);
      page.send = async (method, params, opts) => {
        if (method === "Accessibility.getFullAXTree") {
          order.push("ax_start");
          await new Promise((r) => setTimeout(r, 15));
        }
        return origSend(method, params, opts);
      };
      await cmdScreenshot(ctx, ["--annotate", path.join(shotDir, "a.png")]);
      expect(order.indexOf("ax_start")).toBeGreaterThan(-1);
      expect(order.indexOf("ax_done")).toBeGreaterThan(order.indexOf("ax_start"));
      expect(order.indexOf("capture")).toBeGreaterThan(order.indexOf("ax_done"));

      order.length = 0;
      await cmdScreenshot(ctx, ["--marks", path.join(shotDir, "m.png")]);
      expect(order.indexOf("ax_start")).toBeGreaterThan(-1);
      expect(order.indexOf("ax_done")).toBeGreaterThan(order.indexOf("ax_start"));
      expect(order.indexOf("capture")).toBeGreaterThan(order.indexOf("ax_done"));
    } finally {
      cleanup();
      fs.rmSync(shotDir, { recursive: true, force: true });
    }
  });
});
