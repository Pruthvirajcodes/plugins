import { afterEach, describe, expect, test } from "bun:test";
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, unlinkSync, writeSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import "./libc-loaded.ts";
import { announcePath } from "../src/browse/daemon/announce.ts";
import { controlFilePath, DEVTOOLS_ENDPOINT_METHOD, fromControl } from "../src/browse/endpoint.ts";
import { controlCall, heldControlGrant, releaseControlGrants, resetControlPool } from "../src/browse/state/apptabs.ts";

const TOKEN_A = "a".repeat(43);

type Peer = { id: number; socket: Socket; methods: string[]; closed: boolean };

class FakeControl {
  server: Server | null = null;
  readonly peers: Peer[] = [];
  generation = 3;
  token = TOKEN_A;

  constructor(readonly file: string) {}

  async start(): Promise<void> {
    const server = createServer((socket) => {
      const peer: Peer = { id: this.peers.length, socket, methods: [], closed: false };
      this.peers.push(peer);
      socket.on("close", () => {
        peer.closed = true;
      });
      socket.on("error", () => {});
      let buffer = "";
      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8");
        for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
          const request = JSON.parse(buffer.slice(0, at)) as Record<string, unknown>;
          buffer = buffer.slice(at + 1);
          const method = String(request["method"]);
          peer.methods.push(method);
          let result: unknown;
          if (method === "hello") result = { app: "Ardia", version: "0.2.49", protocol: 4 };
          else if (method === DEVTOOLS_ENDPOINT_METHOD) result = { port: 9222, token: this.token, generation: this.generation };
          else result = [];
          socket.write(`${JSON.stringify({ id: request["id"], result })}\n`);
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(this.file, () => resolve()));
    this.server = server;
  }

  async stop(): Promise<void> {
    for (const peer of this.peers) peer.socket.destroy();
    const server = this.server;
    this.server = null;
    if (server !== null) await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      unlinkSync(this.file);
    } catch {}
  }

  servingMethod(method: string): Peer[] {
    return this.peers.filter((peer) => peer.methods.includes(method));
  }
}

const roots: string[] = [];
const fakes: FakeControl[] = [];

function writeControl(root: string, generation: number): string {
  const file = controlFilePath(root);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const fd = openSync(file, "w", 0o600);
  writeSync(fd, JSON.stringify({ port: 9222, browser: "/devtools/browser/abc-123", pid: process.pid, generation }));
  closeSync(fd);
  return file;
}

async function setup(): Promise<{ file: string; socketFile: string; fake: FakeControl; root: string }> {
  const root = mkdtempSync(path.join(tmpdir(), "dtg-"));
  roots.push(root);
  const file = writeControl(root, 3);
  const socketFile = announcePath(file);
  const fake = new FakeControl(socketFile);
  fakes.push(fake);
  await fake.start();
  return { file, socketFile, fake, root };
}

