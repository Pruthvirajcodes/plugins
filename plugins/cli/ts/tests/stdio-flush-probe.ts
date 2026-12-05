import { writeSync } from "node:fs";
import { StdoutWriter } from "../src/browse/stdio-client.ts";
import { Secrets } from "../src/redact.ts";

const timeoutMs = Number(process.argv[2] ?? "300");
const writer = new StdoutWriter(new Secrets(), () => {}, () => {}, timeoutMs);
const line = { id: 1, ok: true, out: "z".repeat(1024 * 1024) };
for (let index = 0; index < 16; index += 1) writer.writeLine(line);
const started = performance.now();
const flushed = await writer.flush();
writeSync(2, `${JSON.stringify({ flushed, ms: Math.round(performance.now() - started) })}\n`);
process.exit(0);
