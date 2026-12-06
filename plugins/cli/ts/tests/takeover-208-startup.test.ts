import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import "./libc-loaded.ts";
import { awaitDaemon, DaemonDidNotStart, spawnDaemon } from "../src/browse/daemon/spawn.ts";
import { browseDir, closeFd, lockHeld } from "../src/browse/paths.ts";
import { config, keyOf, scratch } from "./m3/daemon-helpers.ts";

setDefaultTimeout(30_000);

const TS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = process.env["ARDIA_T204_BIN"] ?? path.join(TS_DIR, "dist", "ardia-ts");
const ADDON = path.join(TS_DIR, "dist", "ardia-libc.so");
const PYTHON = ["/usr/bin/python3", "/usr/local/bin/python3", "/opt/homebrew/bin/python3"].find((candidate) => fs.existsSync(candidate)) ?? null;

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

describe("a daemon start that stalls keeps its starter's ownership until it succeeds", () => {
  test.skipIf(PYTHON === null)("Bun awaitDaemon kills its own child that took the session lock and never listened", async () => {
    const found = scratch();
    cleanups.push(() => found.done());
    const key = keyOf("locked-stall");
    const lockFile = path.join(found.browse, `${key}.lock`);
    const pidFile = path.join(found.root, "stalled.pid");
    reapLater(pidFile);
    const program = path.join(found.root, "stalled-daemon");
    const holder = "import fcntl, os, sys, time\nos.umask(0o077)\nf = open(sys.argv[1], 'a')\nfcntl.flock(f, fcntl.LOCK_EX)\nopen(sys.argv[2], 'w').write(str(os.getpid()))\ntime.sleep(600)\n";
    fs.writeFileSync(path.join(found.root, "holder.py"), holder);
    fs.writeFileSync(program, `#!/bin/sh\nexec ${PYTHON} -I '${path.join(found.root, "holder.py")}' '${lockFile}' '${pidFile}'\n`, { mode: 0o755 });
    const dir = browseDir(found.data);
    cleanups.push(() => closeFd(dir));
    const spawned = spawnDaemon(dir, key, config(found.data, "locked-stall"), { kind: "ts", program });
    const locked = await until(() => pidIn(pidFile) > 0, 15_000);
    if (!locked) {
      if (spawned.child.pid !== undefined && alive(spawned.child.pid)) process.kill(spawned.child.pid, "SIGKILL");
      throw new Error("the stalled daemon fixture never reported holding the session lock");
    }
    expect(lockHeld(`${key}.lock`, dir)).toBe(true);
    const failure = await awaitDaemon(dir, key, spawned, async () => null, 1_500).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(DaemonDidNotStart);
    const pid = pidIn(pidFile);
    expect(pid).toBeGreaterThan(0);
    expect(await until(() => !alive(pid), 3_000)).toBe(true);
  });

  test("native stdio kills the daemon it started when the last waiting request is cancelled and stdin closes before readiness", async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join("/tmp", "ardia-t208-stdio-")));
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
    const env: Record<string, string> = {};
    for (const [name, value] of Object.entries(process.env)) {
      if (value !== undefined && !name.startsWith("ARDIA_") && !name.startsWith("AGENT_BROWSER_")) env[name] = value;
    }
    env["HOME"] = home;
    env["ARDIA_TELEMETRY"] = "off";
    env["LANG"] = env["LANG"] || "en_US.UTF-8";
    const proc = Bun.spawn([launcher, "browse", "--session", "t208", "--port", "9", "--data-dir", dir, "stdio"], { env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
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
    expect(alive(pid)).toBe(true);
    proc.stdin.write(JSON.stringify({ cancel: "a" }));
    await proc.stdin.flush();
    await proc.stdin.end();
    const exited = await Promise.race([proc.exited.then(() => true), Bun.sleep(10_000).then(() => false)]);
    if (!exited) proc.kill("SIGKILL");
    const stderr = await new Response(proc.stderr).text().catch(() => "");
    if (!exited) throw new Error(`the stdio coprocess didn't exit after its last request was cancelled and stdin closed: ${stderr}`);
    const gone = await until(() => !alive(pid), 3_000);
    if (!gone) throw new Error(`the daemon ${pid} the coprocess started is still running: ${stderr}`);
  });
});
