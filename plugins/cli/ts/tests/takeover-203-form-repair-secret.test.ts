import { describe, expect, test } from "bun:test";
import { fillFormBatch } from "../src/browse/commands/act.ts";
import { fill } from "../src/browse/act/fields.ts";
import { OVERLAY_INPUT } from "../src/browse/act/choices.ts";
import { READ_FIELD, SECRET_PROBE } from "../src/browse/act/readback.ts";
import { BrowseError } from "../src/browse/daemon-errors.ts";
import { Input } from "../src/browse/input/input.ts";
import { ACTIONS_REPLACEMENT } from "../src/browse/js/index.ts";
import { Element, type Page } from "../src/browse/state/page.ts";
import { isSecret, markSecret } from "../src/browse/state/secrets.ts";
import { cleanup, rig } from "./m3/capture-helpers.ts";

const MAIN = "FRAME-MAIN";
const CHILD = "FRAME-CHILD";
const SECRET_TEXT = "hunter2-latched";

type Ident = { id: string; name: string };
type Write = { method: string; swapped: boolean; replacementSecret: boolean };
type Scenario = {
  original: number;
  replacement: number;
  replacementFrame: string;
  replacementIdent: Ident;
  postFocusSecret: boolean;
  replacedOnFocus: boolean;
  loaderFlipsOnWrite?: boolean;
};

const FIELD_IDENT: Ident = { id: "pw", name: "pw" };

function objectIdOf(params: Record<string, unknown>): string {
  const args = params["arguments"];
  if (Array.isArray(args) && args.length > 0 && args[0] && typeof args[0] === "object") {
    const id = (args[0] as Record<string, unknown>)["objectId"];
    if (typeof id === "string") return id;
  }
  return String(params["objectId"] ?? "");
}

function backendOf(objectId: string): number {
  return Number(objectId.replace(/^obj-/u, ""));
}

function formRig(scenario: Scenario) {
  const writes: Write[] = [];
  const readSecrets: { backend: number; latched: unknown }[] = [];
  let swapped = false;
  let value = "";
  let mainLoader = "LOADER-MAIN";
  const counts = { input: 0, beforeinput: 0, keydown: 0, keyup: 0 };
  let page: Page | null = null;
  const replacementSecret = (): boolean => {
    if (page === null) return false;
    return isSecret(page.state, page, scenario.replacementFrame, page.loader(scenario.replacementFrame), scenario.replacement);
  };
  const facts = (objectId: string) => {
    const backend = backendOf(objectId);
    const ident = backend === scenario.replacement ? scenario.replacementIdent : FIELD_IDENT;
    return {
      editable: true,
      disabled: false,
      tag: "input",
      type: "text",
      kind: null,
      value: backend === scenario.replacement ? "" : value,
      focused: true,
      connected: true,
      shown: true,
      filter: false,
      ident: { ...ident, placeholder: "", ariaLabel: "", title: "", uniqueId: true, uniqueName: true, rootId: "doc" },
    };
  };
  const built = rig((method, params) => {
    if (method === "Page.getFrameTree") {
      return {
        frameTree: {
          frame: { id: MAIN, loaderId: mainLoader, url: "http://127.0.0.1/login.html", securityOrigin: "http://127.0.0.1", name: "" },
          childFrames: [{ frame: { id: CHILD, parentId: MAIN, loaderId: "LOADER-CHILD", url: "http://127.0.0.1/child.html", securityOrigin: "http://127.0.0.1", name: "" } }],
        },
      };
    }
    if (method === "DOM.resolveNode") return { object: { objectId: `obj-${Number(params["backendNodeId"])}` } };
    if (method === "DOM.describeNode") return { node: { backendNodeId: backendOf(String(params["objectId"] ?? "")), nodeName: "INPUT" } };
    if (method === "DOM.scrollIntoViewIfNeeded" || method === "DOM.focus") return {};
    if (method === "DOM.getBoxModel") return { model: { content: [10, 10, 110, 10, 110, 40, 10, 40] } };
    if (method === "Input.insertText" || method === "Input.dispatchKeyEvent") {
      writes.push({ method, swapped, replacementSecret: replacementSecret() });
      if (method === "Input.insertText" && scenario.loaderFlipsOnWrite && mainLoader === "LOADER-MAIN") {
        mainLoader = "LOADER-MAIN-NEXT";
        page?.onEvent("Page.frameNavigated", { frame: { id: MAIN, loaderId: mainLoader, url: "http://127.0.0.1/login.html", securityOrigin: "http://127.0.0.1", name: "" } });
      }
      if (method === "Input.insertText") {
        value += String(params["text"] ?? "");
        counts.beforeinput += 1;
        counts.input += 1;
      } else {
        const type = String(params["type"] ?? "");
        if (type === "keyDown" || type === "rawKeyDown") counts.keydown += 1;
        if (type === "keyUp") counts.keyup += 1;
      }
      return {};
    }
    if (method === "Runtime.callFunctionOn") {
      const fn = String(params["functionDeclaration"] ?? "");
      const objectId = objectIdOf(params);
      const backend = backendOf(objectId);
      if (fn === "(el) => Boolean(el && el.isConnected)") return { result: { value: backend !== scenario.original } };
      if (fn === "(el) => el.isConnected") return { result: { value: !(swapped && backend === scenario.original) } };
      if (fn === ACTIONS_REPLACEMENT) return { result: { type: "object", objectId: `obj-${scenario.replacement}` } };
      if (fn === OVERLAY_INPUT) return { result: { type: "object", subtype: "null", value: null } };
      if (fn === SECRET_PROBE) return { result: { value: false } };
      if (fn === READ_FIELD) {
        const args = params["arguments"] as { value?: unknown }[];
        readSecrets.push({ backend, latched: args[1]?.value });
        return { result: { value: { value: "•".repeat(value.length), text: "", secret: true, editable: true } } };
      }
      if (fn.includes("overlay: true")) {
        if (scenario.replacedOnFocus && backend === scenario.original) {
          swapped = true;
          return { result: { value: { connected: false } } };
        }
        return {
          result: {
            value: {
              connected: true,
              overlay: false,
              holdsFocus: true,
              secret: backend === scenario.original ? scenario.postFocusSecret : false,
              hasValue: false,
              counts: { ...counts },
              textReady: true,
            },
          },
        };
      }
      if (fn.includes("ariaLabel")) return { result: { value: facts(objectId) } };
      if (fn.includes("if (holdsFocus && lastText)")) return { result: { value: { holdsFocus: true, counts: { ...counts }, textReady: true } } };
      if (fn.includes("ardiaBrowseInputWatch")) return { result: { value: { ...counts } } };
      if (fn.includes("visibilityState") || fn.includes("document.hasFocus()") || fn.includes("activeElement")) return { result: { value: true } };
      return { result: { value: { value: "", text: "", secret: false, editable: true } } };
    }
    return undefined;
  });
  return {
    ...built,
    writes,
    readSecrets,
    markSwapped: () => {
      swapped = true;
    },
    isSwapped: () => swapped,
    attach: async () => {
      page = await built.ctx.state.page();
      (page as unknown as { input: Input }).input = new Input(page);
      page.requireVisible = async () => {};
      await page.refreshFrames(true);
      return page;
    },
  };
}

