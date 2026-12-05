import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import "./libc-loaded.ts";
import { splitGlobals } from "../src/browse/args.ts";
import { BrowseError } from "../src/browse/errors.ts";
import { closeFd, takeLock } from "../src/browse/paths.ts";
import { openPersistentSession } from "../src/browse/serve.ts";
import { AUTO_SESSION_CAP, AUTO_TOKEN, type AutoRegistry, issueToken, openBrowseDir, readRegistry, reservedAt, type Token, useAutoSession, withoutClaim, withoutSession, withRegistry, writeRegistry } from "../src/browse/session.ts";
import { closeDir } from "../src/privatefs.ts";
import { Secrets } from "../src/redact.ts";
import { Call } from "../src/telemetry.ts";

const cleanups: (() => Promise<void> | void)[] = [];
const savedEnv = { ...process.env };

afterEach(async () => {
  for (const step of cleanups.splice(0).reverse()) await step();
  for (const name of Object.keys(process.env)) if (!(name in savedEnv)) delete process.env[name];
  Object.assign(process.env, savedEnv);
});

async function until(check: () => boolean, ms: number, what: string): Promise<void> {
  const end = performance.now() + ms;
  while (!check()) {
    if (performance.now() > end) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await Bun.sleep(10);
  }
}

type Victim = { root: string; victim: string; keys: string[]; asked: () => number; tokens: () => string[]; hangUps: () => number; answerClose: () => void };

async function fullOfAutomaticSessions(): Promise<Victim> {
  const root = fs.realpathSync(fs.mkdtempSync(path.join("/tmp", "ardia-t208-evict-")));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.chmodSync(root, 0o700);
  fs.mkdirSync(path.join(root, "Browse"), { mode: 0o700 });
  delete process.env["ARDIA_SESSION"];
  delete process.env["AGENT_BROWSER_SESSION"];
  delete process.env["ARDIA_BROWSE_FOR_PLUGIN"];
  process.env["ARDIA_BROWSE_AUTO_SESSION"] = "1";
  process.env["ARDIA_TELEMETRY"] = "off";

  const keys = Array.from({ length: AUTO_SESSION_CAP }, (_, index) => `${"ab".repeat(11)}${String(index).padStart(2, "0")}`);
  const victim = keys[0] as string;
  const now = Math.trunc(Date.now() / 1000);
  const dir = openBrowseDir(root);
  try {
    writeRegistry(dir.fd, { sessions: Object.fromEntries(keys.map((key, index) => [key, now - 1000 + index])), evicted: {}, reserved: {} });
    for (const key of keys) {
      const lock = takeLock(`${key}.lock`, dir.fd);
      if (lock === null) throw new Error(`couldn't hold ${key}.lock`);
      cleanups.push(() => closeFd(lock));
    }
  } finally {
    closeDir(dir);
  }

  const asked: string[] = [];
  let closes = 0;
  const sockets = new Set<net.Socket>();
  let latest: net.Socket | null = null;
  const server = net.createServer((socket) => {
    sockets.add(socket);
    latest = socket;
    socket.on("error", () => {});
    socket.on("data", (chunk: Buffer) => asked.push(chunk.toString("utf8")));
    socket.on("close", () => (closes += 1));
  });
  const sockPath = path.join(root, "Browse", `${victim}.sock`);
  await new Promise<void>((resolve) => server.listen(sockPath, () => resolve()));
  fs.chmodSync(sockPath, 0o600);
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  return {
    root,
    victim,
    keys,
    asked: () => asked.join("").split('"close"').length - 1,
    tokens: () => [...asked.join("").matchAll(/"evict_token":\s*"([0-9a-f.]+)"/g)].map((match) => match[1] as string),
    hangUps: () => closes,
    answerClose: () => {
      (latest as net.Socket | null)?.end(`${JSON.stringify({ exit: 0, out: "", err: "" })}\n`);
    },
  };
}

function registryOf(root: string) {
  const reading = openBrowseDir(root);
  try {
    return readRegistry(reading.fd);
  } finally {
    closeDir(reading);
  }
}

test("a startup cancelled while it evicts the least recently used automatic session abandons the eviction and leaves that session running", async () => {
  const { root, victim, asked, hangUps } = await fullOfAutomaticSessions();
  const { found } = splitGlobals(["--port", "9", "--data-dir", root, "stdio"]);
  const session = await openPersistentSession(found, new Secrets(), new Call(["stdio"]), null);
  const startup = new AbortController();
  const connecting = session.connect(startup.signal).then(
    () => null,
    (error: unknown) => error,
  );
  await until(() => asked() === 1, 10_000, "the eviction to ask the least recently used session to close");
  startup.abort();
  const failure = await connecting;
  expect(String(failure)).toContain("cancelled");
  await until(() => hangUps() === 1, 2_000, "the abandoned eviction to hang up on the victim session");
  await until(() => !Object.hasOwn(registryOf(root).reserved ?? {}, victim), 2_000, "the victim's eviction reservation to be released");
  const registry = registryOf(root);
  expect(Object.hasOwn(registry.evicted, victim)).toBe(false);
  expect(Object.hasOwn(registry.sessions, victim)).toBe(true);
});

