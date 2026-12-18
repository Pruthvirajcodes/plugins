import { afterEach, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = process.env["ARDIA_TS_CLI"] ?? path.join(TS_DIR, "dist", "ardia-ts");
const CORE = path.join(TS_DIR, "dist", "ardia-core");
const BUILT = fs.existsSync(BIN) && fs.existsSync(CORE);
const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  for (const step of cleanups.splice(0).reverse()) await step();
});

function scratch(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join("/tmp", prefix)));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

type StrictDaemon = { dir: string; frames: Record<string, unknown>[]; connections: () => number; poisoned: () => number };

async function strictDaemon(session: string, build: string): Promise<StrictDaemon> {
  const dir = scratch("ardia-t204-");
  const browse = path.join(dir, "Browse");
  fs.mkdirSync(browse, { mode: 0o700, recursive: true });
  const key = crypto.createHash("sha256").update(Buffer.from(`\0token:${dir}\0${session}\0build:${build}`, "utf8")).digest("hex").slice(0, 24);
  const frames: Record<string, unknown>[] = [];
  let connections = 0;
  let poisoned = 0;
  const sockets = new Set<net.Socket>();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const server = net.createServer((socket) => {
    connections += 1;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    let pending = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      for (let nl = pending.indexOf(0x0a); nl >= 0; nl = pending.indexOf(0x0a)) {
        const line = pending.subarray(0, nl);
        pending = pending.subarray(nl + 1);
        let text: string;
        try {
          text = decoder.decode(line);
        } catch {
          poisoned += 1;
          socket.destroy();
          return;
        }
        if (!text.trim()) continue;
        const req = JSON.parse(text) as Record<string, unknown>;
        frames.push(req);
        if ("cancel" in req) continue;
        socket.write(`${JSON.stringify({ req_id: req["req_id"], exit: 0, out: `ok ${(req["argv"] as string[])[0]}\n`, err: "" })}\n`);
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path.join(browse, `${key}.sock`), () => resolve());
  });
  fs.chmodSync(path.join(browse, `${key}.sock`), 0o600);
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { dir, frames, connections: () => connections, poisoned: () => poisoned };
}

type Ran = { code: number; stdout: string; stderr: string };
type BoundedOptions = { env?: Record<string, string | undefined>; cwd?: string; stdin?: number | "ignore"; lines?: string[]; ms?: number };

