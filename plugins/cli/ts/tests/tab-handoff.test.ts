import { afterAll, describe, expect, test } from "bun:test";
import "./libc-loaded.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { closeTab } from "../src/browse/commands/tabs.ts";
import { Ctx } from "../src/browse/commands/ctx.ts";
import { BrowseError } from "../src/browse/daemon-errors.ts";
import { browseDir, closeFd, DIR_NAME, readPrivateJson, takeLock, writePrivateJson } from "../src/browse/paths.ts";
import { Registry, SESSION_TABS } from "../src/browse/state/registry.ts";
import { State } from "../src/browse/state/state.ts";
import { FakeBrowser } from "./m3/core-helpers.ts";

const dirs: string[] = [];

function scratchDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ardia-tab-handoff-")));
  dirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

function sessionState(fd: number, key: string, session: string, browser: FakeBrowser, targets: Record<string, unknown>[], instance = "inst"): State {
  const state = new State(
    { session, key, owner: key, browseFd: fd, dataDir: null, dataRoot: null, noAutoDialog: false, pinTab: false },
    async () => ({ ws: "ws://fake", source: "port", explicit: true, active: null, instance: null }),
  );
  state.browser = browser as unknown as State["browser"];
  state.instance = instance;
  for (const info of targets) state.targetInfos.set(String(info["targetId"]), info);
  return state;
}

