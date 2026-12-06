import { read, write, writeSync } from "node:fs";
import { catchInterrupts } from "./control.ts";
import type { NotesArgv, ReplArgv } from "./browse/route.ts";
import { interruptsIgnored, LIBC_UNAVAILABLE, LibcUnavailable, loadLibc, watchLifeline, writeWhole } from "./libc.ts";
import { FLUSH_ARGUMENT, HISTORY_ARGUMENT, SCRIPT_RUNNER_ARGUMENT, THIN_RECORD_ARGUMENT } from "./flush-argument.ts";
import { bundledPython, installRoot } from "./install.ts";
import { abandonedOutput, settleStderr } from "./printable.ts";
import { HAND_BACK, takeMarker } from "./routed.ts";
import { servesNatively } from "./served.ts";
import { cliVersion } from "./version.ts";
import { checkThinRecorded, readBoundedStdin, THIN_RECORD_PAYLOAD_LIMIT } from "./thin-record.ts";

const LOSSY = "\ufffd";
const ABANDONED_WRITE_GRACE_MS = 200;
const NOT_IN_THIS_BUILD = "ardia: this command still runs on Python, which this build of ardia doesn't include\n";

function notInThisBuild(): number {
  try {
    writeSync(2, NOT_IN_THIS_BUILD);
  } catch {}
  return 1;
}

function asksForVersion(argv: string[]): boolean {
  return argv.length === 1 && argv[0] === "--version";
}

let browseServed = false;

async function serveBrowse(argv: string[], python: string | null, notes?: NotesArgv, repl?: ReplArgv): Promise<number | undefined> {
  const [browse, paths, { consentUnreadable }, { pluginMode }] = await Promise.all([
    import("./browse/index.ts"),
    import("./paths.ts"),
    import("./telemetry.ts"),
    import("./browse/route.ts"),
  ]);
  if (!paths.pathsAreText() || (!pluginMode() && consentUnreadable(argv))) return browse.refuseOrHandBack(argv, python);
  try {
    if (repl !== undefined) return await browse.serveRepl(argv, repl, python);
    return await (notes === undefined ? browse.serveBrowse(argv, python) : browse.serveNotes(argv, notes, python));
  } catch (error) {
    if (error instanceof paths.NeedsPython) return browse.refuseOrHandBack(argv, python);
    throw error;
  }
}

async function serve(argv: string[], python: string | null): Promise<number | undefined> {
  const first = await serveOnce(argv, python);
  if (first !== undefined || browseServed) return first;
  const { canonicalArgv, frontEndOutcome } = await import("./argparse-cli.ts");
  const expanded = canonicalArgv(argv);
  if (expanded !== undefined) {
    (await import("./telemetry.ts")).recordFlagsAsTyped(argv);
    const again = await serveOnce(expanded, python);
    if (again !== undefined) return again;
  }
  const outcome = frontEndOutcome(argv);
  if (outcome.kind === "served") return (await import("./argparse-serve.ts")).serveArgparse(outcome.served, argv, python);
  return undefined;
}

async function serveOnce(argv: string[], python: string | null): Promise<number | undefined> {
  const { invokesBrowse, notesArgv, pluginMode, replArgv } = await import("./browse/route.ts");
  if (pluginMode() || (invokesBrowse(argv) && servesNatively("browse"))) {
    browseServed = true;
    return serveBrowse(argv, python);
  }
  const repl = replArgv(argv);
  if (repl !== undefined && servesNatively("repl")) {
    browseServed = true;
    return serveBrowse(argv, python, undefined, repl);
  }
  const notes = notesArgv(argv);
  if (notes !== undefined && servesNatively("notes")) {
    browseServed = true;
    return serveBrowse(argv, python, notes);
  }
  const [{ route, withArgparse }, paths, { parseCommand }] = await Promise.all([import("./route.ts"), import("./paths.ts"), import("./commands.ts")]);
  const chosen = await withArgparse(route(argv, undefined, parseCommand), argv);
  if (chosen.kind === "python" || chosen.kind === "version") return undefined;
  const { consentUnreadable } = await import("./telemetry.ts");
  if (!paths.pathsAreText() || consentUnreadable(argv)) return undefined;
  try {
    if (chosen.kind === "computer" || chosen.kind === "hooks" || chosen.kind === "on") return await (await import("./serve-commands.ts")).serveCommand(chosen, argv, python);
    const { serveHelp, serveListing } = await import("./serve.ts");
    if (chosen.kind === "help") return serveHelp(argv, python);
    if (chosen.kind === "command") return await (await import("./runner.ts")).runCommand(chosen.route.command, argv, python);
    if (chosen.kind === "config") return await (await import("./config-commands.ts")).serve(chosen.command, python);
    if (chosen.kind === "scripts") return await (await import("./scripts/serve.ts")).serveScripts(chosen.args, argv, python);
    if (chosen.kind === "tools") return await (await import("./serve-command.ts")).serveCommand(chosen.command, argv, python);
    if (chosen.kind === "argparse") return (await import("./argparse-serve.ts")).serveArgparse(chosen.served, argv, python);
    return await serveListing(chosen.what, chosen.listing, argv, python);
  } catch (error) {
    if (error instanceof paths.NeedsPython) return undefined;
    throw error;
  }
}

