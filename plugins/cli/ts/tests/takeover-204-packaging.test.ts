import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TS = path.resolve(import.meta.dir, "..");
const CLI = path.resolve(TS, "..");
const REPO = path.resolve(CLI, "..", "..");
const RELEASE = path.join(REPO, ".github", "workflows", "cli-release.yml");
const HOST_PLATFORM = process.platform === "darwin" && process.arch === "arm64" ? "macos-arm64" : process.platform === "linux" && process.arch === "x64" ? "linux-x64" : null;
const VERSION = "7.7.7";
const BUILD = `${VERSION}+0123456789ab`;
const OTHER_BUILD = `${VERSION}+ba9876543210`;

function scratch(): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ardia-pkg-204-")));
}

function compiler(): string[] | null {
  if (process.platform === "darwin") return spawnSync("xcrun", ["--find", "clang"], { stdio: "ignore", timeout: 30_000 }).status === 0 ? ["xcrun", "clang"] : null;
  return spawnSync("/bin/sh", ["-c", "command -v cc"], { stdio: "ignore", timeout: 20_000 }).status === 0 ? ["cc", "-D_GNU_SOURCE", "-pthread"] : null;
}

function fakeProgram(file: string, says: string, build: string): void {
  fs.writeFileSync(file, `#!/bin/sh\necho '${says}'\n: ${build}\n`, { mode: 0o755 });
}

function fakeFolder(root: string, launcherBuild: string, coreBuild: string | null, pluginVersion = VERSION): string {
  const folder = path.join(root, "cli");
  fs.mkdirSync(path.join(folder, "bin"), { recursive: true });
  fs.mkdirSync(path.join(folder, "libexec"), { recursive: true });
  fakeProgram(path.join(folder, "bin", "ardia"), `ardia ${VERSION}`, launcherBuild);
  if (coreBuild !== null) fakeProgram(path.join(folder, "bin", "ardia-core"), `ardia ${VERSION}`, coreBuild);
  fs.writeFileSync(path.join(folder, "bin", "ardia-libc.so"), "addon");
  fakeProgram(path.join(folder, "libexec", "esbuild"), "0.28.2", "");
  fs.writeFileSync(path.join(folder, "plugin.json"), `{\n  "name": "cli",\n  "version": "${pluginVersion}"\n}\n`);
  return folder;
}

function run(argv: string[], env: Record<string, string> = {}, cwd = CLI) {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !["ARDIA_SIGN_CMD", "ARDIA_SIGNED_FROM", "ARDIA_BUN_ONLY"].includes(name))) as Record<string, string>;
  return spawnSync(argv[0] as string, argv.slice(1), { cwd, env: { ...clean, ...env }, encoding: "utf8", timeout: 600_000 });
}

