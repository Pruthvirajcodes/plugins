import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import "./libc-loaded.ts";
import { awaitDaemon, spawnDaemon, StartAborted } from "../src/browse/daemon/spawn.ts";
import { browseDir, closeFd } from "../src/browse/paths.ts";
import { config, keyOf, scratch } from "./m3/daemon-helpers.ts";

setDefaultTimeout(30_000);

const TS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = process.env["ARDIA_T204_BIN"] ?? path.join(TS_DIR, "dist", "ardia-ts");
const ADDON = path.join(TS_DIR, "dist", "ardia-libc.so");
const PROBE = path.join(TS_DIR, "tests", "stdio-startup-cancel-probe.ts");
const RESTART_PROBE = path.join(TS_DIR, "tests", "stdio-startup-restart-probe.ts");

const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  for (const step of cleanups.splice(0).reverse()) {
    try {
      await step();
    } catch {}
  }
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(check: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await Bun.sleep(20);
  }
  return check();
}

function pidIn(pidFile: string): number {
  try {
    return Number(fs.readFileSync(pidFile, "utf8").trim()) || 0;
  } catch {
    return 0;
  }
}

function reapLater(pidFile: string): void {
  cleanups.push(() => {
    const pid = pidIn(pidFile);
    if (pid > 0 && alive(pid)) process.kill(pid, "SIGKILL");
  });
}

function cleanEnv(home: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && !name.startsWith("ARDIA_") && !name.startsWith("AGENT_BROWSER_")) env[name] = value;
  }
  env["HOME"] = home;
  env["ARDIA_TELEMETRY"] = "off";
  env["LANG"] = env["LANG"] || "en_US.UTF-8";
  return env;
}

