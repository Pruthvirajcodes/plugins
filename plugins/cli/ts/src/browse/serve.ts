import { closeSync, writeSync } from "node:fs";
import { dumps, Float, type JsonObject, object, type Value } from "../json.ts";
import { truthy as pyTruthy } from "../py.ts";
import { codePoints, joinCodePoints } from "../pystr.ts";
import { interrupted, interruptSubscription } from "../control.ts";
import { routedCaller } from "../routed.ts";
import { type Call, shareable } from "../telemetry.ts";
import { noGet } from "./answer.ts";
import { type Found, parseDuration, Usage } from "./args.ts";
import { answerDeadline } from "./deadline.ts";
import { BrowseError, builtinCrash, PythonCrash, unreachable } from "./errors.ts";
import { Absent, CONNECT_WAIT_MS, connect, exchange, Interrupted, type Link, Stalled } from "./exchange.ts";
import { encodeError } from "./output.ts";
import { loadAnswer } from "./pyjson.ts";
import type { Secrets } from "../redact.ts";
import { agentEnv, endpointChoice, endpointKey, envSession, namespaceName, optionsFrom, rootOf, sessionKey, sessionName, sessionOwner, splitUrl, urlsWithSecrets } from "./request.ts";
import { closeDir } from "../privatefs.ts";
import { AUTO_SESSION_CAP, checkSocket, deriveAutoSession, EVICT_TOKEN, withoutClaim, withoutSession, NoDaemon, openBrowseDir, osFailure, type Reservation, reservationHolds, resetNotice, settleEviction, type Token, issueToken, useAutoSession, withRegistry } from "./session.ts";
import { lockHeld } from "./paths.ts";
import { truthy as argTruthy } from "./args.ts";
import { awaitDaemon, type DaemonChoice, DaemonDidNotStart, spawnDaemon } from "./daemon/spawn.ts";
import { decodeLocale, decodeStdin, pythonStdioErrors, readStdin, stdinState } from "./stdio.ts";
import { TAKES_OUT } from "./tables.ts";
import { liveSessions, readStdinNote, readStdinUrls, runLocal, scriptSource, servesHere } from "./local.ts";
import { answerOf, checkCdpFlags, checkCdpParams, daemonErrors, expandScriptPath, localAnswer, readCdpStdin, readsNamedUrls } from "./local-answer.ts";
import { Result } from "./daemon/render.ts";

export const ANSWER_JSON_DEPTH = 9995;
const MAX_REQUEST = 16 * 1024 * 1024;
const SURROGATES = /[\ud800-\udfff]/;
const BESIDE_PREFIX = 59;

export class HandBack extends Error {}

function evalCodeGiven(args: readonly string[]): boolean {
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index] as string;
    if (["--out", "--timeout", "--max-output"].includes(token)) {
      index += 1;
      continue;
    }
    if (!token.startsWith("-") || token === "-") return true;
  }
  return false;
}

function wantsStdin(command: string, args: readonly string[]): boolean {
  if ((command === "eval" || command === "addinitscript") && args.includes("--stdin")) return true;
  const wants = command === "eval" ? !evalCodeGiven(args) : command === "batch" && args.every((arg) => arg.startsWith("--"));
  if (!wants) return false;
  const state = stdinState();
  if (state === "closed") throw builtinCrash("AttributeError", `'NoneType' object has no attribute '${args.includes("--stdin") && command !== "batch" ? "read" : "isatty"}'`);
  return state !== "tty";
}

export function handedBack(rest: readonly string[], browse: readonly string[]): string | undefined {
  const command = rest[0] as string;
  if (TAKES_OUT.includes(command) && browse.some((token) => token === "--out" || token.startsWith("--out="))) return "--out runs on Python";
  return undefined;
}

