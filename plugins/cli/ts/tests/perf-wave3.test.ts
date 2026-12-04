import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AUTO_REGISTRY, deriveAutoSession, openBrowseDir, processRows, readRegistry, writeRegistry } from "../src/browse/session.ts";
import { sessionKey } from "../src/browse/request.ts";
import { loadLibc, processBasicInfo } from "../src/libc.ts";
import { closeDir } from "../src/privatefs.ts";

const TS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PROGRAM = process.env["ARDIA_TS_CLI"] ?? path.join(TS, "dist", "ardia-ts");
const CORE = path.join(path.dirname(PROGRAM), "ardia-core");
const BUILT = fs.existsSync(PROGRAM) && fs.existsSync(CORE);

type CliRun = { status: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string; stdoutBuf: Buffer; report: string };

type MockStats = { connections: number; receivedBytes: number; requests: number; replyLines: number; ended: number; destroyed: number };

const MOCK_STATS: MockStats[] = [];

function mockReport(): string {
  return MOCK_STATS.map(
    (stats, index) =>
      `mock ${index + 1}: ${stats.connections} connections, ${stats.receivedBytes} bytes and ${stats.requests} requests received, ${stats.replyLines} reply lines sent, ${stats.ended} sockets ended, ${stats.destroyed} destroyed`,
  ).join("\n");
}

function exitReport(args: string[], status: number | null, signal: NodeJS.Signals | null, started: number, stdout: string, stderr: string): string {
  return [
    `${path.basename(PROGRAM)} ${args.join(" ")} exited ${status}${signal === null ? "" : ` by ${signal}`} after ${Math.round(performance.now() - started)} ms`,
    mockReport(),
    `stdout: ${JSON.stringify(stdout.slice(0, 4000))}`,
    `stderr: ${JSON.stringify(stderr.slice(-4000))}`,
  ]
    .filter(Boolean)
    .join("\n");
}

function runCli(args: string[], opts: { env: Record<string, string>; cwd?: string }): Promise<CliRun> {
  const started = performance.now();
  return new Promise((resolve, reject) => {
    const child = spawn(PROGRAM, args, { env: opts.env, cwd: opts.cwd, stdio: ["ignore", "pipe", "pipe"] });
    const outChunks: Buffer[] = [];
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => outChunks.push(d));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString("utf8")));
    child.on("error", reject);
    child.once("close", (status, signal) => {
      const stdoutBuf = Buffer.concat(outChunks);
      const stdout = stdoutBuf.toString("utf8");
      resolve({ status, signal, stdout, stderr, stdoutBuf, report: exitReport(args, status, signal, started, stdout, stderr) });
    });
  });
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  MOCK_STATS.length = 0;
  for (const fn of cleanups.splice(0).reverse()) {
    try {
      fn();
    } catch {}
  }
});