async function until(check: () => boolean, ms = 2000): Promise<boolean> {
  const end = performance.now() + ms;
  while (performance.now() < end) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return check();
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

afterEach(async () => {
  resetControlPool();
  for (const fake of fakes.splice(0)) await fake.stop();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("control.devtoolsEndpoint grants stay off the read-only pool", () => {
  test("the grant rides its own connection, never the pooled one, and outlives the pool's idle window", async () => {
    const { file, socketFile, fake } = await setup();
    await controlCall(socketFile, null, "windows", null, 5, null);
    const pooled = fake.servingMethod("windows");
    expect(pooled.length).toBe(1);

    await controlCall(socketFile, null, DEVTOOLS_ENDPOINT_METHOD, null, 5, null);
    const direct = fake.servingMethod(DEVTOOLS_ENDPOINT_METHOD);
    expect(direct.length).toBe(1);
    expect(direct[0]!.id).not.toBe(pooled[0]!.id);
    expect(direct[0]!.methods).toEqual(["hello", DEVTOOLS_ENDPOINT_METHOD]);

    const endpoint = await fromControl(file, null);
    expect(endpoint.ws).toContain(`token=${TOKEN_A}`);
    const granted = fake.servingMethod(DEVTOOLS_ENDPOINT_METHOD);
    expect(granted.length).toBe(2);
    const grantPeer = granted[1]!;
    expect(grantPeer.id).not.toBe(pooled[0]!.id);
    expect(grantPeer.methods).toEqual(["hello", DEVTOOLS_ENDPOINT_METHOD]);

    await controlCall(socketFile, null, "windows", null, 5, null);
    expect(grantPeer.methods).toEqual(["hello", DEVTOOLS_ENDPOINT_METHOD]);

    await pause(800);
    expect(grantPeer.closed).toBe(false);
    expect(heldControlGrant(socketFile, null, DEVTOOLS_ENDPOINT_METHOD)).toBe(true);

    releaseControlGrants();
    expect(await until(() => grantPeer.closed)).toBe(true);
    expect(heldControlGrant(socketFile, null, DEVTOOLS_ENDPOINT_METHOD)).toBe(false);
  });

  test("an expired grant (Ardia closes its connection) is dropped and the next ask mints on a new connection", async () => {
    const { file, socketFile, fake } = await setup();
    await fromControl(file, null);
    const first = fake.servingMethod(DEVTOOLS_ENDPOINT_METHOD)[0]!;
    await pause(700);
    expect(first.closed).toBe(false);
    first.socket.end();
    expect(await until(() => !heldControlGrant(socketFile, null, DEVTOOLS_ENDPOINT_METHOD))).toBe(true);

    await fromControl(file, null);
    const minted = fake.servingMethod(DEVTOOLS_ENDPOINT_METHOD);
    expect(minted.length).toBe(2);
    expect(minted[1]!.id).not.toBe(first.id);
    await pause(700);
    expect(minted[1]!.closed).toBe(false);
    expect(heldControlGrant(socketFile, null, DEVTOOLS_ENDPOINT_METHOD)).toBe(true);
  });

  test("a new grant revokes the previous one by closing its connection, so no connection is reused across grants", async () => {
    const { file, fake } = await setup();
    await fromControl(file, null);
    await fromControl(file, null);
    const minted = fake.servingMethod(DEVTOOLS_ENDPOINT_METHOD);
    expect(minted.length).toBe(2);
    expect(minted[0]!.id).not.toBe(minted[1]!.id);
    expect(minted.every((peer) => peer.methods.filter((method) => method === DEVTOOLS_ENDPOINT_METHOD).length === 1)).toBe(true);
    expect(await until(() => minted[0]!.closed)).toBe(true);
    await pause(700);
    expect(minted[1]!.closed).toBe(false);
  });

  test("a browser restart ends the old grant connection and the next ask is granted by the new server", async () => {
    const { root, socketFile, fake } = await setup();
    const file = controlFilePath(root);
    await fromControl(file, null);
    const old = fake.servingMethod(DEVTOOLS_ENDPOINT_METHOD)[0]!;
    await pause(700);
    expect(old.closed).toBe(false);

    await fake.stop();
    expect(await until(() => !heldControlGrant(socketFile, null, DEVTOOLS_ENDPOINT_METHOD))).toBe(true);

    writeControl(root, 4);
    const restarted = new FakeControl(socketFile);
    fakes.push(restarted);
    restarted.generation = 4;
    restarted.token = "b".repeat(43);
    await restarted.start();
    const endpoint = await fromControl(file, null);
    expect(endpoint.ws).toContain(`token=${"b".repeat(43)}`);
    expect(restarted.servingMethod(DEVTOOLS_ENDPOINT_METHOD).length).toBe(1);
    await pause(700);
    expect(restarted.servingMethod(DEVTOOLS_ENDPOINT_METHOD)[0]!.closed).toBe(false);
    expect(heldControlGrant(socketFile, null, DEVTOOLS_ENDPOINT_METHOD)).toBe(true);
  });

  test("a grant from another server generation is released at once rather than held", async () => {
    const { file, socketFile, fake } = await setup();
    fake.generation = 9;
    await expect(fromControl(file, null)).rejects.toThrow(/restarted its DevTools connection/);
    const minted = fake.servingMethod(DEVTOOLS_ENDPOINT_METHOD);
    expect(minted.length).toBe(1);
    expect(await until(() => minted[0]!.closed, 300)).toBe(true);
    expect(heldControlGrant(socketFile, null, DEVTOOLS_ENDPOINT_METHOD)).toBe(false);
  });
});
