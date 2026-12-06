import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { rebound, SHORT_VALUE_FLAGS, VALUE_FLAGS_TAKEN } from "../src/browse/commands/batch.ts";
import { asksHelp } from "../src/browse/commands/index.ts";
import { labelShaped } from "../src/browse/commands/act.ts";
import { type Field, fieldLine, fieldSpecs, formSummary, maskedValue, rowsText, secretFacts, shownInvalid, splitTop } from "../src/browse/commands/extract.ts";
import { absoluteUrls, contentOf, DEADLINE, FETCH_ALL, fetchedOf, fetchedText, MAX_CHARS, NOT_STARTED, overallSeconds, share } from "../src/browse/commands/read-urls.ts";
import { refsOf } from "../src/browse/snapshot/collect.ts";
import { type Ref, Refs, sameScope, type Snapshots } from "../src/browse/state/refs.ts";
import { Element, type Page } from "../src/browse/state/page.ts";
import { checkedState } from "../src/browse/commands/read.ts";
import { StaleRef, Usage } from "../src/browse/daemon-errors.ts";
import { MAX_TITLE } from "../src/browse/commands/read-urls.ts";
import { stepsData, stepsText } from "../src/browse/script/script.ts";
import { compactTree, type Trimmed } from "../src/browse/snapshot/compact.ts";
import { type Lineage, lineages, Node } from "../src/browse/snapshot/tree.ts";
import { placeEndpointFlags } from "../src/endpoint-flags.ts";

function text(name: string): Node {
  return new Node("StaticText", name);
}

function control(role: string, name: string, ref: string, value = "", children: Node[] = []): Node {
  return new Node(role, name, value, new Map(), 1, children, ref);
}

function lines(nodes: readonly Node[], depth = 0): string[] {
  return nodes.flatMap((node) => [`${"  ".repeat(depth)}${node.role}${node.name ? ` "${node.name}"` : ""}`, ...lines(node.children, depth + 1)]);
}

