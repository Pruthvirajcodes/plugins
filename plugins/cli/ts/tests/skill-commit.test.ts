import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import "./libc-loaded.ts";
import { flock } from "../src/libc.ts";
import { commitPack, recoverAside } from "../src/skill-commit.ts";

const DIRS = [".claude/skills"];

function home(): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ardia-skill-commit-")));
  fs.mkdirSync(path.join(root, ".claude", "skills"), { recursive: true });
  return root;
}

test("publishing swaps the new pack into place in one step and leaves nothing beside it", () => {
  const root = home();
  const parent = path.join(root, ".claude", "skills");
  const folder = path.join(parent, "ardia");
  commitPack(folder, DIRS, [], [["SKILL.md", Buffer.from("one\n")]], ".ardia.json", Buffer.from("{}\n"));
  fs.writeFileSync(path.join(folder, "notes.txt"), "kept\n");
  commitPack(folder, DIRS, ["SKILL.md"], [["SKILL.md", Buffer.from("two\n")]], ".ardia.json", Buffer.from("{}\n"));
  expect(fs.readFileSync(path.join(folder, "SKILL.md"), "utf8")).toBe("two\n");
  expect(fs.readFileSync(path.join(folder, "notes.txt"), "utf8")).toBe("kept\n");
  expect(fs.readdirSync(parent)).toEqual(["ardia"]);
  fs.rmSync(root, { recursive: true, force: true });
});

test("a run that died with the old pack set aside is restored or finished by the next one", () => {
  const root = home();
  const parent = path.join(root, ".claude", "skills");
  const folder = path.join(parent, "ardia");
  fs.mkdirSync(path.join(parent, ".ardia.old"));
  fs.writeFileSync(path.join(parent, ".ardia.old", "SKILL.md"), "old\n");
  recoverAside(parent, "ardia");
  expect(fs.readFileSync(path.join(folder, "SKILL.md"), "utf8")).toBe("old\n");
  expect(fs.readdirSync(parent)).toEqual(["ardia"]);
  fs.mkdirSync(path.join(parent, ".ardia.old"));
  fs.writeFileSync(path.join(parent, ".ardia.old", "SKILL.md"), "older\n");
  commitPack(folder, DIRS, ["SKILL.md"], [["SKILL.md", Buffer.from("new\n")]], ".ardia.json", Buffer.from("{}\n"));
  expect(fs.readFileSync(path.join(folder, "SKILL.md"), "utf8")).toBe("new\n");
  expect(fs.readdirSync(parent)).toEqual(["ardia"]);
  fs.rmSync(root, { recursive: true, force: true });
});

test("recovery and publication wait for the per-destination lock so an in-flight fallback swap is never disturbed", async () => {
  const root = home();
  const parent = path.join(root, ".claude", "skills");
  const folder = path.join(parent, "ardia");
  const aside = path.join(parent, ".ardia.old");
  const stage = path.join(parent, ".ardia.stage-sim");
  fs.mkdirSync(aside);
  fs.writeFileSync(path.join(aside, "SKILL.md"), "old\n");
  fs.mkdirSync(stage);
  fs.writeFileSync(path.join(stage, "SKILL.md"), "in-flight\n");
  const lockFd = fs.openSync(parent, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  expect(flock(lockFd, true, false)).toBe(true);
  try {
    const commitModule = path.resolve(import.meta.dir, "..", "src", "skill-commit.ts");
    const libcModule = path.resolve(import.meta.dir, "..", "src", "libc.ts");
    const libcPath = path.resolve(import.meta.dir, "..", "dist", "ardia-libc.so");
    const child = spawn(
      process.execPath,
      [
        "-e",
        `import { loadLibc } from ${JSON.stringify(libcModule)}; import { recoverAside } from ${JSON.stringify(commitModule)}; loadLibc(${JSON.stringify(libcPath)}); recoverAside(${JSON.stringify(parent)}, "ardia");`,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let exited = false;
    const done = new Promise<number | null>((resolve) => {
      child.once("exit", (code) => {
        exited = true;
        resolve(code);
      });
    });
    await Bun.sleep(250);
    expect(exited).toBe(false);
    expect(fs.existsSync(aside)).toBe(true);
    expect(fs.existsSync(folder)).toBe(false);
    fs.renameSync(stage, folder);
    fs.rmSync(aside, { recursive: true, force: true });
    fs.closeSync(lockFd);
    expect(await done).toBe(0);
    expect(fs.readFileSync(path.join(folder, "SKILL.md"), "utf8")).toBe("in-flight\n");
    expect(fs.readdirSync(parent)).toEqual(["ardia"]);
  } finally {
    try {
      fs.closeSync(lockFd);
    } catch {}
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("concurrent commitPack processes serialize cleanly when directory swap is unsupported", async () => {
  const root = home();
  const parent = path.join(root, ".claude", "skills");
  const folder = path.join(parent, "ardia");
  commitPack(folder, DIRS, [], [["SKILL.md", Buffer.from("seed\n")]], ".ardia.json", Buffer.from("{}\n"));
  fs.writeFileSync(path.join(folder, "notes.txt"), "kept\n");
  try {
    const commitModule = path.resolve(import.meta.dir, "..", "src", "skill-commit.ts");
    const libcModule = path.resolve(import.meta.dir, "..", "src", "libc.ts");
    const libcPath = path.resolve(import.meta.dir, "..", "dist", "ardia-libc.so");
    const worker = (label: string) =>
      new Promise<{ code: number | null; stderr: string }>((resolve) => {
        const child = spawn(
          process.execPath,
          [
            "-e",
            `import { loadLibc } from ${JSON.stringify(libcModule)};
import { commitPack, swapOp } from ${JSON.stringify(commitModule)};
loadLibc(${JSON.stringify(libcPath)});
swapOp.run = () => { const err = new Error("ENOTSUP"); (err as NodeJS.ErrnoException).code = "ENOTSUP"; throw err; };
for (let i = 0; i < 15; i += 1) {
  commitPack(${JSON.stringify(folder)}, ${JSON.stringify(DIRS)}, ["SKILL.md"], [["SKILL.md", Buffer.from(${JSON.stringify(label)} + "-" + i + "\\n")]], ".ardia.json", Buffer.from("{}\\n"));
}`,
          ],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        let stderr = "";
        child.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
        });
        child.once("exit", (code) => resolve({ code, stderr }));
      });
    const [a, b] = await Promise.all([worker("worker-a"), worker("worker-b")]);
    expect(a.code, a.stderr).toBe(0);
    expect(b.code, b.stderr).toBe(0);
    expect(fs.readFileSync(path.join(folder, "notes.txt"), "utf8")).toBe("kept\n");
    expect(fs.readFileSync(path.join(folder, "SKILL.md"), "utf8")).toMatch(/^worker-[ab]-\d+\n$/u);
    expect(fs.readdirSync(parent)).toEqual(["ardia"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