function checkIdle(found: Found): void {
  const idle = found.value("idle_timeout") || process.env.AGENT_BROWSER_IDLE_TIMEOUT_MS;
  if (!idle) return;
  const parsed = parseDuration(idle);
  if ("invalid" in parsed) throw new Usage("--idle-timeout takes 10s, 3m, 1h or milliseconds");
  if ("infinite" in parsed) throw builtinCrash("OverflowError", "cannot convert float infinity to integer");
}

async function openSession(root: string, key: string, deadline = performance.now() + CONNECT_WAIT_MS): Promise<Link> {
  const dir = openBrowseDir(root);
  try {
    checkSocket(dir, `${key}.sock`);
    return await connect(dir, `${key}.sock`, deadline);
  } catch (error) {
    if (error instanceof Absent) throw new NoDaemon("the socket refused the connection");
    throw error;
  } finally {
    closeDir(dir);
  }
}

async function openIfLive(root: string, key: string): Promise<Link | null> {
  try {
    return await openSession(root, key);
  } catch (error) {
    if (error instanceof NoDaemon) return null;
    throw error;
  }
}

type Start = { root: string; key: string; config: JsonObject; python: string | null; call: Call; signal?: AbortSignal | null };

async function ensureSession(start: Start): Promise<Link> {
  const live = await openIfLive(start.root, start.key);
  if (live !== null) return live;
  if (start.signal?.aborted) throw unreachable("the ardia browse daemon start was cancelled");
  const choice: DaemonChoice = { kind: "ts", program: process.execPath };
  const dir = openBrowseDir(start.root);
  try {
    const started = performance.now();
    const link = await awaitDaemon(dir.fd, start.key, spawnDaemon(dir.fd, start.key, start.config, choice), () => openIfLive(start.root, start.key), undefined, start.signal ?? null);
    start.call.metrics.set("daemon_spawned", true);
    start.call.metrics.set("daemon_start_ms", new Float(performance.now() - started));
    return link;
  } catch (error) {
    if (error instanceof DaemonDidNotStart) throw unreachable(error.message);
    throw error;
  } finally {
    closeDir(dir);
  }
}

function endpointLabel(ws: string | undefined, port: bigint | undefined): string {
  const url = ws ? ws : port !== undefined ? undefined : process.env.ARDIA_CDP_URL;
  if (url) {
    const parts = splitUrl(url);
    return `${parts.netloc.slice(parts.netloc.lastIndexOf("@") + 1)}${parts.path}`;
  }
  return port !== undefined ? `--port ${port}` : "Ardia";
}

const STDIN_READY_FD = "ARDIA_TEST_STDIN_READY_FD";

function sayReadingStdin(): void {
  const named = process.env[STDIN_READY_FD] ?? "";
  if (!/^[0-9]{1,5}$/.test(named) || Number(named) < 3) return;
  try {
    writeSync(Number(named), "r");
    closeSync(Number(named));
  } catch {}
}

function oversizedRequest(): BrowseError {
  return unreachable("the ardia browse daemon closed the connection before taking the command (see the session log)");
}

function requestLine(payload: JsonObject): Buffer | PythonCrash {
  const line = `${dumps(payload, "spaced")}\n`;
  const refused = SURROGATES.test(line) ? encodeError(codePoints(line)) : undefined;
  if (refused !== undefined) return refused;
  const bytes = Buffer.from(line, "utf8");
  if (bytes.length - 1 > MAX_REQUEST) throw oversizedRequest();
  return bytes;
}

async function ask(socket: Link, payload: JsonObject, rest: string[], timeout: Value, call: Call, patient = false, built?: Buffer | PythonCrash): Promise<JsonObject> {
  const seconds = answerDeadline(rest, timeout, patient);
  if (seconds instanceof PythonCrash) {
    socket.destroy();
    throw seconds;
  }
  let line: Buffer | PythonCrash;
  try {
    line = built ?? requestLine(payload);
  } catch (error) {
    socket.destroy();
    throw error;
  }
  if (line instanceof PythonCrash) {
    socket.destroy();
    throw line;
  }
  let raw: Buffer;
  try {
    raw = await exchange(socket, line, rest[0] as string, seconds);
  } catch (error) {
    if (error instanceof Stalled) call.metrics.set("daemon_answer_timed_out", true);
    throw error;
  }
  const answer = loadAnswer(raw, ANSWER_JSON_DEPTH);
  if (answer instanceof PythonCrash) throw answer;
  if (!(answer instanceof Map)) throw noGet(answer);
  return answer;
}