test("a startup retried right after a cancelled one waits for its cleanup, then keeps its own registry entry and eviction reservation", async () => {
  const { root, victim, keys, asked, tokens, hangUps } = await fullOfAutomaticSessions();
  const { found } = splitGlobals(["--port", "9", "--data-dir", root, "stdio"]);
  const session = await openPersistentSession(found, new Secrets(), new Call(["stdio"]), null);
  const first = new AbortController();
  const firstConnect = session.connect(first.signal).then(
    () => null,
    (error: unknown) => error,
  );
  await until(() => asked() === 1, 10_000, "the first startup's eviction to ask the victim to close");
  expect(String((registryOf(root).reserved ?? {})[victim])).toBe(tokens()[0] as string);
  first.abort();
  expect(String(await firstConnect)).toContain("cancelled");
  const second = new AbortController();
  const secondConnect = session.connect(second.signal).then(
    () => null,
    (error: unknown) => error,
  );
  let hangUpsWhenAsked = -1;
  await until(
    () => {
      if (asked() < 2) return false;
      if (hangUpsWhenAsked < 0) hangUpsWhenAsked = hangUps();
      return true;
    },
    10_000,
    "the retried startup's own eviction to ask the victim to close",
  );
  expect(hangUpsWhenAsked).toBe(1);
  await Bun.sleep(50);
  const registry = registryOf(root);
  expect(Object.keys(registry.sessions).filter((key) => !keys.includes(key)).length).toBe(1);
  expect(tokens().length).toBe(2);
  expect(String((registry.reserved ?? {})[victim])).toBe(tokens()[1] as string);
  second.abort();
  expect(String(await secondConnect)).toContain("cancelled");
  await until(() => hangUps() === 2, 2_000, "the second abandoned eviction to hang up");
});

test("an independent caller for the same automatic session waits while another caller's eviction is pending, instead of using its provisional entry", async () => {
  const { root, keys, asked } = await fullOfAutomaticSessions();
  const { found } = splitGlobals(["--port", "9", "--data-dir", root, "stdio"]);
  const first = await openPersistentSession(found, new Secrets(), new Call(["stdio"]), null);
  const other = await openPersistentSession(found, new Secrets(), new Call(["stdio"]), null);
  const firstStop = new AbortController();
  const otherStop = new AbortController();
  cleanups.push(() => {
    firstStop.abort();
    otherStop.abort();
  });
  const firstConnect = first.connect(firstStop.signal).then(
    () => "connected",
    (error: unknown) => String(error),
  );
  await until(() => asked() === 1, 10_000, "the first caller's eviction to ask the victim to close");
  let otherOutcome = "pending";
  const otherConnect = other.connect(otherStop.signal).then(
    () => (otherOutcome = "connected"),
    (error: unknown) => (otherOutcome = String(error)),
  );
  await Bun.sleep(300);
  expect(otherOutcome).toBe("pending");
  expect(asked()).toBe(1);
  const own = Object.keys(registryOf(root).sessions).filter((key) => !keys.includes(key));
  expect(own.length).toBe(1);
  expect(Object.hasOwn(registryOf(root).claims ?? {}, own[0] as string)).toBe(true);
  firstStop.abort();
  expect(await firstConnect).toContain("cancelled");
  await until(() => asked() === 2, 10_000, "the waiting caller to run its own eviction once the first one's claim is gone");
  expect(otherOutcome).toBe("pending");
  otherStop.abort();
  await otherConnect;
  expect(otherOutcome).toContain("cancelled");
  await until(() => Object.keys(registryOf(root).claims ?? {}).length === 0, 2_000, "every claim to be released");
});

