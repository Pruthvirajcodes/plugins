import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

setDefaultTimeout(60_000);

const TS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = process.env["ARDIA_T208_BIN"] ?? path.join(TS_DIR, "dist", "ardia-ts");
const BUILT = fs.existsSync(BIN);
const PYTHON = ["/usr/bin/python3", "python3"].find((candidate) => spawnSync(candidate, ["-c", "pass"], { stdio: "ignore", timeout: 10_000 }).status === 0) ?? null;
const ID_TOO_LONG = "id must be a safe integer or a string of at most 256 UTF-8 bytes";
const HUGE = "i".repeat(8 * 1024 * 1024);

const RUNNER = `
import json, os, resource, subprocess, sys
exe, line_path, data_dir = sys.argv[1], sys.argv[2], sys.argv[3]
env = {k: v for k, v in os.environ.items() if not k.startswith("ARDIA_")}
env["ARDIA_DATA_DIR"] = data_dir
env["ARDIA_TELEMETRY"] = "off"
with open(line_path, "rb") as stdin:
    done = subprocess.run([exe, "browse", "--session", "r4id", "stdio"], stdin=stdin, capture_output=True, env=env, timeout=40)
peak = resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss
if sys.platform != "darwin":
    peak *= 1024
print(json.dumps({"code": done.returncode, "stdout": done.stdout.decode("utf-8", "replace"), "stderr": done.stderr.decode("utf-8", "replace")[-2000:], "peak": peak}))
`;

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const step of cleanups.splice(0).reverse()) {
    try {
      step();
    } catch {}
  }
});

function tempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join("/tmp", prefix)));
  fs.chmodSync(dir, 0o700);
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

type Measured = { code: number; lines: Record<string, unknown>[]; stderr: string; peak: number };

function measure(line: string): Measured {
  const dir = tempDir("ardia-t208r4-");
  const linePath = path.join(dir, "line.jsonl");
  fs.writeFileSync(linePath, `${line}\n`);
  const done = spawnSync(PYTHON as string, ["-I", "-c", RUNNER, BIN, linePath, dir], { encoding: "utf8", timeout: 50_000, maxBuffer: 64 * 1024 * 1024 });
  if (done.status !== 0) throw new Error(`the measuring runner failed (${done.status}): ${done.stderr.slice(-2000)}`);
  const result = JSON.parse(done.stdout) as { code: number; stdout: string; stderr: string; peak: number };
  const lines = result.stdout
    .split("\n")
    .filter((raw) => raw.trim())
    .map((raw) => JSON.parse(raw) as Record<string, unknown>);
  return { code: result.code, lines, stderr: result.stderr, peak: result.peak };
}

describe("native stdio stops reading an oversized caller id once it passes the cap", () => {
  test.skipIf(!BUILT || PYTHON === null)("an 8 MiB id is refused with id null and costs no more memory than an 8 MiB field the parser skips", () => {
    const refused = measure(JSON.stringify({ id: HUGE, argv: ["get", "title"] }));
    expect(refused.lines.length, refused.stderr).toBe(1);
    expect(refused.lines[0]).toMatchObject({ id: null });
    expect(JSON.stringify(refused.lines[0])).toContain(ID_TOO_LONG);
    const skipped = measure(JSON.stringify({ ignored: HUGE }));
    expect(skipped.lines.length, skipped.stderr).toBe(1);
    expect(skipped.lines[0]).toMatchObject({ id: null });
    expect(refused.peak - skipped.peak).toBeLessThan(6 * 1024 * 1024);
  });

  test.skipIf(!BUILT || PYTHON === null)("a cancel naming an 8 MiB id is refused with id null", () => {
    const refused = measure(JSON.stringify({ cancel: HUGE }));
    expect(refused.lines.length, refused.stderr).toBe(1);
    expect(refused.lines[0]).toMatchObject({ id: null });
    expect(JSON.stringify(refused.lines[0])).toContain(ID_TOO_LONG);
  });
});

function stdioLines(input: string): { code: number | null; lines: Record<string, unknown>[]; stderr: string } {
  const dir = tempDir("ardia-t208r5-");
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) if (value !== undefined && !name.startsWith("ARDIA_")) env[name] = value;
  Object.assign(env, { ARDIA_DATA_DIR: dir, ARDIA_TELEMETRY: "off" });
  const done = spawnSync(BIN, ["browse", "--session", "r5id", "stdio"], { input, env, encoding: "utf8", timeout: 30_000 });
  const lines = done.stdout
    .split("\n")
    .filter((raw) => raw.trim())
    .map((raw) => JSON.parse(raw) as Record<string, unknown>);
  return { code: done.status, lines, stderr: done.stderr };
}

