import { afterEach, describe, expect, test } from "bun:test";
import "./libc-loaded.ts";
import { settledSuggestions, SUGGESTION_SETTLE } from "../src/browse/act/fields.ts";
import { Element } from "../src/browse/state/page.ts";
import { cleanup, rig } from "./m3/capture-helpers.ts";

afterEach(cleanup);

describe("Wave 25: precise settledSuggestions wakeup", () => {
  test("wakes reliably right after SUGGESTION_SETTLE without early-wake extra polls across repeated runs", async () => {
    for (let round = 0; round < 10; round += 1) {
      let changedAt = 0;
      let polls = 0;
      const { ctx } = rig((method, params) => {
        if (method === "Runtime.callFunctionOn") {
          const fn = String(params["functionDeclaration"] ?? "");
          if (fn.includes("suggestionState")) {
            polls += 1;
            return { result: { value: { busy: false, changed: changedAt, since: changedAt - 10, now: 10_000 + performance.now() } } };
          }
          if (fn.includes("suggestions(")) return { result: { type: "object", objectId: "OBJ-OPTS" } };
          return { result: { value: [{ text: "Books" }] } };
        }
        if (method === "Runtime.getProperties") return { result: [{ name: "0", value: { objectId: "OBJ-OPT-0" } }] };
        if (method === "DOM.describeNode") return { node: { backendNodeId: 77, nodeName: "LI" } };
        return undefined;
      });
      const page = await ctx.state.page();
      const el = new Element(page.mainFrame ?? "MAIN", "OBJ-COMBO", 55, "combobox");
      changedAt = 10_000 + performance.now() - (SUGGESTION_SETTLE * 1000 - 25);

      const t0 = performance.now();
      const [, , fresh] = await settledSuggestions(page, el, 1.0, "Books");
      const elapsed = performance.now() - t0;
      expect(fresh).toBe(true);
      expect(polls).toBe(2);
      expect(elapsed).toBeLessThan(85);
      cleanup();
    }
  });

  test("keeps 100 ms polling while busy even near settle boundary and clamps sleep to the remaining deadline", async () => {
    const pollTimes: number[] = [];
    let changedAt = 0;
    const { ctx } = rig((method, params) => {
      if (method === "Runtime.callFunctionOn") {
        const fn = String(params["functionDeclaration"] ?? "");
        if (fn.includes("suggestionState")) {
          pollTimes.push(performance.now());
          return { result: { value: { busy: true, changed: changedAt, since: changedAt - 10, now: 10_000 + performance.now() } } };
        }
        if (fn.includes("suggestions(")) return { result: { type: "object", objectId: "OBJ-OPTS" } };
        return { result: { value: [] } };
      }
      if (method === "Runtime.getProperties") return { result: [] };
      return undefined;
    });
    const page = await ctx.state.page();
    const el = new Element(page.mainFrame ?? "MAIN", "OBJ-COMBO", 56, "combobox");
    changedAt = 10_000 + performance.now() - (SUGGESTION_SETTLE * 1000 - 25);

    const t0 = performance.now();
    const [, , fresh] = await settledSuggestions(page, el, 0.14, "Books");
    const elapsed = performance.now() - t0;
    expect(fresh).toBe(false);
    expect(pollTimes.length).toBeGreaterThanOrEqual(2);
    expect(pollTimes.length).toBeLessThanOrEqual(4);
    expect((pollTimes[1] as number) - (pollTimes[0] as number)).toBeGreaterThanOrEqual(85);
    expect(elapsed).toBeGreaterThanOrEqual(130);
    expect(elapsed).toBeLessThan(180);
  });
});
