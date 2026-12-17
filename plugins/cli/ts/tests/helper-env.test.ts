import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import "./libc-loaded.ts";
import { closeEncoder, spawnEncoder } from "../src/browse/capture/record.ts";
import * as pdftext from "../src/browse/read/pdftext.ts";
import { resolveSpec, tools as providerTools } from "../src/browse/auth/providers.ts";
import { sessionTools, worktreeRoot } from "../src/browse/session.ts";
import { helperEnv } from "../src/proc/group.ts";

const dirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function writeStub(dir: string, name: string, body: string): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return file;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("automatic helpers receive a narrow environment allowlist", () => {
  test("ffmpeg encoder receives allowed vars without leaking caller secrets", async () => {
    const dir = tempDir("ardia-env-ffmpeg-");
    const dump = path.join(dir, "env.txt");
    const fake = writeStub(dir, "ffmpeg", `env > ${JSON.stringify(dump)}\nexit 0`);
    const prevSecret = process.env["AWS_SECRET_ACCESS_KEY"];
    const prevCustom = process.env["ARDIA_TEST_SECRET"];
    const prevLc = process.env["LC_CTYPE"];
    process.env["AWS_SECRET_ACCESS_KEY"] = "super-secret-aws-key";
    process.env["ARDIA_TEST_SECRET"] = "do-not-leak";
    process.env["LC_CTYPE"] = "C.UTF-8";
    try {
      const encoder = await spawnEncoder(fake, path.join(dir, "out.webm"));
      await closeEncoder(encoder);
      const seen = fs.readFileSync(dump, "utf8");
      expect(seen).not.toContain("AWS_SECRET_ACCESS_KEY=");
      expect(seen).not.toContain("super-secret-aws-key");
      expect(seen).not.toContain("ARDIA_TEST_SECRET=");
      expect(seen).toContain("PATH=");
      expect(seen).toContain("HOME=");
      expect(seen).toContain("LC_CTYPE=C.UTF-8");
    } finally {
      if (prevSecret === undefined) delete process.env["AWS_SECRET_ACCESS_KEY"];
      else process.env["AWS_SECRET_ACCESS_KEY"] = prevSecret;
      if (prevCustom === undefined) delete process.env["ARDIA_TEST_SECRET"];
      else process.env["ARDIA_TEST_SECRET"] = prevCustom;
      if (prevLc === undefined) delete process.env["LC_CTYPE"];
      else process.env["LC_CTYPE"] = prevLc;
    }
  });

  test("osascript PDF reader receives allowed vars without leaking caller secrets", async () => {
    const dir = tempDir("ardia-env-osa-");
    const dump = path.join(dir, "env.txt");
    const fake = writeStub(dir, "osascript", `env > ${JSON.stringify(dump)}\nprintf 'hello pdf\\n'`);
    const savedTool = pdftext.tools.osascript;
    const prevSecret = process.env["AWS_SECRET_ACCESS_KEY"];
    const prevCustom = process.env["ARDIA_TEST_SECRET"];
    process.env["AWS_SECRET_ACCESS_KEY"] = "super-secret-aws-key";
    process.env["ARDIA_TEST_SECRET"] = "do-not-leak";
    pdftext.tools.osascript = fake;
    try {
      const out = await pdftext.textFromBytes(Buffer.from("%PDF-1.4\n"));
      expect(out).toContain("hello pdf");
      const seen = fs.readFileSync(dump, "utf8");
      expect(seen).not.toContain("AWS_SECRET_ACCESS_KEY=");
      expect(seen).not.toContain("super-secret-aws-key");
      expect(seen).not.toContain("ARDIA_TEST_SECRET=");
      expect(seen).toContain("PATH=");
      expect(seen).toContain("HOME=");
    } finally {
      pdftext.tools.osascript = savedTool;
      if (prevSecret === undefined) delete process.env["AWS_SECRET_ACCESS_KEY"];
      else process.env["AWS_SECRET_ACCESS_KEY"] = prevSecret;
      if (prevCustom === undefined) delete process.env["ARDIA_TEST_SECRET"];
      else process.env["ARDIA_TEST_SECRET"] = prevCustom;
    }
  });

  test("git ls-remote receives proxy/TLS and base vars without leaking caller secrets", async () => {
    const dir = tempDir("ardia-env-git-remote-");
    const dump = path.join(dir, "env.txt");
    const sha = "0123456789abcdef0123456789abcdef01234567";
    const fake = writeStub(dir, "git", `env > ${JSON.stringify(dump)}\nprintf '%s\\tHEAD\\n' ${sha}`);
    const savedGit = providerTools.git;
    const prevSecret = process.env["AWS_SECRET_ACCESS_KEY"];
    const prevProxy = process.env["HTTPS_PROXY"];
    process.env["AWS_SECRET_ACCESS_KEY"] = "super-secret-aws-key";
    process.env["HTTPS_PROXY"] = "http://127.0.0.1:8080";
    providerTools.git = fake;
    try {
      const [spec] = await resolveSpec("own/repo#main");
      expect(spec).toBe(`github:own/repo#${sha}`);
      const seen = fs.readFileSync(dump, "utf8");
      expect(seen).not.toContain("AWS_SECRET_ACCESS_KEY=");
      expect(seen).not.toContain("super-secret-aws-key");
      expect(seen).toContain("PATH=");
      expect(seen).toContain("HTTPS_PROXY=http://127.0.0.1:8080");
      expect(seen).toContain("GIT_TERMINAL_PROMPT=0");
    } finally {
      providerTools.git = savedGit;
      if (prevSecret === undefined) delete process.env["AWS_SECRET_ACCESS_KEY"];
      else process.env["AWS_SECRET_ACCESS_KEY"] = prevSecret;
      if (prevProxy === undefined) delete process.env["HTTPS_PROXY"];
      else process.env["HTTPS_PROXY"] = prevProxy;
    }
  });

  test("worktreeRoot git rev-parse receives git config vars without leaking caller secrets", () => {
    const dir = tempDir("ardia-env-git-wt-");
    const dump = path.join(dir, "env.txt");
    const fakeGit = writeStub(dir, "git", `env > ${JSON.stringify(dump)}\nprintf '%s\\n' ${JSON.stringify(dir)}`);
    const savedGit = sessionTools.git;
    const prevSecret = process.env["AWS_SECRET_ACCESS_KEY"];
    const prevNoSys = process.env["GIT_CONFIG_NOSYSTEM"];
    sessionTools.git = fakeGit;
    process.env["AWS_SECRET_ACCESS_KEY"] = "super-secret-aws-key";
    process.env["GIT_CONFIG_NOSYSTEM"] = "1";
    try {
      const root = worktreeRoot(dir);
      expect(root).toBe(fs.realpathSync(dir));
      const seen = fs.readFileSync(dump, "utf8");
      expect(seen).not.toContain("AWS_SECRET_ACCESS_KEY=");
      expect(seen).not.toContain("super-secret-aws-key");
      expect(seen).toContain("HOME=");
      expect(seen).toContain("GIT_CONFIG_NOSYSTEM=1");
      expect(seen).toContain("GIT_TERMINAL_PROMPT=0");
    } finally {
      sessionTools.git = savedGit;
      if (prevSecret === undefined) delete process.env["AWS_SECRET_ACCESS_KEY"];
      else process.env["AWS_SECRET_ACCESS_KEY"] = prevSecret;
      if (prevNoSys === undefined) delete process.env["GIT_CONFIG_NOSYSTEM"];
      else process.env["GIT_CONFIG_NOSYSTEM"] = prevNoSys;
    }
  });

  test("helperEnv keeps allowlisted keys, LC_* locale vars, and requested extras only", () => {
    const filtered = helperEnv(["HTTPS_PROXY"], {
      PATH: "/usr/bin",
      HOME: "/home/u",
      TMPDIR: "/tmp",
      LANG: "en_US.UTF-8",
      LC_ALL: "C",
      HTTPS_PROXY: "http://proxy:8080",
      AWS_SECRET_ACCESS_KEY: "secret",
      OPENAI_API_KEY: "sk-secret",
      GITHUB_TOKEN: "ghp_secret",
    });
    expect(filtered).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/u",
      TMPDIR: "/tmp",
      LANG: "en_US.UTF-8",
      LC_ALL: "C",
      HTTPS_PROXY: "http://proxy:8080",
    });
  });
});