test("tokens are JSON numbers the previous build reads, count up across releases, and are never issued twice", async () => {
  const { root, victim, keys, asked } = await fullOfAutomaticSessions();
  const now = Math.trunc(Date.now() / 1000);
  const dir = openBrowseDir(root);
  const issued: number[] = [];
  try {
    for (let round = 0; round < 1_500; round += 1) issued.push(issueToken(dir.fd, now));
  } finally {
    closeDir(dir);
  }
  expect(new Set(issued).size).toBe(issued.length);
  expect(issued.every((token, index) => index === 0 || token > (issued[index - 1] as number))).toBe(true);
  expect(issued[0]).toBeGreaterThanOrEqual(now * 1000);
  expect(reservedAt(issued[0] as number)).toBeGreaterThanOrEqual(now);

  const { found } = splitGlobals(["--port", "9", "--data-dir", root, "stdio"]);
  const session = await openPersistentSession(found, new Secrets(), new Call(["stdio"]), null);
  const stop = new AbortController();
  const connecting = session.connect(stop.signal).then(
    () => null,
    (error: unknown) => error,
  );
  await until(() => asked() === 1, 10_000, "the eviction to ask the victim to close");
  const raw = fs.readFileSync(path.join(root, "Browse", ".auto-sessions.json"), "utf8");
  const held = (JSON.parse(raw) as { reserved: Record<string, unknown> }).reserved[victim];
  expect(typeof held).toBe("number");
  expect(Number.isSafeInteger(held)).toBe(true);
  expect(Math.floor((held as number) / 1000) - now).toBeLessThan(5);
  expect(held as number).toBeGreaterThan(issued[issued.length - 1] as number);
  stop.abort();
  await connecting;
  await until(() => !Object.hasOwn(registryOf(root).reserved ?? {}, victim), 2_000, "the reservation to be released");

  const legacy = openBrowseDir(root);
  try {
    const registry = readRegistry(legacy.fd);
    writeRegistry(legacy.fd, { sessions: registry.sessions, evicted: registry.evicted, reserved: registry.reserved ?? {} });
    expect(issueToken(legacy.fd, now)).toBeGreaterThan(held as number);
  } finally {
    closeDir(legacy);
  }
  expect(keys.length).toBe(AUTO_SESSION_CAP);
});

test("a claim belongs to the caller that made it: a same-key caller waits on it, and only the owner's cleanup removes the entry", () => {
  const now = 1_800_000_000;
  const keys = Array.from({ length: AUTO_SESSION_CAP }, (_, index) => `k-${index}`);
  const live = new Set(keys);
  const full: AutoRegistry = { sessions: Object.fromEntries(keys.map((key, index) => [key, now - 500 + index])), evicted: {}, reserved: {}, claims: {} };
  const first = useAutoSession(full, "mine", now, (key) => live.has(key));
  expect(first.evict.length).toBe(1);
  expect(first.claim).not.toBeNull();
  const claim = first.claim as Token;
  expect(first.registry.claims?.["mine"]).toBe(claim);
  const second = useAutoSession(first.registry, "mine", now, (key) => live.has(key));
  expect(second.pending).toBe(true);
  expect(second.registry).toBe(first.registry);
  expect(withoutSession(first.registry, "mine", claim + 1)).toBe(first.registry);
  const cleaned = withoutSession(first.registry, "mine", claim);
  expect(Object.hasOwn(cleaned.sessions, "mine")).toBe(false);
  expect(Object.hasOwn(cleaned.claims ?? {}, "mine")).toBe(false);
  const admitted = withoutClaim(first.registry, "mine", claim);
  expect(Object.hasOwn(admitted.sessions, "mine")).toBe(true);
  expect(Object.hasOwn(admitted.claims ?? {}, "mine")).toBe(false);
  expect(useAutoSession(admitted, "mine", now, (key) => live.has(key)).pending).toBe(false);
  const expired = useAutoSession(first.registry, "mine", now + 1000, (key) => live.has(key));
  expect(expired.pending).toBe(false);
});

test("an eviction that throws releases the caller's claim, its entry and the victim's reservation", async () => {
  const { root, victim, keys } = await fullOfAutomaticSessions();
  process.env["AGENT_BROWSER_DEFAULT_TIMEOUT"] = "not a number";
  const { found } = splitGlobals(["--port", "9", "--data-dir", root, "stdio"]);
  const session = await openPersistentSession(found, new Secrets(), new Call(["stdio"]), null);
  const stop = new AbortController();
  cleanups.push(() => stop.abort());
  const failure = await session.connect(stop.signal).then(
    () => null,
    (error: unknown) => error,
  );
  expect(failure).not.toBeNull();
  const registry = registryOf(root);
  expect(registry.claims ?? {}).toEqual({});
  expect(Object.hasOwn(registry.reserved ?? {}, victim)).toBe(false);
  expect(Object.keys(registry.sessions).filter((key) => !keys.includes(key))).toEqual([]);
  expect(Object.hasOwn(registry.sessions, victim)).toBe(true);
});

