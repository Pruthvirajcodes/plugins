import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import "./libc-loaded.ts";
import { catchInterrupts } from "../src/control.ts";
import { Interrupted } from "../src/browse/exchange.ts";
import { sessionKey } from "../src/browse/request.ts";
import { claimAutoSession } from "../src/browse/serve.ts";
import { freshToken, openBrowseDir, writeRegistry } from "../src/browse/session.ts";
import { closeDir } from "../src/privatefs.ts";
import { Call } from "../src/telemetry.ts";

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const step of cleanups.splice(0).reverse()) step();
});

test("Ctrl-C stops a command waiting for another command's claim on its automatic session at once", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join("/tmp", "ardia-t208-claim-")));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.chmodSync(root, 0o700);
  fs.mkdirSync(path.join(root, "Browse"), { mode: 0o700 });
  const id = "t208-claimed";
  const keySource = "port:9";
  const key = sessionKey("", keySource, id);
  const now = Math.trunc(Date.now() / 1000);
  const dir = openBrowseDir(root);
  try {
    writeRegistry(dir.fd, { sessions: { [key]: now }, evicted: {}, reserved: {}, claims: { [key]: freshToken(now) } });
  } finally {
    closeDir(dir);
  }
  const release = catchInterrupts();
  cleanups.push(release);
  let outcome: unknown = "pending";
  const claiming = claimAutoSession(root, "", keySource, 5_000n, new Call(["get"]), id).then(
    () => (outcome = "admitted"),
    (error: unknown) => (outcome = error),
  );
  await Bun.sleep(150);
  expect(outcome).toBe("pending");
  const interruptedAt = performance.now();
  process.emit("SIGINT", "SIGINT");
  await Promise.race([claiming, Bun.sleep(2_000)]);
  expect(outcome).toBeInstanceOf(Interrupted);
  expect(performance.now() - interruptedAt).toBeLessThan(500);
});
