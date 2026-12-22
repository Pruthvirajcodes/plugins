import fs from "node:fs";
import { randomBytes } from "node:crypto";
import { constants } from "node:os";
import { type Args, type Io } from "./cli-command.ts";
import * as files from "./config-files.ts";
import { ConfigError } from "./config-files.ts";
import { call as callControl, ControlFailure, errorCode, type Failure, Unsendable } from "./control.ts";
import { resolveRemoteHost } from "./remote.ts";
import { dumps, type JsonObject, type Value } from "./json.ts";
import { listAt, openAt, renamePaths } from "./libc.ts";
import { expandUser, join, purePath } from "./paths.ts";
import { shown } from "./printable.ts";
import { isPluginId, MANIFEST, manifestId, manifestProblems, manifestTitle } from "./plugin-rules.ts";
import { strOf } from "./util/repr.ts";
import { isDict, isList, isStr, truthy } from "./util/values.ts";
import { CliError } from "./util/exceptions.ts";
import { JsonDecodeError, JsonValueError } from "./util/json-decode.ts";
import { EEXIST, effects, ENOENT, exists, fromErrno, isDir, isFile, isSymlink, mkdirs, osError, OsError } from "./util/os-errors.ts";

const MAX_MANIFEST = 1 << 20;
const MAX_COPY = 200 << 20;
const CALL_TIMEOUT = 320;
const ERRNO = constants.errno as Record<string, number>;
const ENOSYS = ERRNO["ENOSYS"] as number;
const ENOTSUP_CODES = new Set(["ENOTSUP", "EINVAL", "ENOSYS"].map((name) => ERRNO[name] ?? -1));

type Reply = { ok: true; result: Value } | { ok: false; failure: Failure };

function pluginsFolder(args: Args): string {
  return join(files.places(args["data_dir"] as string | undefined).folder, "plugins");
}

async function ask(args: Args, method: string, params: Value | undefined, timeout = 30): Promise<Reply> {
  try {
    return { ok: true, result: await callControl(args["data_dir"] as string | undefined, method, params, timeout) };
  } catch (error) {
    if (error instanceof Unsendable) throw error;
    if (!(error instanceof ControlFailure)) throw error;
    const failure = error.failure;
    if (failure.kind === "interrupted") throw new CliError("interrupted", 130, "interrupted");
    return { ok: false, failure };
  }
}

function text(value: Value): string {
  return strOf(value);
}

function errorText(error: unknown): string {
  if (error instanceof ConfigError) return error.message;
  if (error instanceof OsError) return error.text();
  throw error;
}

function readManifest(given: string): JsonObject {
  const path = isDir(given) ? join(given, MANIFEST) : given;
  if (isSymlink(path)) throw new ConfigError(`${path} is a link; a plugin's ${MANIFEST} must be a file in its folder`);
  if (!isFile(path)) throw new ConfigError(`${path} isn't a plugin: it has no ${MANIFEST}`);
  let size: number;
  try {
    size = fs.statSync(path).size;
  } catch (error) {
    throw osError(error, path);
  }
  if (size > MAX_MANIFEST) throw new ConfigError(`${path} is over 1 MB`);
  return files.readObject(path, path);
}

function entries(folder: string): string[] {
  try {
    return files.sortPy(fs.readdirSync(folder));
  } catch (error) {
    const wrapped = osError(error, folder);
    throw new CliError(`couldn't read plugins folder ${folder}: ${wrapped instanceof OsError ? wrapped.text() : String(error)}`, 1, "file_error");
  }
}

function filesListing(args: Args): JsonObject[] {
  const folder = pluginsFolder(args);
  const out: JsonObject[] = [];
  for (const name of isDir(folder) ? entries(folder) : []) {
    if (!isPluginId(name)) continue;
    const entry = join(folder, name);
    try {
      const manifest = readManifest(entry);
      const problems = manifestProblems(args, manifest, { allowOfficial: false });
      const id = manifestId(manifest);
      const field = manifest.get("manifest") === 3n ? "id" : "name";
      if (id !== name) problems.push(`${field} is ${text(id ?? null)}, but its folder is ${name}`);
      const title = manifestTitle(manifest);
      out.push(
        new Map<string, Value>([
          ["name", name],
          ["title", truthy(title) ? (title as Value) : name],
          ["version", manifest.get("version") ?? null],
          ["enabled", null],
          ["problems", problems],
        ]),
      );
    } catch (error) {
      out.push(
        new Map<string, Value>([
          ["name", name],
          ["title", name],
          ["version", null],
          ["enabled", null],
          ["problems", [errorText(error)]],
        ]),
      );
    }
  }
  return out;
}

