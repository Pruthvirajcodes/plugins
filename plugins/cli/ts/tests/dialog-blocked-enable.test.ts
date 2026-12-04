import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import "./libc-loaded.ts";
import { reactionWaits } from "../src/browse/changes/observe.ts";
import { dispatch } from "../src/browse/commands/all.ts";
import { Ctx } from "../src/browse/commands/ctx.ts";
import { BrowseError } from "../src/browse/daemon-errors.ts";
import { DIALOG_ENABLE_WAIT } from "../src/browse/state/page.ts";
import type { Page } from "../src/browse/state/page.ts";
import { State } from "../src/browse/state/state.ts";
import { cdpError, FakeBrowser, timeout, type Answer } from "./m3/core-helpers.ts";

const TARGET = "T-DIALOG";

class TimedBrowser extends FakeBrowser {
  readonly timeouts: { method: string; timeout: number | null | undefined }[] = [];

  override async send(method: string, params?: Record<string, unknown> | null, options: { session?: string | null; timeout?: number | null } = {}): Promise<Record<string, unknown>> {
    this.timeouts.push({ method, timeout: options.timeout });
    return super.send(method, params, options);
  }
}

function blockedRenderer(handle: (params: Record<string, unknown>) => Answer | undefined): TimedBrowser {
  return new TimedBrowser((method, params) => {
    if (method === "Target.getTargets") return { targetInfos: [{ targetId: TARGET, type: "page", url: "https://app.test/", title: "App" }] };
    if (method === "Page.enable") return () => new Promise((_, reject) => setTimeout(() => reject(timeout("Page.enable", DIALOG_ENABLE_WAIT)), 20));
    if (method.startsWith("Runtime.") || method === "Page.getFrameTree") return () => new Promise((_, reject) => setTimeout(() => reject(timeout(method, 3)), 20));
    if (method === "Page.handleJavaScriptDialog") return handle(params);
    return undefined;
  });
}

function stateWith(browser: FakeBrowser, dataDir = "/tmp/ardia-dialog-test"): State {
  const endpoint = { ws: "ws://fake", source: "ARDIA_PORT=9222", explicit: true, active: null, instance: "inst" };
  const state = new State(
    { session: "s-dialog", key: "k1", owner: "k1", browseFd: null, dataDir, dataRoot: null, noAutoDialog: true, pinTab: false },
    async () => endpoint,
  );
  state.browser = browser as unknown as State["browser"];
  state.endpoint = endpoint;
  state.instance = "inst";
  state.current = TARGET;
  state.hadTab = true;
  state.targetInfos.set(TARGET, { targetId: TARGET, type: "page", url: "https://app.test/", title: "App" });
  return state;
}

async function run(state: State, argv: string[]) {
  return dispatch(new Ctx(state, { no_changes: true }, "/", {}, null, "dialog"), "dialog", argv);
}

function enableTimeouts(browser: TimedBrowser): (number | null | undefined)[] {
  return browser.timeouts.filter((entry) => entry.method === "Page.enable").map((entry) => entry.timeout);
}