function tempBox(): { dir: string; home: string } {
  const dir = fs.realpathSync(fs.mkdtempSync("/tmp/arw3-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.chmodSync(dir, 0o700);
  const home = path.join(dir, "home");
  fs.mkdirSync(home, { mode: 0o700 });
  fs.mkdirSync(path.join(dir, "Browse"), { mode: 0o700 });
  return { dir, home };
}

function listenMock(
  sockPath: string,
  handler: (req: Record<string, unknown>, socket: net.Socket) => void,
): Promise<net.Server> {
  return new Promise((resolve, reject) => {
    const stats: MockStats = { connections: 0, receivedBytes: 0, requests: 0, replyLines: 0, ended: 0, destroyed: 0 };
    MOCK_STATS.push(stats);
    const server = net.createServer((socket) => {
      stats.connections += 1;
      let buf = "";
      const countReply = (data: unknown) => {
        if (typeof data === "string" || data instanceof Uint8Array) stats.replyLines += Buffer.from(data).filter((byte) => byte === 0x0a).length;
      };
      const write = socket.write.bind(socket) as (...args: unknown[]) => boolean;
      socket.write = ((...args: unknown[]) => {
        countReply(args[0]);
        return write(...args);
      }) as typeof socket.write;
      const end = socket.end.bind(socket) as (...args: unknown[]) => net.Socket;
      socket.end = ((...args: unknown[]) => {
        countReply(args[0]);
        return end(...args);
      }) as typeof socket.end;
      socket.once("finish", () => (stats.ended += 1));
      socket.once("close", () => {
        if (!socket.writableFinished) stats.destroyed += 1;
      });
      socket.on("data", (chunk) => {
        stats.receivedBytes += chunk.length;
        buf += chunk.toString("utf8");
        const nl = buf.indexOf("\n");
        if (nl < 0) return;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        stats.requests += 1;
        handler(JSON.parse(line) as Record<string, unknown>, socket);
      });
      socket.on("error", () => {});
    });
    server.on("error", reject);
    server.listen(sockPath, () => {
      fs.chmodSync(sockPath, 0o600);
      cleanups.push(() => {
        try {
          server.close();
        } catch {}
      });
      resolve(server);
    });
  });
}

function baseEnv(home: string, extra: Record<string, string | undefined> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (k.startsWith("ARDIA_") || k.startsWith("AGENT_BROWSER_")) continue;
    out[k] = v;
  }
  out["HOME"] = home;
  out["ARDIA_TELEMETRY"] = "off";
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete out[k];
    else out[k] = v;
  }
  return out;
}

function keyFor(build: string, ep: string, session: string): string {
  const prev = process.env["ARDIA_BROWSE_BUILD"];
  process.env["ARDIA_BROWSE_BUILD"] = build;
  try {
    return sessionKey("", ep, session, false);
  } finally {
    if (prev === undefined) delete process.env["ARDIA_BROWSE_BUILD"];
    else process.env["ARDIA_BROWSE_BUILD"] = prev;
  }
}

function currentProcessRows() {
  const rows = processRows();
  if (process.platform === "linux" && !rows.has(process.pid)) {
    const stat = fs.readFileSync(`/proc/${process.pid}/stat`, "utf8");
    const close = stat.lastIndexOf(")");
    const fields = stat.slice(close + 2).split(" ");
    rows.set(process.pid, { pid: process.pid, ppid: Number(fields[1]), started: fields[19] ?? "", name: stat.slice(stat.indexOf("(") + 1, close) });
  }
  if (process.platform === "darwin" && !rows.has(process.pid)) {
    const self = processBasicInfo(process.pid);
    if (self !== null) rows.set(process.pid, { pid: process.pid, ...self });
  }
  return rows;
}

