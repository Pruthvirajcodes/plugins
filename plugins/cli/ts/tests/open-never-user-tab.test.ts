import { describe, expect, test } from "bun:test";
import "./libc-loaded.ts";
import { dispatch } from "../src/browse/commands/all.ts";
import { Ctx } from "../src/browse/commands/ctx.ts";
import { State } from "../src/browse/state/state.ts";
import { FakeBrowser } from "./m3/core-helpers.ts";

const USER_TAB = "T-USER";
const USER_URL = "https://mail.example/inbox";

type Tab = { targetId: string; type: string; url: string; title: string };

function userBrowser(): { browser: FakeBrowser; tabs: Map<string, Tab>; sessions: Map<string, string> } {
  const tabs = new Map<string, Tab>([[USER_TAB, { targetId: USER_TAB, type: "page", url: USER_URL, title: "Inbox" }]]);
  const sessions = new Map<string, string>();
  let created = 0;
  let attached = 0;
  const browser = new FakeBrowser((method, params, session) => {
    if (method === "Target.getTargets") return { targetInfos: [...tabs.values()] };
    if (method === "Target.createTarget") {
      created += 1;
      const targetId = `T-CLI-${created}`;
      tabs.set(targetId, { targetId, type: "page", url: "about:blank", title: "" });
      return { targetId };
    }
    if (method === "Target.attachToTarget") {
      attached += 1;
      const sessionId = `SESSION-${attached}`;
      sessions.set(sessionId, String(params["targetId"]));
      return { sessionId };
    }
    if (method === "Page.navigate") {
      const targetId = sessions.get(String(session)) ?? "";
      const tab = tabs.get(targetId);
      if (tab) tab.url = String(params["url"]);
      return { frameId: "FRAME-MAIN", loaderId: "LOADER-1" };
    }
    if (method === "Runtime.callFunctionOn" && String(params["functionDeclaration"] ?? "").includes("readyState")) {
      return { result: { type: "string", value: "complete" } };
    }
    return undefined;
  });
  return { browser, tabs, sessions };
}

function freshState(browser: FakeBrowser): State {
  const endpoint = { ws: "ws://fake", source: "ARDIA_PORT=9222", explicit: true, active: null, instance: "inst" };
  const state = new State(
    { session: "fresh", key: "k-fresh", owner: "k-fresh", browseFd: null, dataDir: "/tmp/ardia-open-fresh-test", dataRoot: null, noAutoDialog: false, pinTab: false },
    async () => endpoint,
  );
  state.browser = browser as unknown as State["browser"];
  state.endpoint = endpoint;
  state.instance = "inst";
  state.targetInfos.set(USER_TAB, { targetId: USER_TAB, type: "page", url: USER_URL, title: "Inbox" });
  return state;
}

async function open(state: State, argv: string[]) {
  return dispatch(new Ctx(state, { no_changes: true }, "/", {}, null, "open"), "open", argv);
}

function touchedUserTab(browser: FakeBrowser, sessions: Map<string, string>): string[] {
  return browser.sent
    .filter((entry) => (entry.session !== null && sessions.get(entry.session) === USER_TAB) || entry.params["targetId"] === USER_TAB)
    .map((entry) => entry.method);
}

describe("a fresh session's browse open never navigates the user's tab", () => {
  test("open on a fresh session creates its own tab and never attaches to or navigates the user's tab", async () => {
    const { browser, tabs, sessions } = userBrowser();
    const state = freshState(browser);
    expect(state.current).toBeNull();
    expect(state.attached).toBeNull();
    await open(state, ["https://work.example/"]);
    expect(browser.methods().filter((method) => method === "Target.createTarget")).toHaveLength(1);
    expect(state.current).toBe("T-CLI-1");
    expect(state.opened.has("T-CLI-1")).toBe(true);
    expect(tabs.get("T-CLI-1")?.url).toBe("https://work.example/");
    expect(tabs.get(USER_TAB)?.url).toBe(USER_URL);
    expect(touchedUserTab(browser, sessions)).toEqual([]);
  });

  test("a second open in the same session reuses the session's tab, still never the user's", async () => {
    const { browser, tabs, sessions } = userBrowser();
    const state = freshState(browser);
    await open(state, ["https://one.example/"]);
    await open(state, ["https://two.example/"]);
    expect(browser.methods().filter((method) => method === "Target.createTarget")).toHaveLength(1);
    expect(tabs.get("T-CLI-1")?.url).toBe("https://two.example/");
    expect(tabs.get(USER_TAB)?.url).toBe(USER_URL);
    expect(touchedUserTab(browser, sessions)).toEqual([]);
  });

  test("after tab active borrows the user's tab, open still opens a new tab instead of navigating it", async () => {
    const { browser, tabs, sessions } = userBrowser();
    const state = freshState(browser);
    state.current = USER_TAB;
    state.attached = USER_TAB;
    await open(state, ["https://work.example/"]);
    expect(browser.methods().filter((method) => method === "Target.createTarget")).toHaveLength(1);
    expect(state.current).toBe("T-CLI-1");
    expect(tabs.get(USER_TAB)?.url).toBe(USER_URL);
    expect(touchedUserTab(browser, sessions).filter((method) => method === "Page.navigate")).toEqual([]);
  });

  test("only open --here, asked for by name, navigates the borrowed user tab", async () => {
    const { browser, tabs } = userBrowser();
    const state = freshState(browser);
    state.current = USER_TAB;
    state.attached = USER_TAB;
    await open(state, ["--here", "https://work.example/"]);
    expect(browser.methods().filter((method) => method === "Target.createTarget")).toHaveLength(0);
    expect(tabs.get(USER_TAB)?.url).toBe("https://work.example/");
  });

  test("open --here on a fresh session refuses instead of picking the user's tab", async () => {
    const { browser, tabs, sessions } = userBrowser();
    const state = freshState(browser);
    await expect(open(state, ["--here", "https://work.example/"])).rejects.toThrow();
    expect(tabs.get(USER_TAB)?.url).toBe(USER_URL);
    expect(touchedUserTab(browser, sessions)).toEqual([]);
    expect(browser.methods().filter((method) => method === "Target.createTarget")).toHaveLength(0);
  });
});
