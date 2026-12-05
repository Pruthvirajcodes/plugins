import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const TS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function sources(dir: string): string[] {
  const found: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules") found.push(...sources(full));
    } else if (/\.(ts|mts|cts|js|mjs|cjs)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
      found.push(full);
    }
  }
  return found;
}

function propertyNamed(name: ts.PropertyName, wanted: string): boolean {
  return (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) && name.text === wanted;
}

function isPipe(node: ts.Expression): boolean {
  let inner: ts.Expression = node;
  while (ts.isParenthesizedExpression(inner) || ts.isAsExpression(inner) || ts.isSatisfiesExpression(inner)) inner = inner.expression;
  return (ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner)) && inner.text === "pipe";
}

function isStdioAccess(node: ts.Expression): boolean {
  if (ts.isPropertyAccessExpression(node)) return node.name.text === "stdio";
  if (ts.isElementAccessExpression(node)) {
    const key = node.argumentExpression;
    return (ts.isStringLiteral(key) || ts.isNoSubstitutionTemplateLiteral(key)) && key.text === "stdio";
  }
  return false;
}

function arraysIn(node: ts.Node, into: ts.ArrayLiteralExpression[]): void {
  if (ts.isArrayLiteralExpression(node)) {
    into.push(node);
    return;
  }
  if (ts.isFunctionLike(node)) return;
  ts.forEachChild(node, (child) => arraysIn(child, into));
}

function extraPipeUses(fileName: string, text: string): string[] {
  const kind = /\.[cm]?js$/.test(fileName) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  const file = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, kind);
  const found: string[] = [];
  const where = (node: ts.Node) => `${fileName}:${file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1}: ${node.getText(file)}`;
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAssignment(node) && propertyNamed(node.name, "stdio")) {
      const arrays: ts.ArrayLiteralExpression[] = [];
      arraysIn(node.initializer, arrays);
      for (const array of arrays) {
        if (array.elements.some((element, index) => index > 2 && isPipe(element))) found.push(where(array));
      }
    }
    if (ts.isElementAccessExpression(node) && isStdioAccess(node.expression)) {
      const index = node.argumentExpression;
      const numbered = ts.isNumericLiteral(index) || ((ts.isStringLiteral(index) || ts.isNoSubstitutionTemplateLiteral(index)) && /^\d+$/.test(index.text));
      if (numbered && Number(index.text) > 2) found.push(where(node));
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

describe("the extra child pipe check", () => {
  const caught: [string, string][] = [
    ["a flat stdio array", 'spawn(p, a, { stdio: ["pipe", log, log, "pipe"] });'],
    ["a stdio array with nested expressions", 'spawn(p, a, { stdio: ["pipe", logs[0], logs[1], "pipe"] });'],
    ["either branch of a conditional stdio", 'spawn(p, a, { stdio: ready ? ["pipe", log, log, "pipe"] : ["pipe", log, log], detached: true });'],
    ["a quoted stdio key", 'spawn(p, a, { "stdio": ["ignore", "ignore", "ignore", ("pipe" as const)] });'],
    ["child.stdio[3]", "const ready = child.stdio[3];"],
    ["optional chaining", 'child.stdio?.[3]?.once("data", done);'],
    ["bracket access", 'const ready = child["stdio"][4];'],
    ["a quoted index", 'const ready = child.stdio["3"];'],
    ["a quoted index after bracket access", "const ready = child[\"stdio\"][`5`];"],
  ];
  for (const [label, source] of caught) {
    test(`catches ${label}`, () => {
      expect(extraPipeUses("case.ts", source).length).toBe(1);
    });
  }

  const allowed: [string, string][] = [
    ["an unrelated four-element array of pipe strings", 'const modes = ["pipe", "pipe", "pipe", "pipe"];'],
    ["three pipes", 'spawn(p, a, { stdio: ["pipe", "pipe", "pipe"] });'],
    ["descriptors and ignore past stdio 2", 'spawn(p, a, { stdio: ["ignore", "pipe", "pipe", "ignore", reader] });'],
    ["stdio 2", "const err = child.stdio[2];"],
    ["quoted stdio 2", 'const err = child.stdio["2"];'],
    ["a named property", 'const size = child.stdio["length"];'],
    ["a pipe past stdio 2 outside a stdio option", 'const options = { order: ["a", "b", "c", "pipe"] };'],
  ];
  for (const [label, source] of allowed) {
    test(`allows ${label}`, () => {
      expect(extraPipeUses("case.ts", source)).toEqual([]);
    });
  }
});

test("no node:child_process spawn asks for a pipe past stdio 2, whose descriptor Bun 1.3 closes twice", () => {
  const offenders: string[] = [];
  for (const file of [...sources(path.join(TS_DIR, "src")), ...sources(path.join(TS_DIR, "tests"))]) {
    offenders.push(...extraPipeUses(path.relative(TS_DIR, file), fs.readFileSync(file, "utf8")));
  }
  expect(offenders).toEqual([]);
});
