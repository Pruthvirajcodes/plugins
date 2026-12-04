import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { cleanMetrics } from "../src/browse/answer.ts";
import { clean } from "../src/browse/metrics.ts";
import { isMetricFlag } from "../src/command-metrics.ts";

const SRC = path.join(import.meta.dir, "..", "src");
const FROM_METRICS = /import\s*\{[^}]*\bflag\b[^}]*\}\s*from\s*"[./]*\/?(?:browse\/)?metrics\.ts"/u;

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? sources(full) : full.endsWith(".ts") ? [full] : [];
  });
}

function flagsRaised(): Map<string, string> {
  const raised = new Map<string, string>();
  for (const file of sources(SRC)) {
    const text = readFileSync(file, "utf8");
    if (!FROM_METRICS.test(text)) continue;
    for (const found of text.matchAll(/\bflag\("([a-z0-9_]+)"/gu)) raised.set(found[1] as string, path.relative(SRC, file));
  }
  return raised;
}

describe("every metric flag the CLI raises is reported", () => {
  const raised = flagsRaised();

  test("the scan finds the flags it should", () => {
    expect(raised.size).toBeGreaterThan(100);
    expect(raised.has("fill_trimmed_autofill")).toBe(true);
    expect(raised.has("dialog_enable_blocked")).toBe(true);
  });

  test("the daemon keeps each one in its answer", () => {
    const dropped = [...raised].filter(([name]) => clean(new Map([[name, true]])).get(name) !== true);
    expect(dropped).toEqual([]);
  });

  test("the client keeps each one from the answer", () => {
    const dropped = [...raised].filter(([name]) => cleanMetrics(new Map([[name, true]])).get(name) !== true);
    expect(dropped).toEqual([]);
  });

  test("telemetry accepts each one", () => {
    const dropped = [...raised].filter(([name]) => !isMetricFlag(name));
    expect(dropped).toEqual([]);
  });
});