describe("shared CLI-opened tab ownership hand-off", () => {
  test("closing session A hands off a shared CLI tab to session B so B cleanly closes it", async () => {
    const root = scratchDir();
    const fd = browseDir(root);
    const keyA = "a".repeat(24);
    const keyB = "b".repeat(24);
    const lockA = takeLock(`${keyA}.lock`, fd);
    const lockB = takeLock(`${keyB}.lock`, fd);
    try {
      const regA = new Registry(fd, keyA, "sess-a");
      const regB = new Registry(fd, keyB, "sess-b");
      regA.noteOpened("inst", "T1");
      regA.noteUsing("inst", "T1");
      regB.noteUsing("inst", "T1");

      const first = regA.reserveCloseOrHandoff("inst", "T1");
      expect(first.reserved).toBe(false);
      expect(first.users).toEqual(["sess-b"]);
      expect(first.handedTo).toBe("sess-b");
      regA.forget();
      closeFd(lockA);

      expect(regB.adoptOwned("inst", true)).toEqual(["T1"]);
      const second = regB.reserveCloseOrHandoff("inst", "T1");
      expect(second.reserved).toBe(true);
      regB.finishClose("inst", "T1");
      expect(regB.adoptOwned("inst")).toEqual([]);
    } finally {
      closeFd(lockB);
      closeFd(fd);
    }
  });

  test("three sessions sharing a CLI tab chain hand-offs until the last session closes it", () => {
    const root = scratchDir();
    const fd = browseDir(root);
    const keyA = "1".repeat(24);
    const keyB = "2".repeat(24);
    const keyC = "3".repeat(24);
    const lockA = takeLock(`${keyA}.lock`, fd);
    const lockB = takeLock(`${keyB}.lock`, fd);
    const lockC = takeLock(`${keyC}.lock`, fd);
    try {
      const regA = new Registry(fd, keyA, "a");
      const regB = new Registry(fd, keyB, "b");
      const regC = new Registry(fd, keyC, "c");
      regA.noteOpened("inst", "T1");
      regA.noteUsing("inst", "T1");
      regB.noteUsing("inst", "T1");
      regC.noteUsing("inst", "T1");

      const closeA = regA.reserveCloseOrHandoff("inst", "T1");
      expect(closeA.reserved).toBe(false);
      expect(closeA.handedTo).toBe("b");
      regA.forget();
      closeFd(lockA);

      expect(regB.adoptOwned("inst", true)).toEqual(["T1"]);
      const closeB = regB.reserveCloseOrHandoff("inst", "T1");
      expect(closeB.reserved).toBe(false);
      expect(closeB.handedTo).toBe("c");
      regB.forget();
      closeFd(lockB);

      expect(regC.adoptOwned("inst", true)).toEqual(["T1"]);
      const closeC = regC.reserveCloseOrHandoff("inst", "T1");
      expect(closeC.reserved).toBe(true);
      regC.finishClose("inst", "T1");
    } finally {
      closeFd(lockC);
      closeFd(fd);
    }
  });

  test("if the opening session crashes without forget(), the remaining live session adopts and closes the tab", async () => {
    const root = scratchDir();
    const fd = browseDir(root);
    const keyA = "c".repeat(24);
    const keyB = "d".repeat(24);
    const lockA = takeLock(`${keyA}.lock`, fd);
    const lockB = takeLock(`${keyB}.lock`, fd);
    try {
      const regA = new Registry(fd, keyA, "crashed");
      regA.noteOpened("inst", "T1");
      regA.noteUsing("inst", "T1");

      const targets = [{ targetId: "T1", type: "page", url: "https://example.com/", title: "Ex" }];
      const browser = new FakeBrowser((method) => (method === "Target.getTargets" ? { targetInfos: targets } : undefined));
      const stateB = sessionState(fd, keyB, "survivor", browser, targets);
      stateB.current = "T1";

      closeFd(lockA);

      const closed = await closeTab(new Ctx(stateB, {}, "/", {}, null, "tab"), undefined);
      expect((closed.data as Record<string, unknown>)["targetId"]).toBe("T1");
      expect(browser.methods()).toContain("Target.closeTarget");
    } finally {
      closeFd(lockB);
      closeFd(fd);
    }
  });

  test("session B can close a CLI-opened tab after A moves on, gets tab_in_use while A still uses it, and never closes user tabs", async () => {
    const root = scratchDir();
    const fd = browseDir(root);
    const keyA = "e".repeat(24);
    const keyB = "f".repeat(24);
    const lockA = takeLock(`${keyA}.lock`, fd);
    const lockB = takeLock(`${keyB}.lock`, fd);
    try {
      const targets = [
        { targetId: "T1", type: "page", url: "https://cli.example/", title: "CLI" },
        { targetId: "T2", type: "page", url: "https://other.example/", title: "Other" },
        { targetId: "USER", type: "page", url: "https://user.example/", title: "User" },
      ];
      const browser = new FakeBrowser((method) => (method === "Target.getTargets" ? { targetInfos: targets } : undefined));

      const stateA = sessionState(fd, keyA, "sess-a", browser, targets);
      const stateB = sessionState(fd, keyB, "sess-b", browser, targets);
      stateA.opened.add("T1");
      stateA.registry.noteOpened("inst", "T1");
      stateA.current = "T1";
      stateB.current = "T1";

      let caught: unknown;
      try {
        await closeTab(new Ctx(stateB, {}, "/", {}, null, "tab"), "T1");
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(BrowseError);
      expect((caught as BrowseError).code).toBe("tab_in_use");

      let userErr: unknown;
      try {
        await closeTab(new Ctx(stateB, {}, "/", {}, null, "tab"), "USER");
      } catch (error) {
        userErr = error;
      }
      expect((userErr as BrowseError).text).toContain("is one of the user's tabs");

      stateA.current = "T2";
      const closed = await closeTab(new Ctx(stateB, {}, "/", {}, null, "tab"), "T1");
      expect((closed.data as Record<string, unknown>)["targetId"]).toBe("T1");
      expect(browser.methods()).toContain("Target.closeTarget");
    } finally {
      closeFd(lockA);
      closeFd(lockB);
      closeFd(fd);
    }
  });

  test("concurrent close where non-owner runs adoptOwned(closing=true) first releases its using entry so owner closes the tab", () => {
    const root = scratchDir();
    const fd = browseDir(root);
    const keyA = "4".repeat(24);
    const keyB = "5".repeat(24);
    const lockA = takeLock(`${keyA}.lock`, fd);
    const lockB = takeLock(`${keyB}.lock`, fd);
    try {
      const regA = new Registry(fd, keyA, "owner");
      const regB = new Registry(fd, keyB, "guest");
      regA.noteOpened("inst", "T1");
      regA.noteUsing("inst", "T1");
      regB.noteUsing("inst", "T1");

      expect(regB.adoptOwned("inst", true)).toEqual([]);
      const outcome = regA.reserveCloseOrHandoff("inst", "T1");
      expect(outcome.reserved).toBe(true);
      regA.finishClose("inst", "T1");
    } finally {
      closeFd(lockA);
      closeFd(lockB);
      closeFd(fd);
    }
  });
});

describe("a handed-off tab's saved record moves with its ownership", () => {
  const ownerA = "1".repeat(24);
  const ownerB = "2".repeat(24);

  test("a clean hand-off moves the leaving session's saved app-tab record to the next owner in the same step", () => {
    const root = scratchDir();
    const fd = browseDir(root);
    const keyA = "e".repeat(24);
    const keyB = "f".repeat(24);
    const lockA = takeLock(`${keyA}.lock`, fd);
    const lockB = takeLock(`${keyB}.lock`, fd);
    try {
      const regA = new Registry(fd, keyA, "sess-a", ownerA);
      const regB = new Registry(fd, keyB, "sess-b", ownerB);
      regA.noteOpened("inst", "T1");
      regA.updateSessionTabs(new Map([["app-1", { run: "run-a", target: "T1" }]]), []);
      regA.noteUsing("inst", "T1");
      regB.noteUsing("inst", "T1");
      const outcome = regA.reserveCloseOrHandoff("inst", "T1");
      expect(outcome.handedTo).toBe("sess-b");
      expect([...regA.sessionTabs().keys()]).toEqual([]);
      expect(regB.sessionTabs().get("app-1")?.target).toBe("T1");
    } finally {
      closeFd(lockA);
      closeFd(lockB);
      closeFd(fd);
    }
  });

  test("after a crash the survivor takes the record, so the restarted session can't reclaim the tab", () => {
    const root = scratchDir();
    const fd = browseDir(root);
    const keyA = "3".repeat(24);
    const keyA2 = "4".repeat(24);
    const keyB = "5".repeat(24);
    const lockA = takeLock(`${keyA}.lock`, fd);
    const lockB = takeLock(`${keyB}.lock`, fd);
    const lockA2 = takeLock(`${keyA2}.lock`, fd);
    try {
      const regA = new Registry(fd, keyA, "sess-a", ownerA);
      const regB = new Registry(fd, keyB, "sess-b", ownerB);
      regA.noteOpened("inst", "T1");
      regA.updateSessionTabs(new Map([["app-1", { run: "run-a", target: "T1" }]]), []);
      regA.noteUsing("inst", "T1");
      regB.noteUsing("inst", "T1");
      closeFd(lockA);
      expect(regB.adoptOwned("inst")).toEqual(["T1"]);
      expect(regB.sessionTabs().get("app-1")?.target).toBe("T1");

      const browser = new FakeBrowser();
      const restarted = new State(
        { session: "sess-a", key: keyA2, owner: ownerA, browseFd: fd, dataDir: null, dataRoot: null, noAutoDialog: false, pinTab: false },
        async () => ({ ws: "ws://fake", source: "port", explicit: true, active: null, instance: null }),
      );
      restarted.browser = browser as unknown as State["browser"];
      restarted.instance = "inst";
      restarted.noteAppTabs(new Map([["T1", "app-1"]]));
      expect(restarted.opened.has("T1")).toBe(false);
      expect(regB.sessionTabs().get("app-1")?.target).toBe("T1");
    } finally {
      closeFd(lockA2);
      closeFd(lockB);
      closeFd(fd);
    }
  });

  test("the session that takes a tab over keeps it across its own restart", () => {
    const root = scratchDir();
    const fd = browseDir(root);
    const keyA = "6".repeat(24);
    const keyB = "7".repeat(24);
    const keyB2 = "8".repeat(24);
    const lockA = takeLock(`${keyA}.lock`, fd);
    const lockB = takeLock(`${keyB}.lock`, fd);
    try {
      const regA = new Registry(fd, keyA, "sess-a", ownerA);
      const regB = new Registry(fd, keyB, "sess-b", ownerB);
      regA.noteOpened("inst", "T1");
      regA.updateSessionTabs(new Map([["app-1", { run: "run-a", target: "T1" }]]), []);
      regA.noteUsing("inst", "T1");
      regB.noteUsing("inst", "T1");
      regA.reserveCloseOrHandoff("inst", "T1");
      regA.forget();
      closeFd(lockA);
      regB.forget();
      closeFd(lockB);
      const lockB2 = takeLock(`${keyB2}.lock`, fd);
      try {
        const restarted = new State(
          { session: "sess-b", key: keyB2, owner: ownerB, browseFd: fd, dataDir: null, dataRoot: null, noAutoDialog: false, pinTab: false },
          async () => ({ ws: "ws://fake", source: "port", explicit: true, active: null, instance: null }),
        );
        restarted.browser = new FakeBrowser() as unknown as State["browser"];
        restarted.instance = "inst";
        restarted.noteAppTabs(new Map([["T1", "app-1"]]));
        expect(restarted.opened.has("T1")).toBe(true);
      } finally {
        closeFd(lockB2);
      }
    } finally {
      closeFd(fd);
    }
  });
});

describe("hand-offs stay whole across upgrades, stale reads and crashes", () => {
  const ownerA = "a1".repeat(12);
  const ownerB = "b2".repeat(12);

  function writtenByOlderBuild(fd: number, instance: string, key: string): void {
    const name = Registry.fileFor(instance);
    const data = readPrivateJson(name, fd) as Map<string, unknown>;
    for (const entry of (data.get("opened") as Map<string, Map<string, unknown>>).values()) if (entry.get("key") === key) entry.delete("owner");
    for (const [user, entry] of data.get("using") as Map<string, Map<string, unknown>>) if (user.startsWith(key)) entry.delete("owner");
    writePrivateJson(name, fd, data as never);
  }

  function shared(fd: number, keyA: string, keyB: string): { regA: Registry; regB: Registry } {
    const regA = new Registry(fd, keyA, "sess-a", ownerA);
    const regB = new Registry(fd, keyB, "sess-b", ownerB);
    regA.noteOpened("inst", "T1");
    regA.updateSessionTabs(new Map([["app-1", { run: "run-a", target: "T1" }]]), []);
    regA.noteUsing("inst", "T1");
    regB.noteUsing("inst", "T1");
    return { regA, regB };
  }

  function dieWhenNaming(registry: Registry, target: string, newOwnerKey: string): void {
    const dying = registry as unknown as { persistRegistry: (name: string, dir: number, data: Map<string, unknown>) => void };
    const persist = dying.persistRegistry.bind(registry);
    dying.persistRegistry = (name, dir, data) => {
      const owner = (data.get("opened") as Map<string, Map<string, unknown>> | undefined)?.get(target);
      if (owner?.get("key") === newOwnerKey) throw new Error("the process died here");
      persist(name, dir, data);
    };
  }

  function restartedState(fd: number, key: string, owner: string, session: string): State {
    const state = new State(
      { session, key, owner, browseFd: fd, dataDir: null, dataRoot: null, noAutoDialog: false, pinTab: false },
      async () => ({ ws: "ws://fake", source: "port", explicit: true, active: null, instance: null }),
    );
    state.browser = new FakeBrowser() as unknown as State["browser"];
    state.instance = "inst";
    return state;
  }

  test("a tab an older build recorded without an owner still moves its saved record to a newer build on hand-off", () => {
    const fd = browseDir(scratchDir());
    const keyA = "c1".repeat(12);
    const keyB = "d2".repeat(12);
    const lockA = takeLock(`${keyA}.lock`, fd);
    const lockB = takeLock(`${keyB}.lock`, fd);
    try {
      const { regA, regB } = shared(fd, keyA, keyB);
      writtenByOlderBuild(fd, "inst", keyA);
      expect(regA.reserveCloseOrHandoff("inst", "T1").handedTo).toBe("sess-b");
      expect([...regA.sessionTabs().keys()]).toEqual([]);
      expect(regB.sessionTabs().get("app-1")?.target).toBe("T1");
    } finally {
      closeFd(lockA);
      closeFd(lockB);
      closeFd(fd);
    }
  });

  test("a restarted session working from a read taken before the hand-off can't take the tab back", () => {
    const fd = browseDir(scratchDir());
    const keyA = "e3".repeat(12);
    const keyA2 = "f4".repeat(12);
    const keyB = "a5".repeat(12);
    const lockA = takeLock(`${keyA}.lock`, fd);
    const lockB = takeLock(`${keyB}.lock`, fd);
    const lockA2 = takeLock(`${keyA2}.lock`, fd);
    try {
      const { regA, regB } = shared(fd, keyA, keyB);
      const stale = regA.sessionTabs();
      regA.reserveCloseOrHandoff("inst", "T1");
      regA.forget();
      closeFd(lockA);
      const restarted = restartedState(fd, keyA2, ownerA, "sess-a");
      restarted.registry.sessionTabs = () => stale;
      restarted.noteAppTabs(new Map([["T1", "app-1"]]));
      expect(restarted.opened.has("T1")).toBe(false);
      expect(regB.adoptOwned("inst")).toEqual(["T1"]);
      expect(new Registry(fd, keyA2, "sess-a", ownerA).sessionTabs().size).toBe(0);
      expect(regB.sessionTabs().get("app-1")?.target).toBe("T1");
    } finally {
      closeFd(lockA2);
      closeFd(lockB);
      closeFd(fd);
    }
  });

  test("a restarted session can't re-adopt a tab another live session is using after the old owner died", () => {
    const fd = browseDir(scratchDir());
    const keyA = "1a".repeat(12);
    const keyA2 = "2b".repeat(12);
    const keyB = "3c".repeat(12);
    const lockA = takeLock(`${keyA}.lock`, fd);
    const lockB = takeLock(`${keyB}.lock`, fd);
    const lockA2 = takeLock(`${keyA2}.lock`, fd);
    try {
      const { regB } = shared(fd, keyA, keyB);
      closeFd(lockA);
      const restarted = restartedState(fd, keyA2, ownerA, "sess-a");
      restarted.noteAppTabs(new Map([["T1", "app-1"]]));
      expect(restarted.opened.has("T1")).toBe(false);
      expect(regB.adoptOwned("inst")).toEqual(["T1"]);
      expect(regB.sessionTabs().get("app-1")?.target).toBe("T1");
      expect(new Registry(fd, keyA2, "sess-a", ownerA).sessionTabs().size).toBe(0);
    } finally {
      closeFd(lockA2);
      closeFd(lockB);
      closeFd(fd);
    }
  });

  test("a session that restarts with the same key after dying between the two hand-off writes finishes the hand-off", () => {
    const fd = browseDir(scratchDir());
    const keyA = "4d".repeat(12);
    const keyB = "5e".repeat(12);
    const lockA = takeLock(`${keyA}.lock`, fd);
    const lockB = takeLock(`${keyB}.lock`, fd);
    try {
      const { regA, regB } = shared(fd, keyA, keyB);
      dieWhenNaming(regA, "T1", keyB);
      expect(() => regA.reserveCloseOrHandoff("inst", "T1")).toThrow("the process died here");
      expect(regB.sessionTabs().get("app-1")?.target).toBe("T1");
      const sameBuild = new Registry(fd, keyA, "sess-a", ownerA);
      expect(sameBuild.adoptOwned("inst")).toEqual([]);
      expect(sameBuild.readoptOwned("inst", "T1", "app-1")).toBe(false);
      expect(regB.adoptOwned("inst")).toEqual(["T1"]);
      expect(sameBuild.sessionTabs().size).toBe(0);
    } finally {
      closeFd(lockA);
      closeFd(lockB);
      closeFd(fd);
    }
  });

  test("the hand-off recipient keeps and closes a tab whose saved record it holds when the old owner restarts on the same key before it recovers", () => {
    const fd = browseDir(scratchDir());
    const keyA = "6f".repeat(12);
    const keyB = "7a".repeat(12);
    const lockA = takeLock(`${keyA}.lock`, fd);
    const lockB = takeLock(`${keyB}.lock`, fd);
    try {
      const { regA, regB } = shared(fd, keyA, keyB);
      dieWhenNaming(regA, "T1", keyB);
      expect(() => regA.reserveCloseOrHandoff("inst", "T1")).toThrow("the process died here");
      const sameBuild = new Registry(fd, keyA, "sess-a", ownerA);
      expect(regB.adoptOwned("inst", true)).toEqual(["T1"]);
      const recipient = restartedState(fd, keyB, ownerB, "sess-b");
      recipient.noteAppTabs(new Map([["T1", "app-1"]]));
      expect(recipient.opened.has("T1")).toBe(true);
      expect(regB.sessionTabs().get("app-1")?.target).toBe("T1");
      const closing = regB.reserveCloseOrHandoff("inst", "T1");
      expect(closing).toEqual({ reserved: true, users: [], handedTo: null });
      regB.finishClose("inst", "T1");
      regB.updateSessionTabs(new Map(), ["app-1"]);
      expect(sameBuild.adoptOwned("inst")).toEqual([]);
      expect(regB.adoptOwned("inst")).toEqual([]);
      expect(sameBuild.sessionTabs().size).toBe(0);
      expect(regB.sessionTabs().size).toBe(0);
    } finally {
      closeFd(lockA);
      closeFd(lockB);
      closeFd(fd);
    }
  });

  test("a session that dies while forget names the next owner leaves no stale use, so the recipient can close the tab", () => {
    const fd = browseDir(scratchDir());
    const keyA = "8b".repeat(12);
    const keyB = "9c".repeat(12);
    const lockA = takeLock(`${keyA}.lock`, fd);
    const lockB = takeLock(`${keyB}.lock`, fd);
    try {
      const { regA, regB } = shared(fd, keyA, keyB);
      dieWhenNaming(regA, "T1", keyB);
      expect(() => regA.forget()).toThrow("the process died here");
      const sameBuild = new Registry(fd, keyA, "sess-a", ownerA);
      expect(regB.adoptOwned("inst", true)).toEqual(["T1"]);
      expect(regB.reserveCloseOrHandoff("inst", "T1")).toEqual({ reserved: true, users: [], handedTo: null });
      regB.finishClose("inst", "T1");
      expect(sameBuild.adoptOwned("inst")).toEqual([]);
    } finally {
      closeFd(lockA);
      closeFd(lockB);
      closeFd(fd);
    }
  });
});
