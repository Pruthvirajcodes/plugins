import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import "./libc-loaded.ts";
import "../src/browse/commands/all.ts";
import { fillFormBatch } from "../src/browse/commands/act.ts";
import { dispatch } from "../src/browse/commands/index.ts";
import { Ctx } from "../src/browse/commands/ctx.ts";
import { BrowseError, Usage } from "../src/browse/daemon-errors.ts";
import { Cancelled, withSignal } from "../src/browse/cdp/cancel.ts";
import { Daemon } from "../src/browse/daemon/server.ts";
import { parseConfig } from "../src/browse/daemon/config.ts";
import { Input } from "../src/browse/input/input.ts";
import { rememberShotBytes, shotBytesOf } from "../src/browse/capture/store.ts";
import { collect, sameIdentity } from "../src/browse/snapshot/collect.ts";
import { worktreeRoot } from "../src/browse/session.ts";
import { Element } from "../src/browse/state/page.ts";
import { dumps } from "../src/json.ts";
import { cleanup, rig } from "./m3/capture-helpers.ts";
import { Link } from "../src/browse/exchange.ts";
import { markSecret } from "../src/browse/state/secrets.ts";
import { Found } from "../src/browse/args.ts";
import { SessionDaemon } from "../src/mcp/index.ts";
import type { Page } from "../src/browse/state/page.ts";
import type { State } from "../src/browse/state/state.ts";