test("a caller whose claim was taken over while it evicted fails without starting a session, and leaves the new owner's entry", async () => {
  const { root, keys, asked, answerClose } = await fullOfAutomaticSessions();
  const { found } = splitGlobals(["--port", "9", "--data-dir", root, "stdio"]);
  const session = await openPersistentSession(found, new Secrets(), new Call(["stdio"]), null);
  const stop = new AbortController();
  cleanups.push(() => stop.abort());
  const connecting = session.connect(stop.signal).then(
    () => "connected",
    (error: unknown) => String(error),
  );
  await until(() => asked() === 1, 10_000, "the eviction to ask the victim to close");
  const own = Object.keys(registryOf(root).sessions).find((key) => !keys.includes(key)) as string;
  const takeover = (registryOf(root).claims?.[own] as number) + 1;
  const dir = openBrowseDir(root);
  try {
    withRegistry(dir, (registry) => ({ registry: { ...registry, claims: { ...(registry.claims ?? {}), [own]: takeover } }, value: null }));
  } finally {
    closeDir(dir);
  }
  answerClose();
  const outcome = await connecting;
  expect(outcome).toContain("took over");
  const registry = registryOf(root);
  expect(registry.claims?.[own]).toBe(takeover);
  expect(Object.hasOwn(registry.sessions, own)).toBe(true);
});

describe("the token counter fails closed instead of starting over", () => {
  const counterRoot = () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join("/tmp", "ardia-t208-token-")));
    cleanups.push(() => {
      fs.chmodSync(path.join(root, "Browse"), 0o700);
      fs.rmSync(root, { recursive: true, force: true });
    });
    fs.chmodSync(root, 0o700);
    fs.mkdirSync(path.join(root, "Browse"), { mode: 0o700 });
    return root;
  };
  const issueIn = (root: string) => {
    const dir = openBrowseDir(root);
    try {
      return issueToken(dir.fd, 1_800_000_000);
    } finally {
      closeDir(dir);
    }
  };
  const refusal = (root: string) => {
    try {
      issueIn(root);
    } catch (error) {
      return error;
    }
    return null;
  };

  test("a missing counter starts at the current second", () => {
    const root = counterRoot();
    expect(issueIn(root)).toBe(1_800_000_000_000);
    expect(issueIn(root)).toBe(1_800_000_000_001);
  });

  for (const [label, text] of [
    ["text", "abc"],
    ["a fraction", "1800000000000.5"],
    ["a negative number", "-1"],
    ["leading zeros", "007"],
    ["trailing space", "1800000000000 "],
    ["an unsafe integer", "9007199254740993"],
    ["the largest safe integer, with no room left", String(Number.MAX_SAFE_INTEGER)],
  ] as const) {
    test(`a counter holding ${label} is refused and left as it was`, () => {
      const root = counterRoot();
      const file = path.join(root, "Browse", AUTO_TOKEN);
      fs.writeFileSync(file, text, { mode: 0o600 });
      const error = refusal(root);
      expect(error).toBeInstanceOf(BrowseError);
      expect((error as BrowseError).code).toBe("session_registry");
      expect(fs.readFileSync(file, "utf8")).toBe(text);
    });
  }

  test("a counter that can't be read is refused, not treated as missing", () => {
    const root = counterRoot();
    fs.mkdirSync(path.join(root, "Browse", AUTO_TOKEN), { mode: 0o700 });
    const error = refusal(root);
    expect(error).toBeInstanceOf(BrowseError);
    expect((error as BrowseError).code).toBe("session_registry");
    expect(fs.statSync(path.join(root, "Browse", AUTO_TOKEN)).isDirectory()).toBe(true);
  });

  test("a counter that can't be written is refused, and keeps its value", () => {
    const root = counterRoot();
    const file = path.join(root, "Browse", AUTO_TOKEN);
    fs.writeFileSync(file, "1800000000005", { mode: 0o600 });
    fs.chmodSync(path.join(root, "Browse"), 0o500);
    const error = refusal(root);
    fs.chmodSync(path.join(root, "Browse"), 0o700);
    expect(error).toBeInstanceOf(BrowseError);
    expect((error as BrowseError).code).toBe("session_registry");
    expect(fs.readFileSync(file, "utf8")).toBe("1800000000005");
  });
});

test("an admission whose token counter is corrupt fails without reserving a victim or registering itself", async () => {
  const { root, victim, keys, asked } = await fullOfAutomaticSessions();
  fs.writeFileSync(path.join(root, "Browse", AUTO_TOKEN), "not a number", { mode: 0o600 });
  const { found } = splitGlobals(["--port", "9", "--data-dir", root, "stdio"]);
  const session = await openPersistentSession(found, new Secrets(), new Call(["stdio"]), null);
  const stop = new AbortController();
  cleanups.push(() => stop.abort());
  const failure = await session.connect(stop.signal).then(
    () => null,
    (error: unknown) => error,
  );
  expect(failure).toBeInstanceOf(BrowseError);
  expect((failure as BrowseError).code).toBe("session_registry");
  expect(asked()).toBe(0);
  const registry = registryOf(root);
  expect(Object.hasOwn(registry.reserved ?? {}, victim)).toBe(false);
  expect(Object.keys(registry.sessions).filter((key) => !keys.includes(key))).toEqual([]);
});
