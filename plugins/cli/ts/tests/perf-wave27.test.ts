import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import "./libc-loaded.ts";
import { closeFd, lockWithin, openPrivateFile, readPrivateJson } from "../src/browse/paths.ts";
import { dropSpare, hasSpare, resetSpares, scheduleWarmSpare, stopSpares, takeRunner } from "../src/browse/script/host.ts";
import { Registry } from "../src/browse/state/registry.ts";
import type { JsonObject } from "../src/json.ts";

async function waitFor(check: () => boolean, timeoutMs = 1000): Promise<boolean> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (check()) return true;
    await Bun.sleep(5);
  }
  return check();
}

describe("Wave 27: Registry.compact live() memoization", () => {
  test("probes each distinct owner once across opened, using holds, and closing, preserves live and temporary entries, and checks freshly next pass", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ardia-w27-reg-"));
    const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    let liveLock: number | null = openPrivateFile("sess-live.lock", fd);
    let deadLock: number | null = openPrivateFile("sess-dead.lock", fd);
    try {
      lockWithin(liveLock, "live test lock");
      lockWithin(deadLock, "dead test lock");
      const regA = new Registry(fd, "sess-a", "a");
      const regLive = new Registry(fd, "sess-live", "live");
      const regDead = new Registry(fd, "sess-dead", "dead");
      for (let i = 0; i < 4; i += 1) {
        regLive.noteOpened("inst-1", `live-${i}`);
        regDead.noteOpened("inst-1", `dead-${i}`);
      }
      regLive.noteUsing("inst-1", "live-0");
      regDead.noteUsing("inst-1", "dead-0");
      regDead.noteTemporary("inst-1", "dead-temp");
      expect(regLive.reserveClose("inst-1", "live-1")).toBe(true);
      expect(regDead.reserveClose("inst-1", "dead-1")).toBe(true);

      const seen: string[] = [];
      const origLive = regA.live.bind(regA);
      regA.live = (given: string) => {
        seen.push(given);
        return origLive(given);
      };
      await regLive.holding("inst-1", "live-2", async () => {
        closeFd(deadLock!);
        deadLock = null;
        regA.noteOpened("inst-1", "own-0");
      });
      expect(seen.sort()).toEqual(["sess-a", "sess-dead", "sess-live"]);

      const readTable = (name: string): JsonObject =>
        (readPrivateJson(Registry.fileFor("inst-1"), fd, 1024 * 1024) as JsonObject).get(name) as JsonObject;
      expect(readTable("opened").has("live-0")).toBe(true);
      expect(readTable("opened").has("live-3")).toBe(true);
      expect(readTable("opened").has("dead-0")).toBe(false);
      expect(readTable("opened").has("dead-temp")).toBe(true);
      expect(readTable("using").has("sess-live")).toBe(true);
      expect(readTable("using").has("sess-dead")).toBe(false);
      expect(readTable("closing").has("live-1")).toBe(true);
      expect(readTable("closing").has("dead-1")).toBe(false);

      closeFd(liveLock);
      liveLock = null;
      seen.length = 0;
      regA.noteOpened("inst-1", "own-1");
      expect(seen.sort()).toEqual(["sess-a", "sess-live"]);
      expect(readTable("opened").has("live-0")).toBe(false);
      expect(readTable("closing").has("live-1")).toBe(false);
    } finally {
      if (deadLock !== null) closeFd(deadLock);
      if (liveLock !== null) closeFd(liveLock);
      fs.closeSync(fd);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Wave 27: async spare runner warm-up and shutdown stop latch", () => {
  test("scheduleWarmSpare warms asynchronously, cancels on dropSpare, and stopSpares suppresses replenishment during shutdown", async () => {
    const runners: { kill(): void }[] = [];
    resetSpares();
    try {
      scheduleWarmSpare();
      expect(hasSpare()).toBe(false);
      dropSpare();
      await Bun.sleep(40);
      expect(hasSpare()).toBe(false);

      scheduleWarmSpare();
      expect(hasSpare()).toBe(false);
      expect(await waitFor(() => hasSpare())).toBe(true);

      const taken = takeRunner();
      runners.push(taken.runner);
      expect(taken.warm).toBe(true);
      expect(await waitFor(() => hasSpare())).toBe(true);

      stopSpares();
      expect(hasSpare()).toBe(false);
      scheduleWarmSpare();
      const duringStop = takeRunner();
      runners.push(duringStop.runner);
      expect(duringStop.warm).toBe(false);
      await Bun.sleep(50);
      expect(hasSpare()).toBe(false);
    } finally {
      for (const r of runners) r.kill();
      resetSpares();
    }
  });
});