function stateOf(plugin: JsonObject): string {
  if (truthy(plugin.get("active"))) return "on";
  if (truthy(plugin.get("needsReview"))) return "changed, review it in Ardia";
  const enabled = plugin.get("enabled");
  return enabled !== undefined && enabled !== null ? "off" : "installed (Ardia isn't reachable, so on or off is unknown)";
}

function pluginLine(plugin: Value): [string, Value[]] {
  if (!isDict(plugin) || !plugin.has("name")) throw new CliError("Ardia returned a plugin entry without a name", 1, "invalid_value");
  const process = plugin.get("process");
  const contributes = plugin.get("contributes");
  const version = plugin.get("version");
  const running = truthy(process) ? `, program ${text(process as Value)}` : "";
  let adds = "";
  if (truthy(contributes)) {
    if (!isList(contributes) || !contributes.every(isStr)) throw new CliError("Ardia returned a plugin entry whose contributions aren't a list of strings", 1, "invalid_value");
    adds = `  adds ${contributes.join(", ")}`;
  }
  const versionText = truthy(version) ? ` ${text(version as Value)}` : "";
  const problems = plugin.get("problems");
  let listed: Value[] = [];
  if (truthy(problems)) {
    if (!isList(problems)) throw new CliError("Ardia returned a plugin entry whose problems aren't a list", 1, "invalid_value");
    listed = problems;
  }
  return [`${text(plugin.get("name") as Value)}${versionText}  ${stateOf(plugin)}${running}${adds}`, listed];
}

async function cmdList(args: Args, io: Io): Promise<number> {
  const reply = await ask(args, "plugins", undefined);
  let plugins: Value;
  if (reply.ok) {
    plugins = reply.result;
  } else {
    let isRemote = false;
    try {
      isRemote = resolveRemoteHost() !== null;
    } catch {
      isRemote = true;
    }
    if (isRemote) {
      if (reply.failure.kind === "method") {
        io.complain(`ardia plugins list: ${reply.failure.message}`);
        return 1;
      }
      return unreachableExit(reply.failure, io);
    }
    plugins = filesListing(args);
  }
  if (args["json"]) {
    io.say(dumps(plugins, "indented"));
    return 0;
  }
  const rows = truthy(plugins) ? plugins : [];
  if (!isList(rows)) throw new CliError("Ardia returned a plugins reply that isn't a list", 1, "invalid_value");
  const lines = rows.map(pluginLine);
  const problemLines = lines.map(([, problems]) => problems.map((problem) => text(problem)));
  if (!truthy(plugins)) io.say(`No plugins in ${pluginsFolder(args)}`);
  lines.forEach(([line], index) => {
    io.say(shown(line));
    for (const problem of problemLines[index] as string[]) io.say(shown(`  problem: ${problem}`));
  });
  return 0;
}

const READ_FILE = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
const WRITE_NEW = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW;
const CHUNK = 1 << 20;

function notReal(path: string, link: boolean): ConfigError {
  return new ConfigError(link ? `${path} is a link; a plugin's files must be real files` : `${path} isn't a regular file or folder; a plugin's files must be real files`);
}

class Copy {
  total = 0;
  constructor(readonly source: string) {}

  count(bytes: number): void {
    this.total += bytes;
    if (this.total > MAX_COPY) throw new ConfigError(`${this.source} is over 200 MB`);
  }

  file(input: number, path: string, target: string): void {
    const info = fs.fstatSync(input);
    if (!info.isFile()) throw notReal(path, false);
    const output = fs.openSync(target, WRITE_NEW, 0o600);
    try {
      const buffer = Buffer.alloc(CHUNK);
      for (;;) {
        const read = fs.readSync(input, buffer, 0, CHUNK, null);
        if (read === 0) break;
        this.count(read);
        let written = 0;
        while (written < read) written += fs.writeSync(output, buffer, written, read - written);
      }
      fs.fchmodSync(output, info.mode & 0o7777);
      fs.futimesSync(output, info.atime, info.mtime);
    } finally {
      fs.closeSync(output);
    }
  }