test("a stale ref is rebound only where it is a selector", () => {
  expect(rebound(["click", "@e14"], "e14", "e352")).toEqual(["click", "@e352"]);
  expect(rebound(["fill", "ref=e14", "x"], "e14", "e352")).toEqual(["fill", "ref=e352", "x"]);
  expect(rebound(["fill", "[ref=e14]", "x"], "e14", "e352")).toEqual(["fill", "[ref=e352]", "x"]);
  expect(rebound(["fill", "--selector=@e14", "x"], "e14", "e352")).toEqual(["fill", "--selector=@e352", "x"]);
  expect(rebound(["click", "e14"], "e14", "e352")).toEqual(["click", "e352"]);
  expect(rebound(["fill", "@e5", "e14"], "e14", "e352")).toBeNull();
  expect(rebound(["drag", "@e1", "@e14"], "e14", "e352")).toEqual(["drag", "@e1", "@e352"]);
  expect(rebound(["click", "#save"], "e14", "e352")).toBeNull();
  expect(rebound(["fill", "@e14", "@e14"], "e14", "e352")).toEqual(["fill", "@e352", "@e14"]);
  expect(rebound(["type", "@e14", "ref=e14"], "e14", "e352")).toEqual(["type", "@e352", "ref=e14"]);
  expect(rebound(["select", "@e14", "@e14"], "e14", "e352")).toEqual(["select", "@e352", "@e14"]);
  expect(rebound(["click", "--", "@e14"], "e14", "e352")).toEqual(["click", "--", "@e352"]);
  expect(rebound(["fill", "-s", "@e14", "--", "@e14"], "e14", "e352")).toEqual(["fill", "-s", "@e352", "--", "@e14"]);
  expect(rebound(["eval", "@e14"], "e14", "e352")).toBeNull();
  expect(rebound(["press", "@e14", "Enter"], "e14", "e352")).toEqual(["press", "@e352", "Enter"]);
  expect(rebound(["press", "e14"], "e14", "e352")).toBeNull();
  expect(rebound(["get", "text", "@e14"], "e14", "e352")).toEqual(["get", "text", "@e352"]);
  expect(rebound(["fill", "-s", "@e14", "@e14"], "e14", "e352")).toEqual(["fill", "-s", "@e352", "@e14"]);
  expect(rebound(["fill", "--selector=@e14", "@e14"], "e14", "e352")).toEqual(["fill", "--selector=@e352", "@e14"]);
  expect(rebound(["fill", "-s", "#name", "@e14"], "e14", "e352")).toBeNull();
  expect(rebound(["fill", "-s", "@e14", "--selector=@e14"], "e14", "e352")).toEqual(["fill", "-s", "@e352", "--selector=@e14"]);
  expect(rebound(["fill", "-s", "@e14", "-s", "@e14"], "e14", "e352")).toEqual(["fill", "-s", "@e352", "-s", "@e14"]);
  expect(rebound(["type", "--delay", "10", "@e14", "hello"], "e14", "e352")).toEqual(["type", "--delay", "10", "@e352", "hello"]);
  expect(rebound(["click", "--button", "right", "@e14"], "e14", "e352")).toEqual(["click", "--button", "right", "@e352"]);
  expect(rebound(["scroll", "down", "300", "-s", "@e14"], "e14", "e352")).toEqual(["scroll", "down", "300", "-s", "@e352"]);
  expect(rebound(["get", "attr", "name", "-s", "@e14"], "e14", "e352")).toEqual(["get", "attr", "name", "-s", "@e352"]);
  expect(rebound(["click", "-s", "#current", "-s", "@e14"], "e14", "e352")).toEqual(["click", "-s", "#current", "-s", "@e352"]);
  expect(rebound(["click", "-s", "@e14", "-s", "#current"], "e14", "e352")).toBeNull();
  expect(rebound(["click", "--selector=#a", "--selector=@e14"], "e14", "e352")).toEqual(["click", "--selector=#a", "--selector=@e352"]);
  expect(rebound(["fill", "--no-humanize", "-s", "@e14", "@e14"], "e14", "e352")).toEqual(["fill", "--no-humanize", "-s", "@e352", "@e14"]);
  expect(rebound(["fill", "@e14", "-s", "@e14"], "e14", "e352")).toEqual(["fill", "@e352", "-s", "@e14"]);
  expect(rebound(["diff", "snapshot", "-s", "@e14", "-b", "--selector=@e14"], "e14", "e352")).toEqual(["diff", "snapshot", "-s", "@e352", "-b", "--selector=@e14"]);
  expect(rebound(["diff", "snapshot", "--baseline", "-s", "-s", "@e14"], "e14", "e352")).toEqual(["diff", "snapshot", "--baseline", "-s", "-s", "@e352"]);
  expect(rebound(["snapshot", "-d", "@e14", "-s", "@e14"], "e14", "e352")).toEqual(["snapshot", "-d", "@e14", "-s", "@e352"]);
  expect(rebound(["wait", "-t", "@e14"], "e14", "e352")).toBeNull();
  expect(rebound(["wait", "@e14", "-t", "x"], "e14", "e352")).toEqual(["wait", "@e352", "-t", "x"]);
  expect(rebound(["type", "@e14", "--delay", "@e14"], "e14", "e352")).toEqual(["type", "@e352", "--delay", "@e14"]);
});

function ref(id: string, extra: Partial<Ref> = {}): Ref {
  return { id, instance: "i", target: "T", frame: "F", loader: "L", generation: 1, backend: 1, role: "button", name: "Delete", unique: true, context: [], scope: "[]", ancestors: [10], ...extra };
}

class FakeRefs extends Refs {
  instance: string | null = "i";
  readonly pages = new Map<string, Page>();
  targetInfos = new Map<string, Record<string, unknown>>();
  async page(): Promise<Page> {
    throw new Error("unused");
  }
}

function seenBefore(...known: Ref[]): FakeRefs {
  const state = new FakeRefs();
  for (const each of known) state.noteSeen(FAKE_PAGE, each.frame, [each.backend, ...(each.ancestors ?? [])]);
  state.generation = 1;
  return state;
}

const FAKE_PAGE = {
  targetId: "T",
  loader: () => "L",
  frameSessions: new Map(),
  frames: new Map([["F", { loader: "L" }], ["OTHER", { loader: "L" }]]),
  resolveBackend: async (backend: number, frame: string, label: string) => new Element(frame, `OBJ${backend}`, backend, label),
  call: async () => true,
} as unknown as Page;

function placed(nodes: readonly Node[], up: Lineage | null = null): void {
  for (const node of nodes) {
    if (up !== null) lineages.set(node, up);
    placed(node.children, node.backend === null ? up : { backend: node.backend, up });
  }
}

