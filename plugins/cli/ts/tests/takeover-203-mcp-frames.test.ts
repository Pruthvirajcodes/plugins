import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import "./libc-loaded.ts";
import { Found } from "../src/browse/args.ts";
import { BrowseError } from "../src/browse/errors.ts";
import { Link } from "../src/browse/exchange.ts";
import { endpointChoice, endpointKey, sessionKey } from "../src/browse/request.ts";
import { MUTATING } from "../src/browse/tables.ts";
import { uid } from "../src/paths.ts";
import { SessionDaemon, socketLink } from "../src/mcp/index.ts";
import type { DaemonRequest } from "../src/mcp/tools.ts";

const BIG_STDIN = "x".repeat(4 * 1024 * 1024);

function request(argv: string[], stdin: string | null = null): DaemonRequest {
  return { argv, stdin, json: false, full: false, maxOutput: null };
}

type Rig = {
  sockPath: string;
  connections: () => number;
  frames: string[];
  close: () => Promise<void>;
};

type ConnRole = (conn: net.Socket, connNo: number, frames: string[]) => void;

async function rig(role: ConnRole): Promise<Rig> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join("/tmp", "ardia-t203-")));
  const sockPath = path.join(dir, "d.sock");
  let connections = 0;
  const sockets = new Set<net.Socket>();
  const frames: string[] = [];
  const server = net.createServer((conn) => {
    connections += 1;
    sockets.add(conn);
    conn.on("close", () => sockets.delete(conn));
    conn.on("error", () => {});
    role(conn, connections, frames);
  });
  await new Promise<void>((resolve) => server.listen(sockPath, resolve));
  return {
    sockPath,
    connections: () => connections,
    frames,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function answerLines(conn: net.Socket, connNo: number, frames: string[], onFrame?: (req: Record<string, unknown>) => boolean): void {
  let buf = "";
  conn.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
      const req = JSON.parse(buf.slice(0, nl)) as Record<string, unknown>;
      buf = buf.slice(nl + 1);
      if (typeof req["cancel"] === "number") continue;
      const argv = req["argv"] as string[];
      frames.push(`${connNo}:${argv[0]}`);
      if (onFrame !== undefined && !onFrame(req)) continue;
      conn.write(`${JSON.stringify({ exit: 0, out: `ok:${argv[0]}:${connNo}\n`, err: "", req_id: req["req_id"] })}\n`);
    }
  });
}

function stopReadingAfterFirstFrame(conn: net.Socket, connNo: number, frames: string[]): void {
  let buf = "";
  const onData = (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    const nl = buf.indexOf("\n");
    if (nl < 0) return;
    const req = JSON.parse(buf.slice(0, nl)) as Record<string, unknown>;
    frames.push(`${connNo}:${(req["argv"] as string[])[0]}`);
    conn.write(`${JSON.stringify({ exit: 0, out: "ok:probe\n", err: "", req_id: req["req_id"] })}\n`);
    conn.off("data", onData);
    conn.pause();
  };
  conn.on("data", onData);
}

describe("request frames carry an explicit write state", () => {
  test("a frame moves from never-started to partial to fully-sent and only a never-started one can be withdrawn", () => {
    let room = 0;
    const link = new Link();
    link.socket = {
      write: (bytes: Uint8Array) => {
        const taken = Math.min(room, bytes.length);
        room -= taken;
        return taken;
      },
      terminate: () => {},
    } as unknown as Link["socket"];
    const frame = link.sendFrame(new TextEncoder().encode("0123456789\n"));
    expect(frame.state).toBe("never-started");
    expect(frame.mayHaveReachedPeer).toBe(false);
    room = 4;
    link.drain();
    expect(frame.state).toBe("partial");
    expect(frame.mayHaveReachedPeer).toBe(true);
    expect(frame.withdraw()).toBe(false);
    room = 100;
    link.drain();
    expect(frame.state).toBe("fully-sent");
    const queued = link.sendFrame(new TextEncoder().encode("later\n"));
    expect(queued.state).toBe("fully-sent");
    room = 0;
    const stuck = link.sendFrame(new TextEncoder().encode("stuck\n"));
    expect(stuck.state).toBe("never-started");
    expect(stuck.withdraw()).toBe(true);
    link.destroy();
  });
});