async function addonFailure(error: LibcUnavailable, argv: string[]): Promise<{ fd: number; text: string }> {
  const [{ invokesBrowse }, { jsonIntentOfArgv }] = await Promise.all([import("./browse/route.ts"), import("./browse/args.ts")]);
  if (!invokesBrowse(argv) || !jsonIntentOfArgv(argv)) return { fd: 2, text: `${error.message}\n` };
  return { fd: 1, text: `${JSON.stringify({ success: false, data: null, error: error.message, code: "internal_error" })}\n` };
}

function failWithoutAddon(failure: { fd: number; text: string }, lifeline: number): Promise<number> {
  const sink = Buffer.alloc(64);
  const watch = () =>
    read(lifeline, sink, 0, sink.length, null, (error, count) => {
      if (error === null && count > 0) watch();
      else if (error?.code !== "EAGAIN" && error?.code !== "EINTR") process.kill(process.pid, "SIGKILL");
      else setTimeout(watch, 50);
    });
  watch();
  return new Promise((resolve) => write(failure.fd, failure.text, () => resolve(LIBC_UNAVAILABLE)));
}

async function runFlusher(): Promise<number> {
  try {
    loadLibc();
  } catch {
    return 0;
  }
  const { FLUSH_DEADLINE_MS, flushMain } = await import("./flush.ts");
  setTimeout(() => process.exit(0), FLUSH_DEADLINE_MS).unref();
  await flushMain();
  process.exit(0);
}

async function runThinRecord(): Promise<number> {
  try {
    loadLibc();
  } catch {
    return 0;
  }
  try {
    const bytes = readBoundedStdin(THIN_RECORD_PAYLOAD_LIMIT);
    if (bytes === null || bytes.length === 0) return 0;
    const parsed = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
    const sockPath = typeof parsed["sock_path"] === "string" && parsed["sock_path"] !== "" ? parsed["sock_path"] : undefined;
    const reqId = typeof parsed["req_id"] === "string" && parsed["req_id"] !== "" ? parsed["req_id"] : undefined;
    if (sockPath !== undefined && reqId !== undefined && (await checkThinRecorded(sockPath, reqId))) {
      return 0;
    }
    const argv = Array.isArray(parsed["argv"]) ? parsed["argv"].map(String) : [];
    const rawCmd = typeof parsed["raw_cmd"] === "string" ? parsed["raw_cmd"] : "";
    const exitStatus = typeof parsed["exit"] === "number" && Number.isFinite(parsed["exit"]) ? Math.trunc(parsed["exit"]) : 1;
    const errorCode = typeof parsed["error_code"] === "string" && parsed["error_code"] !== "" ? parsed["error_code"] : undefined;
    const fallbackCode = typeof parsed["fallback_code"] === "string" && parsed["fallback_code"] !== "" ? parsed["fallback_code"] : undefined;
    const errorText = typeof parsed["error_text"] === "string" ? parsed["error_text"] : "";
    const startupMs = typeof parsed["startup_ms"] === "number" && Number.isFinite(parsed["startup_ms"]) ? Math.max(0, Math.min(3_600_000, parsed["startup_ms"])) : 0;
    const elapsedMs = typeof parsed["elapsed_ms"] === "number" && Number.isFinite(parsed["elapsed_ms"]) ? Math.max(0, Math.min(3_600_000, parsed["elapsed_ms"])) : 0;
    const [{ Call, finish }, { allowedFlags, commandName }, { inferredCode, remedyFor }] = await Promise.all([
      import("./telemetry.ts"),
      import("./browse/args.ts"),
      import("./browse/remedies.ts"),
    ]);
    const subcommand = rawCmd === "" ? undefined : rawCmd === "script" ? "script" : commandName([rawCmd]);
    const call = new Call(argv);
    call.command = "browse";
    call.subcommand = subcommand;
    call.allowedFlags = allowedFlags(subcommand ?? "");
    call.noteErrorCode(errorCode);
    call.thinStartupMs = startupMs;
    call.thinElapsedMs = elapsedMs;
    if (parsed["daemon_answer_timed_out"] === true) call.metrics.set("daemon_answer_timed_out", true);
    if (parsed["session_auto"] === true) call.metrics.set("session_auto", true);
    const displayCode = errorCode ?? fallbackCode;
    if (displayCode !== undefined && remedyFor(inferredCode(displayCode, errorText)) !== undefined) call.metrics.set("remedy_shown", true);
    finish(call, exitStatus, null);
  } catch {}
  return 0;
}

