import { afterAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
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
    try {
      const directKey = keyOf("ready-byte");
      const directCfg = config(data, "ready-byte");
      directCfg.set("ready_fd", 3n);
      const logFd = openPrivateFile(`${directKey}.log`, dir, O_WRONLY | O_CREAT | O_TRUNC);
      const choice = tsChoice();
      if (choice.kind !== "ts") throw new Error("expected ts daemon choice");
      const child = spawn(choice.program, ["daemon"], { stdio: ["pipe", logFd, logFd, "pipe"], detached: true, cwd: "/" });
      closeFd(logFd);
      const pipe = child.stdio[3] as NodeJS.ReadableStream;
      const chunks: Buffer[] = [];
      const gotSignal = new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timed out waiting for ready byte")), 10_000);
        pipe.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
        pipe.once("end", () => {
          clearTimeout(timer);
          resolve(Buffer.concat(chunks).toString("utf8"));
        });
        pipe.once("error", (error) => {
          clearTimeout(timer);
          reject(error);
        });
      });
      child.stdin?.end(dumps(directCfg, "spaced"));
      child.unref();
      expect(await gotSignal).toBe("R");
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
      closeFd(dir);
    }
  });
});
