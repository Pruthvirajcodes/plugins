import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "bun:test";
import "./libc-loaded.ts";
import { type Args, Io } from "../src/cli-command.ts";
import { runConfig } from "../src/config-cli.ts";
import { LINUX } from "../src/paths.ts";
import { runTheme } from "../src/theme-cli.ts";

const linuxTest = LINUX ? test : test.skip;
const scratch = fs.realpathSync(fs.mkdtempSync(path.join("/tmp", "lcs-")));
process.on("exit", () => fs.rmSync(scratch, { recursive: true, force: true }));
let counter = 0;

const VARIABLES = ["HOME", "XDG_DATA_HOME", "XDG_CONFIG_HOME", "ARDIA_CONFIG_HOME", "ARDIA_DATA_DIR"] as const;
type Env = Partial<Record<(typeof VARIABLES)[number], string>>;

const roles = (color: string) => ({ properties: { ntpBarSolid: { type: "string", default: color } } });
const THEME = { properties: { dark: roles("#000000"), light: roles("#ffffff") } };
const CONFIG = { properties: { settings: { additionalProperties: false, properties: { restoreSession: { type: "boolean", default: true } } } } };

function afterOneLaunch(env: (home: string) => Env, work: (home: string) => void): void {
  counter += 1;
  const home = path.join(scratch, `h${counter}`);
  const values: Env = { HOME: home, ...env(home) };
  const schemas = path.join(values.XDG_DATA_HOME ?? path.join(home, ".local", "share"), "ardia-gpui", "config-schema");
  fs.mkdirSync(schemas, { recursive: true });
  fs.writeFileSync(path.join(schemas, "theme.schema.json"), JSON.stringify(THEME));
  fs.writeFileSync(path.join(schemas, "config.schema.json"), JSON.stringify(CONFIG));
  const saved = VARIABLES.map((name) => [name, process.env[name]] as const);
  for (const name of VARIABLES) {
    const value = values[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    work(home);
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

const themeNew = (args: Args) => runTheme("new", args, new Io(false, []));

linuxTest("a new theme takes its roles from the schema the app wrote in ~/.local/share/ardia-gpui", () => {
  afterOneLaunch(() => ({}), (home) => {
    assert.equal(themeNew({ name: "nord" }), 0);
    const theme = JSON.parse(fs.readFileSync(path.join(home, ".config", "ardia", "themes", "nord.json"), "utf8"));
    assert.equal(theme.dark.ntpBarSolid, "#000000");
  });
});

linuxTest("config init copies the schemas from the app's folder, wherever XDG_DATA_HOME puts it", () => {
  afterOneLaunch((home) => ({ XDG_DATA_HOME: path.join(home, "moved") }), (home) => {
    assert.equal(runConfig("init", {}, new Io(false, [])), 0);
    for (const name of ["config.schema.json", "theme.schema.json"]) {
      assert.ok(fs.existsSync(path.join(home, ".config", "ardia", name)), `${name} wasn't copied`);
    }
  });
});

linuxTest("config init goes on when a schema the app wrote is damaged", () => {
  afterOneLaunch(() => ({}), (home) => {
    const written = path.join(home, ".local", "share", "ardia-gpui", "config-schema");
    fs.writeFileSync(path.join(written, "config.schema.json"), "{");
    const io = new Io(false, []);
    const said: string[] = [];
    io.complain = (text) => void said.push(text);
    assert.equal(runConfig("init", {}, io), 0);
    const folder = path.join(home, ".config", "ardia");
    assert.deepEqual(["config.json", "config.schema.json", "theme.schema.json"].map((name) => fs.existsSync(path.join(folder, name))), [true, false, true]);
    assert.match(said[0] ?? "", /^ardia config: skipped .*config-schema\/config\.schema\.json doesn't parse/);
  });
});

linuxTest("a folder named with --data-dir never takes schemas from the installed app", () => {
  afterOneLaunch(() => ({}), (home) => {
    const named = path.join(home, "named");
    fs.mkdirSync(named);
    assert.notEqual(themeNew({ name: "nord", data_dir: named }), 0);
  });
});
