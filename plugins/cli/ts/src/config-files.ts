import fs from "node:fs";
import { randomBytes } from "node:crypto";
import { installedDataDir } from "./control.ts";
import { dumps, type JsonObject, type Value } from "./json.ts";
import { envSet, expandUser, home, join, LINUX, purePath, realpath } from "./paths.ts";
import { gpuiConfigDir, gpuiDataDir } from "./socket-folder.ts";
import { PythonError } from "./util/exceptions.ts";
import { codePoints, hasLoneSurrogate } from "./util/codepoints.ts";
import { JsonDecodeError, JsonValueError, loadJson, noConstants } from "./util/json-decode.ts";
import { EEXIST, effects, ENOTDIR, fromErrno, isFile, isSymlink, lexists, mkdirs, nameOf, osError, OsError, parentOf, umaskDefault, withOsError } from "./util/os-errors.ts";
import { get, isDict, isList } from "./util/values.ts";
import { reprText } from "./util/repr.ts";

function encodeFailure(text: string): PythonError {
  const points = codePoints(text);
  const at = points.findIndex((point) => point.length === 1 && (point.charCodeAt(0) & 0xf800) === 0xd800);
  const unit = (points[at] as string).charCodeAt(0).toString(16).padStart(4, "0");
  return new PythonError("UnicodeEncodeError", `'utf-8' codec can't encode character '\\u${unit}' in position ${at}: surrogates not allowed`);
}

export const CONFIG_FILE = "config.json";
export const CONFIG_SCHEMA = "config.schema.json";
export const THEME_SCHEMA = "theme.schema.json";
export const SCHEMA_FOLDER = "config-schema";
const CONFIG_ENTRIES = [CONFIG_FILE, "themes", "plugins"] as const;
const THEME_NAME = /^[a-z0-9][a-z0-9_-]*$/u;
export const RESERVED_SETTINGS = [
  "cliControl",
  "allowJavaScriptFromAppleEvents",
  "extensionSearchEngines",
  "defaultProfileId",
  "customSearchUrl",
  "customSearchEngines",
  "pageEngine",
  "websiteEngines",
  "protectedVideoInWebKit",
];
export const MODES = ["dark", "light"];
const MAX_FILE = 1024 * 1024;

export class ConfigError extends Error {}

export class Places {
  constructor(
    readonly folder: string,
    readonly data: string,
    readonly appData?: string,
    readonly legacyFolder?: string,
  ) {}

  get hasLegacyConfig(): boolean {
    return this.legacyFolder !== undefined && this.legacyFolder !== this.folder && lexists(join(this.legacyFolder, CONFIG_FILE));
  }

  get hasLegacyEntries(): boolean {
    return this.legacyFolder !== undefined && this.legacyFolder !== this.folder && hasConfigEntries(this.legacyFolder);
  }

  get config(): string {
    return join(this.folder, CONFIG_FILE);
  }

  get themes(): string {
    return join(this.folder, "themes");
  }

  theme(name: Value): string {
    checkThemeName(name);
    return join(this.themes, `${name as string}.json`);
  }

  writtenSchemas(name: string): string[] {
    const dirs = this.appData === undefined ? [this.data] : [this.data, this.appData];
    return dirs.map((dir) => join(dir, SCHEMA_FOLDER, name));
  }

  schemaCandidates(name: string): string[] {
    return [join(this.folder, name), ...this.writtenSchemas(name)];
  }

  show(path: string): string {
    if (path === this.folder) return ".";
    const prefix = this.folder.endsWith("/") ? this.folder : `${this.folder}/`;
    return path.startsWith(prefix) ? path.slice(prefix.length) : path;
  }
}

export function explicitDataRoot(dataDir: string | undefined): string | undefined {
  const root = dataDir || envSet("ARDIA_DATA_DIR");
  return root ? purePath(expandUser(root)) : undefined;
}