type Beside = { root: string; namespace: string; keySource: string; session: string; timeout: Value; config: JsonObject; python: string | null };

async function readBeside(payload: JsonObject, rest: string[], beside: Beside, call: Call): Promise<JsonObject> {
  const name = `${joinCodePoints(codePoints(beside.session).slice(0, BESIDE_PREFIX))}-side`;
  const key = sessionKey(beside.namespace, beside.keySource, name);
  const config = new Map(beside.config);
  config.set("session", name);
  config.set("key", key);
  config.set("owner", sessionOwner(beside.namespace, beside.keySource, name, process.env.ARDIA_BROWSE_FOR_PLUGIN === "1"));
  let socket: Link;
  try {
    socket = await ensureSession({ root: beside.root, key, config, python: beside.python, call });
  } catch (error) {
    if (!(error instanceof NoDaemon)) throw error;
    throw unreachable("the ardia browse daemon asked to run this beside a busy session, and that session's side daemon isn't running");
  }
  const options = new Map(payload.get("options") as JsonObject);
  options.set("_session", name);
  const request: JsonObject = new Map(payload);
  request.set("options", options);
  request.delete("beside_if_busy");
  request.set("patient_queue", true);
  const answer = await ask(socket, request, rest, beside.timeout, call, true);
  const metrics = answer.get("metrics");
  if (metrics === undefined) answer.set("metrics", new Map([["read_beside_busy", true]]));
  else if (metrics instanceof Map) metrics.set("read_beside_busy", true);
  else throw builtinCrash("TypeError", `'${Array.isArray(metrics) ? "list" : typeof metrics === "string" ? "str" : "int"}' object does not support item assignment`);
  return answer;
}

async function closeAll(root: string, options: Record<string, unknown>, timeout: Value, call: Call): Promise<JsonObject> {
  const closed: string[] = [];
  for (const row of liveSessions(root)) {
    let socket: Link;
    try {
      socket = await openSession(root, row.key);
    } catch (error) {
      if (error instanceof NoDaemon) continue;
      throw error;
    }
    try {
      await ask(socket, object([["argv", ["close"]], ["options", new Map()], ["cwd", process.cwd()], ["env", new Map()], ["stdin", null]]), ["close"], timeout, call);
      closed.push(row.session);
    } catch (error) {
      if (!(error instanceof BrowseError)) throw error;
    }
  }
  return answerOf(options, new Result({ closed }, `✓ Closed ${closed.length} session${closed.length !== 1 ? "s" : ""}`), null);
}

export function autoSessionsOn(found: Found): boolean {
  if (found.value("session") || envSession()) return false;
  if (process.env.ARDIA_BROWSE_FOR_PLUGIN === "1") return false;
  const given = process.env.ARDIA_BROWSE_AUTO_SESSION;
  return given === undefined || given === "" || argTruthy(given);
}

export type Auto = { session: string; notice: string | null };

async function evictSession(root: string, victim: Reservation, timeout: Value, call: Call, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return false;
  const socket = await openIfLive(root, victim.id).catch(() => null);
  if (socket === null) return false;
  if (signal?.aborted) {
    socket.destroy();
    return false;
  }
  const abort = () => {
    socket.destroy();
    socket.ended("ECANCELED");
  };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    const options = new Map<string, Value>([[EVICT_TOKEN, String(victim.token)]]);
    const answer = await ask(socket, object([["argv", ["close"]], ["options", options], ["cwd", process.cwd()], ["env", new Map()], ["stdin", null]]), ["close"], timeout, call);
    return !signal?.aborted && answer.get("exit") === 0n;
  } catch (error) {
    if (signal?.aborted) return false;
    if (!(error instanceof BrowseError)) throw error;
    return false;
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}

