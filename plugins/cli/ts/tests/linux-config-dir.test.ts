import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "bun:test";
import { defaultFolder, places } from "../src/config-files.ts";
import { LINUX } from "../src/paths.ts";
import { gpuiConfigDir } from "../src/socket-folder.ts";

const linuxTest = LINUX ? test : test.skip;
const VARS = ["HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "ARDIA_CONFIG_HOME", "ARDIA_DATA_DIR"] as const;
type Env = Partial<Record<(typeof VARS)[number], string>>;
const dirs: string[] = [];

function tempHome(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ardia-linux-cfg-")));
  dirs.push(dir);
  return dir;
}

function withEnv<T>(values: Env, work: () => T): T {
  const saved = VARS.map((name) => [name, process.env[name]] as const);
  for (const name of VARS) {
    const value = values[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    return work();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

linuxTest("a clean Linux home resolves config, themes, and plugins under ~/.config/ardia", () => {
  const root = tempHome();
  withEnv({ HOME: root }, () => {
    const expected = path.join(root, ".config", "ardia");
    assert.equal(defaultFolder(), expected);
    const where = places(undefined);
    assert.equal(where.folder, expected);
    assert.equal(where.config, path.join(expected, "config.json"));
    assert.equal(where.themes, path.join(expected, "themes"));
  });
});

linuxTest("Linux default config folder and gpuiConfigDir follow absolute XDG_CONFIG_HOME and ignore ARDIA_CONFIG_HOME", () => {
  const root = tempHome();
  const xdg = path.join(root, "xdg-cfg");
  const custom = path.join(root, "custom-cfg");
  withEnv({ HOME: root, XDG_CONFIG_HOME: xdg }, () => {
    assert.equal(defaultFolder(), path.join(xdg, "ardia"));
    assert.equal(gpuiConfigDir(), path.join(xdg, "ardia"));
  });
  withEnv({ HOME: root, XDG_CONFIG_HOME: xdg, ARDIA_CONFIG_HOME: custom }, () => {
    assert.equal(defaultFolder(), path.join(xdg, "ardia"));
    assert.equal(gpuiConfigDir(), path.join(xdg, "ardia"));
  });
  withEnv({ HOME: root, ARDIA_CONFIG_HOME: custom }, () => {
    assert.equal(defaultFolder(), path.join(root, ".config", "ardia"));
    assert.equal(gpuiConfigDir(), path.join(root, ".config", "ardia"));
  });
  withEnv({ HOME: root, XDG_CONFIG_HOME: "relative/cfg" }, () => {
    assert.equal(defaultFolder(), path.join(root, ".config", "ardia"));
    assert.equal(gpuiConfigDir(), path.join(root, ".config", "ardia"));
  });
});

linuxTest("a Linux GPUI install uses ~/.config/ardia even if legacy ~/.config/ardia/config also exists, without modifying legacy files", () => {
  const root = tempHome();
  const gpuiData = path.join(root, ".local", "share", "ardia-gpui");
  const legacyDir = path.join(root, ".config", "ardia", "config");
  const legacyConfig = path.join(legacyDir, "config.json");
  fs.mkdirSync(gpuiData, { recursive: true });
  fs.mkdirSync(legacyDir, { recursive: true });
  fs.writeFileSync(legacyConfig, '{"theme":"legacy"}\n');
  withEnv({ HOME: root }, () => {
    const expected = path.join(root, ".config", "ardia");
    const where = places(undefined);
    assert.equal(where.folder, expected);
    assert.equal(where.config, path.join(expected, "config.json"));
    assert.deepEqual(where.schemaCandidates("config.schema.json"), [
      path.join(expected, "config.schema.json"),
      path.join(gpuiData, "config-schema", "config.schema.json"),
      path.join(expected, "config-schema", "config.schema.json"),
    ]);
  });
  assert.equal(fs.readFileSync(legacyConfig, "utf8"), '{"theme":"legacy"}\n');
});

linuxTest("a pure legacy WebUI directory without ardia-gpui or root config files falls back to ~/.config/ardia/config", () => {
  const root = tempHome();
  const rootCfg = path.join(root, ".config", "ardia");
  const legacyDir = path.join(rootCfg, "config");
  fs.mkdirSync(legacyDir, { recursive: true });
  fs.writeFileSync(path.join(legacyDir, "config.json"), '{"theme":"old"}\n');
  withEnv({ HOME: root }, () => {
    assert.equal(defaultFolder(), legacyDir);
    assert.equal(places(undefined).config, path.join(legacyDir, "config.json"));
  });
  fs.writeFileSync(path.join(rootCfg, "config.json"), '{"theme":"new"}\n');
  withEnv({ HOME: root }, () => {
    assert.equal(defaultFolder(), rootCfg);
    assert.equal(places(undefined).config, path.join(rootCfg, "config.json"));
  });
  assert.equal(fs.readFileSync(path.join(legacyDir, "config.json"), "utf8"), '{"theme":"old"}\n');
});

linuxTest("explicit --data-dir and ARDIA_DATA_DIR remain isolated under <dir>/config", () => {
  const root = tempHome();
  const named = path.join(root, "explicit");
  fs.mkdirSync(path.join(root, ".local", "share", "ardia-gpui"), { recursive: true });
  withEnv({ HOME: root }, () => {
    const where = places(named);
    assert.equal(where.folder, path.join(named, "config"));
    assert.equal(where.data, named);
    assert.deepEqual(where.schemaCandidates("config.schema.json"), [
      path.join(named, "config", "config.schema.json"),
      path.join(named, "config-schema", "config.schema.json"),
    ]);
  });
  withEnv({ HOME: root, ARDIA_DATA_DIR: named }, () => {
    const where = places(undefined);
    assert.equal(where.folder, path.join(named, "config"));
    assert.equal(where.data, named);
  });
});