describe("P1 review fixes", () => {
  test("fillFormBatch refuses repair when matching rows lack a unique id or name", async () => {
    let locateCalls = 0;
    let typedIntoSecondRow = false;
    let objSeq = 0;
    let value = "";
    const counts = { input: 0, beforeinput: 0, keydown: 0, keyup: 0 };
    const { ctx } = rig((method, params) => {
      if (method === "Runtime.callFunctionOn") {
        const fn = String(params["functionDeclaration"] ?? "");
        if (fn.includes("uniqueId")) {
          return {
            result: {
              value: {
                tag: "input",
                type: "text",
                editable: true,
                disabled: false,
                value: locateCalls >= 2 ? "" : value,
                focused: true,
                connected: true,
                kind: null,
                shown: true,
                filter: false,
                ident: {
                  id: "",
                  name: "row[]",
                  placeholder: "Item",
                  ariaLabel: "",
                  title: "",
                  uniqueId: false,
                  uniqueName: false,
                  rootId: "doc",
                },
              },
            },
          };
        }
        if (fn === "(el) => Boolean(el && el.isConnected)") return { result: { value: false } };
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
        if (fn.includes("if (holdsFocus && lastText)")) {
          return { result: { value: { holdsFocus: true, counts: { ...counts }, textReady: true } } };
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
        if (locateCalls >= 2) typedIntoSecondRow = true;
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
      const backendId = locateCalls >= 2 ? 202 : 101;
      return [page, new Element(page.mainFrame as string, `obj-${backendId}`, backendId, sel)];
    };
    try {
      let caught: unknown = null;
      try {
        await fillFormBatch(ctx, [["input[name='row[]']", "first-row-value"]]);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(BrowseError);
      expect((caught as BrowseError).code).toBe("element_replaced");
      expect(typedIntoSecondRow).toBe(false);
    } finally {
      ctx.state.locate = prevLocate;
      cleanup();
    }
  });

  test("overlapping collect calls preserve independent document identities", async () => {
    let axRequests = 0;
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstAsked!: () => void;
    const firstInFlight = new Promise<void>((resolve) => {
      firstAsked = resolve;
    });
    const { ctx } = rig((method) => {
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            { nodeId: "1", role: { value: "RootWebArea" }, childIds: ["2"] },
            { nodeId: "2", role: { value: "button" }, name: { value: "Save" }, backendDOMNodeId: 50 },
          ],
        };
      }
      if (method === "Runtime.callFunctionOn" || method === "Runtime.evaluate") {
        return { result: { value: [] } };
      }
      return undefined;
    });
    try {
      const page = await ctx.state.page();
      const origSend = page.send.bind(page);
      page.send = async (method, params, opts) => {
        if (method === "Accessibility.getFullAXTree") {
          axRequests += 1;
          const callNum = axRequests;
          if (callNum === 1) firstAsked();
          const res = await origSend(method, params, opts);
          if (callNum === 1) await firstBlocked;
          return res;
        }
        return origSend(method, params, opts);
      };
      const firstPromise = collect(ctx.state, page, null, false);
      await firstInFlight;
      const secondNodes = await collect(ctx.state, page, null, false);
      releaseFirst();
      const firstNodes = await firstPromise;
      const frame = page.mainFrame as string;
      const currentInfo = page.frames.get(frame);
      if (currentInfo) page.frames.set(frame, { ...currentInfo, loader: "loader-navigated" });
      expect(() => sameIdentity(page, firstNodes)).toThrow(BrowseError);
      expect(() => sameIdentity(page, secondNodes)).toThrow(BrowseError);
    } finally {
      cleanup();
    }
  });

  test("withinLimit refuses to start a command when outer signal is already aborted", async () => {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join("/tmp", "ardia-p1-abort-")));
    const browse = path.join(tmp, "Browse");
    fs.mkdirSync(browse, { recursive: true, mode: 0o700 });
    fs.chmodSync(tmp, 0o700);
    const key = "fedcba9876543210fedcba98";
    const cfg = new Map<string, unknown>([
      ["session", "p1-abort"],
      ["namespace", "default"],
      ["key", key],
      ["data_root", tmp],
      ["ws", null],
      ["port", null],
      ["data_dir", null],
      ["endpoint_label", "test"],
      ["idle_timeout_ms", 60000n],
      ["debug", false],
      ["no_auto_dialog", false],
      ["pin_tab", null],
      ["for_plugin", false],
      ["owner", key],
    ]);
    const daemon = new Daemon(parseConfig(dumps(cfg as never, "spaced")));
    try {
      const stop = new AbortController();
      stop.abort(new Cancelled());
      let ran = false;
      const run = (daemon as unknown as {
        withinLimit: (limit: number, options: Record<string, unknown>, name: string, fn: () => Promise<unknown>) => Promise<unknown>;
      }).withinLimit.bind(daemon);
      await expect(
        withSignal(stop.signal, () =>
          run(5, {}, "click", async () => {
            ran = true;
            return [0, "", ""];
          }),
        ),
      ).rejects.toBeInstanceOf(Cancelled);
      expect(ran).toBe(false);
    } finally {
      if (daemon.lockFd !== null) fs.closeSync(daemon.lockFd);
      fs.closeSync(daemon.dirFd);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("batch --parallel rejects overlapping --out ancestor paths and --show", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ardia-p1-batch-"));
    const { ctx } = rig(() => undefined);
    try {
      const c1 = new Ctx(ctx.state, {}, tmp, {}, null, "batch");
      await expect(dispatch(c1, "batch", ["--parallel", "get title --out out", "get url --out out/child"])).rejects.toBeInstanceOf(Usage);
      const c2 = new Ctx(ctx.state, { show: true }, tmp, {}, null, "batch");
      await expect(dispatch(c2, "batch", ["--parallel", "get title"])).rejects.toBeInstanceOf(Usage);
      const c3 = new Ctx(ctx.state, {}, tmp, {}, null, "batch");
      await expect(dispatch(c3, "batch", ["--parallel", "--show read-urls https://example.com"])).rejects.toBeInstanceOf(Usage);
      const c4 = new Ctx(ctx.state, {}, tmp, { AGENT_BROWSER_SHOW_TAB: "1" }, null, "batch");
      await expect(dispatch(c4, "batch", ["--parallel", "read-urls https://example.com"])).rejects.toBeInstanceOf(Usage);
    } finally {
      cleanup();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("fillFormBatch refuses repair across different shadow roots even with locally unique id", async () => {
    let locateCalls = 0;
    let typedIntoSecondRoot = false;
    let objSeq = 0;
    let value = "";
    const counts = { input: 0, beforeinput: 0, keydown: 0, keyup: 0 };
    const { ctx } = rig((method, params) => {
      if (method === "Runtime.callFunctionOn") {
        const fn = String(params["functionDeclaration"] ?? "");
        if (fn.includes("uniqueId")) {
          return {
            result: {
              value: {
                tag: "input",
                type: "email",
                editable: true,
                disabled: false,
                value: locateCalls >= 2 ? "" : value,
                focused: true,
                connected: true,
                kind: null,
                shown: true,
                filter: false,
                ident: {
                  id: "email",
                  name: "email",
                  placeholder: "Email",
                  ariaLabel: "",
                  title: "",
                  uniqueId: true,
                  uniqueName: true,
                  rootId: locateCalls >= 2 ? "r2" : "r1",
                },
              },
            },
          };
        }
        if (fn === "(el) => Boolean(el && el.isConnected)") return { result: { value: false } };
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
        if (fn.includes("if (holdsFocus && lastText)")) {
          return { result: { value: { holdsFocus: true, counts: { ...counts }, textReady: true } } };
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
        if (locateCalls >= 2) typedIntoSecondRoot = true;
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
      const backendId = locateCalls >= 2 ? 202 : 101;
      return [page, new Element(page.mainFrame as string, `obj-${backendId}`, backendId, sel)];
    };
    try {
      let caught: unknown = null;
      try {
        await fillFormBatch(ctx, [["#email", "user@example.com"]]);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(BrowseError);
      expect((caught as BrowseError).code).toBe("element_replaced");
      expect(typedIntoSecondRoot).toBe(false);
    } finally {
      ctx.state.locate = prevLocate;
      cleanup();
    }
  });

  test("worktreeRoot defers to git rev-parse, so git's safe.directory ownership refusal still applies", () => {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ardia-p1-git-")));
    const git = process.platform === "darwin" ? "/usr/bin/git" : "git";
    const session = path.resolve(import.meta.dir, "..", "src", "browse", "session.ts");
    const rootIn = (cwd: string, env: NodeJS.ProcessEnv): string =>
      execFileSync(process.execPath, ["-e", `import { worktreeRoot } from ${JSON.stringify(session)}; process.stdout.write(worktreeRoot(${JSON.stringify(cwd)}));`], { env, encoding: "utf8", timeout: 30_000 });
    try {
      const repo = path.join(tmp, "repo");
      const sub = path.join(repo, "sub");
      fs.mkdirSync(sub, { recursive: true });
      execFileSync(git, ["init", "-q", repo], { timeout: 10_000 });
      expect(worktreeRoot(sub)).toBe(repo);
      const emptyConfig = path.join(tmp, "empty.gitconfig");
      fs.writeFileSync(emptyConfig, "");
      const isolated: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: emptyConfig, GIT_CONFIG_NOSYSTEM: "1" };
      for (const name of Object.keys(isolated)) if (name === "GIT_CONFIG_PARAMETERS" || name.startsWith("GIT_CONFIG_COUNT") || /^GIT_CONFIG_(KEY|VALUE)_\d+$/u.test(name)) delete isolated[name];
      expect(rootIn(sub, isolated)).toBe(repo);
      expect(rootIn(sub, { ...isolated, GIT_TEST_ASSUME_DIFFERENT_OWNER: "1" })).toBe(sub);

      const bad = path.join(tmp, "bad-gitfile");
      fs.mkdirSync(bad, { recursive: true });
      fs.writeFileSync(path.join(bad, ".git"), `gitdir: ${path.join(tmp, "missing")}\n`);
      expect(worktreeRoot(bad)).toBe(bad);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("rememberShotBytes requires an existing stat and does not emit webp in P1", () => {
    const { ctx } = rig(() => undefined);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ardia-p1-shot-"));
    try {
      const missing = path.join(tmp, "missing.png");
      rememberShotBytes(ctx.state, missing, new Uint8Array([1, 2, 3, 4]), "png");
      expect(shotBytesOf(ctx.state, missing)).toBeNull();

      const present = path.join(tmp, "real.png");
      fs.writeFileSync(present, new Uint8Array([1, 2, 3, 4]));
      rememberShotBytes(ctx.state, present, new Uint8Array([1, 2, 3, 4]), "png");
      const entry = shotBytesOf(ctx.state, present);
      expect(entry?.mimeType).toBe("image/png");
      fs.unlinkSync(present);
      expect(shotBytesOf(ctx.state, present)).toBeNull();
    } finally {
      cleanup();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

type FakeIdent = { id: string; name: string; placeholder: string };
type FakeField = { ident: FakeIdent; value: string };

const EMAIL_IDENT: FakeIdent = { id: "email", name: "email", placeholder: "Email" };

function objectBackend(objectId: unknown): number {
  const match = /^obj-(\d+)$/u.exec(String(objectId ?? ""));
  return match ? Number(match[1]) : -1;
}

async function formRig(options: {
  fields: Record<number, FakeField>;
  first: number;
  onConnectedCheck?: (backend: number) => boolean;
  onLocate?: (calls: number) => number;
  focusLost?: { from: number; to: number };
}) {
  const fields = options.fields;
  let current = options.first;
  let focused = -1;
  let locateCalls = 0;
  let replacedFocus = false;
  const writes: { backend: number; text: string }[] = [];
  const counts = { input: 0, beforeinput: 0, keydown: 0, keyup: 0 };
  const type = (text: string) => {
    const field = fields[focused];
    if (field !== undefined) field.value += text;
    writes.push({ backend: focused, text });
  };
  const factsOf = (backend: number) => {
    const field = fields[backend] as FakeField;
    return {
      tag: "input",
      type: "email",
      editable: true,
      disabled: false,
      value: field.value,
      focused: true,
      connected: true,
      kind: null,
      shown: true,
      filter: false,
      ident: { ...field.ident, ariaLabel: "", title: "", uniqueId: true, uniqueName: true, rootId: "doc" },
    };
  };
  const { ctx } = rig((method, params) => {
    if (method === "Runtime.callFunctionOn") {
      const fn = String(params["functionDeclaration"] ?? "");
      const args = Array.isArray(params["arguments"]) ? (params["arguments"] as Record<string, unknown>[]) : [];
      const target = objectBackend(args[0]?.["objectId"]);
      if (fn.includes("uniqueId")) return { result: { value: factsOf(target) } };
      if (fn.includes("findLabel")) return { result: { type: "object", objectId: `obj-${current}` } };
      if (fn === "(el) => Boolean(el && el.isConnected)") return { result: { value: options.onConnectedCheck?.(target) ?? true } };
      if (fn === "(el) => el.isConnected") return { result: { value: !(options.focusLost && target === options.focusLost.from) } };
      if (options.focusLost && fn.includes("keys.some(")) {
        replacedFocus = true;
        return { result: { type: "object", objectId: `obj-${options.focusLost.to}` } };
      }
      if (fn.includes("overlay: true")) {
        if (options.focusLost && target === options.focusLost.from) return { result: { value: { connected: false } } };
        const field = fields[target] as FakeField;
        return {
          result: {
            value: { connected: true, overlay: false, holdsFocus: true, secret: false, hasValue: Boolean(field.value), counts: { ...counts }, textReady: true },
          },
        };
      }
      if (fn.includes("if (holdsFocus && lastText)")) return { result: { value: { holdsFocus: true, counts: { ...counts }, textReady: true } } };
      if (fn.includes("ardiaBrowseInputWatch")) return { result: { value: { ...counts } } };
      if (fn.includes("visibilityState") || fn.includes("document.hasFocus()") || fn.includes("activeElement")) return { result: { value: true } };
      const value = fields[target]?.value ?? "";
      return { result: { value: { value, text: value, secret: false, editable: true } } };
    }
    if (method === "DOM.describeNode") return { node: { backendNodeId: objectBackend(params["objectId"]) } };
    if (method === "DOM.focus") {
      focused = Number(params["backendNodeId"]);
      return {};
    }
    if (method === "Input.insertText") {
      type(String(params["text"] ?? ""));
      counts.beforeinput += 1;
      counts.input += 1;
      return {};
    }
    if (method === "Input.dispatchKeyEvent") {
      const kind = String(params["type"] ?? "");
      if (kind === "keyDown" || kind === "rawKeyDown") {
        counts.keydown += 1;
        if (typeof params["text"] === "string" && params["text"]) type(params["text"]);
      }
      if (kind === "keyUp") counts.keyup += 1;
      return {};
    }
    return undefined;
  });
  ctx.options["no_changes"] = false;
  ctx.options["settle_only"] = true;
  const activePage = await ctx.state.page();
  (activePage as unknown as { input: Input }).input = new Input(activePage);
  activePage.requireVisible = async () => {};
  ctx.state.locate = async (sel, pg) => {
    locateCalls += 1;
    if (options.onLocate) current = options.onLocate(locateCalls);
    if (sel === "Email") throw new BrowseError(`Element not found: ${sel}`, null, "not_found");
    const page = pg ?? activePage;
    return [page, new Element(page.mainFrame as string, `obj-${current}`, current, sel)];
  };
  return {
    ctx: new Ctx(ctx.state, ctx.options, ctx.cwd, ctx.env, null, "fill"),
    writes,
    fields,
    replaced: () => replacedFocus,
    setCurrent: (backend: number) => {
      current = backend;
    },
  };
}

async function caught(work: Promise<unknown>): Promise<unknown> {
  try {
    await work;
    return null;
  } catch (error) {
    return error;
  }
}

describe("P1 CodeRabbit review fixes", () => {
  test("a batch fill refuses to type into a field that took focus but only shares the placeholder", async () => {
    const form = await formRig({
      first: 101,
      fields: {
        101: { ident: EMAIL_IDENT, value: "" },
        303: { ident: { id: "promo", name: "promo", placeholder: "Email" }, value: "" },
      },
      focusLost: { from: 101, to: 303 },
    });
    try {
      const error = await caught(fillFormBatch(form.ctx, [["#email", "user@example.com"]]));
      expect(form.replaced()).toBe(true);
      expect(error).toBeInstanceOf(BrowseError);
      expect((error as BrowseError).code).toBe("element_replaced");
      expect(form.writes).toEqual([]);
      expect(form.fields[303]?.value).toBe("");
    } finally {
      cleanup();
    }
  });

  test("repair finds a field that was filled by its label after the page replaces it", async () => {
    const form = await formRig({
      first: 101,
      fields: {
        101: { ident: EMAIL_IDENT, value: "" },
        202: { ident: EMAIL_IDENT, value: "" },
      },
      onConnectedCheck: (backend) => {
        if (backend !== 101) return true;
        form.setCurrent(202);
        return false;
      },
    });
    try {
      const result = await fillFormBatch(form.ctx, [["Email", "a@b.co"]]);
      expect(result.data).toMatchObject({ filled: 1 });
      expect(form.fields[202]?.value).toBe("a@b.co");
    } finally {
      cleanup();
    }
  });

  test("repair restores only the latest write when one field was written twice and replaced twice", async () => {
    let replacedForRepair = false;
    const form = await formRig({
      first: 101,
      fields: {
        101: { ident: EMAIL_IDENT, value: "" },
        202: { ident: EMAIL_IDENT, value: "" },
        303: { ident: EMAIL_IDENT, value: "" },
      },
      onLocate: (calls) => (calls === 1 ? 101 : replacedForRepair ? 303 : 202),
      onConnectedCheck: (backend) => {
        replacedForRepair = true;
        return backend === 303;
      },
    });
    try {
      await fillFormBatch(form.ctx, [
        ["#email", "old"],
        ["#email", "new"],
      ]);
      expect(form.fields[101]?.value).toBe("old");
      expect(form.fields[202]?.value).toBe("new");
      expect(form.fields[303]?.value).toBe("new");
    } finally {
      cleanup();
    }
  });

  test("daemon cleanup stops waiting for a persistent client that never drains and still disconnects", async () => {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join("/tmp", "ardia-p1-drain-")));
    fs.mkdirSync(path.join(tmp, "Browse"), { recursive: true, mode: 0o700 });
    fs.chmodSync(tmp, 0o700);
    const key = "0123456789abcdef01234567";
    const cfg = new Map<string, unknown>([
      ["session", "p1-drain"],
      ["namespace", "default"],
      ["key", key],
      ["data_root", tmp],
      ["ws", null],
      ["port", null],
      ["data_dir", null],
      ["endpoint_label", "test"],
      ["idle_timeout_ms", 60000n],
      ["debug", false],
      ["no_auto_dialog", false],
      ["pin_tab", null],
      ["for_plugin", false],
      ["owner", key],
    ]);
    const daemon = new Daemon(parseConfig(dumps(cfg as never, "spaced")));
    try {
      let destroyed = false;
      let disconnected = false;
      const internals = daemon as unknown as {
        socketDrainTimeout: number;
        persistentSockets: Set<{ stopAccepting: () => void; drain: () => Promise<void>; destroy: () => void }>;
        cleanupInner: () => Promise<void>;
        state: { disconnect: () => Promise<void> };
      };
      internals.socketDrainTimeout = 0.05;
      internals.persistentSockets.add({
        stopAccepting: () => {},
        drain: () => new Promise<void>(() => {}),
        destroy: () => {
          destroyed = true;
        },
      });
      const disconnect = internals.state.disconnect.bind(internals.state);
      internals.state.disconnect = async () => {
        disconnected = true;
        await disconnect();
      };
      const outcome = await Promise.race([
        internals.cleanupInner().then(() => "done"),
        new Promise<string>((resolve) => setTimeout(() => resolve("stuck"), 2000)),
      ]);
      expect(outcome).toBe("done");
      expect(destroyed).toBe(true);
      expect(disconnected).toBe(true);
    } finally {
      if (daemon.lockFd !== null) fs.closeSync(daemon.lockFd);
      fs.closeSync(daemon.dirFd);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("a queued frame that never reached the socket can be withdrawn, but a partly written one cannot", () => {
    const wire: number[] = [];
    let room = 3;
    const link = new Link();
    link.socket = {
      write: (bytes: Uint8Array) => {
        const taken = Math.min(room, bytes.length);
        wire.push(...bytes.subarray(0, taken));
        room -= taken;
        return taken;
      },
      terminate: () => {},
    } as unknown as Link["socket"];
    const withdrawFirst = link.send(new TextEncoder().encode("first-frame\n"));
    const withdrawSecond = link.send(new TextEncoder().encode("second-frame\n"));
    expect(withdrawSecond()).toBe(true);
    expect(withdrawFirst()).toBe(false);
    room = 1000;
    link.drain();
    expect(new TextDecoder().decode(new Uint8Array(wire))).toBe("first-frame\n");
    expect(withdrawSecond()).toBe(false);
  });

  test("a snapshot masks a field marked secret while the cache probe was running", async () => {
    let probes = 0;
    let state: State;
    const domEpoch = { epoch: 1, url: "https://example.test/", title: "Home", sx: 0, sy: 0, vw: 1280, vh: 800, activeTag: "BODY", activeId: "", formHash: 1, styleHash: 1 };
    const page = {
      targetId: "T-mask",
      mainFrame: "F1",
      frames: new Map([["F1", { id: "F1", url: "https://example.test/", loader: "L1", parent: null, name: "", origin: "https://example.test" }]]),
      frameSessions: new Map<string, string>(),
      mutationEpoch: 0,
      frameTreeSettled: true,
      refreshFrames: async () => page.frames,
      sessionFor: () => null,
      loader: () => "L1",
      send: async (method: string) => {
        if (method === "Accessibility.getFullAXTree") {
          return {
            nodes: [
              { nodeId: "1", role: { value: "RootWebArea" }, name: { value: "Home" }, backendDOMNodeId: 1, childIds: ["2"] },
              { nodeId: "2", role: { value: "textbox" }, name: { value: "Note" }, value: { value: "hunter2" }, backendDOMNodeId: 11, childIds: [] },
            ],
          };
        }
        return {};
      },
      call: async (fn: string) => {
        if (fn.includes("__ardiaDomEpoch")) {
          probes += 1;
          if (probes === 2) markSecret(state, page, "F1", "L1", 11);
          return { ...domEpoch };
        }
        if (fn.includes("ardiaBrowse.clickables")) return { known: [], hints: [], fresh: 0, title: "Home" };
        return [];
      },
      elementsFrom: async () => [],
    } as unknown as Page;
    state = {
      instance: "i-mask",
      refs: new Map(),
      frameFor: () => "F1",
      refForNode: (_p: Page, _f: string, backend: number) => `e${backend}`,
      knownRef: () => null,
    } as unknown as State;
    const nodes = await collect(state, page, null, true, { cached: true });
    expect(probes).toBe(2);
    const values: string[] = [];
    const visit = (list: readonly { value?: string | null; children: readonly unknown[] }[]) => {
      for (const node of list) {
        if (node.value) values.push(node.value);
        visit(node.children as never);
      }
    };
    visit(nodes as never);
    expect(values.length).toBeGreaterThan(0);
    expect(values.filter((value) => value !== "•••••••")).toEqual([]);
  });

  function closeServer(server: net.Server, sockets: Set<net.Socket>): Promise<void> {
    for (const socket of sockets) socket.destroy();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  }

  test("an aborted keep-alive probe retires its socket so the next probe can't take its untagged reply", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ardia-p1-probe-"));
    const sockPath = path.join(dir, "d.sock");
    let connections = 0;
    const sockets = new Set<net.Socket>();
    const server = net.createServer((conn) => {
      const connNo = ++connections;
      sockets.add(conn);
      conn.on("close", () => sockets.delete(conn));
      conn.on("error", () => {});
      let buf = "";
      conn.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
          const req = JSON.parse(buf.slice(0, nl)) as Record<string, unknown>;
          buf = buf.slice(nl + 1);
          if (typeof req["cancel"] === "number") continue;
          const argv = req["argv"] as string[];
          const reqId = req["req_id"] as number;
          if (argv[0] === "query") {
            setTimeout(() => {
              if (!conn.destroyed) conn.write(`${JSON.stringify({ exit: 0, out: "abandoned\n", err: "" })}\n`);
            }, 120);
          } else {
            setTimeout(() => {
              if (!conn.destroyed) conn.write(`${JSON.stringify({ exit: 0, out: `ok:${argv[0]}:${connNo}\n`, err: "", req_id: reqId })}\n`);
            }, 250);
          }
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(sockPath, resolve));
    const daemon = new SessionDaemon(new Found(), sockPath);
    try {
      const stop = new AbortController();
      const first = daemon.run({ argv: ["query"], stdin: null, json: false, full: false, maxOutput: null }, stop.signal);
      setTimeout(() => stop.abort(), 20);
      expect((await first).code).toBe("interrupted");
      const next = await daemon.run({ argv: ["next"], stdin: null, json: false, full: false, maxOutput: null });
      expect(next.out).toBe("ok:next:2\n");
      expect(connections).toBe(2);
    } finally {
      daemon.close();
      await closeServer(server, sockets);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a request left on a retired socket still sends its cancel when aborted", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ardia-p1-retired-"));
    const sockPath = path.join(dir, "d.sock");
    let connections = 0;
    const sockets = new Set<net.Socket>();
    let cancelled: (id: number) => void = () => {};
    const cancelSeen = new Promise<number>((resolve) => {
      cancelled = resolve;
    });
    let waitId = -1;
    const server = net.createServer((conn) => {
      const connNo = ++connections;
      sockets.add(conn);
      conn.on("close", () => sockets.delete(conn));
      conn.on("error", () => {});
      let buf = "";
      conn.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
          const req = JSON.parse(buf.slice(0, nl)) as Record<string, unknown>;
          buf = buf.slice(nl + 1);
          if (typeof req["cancel"] === "number") {
            cancelled(req["cancel"]);
            continue;
          }
          const argv = req["argv"] as string[];
          const reqId = req["req_id"] as number;
          if (argv[0] === "is") {
            waitId = reqId;
            continue;
          }
          if (argv[0] === "get" && connNo === 1) {
            conn.write(`${JSON.stringify({ exit: 1, out: "", err: "closing\n", code: "session_closing", req_id: reqId })}\n`);
            continue;
          }
          conn.write(`${JSON.stringify({ exit: 0, out: `ok:${argv[0]}:${connNo}\n`, err: "", req_id: reqId })}\n`);
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(sockPath, resolve));
    const daemon = new SessionDaemon(new Found(), sockPath);
    try {
      expect((await daemon.run({ argv: ["probe"], stdin: null, json: false, full: false, maxOutput: null })).out).toBe("ok:probe:1\n");
      const stop = new AbortController();
      const waiting = daemon.run({ argv: ["is"], stdin: null, json: false, full: false, maxOutput: null }, stop.signal);
      expect((await daemon.run({ argv: ["get"], stdin: null, json: false, full: false, maxOutput: null })).out).toBe("ok:get:2\n");
      stop.abort();
      expect((await waiting).code).toBe("interrupted");
      const seen = await Promise.race([cancelSeen, new Promise<number>((resolve) => setTimeout(() => resolve(-2), 1000))]);
      expect(seen).toBe(waitId);
      expect(waitId).toBeGreaterThan(0);
    } finally {
      daemon.close();
      await closeServer(server, sockets);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