describe("ardia and ardia-core must come from one build", () => {
  const cc = compiler();
  test.skipIf(cc === null)("the native launcher's --version refuses an ardia-core from another build", () => {
    const dir = scratch();
    try {
      const launcher = path.join(dir, "ardia");
      const sources = fs.readdirSync(path.join(TS, "native", "thin")).filter((name) => name.endsWith(".c")).map((name) => path.join(TS, "native", "thin", name));
      const built = spawnSync((cc as string[])[0] as string, [...(cc as string[]).slice(1), "-std=c11", "-Wall", "-Wextra", "-Werror", "-O1", `-DARDIA_CLI_VERSION="${VERSION}"`, `-DARDIA_CLI_BUILD="${BUILD}"`, "-o", launcher, ...sources, ...(process.platform === "linux" ? ["-lm"] : [])], { encoding: "utf8", timeout: 300_000 });
      expect(built.status, built.stderr).toBe(0);
      fs.writeFileSync(path.join(dir, "ardia-libc.so"), "addon");
      fakeProgram(path.join(dir, "ardia-core"), `ardia ${VERSION}`, OTHER_BUILD);
      const refused = spawnSync(launcher, ["--version"], { encoding: "utf8", timeout: 30_000 });
      expect(refused.status).toBe(1);
      expect(refused.stdout).toBe("");
      expect(refused.stderr).toBe(`ardia: bin/ardia-core isn't from the same build as bin/ardia (${BUILD}); reinstall ardia\n`);
      fakeProgram(path.join(dir, "ardia-core"), `ardia ${VERSION}`, BUILD);
      const accepted = spawnSync(launcher, ["--version"], { encoding: "utf8", timeout: 30_000 });
      expect([accepted.status, accepted.stdout]).toEqual([0, `ardia ${VERSION}\n`]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(HOST_PLATFORM === null)("scripts/build.sh --from refuses a folder whose ardia and ardia-core are from different builds", () => {
    const dir = scratch();
    try {
      const mixed = fakeFolder(path.join(dir, "mixed"), BUILD, OTHER_BUILD);
      const refused = run(["sh", path.join(CLI, "scripts", "build.sh"), VERSION, path.join(dir, "out-mixed"), "--from", mixed]);
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain("are from different builds");
      expect(refused.stderr).toContain(`ardia: ${BUILD}`);
      expect(refused.stderr).toContain(`ardia-core: ${OTHER_BUILD}`);
      const one = fakeFolder(path.join(dir, "one"), BUILD, BUILD);
      const packed = run(["sh", path.join(CLI, "scripts", "build.sh"), VERSION, path.join(dir, "out-one"), "--from", one]);
      expect(packed.status, packed.stderr).toBe(0);
      expect(fs.existsSync(path.join(dir, "out-one", `ardia-cli-${VERSION}-${HOST_PLATFORM}.tar.gz`))).toBe(true);
      const bunOnly = fakeFolder(path.join(dir, "bun-only"), BUILD, null);
      expect(run(["sh", path.join(CLI, "scripts", "build.sh"), VERSION, path.join(dir, "out-bun-only"), "--from", bunOnly]).status).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("plugins/cli/build.sh packs a signed folder that sits in its own output folder", () => {
  test.skipIf(HOST_PLATFORM === null)("ARDIA_SIGNED_FROM=<out>/cli keeps the signed folder and packs it", () => {
    const dir = scratch();
    try {
      const out = path.join(dir, "out");
      const signed = fakeFolder(out, BUILD, BUILD);
      const before = fs.readFileSync(path.join(signed, "bin", "ardia"), "utf8");
      const packed = run(["sh", path.join(CLI, "build.sh"), out], { ARDIA_PLUGIN_VERSION: VERSION, ARDIA_SIGNED_FROM: signed });
      expect(packed.status, packed.stderr).toBe(0);
      for (const name of [`ardia-cli-${VERSION}-${HOST_PLATFORM}.tar.gz`, `cli-plugin-${VERSION}-${HOST_PLATFORM}.tar.gz`]) {
        expect(fs.existsSync(path.join(out, name))).toBe(true);
        expect(fs.existsSync(path.join(out, `${name}.sha256`))).toBe(true);
      }
      expect(fs.readFileSync(path.join(out, "cli", "bin", "ardia"), "utf8")).toBe(before);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("plugins/cli/build.sh packs a folder signed elsewhere", () => {
  test.skipIf(HOST_PLATFORM === null)("ARDIA_SIGNED_FROM packs both tarballs from the folder and checks it first", () => {
    const dir = scratch();
    try {
      const signed = fakeFolder(path.join(dir, "signed"), BUILD, BUILD);
      const out = path.join(dir, "out");
      const packed = run(["sh", path.join(CLI, "build.sh"), out], { ARDIA_PLUGIN_VERSION: VERSION, ARDIA_SIGNED_FROM: signed });
      expect(packed.status, packed.stderr).toBe(0);
      for (const name of [`ardia-cli-${VERSION}-${HOST_PLATFORM}.tar.gz`, `cli-plugin-${VERSION}-${HOST_PLATFORM}.tar.gz`]) {
        expect(fs.existsSync(path.join(out, name))).toBe(true);
        expect(fs.existsSync(path.join(out, `${name}.sha256`))).toBe(true);
      }
      expect(fs.readFileSync(path.join(out, "cli", "bin", "ardia"), "utf8")).toBe(fs.readFileSync(path.join(signed, "bin", "ardia"), "utf8"));

      const cases: [string, Record<string, string>, string, number][] = [
        ["mixed builds", { ARDIA_SIGNED_FROM: fakeFolder(path.join(dir, "mixed"), BUILD, OTHER_BUILD) }, "are from different builds", 1],
        ["another version", { ARDIA_SIGNED_FROM: fakeFolder(path.join(dir, "old"), BUILD, BUILD, "7.7.6") }, "doesn't carry 7.7.7", 1],
        ["signing again", { ARDIA_SIGNED_FROM: signed, ARDIA_SIGN_CMD: "true" }, "ARDIA_SIGN_CMD can't be set with it", 64],
      ];
      for (const [label, env, words, status] of cases) {
        const refusedOut = path.join(dir, `out-${label.replace(/ /gu, "-")}`);
        const refused = run(["sh", path.join(CLI, "build.sh"), refusedOut], { ARDIA_PLUGIN_VERSION: VERSION, ...env });
        expect([label, refused.status]).toEqual([label, status]);
        expect(refused.stderr).toContain(words);
        expect(fs.readdirSync(refusedOut).filter((entry) => entry.endsWith(".tar.gz"))).toEqual([]);
      }

      const linked = fakeFolder(path.join(dir, "linked"), BUILD, BUILD);
      fs.symlinkSync("ardia", path.join(linked, "bin", "alias"));
      const refusedLink = run(["sh", path.join(CLI, "build.sh"), path.join(dir, "out-linked")], { ARDIA_PLUGIN_VERSION: VERSION, ARDIA_SIGNED_FROM: linked });
      expect(refusedLink.status).toBe(1);
      expect(refusedLink.stderr).toContain("has links");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a Bun-only package", () => {
  const pinned = spawnSync("bun", ["--version"], { encoding: "utf8", timeout: 30_000 }).stdout?.trim() === "1.3.14";
  test.skipIf(!pinned || compiler() === null)(
    "--bun-only builds the Bun executable as ardia, with no launcher and no ardia-core, and it runs",
    () => {
      const dir = scratch();
      try {
        const out = path.join(dir, "bin", "ardia");
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(path.join(dir, "bin", "ardia-core"), "stale");
        const built = run(["sh", path.join(TS, "scripts", "build.sh"), "--version", VERSION, "--bun-only", "--out", out], {}, TS);
        expect(built.status, built.stderr).toBe(0);
        expect(fs.existsSync(path.join(dir, "bin", "ardia-core"))).toBe(false);
        expect(fs.existsSync(path.join(dir, "bin", "ardia-libc.so"))).toBe(true);
        const version = spawnSync(out, ["--version"], { encoding: "utf8", timeout: 60_000 });
        expect([version.status, version.stdout]).toEqual([0, `ardia ${VERSION}\n`]);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
    600_000,
  );

  test("the build names --bun-only when the native launcher doesn't compile", () => {
    const script = fs.readFileSync(path.join(TS, "scripts", "build.sh"), "utf8");
    expect(script).toContain("didn't compile, so nothing was packaged; fix it, or build with --bun-only (ARDIA_BUN_ONLY=1)");
  });
});

describe("the release workflow keeps signing secrets away from the build", () => {
  const release = fs.readFileSync(RELEASE, "utf8");
  const jobs = new Map<string, string>();
  for (const block of (release.split("\njobs:\n")[1] ?? "").split(/\n(?= {2}[a-z][a-z-]*:\n)/u)) {
    const name = /^ {2}([a-z][a-z-]*):\n/u.exec(block)?.[1];
    if (name) jobs.set(name, block);
  }

  test("only the signing job sees secrets, and only on its signing step", () => {
    for (const [name, job] of jobs) {
      if (name !== "sign-macos") expect([name, job.includes("secrets.")]).toEqual([name, false]);
    }
    const sign = jobs.get("sign-macos") ?? "";
    expect(sign).toContain("environment: cli-release");
    const steps = sign.split(/\n {6}- /u);
    const withSecrets = steps.filter((step) => step.includes("secrets."));
    expect(withSecrets.length).toBe(1);
    expect(withSecrets[0]).toContain('run: .github/release/sign-macos.sh "$RUNNER_TEMP/signing/cli"');
  });

  test("the signing job installs no runtime and runs no build, and checks the tarball digest before unpacking", () => {
    const sign = jobs.get("sign-macos") ?? "";
    for (const forbidden of ["setup-bun", "setup-node", "build.sh", "npm ", "bun ", "check-build.sh", "--check", "/bin/ardia"]) {
      expect([forbidden, sign.includes(forbidden)]).toEqual([forbidden, false]);
    }
    expect(sign).toContain("needs.build-macos.outputs.plugin_sha256");
    expect(sign.indexOf("EXPECTED_SHA256")).toBeLessThan(sign.indexOf("tar -xzf"));
    expect(jobs.get("build-macos") ?? "").toContain("plugin_sha256=");
  });

  test("the signed folder is packed and checked without secrets, and publishing needs it with no unsigned fallback", () => {
    const pack = jobs.get("package-macos") ?? "";
    expect(pack).toContain("needs.sign-macos.outputs.signed_sha256");
    expect(pack).toContain("ARDIA_SIGNED_FROM=");
    expect(pack).toContain(".github/release/sign-macos.sh --check");
    expect(pack).not.toContain("environment:");
    const publish = jobs.get("publish") ?? "";
    expect(publish).toContain("needs.package-macos.result == 'success'");
    expect(publish).toContain("name: cli-macos-arm64-signed\n");
    expect(publish).not.toContain("name: cli-macos-arm64\n");
    expect(release).not.toContain("unsigned build");
    expect(release).not.toContain("ships unsigned");
  });
});