function hasConfigEntries(folder: string): boolean {
  return CONFIG_ENTRIES.some((entry) => lexists(join(folder, entry)));
}

export function legacyFolderNotice(where: Places): string | undefined {
  if (!where.hasLegacyEntries || where.legacyFolder === undefined) return undefined;
  return `only ${where.folder} is used; nothing was moved from ${where.legacyFolder}`;
}

export function themePlaces(where: Places): Places {
  if (where.legacyFolder === undefined || where.legacyFolder === where.folder) return where;
  try {
    const current = readObject(where.config, CONFIG_FILE);
    if (current.has("theme")) return where;
  } catch (error) {
    if (!(error instanceof OsError && error.notFound)) return where;
  }
  try {
    const legacy = readObject(join(where.legacyFolder, CONFIG_FILE), CONFIG_FILE);
    if (isThemeName(legacy.get("theme"))) return new Places(where.legacyFolder, where.data, where.appData);
  } catch {
    return where;
  }
  return where;
}

export function places(dataDir: string | undefined): Places {
  const explicit = explicitDataRoot(dataDir);
  if (explicit !== undefined) return new Places(join(explicit, "config"), explicit);
  const folder = defaultFolder();
  const data = installedDataDir();
  const appData = LINUX ? gpuiDataDir() : undefined;
  const legacyFolder = LINUX && folder === gpuiConfigDir() ? join(folder, "config") : undefined;
  return new Places(folder, data, appData, legacyFolder);
}

export function defaultFolder(linux: boolean = LINUX): string {
  if (!linux) return join(purePath(home()), ".config", "ardia");
  const root = gpuiConfigDir();
  const legacy = join(root, "config");
  if (!lexists(gpuiDataDir()) && !hasConfigEntries(root) && lexists(legacy)) return legacy;
  return root;
}

export function isThemeName(name: Value | undefined): name is string {
  return typeof name === "string" && THEME_NAME.test(name) && !name.includes("\n");
}

export function checkThemeName(name: Value | undefined): void {
  if (!isThemeName(name)) {
    const shown = typeof name === "string" ? reprText(name) : name === null ? "None" : String(name);
    throw new ConfigError(`${shown} isn't a theme name: use lowercase letters, digits, - and _, starting with a letter or digit`);
  }
}

export function parseJson(text: string): Value {
  return loadJson(text, { constant: noConstants, finite: true });
}

export function readText(path: string): string {
  const fd = withOsError(() => fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK), path);
  let raw: Buffer;
  try {
    if (!withOsError(() => fs.fstatSync(fd)).isFile()) throw new ConfigError(`${nameOf(path)} isn't a regular file`);
    const chunks: Buffer[] = [];
    let size = 0;
    while (size <= MAX_FILE) {
      const chunk = Buffer.alloc(MAX_FILE + 1 - size);
      const count = withOsError(() => fs.readSync(fd, chunk, 0, chunk.length, null));
      if (count === 0) break;
      chunks.push(chunk.subarray(0, count));
      size += count;
    }
    raw = Buffer.concat(chunks);
  } finally {
    fs.closeSync(fd);
  }
  if (raw.length > MAX_FILE) throw new ConfigError(`${nameOf(path)} is larger than 1 MB`);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
  } catch {
    throw new ConfigError(`${nameOf(path)} isn't UTF-8 text`);
  }
  return text.startsWith("﻿") ? text.slice(1) : text;
}

export function readJson(path: string, label?: string): Value {
  const shown = label ?? nameOf(path);
  let text: string;
  try {
    text = readText(path);
  } catch (error) {
    if (error instanceof OsError && !error.notFound) throw new ConfigError(`${shown}: ${error.strerror ?? error.text()}`);
    throw error;
  }
  try {
    return parseJson(text);
  } catch (error) {
    if (error instanceof JsonDecodeError) throw new ConfigError(`${shown} doesn't parse: line ${error.lineno} column ${error.colno}: ${error.msg}`);
    if (error instanceof JsonValueError) throw new ConfigError(`${shown} doesn't parse: ${error.message}`);
    throw error;
  }
}

