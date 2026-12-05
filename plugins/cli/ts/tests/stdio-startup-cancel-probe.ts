import { mock } from "bun:test";
import fs from "node:fs";
import "./libc-loaded.ts";
import * as serve from "../src/browse/serve.ts";

const marker = process.argv[2] as string;

mock.module("../src/browse/serve.ts", () => ({
  ...serve,
  openPersistentSession: async () => ({
    connect: (signal?: AbortSignal | null) =>
      new Promise((_, reject) => {
        fs.appendFileSync(marker, "started\n");
        signal?.addEventListener(
          "abort",
          () => {
            fs.appendFileSync(marker, "aborted\n");
            reject(new Error("the ardia browse daemon start was cancelled"));
          },
          { once: true },
        );
      }),
    options: {},
    session: () => "t208-probe",
    isAuto: () => false,
  }),
}));

const { splitGlobals } = await import("../src/browse/args.ts");
const { runStdio } = await import("../src/browse/stdio-client.ts");
const { Secrets } = await import("../src/redact.ts");
const { Call } = await import("../src/telemetry.ts");
const { found } = splitGlobals(["--session", "t208-probe", "stdio"]);
process.exit(await runStdio(found, new Secrets(), new Call(["stdio"]), null));