async function main(words: string[]): Promise<number> {
  if (words[0] === "daemon") process.exit(await (await import("./browse/daemon/main.ts")).daemonMain(words.slice(1)));
  if (words.length === 1 && words[0] === FLUSH_ARGUMENT) return runFlusher();
  if (words.length === 1 && words[0] === THIN_RECORD_ARGUMENT) return runThinRecord();
  if (words.length === 1 && words[0] === HISTORY_ARGUMENT) return (await import("./browsing.ts")).historyChild();
  if (words.length === 2 && words[0] === SCRIPT_RUNNER_ARGUMENT) return (await import("./browse/script/runner.ts")).runnerMain(words[1] as string);
  const routed = takeMarker(words);
  const argv = routed?.argv ?? words;
  if (routed === undefined && !process.env.ARDIA_BROWSE_FOR_PLUGIN && argv[0] === "triage" && servesNatively("triage")) {
    return (await import("./triage.ts")).serveTriage(argv.slice(1));
  }
  try {
    loadLibc();
  } catch (error) {
    if (!(error instanceof LibcUnavailable)) throw error;
    const failure = await addonFailure(error, argv);
    if (routed === undefined) {
      try {
        writeSync(failure.fd, failure.text);
      } catch {}
      return LIBC_UNAVAILABLE;
    }
    process.exit(await failWithoutAddon(failure, routed.lifeline));
  }
  if (routed !== undefined) watchLifeline(routed.lifeline);
  if (argv.includes("mcp")) {
    const mcp = await import("./mcp/index.ts");
    const managed = mcp.mcpManageArgv(argv);
    if (managed !== undefined) process.exit(mcp.mcpManageMain(managed));
    const parsed = mcp.mcpArgv(argv);
    if (parsed !== undefined) process.exit(await mcp.mcpMain(parsed));
  }
  if (!interruptsIgnored()) catchInterrupts();
  const handBack = routed === undefined ? notInThisBuild : () => HAND_BACK;
  if (argv.some((word) => word.includes(LOSSY))) {
    const recovered = (await import("./argv-bytes.ts")).rawArguments(argv.length);
    if (recovered === undefined) return handBack();
    argv.splice(0, argv.length, ...recovered);
  }
  if (!process.env.ARDIA_BROWSE_FOR_PLUGIN) {
    const placed = (await import("./endpoint-flags.ts")).placeEndpointFlags(argv);
    if (placed.dropped.includes("--port")) (await import("./telemetry.ts")).noteDroppedEndpoint();
    argv.splice(0, argv.length, ...placed.argv);
  }
  if (asksForVersion(argv) && servesNatively("--version") && !process.env.ARDIA_BROWSE_FOR_PLUGIN) {
    try {
      writeWhole(1, Buffer.from(`ardia ${cliVersion()}\n`));
    } catch (error) {
      return (await import("./printable.ts")).versionWriteFailed(error);
    }
    return 0;
  }
  return (await serve(argv, bundledPython(installRoot()))) ?? handBack();
}

const status = settleStderr(await main(process.argv.slice(2)));
process.exitCode = status;
if (abandonedOutput()) setTimeout(() => process.exit(status), ABANDONED_WRITE_GRACE_MS).unref();
else if (browseServed) process.exit(status);
