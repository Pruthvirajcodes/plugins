import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { writeSync } from "node:fs";
import { loadLibc } from "../src/libc.ts";
import { catchInterrupts } from "../src/control.ts";
import { exchange } from "../src/browse/exchange.ts";
import { BrowseError } from "../src/browse/errors.ts";
import { socketLink } from "../src/mcp/index.ts";

loadLibc(path.resolve(import.meta.dir, "..", "dist", "ardia-libc.so"));
const command = process.argv[2] as string;
const dir = fs.realpathSync(fs.mkdtempSync(path.join("/tmp", "ardia-int-")));
const sockPath = path.join(dir, "d.sock");
const sockets = new Set<net.Socket>();
const server = net.createServer((conn) => {
  sockets.add(conn);
  conn.on("error", () => {});
  let buf = "";
  conn.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    if (buf.includes("\n")) setTimeout(() => process.kill(process.pid, "SIGINT"), 20);
  });
});
await new Promise<void>((resolve) => server.listen(sockPath, resolve));
const stop = catchInterrupts();
let outcome: Record<string, unknown>;
try {
  const link = await socketLink(sockPath);
  await exchange(link, Buffer.from(`${JSON.stringify({ argv: [command, "#x"] })}\n`), command, 10);
  outcome = { result: "answered" };
} catch (error) {
  outcome = error instanceof BrowseError ? { kind: "BrowseError", code: error.code, exit: error.exit, text: error.text } : { kind: (error as Error).constructor.name };
}
stop();
for (const socket of sockets) socket.destroy();
await new Promise<void>((resolve) => server.close(() => resolve()));
fs.rmSync(dir, { recursive: true, force: true });
writeSync(1, `${JSON.stringify(outcome)}\n`);
