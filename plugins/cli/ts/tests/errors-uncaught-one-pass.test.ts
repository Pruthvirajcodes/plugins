import { afterEach, expect, test } from "bun:test";
import { cmdErrors } from "../src/browse/capture/console.ts";
import { cleanup, emit, rig } from "./m3/capture-helpers.ts";

afterEach(cleanup);

const MAP = JSON.stringify({ version: 3, sources: ["src/app.ts"], names: [], mappings: "AAAA;AACA;AACA" });
const MAP_URL = `data:application/json;base64,${Buffer.from(MAP).toString("base64")}`;
const ERRORS = 6;

test("errors --uncaught reads the page's scripts once for every error, without a settle wait per error", async () => {
  let emitScripts = (): void => {};
  const { browser, ctx, state } = rig((method, params) => {
    if (method === "Debugger.enable") emitScripts();
    if (method === "Runtime.callFunctionOn" && typeof params["objectId"] === "string") {
      const at = params["objectId"].slice(3);
      return { result: { type: "object", value: [{ name: "Error", message: `boom ${at}`, stack: `Error: boom ${at}\n    at run (https://site.example/app.js:2:1)` }] } };
    }
    return undefined;
  });
  const page = await state.page();
  state.created.add(page.targetId);
  emitScripts = () => {
    emit(state, page, "Debugger.scriptParsed", { scriptId: "1", url: "https://site.example/app.js", sourceMapURL: MAP_URL });
    emit(state, page, "Debugger.scriptParsed", { scriptId: "2", url: "https://site.example/other.js" });
  };
  await cmdErrors(ctx, []);
  for (let at = 0; at < ERRORS; at += 1) {
    emit(state, page, "Runtime.exceptionThrown", {
      timestamp: at,
      exceptionDetails: {
        text: "Uncaught",
        exception: { description: `Error: boom ${at}\n    at run (https://site.example/app.js:2:1)`, objectId: `ex-${at}` },
        stackTrace: { callFrames: [{ functionName: "run", url: "https://site.example/app.js", lineNumber: 1, columnNumber: 0 }] },
      },
    });
  }
  const shown = await cmdErrors(ctx, ["--uncaught"]);
  const lines = (shown.text ?? "").split("\n");
  expect(lines.filter((line) => line.startsWith("Error: boom "))).toEqual(Array.from({ length: ERRORS }, (_, at) => `Error: boom ${at}`));
  expect(lines.filter((line) => line === "    at run (src/app.ts:2:1)  [https://site.example/app.js:2:1]")).toHaveLength(ERRORS);
  expect(browser.methods().filter((method) => method === "Debugger.enable")).toHaveLength(1);
  expect(browser.methods().filter((method) => method === "Debugger.disable")).toHaveLength(1);
  expect(browser.methods().filter((method) => method === "Runtime.callFunctionOn")).toHaveLength(ERRORS);
});
