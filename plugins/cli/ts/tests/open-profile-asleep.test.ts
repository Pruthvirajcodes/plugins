import { afterAll, describe, expect, test } from "bun:test";
import "./libc-loaded.ts";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { splitGlobals } from "../src/browse/args.ts";
import { commandHelp } from "../src/browse/help.ts";
import { OVERVIEW } from "../src/browse/help-text.ts";
import { dispatch } from "../src/browse/commands/all.ts";
import { Ctx } from "../src/browse/commands/ctx.ts";
import { Cancelled, withSignal } from "../src/browse/cdp/cancel.ts";
import { appTabTarget, type AppTabState, closeAppTab, openProfileTab } from "../src/browse/state/apptabs.ts";
import { State } from "../src/browse/state/state.ts";
import { FakeBrowser } from "./m3/core-helpers.ts";

const servers: net.Server[] = [];
const dirs: string[] = [];

afterAll(() => {
  for (const server of servers) server.close();
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

async function startControlServer(handler: (method: string, params: Record<string, unknown> | undefined) => unknown): Promise<{ dir: string; socketPath: string }> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ardia-ctrl-")));
  dirs.push(dir);
  const socketPath = path.join(dir, "ArdiaControl.sock");
  const server = net.createServer((socket) => {
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      for (let at = buf.indexOf("\n"); at >= 0; at = buf.indexOf("\n")) {
        const line = buf.slice(0, at);
        buf = buf.slice(at + 1);
        const msg = JSON.parse(line) as { id: number; method: string; params?: Record<string, unknown> };
        if (msg.method === "hello") {
          socket.write(`${JSON.stringify({ id: msg.id, result: { app: "Ardia", version: "0.2.50", protocol: 4 } })}\n`);
        } else {
          const result = handler(msg.method, msg.params);
          if (result && typeof result === "object" && "error" in result) {
            socket.write(`${JSON.stringify({ id: msg.id, error: (result as { error: unknown }).error })}\n`);
          } else {
            socket.write(`${JSON.stringify({ id: msg.id, result })}\n`);
          }
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  servers.push(server);
  return { dir, socketPath };
}

function fakeAppState(dir: string, targets: Map<string, Record<string, unknown>>, onRefresh?: () => void): AppTabState {
  return {
    endpoint: { ws: "ws://fake", source: "ARDIA_PORT=9222", explicit: true, active: null, instance: "inst" },
    caller: { name: "test", app: null },
    dataDir: dir,
    targetInfos: targets,
    appTabs: new Map(),
    appGenerations: new Map(),
    async refreshTargets() {
      onRefresh?.();
    },
  };
}

describe("browse open --profile and tab new --profile", () => {
  test("splitGlobals allows --profile on open and tab and rejects it on unrelated commands", () => {
    expect(splitGlobals(["open", "https://example.com", "--profile", "work"]).rest).toEqual(["open", "https://example.com", "--profile", "work"]);
    expect(splitGlobals(["open", "--profile=work", "https://example.com"]).rest).toEqual(["open", "--profile=work", "https://example.com"]);
    expect(splitGlobals(["tab", "new", "https://example.com", "--profile", "work"]).rest).toEqual(["tab", "new", "https://example.com", "--profile", "work"]);
    expect(() => splitGlobals(["click", "@e1", "--profile", "work"])).toThrow("launch options have no effect");
  });

  test("open --profile and tab new --profile create a tab in that profile via the control socket and attach", async () => {
    const calls: { method: string; params: Record<string, unknown> | undefined }[] = [];
    let poll = 0;
    const { dir } = await startControlServer((method, params) => {
      calls.push({ method, params });
      if (method === "apply") {
        const ops = (params?.["ops"] as Record<string, unknown>[]) ?? [];
        const op = ops[0];
        if (op?.["op"] === "open") return { ok: true, results: [{ op: "open", tabs: ["tab-work-1"] }] };
        if (op?.["op"] === "tab.wake") return { ok: true, results: [{ op: "tab.wake", outcomes: { "tab-work-1": "loading" } }] };
        return { ok: true, results: [] };
      }
      if (method === "windows") {
        poll += 1;
        return [
          {
            id: "w-1",
            tabs: [
              { id: "tab-other", targetId: "T-OTHER", url: "https://personal.example/", title: "Personal", active: true },
              { id: "tab-work-1", targetId: poll >= 2 ? "T-WORK-1" : null, url: "about:blank", title: "", active: false, pageGeneration: 1 },
            ],
          },
        ];
      }
      if (method === "workspace") {
        return {
          windows: [
            {
              id: "w-1",
              spaces: [{ profile: "work", topApps: [], pinned: [], tabs: [{ type: "tab", id: "tab-work-1", asleep: false }] }],
            },
          ],
        };
      }
      return {};
    });

    const browser = new FakeBrowser((method, params) => {
      if (method === "Target.getTargets") {
        return {
          targetInfos: [
            { targetId: "T-OTHER", type: "page", url: "https://personal.example/", title: "Personal" },
            { targetId: "T-WORK-1", type: "page", url: "about:blank", title: "" },
          ],
        };
      }
      if (method === "Page.navigate") return { frameId: "FRAME-MAIN", loaderId: "LOADER-1" };
      if (method === "Runtime.callFunctionOn" && String(params["functionDeclaration"] ?? "").includes("readyState")) {
        return { result: { type: "string", value: "complete" } };
      }
      return undefined;
    });

    const state = new State(
      { session: "s1", key: "k1", owner: "k1", browseFd: null, dataDir: dir, dataRoot: null, noAutoDialog: false, pinTab: false },
      async () => ({ ws: "ws://fake", source: "ARDIA_PORT=9222", explicit: true, active: null, instance: "inst" }),
    );
    state.browser = browser as unknown as State["browser"];
    state.endpoint = { ws: "ws://fake", source: "ARDIA_PORT=9222", explicit: true, active: null, instance: "inst" };
    state.instance = "inst";
    state.current = "T-OTHER";
    state.targetInfos.set("T-OTHER", { targetId: "T-OTHER", type: "page", url: "https://personal.example/", title: "Personal" });

    const opened = await dispatch(new Ctx(state, { no_changes: true }, "/", {}, null, "open"), "open", ["https://work.example/", "--profile", "work"]);
    expect((opened.data as Record<string, unknown>)["profile"]).toBe("work");
    expect(state.current).toBe("T-WORK-1");
    expect(state.opened.has("T-WORK-1")).toBe(true);
    expect(calls.some((c) => c.method === "apply" && ((c.params?.["ops"] as Record<string, unknown>[])[0]?.["profile"] === "work"))).toBe(true);
    expect(calls.some((c) => c.method === "apply" && ((c.params?.["ops"] as Record<string, unknown>[])[0]?.["op"] === "tab.wake"))).toBe(true);

    poll = 2;
    const tabNew = await dispatch(new Ctx(state, {}, "/", {}, null, "tab"), "tab", ["new", "--profile", "work"]);
    expect((tabNew.data as Record<string, unknown>)["profile"]).toBe("work");
    await expect(dispatch(new Ctx(state, {}, "/", {}, null, "tab"), "tab", ["list", "--profile", "work"])).rejects.toThrow("tab --profile only applies to `tab new`");
  });
});

describe("appTabTarget distinguishes freshly opened, chrome-error, and asleep tabs", () => {
  test("waits briefly for a freshly opened tab whose targetId arrives after a short delay", async () => {
    let calls = 0;
    const { dir } = await startControlServer((method) => {
      if (method === "windows") {
        calls += 1;
        return [{ id: "w-1", tabs: [{ id: "tab-fresh", targetId: calls >= 2 ? "T-FRESH" : null, url: "https://a.test/", title: "A", active: false }] }];
      }
      if (method === "workspace") {
        return { windows: [{ id: "w-1", spaces: [{ topApps: [], pinned: [], tabs: [{ type: "tab", id: "tab-fresh", asleep: false }] }] }] };
      }
      return {};
    });
    const targets = new Map<string, Record<string, unknown>>();
    const state = fakeAppState(dir, targets, () => {
      if (calls >= 1) targets.set("T-FRESH", { targetId: "T-FRESH", type: "page", url: "https://a.test/", title: "A" });
    });
    const found = await appTabTarget(state, "tab-fresh", { waitSeconds: 1.0, pollSeconds: 0.05 });
    expect(found.target).toBe("T-FRESH");
    expect(calls).toBeGreaterThanOrEqual(2);
  });

  test("reports navigation_failed instead of tab_asleep for a chrome-error tab", async () => {
    const { dir } = await startControlServer((method) => {
      if (method === "windows") {
        return [{ id: "w-1", tabs: [{ id: "tab-err", targetId: null, url: "chrome-error://chromewebdata/", title: "Site can't be reached", active: false }] }];
      }
      return {};
    });
    const found = await appTabTarget(fakeAppState(dir, new Map()), "tab-err", { waitSeconds: 0.5, pollSeconds: 0.05 });
    expect(found.code).toBe("navigation_failed");
    expect(found.asleep).toBeUndefined();
    expect(found.error).toContain("failed to load");
  });

  test("reports timeout instead of tab_asleep when a non-asleep tab never attaches a target", async () => {
    const { dir } = await startControlServer((method) => {
      if (method === "windows") {
        return [{ id: "w-1", tabs: [{ id: "tab-loading", targetId: null, url: "https://slow.example/", title: "", active: false }] }];
      }
      if (method === "workspace") {
        return { windows: [{ id: "w-1", spaces: [{ topApps: [], pinned: [], tabs: [{ type: "tab", id: "tab-loading", asleep: false }] }] }] };
      }
      return {};
    });
    const found = await appTabTarget(fakeAppState(dir, new Map()), "tab-loading", { waitSeconds: 0.15, pollSeconds: 0.05 });
    expect(found.code).toBe("timeout");
    expect(found.asleep).toBeUndefined();
    expect(found.error).toContain("still loading");
  });

  test("reports timeout, not tab_asleep, when Ardia can't say whether a targetless tab is asleep", async () => {
    const { dir } = await startControlServer((method) => {
      if (method === "windows") return [{ id: "w-1", tabs: [{ id: "tab-unknown", targetId: null, url: "https://later.example/", title: "", active: false }] }];
      if (method === "workspace") return { error: { code: -32601, message: "unknown method workspace" } };
      return {};
    });
    const found = await appTabTarget(fakeAppState(dir, new Map()), "tab-unknown", { waitSeconds: 0.15, pollSeconds: 0.05 });
    expect(found.code).toBe("timeout");
    expect(found.asleep).toBeUndefined();
    expect(found.error).toContain("ardia tabs wake tab-unknown");
  });

  test("reports tab_asleep immediately without waiting when workspace says asleep: true", async () => {
    let windowsCalls = 0;
    const { dir } = await startControlServer((method) => {
      if (method === "windows") {
        windowsCalls += 1;
        return [{ id: "w-1", tabs: [{ id: "tab-sleep", targetId: null, url: "https://old.example/", title: "Old", active: false }] }];
      }
      if (method === "workspace") {
        return { windows: [{ id: "w-1", spaces: [{ topApps: [], pinned: [], tabs: [{ type: "tab", id: "tab-sleep", asleep: true }] }] }] };
      }
      return {};
    });
    const found = await appTabTarget(fakeAppState(dir, new Map()), "tab-sleep", { waitSeconds: 2.0, pollSeconds: 0.05 });
    expect(found.code).toBe("tab_asleep");
    expect(found.asleep).toBe(true);
    expect(windowsCalls).toBe(1);
  });
});

describe("cancelling a profile tab never orphans it", () => {
  const closesOf = (calls: { method: string; params: Record<string, unknown> | undefined }[]) =>
    calls.filter((call) => call.method === "apply" && (call.params?.["ops"] as Record<string, unknown>[])[0]?.["op"] === "tab.close").map((call) => (call.params?.["ops"] as Record<string, unknown>[])[0]?.["tabs"]);

  test("the cleanup close still reaches Ardia when the command was already cancelled", async () => {
    const calls: { method: string; params: Record<string, unknown> | undefined }[] = [];
    const { dir } = await startControlServer((method, params) => {
      calls.push({ method, params });
      return { ok: true, results: [] };
    });
    const aborted = new AbortController();
    aborted.abort();
    await withSignal(aborted.signal, () => closeAppTab(fakeAppState(dir, new Map()), "tab-orphan"));
    expect(closesOf(calls)).toEqual([["tab-orphan"]]);
  });

  test("a tab Ardia opens after the command was cancelled mid-request is closed when its reply arrives", async () => {
    const calls: { method: string; params: Record<string, unknown> | undefined }[] = [];
    let answerOpen: (() => void) | null = null;
    const opened = new Promise<void>((resolve) => {
      answerOpen = resolve;
    });
    const slow = await startSlowOpen(opened, calls);
    const controller = new AbortController();
    const pending = withSignal(controller.signal, () => openProfileTab(fakeAppState(slow, new Map()), "work"));
    await new Promise((resolve) => setTimeout(resolve, 30));
    controller.abort();
    await expect(pending).rejects.toBeInstanceOf(Cancelled);
    (answerOpen as unknown as () => void)();
    for (let tries = 0; tries < 50 && closesOf(calls).length === 0; tries += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(closesOf(calls)).toEqual([["tab-late"]]);
  });
});

async function startSlowOpen(opened: Promise<void>, calls: { method: string; params: Record<string, unknown> | undefined }[]): Promise<string> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ardia-ctrl-")));
  dirs.push(dir);
  const socketPath = path.join(dir, "ArdiaControl.sock");
  const server = net.createServer((socket) => {
    let buf = "";
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      for (let at = buf.indexOf("\n"); at >= 0; at = buf.indexOf("\n")) {
        const line = buf.slice(0, at);
        buf = buf.slice(at + 1);
        const msg = JSON.parse(line) as { id: number; method: string; params?: Record<string, unknown> };
        if (msg.method === "hello") {
          socket.write(`${JSON.stringify({ id: msg.id, result: { app: "Ardia", version: "0.2.50", protocol: 4 } })}\n`);
          continue;
        }
        calls.push({ method: msg.method, params: msg.params });
        const op = (msg.params?.["ops"] as Record<string, unknown>[] | undefined)?.[0]?.["op"];
        if (op === "open") {
          void opened.then(() => {
            if (!socket.destroyed) socket.write(`${JSON.stringify({ id: msg.id, result: { ok: true, results: [{ op: "open", tabs: ["tab-late"] }] } })}\n`);
          });
        } else {
          socket.write(`${JSON.stringify({ id: msg.id, result: { ok: true, results: [] } })}\n`);
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  servers.push(server);
  return dir;
}

describe("--profile needs a name and is documented", () => {
  test("open and tab new refuse an empty --profile before reaching the browser", async () => {
    const browser = new FakeBrowser();
    const state = new State(
      { session: "s1", key: "k1", owner: "k1", browseFd: null, dataDir: null, dataRoot: null, noAutoDialog: false, pinTab: false },
      async () => ({ ws: "ws://fake", source: "ARDIA_PORT=9222", explicit: true, active: null, instance: "inst" }),
    );
    state.browser = browser as unknown as State["browser"];
    for (const [name, argv] of [["open", ["https://a.test/", "--profile", ""]], ["open", ["--profile=", "--here", "https://a.test/"]], ["tab", ["new", "--profile", ""]]] as const) {
      await expect(dispatch(new Ctx(state, { no_changes: true }, "/", {}, null, name), name, [...argv])).rejects.toThrow("--profile needs the name of an Ardia profile");
    }
    expect(browser.sent).toEqual([]);
  });

  test("open and tab help name --profile, and it isn't listed as an unsupported launch option", () => {
    expect(commandHelp("open")).toContain("[--profile name]");
    expect(commandHelp("tab")).toContain("new [--label name] [--profile name] [--background] [--lean] [--instant-motion] [url]");
    expect(OVERVIEW).not.toMatch(/launch options \([^)]*--profile/u);
  });
});
