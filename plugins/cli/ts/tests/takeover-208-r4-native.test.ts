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
