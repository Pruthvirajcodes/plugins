import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import "./libc-loaded.ts";
import { awaitDaemon, DaemonDidNotStart, spawnDaemon, startDaemon } from "../src/browse/daemon/spawn.ts";
import { browseDir, closeFd, takeLock } from "../src/browse/paths.ts";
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
      const spawned = spawnDaemon(dir, key, config(found.data, "missing-program"), "/nonexistent/ardia-daemon");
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

  test("spawnDaemon preserves an active daemon's startup log when the session lock is already held", async () => {
    const found = scratch();
    made.push(found);
    const key = keyOf("keep-log");
    const dir = browseDir(found.data);
    const logPath = path.join(found.browse, `${key}.log`);
    fs.writeFileSync(logPath, "winner startup log\n", { mode: 0o600 });
    const held = takeLock(`${key}.lock`, dir);
    expect(held).not.toBeNull();
    try {
      const spawned = spawnDaemon(dir, key, config(found.data, "keep-log"), tsChoice());
      const code = await new Promise<number | null>((resolve) => spawned.child.once("exit", (c) => resolve(c)));
      expect(code).toBe(0);
      expect(fs.readFileSync(logPath, "utf8")).toContain("winner startup log\n");
    } finally {
      if (held !== null) closeFd(held);
      closeFd(dir);
    }
  });

  test("concurrent cold startDaemon calls serialize and spawn only one daemon without truncating the log", async () => {
    const found = scratch();
    made.push(found);
    const key = keyOf("cold-race");
    const dir = browseDir(found.data);
    const marker = path.join(found.root, "spawns.txt");
    const wrapper = path.join(found.root, "wrap-daemon.sh");
    fs.writeFileSync(
      wrapper,
      `#!/bin/sh\necho "$$" >> ${JSON.stringify(marker)}\necho "daemon-boot-$$" >&2\nexec ${JSON.stringify(tsChoice())} "$@"\n`,
      { mode: 0o755 },
    );
    let first: Awaited<ReturnType<typeof connectSession>> = null;
    let second: Awaited<ReturnType<typeof connectSession>> = null;
    try {
      const cfg = config(found.data, "cold-race");
      [first, second] = await Promise.all([
        startDaemon(dir, key, cfg, wrapper, () => connectSession(found.data, key)),
        startDaemon(dir, key, cfg, wrapper, () => connectSession(found.data, key)),
      ]);
      expect(first).not.toBeNull();
      expect(second).not.toBeNull();
      const spawns = fs.readFileSync(marker, "utf8").trim().split("\n").filter(Boolean);
      expect(spawns.length).toBe(1);
      const logText = fs.readFileSync(path.join(found.browse, `${key}.log`), "utf8");
      expect(logText).toContain(`daemon-boot-${spawns[0]}`);
    } finally {
      first?.destroy();
      second?.destroy();
      if (fs.existsSync(marker)) {
        for (const line of fs.readFileSync(marker, "utf8").trim().split("\n")) {
          const pid = Number(line);
          if (Number.isInteger(pid) && pid > 0) pids.push(pid);
        }
      }
      await ask(found.data, key, ["close"]).catch(() => {});
      closeFd(dir);
    }
  });
});