describe("native stdio caps a string id at exactly 256 decoded UTF-8 bytes, counting escapes as what they decode to", () => {
  const cases: [string, string, boolean][] = [
    ["256 ASCII bytes", "a".repeat(256), true],
    ["257 ASCII bytes", "a".repeat(257), false],
    ["256 escaped ASCII bytes", "\\u0061".repeat(256), true],
    ["257 escaped ASCII bytes", "\\u0061".repeat(257), false],
    ["128 escaped two-byte characters", "\\u00e9".repeat(128), true],
    ["128 escaped two-byte characters and one more byte", `${"\\u00e9".repeat(128)}a`, false],
    ["85 escaped three-byte characters and one byte", `${"\\u20ac".repeat(85)}a`, true],
    ["85 escaped three-byte characters and two bytes", `${"\\u20ac".repeat(85)}ab`, false],
    ["64 escaped surrogate pairs", "\\ud83d\\ude80".repeat(64), true],
    ["64 escaped surrogate pairs and one more byte", `${"\\ud83d\\ude80".repeat(64)}a`, false],
  ];
  for (const [label, raw, fits] of cases) {
    test.skipIf(!BUILT)(`${label} ${fits ? "is echoed back" : "is refused with id null"}, as a request id and as a cancel`, () => {
      expect(/^[\x20-\x7e]+$/.test(raw)).toBe(true);
      const decoded = JSON.parse(`"${raw}"`) as string;
      expect(Buffer.byteLength(decoded, "utf8")).toBe(fits ? 256 : 257);
      const result = stdioLines(`{"id":"${raw}","argv":[]}\n{"cancel":"${raw}"}\n`);
      expect(result.code, result.stderr).toBe(0);
      if (fits) {
        expect(result.lines.length, result.stderr).toBe(1);
        expect(result.lines[0]).toMatchObject({ id: decoded, ok: false, code: "usage_error" });
        expect(JSON.stringify(result.lines[0])).not.toContain(ID_TOO_LONG);
      } else {
        expect(result.lines.length, result.stderr).toBe(2);
        for (const line of result.lines) expect(line).toMatchObject({ id: null, ok: false, code: "usage_error", error: ID_TOO_LONG });
      }
    });
  }

  const invalid: [string, string, string, string][] = [
    ["an unpaired high surrogate", "\\ud83d", "id must be a string or safe integer", "cancel requires a string or integer id"],
    ["an unpaired low surrogate", "\\ude80", "id must be a string or safe integer", "cancel requires a string or integer id"],
    ["a high surrogate followed by a letter", "\\ud83dx", "id must be a string or safe integer", "cancel requires a string or integer id"],
    ["an unpaired surrogate past the cap", `${"a".repeat(300)}\\ud83d`, "id must be a string or safe integer", "cancel requires a string or integer id"],
    ["an escape JSON doesn't have", "\\x41", "invalid JSON line on stdin", "invalid JSON line on stdin"],
    ["a short \\u escape", "\\u12", "invalid JSON line on stdin", "invalid JSON line on stdin"],
  ];
  for (const [label, raw, idError, cancelError] of invalid) {
    test.skipIf(!BUILT)(`${label} is refused with id null, never echoed, as a request id and as a cancel`, () => {
      const result = stdioLines(`{"id":"${raw}","argv":[]}\n{"cancel":"${raw}"}\n`);
      expect(result.code, result.stderr).toBe(0);
      expect(result.lines, result.stderr).toEqual([
        { id: null, ok: false, exit: 1, code: "usage_error", error: idError },
        { id: null, ok: false, exit: 1, code: "usage_error", error: cancelError },
      ]);
    });
  }
});

describe("native stdio fails loudly when a standard descriptor is closed at launch", () => {
  for (const [label, redirect, message] of [
    ["standard input", "<&-", "standard input was closed at launch"],
    ["standard output", ">&-", "standard output was closed at launch"],
  ] as const) {
    test.skipIf(!BUILT)(`a closed ${label} exits 1 and says so instead of exiting 0 with no answers`, () => {
      const dir = tempDir("ardia-t208r5-closed-");
      const env: Record<string, string> = {};
      for (const [name, value] of Object.entries(process.env)) if (value !== undefined && !name.startsWith("ARDIA_")) env[name] = value;
      Object.assign(env, { ARDIA_DATA_DIR: dir, ARDIA_TELEMETRY: "off" });
      const done = spawnSync("/bin/sh", ["-c", `exec "$0" browse --session r5closed stdio ${redirect}`, BIN], { input: '["version"]\n', env, encoding: "utf8", timeout: 30_000 });
      expect(done.status, done.stderr).toBe(1);
      expect(done.stderr).toContain(message);
      expect(done.stdout).toBe("");
    });
  }
});