test("addRef keeps verified uniqueness and scope only for the same role and name", () => {
  const state = new FakeRefs();
  const element = new Element("F", "OBJ", 7, "@x");
  const id = state.addRef(FAKE_PAGE, element, "button", "Delete");
  state.refs.set(id, { ...(state.refs.get(id) as Ref), unique: true, scope: JSON.stringify(["dialog#F#11:Confirm"]), context: [["dialog", "Confirm"]] });
  expect(state.addRef(FAKE_PAGE, element, "button", "Delete")).toBe(id);
  expect(state.refs.get(id)?.unique).toBe(true);
  expect(state.refs.get(id)?.scope).toBe(JSON.stringify(["dialog#F#11:Confirm"]));
  state.addRef(FAKE_PAGE, element, "textbox", "Delete");
  const renamed = state.refs.get(id) as Ref;
  expect(renamed.role).toBe("textbox");
  expect(renamed.unique).toBe(false);
  expect(renamed.scope).toBeUndefined();
  expect(renamed.context).toEqual([]);
  state.refs.set(id, { ...renamed, unique: true, scope: "[]" });
  state.addRef(FAKE_PAGE, element, "textbox", "Remove");
  expect(state.refs.get(id)?.unique).toBe(false);
  expect(state.refs.get(id)?.scope).toBeUndefined();
  expect(sameScope(state.refs.get(id) as Ref, { ...renamed, unique: true, scope: "[]" })).toBe(false);
  state.refs.set(id, { ...(state.refs.get(id) as Ref), role: "button", name: "Delete", unique: true, scope: "[]" });
  state.addRef(FAKE_PAGE, element, "button", "");
  expect(state.refs.get(id)?.name).toBe("");
  expect(state.refs.get(id)?.unique).toBe(false);
  expect(state.refs.get(id)?.scope).toBeUndefined();
  state.refs.set(id, { ...(state.refs.get(id) as Ref), name: "Delete", unique: true, scope: "[]" });
  state.addRef(FAKE_PAGE, element);
  expect(state.refs.get(id)?.name).toBe("Delete");
  expect(state.refs.get(id)?.unique).toBe(true);
});

class LivePageRefs extends FakeRefs {
  override targetInfos = new Map<string, Record<string, unknown>>([["T", {}]]);
  override async page(): Promise<Page> {
    return {
      ...FAKE_PAGE,
      refreshFrames: async () => {},
      resolveBackend: async (backend: number, frame: string, label: string) => (backend === 30 ? new Element(frame, "MAIN", backend, label) : null),
    } as unknown as Page;
  }
}

test("a ref whose name was cleared never follows another button with its old name", async () => {
  const state = new LivePageRefs();
  const element = new Element("F", "OBJ", 21, "@x");
  const id = state.addRef(FAKE_PAGE, element, "button", "Delete");
  state.refs.set(id, { ...(state.refs.get(id) as Ref), unique: true, scope: "[]", context: [] });
  state.addRef(FAKE_PAGE, element, "button", "");
  const other = framed(new Node("main", "", "", new Map(), 30, [control("button", "Delete", "e40")]), "F");
  await withTree([other], async () => {
    const error = await state.resolveRef(id).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(StaleRef);
    expect((error as StaleRef).successor).toBeNull();
    expect((error as StaleRef).text).not.toContain("is now @");
  });
  const kept = new LivePageRefs();
  const keptId = kept.addRef(FAKE_PAGE, new Element("F", "OBJ2", 22, "@y"), "button", "Delete");
  kept.noteSeen(FAKE_PAGE, "F", [22, 30]);
  kept.generation = 1;
  kept.refs.set(keptId, { ...(kept.refs.get(keptId) as Ref), unique: true, scope: "[]", context: [], ancestors: [30], generation: 1 });
  await withTree([other], async () => {
    const error = (await kept.resolveRef(keptId).catch((caught: unknown) => caught)) as StaleRef;
    expect(error.successor).toBe("e40");
  });
});

function withTree(tree: Node[], run: () => Promise<void>): Promise<void> {
  const kept = Refs.snapshots;
  placed(tree);
  const fake: Snapshots = {
    collect: async () => tree,
    refsOf: (state, page, nodes) => refsOf(state, page, nodes as Node[]),
    walk: (nodes) => (function* walk(list: readonly Node[]): Generator<Node> {
      for (const node of list) {
        yield node;
        yield* walk(node.children);
      }
    })(nodes as Node[]),
  };
  Refs.snapshots = fake;
  return run().finally(() => {
    Refs.snapshots = kept;
  });
}

function framed(node: Node, frame: string): Node {
  node.frame = frame;
  for (const child of node.children) framed(child, frame);
  return node;
}

