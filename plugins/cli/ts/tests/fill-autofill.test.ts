import { describe, expect, test } from "bun:test";
import { fill, trimAutofillSuffix } from "../src/browse/act/fields.ts";
import { Input } from "../src/browse/input/input.ts";
import { Element, type Page } from "../src/browse/state/page.ts";

type FakeField = {
  isConnected: boolean;
  tagName: string;
  type: string;
  value: string;
  selectionStart: number | null;
  selectionEnd: number | null;
  autofilled: boolean;
  attributes: Record<string, string>;
  events: string[];
  getAttribute(name: string): string | null;
  hasAttribute(name: string): boolean;
  matches(selector: string): boolean;
  setSelectionRange(start: number, end: number): void;
  dispatchEvent(event: Event): boolean;
};

function fakeField(initial: Partial<FakeField> = {}): FakeField {
  return {
    isConnected: true,
    tagName: "INPUT",
    type: "text",
    value: "",
    selectionStart: 0,
    selectionEnd: 0,
    autofilled: false,
    attributes: {},
    events: [],
    getAttribute(name: string) {
      return this.attributes[name] ?? null;
    },
    hasAttribute(name: string) {
      return name in this.attributes;
    },
    matches(selector: string) {
      if (selector === ":-internal-autofill-previewed") throw new SyntaxError("unknown pseudo");
      return this.autofilled && (selector === ":autofill" || selector === ":-webkit-autofill");
    },
    setSelectionRange(start: number, end: number) {
      this.selectionStart = start;
      this.selectionEnd = end;
    },
    dispatchEvent(event: Event) {
      this.events.push(event.type);
      return true;
    },
    ...initial,
  };
}

function runInPage(fn: string, el: FakeField, args: unknown[], combo: string | null): unknown {
  const valueSetter = {
    set(this: FakeField, value: string) {
      this.value = value;
    },
  };
  const scope = { ardiaBrowse: { comboKind: () => combo } };
  const exec = new Function("globalThis", "ardiaBrowse", "HTMLInputElement", "Event", `return (${fn});`);
  const prototype = Object.defineProperty({}, "value", valueSetter);
  return (exec(scope, scope.ardiaBrowse, { prototype }, Event) as (target: FakeField, expected: string) => unknown)(el, String(args[1] ?? ""));
}

function bindInput(page: Page): void {
  const input = new Input(page);
  input.bind(null);
  (page as unknown as { input: Input }).input = input;
}

function trimPage(el: FakeField, combo: string | null = null): { page: Page; sent: string[] } {
  const sent: string[] = [];
  const page = {
    mainFrame: "MAIN",
    async call(fn: string, args: unknown[] = []) {
      return fn.includes(":autofill") ? runInPage(fn, el, args, combo) : null;
    },
    async send(method: string) {
      sent.push(method);
      return {};
    },
  } as unknown as Page;
  return { page, sent };
}

const field = new Element("MAIN", "OBJ-1", 1, 'input "Name"');

type Completion = { text: string; autofilled: boolean };

