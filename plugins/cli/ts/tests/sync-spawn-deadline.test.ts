import fs from "node:fs";
import path from "node:path";
import { expect, test } from "bun:test";

const TESTS = import.meta.dirname;
const SYNC_SPAWN = /\b(execFileSync|execSync|spawnSync)\(/g;
const QUOTES = new Set(['"', "'", "`"]);
const TIMEOUT_OPTION = /\btimeout\s*:/;
const KEY_BEFORE = /[{,]\s*["'`]$/;
const KEY_AFTER = /^\s*:/;
const COMMENT_END: Record<string, string> = { "*": "*/", "/": "\n" };

function sources(folder: string): string[] {
  return fs.readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(folder, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sources(full);
    return entry.name.endsWith(".ts") ? [full] : [];
  });
}

function topLevelOptions(source: string, open: number): string {
  let parens = 1;
  let brackets = 0;
  let braces = 0;
  let quote: string | null = null;
  let quoted = "";
  let before = "";
  let options = "";
  const inOptions = () => parens === 1 && brackets === 0 && braces === 1;
  for (let at = open; at < source.length && parens > 0; at += 1) {
    const char = source[at] as string;
    if (quote !== null) {
      if (char === "\\") at += 1;
      else if (char === quote) {
        quote = null;
        if (inOptions() && KEY_BEFORE.test(before) && KEY_AFTER.test(source.slice(at + 1))) options += quoted;
      } else quoted += char;
      continue;
    }
    const comment = char === "/" ? COMMENT_END[source[at + 1] ?? ""] : undefined;
    if (comment !== undefined) {
      const end = source.indexOf(comment, at + 2);
      at = end < 0 ? source.length : end + comment.length - 1;
      continue;
    }
    const wasInOptions = inOptions();
    if (QUOTES.has(char)) {
      quote = char;
      quoted = "";
    } else if (char === "(") parens += 1;
    else if (char === ")") parens -= 1;
    else if (char === "[") brackets += 1;
    else if (char === "]") brackets -= 1;
    else if (char === "{") braces += 1;
    else if (char === "}") braces -= 1;
    before += char;
    if (wasInOptions && inOptions()) options += char;
  }
  return options;
}

export function withoutDeadline(source: string): number[] {
  const lines: number[] = [];
  for (const match of source.matchAll(SYNC_SPAWN)) {
    const open = (match.index as number) + match[0].length;
    if (!TIMEOUT_OPTION.test(topLevelOptions(source, open))) lines.push(source.slice(0, match.index).split("\n").length);
  }
  return lines;
}

test("every child a test waits on synchronously has a deadline", () => {
  const found = sources(TESTS).flatMap((file) => withoutDeadline(fs.readFileSync(file, "utf8")).map((line) => `${path.relative(TESTS, file)}:${line}`));
  expect(found, "a synchronous spawn blocks the worker, so Bun's test timeout can't fire while it waits: give each one a timeout").toEqual([]);
});

test("the deadline check reads the whole call, nested and multi-line", () => {
  const call = (name: string, rest: string) => `${name}(${rest}`;
  expect(withoutDeadline(call("spawnSync", '"tar", ["-c", name(a)], { timeout: 5 });'))).toEqual([]);
  expect(withoutDeadline(call("execFileSync", '"tar", [\n  "-c",\n], {\n  timeout: 5,\n});'))).toEqual([]);
  expect(withoutDeadline(`const a = 1;\n${call("execFileSync", '"ps", [")"]);')}\nconst timeout = 2;`)).toEqual([2]);
  expect(withoutDeadline(call("Bun.spawnSync", '["mkfifo", fifo]).exitCode'))).toEqual([1]);
  expect(withoutDeadline(call("spawnSync", '"echo", ["timeout"]);'))).toEqual([1]);
  expect(withoutDeadline(call("spawnSync", '"echo", ["timeout: 5"], { encoding: "utf8" });'))).toEqual([1]);
  expect(withoutDeadline(call("spawnSync", '"echo", ["timeout"], { timeout: 5 });'))).toEqual([]);
  expect(withoutDeadline(call("spawnSync", '"echo", [], { "timeout": 5 });'))).toEqual([]);
  expect(withoutDeadline(call("spawnSync", '"echo", [], { encoding: "utf8", \'timeout\': 5 });'))).toEqual([]);
  expect(withoutDeadline(call("spawnSync", '"echo", [ok ? "timeout" : "x"]);'))).toEqual([1]);
  expect(withoutDeadline(call("spawnSync", '"echo", [], { env: { timeout: "5" } });'))).toEqual([1]);
  expect(withoutDeadline(call("spawnSync", '"echo", [{ timeout: 5 }]);'))).toEqual([1]);
  expect(withoutDeadline(call("spawnSync", '"echo", [], { env: { A: "1" }, stdio: ["ignore", "pipe"], timeout: 5 });'))).toEqual([]);
  expect(withoutDeadline(call("Bun.spawnSync", '{ cmd: ["echo"], timeout: 5 });'))).toEqual([]);
  expect(withoutDeadline(call("spawnSync", '"echo", [], { /* timeout: 5, */ stdio: "pipe" });'))).toEqual([1]);
  expect(withoutDeadline(call("spawnSync", '"echo", [], {\n  // timeout: 5,\n  stdio: "pipe",\n});'))).toEqual([1]);
  expect(withoutDeadline(call("spawnSync", '"echo", [], { /* five seconds */ timeout: 5 });'))).toEqual([]);
});