test("a redrawn ref is followed only as a unique match in the same frame, dialog and container", async () => {
  const inDialog = ref("e5", { scope: JSON.stringify(["dialog#F#11:Confirm"]), context: [["dialog", "Confirm"]], ancestors: [11] });
  const background = framed(new Node("main", "", "", new Map(), 10, [control("button", "Delete", "e9")]), "F");
  await withTree([background], async () => {
    const state = seenBefore(inDialog, ref("e5"));
    const fromDialog = await state.redrawnAll(FAKE_PAGE, inDialog);
    expect(fromDialog.unique?.id).toBe("e9");
    expect(fromDialog.followable).toBeNull();
    expect((await state.redrawnAll(FAKE_PAGE, ref("e5"))).followable?.id).toBe("e9");
    expect((await state.redrawnAll(FAKE_PAGE, ref("e5", { unique: false }))).followable).toBeNull();
  });
  const dialog = framed(new Node("dialog", "Confirm", "", new Map(), 11, [control("button", "Delete", "e10")]), "F");
  await withTree([dialog], async () => {
    expect((await seenBefore(inDialog).redrawnAll(FAKE_PAGE, inDialog)).followable?.id).toBe("e10");
  });
  const reopened = framed(new Node("dialog", "Confirm", "", new Map(), 99, [control("button", "Delete", "e13")]), "F");
  await withTree([reopened], async () => {
    const other = await seenBefore(inDialog).redrawnAll(FAKE_PAGE, inDialog);
    expect(other.unique?.id).toBe("e13");
    expect(other.followable).toBeNull();
  });
  const otherFrame = framed(new Node("main", "", "", new Map(), 12, [control("button", "Delete", "e11")]), "OTHER");
  await withTree([otherFrame], async () => {
    expect((await seenBefore(ref("e5")).redrawnAll(FAKE_PAGE, ref("e5"))).followable).toBeNull();
  });
  const otherForm = framed(new Node("form", "Billing", "", new Map(), 13, [control("button", "Delete", "e12")]), "F");
  await withTree([otherForm], async () => {
    expect((await seenBefore(ref("e5")).redrawnAll(FAKE_PAGE, ref("e5", { context: [["form", "Shipping"]] }))).followable).toBeNull();
  });
  expect(sameScope(ref("a"), ref("b"))).toBe(true);
  expect(sameScope(ref("a", { unique: false }), ref("b"))).toBe(false);
  expect(sameScope(ref("a"), ref("b", { target: "T2" }))).toBe(false);
  expect(sameScope(ref("a"), ref("b", { loader: "L2" }))).toBe(false);
});

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? sources(full) : full.endsWith(".ts") ? [full] : [];
  });
}

test("rebound knows every value-taking flag the browse commands parse, long and short", () => {
  const text = sources(join(import.meta.dir, "..", "src", "browse")).map((file) => readFileSync(file, "utf8")).join("\n");
  const valued = new Set([...text.matchAll(/"(--[a-z0-9-]+)": "(?:value|multi)"/gu)].map((match) => match[1] as string));
  valued.delete("--selector");
  expect([...valued].filter((flag) => !VALUE_FLAGS_TAKEN.has(flag)).sort()).toEqual([]);
  const known = new Set(Object.values(SHORT_VALUE_FLAGS).flat());
  const shorts = [...text.matchAll(/"(-[a-zA-Z])": "(--[a-z0-9-]+)"/gu)].filter((match) => valued.has(match[2] as string)).map((match) => match[1] as string);
  expect([...new Set(shorts)].filter((flag) => !known.has(flag)).sort()).toEqual([]);
});

test("a stale ref error carries its successor and matches without changing its message", () => {
  const error = new StaleRef("e14", "the element was removed from the page");
  expect(error.text).toBe("Stale ref @e14: the element was removed from the page. Run `ardia browse snapshot -i` again and use the new refs");
  expect(error.successor).toBeNull();
  expect(error.matches).toEqual([]);
  expect(error.ambiguous).toBe(false);
  expect(error.staleRef).toBe("e14");
  expect(error.code).toBe("stale_ref");
});

test("the lean snapshot drops labels and values that repeat a control, and lifts list and row wrappers", () => {
  const tree = [
    new Node("form", "", "", new Map(), 1, [
      new Node("LabelText", "", "", new Map(), 2, [text("Full name")]),
      control("textbox", "Full name", "e11"),
      new Node("LabelText", "", "", new Map(), 3, [text("Email "), control("textbox", "Email", "e12", "a@b.c", [text("a@b.c")])]),
      control("combobox", "Country", "e16", "Mexico", [new Node("MenuListPopup", "", "", new Map(), 4, [control("option", "Canada", "e17"), control("option", "Mexico", "e18")])]),
      new Node("table", "", "", new Map(), 5, [new Node("rowgroup", "", "", new Map(), 6, [new Node("row", "", "", new Map(), 7, [new Node("cell", "Mug")])])]),
      text("Shipping is free"),
    ]),
  ];
  const trimmed: Trimmed = { lines: 0 };
  const lean = lines(compactTree(tree, true, trimmed));
  expect(lean).toEqual([
    "form",
    '  textbox "Full name"',
    '  textbox "Email"',
    '  combobox "Country"',
    '    option "Canada"',
    '    option "Mexico"',
    "  table",
    "    row",
    '      cell "Mug"',
    '  StaticText "Shipping is free"',
  ]);
  expect(trimmed.lines).toBeGreaterThan(5);
  const full = lines(compactTree(tree));
  expect(full).toContain("  LabelText");
  expect(full).toContain("    MenuListPopup");
  expect(full.length).toBeGreaterThan(lean.length);
});

