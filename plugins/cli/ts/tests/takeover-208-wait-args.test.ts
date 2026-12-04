import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sessionKey } from "../src/browse/request.ts";

const TS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const NATIVE = process.env["ARDIA_TS_CLI"] ?? path.join(TS_DIR, "dist", "ardia-ts");
const CORE = path.join(TS_DIR, "dist", "ardia-core");
const BUILT = fs.existsSync(NATIVE) && fs.existsSync(CORE);
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const step of cleanups.splice(0).reverse()) await step();
});

function scratch(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join("/tmp", prefix)));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function sentBy(program: string, words: string[]): Promise<Record<string, unknown>> {
  const build = `t208-wait-${process.pid}`;
  const previous = process.env["ARDIA_BROWSE_BUILD"];
  process.env["ARDIA_BROWSE_BUILD"] = build;
  const key = sessionKey("", "port:9995", "test", false);
  if (previous === undefined) delete process.env["ARDIA_BROWSE_BUILD"];
  else process.env["ARDIA_BROWSE_BUILD"] = previous;
  const data = scratch("ardia-t208-wait-");
  fs.mkdirSync(path.join(data, "Browse"), { mode: 0o700 });
  const seen: Record<string, unknown>[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    const pieces: Buffer[] = [];
    const onData = (chunk: Buffer) => {
      pieces.push(chunk);
      const received = Buffer.concat(pieces);
      const newline = received.indexOf(0x0a);
      if (newline < 0) return;
      socket.off("data", onData);
      seen.push(JSON.parse(received.subarray(0, newline).toString("utf8")) as Record<string, unknown>);
      socket.end(`${JSON.stringify({ exit: 0, out: "waited\n", err: "" })}\n`);
    };
    socket.on("data", onData);
  });
  const sock = path.join(data, "Browse", `${key}.sock`);
  await new Promise<void>((resolve) => server.listen(sock, () => resolve()));
  fs.chmodSync(sock, 0o600);
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value === undefined || name.startsWith("ARDIA_") || name.startsWith("AGENT_BROWSER_")) continue;
    env[name] = value;
  }
  Object.assign(env, { HOME: scratch("ardia-t208-home-"), ARDIA_TELEMETRY: "off", ARDIA_BROWSE_BUILD: build });
  const proc = Bun.spawn([program, "browse", "--port", "9995", "--data-dir", data, ...words], { env, stdout: "pipe", stderr: "pipe" });
  let exited = false;
  const finished = proc.exited.then((status) => {
    exited = true;
    return status;
  });
  cleanups.push(async () => {
    if (!exited) proc.kill("SIGKILL");
    await finished;
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill("SIGKILL");
  }, 30_000);
  const [code, out, err] = await Promise.all([finished, new Response(proc.stdout).text(), new Response(proc.stderr).text()]).finally(() => clearTimeout(timer));
  if (timedOut) throw new Error(`${path.basename(program)} ${words.join(" ")} didn't finish in 30 s; its stderr: ${err || "(empty)"}`);
  expect([code, out, err]).toEqual([0, "waited\n", ""]);
  expect(seen.length).toBe(1);
  return seen[0] as Record<string, unknown>;
}

describe("the native launcher keeps a wait option's value even when it looks like a global flag", () => {
  test.skipIf(!BUILT)("wait --text --json sends --json as the text, as the TypeScript client does", async () => {
    const words = ["--session", "test", "wait", "--text", "--json"];
    const native = await sentBy(NATIVE, words);
    const core = await sentBy(CORE, words);
    expect(native["argv"]).toEqual(["wait", "--text", "--json"]);
    expect(core["argv"]).toEqual(["wait", "--text", "--json"]);
    const options = (request: Record<string, unknown>) => request["options"] as Record<string, unknown>;
    expect(options(native)["json"]).toBe(false);
    expect(options(native)["json"]).toBe(options(core)["json"]);
  });

  test.skipIf(!BUILT)("every wait value flag keeps a flag-looking value, and a real global after it still counts", async () => {
    for (const flag of ["--regex", "--flags", "--text", "-t", "--fn", "-f", "--url", "-u", "--load", "-l", "--state"]) {
      const native = await sentBy(NATIVE, ["--session", "test", "wait", flag, "--full", "--json"]);
      expect(native["argv"]).toEqual(["wait", flag, "--full"]);
      expect((native["options"] as Record<string, unknown>)["json"]).toBe(true);
    }
  });
});
