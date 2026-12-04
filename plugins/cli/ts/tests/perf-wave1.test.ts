import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import "./libc-loaded.ts";
import { processBasicInfo } from "../src/libc.ts";
import { baseName, processRows, worktreeRoot } from "../src/browse/session.ts";
import { processStart } from "../src/browse/state/state.ts";
import { scriptSource } from "../src/browse/local.ts";
import { quote } from "../src/json.ts";
import { activeTabField, parseRequest } from "../src/browse/daemon/server.ts";
import { Runner, whenReady } from "../src/browse/script/host.ts";
import { type Page } from "../src/browse/state/page.ts";
import { type Daemon, type DaemonAnswer, type DaemonRequest } from "../src/mcp/tools.ts";
import { McpServer } from "../src/mcp/server.ts";

describe("Wave 1 native process info and worktree root", () => {
  test.if(process.platform === "darwin")("processBasicInfo matches ps across ancestor chain including root-owned processes", () => {
    const psComm = (pid: number): string =>
      spawnSync("/bin/ps", ["-o", "comm=", "-p", String(pid)], { encoding: "utf8", timeout: 10_000 }).stdout.trim();
    let cur = process.pid;
    const seen = new Set<number>();
    while (cur > 0 && !seen.has(cur)) {
      seen.add(cur);
      const info = processBasicInfo(cur);
      expect(info).not.toBeNull();
      expect(info?.started).toMatch(/^[A-Z][a-z]{2} [A-Z][a-z]{2} [ \d]\d \d{2}:\d{2}:\d{2} \d{4}$/u);
      const expected = psComm(cur);
      if (expected) expect(baseName(info?.name ?? "")).toBe(baseName(expected));
      if (cur === 1) break;
      cur = info?.ppid ?? 0;
    }
    expect(seen.has(1)).toBe(true);
    expect(processBasicInfo(2 ** 22 + 12345)).toBeNull();
    expect(processStart(process.pid)).toBe(processBasicInfo(process.pid)?.started ?? "");
    const rows = processRows();
    expect(rows.has(process.ppid)).toBe(true);
  });

  test("worktreeRoot matches git rev-parse on repos, worktrees, core.worktree, fake .git files, and non-repos", () => {
    const base = mkdtempSync(path.join(os.tmpdir(), "ardia-wt-"));
    const gitBin = process.platform === "darwin" ? "/usr/bin/git" : "git";
    try {
      const repo = path.join(base, "repo");
      mkdirSync(repo, { recursive: true });
      spawnSync(gitBin, ["init", "-q"], { cwd: repo, timeout: 10_000 });
      spawnSync(gitBin, ["config", "user.email", "test@example.com"], { cwd: repo, timeout: 10_000 });
      spawnSync(gitBin, ["config", "user.name", "Test"], { cwd: repo, timeout: 10_000 });
      writeFileSync(path.join(repo, "f.txt"), "hi\n");
      spawnSync(gitBin, ["add", "f.txt"], { cwd: repo, timeout: 10_000 });
      spawnSync(gitBin, ["commit", "-q", "-m", "init"], { cwd: repo, timeout: 10_000 });

      const sub = path.join(repo, "a", "b");
      mkdirSync(sub, { recursive: true });
      const gitTop = realpathSync(spawnSync(gitBin, ["rev-parse", "--show-toplevel"], { cwd: sub, encoding: "utf8", timeout: 10_000 }).stdout.trim());
      expect(worktreeRoot(sub)).toBe(gitTop);

      const wt = path.join(base, "wt");
      spawnSync(gitBin, ["worktree", "add", "-q", "-b", "wt-branch", wt], { cwd: repo, timeout: 10_000 });
      const wtSub = path.join(wt, "nested");
      mkdirSync(wtSub, { recursive: true });
      const wtTop = realpathSync(spawnSync(gitBin, ["rev-parse", "--show-toplevel"], { cwd: wtSub, encoding: "utf8", timeout: 10_000 }).stdout.trim());
      expect(worktreeRoot(wtSub)).toBe(wtTop);

      const bogus = path.join(base, "bogus");
      const targetDir = path.join(base, "head-only");
      mkdirSync(bogus, { recursive: true });
      mkdirSync(targetDir, { recursive: true });
      writeFileSync(path.join(targetDir, "HEAD"), "ref: refs/heads/main\n");
      writeFileSync(path.join(bogus, ".git"), `gitdir: ${targetDir}\n`);
      expect(worktreeRoot(bogus)).toBe(realpathSync(bogus));

      const bareRepo = path.join(base, "bare-cfg");
      mkdirSync(bareRepo, { recursive: true });
      spawnSync(gitBin, ["init", "-q"], { cwd: bareRepo, timeout: 10_000 });
      spawnSync(gitBin, ["config", "core.bare", "true"], { cwd: bareRepo, timeout: 10_000 });
      expect(worktreeRoot(bareRepo)).toBe(realpathSync(bareRepo));

      const altTree = path.join(base, "alt-tree");
      mkdirSync(altTree, { recursive: true });
      const custom = path.join(base, "custom-wt");
      mkdirSync(custom, { recursive: true });
      spawnSync(gitBin, ["init", "-q"], { cwd: custom, timeout: 10_000 });
      spawnSync(gitBin, ["config", "core.worktree", altTree], { cwd: custom, timeout: 10_000 });
      const customGitTop = realpathSync(spawnSync(gitBin, ["rev-parse", "--show-toplevel"], { cwd: custom, encoding: "utf8", timeout: 10_000 }).stdout.trim());
      expect(worktreeRoot(custom)).toBe(customGitTop);

      const plain = path.join(base, "plain");
      mkdirSync(plain, { recursive: true });
      expect(worktreeRoot(plain)).toBe(realpathSync(plain));
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("Wave 1 scriptSource inlineCode, json quote parity, and parseRequest precision", () => {
  test("scriptSource accepts short, long, and leading-slash inline expressions while rejecting missing files", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "ardia-inline-"));
    try {
      expect(scriptSource(["--repl", "1+1"], dir, (p) => path.resolve(dir, p))).toBe("1+1");
      expect(scriptSource(["--repl", "$out1"], dir, (p) => path.resolve(dir, p))).toBe("$out1");
      expect(scriptSource(["--repl", "x"], dir, (p) => path.resolve(dir, p))).toBe("x");
      const longExpr = `const x = "${"a".repeat(320)}"; x`;
      expect(scriptSource(["--repl", longExpr], dir, (p) => path.resolve(dir, p))).toBe(longExpr);
      expect(scriptSource([longExpr], dir, (p) => path.resolve(dir, p))).toBe(longExpr);
      expect(scriptSource(["--repl", '/foo/.test("foo")'], dir, (p) => path.resolve(dir, p))).toBe('/foo/.test("foo")');
      expect(scriptSource(["--repl", "/foo/"], dir, (p) => path.resolve(dir, p))).toBe("/foo/");
      expect(scriptSource(["--repl", "2/2"], dir, (p) => path.resolve(dir, p))).toBe("2/2");
      writeFileSync(path.join(dir, "a\nb"), "return 42;");
      expect(scriptSource(["--repl", "a\nb"], dir, (p) => path.resolve(dir, p))).toBe("return 42;");
      expect(() => scriptSource(["--repl", "foo$bar"], dir, (p) => path.resolve(dir, p))).toThrow(/Can't read foo\$bar/u);
      expect(() => scriptSource(["--repl", "missing.js"], dir, (p) => path.resolve(dir, p))).toThrow(/Can't read missing\.js/u);
      expect(() => scriptSource(["--repl", "./missing"], dir, (p) => path.resolve(dir, p))).toThrow(/Can't read \.\/missing/u);
      expect(() => scriptSource(["--repl", "/tmp/definitely-missing-file"], dir, (p) => path.resolve(dir, p))).toThrow(/Can't read \/tmp\/definitely-missing-file/u);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("quote fast path preserves exact escaping for ASCII, Unicode, C1 controls, and surrogates", () => {
    expect(quote("hello \"world\"\n\t\\", false, false)).toBe('"hello \\"world\\"\\n\\t\\\\"');
    expect(quote("café", false, false)).toBe('"café"');
    expect(quote("café", true, false)).toBe('"caf\\u00e9"');
    expect(quote("a\x7fb\x85c", false, true)).toBe('"a\\u007fb\\u0085c"');
    expect(quote("a\x7fb", true, false)).toBe('"a\\u007fb"');
    expect(quote("😀", true, false)).toBe('"\\ud83d\\ude00"');
    expect(quote("😀", false, false)).toBe('"😀"');
  });

  test("parseRequest preserves unsafe integers, normalizes -0, and rejects over-limit integers via fallback", () => {
    const big = parseRequest(Buffer.from('{"argv":["get"],"n":9007199254740993}\n', "utf8"));
    expect(big?.["n"]).toBe(9007199254740993n);
    const negZero = parseRequest(Buffer.from('{"argv":["get"],"n":-0}\n', "utf8"));
    expect(Object.is(negZero?.["n"], 0)).toBe(true);
    const huge = parseRequest(Buffer.from(`{"n":${"9".repeat(4301)}}\n`, "utf8"));
    expect(huge).toBeNull();
  });
});

describe("Wave 1 MCP zero-probe activeTab piggyback", () => {
  test("McpServer skips post-call tab list probe when daemon piggybacks activeTab", async () => {
    const calls: DaemonRequest[] = [];
    const daemon: Daemon = {
      async run(request: DaemonRequest): Promise<DaemonAnswer> {
        calls.push(request);
        return {
          exit: 0,
          out: "2\n",
          err: "",
          code: null,
          activeTab: { id: "t1", title: "Demo", url: "https://example.com/" },
        };
      },
    };
    const server = new McpServer({ daemon, version: "1.0.0" });
    const first = (await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "browser_repl", arguments: { code: "1+1" } } })) as Record<string, unknown>;
    expect(calls.length).toBe(1);
    const content1 = ((first["result"] as Record<string, unknown>)["content"] as { text: string }[])[0]?.text ?? "";
    expect(content1).toContain("[tab t1 |");

    const second = (await server.handle({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "browser_repl", arguments: { code: "2+2" } } })) as Record<string, unknown>;
    expect(calls.length).toBe(2);
    const content2 = ((second["result"] as Record<string, unknown>)["content"] as { text: string }[])[0]?.text ?? "";
    expect(content2).not.toContain("[tab t1 |");
  });

  test("activeTabField redacts secrets and omits stale tab when disconnected", () => {
    const pages = new Map<string, Page>();
    const targetInfos = new Map<string, Record<string, unknown>>([
      ["target-1", { url: "https://example.com/cb?token=ghp_supersecret1234567890&ok=1", title: "Login token=ghp_supersecret1234567890" }],
    ]);
    const connected = {
      connected: true,
      current: "target-1" as string | null,
      targetInfos,
      pages,
      tabId: (id: string) => (id === "target-1" ? "t1" : id),
    };
    const field = activeTabField(connected);
    expect(field).toBeInstanceOf(Map);
    expect(field?.get("id")).toBe("t1");
    expect(String(field?.get("url"))).not.toContain("ghp_supersecret1234567890");
    expect(String(field?.get("url"))).toContain("ok=1");
    expect(String(field?.get("title"))).not.toContain("ghp_supersecret1234567890");

    expect(activeTabField({ ...connected, connected: false })).toBeUndefined();
    expect(activeTabField({ ...connected, current: null })).toBeNull();
  });
});

describe("Wave 1 batched page.fillForm runner contract", () => {
  test("multi-entry page.fillForm uses op=fillForm, invalidates prior receipt, and sets error.argv", async () => {
    const runner = new Runner();
    await whenReady(runner);
    try {
      const requests: Record<string, unknown>[] = [];
      const drive = async (source: string, answer: (req: Record<string, unknown>) => Record<string, unknown>): Promise<Record<string, unknown>> => {
        runner.send({ type: "start", source, state: "{}", readBatch: 100, stateLimit: 1 << 24, repl: true, spill: 0 });
        for (;;) {
          const event = await runner.next();
          if (event.type === "request") {
            const req = JSON.parse(event.request) as Record<string, unknown>;
            requests.push(req);
            runner.send({ type: "reply", id: req["id"] as number, answer: JSON.stringify(answer(req)) });
          } else if (event.type === "done") {
            return JSON.parse(event.result) as Record<string, unknown>;
          } else if (event.type === "exit") {
            throw new Error(`runner exited unexpectedly: ${JSON.stringify(event)}`);
          }
        }
      };

      const receiptAnswer = (req: Record<string, unknown>): Record<string, unknown> => {
        if (req["op"] === "fillForm") return { ok: true, text: "", data: { filled: 2 } };
        return {
          ok: true,
          text: '✓ Done\nchanges:\n+ status "Saved"',
          data: { changes: { added: [{ role: "status", name: "Saved" }], removed: [], changed: [], text: { lines: [], more: false, where: null } } },
        };
      };

      const staleReceipt = await drive(
        "await page.click('#save', { receipt: true }); await page.fillForm({ '#a': '1', '#b': '2' }); return await page.assertText('Saved');",
        receiptAnswer,
      );
      expect(staleReceipt["kind"]).toBe("error");
      expect(staleReceipt["code"]).toBe("assertion");
      const fillReq = requests.find((req) => req["op"] === "fillForm");
      expect(fillReq).toBeDefined();
      expect(fillReq?.["entries"]).toEqual([["#a", "1"], ["#b", "2"]]);

      const errArgv = await drive(
        "try { await page.fillForm({ '#a': '1', '#b': '2' }); return null; } catch (e) { return e.argv; }",
        () => ({ ok: false, error: "not found", code: "not_found" }),
      );
      expect(errArgv["value"]).toEqual(["fill"]);
    } finally {
      runner.kill();
    }
  });
});
