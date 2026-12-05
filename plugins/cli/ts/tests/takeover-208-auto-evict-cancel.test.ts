import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import "./libc-loaded.ts";
import { splitGlobals } from "../src/browse/args.ts";
import { closeFd, takeLock } from "../src/browse/paths.ts";
import { openPersistentSession } from "../src/browse/serve.ts";
import { AUTO_SESSION_CAP, openBrowseDir, readRegistry, writeRegistry } from "../src/browse/session.ts";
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

test("a startup cancelled while it evicts the least recently used automatic session abandons the eviction and leaves that session running", async () => {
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
  let clientClosed = false;
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("data", (chunk: Buffer) => asked.push(chunk.toString("utf8")));
    socket.on("close", () => (clientClosed = true));
  });
  const sockPath = path.join(root, "Browse", `${victim}.sock`);
  await new Promise<void>((resolve) => server.listen(sockPath, () => resolve()));
  fs.chmodSync(sockPath, 0o600);
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const { found } = splitGlobals(["--port", "9", "--data-dir", root, "stdio"]);
  const session = await openPersistentSession(found, new Secrets(), new Call(["stdio"]), null);
  const startup = new AbortController();
  const connecting = session.connect(startup.signal).then(
    () => null,
    (error: unknown) => error,
  );
  await until(() => asked.join("").includes('"close"'), 10_000, "the eviction to ask the least recently used session to close");
  startup.abort();
  const failure = await connecting;
  expect(String(failure)).toContain("cancelled");
  await until(() => clientClosed, 2_000, "the abandoned eviction to hang up on the victim session");
  await until(
    () => {
      const reading = openBrowseDir(root);
      try {
        return !Object.hasOwn(readRegistry(reading.fd).reserved ?? {}, victim);
      } finally {
        closeDir(reading);
      }
    },
    2_000,
    "the victim's eviction reservation to be released",
  );
  const reading = openBrowseDir(root);
  try {
    const registry = readRegistry(reading.fd);
    expect(Object.hasOwn(registry.evicted, victim)).toBe(false);
    expect(Object.hasOwn(registry.sessions, victim)).toBe(true);
  } finally {
    closeDir(reading);
  }
});
