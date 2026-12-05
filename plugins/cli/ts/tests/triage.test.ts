import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "bun:test";
import { parseTriage, triageAgentArgs, triagePrompt } from "../src/triage.ts";

const cli = join(import.meta.dir, "..", "dist", "ardia-ts");
const cliTimeoutMs = 5_000;

test("triage accepts a provider with an optional model and affected app version", () => {
  assert.deepEqual(parseTriage(["--agent=codex", "--model", "gpt-5", "--app-version", "0.2.50-nightly.4"]), {
    options: { agent: "codex", model: "gpt-5", appVersion: "0.2.50-nightly.4", print: false },
  });
  assert.deepEqual(parseTriage(["--help"]), { help: true });
});

test("triage rejects conflicting or malformed arguments without echoing them", () => {
  for (const argv of [
    ["--agent", "unknown"], ["--model", "gpt"], ["--agent", "--model"], ["--agent=codex", "--print"],
    ["--print", "--print"], ["--app-version", "1.2.3\nunsafe"], ["--note", "fake-secret"],
  ]) {
    const parsed = parseTriage(argv);
    assert.ok("error" in parsed, argv.join(" "));
    assert.doesNotMatch(parsed.error, /fake-secret|unsafe/);
  }
});

test("triage prompt separates the affected app version from this CLI's version", () => {
  const prompt = triagePrompt("0.2.49");
  assert.match(prompt, /not the browser version/);
  assert.match(prompt, /Browser version at the time of the issue: 0.2.49/);
  assert.match(prompt, /Do not change files, browser settings, or post the issue/);
  assert.match(triagePrompt(), /unknown; ask the person/);
});

test("provider launch uses fixed restrictions and keeps prompt and model as single arguments", () => {
  const prompt = "Triage only\nDo not post.";
  const codex = triageAgentArgs("codex", prompt, "gpt-5");
  assert.deepEqual(codex.slice(0, 4), ["--sandbox", "read-only", "--ask-for-approval", "never"]);
  assert.ok(codex.includes("mcp_servers={}"));
  assert.ok(codex.includes("shell_tool"));
  assert.deepEqual(codex.slice(-4), ["--model", "gpt-5", "--", prompt]);
  const claude = triageAgentArgs("claude", prompt);
  assert.deepEqual(claude.slice(0, 4), ["--restricted", "--tools", "", "--strict-mcp-config"]);
  assert.deepEqual(claude.slice(-2), ["--", prompt]);
});

test("packaged CLI can print offline without reading browser or provider files", () => {
  const result = spawnSync(cli, ["triage", "--print"], {
    encoding: "utf8",
    timeout: cliTimeoutMs,
    env: { ...process.env, ARDIA_DATA_DIR: "/nonexistent-do-not-read-secret-path", OPENAI_API_KEY: "fake-secret" },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.match(result.stdout, /Triage an Ardia issue/);
  assert.doesNotMatch(result.stdout, /fake-secret|do-not-read-secret-path/);
});

test("packaged CLI help and noninteractive launch fail cleanly", () => {
  const help = spawnSync(cli, ["triage", "--help"], { encoding: "utf8", timeout: cliTimeoutMs });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--agent codex\|claude/);
  const root = spawnSync(cli, ["--help"], { encoding: "utf8", timeout: cliTimeoutMs, env: { ...process.env, ARDIA_TELEMETRY: "off", COLUMNS: "80" } });
  assert.equal(root.status, 0, root.stderr);
  assert.match(root.stdout, /triage +diagnose an Ardia issue/);

  const refused = spawnSync(cli, ["triage", "--agent", "codex"], { encoding: "utf8", timeout: cliTimeoutMs });
  assert.equal(refused.status, 2, refused.stderr);
  assert.match(refused.stderr, /interactive terminal/);
  assert.equal(refused.stdout, "");
});