test("query --fields splits on top-level commas and reads @attributes", () => {
  expect(splitTop('name=h2, price=.price,url=a[href*=","]@href')).toEqual(["name=h2", "price=.price", 'url=a[href*=","]@href']);
  expect(fieldSpecs(["name=h2,url=a@href", "img=@src", ".title"])).toEqual([
    { key: "name", selector: "h2", attribute: null },
    { key: "url", selector: "a", attribute: "href" },
    { key: "img", selector: null, attribute: "src" },
    { key: ".title", selector: ".title", attribute: null },
  ]);
  expect(fieldSpecs(['tag=a[data-x="a=b"]'])).toEqual([{ key: "tag", selector: 'a[data-x="a=b"]', attribute: null }]);
  expect(() => fieldSpecs(["=h2"])).toThrow(Usage);
  expect(rowsText(".card", 2, false, [{ name: "Red Mug" }, { name: "Blue Cup" }])).toBe('2 rows for .card:\n{"name": "Red Mug"}\n{"name": "Blue Cup"}');
  expect(rowsText(".card", 1, true, [{ name: "Red Mug" }]).split("\n")[0]).toBe("1 rows for .card, and more match (--limit 2 for more):");
  expect(rowsText(".none", 0, false, [])).toBe("No visible matches for .none");
});

test("form lines show role, label, state, validation and ref, and mask secrets", () => {
  const field = (extra: Partial<Field>): Field => ({
    ref: "e1", role: "textbox", label: "Email", type: "email", name: "email", value: "", checked: null, disabled: false, required: true, readonly: false, invalid: "Please fill out this field.", options: null, ...extra,
  });
  expect(fieldLine(field({}))).toBe('- textbox "Email" [type=email, required, invalid: Please fill out this field., ref=e1]: (empty)');
  expect(fieldLine(field({ role: "radio", type: "radio", label: "Pro", name: "plan", checked: false, required: false, invalid: "" }))).toBe('- radio "Pro" [checked=false, group=plan, ref=e1]');
  expect(fieldLine(field({ role: "combobox", type: "select", label: "Country", value: "Mexico", options: 2, required: false, invalid: "" }))).toBe('- combobox "Country" [ref=e1]: Mexico (of 2)');
  expect(formSummary([field({}), field({ required: false, invalid: "", value: "x" })])).toBe("form: 2 fields, 1 required, 1 required and empty, 1 invalid");
  expect(formSummary([field({ required: false, invalid: "", value: "x" })], "fields")).toBe("form: 1 field; more past the first 200: narrow with -s <selector>");
  expect(formSummary([field({ required: false, invalid: "", value: "x" })], "candidates")).toBe("form: 1 field; stopped after 5,000 candidates: narrow with -s <selector>");
  expect(maskedValue({ type: "password", value: "hunter2", label: "Password" })).toBe("••••");
  expect(maskedValue({ type: "text", value: "4111 1111 1111 1111", label: "Number" })).toBe("••••");
  expect(maskedValue({ type: "text", value: "123456", label: "One-time code" })).toBe("••••");
  expect(maskedValue({ type: "text", value: "Ana", label: "Name" })).toBe("Ana");
  expect(maskedValue({ type: "checkbox", value: null, label: "Terms" })).toBeNull();
  expect(maskedValue({ type: "text", value: "831245", label: "Code", autocomplete: "ONE-TIME-CODE" })).toBe("••••");
  expect(maskedValue({ type: "text", value: "x", label: "Pin", autocomplete: "Current-Password" })).toBe("••••");
  expect(secretFacts({ type: "text", value: "hunter22", label: "Shown" }, true)).toBe(true);
  expect(maskedValue({ type: "text", value: "hunter22", label: "Shown" }, secretFacts({ type: "text", value: "hunter22", label: "Shown" }, true))).toBe("••••");
  const leaky = { type: "password", value: "hunter22", label: "Password", invalid: "hunter22 is too short" };
  expect(shownInvalid(leaky, secretFacts(leaky))).toBe("invalid");
  expect(shownInvalid({ type: "email", value: "", label: "Email", invalid: "Please fill out this field." }, false)).toBe("Please fill out this field.");
  expect(shownInvalid({ type: "password", value: "", label: "Password", invalid: "" }, true)).toBe("");
});