function registryIn<T>(root: string, change: Parameters<typeof withRegistry<T>>[1]): T | null {
  const dir = openBrowseDir(root);
  try {
    return withRegistry(dir, change);
  } catch (error) {
    if (error instanceof BrowseError) throw error;
    return null;
  } finally {
    closeDir(dir);
  }
}

export async function claimAutoSession(root: string, namespace: string, keySource: string, timeout: Value, call: Call, id: string, signal?: AbortSignal): Promise<Auto> {
  return (await autoSession(root, namespace, keySource, timeout, call, id, signal)) as Auto;
}

const CLAIM_POLL_MS = 25;

function claimWait(signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const subscribe = interruptSubscription();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = (error: unknown) => {
      if (timer !== undefined) clearTimeout(timer);
      subscribe(undefined);
      signal?.removeEventListener("abort", onAbort);
      reject(error);
    };
    const onAbort = () => stop(new BrowseError("cancelled", 130, "interrupted"));
    const onInterrupt = () => stop(new Interrupted());
    if (signal?.aborted) {
      onAbort();
      return;
    }
    if (interrupted()) {
      onInterrupt();
      return;
    }
    subscribe(onInterrupt);
    signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => {
      subscribe(undefined);
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, CLAIM_POLL_MS);
  });
}

function quietly(step: () => void): void {
  try {
    step();
  } catch {}
}

async function autoSession(root: string, namespace: string, keySource: string, timeout: Value, call: Call, given: string | null = null, signal?: AbortSignal): Promise<Auto | null> {
  if (signal?.aborted) throw new BrowseError("cancelled", 130, "interrupted");
  const id = given ?? deriveAutoSession(process.cwd());
  if (id === null) return null;
  const daemonKey = sessionKey(namespace, keySource, id);
  const now = () => Math.trunc(Date.now() / 1000);
  let used: { reset: boolean; evict: Reservation[]; overCap: boolean; pending: boolean; claim: Token | null } | null;
  for (;;) {
    const dir = openBrowseDir(root);
    const live = (key: string) => lockHeld(`${key}.lock`, dir.fd);
    try {
      used = registryIn(root, (registry) => {
        const next = useAutoSession(registry, daemonKey, now(), live, AUTO_SESSION_CAP, () => issueToken(dir.fd, now()));
        return { registry: next.pending ? null : next.registry, value: { reset: next.reset, evict: next.evict, overCap: next.overCap, pending: next.pending, claim: next.claim } };
      });
    } finally {
      closeDir(dir);
    }
    if (!used?.pending) break;
    await claimWait(signal);
  }
  const claim = used?.claim ?? null;
  if (used?.overCap) {
    throw new BrowseError(
      `All ${AUTO_SESSION_CAP} automatic sessions are open and none can be closed right now (they're starting or busy); wait a moment, close one with \`ardia browse close\`, or name a session with --session`,
      1,
      "session_limit",
    );
  }
  const victims = used?.evict ?? [];
  const unsettled = new Map(victims.map((victim): [Reservation, boolean] => [victim, false]));
  const settle = (victim: Reservation, closed: boolean): void => {
    if (registryIn(root, (registry) => ({ registry: settleEviction(registry, victim, closed, now()), value: true })) === true) unsettled.delete(victim);
  };
  let admitted = false;
  try {
    let refused = false;
    for (const victim of victims) {
      if (signal?.aborted) throw new BrowseError("cancelled", 130, "interrupted");
      const stillReserved = registryIn(root, (registry) => ({ registry: null, value: reservationHolds(registry, victim.id, victim.token, now()) }));
      const closed = stillReserved === true && !signal?.aborted && (await evictSession(root, victim, timeout, call, signal));
      if (!closed) refused = true;
      unsettled.set(victim, closed);
      settle(victim, closed);
    }
    if (signal?.aborted) throw new BrowseError("cancelled", 130, "interrupted");
    if (refused) {
      throw new BrowseError(
        `All ${AUTO_SESSION_CAP} automatic sessions are open and the least recently used one is still busy, so no new session was started; try again, or name a session with --session`,
        1,
        "session_busy",
      );
    }
    if (claim !== null) {
      const kept = registryIn(root, (registry) => (registry.claims?.[daemonKey] === claim ? { registry: withoutClaim(registry, daemonKey, claim), value: true } : { registry: null, value: false }));
      if (kept !== true) {
        throw new BrowseError(
          `Another command took over automatic session ${id} while this one was making room for it, so no new session was started; try again, or name a session with --session`,
          1,
          "session_busy",
        );
      }
    }
    admitted = true;
  } finally {
    for (const [victim, closed] of [...unsettled]) quietly(() => settle(victim, closed));
    if (!admitted && claim !== null) quietly(() => registryIn(root, (registry) => ({ registry: withoutSession(registry, daemonKey, claim), value: null })));
  }
  call.metrics.set("session_auto", true);
  const reset = used?.reset ?? false;
  if (reset) call.metrics.set("session_reset", true);
  return { session: id, notice: reset ? resetNotice(id) : null };
}