describe("dialog commands never wait on a Page.enable a modal JavaScript dialog is blocking", () => {
  test("dialog status answers within the short enable wait and says the page isn't answering", async () => {
    const browser = blockedRenderer(() => ({}));
    const state = stateWith(browser);
    const started = performance.now();
    const result = await run(state, ["status"]);
    expect(performance.now() - started).toBeLessThan(DIALOG_ENABLE_WAIT * 1000);
    expect(result.data).toEqual({ hasDialog: null, unanswered: true });
    expect(enableTimeouts(browser)).toEqual([DIALOG_ENABLE_WAIT]);
    expect(browser.methods().filter((method) => method.startsWith("Runtime."))).toEqual([]);
    const page = state.pages.get(TARGET);
    expect(page?.sessionId).toBe("SESSION-1");
    expect(page?.needsEnable).toBe(true);
    expect(page?.dialogAttach).toBe(false);
  });

  test("dialog accept answers a dialog the browser still hands to this session even though Page.enable is blocked", async () => {
    const answered: Record<string, unknown>[] = [];
    const browser = blockedRenderer((params) => {
      answered.push(params);
      return {};
    });
    const state = stateWith(browser);
    const result = await run(state, ["accept", "yes", "please"]);
    expect(result.data).toEqual({ handled: "accept" });
    expect(answered).toEqual([{ accept: true, promptText: "yes please" }]);
    expect(enableTimeouts(browser)).toEqual([DIALOG_ENABLE_WAIT]);
  });

  test("dialog dismiss fails fast with dialog_blocked when the dialog opened before this session attached", async () => {
    const browser = blockedRenderer(() => cdpError("Page.handleJavaScriptDialog", "No dialog is showing"));
    const state = stateWith(browser);
    let caught: unknown = null;
    try {
      await run(state, ["dismiss"]);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(BrowseError);
    expect((caught as BrowseError).code).toBe("dialog_blocked");
    expect((caught as BrowseError).message).toContain("opened before this session attached");
    expect(browser.methods().filter((method) => method === "Page.handleJavaScriptDialog")).toHaveLength(1);
  });

  test("a dialog the session saw open is answered on a reattached tab without waiting on Page.enable", async () => {
    const answered: Record<string, unknown>[] = [];
    const browser = blockedRenderer((params) => {
      answered.push(params);
      return {};
    });
    const state = stateWith(browser);
    await run(state, ["status"]);
    const page = state.pages.get(TARGET);
    if (page === undefined) throw new Error("no page");
    page.dialog = { type: "confirm", message: "Delete it?", defaultPrompt: "" };
    const status = await run(state, ["status"]);
    expect(status.data).toEqual({ hasDialog: true, type: "confirm", message: "Delete it?", defaultPrompt: "" });
    const dismissed = await run(state, ["dismiss"]);
    expect(dismissed.data).toEqual({ handled: "dismiss" });
    expect(answered).toEqual([{ accept: false }]);
    expect(page.dialog).toBeNull();
    expect(enableTimeouts(browser).every((wait) => wait === DIALOG_ENABLE_WAIT)).toBe(true);
  });

  test("a stale dialog record on a page that answers is cleared and reported as no dialog", async () => {
    const browser = new TimedBrowser((method) => {
      if (method === "Target.getTargets") return { targetInfos: [{ targetId: TARGET, type: "page", url: "https://app.test/", title: "App" }] };
      if (method === "Page.handleJavaScriptDialog") return cdpError(method, "No dialog is showing");
      return undefined;
    });
    const state = stateWith(browser);
    await run(state, ["status"]);
    const page = state.pages.get(TARGET);
    if (page === undefined) throw new Error("no page");
    expect(page.enableBlocked).toBe(false);
    expect(page.needsEnable).toBe(true);
    page.dialog = { type: "alert", message: "Saved" };
    await expect(run(state, ["accept"])).rejects.toThrow("No dialog is currently open");
    expect(page.dialog).toBeNull();
  });

  test("other commands keep the normal Page.enable wait", async () => {
    const browser = new TimedBrowser((method) => {
      if (method === "Target.getTargets") return { targetInfos: [{ targetId: TARGET, type: "page", url: "https://app.test/", title: "App" }] };
      return undefined;
    });
    const state = stateWith(browser);
    await state.page();
    expect(enableTimeouts(browser)).toEqual([30]);
    expect(state.pages.get(TARGET)?.dialogAttach).toBe(false);
  });

  test("a dialog command doesn't wait for the last action's reaction, which would call into the blocked page", () => {
    expect(reactionWaits("dialog", ["accept"])).toBe(false);
    expect(reactionWaits("dialog", ["status"])).toBe(false);
    expect(reactionWaits("click", ["@e1"])).toBe(true);
  });

  test("the usage error comes before any attach", async () => {
    const browser = blockedRenderer(() => ({}));
    const state = stateWith(browser);
    await expect(run(state, ["answer"])).rejects.toThrow("Usage: ardia browse dialog");
    expect(browser.methods()).toEqual([]);
  });

  test("a dialog that opens just after Page.enable doesn't stall the attach on frame and lifecycle setup", async () => {
    const browser = new TimedBrowser((method) => {
      if (method === "Target.getTargets") return { targetInfos: [{ targetId: TARGET, type: "page", url: "https://app.test/", title: "App" }] };
      if (method === "Page.setLifecycleEventsEnabled" || method === "Page.getFrameTree" || method === "Target.setAutoAttach" || method.startsWith("Runtime.")) {
        return () => new Promise(() => {});
      }
      return undefined;
    });
    const state = stateWith(browser);
    const status = await run(state, ["status"]);
    expect(status.data).toEqual({ hasDialog: false });
    const page = state.pages.get(TARGET);
    if (page === undefined) throw new Error("no page");
    page.dialog = { type: "alert", message: "Saved" };
    expect((await run(state, ["accept"])).data).toEqual({ handled: "accept" });
    const after = browser.methods();
    expect(after.filter((method) => ["Page.setLifecycleEventsEnabled", "Page.getFrameTree", "Target.setAutoAttach"].includes(method))).toEqual([]);
    expect(after.filter((method) => method === "Page.enable")).toHaveLength(1);
  });

  test("following a replaced tab keeps the dialog command's short enable wait", async () => {
    const { dir } = await controlServer((method) => {
      if (method === "windows") return [{ id: "w-1", tabs: [{ id: "tab-1", targetId: "T-NEW", url: "https://app.test/", title: "App", active: true }] }];
      if (method === "workspace") return { windows: [{ id: "w-1", spaces: [{ topApps: [], pinned: [], tabs: [{ type: "tab", id: "tab-1", asleep: false }] }] }] };
      return {};
    });
    const browser = blockedRenderer(() => ({}));
    const replaced = new TimedBrowser((method, params, session) => {
      if (method === "Target.getTargets") return { targetInfos: [{ targetId: "T-NEW", type: "page", url: "https://app.test/", title: "App" }] };
      return browser.script(method, params, session);
    });
    const state = stateWith(replaced, dir);
    state.current = "T-OLD";
    state.targetInfos.delete(TARGET);
    state.appTabs.set("T-OLD", "tab-1");
    const started = performance.now();
    const result = await run(state, ["status"]);
    expect(performance.now() - started).toBeLessThan(DIALOG_ENABLE_WAIT * 1000);
    expect(result.data).toEqual({ hasDialog: null, unanswered: true });
    expect(state.current).toBe("T-NEW");
    expect(enableTimeouts(replaced)).toEqual([DIALOG_ENABLE_WAIT]);
  });

  async function answeringPage(onHandle: (page: Page, params: Record<string, unknown>, count: number) => Answer | undefined) {
    let page: Page | null = null;
    let count = 0;
    const browser = new TimedBrowser((method, params) => {
      if (method === "Target.getTargets") return { targetInfos: [{ targetId: TARGET, type: "page", url: "https://app.test/", title: "App" }] };
      if (method === "Page.handleJavaScriptDialog") {
        count += 1;
        return onHandle(page as Page, params, count);
      }
      return undefined;
    });
    const state = stateWith(browser);
    await run(state, ["status"]);
    page = state.pages.get(TARGET) ?? null;
    if (page === null) throw new Error("no page");
    page.onEvent("Page.javascriptDialogOpening", { type: "confirm", message: "A?", url: "https://app.test/" });
    return { state, page, browser, handled: () => count };
  }

  test("when answering dialog A fails after A closed and dialog B opened, B is neither dismissed nor forgotten", async () => {
    const { state, page, handled } = await answeringPage((current, _params, count) => {
      if (count === 1) {
        current.onEvent("Page.javascriptDialogClosed", { result: false });
        current.onEvent("Page.javascriptDialogOpening", { type: "prompt", message: "B?", url: "https://app.test/" });
        return cdpError("Page.handleJavaScriptDialog", "Invalid prompt text");
      }
      return {};
    });
    await expect(run(state, ["accept", "x"])).rejects.toThrow("Invalid prompt text");
    expect(handled()).toBe(1);
    expect(page.dialog?.["message"]).toBe("B?");
  });

  test("a dialog B that opens while A's answer is in flight stays recorded after A is answered", async () => {
    const { state, page } = await answeringPage((current) => {
      current.onEvent("Page.javascriptDialogClosed", { result: true });
      current.onEvent("Page.javascriptDialogOpening", { type: "alert", message: "B!", url: "https://app.test/" });
      return {};
    });
    expect((await run(state, ["accept"])).data).toEqual({ handled: "accept" });
    expect(page.dialog?.["message"]).toBe("B!");
    expect((await run(state, ["status"])).data).toEqual({ hasDialog: true, type: "alert", message: "B!", defaultPrompt: null });
  });

  test("a failed answer still dismisses the same dialog A when nothing changed", async () => {
    const { state, page, handled } = await answeringPage((_current, _params, count) => (count === 1 ? cdpError("Page.handleJavaScriptDialog", "Invalid prompt text") : {}));
    await expect(run(state, ["accept", "x"])).rejects.toThrow("Invalid prompt text");
    expect(handled()).toBe(2);
    expect(page.dialog).toBeNull();
  });
});

const servers: net.Server[] = [];
const dirs: string[] = [];

afterAll(() => {
  for (const server of servers) server.close();
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

async function controlServer(handler: (method: string) => unknown): Promise<{ dir: string }> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ardia-dialog-ctrl-")));
  dirs.push(dir);
  const server = net.createServer((socket) => {
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
        const message = JSON.parse(buffer.slice(0, at)) as { id: number; method: string };
        buffer = buffer.slice(at + 1);
        const result = message.method === "hello" ? { app: "Ardia", version: "0.2.50", protocol: 4 } : handler(message.method);
        socket.write(`${JSON.stringify({ id: message.id, result })}\n`);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(path.join(dir, "ArdiaControl.sock"), resolve));
  servers.push(server);
  return { dir };
}