describe("a persistent MCP daemon connection never reuses a half-written frame", () => {
  test("a partial frame that times out retires the connection and the next request opens a fresh one", async () => {
    expect(MUTATING.includes("click")).toBe(true);
    const server = await rig((conn, connNo, frames) => {
      if (connNo === 1) stopReadingAfterFirstFrame(conn, connNo, frames);
      else answerLines(conn, connNo, frames);
    });
    const daemon = new SessionDaemon(new Found(), server.sockPath);
    try {
      expect((await daemon.run(request(["probe"]))).out).toBe("ok:probe\n");
      const stuck = await daemon.run(request(["click", "@e1"], BIG_STDIN), undefined, 400);
      expect(stuck.code).toBe("outcome_unknown");
      const next = await daemon.run(request(["snapshot"]), undefined, 3000);
      expect(next.out).toBe("ok:snapshot:2\n");
      expect(server.connections()).toBe(2);
    } finally {
      daemon.close();
      await server.close();
    }
  });

  test("a cancellation mid-frame retires the connection and reports an unknown outcome for a mutating command", async () => {
    const server = await rig((conn, connNo, frames) => {
      if (connNo === 1) stopReadingAfterFirstFrame(conn, connNo, frames);
      else answerLines(conn, connNo, frames);
    });
    const daemon = new SessionDaemon(new Found(), server.sockPath);
    try {
      expect((await daemon.run(request(["probe"]))).out).toBe("ok:probe\n");
      const stop = new AbortController();
      const pending = daemon.run(request(["click", "@e1"], BIG_STDIN), stop.signal, 5000);
      setTimeout(() => stop.abort(), 100);
      const cancelled = await pending;
      expect(cancelled.code).toBe("outcome_unknown");
      const next = await daemon.run(request(["snapshot"]), undefined, 3000);
      expect(next.out).toBe("ok:snapshot:2\n");
      expect(server.connections()).toBe(2);
    } finally {
      daemon.close();
      await server.close();
    }
  });

  test("a mutating command whose frame reached the daemon before it went away is reported unknown and never retried", async () => {
    const server = await rig((conn, connNo, frames) => {
      if (connNo === 1) {
        let seen = 0;
        let buf = "";
        conn.on("data", (chunk) => {
          seen += 1;
          if (seen === 1) {
            buf += chunk.toString("utf8");
            const nl = buf.indexOf("\n");
            if (nl >= 0) {
              const req = JSON.parse(buf.slice(0, nl)) as Record<string, unknown>;
              frames.push(`${connNo}:${(req["argv"] as string[])[0]}`);
              conn.write(`${JSON.stringify({ exit: 0, out: "ok:probe\n", err: "", req_id: req["req_id"] })}\n`);
              buf = buf.slice(nl + 1);
            }
            return;
          }
          conn.destroy();
        });
      } else answerLines(conn, connNo, frames);
    });
    const daemon = new SessionDaemon(new Found(), server.sockPath);
    try {
      expect((await daemon.run(request(["probe"]))).out).toBe("ok:probe\n");
      const lost = await daemon.run(request(["click", "@e1"], BIG_STDIN), undefined, 5000);
      expect(lost.code).toBe("outcome_unknown");
      expect(server.frames.filter((frame) => frame.endsWith(":click"))).toEqual([]);
      expect(server.connections()).toBe(1);
    } finally {
      daemon.close();
      await server.close();
    }
  });

  test("a frame that never started is withdrawn and fails cleanly instead of reporting an unknown outcome", async () => {
    const server = await rig((conn, connNo, frames) => {
      if (connNo === 1) stopReadingAfterFirstFrame(conn, connNo, frames);
      else answerLines(conn, connNo, frames);
    });
    const daemon = new SessionDaemon(new Found(), server.sockPath);
    try {
      expect((await daemon.run(request(["probe"]))).out).toBe("ok:probe\n");
      const first = daemon.run(request(["click", "@e1"], BIG_STDIN), undefined, 600);
      const second = await daemon.run(request(["click", "@e2"]), undefined, 200);
      expect(second.code).toBe("daemon_unreachable");
      expect((await first).code).toBe("outcome_unknown");
      expect((await daemon.run(request(["snapshot"]), undefined, 3000)).out).toBe("ok:snapshot:2\n");
    } finally {
      daemon.close();
      await server.close();
    }
  });
});