test("read-urls resolves addresses, turns HTML into text and reports each failure on its own", () => {
  expect(absoluteUrls(["/p/1", "https://a.example/x"], "http://127.0.0.1:8000/list")).toEqual(["http://127.0.0.1:8000/p/1", "https://a.example/x"]);
  expect(() => absoluteUrls(["javascript:alert(1)"], "http://127.0.0.1/")).toThrow(Usage);
  expect(() => absoluteUrls(["/p/1"], "about:blank")).toThrow(Usage);
  const html = contentOf("<html><title>P1</title><nav>menu</nav><h1>Product</h1><p>Details.</p><script>x()</script></html>", "text/html");
  expect(html).toEqual({ content: "# Product\n\nDetails.", title: "P1" });
  expect(contentOf('{"a": 1}', "application/json").content).toBe('{"a": 1}');
  const good = fetchedOf({ url: "http://x/p", finalUrl: "http://x/p", status: 200, ok: true, contentType: "text/plain", body: "a".repeat(1000), binary: false, truncated: false }, "http://x", 400);
  expect(good.error).toBeNull();
  expect(good.truncated).toBe(true);
  expect(good.content.length).toBe(400);
  expect(good.chars).toBe(1000);
  const missing = fetchedOf({ url: "http://x/m", status: 404, ok: false, contentType: "text/html", body: "<p>nope</p>", binary: false }, "http://x", 400);
  expect(missing.error).toBe("HTTP 404");
  const blocked = fetchedOf({ url: "https://other/x", error: "Failed to fetch" }, "http://x", 400);
  expect(blocked.error).toContain("`ardia browse read <url>` loads it in a tab");
  expect(fetchedOf({ url: "http://x/t", error: "timeout" }, "http://x", 400).error).toBe("timed out");
  expect(fetchedOf({ url: "http://x/i.png", status: 200, contentType: "image/png", binary: true }, "http://x", 400).error).toContain("isn't text");
  const shown = fetchedText([good, missing, blocked], "http://x", 0.25);
  expect(shown.split("\n")[0]).toBe("read-urls: 1 of 3 read in 250 ms, from http://x with its cookies");
  expect(shown).toContain("## [2] ✗ http://x/m: HTTP 404");
  expect(shown).toContain("[cut at 400 of 1,000 characters; --max-chars or --full shows more]");
  expect(share(12000, 3, null)).toBe(4000);
  expect(share(12000, 100, null)).toBe(400);
  expect(share(12000, 3, 50)).toBe(50);
  const huge = fetchedOf({ url: "http://x/h", status: 200, contentType: "text/plain", body: "b".repeat(MAX_CHARS + 500), binary: false }, "http://x", 0);
  expect(huge.content.length).toBe(MAX_CHARS);
  expect(huge.truncated).toBe(true);
  const titled = fetchedOf({ url: "http://x/t", status: 200, contentType: "text/html", body: `<title>${"t".repeat(201_000)}</title><p>body</p>`, binary: false }, "http://x", 0);
  expect(titled.title.length).toBeLessThanOrEqual(300);
  expect(titled.truncated).toBe(true);
  expect(titled.content).toBe("body");
  const narrow = fetchedOf({ url: "http://x/n", status: 200, contentType: "text/html", body: `<title>${"t".repeat(MAX_TITLE)}</title><p>body</p>`, binary: false }, "http://x", 20);
  expect(narrow.title.length).toBeLessThanOrEqual(20);
  expect(narrow.title.length + narrow.content.length).toBeLessThanOrEqual(20);
  expect(narrow.truncated).toBe(true);
  const long = fetchedOf({ url: "http://x/l", status: 200, contentType: "text/html", body: `<title>${"t".repeat(250)}</title><p>${"b".repeat(MAX_CHARS)}</p>`, binary: false }, "http://x", 0);
  expect(long.title.length + long.content.length).toBeLessThanOrEqual(MAX_CHARS);
  expect(long.truncated).toBe(true);
  expect(fetchedOf({ url: "http://x/s", error: DEADLINE }, "http://x", 400, 30).error).toContain("30 s limit for the whole command");
  expect(fetchedOf({ url: "http://x/q", error: NOT_STARTED }, "http://x", 400, 30).error).toContain("not fetched");
  expect(overallSeconds(50, 6, 15)).toBe(75);
  expect(overallSeconds(3, 1, 12)).toBe(36);
  expect(overallSeconds(2, 6, 15)).toBe(15);
});