export function readObject(path: string, label?: string): JsonObject {
  const document = readJson(path, label);
  if (!isDict(document)) throw new ConfigError(`${label ?? nameOf(path)} must hold a JSON object`);
  return document;
}

export function dump(document: Value): string {
  return `${dumps(document, "indented")}\n`;
}

const TEMP_LETTERS = "abcdefghijklmnopqrstuvwxyz0123456789_";

function makeTemp(dir: string, prefix: string, suffix: string): [number, string] {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const bytes = randomBytes(8);
    const name = [...bytes].map((byte) => TEMP_LETTERS[byte % TEMP_LETTERS.length]).join("");
    const path = join(dir, `${prefix}${name}${suffix}`);
    try {
      return [fs.openSync(path, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600), path];
    } catch (error) {
      const wrapped = osError(error, path);
      if (wrapped instanceof OsError && wrapped.errno === EEXIST) continue;
      throw wrapped;
    }
  }
  throw fromErrno(EEXIST);
}

export class Exists extends Error {}

export function writeText(path: string, text: string, overwrite = true): void {
  if (!overwrite && lexists(path)) throw new Exists(path);
  const target = overwrite && isSymlink(path) ? realpath(path) : path;
  if (overwrite && lexists(target) && !isFile(target)) throw new ConfigError(`${path} isn't a regular file`);
  let mode = umaskDefault();
  if (overwrite) {
    try {
      mode = fs.statSync(target).mode & 0o7777;
    } catch (error) {
      const wrapped = osError(error, target);
      if (!(wrapped instanceof OsError && wrapped.notFound)) throw wrapped;
    }
  }
  if (hasLoneSurrogate(text)) throw encodeFailure(text);
  effects.done = true;
  const [fd, temp] = makeTemp(parentOf(target), `.${nameOf(target)}.`, ".tmp");
  try {
    try {
      withOsError(() => fs.writeFileSync(fd, Buffer.from(text, "utf8")));
      withOsError(() => fs.fsyncSync(fd));
    } finally {
      fs.closeSync(fd);
    }
    withOsError(() => fs.chmodSync(temp, mode), temp);
    if (overwrite) withOsError(() => fs.renameSync(temp, target), temp, target);
    else {
      try {
        fs.linkSync(temp, target);
      } catch (error) {
        const wrapped = osError(error, temp, target);
        if (wrapped instanceof OsError && wrapped.exists) throw new Exists(target);
        throw wrapped;
      }
    }
  } finally {
    try {
      fs.unlinkSync(temp);
    } catch {}
  }
}

export function writeJson(path: string, document: Value, overwrite = true): void {
  writeText(path, dump(document), overwrite);
}

export type Schema = { path: string | undefined; document: JsonObject | undefined; warning: string | undefined };

export function findSchema(where: Places, name: string): Schema {
  const warnings: string[] = [];
  for (const candidate of where.schemaCandidates(name)) {
    let document: JsonObject;
    try {
      document = readObject(candidate, candidate);
    } catch (error) {
      if (error instanceof OsError && error.notFound) continue;
      if (error instanceof ConfigError) {
        warnings.push(`skipped ${error.message}`);
        continue;
      }
      throw error;
    }
    return { path: candidate, document, warning: warnings.join("; ") || undefined };
  }
  return { path: undefined, document: undefined, warning: warnings.join("; ") || undefined };
}

export function sub(document: Value | undefined, ...keys: string[]): Value | undefined {
  let current = document;
  for (const key of keys) {
    if (!isDict(current)) return undefined;
    current = current.get(key);
  }
  return current;
}

export function settingSpecs(schema: Value | undefined): JsonObject {
  const properties = get(sub(schema, "properties", "settings"), "properties");
  return isDict(properties) ? properties : new Map();
}

