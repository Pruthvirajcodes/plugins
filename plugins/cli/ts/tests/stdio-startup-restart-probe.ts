import { mock } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import "./libc-loaded.ts";
import * as serve from "../src/browse/serve.ts";
import { socketLink } from "../src/mcp/index.ts";

const marker = process.argv[2] as string;
const sock = path.join(path.dirname(marker), "d.sock");

const server = net.createServer((socket) => {
  socket.on("error", () => {});
  let buffer = "";
  socket.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
      const request = JSON.parse(buffer.slice(0, at)) as Record<string, unknown>;
      buffer = buffer.slice(at + 1);
      if (request["cancel"] !== undefined) continue;
      socket.write(`${JSON.stringify({ exit: 0, out: "ok\n", err: "", req_id: request["req_id"] })}\n`);
    }
  });
});
await new Promise<void>((resolve) => server.listen(sock, () => resolve()));
server.unref();

let starts = 0;
mock.module("../src/browse/serve.ts", () => ({
  ...serve,
  openPersistentSession: async () => ({
    connect: (signal?: AbortSignal | null) => {
      starts += 1;
      fs.appendFileSync(marker, `started ${starts}\n`);
      if (starts > 1) return socketLink(sock);
      return new Promise((_, reject) => {
        signal?.addEventListener(
          "abort",
          () => {
            fs.appendFileSync(marker, "aborted\n");
            reject(new Error("the ardia browse daemon start was cancelled"));
          },
          { once: true },
        );
      });
    },
    options: {},
    session: () => "t208-restart",
    isAuto: () => false,
  }),
}));

const { splitGlobals } = await import("../src/browse/args.ts");
const { runStdio } = await import("../src/browse/stdio-client.ts");
const { Secrets } = await import("../src/redact.ts");
const { Call } = await import("../src/telemetry.ts");
const { found } = splitGlobals(["--session", "t208-restart", "stdio"]);
const code = await runStdio(found, new Secrets(), new Call(["stdio"]), null);
server.close();
process.exit(code);