describe("explicit endpoints are keyed and checked in full", () => {
  test("WebSocket URLs that differ only in their query or credentials get different session keys that never carry the secret", () => {
    const base = "ws://127.0.0.1:9222/devtools/browser/abc";
    const keyOf = (url: string) => {
      const found = new Found();
      found.values.set("ws", url);
      return endpointKey(endpointChoice(found), "/tmp/ardia-root", {});
    };
    const first = keyOf(`${base}?token=SECRETONE`);
    const second = keyOf(`${base}?token=SECRETTWO`);
    const withUser = keyOf("ws://user:hunter2@127.0.0.1:9222/devtools/browser/abc?token=SECRETONE");
    expect(first).not.toBe(second);
    expect(first).not.toBe(withUser);
    expect(sessionKey("default", first, "s")).not.toBe(sessionKey("default", second, "s"));
    for (const key of [first, second, withUser]) {
      expect(key).not.toContain("SECRET");
      expect(key).not.toContain("hunter2");
      expect(key).not.toContain("user:");
      expect(key.startsWith("ws:ws://127.0.0.1:9222/devtools/browser/abc#")).toBe(true);
    }
    expect(keyOf(`${base}?token=SECRETONE`)).toBe(first);
    const found = new Found();
    found.values.set("ws", "ws://user:hunter2@127.0.0.1:9222/devtools/browser/abc?token=SECRETONE");
    const config = (new SessionDaemon(found, undefined) as unknown as { config: Map<string, unknown> }).config;
    const label = String(config.get("endpoint_label"));
    expect(label).not.toContain("hunter2");
    expect(label).not.toContain("SECRET");
    expect(String(config.get("owner"))).not.toContain("SECRET");
  });

  test("an explicit --socket is refused when the connected peer isn't the current user", async () => {
    const server = await rig((conn, connNo, frames) => answerLines(conn, connNo, frames));
    try {
      let caught: unknown;
      try {
        await socketLink(server.sockPath, () => uid() + 1);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(BrowseError);
      expect((caught as BrowseError).code ?? (caught as BrowseError).fallback).toBe("socket_refused");
      const link = await socketLink(server.sockPath);
      link.destroy();
      const daemon = new SessionDaemon(new Found(), server.sockPath);
      try {
        expect((await daemon.run(request(["probe"]))).out).toBe("ok:probe:3\n");
      } finally {
        daemon.close();
      }
    } finally {
      await server.close();
    }
  });
});

describe("a frame that may have reached the daemon is never treated as unsent", () => {
  test("an interrupt after a mutating frame was sent reports an unknown outcome, a read-only one a plain interrupt", () => {
    const probe = path.join(import.meta.dir, "interrupt-after-send-probe.ts");
    const run = (command: string) => {
      const done = spawnSync(process.execPath, [probe, command], { encoding: "utf8", timeout: 30_000 });
      expect(done.status).toBe(0);
      return JSON.parse(done.stdout) as Record<string, unknown>;
    };
    expect(run("click")).toMatchObject({ kind: "BrowseError", code: "outcome_unknown", exit: 130 });
    expect(run("get")).toEqual({ kind: "Interrupted" });
  });

  test("a session_closing refusal resends a read-only command but hands a mutating one back unsent", async () => {
    const served = await rig((conn, connNo, frames) =>
      answerLines(conn, connNo, frames, (req) => {
        const argv = req["argv"] as string[];
        if (connNo === 1 && argv[0] !== "probe") {
          conn.write(`${JSON.stringify({ exit: 1, out: "", err: "closing\n", code: "session_closing", req_id: req["req_id"] })}\n`);
          return false;
        }
        return true;
      }),
    );
    const daemon = new SessionDaemon(new Found(), served.sockPath);
    try {
      expect((await daemon.run(request(["probe"]))).out).toBe("ok:probe:1\n");
      const clicked = await daemon.run(request(["click", "#buy"]));
      expect(clicked.code).toBe("session_closing");
      expect(served.frames.filter((frame) => frame.endsWith(":click"))).toEqual(["1:click"]);
      const read = await daemon.run(request(["get", "title"]));
      expect(read.out).toBe("ok:get:2\n");
      expect(served.frames.filter((frame) => frame.endsWith(":get"))).toEqual(["2:get"]);
    } finally {
      daemon.close();
      await served.close();
    }
  });

  test("every attempt that meets session_closing retires its socket, so a third command opens a fresh one", async () => {
    const served = await rig((conn, connNo, frames) =>
      answerLines(conn, connNo, frames, (req) => {
        const argv = req["argv"] as string[];
        if (connNo <= 2 && argv[0] !== "probe") {
          conn.write(`${JSON.stringify({ exit: 1, out: "", err: "closing\n", code: "session_closing", req_id: req["req_id"] })}\n`);
          return false;
        }
        return true;
      }),
    );
    const daemon = new SessionDaemon(new Found(), served.sockPath);
    try {
      expect((await daemon.run(request(["probe"]))).out).toBe("ok:probe:1\n");
      expect((await daemon.run(request(["get", "title"]))).code).toBe("session_closing");
      expect(served.frames.filter((frame) => frame.endsWith(":get"))).toEqual(["1:get", "2:get"]);
      expect((await daemon.run(request(["snapshot"]))).out).toBe("ok:snapshot:3\n");
      expect(served.frames.filter((frame) => frame.endsWith(":snapshot"))).toEqual(["3:snapshot"]);
      expect(served.connections()).toBe(3);
    } finally {
      daemon.close();
      await served.close();
    }
  });
});
