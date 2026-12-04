import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import "./libc-loaded.ts";
import { parseConfig } from "../src/browse/daemon/config.ts";
import { Daemon } from "../src/browse/daemon/server.ts";
import { closeFd, lockHeld } from "../src/browse/paths.ts";
import type { State } from "../src/browse/state/state.ts";
import { dumps } from "../src/json.ts";
import { FakeBrowser } from "./m3/core-helpers.ts";

setDefaultTimeout(30_000);

const TS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLIENTS: [string, string][] = [
  ["native", process.env["ARDIA_T204_BIN"] ?? path.join(TS_DIR, "dist", "ardia-ts")],
  ["bun", process.env["ARDIA_T204_CORE"] ?? path.join(TS_DIR, "dist", "ardia-core")],
];
const BUILD = "t204-adopt";
const INSTANCE = "inst";
const TAB = "T-SHARED";

const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  for (const step of cleanups.splice(0).reverse()) {
    try {
      await step();
    } catch {}
  }
});

function keyFor(dir: string, session: string): string {
  return crypto.createHash("sha256").update(Buffer.from(`\0token:${dir}\0${session}\0build:${BUILD}`, "utf8")).digest("hex").slice(0, 24);
}

function daemonConfig(dir: string, session: string) {
  const key = keyFor(dir, session);
  const cfg = new Map<string, unknown>([
    ["session", session],
    ["namespace", "default"],
    ["key", key],
    ["data_root", dir],
    ["ws", null],
    ["port", null],
    ["data_dir", null],
    ["endpoint_label", "test"],
    ["idle_timeout_ms", 60000n],
    ["debug", false],
    ["no_auto_dialog", false],
    ["pin_tab", null],
    ["for_plugin", false],
    ["owner", key],
  ]);
  return parseConfig(dumps(cfg as never, "spaced"));
}

async function sessionDaemon(dir: string, session: string, browser: FakeBrowser): Promise<Daemon> {
  const key = keyFor(dir, session);
  const daemon = new Daemon(daemonConfig(dir, session));
  daemon.watchdog = { arm: () => 0, disarm: () => 0 };
  const state = (daemon as unknown as { state: State }).state;
  state.browser = browser as unknown as State["browser"];
  state.instance = INSTANCE;
  const sockPath = path.join(dir, "Browse", `${key}.sock`);
  const server = net.createServer((socket) => void daemon.handle(socket));
  await new Promise<void>((resolve) => server.listen(sockPath, resolve));
  fs.chmodSync(sockPath, 0o600);
  cleanups.push(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    daemon.releaseLock();
    closeFd(daemon.dirFd);
  });
  return daemon;
}

function descriptorIs(fd: number): string {
  try {
    const info = fs.fstatSync(fd, { bigint: true });
    const kind = info.isDirectory() ? "folder" : info.isSocket() ? "socket" : info.isFIFO() ? "pipe" : info.isFile() ? "file" : "other";
    return `${kind} ${info.dev}:${info.ino}`;
  } catch (error) {
    return `unusable (${(error as NodeJS.ErrnoException).code ?? String(error)})`;
  }
}

async function stdioClose(exe: string, dir: string, session: string): Promise<Record<string, unknown>> {
  const proc = Bun.spawn([exe, "browse", "--session", session, "stdio"], {
    env: { ...process.env, ARDIA_DATA_DIR: dir, ARDIA_BROWSE_BUILD: BUILD, ARDIA_TELEMETRY: "off" },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  cleanups.push(() => {
    try {
      proc.kill("SIGKILL");
    } catch {}
  });
  proc.stdin.write(`${JSON.stringify({ id: "c", argv: ["close"] })}\n`);
  await proc.stdin.end();
  const [code, stdout] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
  expect(code).toBe(0);
  return JSON.parse(stdout.trim().split("\n").at(-1) as string) as Record<string, unknown>;
}

describe("a CLI tab two sessions share is handed off, then closed by the last session, through either stdio client", () => {
  for (const [label, exe] of CLIENTS) {
    test(`${label} stdio: closing the opener hands the tab off and the other session's close closes it`, async () => {
      const dir = fs.realpathSync(fs.mkdtempSync(path.join("/tmp", "ardia-t204-adopt-")));
      fs.chmodSync(dir, 0o700);
      fs.mkdirSync(path.join(dir, "Browse"), { mode: 0o700 });
      cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
      const closed: string[] = [];
      const browser = new FakeBrowser((method, params) => {
        if (method === "Target.getTargets") return { targetInfos: [{ targetId: TAB, type: "page", url: "http://127.0.0.1/shared.html", title: "Shared", attached: false }] };
        if (method === "Target.closeTarget") {
          closed.push(String(params["targetId"]));
          return { success: true };
        }
        return undefined;
      });
      const opener = await sessionDaemon(dir, "sess-a", browser);
      const other = await sessionDaemon(dir, "sess-b", browser);
      const openerState = (opener as unknown as { state: State }).state;
      const otherState = (other as unknown as { state: State }).state;
      openerState.registry.noteOpened(INSTANCE, TAB);
      openerState.registry.noteUsing(INSTANCE, TAB);
      openerState.opened.add(TAB);
      otherState.registry.noteUsing(INSTANCE, TAB);
      const browse = fs.statSync(path.join(dir, "Browse"), { bigint: true });
      const held = { "sess-a": `folder ${browse.dev}:${browse.ino}`, "sess-b": `folder ${browse.dev}:${browse.ino}` };
      const descriptors = () => ({ "sess-a": descriptorIs(opener.dirFd), "sess-b": descriptorIs(other.dirFd) });
      expect(descriptors()).toEqual(held);

      const first = await stdioClose(exe, dir, "sess-a");
      expect(first).toMatchObject({ id: "c", ok: true, out: "✓ Session sess-a closed (0 tabs it opened); left open: [t1], which session sess-b uses\n" });
      expect(closed).toEqual([]);
      expect(descriptors()).toEqual(held);

      const second = await stdioClose(exe, dir, "sess-b");
      expect(descriptors()).toEqual(held);
      expect(second).toMatchObject({ id: "c", ok: true, out: "✓ Session sess-b closed (1 tab it opened)\n" });
      expect(closed).toEqual([TAB]);
    });
  }
});

describe("a session that releases its lock late never takes away the lock of a session that started after it", () => {
  test("releasing a lock whose descriptor number was closed and reused leaves the new session's descriptors and lock alone", () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join("/tmp", "ardia-t204-lockfd-")));
    fs.chmodSync(dir, 0o700);
    fs.mkdirSync(path.join(dir, "Browse"), { mode: 0o700 });
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const first = new Daemon(daemonConfig(dir, "first"));
    closeFd(first.dirFd);
    closeFd(first.lockFd);
    const second = new Daemon(daemonConfig(dir, "second"));
    cleanups.push(() => {
      second.releaseLock();
      closeFd(second.dirFd);
    });
    const owned = [second.dirFd, second.lockFd as number];
    expect(owned).toContain(first.lockFd as number);
    first.releaseLock();
    for (const fd of owned) expect(() => fs.fstatSync(fd)).not.toThrow();
    expect(lockHeld(`${keyFor(dir, "second")}.lock`, second.dirFd)).toBe(true);
    expect(first.lockFd).toBeNull();
  });
});