export async function roundTrip(found: Found, rest: string[], secrets: Secrets, call: Call, python: string | null): Promise<JsonObject> {
  const { entries: options, timeout } = optionsFrom(found);
  let session = sessionName(found);
  const namespace = namespaceName(found);
  const chosen = endpointChoice(found);
  const endpoint = chosen;
  for (const secret of urlsWithSecrets(endpoint.ws)) secrets.add(secret);
  const root = rootOf(endpoint);
  const keySource = endpointKey(endpoint, root);
  const rawCommand = rest[0] as string;
  if (rawCommand === "repl") rest = ["script", "--repl", ...rest.slice(1)];
  const command = rest[0] as string;
  if (command === "script" && rest.slice(1).some((arg) => arg === "--repl" || arg === "--persist") && found.flag("content_boundaries") !== true) {
    options.set("compact_boundaries", true);
  }
  const auto = autoSessionsOn(found) && (command === "session" || !servesHere(command, rest.slice(1))) ? await autoSession(root, namespace, keySource, timeout, call) : null;
  if (auto !== null) session = auto.session;
  options.set("_session", session);
  const stdinWanted = wantsStdin(command, rest.slice(1));
  const errors = stdinWanted ? pythonStdioErrors() : "strict";
  checkIdle(found);
  const key = sessionKey(namespace, keySource, session, process.env.ARDIA_BROWSE_FOR_PLUGIN === "1");
  const args = rest.slice(1);
  const withNotice = (answer: JsonObject): JsonObject => {
    if (auto?.notice) answer.set("err", `${auto.notice}\n${typeof answer.get("err") === "string" ? answer.get("err") : ""}`);
    return answer;
  };
  const plainOptions = Object.fromEntries(options) as Record<string, unknown>;
  if (servesHere(command, args)) {
    const local = await localAnswer(() => runLocal(command, args, root, plainOptions, process.cwd()), plainOptions);
    if (local !== undefined) return local;
  }
  let stdin: Value = null;
  const cdpFlags = command === "cdp" ? await daemonErrors(() => checkCdpFlags(args), plainOptions) : {};
  if (cdpFlags instanceof Map) return cdpFlags;
  if (command === "notes" && args.includes("-")) stdin = await daemonErrors(() => readStdinNote(), plainOptions);
  else if (command === "cdp" && cdpFlags["params"] === "-") stdin = await daemonErrors(() => readCdpStdin(), plainOptions);
  else if (command === "read") stdin = await daemonErrors(() => readStdinUrls(args), plainOptions);
  if (stdin instanceof Map) return stdin;
  if (command === "cdp") {
    const refused = await daemonErrors(() => checkCdpParams(cdpFlags, stdin as string | null), plainOptions);
    if (refused instanceof Map) return refused;
  } else if (command === "script") {
    stdin = await daemonErrors(() => scriptSource(args, process.cwd(), expandScriptPath), plainOptions);
    if (stdin instanceof Map) return stdin;
  }
  if (command === "close" && args.includes("--all")) return closeAll(root, plainOptions, timeout, call);
  if (stdinWanted) {
    sayReadingStdin();
    const raw = await readStdin(MAX_REQUEST);
    if (!(raw instanceof Buffer)) throw osFailure(raw);
    if (raw.length > MAX_REQUEST) throw oversizedRequest();
    const text = errors === undefined ? decodeLocale(raw) : decodeStdin(raw, errors);
    if (text instanceof PythonCrash) throw text;
    stdin = text;
  }
  const payload = object([
    ["argv", rest],
    ["options", options],
    ["cwd", process.cwd()],
    ["env", agentEnv()],
    ["stdin", stdin],
    ["telemetry", shareable()],
    ["caller", routedCaller()],
  ]);
  if (command === "read" && readsNamedUrls(args)) payload.set("beside_if_busy", true);
  const line = requestLine(payload);
  const idle = found.value("idle_timeout") || process.env.AGENT_BROWSER_IDLE_TIMEOUT_MS;
  const idleMs = idle ? parseDuration(idle) : null;
  const config = object([
    ["session", session],
    ["namespace", namespace],
    ["key", key],
    ["data_root", root],
    ["ws", endpoint.ws ?? null],
    ["port", endpoint.port ?? null],
    ["data_dir", endpoint.dataDir ?? null],
    ["endpoint_label", endpointLabel(endpoint.ws, endpoint.port)],
    ["idle_timeout_ms", idleMs !== null && "ms" in idleMs ? idleMs.ms : null],
    ["debug", Boolean(found.flag("debug"))],
    ["no_auto_dialog", options.get("no_auto_dialog") ?? false],
    ["pin_tab", options.get("pin_tab") ?? null],
    ["for_plugin", process.env.ARDIA_BROWSE_FOR_PLUGIN === "1"],
    ["owner", sessionOwner(namespace, keySource, session, process.env.ARDIA_BROWSE_FOR_PLUGIN === "1")],
  ]);
  const socket = await ensureSession({ root, key, config, python, call });
  let answer = await ask(socket, payload, rest, timeout, call, false, line);
  if (pyTruthy(answer.get("busy_elsewhere"))) answer = await readBeside(payload, rest, { root, namespace, keySource, session, timeout, config, python }, call);
  return withNotice(answer);
}

