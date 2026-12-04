import { afterEach, describe, expect, test } from "bun:test";
import "./libc-loaded.ts";
import { awaitDaemon, DaemonDidNotStart, spawnDaemon } from "../src/browse/daemon/spawn.ts";
import { browseDir, closeFd } from "../src/browse/paths.ts";
import { alive, ask, config, connectSession, keyOf, type Scratch, scratch, tsChoice } from "./m3/daemon-helpers.ts";

const made: Scratch[] = [];
const pids: number[] = [];

afterEach(() => {
  for (const pid of pids.splice(0)) if (alive(pid)) process.kill(pid, "SIGKILL");
  for (const found of made.splice(0)) found.done();
});

describe("daemon start tells a failed spawn from a daemon that exited", () => {
  test("a spawn that fails reports its error instead of a silent early exit", async () => {
    const found = scratch();
    made.push(found);
    const key = keyOf("missing-program");
    const dir = browseDir(found.data);
    try {
      const spawned = spawnDaemon(dir, key, config(found.data, "missing-program"), { kind: "ts", program: "/nonexistent/ardia-daemon" });
      const failure = await awaitDaemon(dir, key, spawned, () => connectSession(found.data, key), 5000).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(DaemonDidNotStart);
      expect((failure as Error).message).toContain("couldn't be started: ENOENT");
      expect((failure as Error).message).not.toContain("no output");
    } finally {
      closeFd(dir);
    }
  });

  test("an error event on a daemon that is still running doesn't end the wait for it", async () => {
    const found = scratch();
    made.push(found);
    const key = keyOf("stray-error");
    const dir = browseDir(found.data);
    try {
      const spawned = spawnDaemon(dir, key, config(found.data, "stray-error"), tsChoice());
      pids.push(spawned.child.pid as number);
      spawned.child.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
      expect(spawned.exited()).toBe(false);
      const socket = await awaitDaemon(dir, key, spawned, () => connectSession(found.data, key), 15_000);
      expect(socket).not.toBeNull();
      socket?.destroy();
      expect((await ask(found.data, key, ["session"]))["out"]).toBe("stray-error\n");
      await ask(found.data, key, ["close"]);
    } finally {
      closeFd(dir);
    }
  });
});