test("read-urls' concurrent streams never decode past the shared byte budget", async () => {
  const drips = [0, 1, 2].map(() =>
    Bun.serve({
      port: 0,
      fetch() {
        const stream = new ReadableStream({
          async start(controller) {
            controller.enqueue(new TextEncoder().encode("d"));
            await Bun.sleep(200);
            controller.enqueue(new TextEncoder().encode("d".repeat(99)));
            controller.close();
          },
        });
        return new Response(stream, { headers: { "content-type": "text/plain" } });
      },
    }),
  );
  try {
    const run = (0, eval)(FETCH_ALL) as (...args: unknown[]) => Promise<Record<string, unknown>[]>;
    const out = await run(drips.map((server) => `http://127.0.0.1:${server.port}/drip`), 1000, 100, 3, 4000, 4000);
    expect(out.every((item) => item["error"] === undefined)).toBe(true);
    expect(out.map((item) => String(item["body"]).length).reduce((sum, size) => sum + size, 0)).toBeLessThanOrEqual(100);
    expect(out.some((item) => item["truncated"] === true)).toBe(true);
  } finally {
    for (const server of drips) server.stop(true);
  }
});

test("read-urls' page loop stops at its deadline with partial results, and caps bytes per address and in all", async () => {
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/slow") {
        await Bun.sleep(5000);
        return new Response("late");
      }
      if (path === "/big") return new Response("x".repeat(300_000), { headers: { "content-type": "text/plain" } });
      return new Response(`ok ${path}`, { headers: { "content-type": "text/plain" } });
    },
  });
  try {
    const base = `http://127.0.0.1:${server.port}`;
    const run = (0, eval)(FETCH_ALL) as (...args: unknown[]) => Promise<Record<string, unknown>[]>;
    const started = performance.now();
    const out = await run([`${base}/a`, `${base}/slow`, `${base}/slow`, `${base}/b`], 1000, 5000, 1, 4000, 1500);
    expect(performance.now() - started).toBeLessThan(4500);
    expect(out.map((item) => item["error"] ?? item["body"])).toEqual(["ok /a", DEADLINE, NOT_STARTED, NOT_STARTED]);
    const big = await run([`${base}/big`, `${base}/big`, `${base}/big`], 100_000, 150_000, 3, 4000, 4000);
    expect(big.map((item) => String(item["body"]).length).reduce((sum, size) => sum + size, 0)).toBe(150_000);
    expect(big.every((item) => item["truncated"] === true && String(item["body"]).length <= 100_000)).toBe(true);
  } finally {
    server.stop(true);
  }
});

test("a failed script lists the calls before it with their lines", () => {
  const source = "await page.click('#a');\nconst t = await page.text('#b');\nawait page.click('#c');";
  const steps = [
    { call: 2, command: "get", line: 2, ok: true },
    { call: 1, command: "click", line: 1, ok: true },
    { call: 3, command: "click", line: 3, ok: false },
  ];
  expect(stepsText(steps, source)).toBe("calls before it stopped (2 of 3 ok): line 1 click ✓ · line 2 get ✓ · line 3 click ✗");
  expect(stepsData(steps, source).map((step) => step["call"])).toEqual([1, 2, 3]);
  expect(stepsText([], source)).toBe("");
  const many = Array.from({ length: 15 }, (_, index) => ({ call: index + 1, command: "get", line: 1, ok: true }));
  expect(stepsText(many, source)).toContain("15 of 15 ok, 3 earlier not shown");
});