async function caught(run: Promise<unknown>): Promise<unknown> {
  try {
    await run;
  } catch (error) {
    return error;
  }
  return null;
}

async function batchRun(scenario: Scenario) {
  const form = formRig(scenario);
  const { ctx } = form;
  ctx.options["no_changes"] = false;
  ctx.options["settle_only"] = true;
  const page = await form.attach();
  let locateCalls = 0;
  ctx.state.locate = async (sel, pg) => {
    locateCalls += 1;
    const target = pg ?? page;
    if (locateCalls === 1) return [target, new Element(MAIN, `obj-${scenario.original}`, scenario.original, sel)];
    form.markSwapped();
    return [target, new Element(scenario.replacementFrame, `obj-${scenario.replacement}`, scenario.replacement, sel)];
  };
  let result: unknown = null;
  const error = await caught(
    fillFormBatch(ctx, [["#pw", SECRET_TEXT]]).then((done) => {
      result = done;
    }),
  );
  return { form, page, error, result, locateCalls };
}

describe("takeover #203: form repair keeps the latched secret and the field's document and identity", () => {
  test("fillForm: a field latched secret after focus marks its replacement secret before the first write", async () => {
    try {
      const { form, page, error, result, locateCalls } = await batchRun({
        original: 200,
        replacement: 201,
        replacementFrame: MAIN,
        replacementIdent: FIELD_IDENT,
        postFocusSecret: true,
        replacedOnFocus: false,
      });
      expect(error).toBeNull();
      expect(locateCalls).toBe(2);
      expect(isSecret(page.state, page, MAIN, page.loader(MAIN), 200)).toBe(true);
      const repairWrites = form.writes.filter((write) => write.swapped);
      expect(repairWrites.length).toBeGreaterThan(0);
      expect(repairWrites.every((write) => write.replacementSecret)).toBe(true);
      const repairReads = form.readSecrets.filter((read) => read.backend === 201);
      expect(repairReads.length).toBeGreaterThan(0);
      expect(repairReads.every((read) => read.latched === true)).toBe(true);
      expect(JSON.stringify(result)).not.toContain(SECRET_TEXT);
    } finally {
      cleanup();
    }
  });

  test("fillForm: a document that changed during the write is never repaired into, so the old document's secret can't leak", async () => {
    try {
      const { form, page, result, locateCalls } = await batchRun({
        original: 230,
        replacement: 231,
        replacementFrame: MAIN,
        replacementIdent: FIELD_IDENT,
        postFocusSecret: true,
        replacedOnFocus: false,
        loaderFlipsOnWrite: true,
      });
      expect(page.loader(MAIN)).toBe("LOADER-MAIN-NEXT");
      expect(locateCalls).toBe(1);
      expect(form.writes.filter((write) => write.swapped)).toEqual([]);
      expect(JSON.stringify(result ?? null)).not.toContain(SECRET_TEXT);
    } finally {
      cleanup();
    }
  });

  test("fillForm: a replacement that now resolves in a different document is refused before any write", async () => {
    try {
      const { form, error } = await batchRun({
        original: 210,
        replacement: 211,
        replacementFrame: CHILD,
        replacementIdent: FIELD_IDENT,
        postFocusSecret: true,
        replacedOnFocus: false,
      });
      expect(error).toBeInstanceOf(BrowseError);
      expect((error as BrowseError).code).toBe("element_replaced");
      expect((error as BrowseError).text).not.toContain(SECRET_TEXT);
      expect(form.writes.filter((write) => write.swapped)).toEqual([]);
    } finally {
      cleanup();
    }
  });

  test("fillForm: a replacement with a different identity is refused before any write", async () => {
    try {
      const { form, error } = await batchRun({
        original: 220,
        replacement: 221,
        replacementFrame: MAIN,
        replacementIdent: { id: "other", name: "other" },
        postFocusSecret: true,
        replacedOnFocus: false,
      });
      expect(error).toBeInstanceOf(BrowseError);
      expect((error as BrowseError).code).toBe("element_replaced");
      expect(form.writes.filter((write) => write.swapped)).toEqual([]);
    } finally {
      cleanup();
    }
  });

  test("fill: a field latched secret whose node is replaced on focus marks the replacement secret before the first write", async () => {
    try {
      const form = formRig({
        original: 300,
        replacement: 301,
        replacementFrame: MAIN,
        replacementIdent: FIELD_IDENT,
        postFocusSecret: false,
        replacedOnFocus: true,
      });
      const page = await form.attach();
      markSecret(page.state, page, MAIN, page.loader(MAIN), 300);
      const given = new Element(MAIN, "obj-300", 300, "#pw");
      const known = { editable: true, disabled: false, tag: "input", type: "text", kind: null, value: "", focused: true, connected: true, shown: true, filter: false };
      const [retargeted, , readback] = await fill(page, given, SECRET_TEXT, false, null, known);
      expect(retargeted).toBe(true);
      const writes = form.writes.filter((write) => write.swapped);
      expect(writes.length).toBeGreaterThan(0);
      expect(writes.every((write) => write.replacementSecret)).toBe(true);
      expect(form.readSecrets.filter((read) => read.backend === 301).every((read) => read.latched === true)).toBe(true);
      expect(JSON.stringify(readback ?? null)).not.toContain(SECRET_TEXT);
    } finally {
      cleanup();
    }
  });

  test("fill: a replacement in a navigated document is refused before any write", async () => {
    try {
      const form = formRig({
        original: 310,
        replacement: 311,
        replacementFrame: MAIN,
        replacementIdent: FIELD_IDENT,
        postFocusSecret: false,
        replacedOnFocus: true,
      });
      const page = await form.attach();
      markSecret(page.state, page, MAIN, page.loader(MAIN), 310);
      const realRefresh = page.refreshFrames.bind(page);
      page.refreshFrames = async (force = false) => {
        const frames = await realRefresh(force);
        const main = frames.get(MAIN);
        if (main !== undefined && form.isSwapped()) (main as { loader: string | null }).loader = "LOADER-NAVIGATED";
        return frames;
      };
      const given = new Element(MAIN, "obj-310", 310, "#pw");
      const known = { editable: true, disabled: false, tag: "input", type: "text", kind: null, value: "", focused: true, connected: true, shown: true, filter: false };
      const error = await caught(fill(page, given, SECRET_TEXT, false, null, known));
      expect(error).toBeInstanceOf(BrowseError);
      expect((error as BrowseError).code).toBe("element_replaced");
      expect(form.writes).toEqual([]);
    } finally {
      cleanup();
    }
  });

  test("fill: a replacement with a different identity is refused under a field guard before any write", async () => {
    try {
      const form = formRig({
        original: 320,
        replacement: 321,
        replacementFrame: MAIN,
        replacementIdent: { id: "other", name: "other" },
        postFocusSecret: false,
        replacedOnFocus: true,
      });
      const page = await form.attach();
      markSecret(page.state, page, MAIN, page.loader(MAIN), 320);
      const given = new Element(MAIN, "obj-320", 320, "#pw");
      const known = { editable: true, disabled: false, tag: "input", type: "text", kind: null, value: "", focused: true, connected: true, shown: true, filter: false };
      const guard = {
        followsOverlay: true,
        assert: (candidate: Record<string, unknown>) => {
          const ident = candidate["ident"] as Ident | undefined;
          if (ident?.id !== FIELD_IDENT.id) throw new BrowseError("#pw was replaced by a different field, so nothing more was typed into it", null, "element_replaced");
        },
      };
      const error = await caught(fill(page, given, SECRET_TEXT, false, null, known, false, guard));
      expect(error).toBeInstanceOf(BrowseError);
      expect((error as BrowseError).code).toBe("element_replaced");
      expect(form.writes).toEqual([]);
    } finally {
      cleanup();
    }
  });
});