  dir(input: number, path: string, target: string): void {
    const info = fs.fstatSync(input);
    if (!info.isDirectory()) throw notReal(path, false);
    fs.mkdirSync(target);
    for (const raw of listAt(input)) {
      const name = raw.toString("utf8");
      if (!Buffer.from(name, "utf8").equals(raw)) throw new ConfigError(`${path} holds a file name that isn't UTF-8`);
      const from = join(path, name);
      const to = join(target, name);
      let child: number;
      try {
        child = openAt(input, name, READ_FILE);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ELOOP") throw notReal(from, true);
        if (code === "ENXIO" || code === "EOPNOTSUPP") throw notReal(from, false);
        throw osError(error, from);
      }
      try {
        const kind = fs.fstatSync(child);
        if (kind.isDirectory()) this.dir(child, from, to);
        else if (kind.isFile()) this.file(child, from, to);
        else throw notReal(from, false);
      } finally {
        fs.closeSync(child);
      }
    }
    fs.chmodSync(target, info.mode & 0o7777);
    fs.utimesSync(target, info.atime, info.mtime);
  }
}

function withOpen<T>(path: string, flags: number, run: (fd: number) => T): T {
  let fd: number;
  try {
    fd = fs.openSync(path, flags);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOOP") throw notReal(path, true);
    throw osError(error, path);
  }
  try {
    return run(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function copyFile(source: string, target: string): void {
  withOpen(source, READ_FILE, (fd) => new Copy(source).file(fd, source, target));
}

export function copyTree(source: string, target: string): void {
  withOpen(source, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY, (fd) => new Copy(source).dir(fd, source, target));
}

export function verifyCopy(path: string): void {
  const info = fs.lstatSync(path);
  if (info.isSymbolicLink()) throw notReal(path, true);
  if (info.isDirectory()) {
    for (const name of fs.readdirSync(path)) verifyCopy(join(path, name));
    return;
  }
  if (!info.isFile()) throw notReal(path, false);
  if (info.nlink > 1) throw new ConfigError(`${path} is a hard link; a plugin's files must be its own`);
}

class NotImplemented extends Error {}

class KeptAside extends Error {}

function renameExchange(first: string, second: string): void {
  const errno = renamePaths(first, second, true);
  if (errno === 0) return;
  if (ENOTSUP_CODES.has(errno)) throw new NotImplemented();
  throw fromErrno(errno, second);
}

function renameNoReplace(source: string, target: string): void {
  const errno = renamePaths(source, target, false);
  if (errno === 0) return;
  if (errno === ENOSYS) {
    fs.mkdirSync(target);
    fs.renameSync(source, target);
    return;
  }
  throw fromErrno(errno, target);
}

function replaceThroughAside(staged: string, target: string, aside: string): boolean {
  try {
    fs.renameSync(target, aside);
  } catch (error) {
    const wrapped = osError(error, target, aside);
    if (wrapped instanceof OsError && wrapped.notFound) {
      renameNoReplace(staged, target);
      return false;
    }
    throw wrapped;
  }
  try {
    renameNoReplace(staged, target);
  } catch (error) {
    try {
      renameNoReplace(aside, target);
    } catch {
      throw new KeptAside(`${errorText(error)}; the plugin that was installed before couldn't be put back and is kept in ${aside}`);
    }
    throw error;
  }
  return true;
}

function present(path: string): boolean {
  return exists(path) || isSymlink(path);
}

function publish(staged: string, target: string, aside: string, force: boolean): boolean {
  if (force && present(target)) {
    try {
      renameExchange(staged, target);
      return true;
    } catch (error) {
      if (error instanceof OsError && error.errno === ENOENT) {
        renameNoReplace(staged, target);
        return false;
      }
      if (!(error instanceof NotImplemented)) throw error;
    }
    return replaceThroughAside(staged, target, aside);
  }
  renameNoReplace(staged, target);
  return false;
}

function makeStaging(folder: string, name: string): string {
  const letters = "abcdefghijklmnopqrstuvwxyz0123456789_";
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const suffix = [...randomBytes(8)].map((byte) => letters[byte % letters.length]).join("");
    const path = join(folder, `.${name}.${suffix}`);
    try {
      fs.mkdirSync(path, { mode: 0o700 });
      return path;
    } catch (error) {
      const wrapped = osError(error, path);
      if (wrapped instanceof OsError && wrapped.errno === EEXIST) continue;
      throw wrapped;
    }
  }
  throw fromErrno(EEXIST);
}

function removeQuietly(path: string): void {
  try {
    fs.rmSync(path, { recursive: true, force: true });
  } catch {}
}

async function cmdInstall(args: Args, io: Io): Promise<number> {
  try {
    if (resolveRemoteHost() !== null) {
      io.complain("ardia plugins install: installing plugins operates on local files and cannot target a remote host; pass --host local");
      return 1;
    }
  } catch (error) {
    io.complain(`ardia plugins install: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  const source = purePath(expandUser(args["source"] as string));
  let manifest: JsonObject;
  try {
    manifest = readManifest(source);
  } catch (error) {
    io.complain(`ardia plugins install: ${errorText(osError(error))}`);
    return 1;
  }
  const problems = manifestProblems(args, manifest, { allowOfficial: false });
  if (problems.length > 0) {
    for (const problem of problems) io.complain(`ardia plugins install: ${problem}`);
    return 1;
  }
  const name = manifestId(manifest) as string;
  const folder = pluginsFolder(args);
  const target = join(folder, name);
  const force = Boolean(args["force"]);
  if (present(target) && !force) {
    io.complain(`ardia plugins install: ${name} is already installed (--force replaces it)`);
    return 1;
  }
  mkdirs(folder, true, true);
  const staging = makeStaging(folder, name);
  effects.done = true;
  let replacing = false;
  try {
    const staged = join(staging, name);
    try {
      if (isDir(source)) copyTree(source, staged);
      else {
        fs.mkdirSync(staged);
        copyFile(source, join(staged, MANIFEST));
      }
    } catch (error) {
      throw osError(error);
    }
    verifyCopy(staged);
    const copied = readManifest(staged);
    const again = [...manifestProblems(args, copied, { allowOfficial: false }), ...(manifestId(copied) === name ? [] : [`its name changed to ${text(manifestId(copied) ?? null)} while it was copied`])];
    if (again.length > 0) throw new ConfigError(again.join("; "));
    if (force && present(target)) await ask(args, "plugins.disable", new Map<string, Value>([["name", name]]));
    replacing = publish(staged, target, join(staging, "previous"), force);
  } catch (error) {
    if (error instanceof KeptAside) {
      io.complain(`ardia plugins install: ${error.message}`);
      return 1;
    }
    if (error instanceof OsError && error.errno === EEXIST) {
      removeQuietly(staging);
      io.complain(`ardia plugins install: ${name} is already installed (--force replaces it)`);
      return 1;
    }
    const wrapped = osError(error);
    if (wrapped instanceof ConfigError || wrapped instanceof OsError) {
      removeQuietly(staging);
      io.complain(`ardia plugins install: ${errorText(wrapped)}`);
      return 1;
    }
    if (error instanceof CliError) removeQuietly(staging);
    throw error;
  }
  removeQuietly(staging);
  io.say(`${replacing ? "Replaced" : "Installed"} ${name} in ${target}. It's off: turn it on in Ardia's Settings › Plugins, or with ardia plugins enable ${name}.`);
  return 0;
}

function cmdCheck(args: Args, io: Io): number {
  const given = args["target"] as string | undefined;
  const installed = !(given && (given.includes("/") || given.endsWith(".json")));
  let targets: string[];
  if (!installed) targets = [purePath(expandUser(given as string))];
  else if (given) targets = [purePath(join(pluginsFolder(args), given))];
  else {
    const folder = pluginsFolder(args);
    targets = isDir(folder) ? entries(folder).filter(isPluginId).map((name) => join(folder, name)) : [];
  }
  const report: JsonObject[] = [];
  for (const target of targets) {
    let problems: string[];
    try {
      const manifest = readManifest(target);
      problems = manifestProblems(args, manifest, { allowOfficial: !installed });
      const folderName = target.slice(target.lastIndexOf("/") + 1);
      const id = manifestId(manifest);
      const field = manifest.get("manifest") === 3n ? "id" : "name";
      if (installed && id !== folderName) problems.push(`${field} is ${text(id ?? null)}, but its folder is ${folderName}`);
    } catch (error) {
      problems = [errorText(osError(error))];
    }
    report.push(
      new Map<string, Value>([
        ["file", target],
        ["problems", problems],
      ]),
    );
  }
  const ok = report.every((entry) => (entry.get("problems") as Value[]).length === 0);
  if (args["json"]) {
    io.say(
      dumps(
        new Map<string, Value>([
          ["ok", ok],
          ["plugins", report],
        ]),
        "indented",
      ),
    );
  } else {
    for (const entry of report) {
      const problems = entry.get("problems") as string[];
      io.say(shown(`${entry.get("file") as string}: ${problems.length === 0 ? "ok" : ""}`));
      for (const problem of problems) io.say(shown(`  ${problem}`));
    }
  }
  return ok ? 0 : 1;
}

function unreachableExit(failure: Failure, io: Io): number {
  io.noteError(errorCode(failure) ?? "unreachable");
  io.complain(`ardia: ${(failure as { message: string }).message}`);
  return 2;
}

async function cmdRemove(args: Args, io: Io): Promise<number> {
  const name = args["name"] as string;
  const reply = await ask(args, "plugins.remove", new Map<string, Value>([["name", name]]));
  if (reply.ok) {
    io.say(`Removed ${name}.`);
    return 0;
  }
  const failure = reply.failure;
  if (failure.kind === "method") {
    io.complain(`ardia plugins remove: ${failure.message}`);
    return 1;
  }
  if (failure.kind === "unreachable" && failure.sent) {
    io.complain(`ardia plugins remove: Ardia got the request but didn't answer, so ${name} is left as it is. Run this again.`);
    return unreachableExit(failure, io);
  }
  let hasRemoteHost = false;
  try {
    hasRemoteHost = resolveRemoteHost() !== null;
  } catch {
    hasRemoteHost = true;
  }
  if (hasRemoteHost) {
    return unreachableExit(failure, io);
  }
  const target = join(pluginsFolder(args), name);
  if (!isPluginId(name) || !present(target)) {
    io.complain(`ardia plugins remove: there's no plugin ${name}`);
    return 1;
  }
  if (isSymlink(target)) fs.unlinkSync(target);
  else {
    if (!isDir(target)) {
      io.noteError("file_error");
      io.complain(`ardia plugins remove: ${target} isn't a folder; remove it manually`);
      return 1;
    }
    effects.done = true;
    fs.rmSync(target, { recursive: true });
  }
  io.say(`Removed ${name}.`);
  return 0;
}

async function cmdToggle(verb: string, args: Args, io: Io): Promise<number> {
  const name = args["name"] as string;
  const reply = await ask(args, verb === "enable" ? "plugins.enable" : "plugins.disable", new Map<string, Value>([["name", name]]));
  if (!reply.ok) {
    if (reply.failure.kind === "method") {
      io.complain(`ardia plugins ${verb}: ${reply.failure.message}`);
      return 1;
    }
    return unreachableExit(reply.failure, io);
  }
  if (isDict(reply.result) && truthy(reply.result.get("waiting"))) io.say(`Ardia is showing what ${name} gets; turn it on there.`);
  else io.say(`${name} is ${verb === "enable" ? "on" : "off"}.`);
  return 0;
}

async function cmdCall(args: Args, io: Io): Promise<number> {
  let payload: Value = new Map();
  const input = args["input"] as string | undefined;
  if (input !== undefined) {
    try {
      payload = files.parseJson(input);
    } catch (error) {
      if (!(error instanceof JsonDecodeError || error instanceof JsonValueError)) throw error;
      io.complain(`ardia plugins call: the input isn't JSON (${error.message})`);
      return 1;
    }
  }
  const params = new Map<string, Value>([
    ["plugin", args["name"] as string],
    ["tool", args["tool"] as string],
    ["input", payload],
  ]);
  let reply: Reply;
  try {
    reply = await ask(args, "plugins.call", params, CALL_TIMEOUT);
  } catch (error) {
    if (!(error instanceof Unsendable)) throw error;
    io.complain("ardia plugins call: the input has text that can't be sent as UTF-8 (surrogates not allowed)");
    return 1;
  }
  if (!reply.ok) {
    if (reply.failure.kind === "method") {
      io.complain(`ardia plugins call: ${reply.failure.message}`);
      return 1;
    }
    return unreachableExit(reply.failure, io);
  }
  io.say(dumps(reply.result, "indented"));
  return 0;
}

function isRemoteHost(): boolean {
  try {
    return resolveRemoteHost() !== null;
  } catch {
    return true;
  }
}

export async function runPlugins(verb: string, args: Args, io: Io): Promise<number> {
  const where = files.places(args["data_dir"] as string | undefined);
  try {
    switch (verb) {
      case "path":
        io.say(join(where.folder, "plugins"));
        return 0;
      case "list":
        return await cmdList(args, io);
      case "install":
        return await cmdInstall(args, io);
      case "check":
        return cmdCheck(args, io);
      case "remove":
        return await cmdRemove(args, io);
      case "enable":
      case "disable":
        return await cmdToggle(verb, args, io);
      default:
        return await cmdCall(args, io);
    }
  } finally {
    if (!io.broken && (verb === "path" || verb === "check" || !isRemoteHost())) {
      const notice = files.legacyFolderNotice(where);
      if (notice !== undefined) io.complain(`ardia plugins: ${notice}`);
    }
  }
}