test("--port and --session go anywhere: browse gets the session, other commands ignore both", () => {
  expect(placeEndpointFlags(["tabs", "--port", "9371"]).argv).toEqual(["tabs"]);
  expect(placeEndpointFlags(["methods", "--port=9371"]).argv).toEqual(["methods"]);
  expect(placeEndpointFlags(["--port", "9", "star"])).toEqual({ argv: ["star"], dropped: ["--port"] });
  expect(placeEndpointFlags(["--session", "x", "windows", "--json"]).argv).toEqual(["windows", "--json"]);
  expect(placeEndpointFlags(["tabs", "move", "tab-1", "--session", "s", "--group", "G"]).argv).toEqual(["tabs", "move", "tab-1", "--group", "G"]);
  expect(placeEndpointFlags(["--session", "s", "--port", "9", "browse", "tab"]).argv).toEqual(["--port", "9", "browse", "--session", "s", "tab"]);
  expect(placeEndpointFlags(["--session=s", "notes", "get"]).argv).toEqual(["notes", "--session=s", "get"]);
  expect(placeEndpointFlags(["browse", "--port", "9", "snapshot"]).argv).toEqual(["browse", "--port", "9", "snapshot"]);
  expect(placeEndpointFlags(["scripts", "test", "x.user.ts", "--port", "9"]).argv).toEqual(["scripts", "test", "x.user.ts", "--port", "9"]);
  expect(placeEndpointFlags(["--port", "9", "scripts", "test", "x.user.ts"]).argv).toEqual(["--port", "9", "scripts", "test", "x.user.ts"]);
  expect(placeEndpointFlags(["scripts", "--port", "9371", "test", "fixture.user.ts"]).argv).toEqual(["scripts", "--port", "9371", "test", "fixture.user.ts"]);
  expect(placeEndpointFlags(["scripts", "list", "--port", "9"]).argv).toEqual(["scripts", "list", "--port", "9"]);
  expect(placeEndpointFlags(["on", "tab.opened", "--port", "--", "echo", "--session", "s"]).argv).toEqual(["on", "tab.opened", "--port", "--", "echo", "--session", "s"]);
  expect(placeEndpointFlags(["tabs", "--session", "--", "x"]).argv).toEqual(["tabs", "--session", "--", "x"]);
  expect(placeEndpointFlags(["--port", "--", "tabs"]).argv).toEqual(["--port", "--", "tabs"]);
  expect(placeEndpointFlags(["on", "tab.opened", "--", "echo", "--port", "1"]).argv).toEqual(["on", "tab.opened", "--", "echo", "--port", "1"]);
  expect(placeEndpointFlags(["--port"]).argv).toEqual(["--port"]);
  expect(placeEndpointFlags(["tabs", "--port"]).argv).toEqual(["tabs", "--port"]);
  expect(placeEndpointFlags(["computer", "--port", "9"]).argv).toEqual(["computer", "--port", "9"]);
});

test("--help on a batch line is help, except inside free text or as a value", () => {
  expect(asksHelp("network", ["requests", "--help"])).toBe(true);
  expect(asksHelp("find", ["role", "button", "--name", "--help", "click"])).toBe(false);
  expect(asksHelp("cookies", ["set", "name", "--help"])).toBe(false);
  expect(asksHelp("cookies", ["set", "--help"])).toBe(true);
  expect(asksHelp("click", ["--button", "-h"])).toBe(false);
  expect(asksHelp("type", ["@e1", "-h"])).toBe(false);
  expect(asksHelp("dialog", ["status", "--help"])).toBe(true);
  expect(asksHelp("open", ["https://example.test", "--help"])).toBe(false);
  expect(asksHelp("click", ["@e1", "--help"])).toBe(false);
  expect(asksHelp("open", ["--help"])).toBe(true);
  expect(asksHelp("snapshot", ["-h"])).toBe(true);
  expect(asksHelp("fill", ["@e1", "--help"])).toBe(false);
  expect(asksHelp("fill", ["--help"])).toBe(true);
  expect(asksHelp("click", ["--", "--help"])).toBe(false);
  expect(asksHelp("click", ["@e1"])).toBe(false);
});

test("a plain label is tried as a field label; refs and CSS-looking selectors aren't", () => {
  expect(labelShaped("Full name")).toBe(true);
  expect(labelShaped("Email")).toBe(true);
  expect(labelShaped("@e5")).toBe(false);
  expect(labelShaped("e5")).toBe(false);
  expect(labelShaped("#email")).toBe(false);
  expect(labelShaped(".field input")).toBe(false);
  expect(labelShaped("text=Save")).toBe(false);
  expect(labelShaped("//input")).toBe(false);
  expect(labelShaped("42")).toBe(false);
  expect(labelShaped("input[name=email]")).toBe(false);
  expect(labelShaped("div.field")).toBe(false);
  expect(labelShaped("form > input")).toBe(false);
  expect(labelShaped("input:checked")).toBe(false);
  expect(labelShaped("x [data-a=b]")).toBe(false);
  expect(labelShaped("Email:")).toBe(true);
  expect(labelShaped("St. Louis")).toBe(true);
  expect(labelShaped("Email [required]")).toBe(true);
});

test("find … is and is take the same states", () => {
  for (const state of ["checked", "unchecked", "disabled", "enabled", "visible", "hidden", "editable", "required"]) expect(() => checkedState(state, "x")).not.toThrow();
  expect(() => checkedState("bogus", "state for find … is")).toThrow("Unknown state for find … is: bogus");
});