export type PersistentSession = {
  connect: (signal?: AbortSignal | null) => Promise<Link>;
  options: Record<string, unknown>;
  session: () => string;
  isAuto: () => boolean;
};

export async function openPersistentSession(found: Found, secrets: Secrets, call: Call, python: string | null): Promise<PersistentSession> {
  const { entries: options, timeout } = optionsFrom(found);
  const initialSession = sessionName(found);
  const namespace = namespaceName(found);
  const endpoint = endpointChoice(found);
  for (const secret of urlsWithSecrets(endpoint.ws)) secrets.add(secret);
  const root = rootOf(endpoint);
  const keySource = endpointKey(endpoint, root);
  const useAuto = autoSessionsOn(found);
  checkIdle(found);
  const idle = found.value("idle_timeout") || process.env.AGENT_BROWSER_IDLE_TIMEOUT_MS;
  const idleMs = idle ? parseDuration(idle) : null;
  const forPlugin = process.env.ARDIA_BROWSE_FOR_PLUGIN === "1";
  const debug = Boolean(found.flag("debug"));
  const noAutoDialog = options.get("no_auto_dialog") ?? false;
  const pinTab = options.get("pin_tab") ?? null;
  const plainOptions: Record<string, unknown> = {};
  for (const [k, v] of options) plainOptions[k] = typeof v === "bigint" ? Number(v) : v;
  type Target = { session: string; isAuto: boolean; key: string; config: Map<string, Value> };
  type Resolution = { promise: Promise<Target>; waiters: number; stop: AbortController };
  let resolved: Target | null = null;
  let resolving: Resolution | null = null;
  const cancelled = () => new BrowseError("cancelled", 130, "interrupted");
  const startResolution = (): Resolution => {
    const stop = new AbortController();
    const resolution: Resolution = {
      waiters: 0,
      stop,
      promise: (async () => {
        const auto = useAuto ? await autoSession(root, namespace, keySource, timeout, call, null, stop.signal) : null;
        const session = auto !== null ? auto.session : initialSession;
        const key = sessionKey(namespace, keySource, session, forPlugin);
        const config = object([
          ["session", session],
          ["namespace", namespace],
          ["key", key],
          ["data_root", root],
          ["ws", endpoint.ws ?? null],
          ["port", endpoint.port ?? null],
          ["data_dir", endpoint.dataDir ?? null],
          ["endpoint_label", endpointLabel(endpoint.ws, endpoint.port)],
          ["idle_timeout_ms", idleMs !== null && "ms" in idleMs ? idleMs.ms : null],
          ["debug", debug],
          ["no_auto_dialog", noAutoDialog],
          ["pin_tab", pinTab],
          ["for_plugin", forPlugin],
          ["owner", sessionOwner(namespace, keySource, session, forPlugin)],
        ]);
        resolved = { session, isAuto: auto !== null, key, config };
        return resolved;
      })().finally(() => {
        if (resolving === resolution) resolving = null;
      }),
    };
    resolution.promise.catch(() => {});
    return resolution;
  };
  const settledOrCancelled = (resolution: Resolution, signal: AbortSignal | null): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      const onAbort = () => reject(cancelled());
      signal?.addEventListener("abort", onAbort, { once: true });
      resolution.promise.then(
        () => resolve(),
        () => resolve(),
      );
      void resolution.promise.catch(() => undefined).then(() => signal?.removeEventListener("abort", onAbort));
    });
  const resolveTarget = async (signal: AbortSignal | null): Promise<Target> => {
    if (!useAuto && resolved !== null) return resolved;
    for (;;) {
      if (signal?.aborted) throw cancelled();
      if (resolving === null) resolving = startResolution();
      if (!resolving.stop.signal.aborted) break;
      const abandoned = resolving;
      await settledOrCancelled(abandoned, signal);
      if (resolving === abandoned) resolving = null;
    }
    const resolution = resolving;
    resolution.waiters += 1;
    let detach = () => {};
    try {
      if (signal === null) return await resolution.promise;
      return await new Promise<Target>((resolve, reject) => {
        const onAbort = () => reject(cancelled());
        signal.addEventListener("abort", onAbort, { once: true });
        detach = () => signal.removeEventListener("abort", onAbort);
        resolution.promise.then(resolve, reject);
      });
    } finally {
      detach();
      resolution.waiters -= 1;
      if (resolution.waiters === 0 && signal?.aborted && !resolution.stop.signal.aborted) resolution.stop.abort();
    }
  };
  return {
    connect: async (signal?: AbortSignal | null) => {
      const target = await resolveTarget(signal ?? null);
      return ensureSession({ root, key: target.key, config: target.config, python, call, signal: signal ?? null });
    },
    options: plainOptions,
    session: () => resolved?.session ?? initialSession,
    isAuto: () => resolved?.isAuto ?? useAuto,
  };
}
