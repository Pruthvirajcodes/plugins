import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SELF = fileURLToPath(import.meta.url);

function sources(dir: string): string[] {
  const found: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules" && entry.name !== "fixtures") found.push(...sources(full));
    } else if (/\.(ts|mts|js|mjs)$/.test(entry.name) && full !== SELF) {
      found.push(full);
    }
  }
  return found;
}

test("no node:child_process spawn asks for a pipe past stdio 2, whose descriptor Bun 1.3 closes twice", () => {
  const offenders: string[] = [];
  for (const file of [...sources(path.join(TS_DIR, "src")), ...sources(path.join(TS_DIR, "tests"))]) {
    const text = fs.readFileSync(file, "utf8");
    const where = path.relative(TS_DIR, file);
    for (const match of text.matchAll(/\[([^[\]]*)\]/g)) {
      const slots = (match[1] as string).split(",").map((slot) => slot.trim()).filter((slot) => slot !== "");
      if (slots.slice(3).some((slot) => slot === '"pipe"' || slot === "'pipe'")) offenders.push(`${where}: [${match[1]}]`);
    }
    for (const match of text.matchAll(/\.stdio\[\s*([3-9]|\d{2,})\s*\]/g)) offenders.push(`${where}: ${match[0]}`);
  }
  expect(offenders).toEqual([]);
});