describe("cancelling the last request waiting on a daemon start ends that start", () => {
  test("native stdio kills the daemon it is starting as soon as its last waiting request is cancelled, with stdin still open", async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join("/tmp", "ardia-t208r3-")));
    fs.chmodSync(dir, 0o700);
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const home = path.join(dir, "home");
    fs.mkdirSync(home, { mode: 0o700 });
    fs.mkdirSync(path.join(dir, "Browse"), { mode: 0o700 });
    const pidFile = path.join(dir, "fake-daemon.pid");
    reapLater(pidFile);
    fs.writeFileSync(path.join(dir, "ardia-core"), `#!/bin/sh\necho $$ > '${pidFile}'\nexec sleep 600\n`, { mode: 0o755 });
    const launcher = path.join(dir, "ardia");
    fs.copyFileSync(BIN, launcher);
    fs.chmodSync(launcher, 0o755);
    fs.copyFileSync(ADDON, path.join(dir, "ardia-libc.so"));
    const proc = Bun.spawn([launcher, "browse", "--session", "t208r3", "--port", "9", "--data-dir", dir, "stdio"], {
      env: cleanEnv(home),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    cleanups.push(() => {
      try {
        proc.kill("SIGKILL");
      } catch {}
    });
    proc.stdin.write(`${JSON.stringify({ id: "a", argv: ["get", "title"] })}\n`);
    await proc.stdin.flush();
    expect(await until(() => pidIn(pidFile) > 0, 5_000)).toBe(true);
    const pid = pidIn(pidFile);
    expect(pid).not.toBe(proc.pid);
    proc.stdin.write(`${JSON.stringify({ cancel: "a" })}\n`);
    await proc.stdin.flush();
    const killed = await until(() => !alive(pid), 5_000);
    const stillRunning = proc.exitCode === null;
    await proc.stdin.end();
    const exited = await Promise.race([proc.exited.then(() => true), Bun.sleep(10_000).then(() => false)]);
    if (!exited) proc.kill("SIGKILL");
    const stderr = await new Response(proc.stderr).text().catch(() => "");
    expect(stillRunning).toBe(true);
    if (!killed) throw new Error(`the daemon ${pid} kept running after the only request waiting on it was cancelled: ${stderr}`);
    expect(exited).toBe(true);
  });

  test("the Bun stdio client aborts the daemon start once its last waiting request is cancelled, with stdin still open", async () => {
    const box = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ardia-t208r3-bun-")));
    cleanups.push(() => fs.rmSync(box, { recursive: true, force: true }));
    const marker = path.join(box, "connect.log");
    const env = cleanEnv(box);
    const proc = Bun.spawn([process.execPath, PROBE, marker], { cwd: TS_DIR, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    cleanups.push(() => {
      try {
        proc.kill("SIGKILL");
      } catch {}
    });
    const lines = () => {
      try {
        return fs.readFileSync(marker, "utf8").trim().split("\n");
      } catch {
        return [] as string[];
      }
    };
    proc.stdin.write(`${JSON.stringify({ id: "a", argv: ["get", "title"] })}\n`);
    await proc.stdin.flush();
    expect(await until(() => lines().includes("started"), 10_000)).toBe(true);
    proc.stdin.write(`${JSON.stringify({ cancel: "a" })}\n`);
    await proc.stdin.flush();
    const aborted = await until(() => lines().includes("aborted"), 5_000);
    await proc.stdin.end();
    const exited = await Promise.race([proc.exited.then(() => true), Bun.sleep(10_000).then(() => false)]);
    if (!exited) proc.kill("SIGKILL");
    const out = await new Response(proc.stdout).text().catch(() => "");
    const stderr = await new Response(proc.stderr).text().catch(() => "");
    if (!aborted) throw new Error(`the daemon start was never aborted (connect log ${JSON.stringify(lines())}): ${stderr}`);
    expect(exited).toBe(true);
    expect(JSON.parse(out.trim().split("\n")[0] as string)).toMatchObject({ id: "a", ok: false, exit: 130, code: "interrupted" });
  });

  test("a request right after the cancel that abandoned a start, in the same stdin chunk, starts afresh and is answered", async () => {
    const box = fs.realpathSync(fs.mkdtempSync(path.join("/tmp", "ardia-t208r4-")));
    cleanups.push(() => fs.rmSync(box, { recursive: true, force: true }));
    const marker = path.join(box, "connect.log");
    const proc = Bun.spawn([process.execPath, RESTART_PROBE, marker], { cwd: TS_DIR, env: cleanEnv(box), stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    cleanups.push(() => {
      try {
        proc.kill("SIGKILL");
      } catch {}
    });
    const lines = () => {
      try {
        return fs.readFileSync(marker, "utf8").trim().split("\n");
      } catch {
        return [] as string[];
      }
    };
    const stdout: string[] = [];
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    const pump = (async () => {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        stdout.push(decoder.decode(value, { stream: true }));
      }
    })();
    const replies = (includeTail = false) => {
      const text = stdout.join("");
      return (includeTail ? text : text.slice(0, text.lastIndexOf("\n") + 1))
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    };
    proc.stdin.write(`${JSON.stringify({ id: "a", argv: ["get", "title"] })}\n`);
    await proc.stdin.flush();
    expect(await until(() => lines().includes("started 1"), 10_000)).toBe(true);
    proc.stdin.write(`${JSON.stringify({ cancel: "a" })}\n${JSON.stringify({ id: "b", argv: ["get", "title"] })}\n`);
    await proc.stdin.flush();
    const answered = await until(() => replies().some((reply) => reply["id"] === "b"), 10_000);
    await proc.stdin.end();
    const exited = await Promise.race([proc.exited.then(() => true), Bun.sleep(10_000).then(() => false)]);
    if (!exited) proc.kill("SIGKILL");
    await pump.catch(() => {});
    const stderr = await new Response(proc.stderr).text().catch(() => "");
    if (!answered) throw new Error(`b was never answered (connect log ${JSON.stringify(lines())}, stdout ${JSON.stringify(stdout.join(""))}): ${stderr}`);
    const byId = new Map(replies(true).map((reply) => [reply["id"], reply]));
    expect(byId.get("a")).toMatchObject({ ok: false, exit: 130, code: "interrupted" });
    expect(byId.get("b")).toMatchObject({ ok: true, exit: 0 });
    expect(lines()).toEqual(["started 1", "aborted", "started 2"]);
    expect(exited).toBe(true);
  });

  test("awaitDaemon with an aborted signal kills the child it spawned and fails with StartAborted", async () => {
    const found = scratch();
    cleanups.push(() => found.done());
    const key = keyOf("aborted-start");
    const pidFile = path.join(found.root, "never-ready.pid");
    reapLater(pidFile);
    const program = path.join(found.root, "never-ready");
    fs.writeFileSync(program, `#!/bin/sh\necho $$ > '${pidFile}'\nexec sleep 600\n`, { mode: 0o755 });
    const dir = browseDir(found.data);
    cleanups.push(() => closeFd(dir));
    const controller = new AbortController();
    const spawned = spawnDaemon(dir, key, config(found.data, "aborted-start"), { kind: "ts", program });
    const waiting = awaitDaemon(dir, key, spawned, async () => null, 15_000, controller.signal).catch((error: unknown) => error);
    expect(await until(() => pidIn(pidFile) > 0, 5_000)).toBe(true);
    const pid = pidIn(pidFile);
    const started = performance.now();
    controller.abort();
    const failure = await waiting;
    expect(failure).toBeInstanceOf(StartAborted);
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(await until(() => !alive(pid), 3_000)).toBe(true);
  });
});
