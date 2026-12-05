import { describe, expect, test } from "bun:test";
import { interruptedAfterSend, mutatingCommand, READ_ONLY_COMMANDS } from "../src/browse/errors.ts";
import { MUTATING as DAEMON_MUTATING } from "../src/browse/daemon/names.ts";
import { ALIASES, KNOWN_COMMANDS, MUTATING } from "../src/browse/tables.ts";

const AUDITED_READ_ONLY = ["get", "help", "is", "links", "query", "version"];

describe("the command classifier is a fail-closed read-only allowlist", () => {
  test("addinitscript and removeinitscript register or drop page scripts, so they are mutating", () => {
    for (const command of ["addinitscript", "removeinitscript"]) {
      expect(mutatingCommand(command)).toBe(true);
      expect(interruptedAfterSend(command)?.code).toBe("outcome_unknown");
    }
  });

  test("a command nobody listed, or a new one, is treated as mutating", () => {
    for (const command of ["", "brand-new-command", "SNAPSHOT", "snapshot "]) expect(mutatingCommand(command)).toBe(true);
  });

  test("only the audited commands are read-only, and every other known command is mutating", () => {
    expect([...READ_ONLY_COMMANDS].sort()).toEqual(AUDITED_READ_ONLY);
    for (const command of AUDITED_READ_ONLY) expect(KNOWN_COMMANDS.includes(command)).toBe(true);
    for (const command of KNOWN_COMMANDS) {
      const canonical = ALIASES[command] ?? command;
      expect([command, mutatingCommand(command)]).toEqual([command, !AUDITED_READ_ONLY.includes(canonical)]);
    }
    for (const command of ["a11y", "form", "react", "snapshot", "snap", "styles", "tools"]) expect([command, mutatingCommand(command)]).toEqual([command, true]);
    expect(interruptedAfterSend("get")).toBeNull();
  });

  test("nothing either mutating list names is ever classified read-only", () => {
    for (const command of [...MUTATING, ...DAEMON_MUTATING]) expect([command, mutatingCommand(command)]).toEqual([command, true]);
  });
});
