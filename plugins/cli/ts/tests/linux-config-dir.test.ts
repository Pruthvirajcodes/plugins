import "./libc-loaded.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "bun:test";
import { defaultConfigFolder, helpFor } from "../src/argparse-env.ts";
import type { Io } from "../src/cli-command.ts";
import { runConfig } from "../src/config-cli.ts";
import { defaultFolder, places } from "../src/config-files.ts";
import { LINUX } from "../src/paths.ts";
import { runPlugins } from "../src/plugins-cli.ts";
import { gpuiConfigDir } from "../src/socket-folder.ts";
import { runTheme } from "../src/theme-cli.ts";

const linuxTest = LINUX ? test : test.skip;
const VARS = ["HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "ARDIA_CONFIG_HOME", "ARDIA_DATA_DIR", "ARDIA_HOST", "ARDIA_WS", "ARDIA_PORT"] as const;
type Env = Partial<Record<(typeof VARS)[number], string>>;
const dirs: string[] = [];

function makeIo(): { io: Io; stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const io = {
    broken: false,
    committed: false,
    commit() {
      io.committed = true;
    },
    write(text: string) {
      io.committed = true;
      stdout.push(text);
    },
    say(text: string) {
      io.committed = true;
      stdout.push(text);
    },
    complain(text: string) {
      io.committed = true;
      stderr.push(text);
    },
    noteError() {},
  };
  return { io: io as unknown as Io, stdout, stderr };
}

function tempHome(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ardia-linux-cfg-")));
  dirs.push(dir);
  return dir;
}

async function withEnvAsync<T>(values: Env, work: () => Promise<T>): Promise<T> {
  const saved = VARS.map((name) => [name, process.env[name]] as const);
  for (const name of VARS) {
    const value = values[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    return await work();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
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
      path.join(expected, "config-schema", "config.schema.json"),
      path.join(gpuiData, "config-schema", "config.schema.json"),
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

linuxTest("config set and config init omit theme when legacy config.json exists, keeping an active legacy theme", () => {
  // Exact repro: legacy config.json + themes/nord.json + ardia-gpui, then `ardia config set sidebarWidth 260`.
  const root = tempHome();
  const gpuiData = path.join(root, ".local", "share", "ardia-gpui");
  const newDir = path.join(root, ".config", "ardia");
  const legacyDir = path.join(newDir, "config");
  const legacyConfig = path.join(legacyDir, "config.json");
  fs.mkdirSync(gpuiData, { recursive: true });
  fs.mkdirSync(path.join(legacyDir, "themes"), { recursive: true });
  fs.writeFileSync(legacyConfig, '{"theme":"nord"}\n');
  fs.writeFileSync(path.join(legacyDir, "themes", "nord.json"), '{"dark":{"accent":"#88C0D0"}}\n');

  withEnv({ HOME: root }, () => {
    const setRun = makeIo();
    assert.equal(runConfig("set", { key: "sidebarWidth", value: "260" }, setRun.io), 0);
    const created = JSON.parse(fs.readFileSync(path.join(newDir, "config.json"), "utf8")) as Record<string, unknown>;
    assert.equal(Object.hasOwn(created, "theme"), false);
    assert.deepEqual(created.settings, { sidebarWidth: 260 });
    assert.equal(fs.readFileSync(legacyConfig, "utf8"), '{"theme":"nord"}\n');

    // Reading, listing, and checking the created file without a theme key work cleanly.
    const getRun = makeIo();
    assert.equal(runConfig("get", { key: "sidebarWidth", json: false }, getRun.io), 0);
    assert.deepEqual(getRun.stdout, ["260"]);

    const checkRun = makeIo();
    assert.equal(runConfig("check", { json: true }, checkRun.io), 0);
    const report = JSON.parse(checkRun.stdout.join("\n")) as { ok: boolean };
    assert.equal(report.ok, true);

    // Explicit `ardia theme use none` writes `"theme": null` in the older folder while its theme is active,
    // after which theme commands switch to the new folder.
    const clearRun = makeIo();
    assert.equal(runTheme("use", { name: "none" }, clearRun.io), 0);
    assert.equal(clearRun.stderr.some((line) => line.includes("nothing was moved")), false);
    const updatedLegacy = JSON.parse(fs.readFileSync(legacyConfig, "utf8")) as Record<string, unknown>;
    assert.equal(Object.hasOwn(updatedLegacy, "theme"), true);
    assert.equal(updatedLegacy.theme, null);
    const afterClearNew = JSON.parse(fs.readFileSync(path.join(newDir, "config.json"), "utf8")) as Record<string, unknown>;
    assert.equal(Object.hasOwn(afterClearNew, "theme"), false);
  });

  // Same omission for `ardia config init`.
  const initRoot = tempHome();
  const initNewDir = path.join(initRoot, ".config", "ardia");
  const initLegacyDir = path.join(initNewDir, "config");
  fs.mkdirSync(path.join(initRoot, ".local", "share", "ardia-gpui"), { recursive: true });
  fs.mkdirSync(initLegacyDir, { recursive: true });
  fs.writeFileSync(path.join(initLegacyDir, "config.json"), '{"theme":"nord"}\n');
  withEnv({ HOME: initRoot }, () => {
    const initRun = makeIo();
    assert.equal(runConfig("init", {}, initRun.io), 0);
    const created = JSON.parse(fs.readFileSync(path.join(initNewDir, "config.json"), "utf8")) as Record<string, unknown>;
    assert.equal(Object.hasOwn(created, "theme"), false);
    assert.deepEqual(created.settings, {});
  });

  // Clean Linux home (no legacy config.json) still writes `"theme": null`.
  const freshRoot = tempHome();
  withEnv({ HOME: freshRoot }, () => {
    const initRun = makeIo();
    assert.equal(runConfig("init", {}, initRun.io), 0);
    const created = JSON.parse(fs.readFileSync(path.join(freshRoot, ".config", "ardia", "config.json"), "utf8")) as Record<string, unknown>;
    assert.equal(Object.hasOwn(created, "theme"), true);
    assert.equal(created.theme, null);
  });
});

linuxTest("theme get, list, and set keep reading and editing an active legacy theme before and after config set", () => {
  const root = tempHome();
  const gpuiData = path.join(root, ".local", "share", "ardia-gpui");
  const newDir = path.join(root, ".config", "ardia");
  const legacyDir = path.join(newDir, "config");
  const legacyConfig = path.join(legacyDir, "config.json");
  const legacyNord = path.join(legacyDir, "themes", "nord.json");
  fs.mkdirSync(gpuiData, { recursive: true });
  fs.mkdirSync(path.join(legacyDir, "themes"), { recursive: true });
  fs.writeFileSync(legacyConfig, '{"theme":"nord"}\n');
  fs.writeFileSync(legacyNord, '{"dark":{"accent":"#5E81AC"}}\n');

  withEnv({ HOME: root }, () => {
    // Before config set: theme get, list, and set see and edit nord in the older folder without the "only ... is used" notice.
    const getBefore = makeIo();
    assert.equal(runTheme("get", { key: "dark.accent", json: false }, getBefore.io), 0);
    assert.deepEqual(getBefore.stdout, ["#5E81AC"]);
    assert.equal(getBefore.stderr.some((line) => line.includes("nothing was moved")), false);

    const listBefore = makeIo();
    assert.equal(runTheme("list", { json: true }, listBefore.io), 0);
    const beforeList = JSON.parse(listBefore.stdout.join("\n")) as { active: string | null; themes: Array<{ name: string; active: boolean }> };
    assert.equal(beforeList.active, "nord");
    assert.deepEqual(beforeList.themes.map((item) => [item.name, item.active]), [["nord", true]]);
    assert.equal(listBefore.stderr.some((line) => line.includes("nothing was moved")), false);

    const setBefore = makeIo();
    assert.equal(runTheme("set", { key: "dark.accent", value: "#88C0D0" }, setBefore.io), 0);
    assert.equal(setBefore.stderr.some((line) => line.includes("nothing was moved")), false);
    assert.equal(fs.existsSync(path.join(newDir, "themes", "custom.json")), false);
    assert.deepEqual(JSON.parse(fs.readFileSync(legacyNord, "utf8")), { dark: { accent: "#88C0D0" } });

    // Run config set: creates new config.json without a "theme" key.
    const cfgSet = makeIo();
    assert.equal(runConfig("set", { key: "sidebarWidth", value: "260" }, cfgSet.io), 0);
    const newCfg = JSON.parse(fs.readFileSync(path.join(newDir, "config.json"), "utf8")) as Record<string, unknown>;
    assert.equal(Object.hasOwn(newCfg, "theme"), false);

    // After config set: theme get, list, and set still see and edit nord in the older folder without the notice.
    const getAfter = makeIo();
    assert.equal(runTheme("get", { key: "dark.accent", json: false }, getAfter.io), 0);
    assert.deepEqual(getAfter.stdout, ["#88C0D0"]);
    assert.equal(getAfter.stderr.some((line) => line.includes("nothing was moved")), false);

    const listAfter = makeIo();
    assert.equal(runTheme("list", { json: true }, listAfter.io), 0);
    const afterList = JSON.parse(listAfter.stdout.join("\n")) as { active: string | null; themes: Array<{ name: string; active: boolean }> };
    assert.equal(afterList.active, "nord");
    assert.deepEqual(afterList.themes.map((item) => [item.name, item.active]), [["nord", true]]);
    assert.equal(listAfter.stderr.some((line) => line.includes("nothing was moved")), false);

    const setAfter = makeIo();
    assert.equal(runTheme("set", { key: "dark.accent", value: "#81A1C1" }, setAfter.io), 0);
    assert.equal(setAfter.stderr.some((line) => line.includes("nothing was moved")), false);
    assert.equal(fs.existsSync(path.join(newDir, "themes", "custom.json")), false);
    assert.deepEqual(JSON.parse(fs.readFileSync(legacyNord, "utf8")), { dark: { accent: "#81A1C1" } });

    // Once the new config.json gets a "theme" key (even null), the new folder counts again.
    fs.writeFileSync(path.join(newDir, "config.json"), '{"theme":null,"settings":{"sidebarWidth":260}}\n');
    const listAfterNewKey = makeIo();
    assert.equal(runTheme("list", { json: true }, listAfterNewKey.io), 0);
    const newFolderList = JSON.parse(listAfterNewKey.stdout.join("\n")) as { active: string | null; themes: Array<{ name: string; active: boolean }> };
    assert.equal(newFolderList.active, null);
    assert.deepEqual(newFolderList.themes, []);
    assert.equal(listAfterNewKey.stderr.some((line) => line.includes("nothing was moved")), true);
  });
});

linuxTest("config, theme, and plugins print a one-line stderr notice when legacy config.json, themes, or plugins remain", async () => {
  for (const kind of ["config.json", "themes", "plugins"] as const) {
    const root = tempHome();
    const newDir = path.join(root, ".config", "ardia");
    const legacyDir = path.join(newDir, "config");
    fs.mkdirSync(path.join(root, ".local", "share", "ardia-gpui"), { recursive: true });
    fs.mkdirSync(legacyDir, { recursive: true });
    if (kind === "config.json") fs.writeFileSync(path.join(legacyDir, "config.json"), '{"theme":"nord"}\n');
    else fs.mkdirSync(path.join(legacyDir, kind), { recursive: true });

    await withEnvAsync({ HOME: root }, async () => {
      const checkNotice = (stderr: string[], prefix: string) => {
        const matches = stderr.filter((line) => line.includes(newDir) && line.includes(legacyDir));
        assert.equal(matches.length, 1, `${kind}/${prefix}: expected one notice line, got ${JSON.stringify(stderr)}`);
        const line = matches[0] as string;
        assert.ok(line.startsWith(`${prefix}: `), line);
        assert.ok(!line.includes("\n"), line);
        assert.match(line, /only .* is used/i);
        assert.match(line, /nothing was moved/i);
      };

      const cfgRun = makeIo();
      assert.equal(runConfig("list", { json: true }, cfgRun.io), 0);
      assert.doesNotThrow(() => JSON.parse(cfgRun.stdout.join("\n")));
      checkNotice(cfgRun.stderr, "ardia config");

      const themeRun = makeIo();
      assert.equal(runTheme("list", { json: true }, themeRun.io), 0);
      assert.doesNotThrow(() => JSON.parse(themeRun.stdout.join("\n")));
      if (kind === "config.json") {
        // Legacy config.json names a theme ("nord"), so theme commands still use the older folder and omit the notice.
        assert.equal(themeRun.stderr.some((line) => line.includes("nothing was moved")), false);
      } else {
        checkNotice(themeRun.stderr, "ardia theme");
      }

      const pluginsRun = makeIo();
      assert.equal(await runPlugins("list", { json: true }, pluginsRun.io), 0);
      assert.doesNotThrow(() => JSON.parse(pluginsRun.stdout.join("\n")));
      checkNotice(pluginsRun.stderr, "ardia plugins");
    });
  }

  // No notice when legacy folder is empty, when using pure legacy fallback, or with explicit --data-dir.
  const emptyRoot = tempHome();
  fs.mkdirSync(path.join(emptyRoot, ".local", "share", "ardia-gpui"), { recursive: true });
  fs.mkdirSync(path.join(emptyRoot, ".config", "ardia", "config"), { recursive: true });
  await withEnvAsync({ HOME: emptyRoot }, async () => {
    const cfg = makeIo();
    assert.equal(runConfig("path", {}, cfg.io), 0);
    assert.deepEqual(cfg.stderr, []);
    const theme = makeIo();
    assert.equal(runTheme("list", { json: true }, theme.io), 0);
    assert.deepEqual(theme.stderr, []);
    const plugins = makeIo();
    assert.equal(await runPlugins("path", {}, plugins.io), 0);
    assert.deepEqual(plugins.stderr, []);
  });

  const legacyOnlyRoot = tempHome();
  const legacyOnlyDir = path.join(legacyOnlyRoot, ".config", "ardia", "config");
  fs.mkdirSync(legacyOnlyDir, { recursive: true });
  fs.writeFileSync(path.join(legacyOnlyDir, "config.json"), '{"theme":"old"}\n');
  await withEnvAsync({ HOME: legacyOnlyRoot }, async () => {
    const cfg = makeIo();
    assert.equal(runConfig("path", {}, cfg.io), 0);
    assert.deepEqual(cfg.stdout, [legacyOnlyDir]);
    assert.deepEqual(cfg.stderr, []);
  });

  const explicitRoot = tempHome();
  const named = path.join(explicitRoot, "named");
  fs.mkdirSync(path.join(explicitRoot, ".local", "share", "ardia-gpui"), { recursive: true });
  fs.mkdirSync(path.join(explicitRoot, ".config", "ardia", "config", "themes"), { recursive: true });
  await withEnvAsync({ HOME: explicitRoot }, async () => {
    const cfg = makeIo();
    assert.equal(runConfig("path", { data_dir: named }, cfg.io), 0);
    assert.deepEqual(cfg.stderr, []);
    const plugins = makeIo();
    assert.equal(await runPlugins("path", { data_dir: named }, plugins.io), 0);
    assert.deepEqual(plugins.stderr, []);
  });
});

linuxTest("help text and defaultConfigFolder agree with ardia config path on Linux", () => {
  const root = tempHome();
  const xdg = path.join(root, "xdg-cfg");
  withEnv({ HOME: root }, () => {
    assert.equal(defaultConfigFolder(true), defaultFolder(true));
    assert.equal(defaultConfigFolder(true), path.join(root, ".config", "ardia"));
    assert.ok(helpFor("ardia plugins", { linux: true }).includes(path.join(root, ".config", "ardia", "plugins")));
    assert.ok(!helpFor("ardia plugins", { linux: true }).includes("ardia/config/plugins"));
    const cfgHelp = helpFor("ardia config", { linux: true });
    assert.ok(cfgHelp.includes("${XDG_CONFIG_HOME:-~/.config}/ardia/config.json"));
    assert.ok(!cfgHelp.includes("ARDIA_CONFIG_HOME"));
    assert.ok(!cfgHelp.includes("ardia/config/"));
    assert.ok(!cfgHelp.includes("ardia/config,"));
    const themeHelp = helpFor("ardia theme list", { linux: true });
    assert.ok(themeHelp.includes("${XDG_CONFIG_HOME:-~/.config}/ardia"));
    assert.ok(!themeHelp.includes("ARDIA_CONFIG_HOME"));
    assert.ok(!themeHelp.includes("ardia/config"));
  });
  withEnv({ HOME: root, XDG_CONFIG_HOME: xdg }, () => {
    assert.equal(defaultConfigFolder(true), path.join(xdg, "ardia"));
    assert.ok(helpFor("ardia plugins", { linux: true }).includes(path.join(xdg, "ardia", "plugins")));
  });
});