async function fillText(text: string, completion: Completion | null, setup: Partial<FakeField> = {}, combo: string | null = null) {
  const el = fakeField(setup);
  const counts = { beforeinput: 0, input: 0, keydown: 0, keyup: 0 };
  const calls: string[] = [];
  const sent: string[] = [];
  const typed = (piece: string) => {
    const start = el.selectionStart ?? el.value.length;
    const end = el.selectionEnd ?? el.value.length;
    el.value = el.value.slice(0, start) + piece + el.value.slice(end);
    el.selectionStart = el.value.length;
    el.selectionEnd = el.value.length;
    if (completion !== null && completion.text.startsWith(el.value) && el.value.length < completion.text.length) {
      el.selectionStart = el.value.length;
      el.value = completion.text;
      el.selectionEnd = completion.text.length;
      el.autofilled = completion.autofilled;
    }
  };
  const page = {
    mainFrame: "MAIN",
    state: { secrets: new Map(), frames: new Map() },
    frames: new Map([["MAIN", { id: "MAIN", loader: "L1", parent: null, url: "https://app.test/", name: "", origin: "https://app.test" }]]),
    loader: () => "L1",
    async refreshFrames() {},
    async requireVisible() {},
    async focusElement() {},
    async hidden() {
      return false;
    },
    async call(fn: string, args: unknown[] = []) {
      calls.push(fn);
      if (fn.includes("ardiaBrowse.info")) return { tag: "input", type: el.type, editable: true, disabled: false, value: el.value, focused: true };
      if (fn.includes("ardiaBrowseInputWatch")) return { ...counts };
      if (fn.includes(":autofill")) return runInPage(fn, el, args, combo);
      if (fn.includes("el.isConnected")) return true;
      if (fn.includes("maxLength")) {
        return { tag: "input", type: el.type, value: el.value, length: el.value.length, secret: false, maxLength: -1, autocomplete: "", hint: "", combo };
      }
      if (fn.includes("activeElement")) return true;
      return null;
    },
    async send(method: string, params: Record<string, unknown> = {}) {
      sent.push(`${method}:${String(params["key"] ?? "")}`);
      if (method === "Input.insertText") {
        counts.beforeinput += 1;
        counts.input += 1;
        typed(String(params["text"] ?? ""));
      }
      if (method === "Input.dispatchKeyEvent") {
        if (params["type"] === "rawKeyDown" || params["type"] === "keyDown") {
          counts.keydown += 1;
          if (typeof params["text"] === "string") {
            counts.input += 1;
            typed(params["text"]);
          }
        }
        if (params["type"] === "keyUp") counts.keyup += 1;
      }
      return {};
    },
  } as unknown as Page;
  bindInput(page);
  const [, , readback] = await fill(page, field, text, false);
  return { el, readback, calls, sent };
}