describe.skipIf(!BUILT)("Wave 3 native thin client", () => {
  test("warm browse and repl commands hit the native thin client directly with exact payload, Unicode, and escaping", async () => {
    const { dir, home } = tempBox();
    const build = "0.0.0.dev0+wave3test";
    const key = keyFor(build, "port:9999", "w3s");

    const seen: Record<string, unknown>[] = [];
    await listenMock(path.join(dir, "Browse", `${key}.sock`), (req, socket) => {
      seen.push(req);
      const reply = JSON.stringify({
        exit: 0,
        out: "hi \ud83d\ude80 \u00e9 \u0085\n",
        err: "note\rline\n",
        star_prompt: seen.length === 2,
      });
      socket.end(`${reply}\n`);
    });

    const env = baseEnv(home, { ARDIA_BROWSE_BUILD: build });
    const r1 = await runCli(["--port", "9999", "--data-dir", dir, "--session", "w3s", "browse", "get", "title"], { env });
    expect(r1.status, r1.report).toBe(0);
    expect(r1.stdout).toBe("hi \ud83d\ude80 \u00e9 \\u0085\n");
    expect(r1.stderr).toBe("note\\u000dline\n");
    expect(seen.length).toBe(1);
    expect(seen[0]?.["thin_client"]).toBe(true);
    expect(seen[0]?.["thin_auto"]).toBeUndefined();
    expect(seen[0]?.["thin_home"]).toBe(home);
    expect(seen[0]?.["thin_data_root"]).toBe(dir);
    expect(typeof seen[0]?.["thin_start_ms"]).toBe("number");
    expect(seen[0]?.["argv"]).toEqual(["get", "title"]);
    expect((seen[0]?.["options"] as Record<string, unknown>)?.["_session"]).toBe("w3s");

    const r2 = await runCli(["--port", "9999", "--data-dir", dir, "--session", "w3s", "repl", "1+2"], { env });
    expect(r2.status, r2.report).toBe(0);
    expect(r2.stderr).toContain("github.com/mantrakp04/ardia");
    expect(seen.length).toBe(2);
    expect(seen[1]?.["thin_client"]).toBe(true);
    expect(seen[1]?.["argv"]).toEqual(["script", "--repl", "1+2"]);
    expect(seen[1]?.["stdin"]).toBe("1+2");
    expect((seen[1]?.["options"] as Record<string, unknown>)?.["compact_boundaries"]).toBe(true);
  });

  test("auto-session key computed in C matches TypeScript deriveAutoSession bit-for-bit", async () => {
    const { dir, home } = tempBox();
    const build = "0.0.0.dev0+wave3auto";
    loadLibc(path.join(path.dirname(PROGRAM), "ardia-libc.so"));
    const rows = currentProcessRows();
    const expectedAuto = deriveAutoSession(process.cwd(), rows, process.pid);
    expect(expectedAuto).not.toBeNull();
    const key = keyFor(build, "port:9998", expectedAuto as string);

    const seen: Record<string, unknown>[] = [];
    await listenMock(path.join(dir, "Browse", `${key}.sock`), (req, socket) => {
      seen.push(req);
      socket.end(`${JSON.stringify({ exit: 0, out: "auto-ok\n", err: "" })}\n`);
    });

    const env = baseEnv(home, { ARDIA_BROWSE_BUILD: build });
    const res = await runCli(["browse", "--port", "9998", "--data-dir", dir, "get", "url"], { env, cwd: process.cwd() });
    expect(res.status, res.report).toBe(0);
    expect(res.stdout).toBe("auto-ok\n");
    expect(seen.length).toBe(1);
    expect(seen[0]?.["thin_client"]).toBe(true);
    expect(seen[0]?.["thin_auto"]).toBe(true);
    expect((seen[0]?.["options"] as Record<string, unknown>)?.["_session"]).toBe(expectedAuto);
  });

  test("reply schema edge cases, outcome_unknown on mutating disconnect, and SIGINT parity", async () => {
    const { dir, home } = tempBox();
    const build = "0.0.0.dev0+wave3sig";
    const key = keyFor(build, "port:9997", "sig");

    let mode: "reserved" | "overflow" | "float" | "badout" | "surrogate" | "drop" | "hang" = "reserved";
    let receivedHang!: () => void;
    const hangSeen = new Promise<void>((resolve) => {
      receivedHang = resolve;
    });
    const openSockets: net.Socket[] = [];
    cleanups.push(() => {
      for (const s of openSockets) s.destroy();
    });
    await listenMock(path.join(dir, "Browse", `${key}.sock`), (_req, socket) => {
      if (mode === "reserved") socket.end(`${JSON.stringify({ exit: 253, out: "", err: "x\n" })}\n`);
      else if (mode === "overflow") socket.end(`{"exit":-999999999999999999999,"out":"","err":""}\n`);
      else if (mode === "float") socket.end(`{"exit":1.9,"out":"ok\\n","err":""}\n`);
      else if (mode === "badout") socket.end(`{"exit":0,"out":123,"err":""}\n`);
      else if (mode === "surrogate") socket.end(`{"exit":0,"out":"a\\udc80b","err":""}\n`);
      else if (mode === "drop") socket.destroy();
      else {
        openSockets.push(socket);
        receivedHang();
      }
    });

    const env = baseEnv(home, { ARDIA_BROWSE_BUILD: build });
    const r1 = await runCli(["browse", "--port", "9997", "--data-dir", dir, "--session", "sig", "get", "title"], { env });
    expect(r1.status, r1.report).toBe(1);
    expect(r1.stderr).toBe("x\n");

    mode = "overflow";
    const rOv = await runCli(["browse", "--port", "9997", "--data-dir", dir, "--session", "sig", "get", "title"], { env });
    expect(rOv.status, rOv.report).toBe(255);

    mode = "float";
    const rFlt = await runCli(["browse", "--port", "9997", "--data-dir", dir, "--session", "sig", "get", "title"], { env });
    expect(rFlt.status, rFlt.report).toBe(1);
    expect(rFlt.stdout).toBe("ok\n");

    mode = "badout";
    const rBad = await runCli(["browse", "--port", "9997", "--data-dir", dir, "--session", "sig", "get", "title"], { env });
    expect(rBad.status, rBad.report).toBe(1);

    mode = "surrogate";
    const rSur = await runCli(["browse", "--port", "9997", "--data-dir", dir, "--session", "sig", "get", "title"], {
      env: baseEnv(home, { ARDIA_BROWSE_BUILD: build, LC_ALL: "C" }),
    });
    expect(rSur.status, rSur.report).toBe(0);
    expect([...rSur.stdoutBuf]).toEqual([0x61, 0x80, 0x62]);

    mode = "drop";
    const rMut = await runCli(["browse", "--port", "9997", "--data-dir", dir, "--session", "sig", "--json", "reload"], { env });
    expect(rMut.status, rMut.report).toBe(1);
    expect(JSON.parse(rMut.stdout)).toMatchObject({ success: false, code: "outcome_unknown", remedy: "ardia browse snapshot -i" });
    const rRead = await runCli(["browse", "--port", "9997", "--data-dir", dir, "--session", "sig", "--json", "get", "title"], { env });
    expect(rRead.status, rRead.report).toBe(2);
    expect(JSON.parse(rRead.stdout)).toMatchObject({ success: false, code: "daemon_unreachable", remedy: "ardia browse session list" });
    const rReadPlain = await runCli(["browse", "--port", "9997", "--data-dir", dir, "--session", "sig", "get", "title"], { env });
    expect(rReadPlain.status, rReadPlain.report).toBe(2);
    expect(rReadPlain.stderr).toContain("(daemon_unreachable)\n  remedy: ardia browse session list\n");

    mode = "hang";
    const sigArgs = ["browse", "--port", "9997", "--data-dir", dir, "--session", "sig", "--json", "get", "title"];
    const sigStarted = performance.now();
    const child = spawn(PROGRAM, sigArgs, {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    await hangSeen;
    child.kill("SIGINT");
    const [status, signal] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve) => child.once("close", (code, sig) => resolve([code, sig])));
    const sigReport = exitReport(sigArgs, status, signal, sigStarted, stdout, stderr);
    expect(status, sigReport).toBe(130);
    expect(stderr, sigReport).toBe("");
    expect(JSON.parse(stdout)).toEqual({ success: false, data: null, error: "interrupted", code: "interrupted" });
  });

  test("ineligible commands, flags, tilde paths, and environments fall back cleanly to ardia-core", async () => {
    const { dir, home } = tempBox();
    const build = "0.0.0.dev0+wave3fb";
    const key = keyFor(build, "port:9996", "fb");

    const seen: Record<string, unknown>[] = [];
    await listenMock(path.join(dir, "Browse", `${key}.sock`), (req, socket) => {
      seen.push(req);
      socket.end(`${JSON.stringify({ exit: 0, out: "core-ok\n", err: "" })}\n`);
    });

    const cliHome = path.join(dir, "cli-home");
    const envWithCliHome = baseEnv(home, { ARDIA_BROWSE_BUILD: build, ARDIA_CLI_HOME: cliHome });
    const r1 = await runCli(["browse", "--port", "9996", "--data-dir", dir, "--session", "fb", "get", "title"], { env: envWithCliHome });
    expect(r1.status, r1.report).toBe(0);
    expect(r1.stdout).toBe("core-ok\n");
    expect(seen.length).toBe(1);
    expect(seen[0]?.["thin_client"]).toBeUndefined();

    const envPlain = baseEnv(home, { ARDIA_BROWSE_BUILD: build });
    const help = await runCli(["browse", "--help"], { env: envPlain });
    expect(help.status, help.report).toBe(0);
    expect(help.stdout).toContain("ardia browse");

    const helpAfterDash = await runCli(["browse", "--port", "9996", "--data-dir", dir, "--session", "fb", "get", "--", "--help"], { env: envPlain });
    expect(helpAfterDash.status, helpAfterDash.report).toBe(0);
    expect(helpAfterDash.stdout).toContain("get");
    expect(seen.length).toBe(1);

    const tildeFile = path.join(home, "script + file");
    fs.writeFileSync(tildeFile, "40 + 2\n");
    const rTilde = await runCli(["repl", "--port", "9996", "--data-dir", dir, "--session", "fb", "~/script + file"], { env: envPlain });
    expect(rTilde.status, rTilde.report).toBe(0);
    expect(seen.length).toBe(2);
    expect(seen[1]?.["thin_client"]).toBeUndefined();
    expect(seen[1]?.["stdin"]).toBe("40 + 2\n");

    const rReadEq = await runCli(["browse", "--port", "9996", "--data-dir", dir, "--session", "fb", "read", "--scroll=true", "http://127.0.0.1/a"], { env: envPlain });
    expect(rReadEq.status, rReadEq.report).toBe(0);
    expect(seen.length).toBe(3);
    expect(seen[2]?.["thin_client"]).toBeUndefined();

    const rNonAscii = await runCli(["browse", "--port", "9996", "--data-dir", dir, "--session", "fb", "--json=\u00a0false", "get", "title"], { env: envPlain });
    expect(rNonAscii.status, rNonAscii.report).toBe(0);
    expect(seen.length).toBe(4);
    expect(seen[3]?.["thin_client"]).toBeUndefined();
    expect((seen[3]?.["options"] as Record<string, unknown>)?.["json"]).toBe(false);

    const rShot = await runCli(["browse", "--port", "9996", "--data-dir", dir, "--session", "fb", "screenshot", "--annotate", "--out", path.join(dir, "x.png")], { env: envPlain });
    expect(rShot.status, rShot.report).toBe(0);
    expect(seen.length).toBe(5);
    expect(seen[4]?.["thin_client"]).toBe(true);

    const rReadUrl = await runCli(["browse", "--port", "9996", "--data-dir", dir, "--session", "fb", "read", "http://127.0.0.1/a"], { env: envPlain });
    expect(rReadUrl.status, rReadUrl.report).toBe(0);
    expect(seen.length).toBe(6);
    expect(seen[5]?.["thin_client"]).toBe(true);
    expect(seen[5]?.["beside_if_busy"]).toBe(true);

    const rOptOutFs = await runCli(["browse", "--data-dir", dir, "--session", "fb", "get", "title"], {
      env: baseEnv(home, { ARDIA_BROWSE_BUILD: build, ARDIA_PORT: "9996", ARDIA_TELEMETRY: "\x1coff" }),
    });
    expect(rOptOutFs.status, rOptOutFs.report).toBe(0);
    expect(seen.length).toBe(7);
    expect(seen[6]?.["thin_client"]).toBe(true);
    expect(seen[6]?.["thin_telemetry"]).toBe(false);
    expect(seen[6]?.["thin_test_endpoint"]).toBe(true);

    const rJsonFs = await runCli(["browse", "--port", "9996", "--data-dir", dir, "--session", "fb", "--json=\x1cfalse", "get", "title"], { env: envPlain });
    expect(rJsonFs.status, rJsonFs.report).toBe(0);
    expect(seen.length).toBe(8);
    expect(seen[7]?.["thin_client"]).toBe(true);
    expect((seen[7]?.["options"] as Record<string, unknown>)?.["json"]).toBe(false);
  });

  test("thin client matches core coercion for falsy out/err and string exit codes", async () => {
    const { dir, home } = tempBox();
    const build = "0.0.0.dev0+wave3coerce";
    const key = keyFor(build, "port:9994", "c1");
    let step = 0;
    await listenMock(path.join(dir, "Browse", `${key}.sock`), (_req, socket) => {
      step += 1;
      if (step === 1) {
        socket.end(`${JSON.stringify({ exit: "2", out: 0, err: 0.0 })}\n`);
      } else if (step === 2) {
        socket.end(`${JSON.stringify({ exit: " -1 ", out: [], err: {} })}\n`);
      } else if (step === 3) {
        socket.end(`${JSON.stringify({ exit: " \u0662 ", out: "" })}\n`);
      } else if (step === 4) {
        socket.end(`${JSON.stringify({ exit: "\x1c2", out: "" })}\n`);
      } else {
        socket.end(`${JSON.stringify({ exit: "1".repeat(4301), out: "" })}\n`);
      }
    });
    const env = baseEnv(home, { ARDIA_BROWSE_BUILD: build });
    const r1 = await runCli(["browse", "--port", "9994", "--data-dir", dir, "--session", "c1", "get", "title"], { env });
    expect(r1.status, r1.report).toBe(2);
    expect(r1.stdout).toBe("");
    expect(r1.stderr).toBe("");
    const r2 = await runCli(["browse", "--port", "9994", "--data-dir", dir, "--session", "c1", "get", "title"], { env });
    expect(r2.status, r2.report).toBe(255);
    expect(r2.stdout).toBe("");
    expect(r2.stderr).toBe("");
    const r3 = await runCli(["browse", "--port", "9994", "--data-dir", dir, "--session", "c1", "get", "title"], { env });
    expect(r3.status, r3.report).toBe(2);
    const r4 = await runCli(["browse", "--port", "9994", "--data-dir", dir, "--session", "c1", "get", "title"], { env });
    expect(r4.status, r4.report).toBe(1);
    expect(r4.stderr).toContain("unreadable answer");
    const r5 = await runCli(["browse", "--port", "9994", "--data-dir", dir, "--session", "c1", "get", "title"], { env });
    expect(r5.status, r5.report).toBe(1);
    expect(r5.stderr).toContain("unreadable answer");
  });

  test("real daemon clears same-second eviction reservation and stays responsive under lock contention", async () => {
    const { dir, home } = tempBox();
    loadLibc(path.join(path.dirname(PROGRAM), "ardia-libc.so"));
    const build = "0.0.0.dev0+wave3evict";
    const rows = currentProcessRows();
    const autoId = deriveAutoSession(process.cwd(), rows, process.pid) as string;
    const key = keyFor(build, "port:9995", autoId);

    const cfgText = JSON.stringify({
      session: autoId,
      namespace: "",
      key,
      data_root: dir,
      ws: null,
      port: 9995,
      data_dir: dir,
      endpoint_label: "--port 9995",
      idle_timeout_ms: 60000,
      debug: false,
      no_auto_dialog: false,
      pin_tab: null,
      for_plugin: false,
      owner: "0123456789abcdef01234567",
    });
    const daemonChild = spawn(CORE, ["daemon"], { env: baseEnv(home, { ARDIA_BROWSE_BUILD: build }), stdio: ["pipe", "ignore", "ignore"] });
    cleanups.push(() => {
      try {
        daemonChild.kill("SIGKILL");
      } catch {}
    });
    daemonChild.stdin.end(cfgText);
    const sockPath = path.join(dir, "Browse", `${key}.sock`);
    for (let i = 0; i < 200 && !fs.existsSync(sockPath); i++) await Bun.sleep(20);
    expect(fs.existsSync(sockPath)).toBe(true);

    const browseDir = openBrowseDir(dir);
    cleanups.push(() => closeDir(browseDir));
    const nowSec = Math.trunc(Date.now() / 1000);
    writeRegistry(browseDir.fd, {
      sessions: { [key]: nowSec - 60 },
      evicted: {},
      reserved: { [key]: nowSec * 1000 + 7 },
    });
    expect(fs.existsSync(path.join(dir, "Browse", AUTO_REGISTRY))).toBe(true);

    try {
      const env = baseEnv(home, { ARDIA_BROWSE_BUILD: build });
      await runCli(["browse", "--port", "9995", "--data-dir", dir, "unknowncmdw3"], { env, cwd: process.cwd() });
      const reg1 = readRegistry(browseDir.fd);
      expect(reg1.reserved?.[key]).toBeUndefined();
      expect(reg1.sessions[key]).toBeGreaterThanOrEqual(nowSec);

      const sameSec = Math.trunc(Date.now() / 1000);
      writeRegistry(browseDir.fd, {
        sessions: { [key]: sameSec },
        evicted: {},
        reserved: { [key]: sameSec * 1000 + 9 },
      });
      await runCli(["browse", "--port", "9995", "--data-dir", dir, "unknowncmdw3"], { env, cwd: process.cwd() });
      const reg2 = readRegistry(browseDir.fd);
      expect(reg2.reserved?.[key]).toBeUndefined();

      const lockPath = path.join(dir, "Browse", ".auto-sessions.lock");
      const locker = spawn(
        process.execPath,
        ["-e", `const fs = require("node:fs"); const { loadLibc, flock } = require("./src/libc.ts"); loadLibc(${JSON.stringify(path.join(path.dirname(PROGRAM), "ardia-libc.so"))}); const fd = fs.openSync(${JSON.stringify(lockPath)}, "w+", 0o600); flock(fd, true, true); process.stdout.write("locked\\n"); setInterval(() => {}, 10000);`],
        { cwd: path.resolve(import.meta.dir, ".."), stdio: ["ignore", "pipe", "ignore"] },
      );
      cleanups.push(() => {
        try {
          locker.kill("SIGKILL");
        } catch {}
      });
      await new Promise<void>((resolve) => {
        locker.stdout.once("data", () => resolve());
      });
      writeRegistry(browseDir.fd, {
        sessions: { [key]: sameSec - 1 },
        evicted: {},
        reserved: { [key]: sameSec * 1000 + 11 },
      });
      const started = performance.now();
      const autoPromise = runCli(["browse", "--port", "9995", "--data-dir", dir, "unknowncmdw3"], { env, cwd: process.cwd() });
      const rOther = await runCli(["browse", "--port", "9995", "--data-dir", dir, "--session", autoId, "unknowncmdw3"], { env, cwd: process.cwd() });
      const otherElapsed = performance.now() - started;
      await Bun.sleep(250);
      locker.kill("SIGKILL");
      const rAuto = await autoPromise;
      const reg3 = readRegistry(browseDir.fd);
      expect(rOther.status).not.toBe(0);
      expect(otherElapsed).toBeLessThan(200);
      expect(rAuto.status).not.toBe(0);
      expect(reg3.reserved?.[key]).toBeUndefined();
    } finally {
      await runCli(["browse", "--port", "9995", "--data-dir", dir, "close"], { env: baseEnv(home, { ARDIA_BROWSE_BUILD: build }), cwd: process.cwd() });
      await new Promise<void>((resolve) => {
        if (daemonChild.exitCode !== null) resolve();
        else daemonChild.once("exit", () => resolve());
      });
    }
  });
});