export function settingsSchema(schema: Value | undefined): JsonObject {
  const settings = sub(schema, "properties", "settings");
  return isDict(settings) ? settings : new Map();
}

export function outerSchema(schema: JsonObject): JsonObject {
  const propertiesValue = schema.get("properties");
  const requiredValue = schema.get("required");
  const properties = isDict(propertiesValue) ? propertiesValue : new Map<string, Value>();
  const required = isList(requiredValue) ? requiredValue : [];
  const outer = new Map(schema);
  outer.set("properties", new Map([...properties].filter(([key]) => key !== "settings")));
  outer.set(
    "required",
    required.filter((key) => key !== "settings"),
  );
  return outer;
}

export function roleSpecs(schema: Value | undefined, mode: string): JsonObject {
  const properties = sub(schema, "properties", mode, "properties");
  return isDict(properties) ? properties : new Map();
}

export function newConfig(where?: Places): JsonObject {
  const entries: [string, Value][] = [["$schema", `./${CONFIG_SCHEMA}`]];
  if (!where?.hasLegacyConfig) entries.push(["theme", null]);
  entries.push(["settings", new Map()]);
  return new Map<string, Value>(entries);
}

export function loadConfig(where: Places, create = false): [JsonObject, boolean] {
  let document: JsonObject;
  try {
    document = readObject(where.config, CONFIG_FILE);
  } catch (error) {
    if (!(error instanceof OsError && error.notFound)) throw error;
    if (lexists(where.config)) throw new ConfigError(`${where.config} is a link to ${withOsError(() => fs.readlinkSync(where.config), where.config)}, which doesn't exist`);
    if (!create) throw new ConfigError(`there's no ${where.config} yet (ardia config init creates it)`);
    return [newConfig(where), true];
  }
  if (document.has("settings") && !isDict(document.get("settings"))) throw new ConfigError(`${CONFIG_FILE}: settings must be an object`);
  return [document, false];
}

export function saveConfig(where: Places, document: JsonObject, created: boolean): void {
  if (created) {
    mkdirs(where.folder, true, true);
    try {
      writeJson(where.config, document, false);
      return;
    } catch (error) {
      if (error instanceof Exists) throw new ConfigError(`${where.config} appeared while this ran; run the command again`);
      throw error;
    }
  }
  writeJson(where.config, document);
}

export function withKey(document: JsonObject, key: string, value: Value, after?: string): JsonObject {
  if (document.has(key) || after === undefined || !document.has(after)) {
    document.set(key, value);
    return document;
  }
  const rebuilt: JsonObject = new Map();
  for (const [existing, item] of document) {
    rebuilt.set(existing, item);
    if (existing === after) rebuilt.set(key, value);
  }
  return rebuilt;
}

export function themeNames(where: Places): string[] {
  let entries: string[];
  try {
    entries = fs.readdirSync(where.themes);
  } catch (error) {
    const wrapped = osError(error, where.themes);
    if (wrapped instanceof OsError && (wrapped.notFound || wrapped.errno === ENOTDIR)) return [];
    throw wrapped;
  }
  const names = entries.filter((entry) => entry.endsWith(".json") && isThemeName(entry.slice(0, -5))).map((entry) => entry.slice(0, -5));
  return sortPy(names.filter((name) => isFile(join(where.themes, `${name}.json`))));
}

export function sortPy(values: string[]): string[] {
  return [...values].sort((left, right) => comparePy(left, right));
}

export function comparePy(left: string, right: string): number {
  const a = codePoints(left);
  const b = codePoints(right);
  const shorter = Math.min(a.length, b.length);
  for (let index = 0; index < shorter; index += 1) {
    const x = (a[index] as string).codePointAt(0) as number;
    const y = (b[index] as string).codePointAt(0) as number;
    if (x !== y) return x - y;
  }
  return a.length - b.length;
}
