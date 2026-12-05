import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BadConfig, parseConfig } from "../src/browse/daemon/config.ts";
import { Daemon } from "../src/browse/daemon/server.ts";
import { awaitDaemon, DaemonDidNotStart, spawnDaemon } from "../src/browse/daemon/spawn.ts";
import { browseDir, closeFd, lockHeld, O_CREAT, O_TRUNC, O_WRONLY, openPrivateFile } from "../src/browse/paths.ts";
import { dumps } from "../src/json.ts";
import { ask, config, connectSession, keyOf, tsChoice } from "./m3/daemon-helpers.ts";

describe("Wave 4 cold daemon readiness pipe", () => {
  const roots: string[] = [];

  afterAll(() => {
    for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
  });

  test("parseConfig accepts only ready_fd 3 and rejects other values", () => {
    const base = { session: "r", key: "1".repeat(24), data_root: "/tmp/ardia-test" };
    expect(parseConfig(JSON.stringify(base)).readyFd).toBeNull();
    expect(parseConfig(JSON.stringify({ ...base, ready_fd: 3 })).readyFd).toBe(3);
    expect(() => parseConfig(JSON.stringify({ ...base, ready_fd: 2 }))).toThrow(BadConfig);
    expect(() => parseConfig(JSON.stringify({ ...base, ready_fd: 4 }))).toThrow(BadConfig);
    expect(() => parseConfig(JSON.stringify({ ...base, ready_fd: "3" }))).toThrow(BadConfig);
  });

  test("Daemon directly constructed with ready_fd 3 never touches lockFd or dirFd", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ardia-w4-fd-"));
    roots.push(root);
    const data = path.join(root, "data");
    fs.mkdirSync(data, { mode: 0o700 });
    const key = keyOf("fd-safe");
    const cfg = config(data, "fd-safe");
    cfg.set("ready_fd", 3n);
    const daemon = new Daemon(parseConfig(dumps(cfg, "spaced")));
    try {
      expect(daemon.lockFd).not.toBeNull();
      expect(lockHeld(`${key}.lock`, daemon.dirFd)).toBe(true);
    } finally {
      if (daemon.lockFd !== null) closeFd(daemon.lockFd);
      closeFd(daemon.dirFd);
    }
  });

  test("TS daemon writes readiness byte R on fd 3 before socket polling and fails fast on early exit", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ardia-w4-ready-"));
    roots.push(root);
    const data = path.join(root, "data");
    fs.mkdirSync(data, { mode: 0o700 });
    const dir = browseDir(data);
    let child: Bun.Subprocess<Buffer, "pipe", number> | null = null;
    try {
      const directKey = keyOf("ready-byte");
      const directCfg = config(data, "ready-byte");
      directCfg.set("ready_fd", 3n);
      const logFd = openPrivateFile(`${directKey}.log`, dir, O_WRONLY | O_CREAT | O_TRUNC);
      const choice = tsChoice();
      if (choice.kind !== "ts") throw new Error("expected ts daemon choice");
      try {
        child = Bun.spawn(["/bin/sh", "-c", 'exec "$0" daemon 3>&1 1>&2', choice.program], {
          stdin: Buffer.from(dumps(directCfg, "spaced"), "utf8"),
          stdout: "pipe",
          stderr: logFd,
          detached: true,
          cwd: "/",
        });
      } finally {
        closeFd(logFd);
      }
      child.unref();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const gotSignal = await Promise.race([
        new Response(child.stdout).text(),
        new Promise<string>((resolve) => {
          timer = setTimeout(() => resolve("timed out waiting for the ready byte"), 10_000);
        }),
      ]);
      clearTimeout(timer);
      expect(gotSignal).toBe("R");
      const directSock = await connectSession(data, directKey);
      expect(directSock).not.toBeNull();
      directSock?.destroy();
      expect((await ask(data, directKey, ["close"]))["exit"]).toBe(0);

      const badKey = keyOf("ready-bad");
      const badCfg = config(data, "ready-bad");
      badCfg.set("key", "not-a-valid-key");
      const badSpawn = spawnDaemon(dir, badKey, badCfg, choice);
      const failure = await awaitDaemon(dir, badKey, badSpawn, () => connectSession(data, badKey)).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(DaemonDidNotStart);
    } finally {
      const started = child;
      if (started !== null && started.exitCode === null && started.signalCode === null) {
        try {
          process.kill(-started.pid, "SIGKILL");
        } catch {
          started.kill("SIGKILL");
        }
        await started.exited;
      }
      closeFd(dir);
    }
  });
});
