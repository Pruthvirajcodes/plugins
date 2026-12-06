import { afterEach, expect, mock, test } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import "./libc-loaded.ts";
import * as session from "../src/browse/session.ts";

const realSettle = session.settleEviction;
let failNextSettle = false;
let settleCalls = 0;

mock.module("../src/browse/session.ts", () => ({
  ...session,
  settleEviction: (...args: Parameters<typeof realSettle>) => {
    settleCalls += 1;
    if (failNextSettle) {
      failNextSettle = false;
      throw new Error("injected registry write failure");
    }
    return realSettle(...args);
  },
}));

const { splitGlobals } = await import("../src/browse/args.ts");
const { closeFd, takeLock } = await import("../src/browse/paths.ts");
const { openPersistentSession } = await import("../src/browse/serve.ts");
const { closeDir } = await import("../src/privatefs.ts");
const { Secrets } = await import("../src/redact.ts");
const { Call } = await import("../src/telemetry.ts");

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

test("a settlement whose registry write fails is retried by cleanup, so the victim's reservation never outlives the eviction", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join("/tmp", "ardia-t208-settle-")));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.chmodSync(root, 0o700);
  fs.mkdirSync(path.join(root, "Browse"), { mode: 0o700 });
  delete process.env["ARDIA_SESSION"];
  delete process.env["AGENT_BROWSER_SESSION"];
  delete process.env["ARDIA_BROWSE_FOR_PLUGIN"];
  process.env["ARDIA_BROWSE_AUTO_SESSION"] = "1";
  process.env["ARDIA_TELEMETRY"] = "off";

  const keys = Array.from({ length: session.AUTO_SESSION_CAP }, (_, index) => `${"cd".repeat(11)}${String(index).padStart(2, "0")}`);
  const victim = keys[0] as string;
  const now = Math.trunc(Date.now() / 1000);
  const dir = session.openBrowseDir(root);
  try {
    session.writeRegistry(dir.fd, { sessions: Object.fromEntries(keys.map((key, index) => [key, now - 1000 + index])), evicted: {}, reserved: {} });
    for (const key of keys) {
      const lock = takeLock(`${key}.lock`, dir.fd);
      if (lock === null) throw new Error(`couldn't hold ${key}.lock`);
      cleanups.push(() => closeFd(lock));
    }
  } finally {
    closeDir(dir);
  }

  const sockets = new Set<net.Socket>();
  let asked = 0;
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("data", (chunk: Buffer) => {
      if (!chunk.toString("utf8").includes('"close"')) return;
      asked += 1;
      failNextSettle = true;
      socket.end(`${JSON.stringify({ exit: 0, out: "", err: "" })}\n`);
    });
  });
  const sockPath = path.join(root, "Browse", `${victim}.sock`);
  await new Promise<void>((resolve) => server.listen(sockPath, () => resolve()));
  fs.chmodSync(sockPath, 0o600);
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const { found } = splitGlobals(["--port", "9", "--data-dir", root, "stdio"]);
  const opened = await openPersistentSession(found, new Secrets(), new Call(["stdio"]), null);
  const stop = new AbortController();
  cleanups.push(() => stop.abort());
  const settleBefore = settleCalls;
  const connecting = opened.connect(stop.signal).then(
    () => null,
    (error: unknown) => error,
  );
  await until(() => asked === 1, 10_000, "the eviction to ask the victim to close");
  await until(() => settleCalls - settleBefore >= 2, 5_000, "cleanup to retry the failed settlement");
  stop.abort();
  await connecting;
  const reading = session.openBrowseDir(root);
  try {
    const registry = session.readRegistry(reading.fd);
    expect(Object.hasOwn(registry.reserved ?? {}, victim)).toBe(false);
    expect(Object.hasOwn(registry.evicted, victim)).toBe(true);
    expect(Object.hasOwn(registry.sessions, victim)).toBe(false);
  } finally {
    closeDir(reading);
  }
});