describe("fill removes only a completion the browser's autofill added", () => {
  test("an autofilled suffix is replaced by the typed text in one page call, with input and change events and no Backspace", async () => {
    const el = fakeField({ value: "alice@example.com", selectionStart: 5, selectionEnd: 17, autofilled: true });
    const { page, sent } = trimPage(el);
    expect(await trimAutofillSuffix(page, field, "alice")).toBe("trimmed");
    expect(el.value).toBe("alice");
    expect(el.events).toEqual(["input", "change"]);
    expect(sent).toEqual([]);
  });

  test("a selected suffix the site completed inline, with no autofill mark, is left alone", async () => {
    const el = fakeField({ value: "alice@example.com", selectionStart: 5, selectionEnd: 17 });
    const { page, sent } = trimPage(el);
    expect(await trimAutofillSuffix(page, field, "alice")).toBe("skipped");
    expect(el.value).toBe("alice@example.com");
    expect(el.events).toEqual([]);
    expect(sent).toEqual([]);
  });

  test("comboboxes, typeaheads, datalist inputs, aria-autocomplete inputs and textareas are never trimmed, even when marked autofilled", async () => {
    const cases: [Partial<FakeField>, string | null][] = [
      [{ attributes: { role: "combobox" } }, null],
      [{ attributes: { list: "suggestions" } }, null],
      [{ attributes: { "aria-autocomplete": "inline" } }, null],
      [{ attributes: { "aria-autocomplete": "both" } }, null],
      [{ tagName: "TEXTAREA" }, null],
      [{}, "typeahead"],
    ];
    for (const [setup, combo] of cases) {
      const el = fakeField({ value: "alice@example.com", selectionStart: 5, selectionEnd: 17, autofilled: true, ...setup });
      const { page } = trimPage(el, combo);
      expect(await trimAutofillSuffix(page, field, "alice")).toBe("skipped");
      expect(el.value).toBe("alice@example.com");
    }
  });

  test("a value that doesn't start with the typed text is never touched", async () => {
    const el = fakeField({ value: "(555) 123-4567", autofilled: true });
    const { page } = trimPage(el);
    expect(await trimAutofillSuffix(page, field, "5551234567")).toBe("skipped");
    expect(el.value).toBe("(555) 123-4567");
  });

  test("a collapsed or moved selection can't make the trim delete typed text", async () => {
    const el = fakeField({ value: "alice@example.com", selectionStart: 3, selectionEnd: 3, autofilled: true });
    const { page, sent } = trimPage(el);
    expect(await trimAutofillSuffix(page, field, "alice")).toBe("trimmed");
    expect(el.value).toBe("alice");
    expect(sent).toEqual([]);
  });

  test("a detached field is left alone", async () => {
    const el = fakeField({ value: "alice@example.com", autofilled: true, isConnected: false });
    const { page } = trimPage(el);
    expect(await trimAutofillSuffix(page, field, "alice")).toBe("skipped");
  });

  test("fill ends with the typed text when the browser autofills a completion after it", async () => {
    const { el, readback, sent } = await fillText("alice", { text: "alice@example.com", autofilled: true });
    expect(el.value).toBe("alice");
    expect(readback?.status).toBe("ok");
    expect(sent.filter((entry) => entry.endsWith(":Backspace"))).toEqual([]);
  });

  test("fill keeps a site's own inline completion and reports what the field holds", async () => {
    const { el, readback, calls } = await fillText("alice", { text: "alice@example.com", autofilled: false });
    expect(el.value).toBe("alice@example.com");
    expect(readback?.status).toBe("did_not_commit");
    expect(calls.filter((fn) => fn.includes(":autofill"))).toHaveLength(1);
  });

  test("fill on a typeahead never calls the trim, even when the field reads as autofilled", async () => {
    const { el, calls } = await fillText("alice", { text: "alice@example.com", autofilled: true }, {}, "typeahead");
    expect(el.value).toBe("alice@example.com");
    expect(calls.filter((fn) => fn.includes(":autofill"))).toEqual([]);
  });

  test("fill reports what the field holds after a trim the page's own input handler overrides", async () => {
    const { el, readback } = await fillText(
      "alice",
      { text: "alice@example.com", autofilled: true },
      {
        dispatchEvent(this: FakeField, event: Event) {
          this.events.push(event.type);
          if (event.type === "input") this.value = "bob";
          return true;
        },
      },
    );
    expect(el.value).toBe("bob");
    expect(readback?.status).toBe("did_not_commit");
    expect(readback?.held).toBe("bob");
  });

  test("a fill the browser doesn't complete reads the field once and makes no trim call", async () => {
    const { el, readback, calls } = await fillText("alice", null);
    expect(el.value).toBe("alice");
    expect(readback?.status).toBe("ok");
    expect(calls.filter((fn) => fn.includes(":autofill"))).toEqual([]);
    expect(calls.filter((fn) => fn.includes("maxLength"))).toHaveLength(1);
  });

  test("does not run autofill trimming on secret password fields during fill", async () => {
    const called: string[] = [];
    const counts = { beforeinput: 0, input: 0, keydown: 0, keyup: 0 };
    const page = {
      mainFrame: "MAIN",
      state: { secrets: new Map(), frames: new Map() },
      frames: new Map([["MAIN", { id: "MAIN", loader: "L1", parent: null, url: "https://app.test/", name: "", origin: "https://app.test" }]]),
      loader: () => "L1",
      async refreshFrames() {},
      async requireVisible() {},
      async focusElement() {},
      async hidden() {
        return false;
      },
      async call(fn: string) {
        called.push(fn);
        if (fn.includes("ardiaBrowse.info")) return { tag: "input", type: "password", editable: true, disabled: false, value: "", focused: true };
        if (fn.includes("ardiaBrowseInputWatch")) return { ...counts };
        if (fn.includes("el.isConnected")) return true;
        if (fn.includes("maxLength")) return { tag: "input", type: "password", value: null, length: 3, secret: true, maxLength: -1, autocomplete: "", hint: "", combo: null };
        if (fn.includes("activeElement")) return true;
        return null;
      },
      async send(method: string, params: Record<string, unknown> = {}) {
        if (method === "Input.dispatchKeyEvent") {
          if (params["type"] === "rawKeyDown" || params["type"] === "keyDown") counts.keydown += 1;
          if (params["type"] === "keyUp") counts.keyup += 1;
        }
        return {};
      },
    } as unknown as Page;
    bindInput(page);
    await fill(page, field, "abc", false);
    expect(called.some((fn) => fn.includes(":autofill"))).toBe(false);
  });
});