async function bounded(step: string, argv: string[], options: BoundedOptions = {}): Promise<Ran> {
  const ms = options.ms ?? 60_000;
  const proc = Bun.spawn(argv, {
    env: options.env ?? process.env,
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    stdin: options.lines !== undefined ? "pipe" : (options.stdin ?? "ignore"),
    stdout: "pipe",
    stderr: "pipe",
  });
  let exited = false;
  const finished = proc.exited.then((code) => {
    exited = true;
    return code;
  });
  cleanups.push(async () => {
    if (!exited) proc.kill("SIGKILL");
    await finished;
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill("SIGKILL");
  }, ms);
  try {
    if (options.lines !== undefined) {
      const sink = proc.stdin as import("bun").FileSink;
      for (const line of options.lines) sink.write(`${line}\n`);
      await sink.end();
    }
    const [code, stdout, stderr] = await Promise.all([finished, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    if (timedOut) throw new Error(`${step} didn't finish in ${ms} ms; its stderr: ${stderr.slice(-2000) || "(empty)"}`);
    return { code, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
}

async function stdio(exe: string, args: string[], env: Record<string, string>, lines: string[], step = "the stdio session"): Promise<{ code: number; replies: Record<string, unknown>[]; stderr: string }> {
  const ran = await bounded(step, [exe, ...args], { env: { ...process.env, ARDIA_TELEMETRY: "off", ...env }, lines });
  return { code: ran.code, replies: ran.stdout.split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line) as Record<string, unknown>), stderr: ran.stderr };
}

describe.skipIf(!BUILT)("native stdio: a script file that isn't UTF-8", () => {
  for (const [label, exe] of [["native ardia", BIN], ["Bun ardia-core", CORE]] as const) {
    test(`${label} decodes it the way Bun does and never poisons the shared daemon connection`, async () => {
      const build = `t204-utf8-${label.replace(/\W/gu, "")}`;
      const daemon = await strictDaemon("u8", build);
      const work = scratch("ardia-t204-src-");
      const bytes = Buffer.from([0x31, 0x2b, 0xff, 0x32, 0xe2, 0x82, 0x20, 0xf0, 0x9f, 0x98, 0x80, 0xed, 0xa0, 0x80, 0xc0, 0xaf, 0xf4, 0x90, 0x80, 0x80, 0xe2]);
      fs.writeFileSync(path.join(work, "bad.js"), bytes);
      const result = await stdio(exe, ["browse", "--session", "u8", "stdio"], { ARDIA_DATA_DIR: daemon.dir, ARDIA_BROWSE_BUILD: build }, [
        JSON.stringify({ id: "bad", argv: ["repl", "--file", "bad.js"], cwd: work }),
        JSON.stringify({ id: "next", argv: ["get", "title"] }),
      ]);
      expect(result.code).toBe(0);
      expect(daemon.poisoned()).toBe(0);
      expect(result.replies.map((reply) => [reply["id"], reply["ok"]])).toEqual([
        ["bad", true],
        ["next", true],
      ]);
      const sent = daemon.frames.find((frame) => (frame["argv"] as string[])[0] === "script");
      expect(sent?.["stdin"]).toBe(bytes.toString("utf8"));
      expect(daemon.connections()).toBe(1);
    });
  }
});

describe.skipIf(!BUILT)("stdio: a failed read of standard input is an error, not end of input", () => {
  for (const [label, exe] of [["native ardia", BIN], ["Bun ardia-core", CORE]] as const) {
    test(`${label} exits 0 at end of input and nonzero when reading stdin fails`, async () => {
      const build = `t204-stdin-${label.replace(/\W/gu, "")}`;
      const daemon = await strictDaemon("in", build);
      const env = { ...process.env, ARDIA_TELEMETRY: "off", ARDIA_DATA_DIR: daemon.dir, ARDIA_BROWSE_BUILD: build };
      const args = ["browse", "--session", "in", "stdio"];
      const run = async (stdin: number) => {
        const ran = await bounded(`${label} stdio with stdin fd ${stdin}`, [exe, ...args], { env, stdin });
        return { code: ran.code, out: ran.stdout };
      };
      const devNull = fs.openSync("/dev/null", "r");
      try {
        expect((await run(devNull)).code).toBe(0);
      } finally {
        fs.closeSync(devNull);
      }
      const folder = scratch("ardia-t204-stdin-");
      const fd = fs.openSync(folder, "r");
      try {
        const failed = await run(fd);
        expect(failed.code).not.toBe(0);
        expect(failed.out.trim()).toBe("");
      } finally {
        fs.closeSync(fd);
      }
    });
  }
});


describe("the failure recorder only talks to an authenticated, bounded session socket", () => {
  test("it refuses sockets outside a private Browse folder and caps the reply", async () => {
    const { loadLibc } = await import("../src/libc.ts");
    loadLibc(path.join(TS_DIR, "dist", "ardia-libc.so"));
    const { checkThinRecorded, readBoundedStdin, THIN_RECORD_REPLY_LIMIT } = await import("../src/thin-record.ts");
    const root = scratch("ardia-t204-rec-");
    const browse = path.join(root, "Browse");
    fs.mkdirSync(browse, { mode: 0o700 });
    const sock = path.join(browse, `${"a".repeat(24)}.sock`);
    let mode: "recorded" | "flood" = "recorded";
    let floodBytes = 0;
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on("error", () => {});
      socket.once("data", () => {
        if (mode === "recorded") {
          socket.end(`${JSON.stringify({ recorded: true })}\n`);
          return;
        }
        const chunk = Buffer.alloc(64 * 1024, 0x61);
        const pump = () => {
          while (!socket.destroyed && socket.write(chunk)) floodBytes += chunk.length;
        };
        socket.on("drain", pump);
        pump();
      });
    });
    await new Promise<void>((resolve) => server.listen(sock, () => resolve()));
    fs.chmodSync(sock, 0o600);
    cleanups.push(async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    expect(await checkThinRecorded(sock, "req-1")).toBe(true);
    expect(await checkThinRecorded(path.join(root, `${"a".repeat(24)}.sock`), "req-1")).toBe(false);
    expect(await checkThinRecorded(path.join(browse, "other.sock"), "req-1")).toBe(false);
    expect(await checkThinRecorded(`Browse/${"a".repeat(24)}.sock`, "req-1")).toBe(false);
    fs.chmodSync(browse, 0o755);
    expect(await checkThinRecorded(sock, "req-1")).toBe(false);
    fs.chmodSync(browse, 0o700);
    mode = "flood";
    const started = performance.now();
    expect(await checkThinRecorded(sock, "req-1")).toBe(false);
    expect(performance.now() - started).toBeLessThan(2000);
    expect(THIN_RECORD_REPLY_LIMIT).toBeLessThanOrEqual(4096);
    const big = path.join(scratch("ardia-t204-big-"), "payload");
    fs.writeFileSync(big, Buffer.alloc(70000, 0x20));
    const readEnd = fs.openSync(big, "r");
    try {
      expect(readBoundedStdin(65536, readEnd)).toBeNull();
      const small = path.join(scratch("ardia-t204-small-"), "payload");
      fs.writeFileSync(small, '{"req_id":"x"}');
      const smallFd = fs.openSync(small, "r");
      expect(readBoundedStdin(65536, smallFd)?.toString("utf8")).toBe('{"req_id":"x"}');
      fs.closeSync(smallFd);
    } finally {
      fs.closeSync(readEnd);
    }
  });
});

function compiler(): string[] | null {
  for (const candidate of process.platform === "darwin" ? [["/usr/bin/xcrun", "clang"]] : [["cc"], ["clang"]]) {
    const found = Bun.spawnSync([...candidate, "--version"], { stdout: "pipe", stderr: "pipe", timeout: 30_000 });
    if (found.exitCode === 0) return candidate;
  }
  return null;
}

const CC = compiler();
const THIN_SOURCES = path.join(TS_DIR, "native", "thin");
const thinFiles = (withMain: boolean) =>
  fs
    .readdirSync(THIN_SOURCES)
    .filter((name) => name.endsWith(".c") && (withMain || name !== "thin_main.c"))
    .map((name) => path.join(THIN_SOURCES, name));

describe.skipIf(CC === null)("the native thin client's own hygiene", () => {
  test("the recorder child keeps only stdin, stdout and stderr open across exec", () => {
    const work = scratch("ardia-t204-fd-");
    const harness = path.join(work, "harness.c");
    fs.writeFileSync(
      harness,
      [
        '#include "thin_internal.h"',
        "int main(void) {",
        "  int extra[3];",
        '  for (int i = 0; i < 3; i++) extra[i] = open("/dev/null", O_RDONLY);',
        "  int pipefd[2];",
        "  if (pipe(pipefd) != 0) return 2;",
        "  pid_t pid = fork();",
        "  if (pid == 0) {",
        "    close(pipefd[0]);",
        "    if (dup2(pipefd[1], 1) < 0) _exit(3);",
        "    close(pipefd[1]);",
        "    close_fds_above(3);",
        '    char *const argv[] = {"/bin/sh", "-c", "for f in /dev/fd/*; do n=${f##*/}; [ \\"$n\\" -gt 2 ] && [ -e \\"$f\\" ] && echo \\"$n\\"; done; exit 0", NULL};',
        '    execv("/bin/sh", argv);',
        "    _exit(4);",
        "  }",
        "  close(pipefd[1]);",
        "  char buf[4096];",
        "  ssize_t n = read(pipefd[0], buf, sizeof(buf) - 1);",
        "  int status = 0;",
        "  waitpid(pid, &status, 0);",
        "  buf[n > 0 ? n : 0] = '\\0';",
        "  fputs(buf, stdout);",
        "  for (int i = 0; i < 3; i++) close(extra[i]);",
        "  return WIFEXITED(status) ? WEXITSTATUS(status) : 5;",
        "}",
        "",
      ].join("\n"),
    );
    const out = path.join(work, "harness");
    const platform = process.platform === "linux" ? ["-D_GNU_SOURCE", "-pthread"] : [];
    const built = Bun.spawnSync([...(CC as string[]), "-std=c11", "-Wall", "-Wextra", "-Werror", ...platform, `-I${THIN_SOURCES}`, "-o", out, harness, ...thinFiles(false), ...(process.platform === "linux" ? ["-lm"] : [])], { stdout: "pipe", stderr: "pipe", timeout: 120_000 });
    expect(built.stderr.toString()).toBe("");
    expect(built.exitCode).toBe(0);
    const ran = Bun.spawnSync([out], { stdout: "pipe", stderr: "pipe", timeout: 30_000 });
    expect(ran.exitCode).toBe(0);
    expect(ran.stdout.toString().trim()).toBe("");
  });

  test.skipIf(!BUILT)("it builds with -Wall -Wextra -Werror and runs under ASan and UBSan without a report", async () => {
    const work = scratch("ardia-t204-san-");
    const buildId = /\d+\.\d+\.\d+(?:[-.][a-z0-9.]+)?\+[0-9a-f]{12}/u.exec(fs.readFileSync(BIN).toString("latin1"))?.[0];
    expect(buildId).toBeDefined();
    const version = (buildId as string).slice(0, (buildId as string).indexOf("+"));
    const exe = path.join(work, "ardia-ts");
    const platform = process.platform === "linux" ? ["-D_GNU_SOURCE", "-pthread"] : [];
    const built = Bun.spawnSync(
      [
        ...(CC as string[]),
        "-std=c11",
        "-Wall",
        "-Wextra",
        "-Werror",
        ...platform,
        "-g",
        "-O1",
        "-fsanitize=address,undefined",
        "-fno-omit-frame-pointer",
        `-DARDIA_CLI_VERSION="${version}"`,
        `-DARDIA_CLI_BUILD="${buildId}"`,
        "-o",
        exe,
        ...thinFiles(true),
        ...(process.platform === "linux" ? ["-lm"] : []),
      ],
      { stdout: "pipe", stderr: "pipe", timeout: 120_000 },
    );
    expect(built.stderr.toString()).toBe("");
    expect(built.exitCode).toBe(0);
    fs.copyFileSync(CORE, path.join(work, "ardia-core"));
    fs.chmodSync(path.join(work, "ardia-core"), 0o755);
    fs.copyFileSync(path.join(TS_DIR, "dist", "ardia-libc.so"), path.join(work, "ardia-libc.so"));
    const sanitizerEnv = { ASAN_OPTIONS: "detect_leaks=0:halt_on_error=1:abort_on_error=0", UBSAN_OPTIONS: "halt_on_error=1:print_stacktrace=1" };
    const reports: string[] = [];
    const clean = (stderr: string) => {
      if (/AddressSanitizer|runtime error:|UndefinedBehaviorSanitizer/u.test(stderr)) reports.push(stderr);
    };
    const version_ = Bun.spawnSync([exe, "--version"], { env: { ...process.env, ...sanitizerEnv }, stdout: "pipe", stderr: "pipe", timeout: 30_000 });
    clean(version_.stderr.toString());
    expect(version_.stdout.toString().trim()).toBe(`ardia ${version}`);
    const build = `t204-san-${process.pid}`;
    const daemon = await strictDaemon("san", build);
    const env = { ...process.env, ...sanitizerEnv, ARDIA_TELEMETRY: "off", ARDIA_DATA_DIR: daemon.dir, ARDIA_BROWSE_BUILD: build };
    const oneShot = await bounded("the sanitized one-shot get title", [exe, "browse", "--session", "san", "--json", "get", "title"], { env });
    const [oneCode, oneOut, oneErr] = [oneShot.code, oneShot.stdout, oneShot.stderr];
    clean(oneErr);
    expect(oneCode).toBe(0);
    expect(oneOut).toContain("ok get");
    const source = scratch("ardia-t204-san-src-");
    fs.writeFileSync(path.join(source, "bad.js"), Buffer.from([0x31, 0xff, 0xe2, 0x82, 0x20, 0xf4, 0x90]));
    const session = await stdio(exe, ["browse", "--session", "san", "stdio"], { ...sanitizerEnv, ARDIA_DATA_DIR: daemon.dir, ARDIA_BROWSE_BUILD: build }, [
      "{not json",
      JSON.stringify({ id: 1, argv: [] }),
      JSON.stringify({ id: "file", argv: ["repl", "--file", "bad.js"], cwd: source }),
      JSON.stringify(["get", "url"]),
      JSON.stringify({ id: "big", argv: ["get", "x".repeat(70000)] }),
    ], "the sanitized stdio session");
    clean(session.stderr);
    expect(session.code).toBe(0);
    expect(session.replies.length).toBe(5);
    expect(daemon.poisoned()).toBe(0);
    expect(reports).toEqual([]);
  }, 180_000);
});

describe.skipIf(!BUILT)("the native client derives the automatic session the way git does", () => {
  test("a repo git refuses for its owner keys the session by the folder, as the TypeScript client does", async () => {
    const { loadLibc, processBasicInfo } = await import("../src/libc.ts");
    loadLibc(path.join(TS_DIR, "dist", "ardia-libc.so"));
    const { agentSalt, autoSessionId, launcherOf, processRows } = await import("../src/browse/session.ts");
    const { sessionKey } = await import("../src/browse/request.ts");
    const box = scratch("ardia-t204-git-");
    const repo = path.join(box, "repo");
    const sub = path.join(repo, "sub");
    fs.mkdirSync(sub, { recursive: true });
    const git = process.platform === "darwin" ? "/usr/bin/git" : "git";
    expect(Bun.spawnSync([git, "init", "-q", repo], { timeout: 10_000 }).exitCode).toBe(0);
    const emptyConfig = path.join(box, "empty.gitconfig");
    fs.writeFileSync(emptyConfig, "");
    const home = scratch("ardia-t204-home-");
    const env: Record<string, string> = {};
    for (const [name, value] of Object.entries(process.env)) {
      if (value === undefined || name.startsWith("ARDIA_") || name.startsWith("AGENT_BROWSER_") || name.startsWith("GIT_CONFIG_")) continue;
      env[name] = value;
    }
    Object.assign(env, { HOME: home, ARDIA_TELEMETRY: "off", GIT_CONFIG_GLOBAL: emptyConfig, GIT_CONFIG_NOSYSTEM: "1", GIT_TEST_ASSUME_DIFFERENT_OWNER: "1" });
    const rows = processRows();
    if (!rows.has(process.pid)) {
      if (process.platform === "darwin") {
        const self = processBasicInfo(process.pid);
        if (self !== null) rows.set(process.pid, { pid: process.pid, ...self });
      } else {
        const stat = fs.readFileSync(`/proc/${process.pid}/stat`, "utf8");
        const close = stat.lastIndexOf(")");
        const fields = stat.slice(close + 2).split(" ");
        rows.set(process.pid, { pid: process.pid, ppid: Number(fields[1]), started: fields[19] ?? "", name: stat.slice(stat.indexOf("(") + 1, close) });
      }
    }
    expect(launcherOf(rows, process.pid)).not.toBeNull();
    const expected = autoSessionId(fs.realpathSync(sub), agentSalt(env), launcherOf(rows, process.pid));
    const build = `t204-git-${process.pid}`;
    env["ARDIA_BROWSE_BUILD"] = build;
    const previous = process.env["ARDIA_BROWSE_BUILD"];
    process.env["ARDIA_BROWSE_BUILD"] = build;
    const key = sessionKey("", "port:9996", expected, false);
    if (previous === undefined) delete process.env["ARDIA_BROWSE_BUILD"];
    else process.env["ARDIA_BROWSE_BUILD"] = previous;
    const data = scratch("ardia-t204-gitdata-");
    fs.mkdirSync(path.join(data, "Browse"), { mode: 0o700 });
    const seen: Record<string, unknown>[] = [];
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on("error", () => {});
      socket.once("data", (chunk: Buffer) => {
        seen.push(JSON.parse(chunk.toString("utf8").split("\n")[0] as string) as Record<string, unknown>);
        socket.end(`${JSON.stringify({ exit: 0, out: "git-ok\n", err: "" })}\n`);
      });
    });
    const sock = path.join(data, "Browse", `${key}.sock`);
    await new Promise<void>((resolve) => server.listen(sock, () => resolve()));
    fs.chmodSync(sock, 0o600);
    cleanups.push(async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const isolated = scratch("ardia-t204-gitbin-");
    fs.copyFileSync(BIN, path.join(isolated, "ardia-ts"));
    fs.chmodSync(path.join(isolated, "ardia-ts"), 0o755);
    fs.copyFileSync(path.join(TS_DIR, "dist", "ardia-libc.so"), path.join(isolated, "ardia-libc.so"));
    fs.writeFileSync(path.join(isolated, "ardia-core"), "#!/bin/sh\necho \"ardia-core was asked: $*\" >&2\nexit 3\n", { mode: 0o755 });
    const proc = Bun.spawn([path.join(isolated, "ardia-ts"), "browse", "--port", "9996", "--data-dir", data, "get", "url"], { env, cwd: sub, stdout: "pipe", stderr: "pipe" });
    const [code, out, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    if (out !== "git-ok\n") throw new Error(`the native client printed ${JSON.stringify(out)} (exit ${code}), so it didn't reach the session keyed ${expected}; its stderr: ${stderr}`);
    expect(code).toBe(0);
    expect(seen[0]?.["thin_client"]).toBe(true);
    expect(seen[0]?.["thin_auto"]).toBe(true);
    expect((seen[0]?.["options"] as Record<string, unknown>)?.["_session"]).toBe(expected);
  });
});

describe.skipIf(!BUILT)("native stdio serializes cold daemon start with the start lock", () => {
  test("stdio waits when .start.lock is held instead of spawning a second daemon or truncating the log", async () => {
    const { loadLibc } = await import("../src/libc.ts");
    loadLibc(path.join(TS_DIR, "dist", "ardia-libc.so"));
    const { browseDir, closeFd, takeLock } = await import("../src/browse/paths.ts");
    const data = scratch("ardia-t204-slock-");
    const browse = path.join(data, "Browse");
    fs.mkdirSync(browse, { mode: 0o700, recursive: true });
    const session = "slock";
    const build = `t204-slock-${process.pid}`;
    const key = crypto.createHash("sha256").update(Buffer.from(`\0token:${data}\0${session}\0build:${build}`, "utf8")).digest("hex").slice(0, 24);
    const logPath = path.join(browse, `${key}.log`);
    fs.writeFileSync(logPath, "winner startup log\n", { mode: 0o600 });
    const isolated = scratch("ardia-t204-slockbin-");
    const marker = path.join(isolated, "spawned.txt");
    fs.copyFileSync(BIN, path.join(isolated, "ardia-ts"));
    fs.chmodSync(path.join(isolated, "ardia-ts"), 0o755);
    fs.copyFileSync(path.join(TS_DIR, "dist", "ardia-libc.so"), path.join(isolated, "ardia-libc.so"));
    fs.writeFileSync(path.join(isolated, "ardia-core"), `#!/bin/sh\necho "$*" >> ${JSON.stringify(marker)}\nexit 1\n`, { mode: 0o755 });
    const dir = browseDir(data);
    const startLock = takeLock(`.${key}.start.lock`, dir);
    expect(startLock).not.toBeNull();
    let released = false;
    const release = () => {
      if (!released && startLock !== null) {
        released = true;
        closeFd(startLock);
      }
    };
    cleanups.push(() => {
      release();
      closeFd(dir);
    });
    const env: Record<string, string> = {};
    for (const [name, value] of Object.entries(process.env)) {
      if (value === undefined || name.startsWith("ARDIA_") || name.startsWith("AGENT_BROWSER_")) continue;
      env[name] = value;
    }
    Object.assign(env, { ARDIA_TELEMETRY: "off", ARDIA_DATA_DIR: data, ARDIA_BROWSE_BUILD: build });
    const proc = Bun.spawn([path.join(isolated, "ardia-ts"), "browse", "--session", session, "stdio"], {
      env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    let exited = false;
    const finished = proc.exited.then((code) => {
      exited = true;
      return code;
    });
    cleanups.push(async () => {
      if (!exited) proc.kill("SIGKILL");
      await finished;
    });
    const sink = proc.stdin as import("bun").FileSink;
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    let buffered = "";
    const nextReply = async (): Promise<Record<string, unknown>> => {
      for (;;) {
        const nl = buffered.indexOf("\n");
        if (nl >= 0) {
          const line = buffered.slice(0, nl);
          buffered = buffered.slice(nl + 1);
          if (line.trim()) return JSON.parse(line) as Record<string, unknown>;
          continue;
        }
        const chunk = await reader.read();
        if (chunk.done) throw new Error("stdio closed before answering");
        buffered += decoder.decode(chunk.value, { stream: true });
      }
    };
    sink.write(`${JSON.stringify({ id: "1", argv: ["get", "title"] })}\n`);
    sink.write(`${JSON.stringify({ id: "barrier", argv: [] })}\n`);
    await sink.flush();
    const barrier = await nextReply();
    expect(barrier["id"]).toBe("barrier");
    expect(barrier["ok"]).toBe(false);
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.readFileSync(logPath, "utf8")).toBe("winner startup log\n");
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on("error", () => {});
      let pending = Buffer.alloc(0);
      socket.on("data", (chunk: Buffer) => {
        pending = Buffer.concat([pending, chunk]);
        for (let nl = pending.indexOf(0x0a); nl >= 0; nl = pending.indexOf(0x0a)) {
          const line = pending.subarray(0, nl).toString("utf8");
          pending = pending.subarray(nl + 1);
          if (!line.trim()) continue;
          const req = JSON.parse(line) as Record<string, unknown>;
          socket.write(`${JSON.stringify({ req_id: req["req_id"], exit: 0, out: "ok title\n", err: "" })}\n`);
        }
      });
    });
    const sockPath = path.join(browse, `${key}.sock`);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(sockPath, () => resolve());
    });
    fs.chmodSync(sockPath, 0o600);
    cleanups.push(async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    release();
    await sink.end();
    const reply = await nextReply();
    reader.releaseLock();
    const code = await finished;
    expect(code).toBe(0);
    expect(reply).toEqual({ id: "1", ok: true, out: "ok title\n", err: "", exit: 0 });
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.readFileSync(logPath, "utf8")).toBe("winner startup log\n");
  });
});
