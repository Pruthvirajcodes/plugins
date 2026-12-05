import { afterEach, describe, expect, test } from "bun:test";
import "./libc-loaded.ts";
import { Cancelled, withSignal } from "../src/browse/cdp/cancel.ts";
import { BrowseError, Usage } from "../src/browse/daemon-errors.ts";
import { cmdForm } from "../src/browse/commands/extract.ts";
import { cmdWait } from "../src/browse/commands/wait.ts";
import { Element } from "../src/browse/state/page.ts";
import { cleanup, rig } from "./m3/capture-helpers.ts";

afterEach(cleanup);

async function catchRejection(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  return null;
}

describe("Wave 24: event-driven wait --url, single-call wait selector, and stateless fused cmdForm", () => {
  test("wait --url wakes on main-frame events without extra getFrameTree calls across non-matching redirects, ignores subframes, rejects bad timeouts, and supports fallback polling", async () => {
    let treeCalls = 0;
    const { ctx } = rig((method) => {
      if (method === "Page.getFrameTree") {
        treeCalls += 1;
        return { frameTree: { frame: { id: "F1", url: "https://example.com/start", loaderId: "L1" } } };
      }
      return undefined;
    });
    const page = await ctx.state.page();
    treeCalls = 0;
    page.framesChanged();

    const badTimeout = await catchRejection(() => cmdWait(ctx, ["--url", "**/done", "--timeout", "oops"]));
    expect(badTimeout).toBeInstanceOf(Usage);
    const blankTimeout = await catchRejection(() => cmdWait(ctx, ["--url", "**/done", "--timeout="]));
    expect(blankTimeout).toBeInstanceOf(Usage);
    const negTimeout = await catchRejection(() => cmdWait(ctx, ["--url", "**/done", "--timeout", "-10"]));
    expect(negTimeout).toBeInstanceOf(Usage);
    expect(treeCalls).toBe(0);

    let emitted = false;
    const waitPromise = cmdWait(ctx, ["--url", "**/done", "--timeout", "1000"]);
    setTimeout(() => {
      page.onEvent("Page.frameNavigated", { frame: { id: "F-SUB", parentId: "F1", url: "https://example.com/done", loaderId: "L-SUB" } });
      for (let hop = 1; hop <= 10; hop += 1) {
        page.onEvent("Page.navigatedWithinDocument", { frameId: "F1", url: `https://example.com/step/${hop}` });
      }
      setImmediate(() => {
        emitted = true;
        page.onEvent("Page.navigatedWithinDocument", { frameId: "F1", url: "https://example.com/done" });
      });
    }, 5);

    const res = await waitPromise;
    expect(emitted).toBe(true);
    expect(res.text).toBe("https://example.com/done");
    expect(treeCalls).toBe(1);

    let fallbackTrees = 0;
    const fallback = rig((method) => {
      if (method === "Page.getFrameTree") {
        fallbackTrees += 1;
        const url = fallbackTrees >= 2 ? "https://example.com/polled" : "https://example.com/start";
        return { frameTree: { frame: { id: "F1", url, loaderId: "L1" } } };
      }
      return undefined;
    });
    const polled = await cmdWait(fallback.ctx, ["--url", "**/polled", "--timeout", "1000"]);
    expect(polled.text).toBe("https://example.com/polled");
    expect(fallbackTrees).toBe(2);
  });

  test("wait <selector> validates --state, skips pierce only on the 25 ms poll, catches shadow DOM and slow-probe deadlines, supports presence without measuring visibility, and preserves error codes", async () => {
    const { ctx: badStateCtx } = rig(() => undefined);
    const badStateErr = await catchRejection(() => cmdWait(badStateCtx, ["#x", "--state", "invisible", "--timeout", "200"]));
    expect(badStateErr).toBeInstanceOf(Usage);
    const emptyStateErr = await catchRejection(() => cmdWait(badStateCtx, ["#x", "--state=", "--timeout", "200"]));
    expect(emptyStateErr).toBeInstanceOf(Usage);

    let stateCalls = 0;
    let describeCalls = 0;
    const { ctx } = rig((method, params) => {
      if (method === "Runtime.callFunctionOn") {
        const fn = String(params["functionDeclaration"] ?? "");
        if (fn.includes("ardiaBrowse.query(s)") && fn.includes("ardiaBrowse.visible(el)")) {
          stateCalls += 1;
          return { result: { value: stateCalls >= 2 ? "visible" : null } };
        }
        if (fn === "() => document") return { result: { type: "object", objectId: "OBJ-DOC" } };
      }
      if (method === "DOM.describeNode") {
        describeCalls += 1;
        return { node: { backendNodeId: 1, nodeName: "#document", children: [] } };
      }
      return undefined;
    });

    const res = await cmdWait(ctx, ["#banner", "--timeout", "1000"]);
    expect(res.data).toEqual({ selector: "#banner", waited: "selector" });
    expect(stateCalls).toBe(2);
    expect(describeCalls).toBe(1);

    const needVisibleArgs: unknown[] = [];
    const presenceRig = rig((method, params) => {
      if (method === "Runtime.callFunctionOn") {
        const fn = String(params["functionDeclaration"] ?? "");
        if (fn.includes("ardiaBrowse.query(s)") && fn.includes("needVisible")) {
          const args = Array.isArray(params["arguments"]) ? (params["arguments"] as { value?: unknown }[]) : [];
          needVisibleArgs.push(args[1]?.value);
          return { result: { value: "present" } };
        }
      }
      return undefined;
    });
    const attachedRes = await cmdWait(presenceRig.ctx, ["xpath=//label/text()", "--state", "attached", "--timeout", "200"]);
    expect(attachedRes.data).toEqual({ selector: "xpath=//label/text()", waited: "selector" });
    expect(needVisibleArgs).toEqual([false]);

    let shadowPierces = 0;
    const shadowRig = rig((method, params) => {
      if (method === "Runtime.callFunctionOn") {
        const fn = String(params["functionDeclaration"] ?? "");
        if (fn.includes("ardiaBrowse.query(s)") && fn.includes("needVisible")) {
          return { result: { type: "object", subtype: "null", value: null } };
        }
        if (fn === "() => document") return { result: { type: "object", objectId: "OBJ-DOC" } };
        if (fn.includes("ardiaBrowse.queryAll(s, root)")) {
          shadowPierces += 1;
          if (shadowPierces >= 2) return { result: { type: "object", objectId: "OBJ-SHADOW-EL" } };
          return { result: { type: "object", subtype: "null", value: null } };
        }
        if (fn.includes("ardiaBrowse.visible(el)")) return { result: { value: true } };
      }
      if (method === "DOM.describeNode") {
        if (params["objectId"] === "OBJ-SHADOW-EL") return { node: { backendNodeId: 99, nodeName: "DIV" } };
        return { node: { backendNodeId: 1, nodeName: "#document", shadowRoots: [{ shadowRootType: "closed", backendNodeId: 50 }] } };
      }
      if (method === "DOM.resolveNode") return { object: { objectId: "OBJ-ROOT-50" } };
      return undefined;
    });
    const shadowStart = performance.now();
    const shadowRes = await cmdWait(shadowRig.ctx, ["#in-shadow", "--timeout", "500"]);
    expect(shadowRes.data).toEqual({ selector: "#in-shadow", waited: "selector" });
    expect(shadowPierces).toBe(2);
    expect(performance.now() - shadowStart).toBeLessThan(250);

    let slowProbes = 0;
    let slowPierces = 0;
    const slowRig = rig((method, params) => {
      if (method === "Runtime.callFunctionOn") {
        const fn = String(params["functionDeclaration"] ?? "");
        if (fn === "() => document") return { result: { type: "object", objectId: "OBJ-DOC" } };
        if (fn.includes("ardiaBrowse.queryAll(s, root)")) {
          slowPierces += 1;
          if (slowPierces >= 2) return { result: { type: "object", objectId: "OBJ-SLOW-SHADOW" } };
          return { result: { type: "object", subtype: "null", value: null } };
        }
        if (fn.includes("ardiaBrowse.visible(el)")) return { result: { value: true } };
      }
      if (method === "DOM.describeNode") {
        if (params["objectId"] === "OBJ-SLOW-SHADOW") return { node: { backendNodeId: 105, nodeName: "DIV" } };
        return { node: { backendNodeId: 1, nodeName: "#document", shadowRoots: [{ shadowRootType: "closed", backendNodeId: 52 }] } };
      }
      if (method === "DOM.resolveNode") return { object: { objectId: "OBJ-ROOT-52" } };
      return undefined;
    });
    const origSend = slowRig.browser.send.bind(slowRig.browser);
    slowRig.browser.send = async (method, params, opts) => {
      if (method === "Runtime.callFunctionOn" && String(params?.["functionDeclaration"] ?? "").includes("needVisible")) {
        slowProbes += 1;
        if (slowProbes === 2) await new Promise((r) => setTimeout(r, 70));
        return { result: { type: "object", subtype: "null", value: null } };
      }
      return origSend(method, params, opts);
    };
    const slowRes = await cmdWait(slowRig.ctx, ["#slow-shadow", "--timeout", "60"]);
    expect(slowRes.data).toEqual({ selector: "#slow-shadow", waited: "selector" });
    expect(slowProbes).toBe(2);
    expect(slowPierces).toBe(2);

    const hiddenShadowRig = rig((method, params) => {
      if (method === "Runtime.callFunctionOn") {
        const fn = String(params["functionDeclaration"] ?? "");
        if (fn.includes("ardiaBrowse.query(s)") && fn.includes("needVisible")) {
          return { result: { type: "object", subtype: "null", value: null } };
        }
        if (fn === "() => document") return { result: { type: "object", objectId: "OBJ-DOC" } };
        if (fn.includes("ardiaBrowse.queryAll(s, root)")) return { result: { type: "object", objectId: "OBJ-VISIBLE-SHADOW" } };
        if (fn.includes("ardiaBrowse.visible(el)")) return { result: { value: true } };
      }
      if (method === "DOM.describeNode") {
        if (params["objectId"] === "OBJ-VISIBLE-SHADOW") return { node: { backendNodeId: 101, nodeName: "DIV" } };
        return { node: { backendNodeId: 1, nodeName: "#document", shadowRoots: [{ shadowRootType: "closed", backendNodeId: 51 }] } };
      }
      if (method === "DOM.resolveNode") return { object: { objectId: "OBJ-ROOT-51" } };
      return undefined;
    });
    const hiddenErr = await catchRejection(() => cmdWait(hiddenShadowRig.ctx, ["#still-visible", "--state", "hidden", "--timeout", "60"]));
    expect(hiddenErr).toBeInstanceOf(BrowseError);
    expect((hiddenErr as BrowseError).code).toBe("timeout");

    const badSelRig = rig((method, params) => {
      if (method === "Runtime.callFunctionOn" && String(params["functionDeclaration"] ?? "").includes("ardiaBrowse.query(s)")) {
        return { exceptionDetails: { text: "Uncaught", exception: { description: "SyntaxError: invalid selector" } } };
      }
      return undefined;
    });
    const badStateSelErr = await catchRejection(() => cmdWait(badSelRig.ctx, ["[broken", "--timeout", "2000"]));
    expect(badStateSelErr).toBeInstanceOf(BrowseError);
    expect((badStateSelErr as BrowseError).text).toContain("Invalid selector [broken");
    expect((badStateSelErr as BrowseError).code).toBe("page_script_error");

    const badTextSelErr = await catchRejection(() => cmdWait(badSelRig.ctx, ["[broken", "--text", "ok", "--timeout", "2000"]));
    expect(badTextSelErr).toBeInstanceOf(BrowseError);
    expect((badTextSelErr as BrowseError).text).toContain("Invalid selector [broken");
    expect((badTextSelErr as BrowseError).code).toBe("page_script_error");

    const cancelRig = rig((method, params) => {
      if (method === "Runtime.callFunctionOn" && String(params["functionDeclaration"] ?? "").includes("ardiaBrowse.query(s)")) {
        return { result: { type: "object", subtype: "null", value: null } };
      }
      if (method === "Runtime.callFunctionOn" && String(params["functionDeclaration"] ?? "") === "() => document") {
        return { result: { type: "object", objectId: "OBJ-DOC" } };
      }
      if (method === "DOM.describeNode") return { node: { backendNodeId: 1, nodeName: "#document", children: [] } };
      return undefined;
    });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 15);
    expect(await catchRejection(() => withSignal(ac.signal, () => cmdWait(cancelRig.ctx, ["#never", "--timeout", "2000"])))).toBeInstanceOf(Cancelled);
  });

  test("cmdForm embeds metadata in the returned remote array with zero shared page state, releases the remote object, guards against mid-scan navigation and index gaps, and isolates concurrent sessions", async () => {
    const released: string[] = [];
    const runtimeCalls: string[] = [];
    let scanSeq = 0;
    const makeRig = (prefix: string) =>
      rig((method, params) => {
        if (method === "Runtime.callFunctionOn") {
          const fn = String(params["functionDeclaration"] ?? "");
          const args = Array.isArray(params["arguments"]) ? (params["arguments"] as { value?: unknown }[]) : [];
          if (fn.includes("submitFacts")) {
            expect(fn.includes("formScans")).toBe(false);
            runtimeCalls.push(`${prefix}:FORM_SCAN`);
            const scope = args[0]?.value ?? null;
            if (scope === "#missing") return { result: { type: "object", subtype: "null", value: null } };
            scanSeq += 1;
            return { result: { type: "object", objectId: `OBJ-ARR-${prefix}-${scope ?? "all"}-${scanSeq}` } };
          }
        }
        if (method === "Runtime.getProperties") {
          const id = String(params["objectId"] ?? "");
          const isBeta = id.includes("#beta");
          const meta = {
            fieldCount: 2,
            stop: null,
            fieldFacts: [
              { tag: "input", type: "text", role: "", label: isBeta ? "BetaEmail" : "AlphaEmail", name: "email", value: isBeta ? "b@b.com" : "a@a.com", checked: null, disabled: false, required: true, readonly: false, invalid: "", autocomplete: "", options: null, optionLabels: null },
              { tag: "input", type: "password", role: "", label: "Password", name: "pw", value: "hunter2", checked: null, disabled: false, required: true, readonly: false, invalid: "", autocomplete: "current-password", options: null, optionLabels: null },
            ],
            submitFacts: [{ label: isBeta ? "BetaSave" : "AlphaSave", disabled: false }],
          };
          return {
            result: [
              { name: "0", value: { type: "string", value: JSON.stringify(meta) } },
              { name: "1", value: { type: "object", objectId: `${id}-F0` } },
              { name: "2", value: { type: "object", objectId: `${id}-F1` } },
              { name: "3", value: { type: "object", objectId: `${id}-S0` } },
            ],
          };
        }
        if (method === "DOM.describeNode") {
          const id = String(params["objectId"] ?? "");
          const backend = id.endsWith("-F0") ? 10 : id.endsWith("-F1") ? 11 : 12;
          return { node: { backendNodeId: backend, nodeName: backend === 12 ? "BUTTON" : "INPUT" } };
        }
        if (method === "Runtime.releaseObject") {
          released.push(String(params["objectId"] ?? ""));
          return {};
        }
        return undefined;
      });

    const alpha = makeRig("S1");
    const beta = makeRig("S2");
    const [resA, resB] = await Promise.all([cmdForm(alpha.ctx, ["-s", "#alpha"]), cmdForm(beta.ctx, ["-s", "#beta"])]);
    const dataA = resA.data as { fields: { ref: string; label: string; value: string }[]; submits: { ref: string; label: string; disabled: boolean }[] };
    const dataB = resB.data as { fields: { ref: string; label: string; value: string }[]; submits: { ref: string; label: string; disabled: boolean }[] };
    expect(runtimeCalls).toEqual(["S1:FORM_SCAN", "S2:FORM_SCAN"]);
    expect(dataA.fields.map((f) => [f.ref, f.label, f.value])).toEqual([
      ["e1", "AlphaEmail", "a@a.com"],
      ["e2", "Password", "••••"],
    ]);
    expect(dataA.submits).toEqual([{ ref: "e3", label: "AlphaSave", disabled: false }]);
    expect(dataB.fields.map((f) => [f.ref, f.label, f.value])).toEqual([
      ["e1", "BetaEmail", "b@b.com"],
      ["e2", "Password", "••••"],
    ]);
    expect(dataB.submits).toEqual([{ ref: "e3", label: "BetaSave", disabled: false }]);
    await new Promise((r) => setImmediate(r));
    expect(released.length).toBe(2);

    const missingErr = await catchRejection(() => cmdForm(alpha.ctx, ["-s", "#missing"]));
    expect(missingErr).toBeInstanceOf(BrowseError);
    expect((missingErr as BrowseError).code).toBe("not_found");

    let navigated = false;
    const navRig = rig((method) => {
      if (method === "Runtime.callFunctionOn") return { result: { type: "object", objectId: "OBJ-NAV" } };
      if (method === "Runtime.getProperties") {
        const meta = {
          fieldCount: 1,
          stop: null,
          fieldFacts: [{ tag: "input", type: "password", role: "", label: "Pin", name: "pin", value: "1234", checked: null, disabled: false, required: false, readonly: false, invalid: "", autocomplete: "", options: null, optionLabels: null }],
          submitFacts: [],
        };
        return {
          result: [
            { name: "0", value: { type: "string", value: JSON.stringify(meta) } },
            { name: "1", value: { type: "object", objectId: "OBJ-NAV-F0" } },
          ],
        };
      }
      if (method === "DOM.describeNode") {
        if (!navigated) {
          navigated = true;
          navPage.onEvent("Page.frameNavigated", { frame: { id: navPage.mainFrame, url: "https://example.com/other", loaderId: "L2" } });
        }
        return { node: { backendNodeId: 77, nodeName: "INPUT" } };
      }
      return undefined;
    });
    const navPage = await navRig.ctx.state.page();
    const navErr = await catchRejection(() => cmdForm(navRig.ctx, []));
    expect(navErr).toBeInstanceOf(BrowseError);
    expect((navErr as BrowseError).code).toBe("document_changed");
    expect(navRig.ctx.state.refs.size).toBe(0);

    const gapRig = rig((method) => {
      if (method === "Runtime.callFunctionOn") return { result: { type: "object", objectId: "OBJ-GAP" } };
      if (method === "Runtime.getProperties") {
        const meta = {
          fieldCount: 2,
          stop: null,
          fieldFacts: [
            { tag: "input", type: "text", role: "", label: "A", name: "a", value: "1", checked: null, disabled: false, required: false, readonly: false, invalid: "", autocomplete: "", options: null, optionLabels: null },
            { tag: "input", type: "text", role: "", label: "B", name: "b", value: "2", checked: null, disabled: false, required: false, readonly: false, invalid: "", autocomplete: "", options: null, optionLabels: null },
          ],
          submitFacts: [],
        };
        return {
          result: [
            { name: "0", value: { type: "string", value: JSON.stringify(meta) } },
            { name: "1", value: { type: "object", objectId: "OBJ-GAP-F0" } },
            { name: "3", value: { type: "object", objectId: "OBJ-GAP-F2" } },
          ],
        };
      }
      return undefined;
    });
    const gapErr = await catchRejection(() => cmdForm(gapRig.ctx, []));
    expect(gapErr).toBeInstanceOf(BrowseError);
    expect((gapErr as BrowseError).code).toBe("document_changed");
    expect(gapRig.ctx.state.refs.size).toBe(0);

    const extraRig = rig((method) => {
      if (method === "Runtime.callFunctionOn") return { result: { type: "object", objectId: "OBJ-EXTRA" } };
      if (method === "Runtime.getProperties") {
        const meta = {
          fieldCount: 1,
          stop: null,
          fieldFacts: [{ tag: "input", type: "text", role: "", label: "A", name: "a", value: "1", checked: null, disabled: false, required: false, readonly: false, invalid: "", autocomplete: "", options: null, optionLabels: null }],
          submitFacts: [],
        };
        return {
          result: [
            { name: "0", value: { type: "string", value: JSON.stringify(meta) } },
            { name: "1", value: { type: "object", objectId: "OBJ-EXTRA-F0" } },
            { name: "2", value: { type: "object", objectId: "OBJ-EXTRA-F1" } },
          ],
        };
      }
      return undefined;
    });
    const extraErr = await catchRejection(() => cmdForm(extraRig.ctx, []));
    expect(extraErr).toBeInstanceOf(BrowseError);
    expect((extraErr as BrowseError).code).toBe("document_changed");
    expect(extraRig.ctx.state.refs.size).toBe(0);

    let oopifNavigated = false;
    const oopifRig = rig((method, _params, session) => {
      if (method === "Page.getFrameTree" && session === "S-CHILD") {
        return { frameTree: { frame: { id: "F-CHILD", url: oopifNavigated ? "https://other.test/child" : "https://sub.test/child", loaderId: oopifNavigated ? "LC2" : "LC1" } } };
      }
      if (method === "Runtime.callFunctionOn") return { result: { type: "object", objectId: "OBJ-OOPIF" } };
      if (method === "Runtime.getProperties") {
        const meta = {
          fieldCount: 1,
          stop: null,
          fieldFacts: [{ tag: "input", type: "password", role: "", label: "Secret", name: "s", value: "pw", checked: null, disabled: false, required: false, readonly: false, invalid: "", autocomplete: "", options: null, optionLabels: null }],
          submitFacts: [],
        };
        return {
          result: [
            { name: "0", value: { type: "string", value: JSON.stringify(meta) } },
            { name: "1", value: { type: "object", objectId: "OBJ-OOPIF-F0" } },
          ],
        };
      }
      if (method === "DOM.describeNode") {
        if (!oopifNavigated) {
          oopifNavigated = true;
          oopifPage.onChildEvent("S-CHILD", "Page.frameNavigated", { frame: { id: "F-CHILD", url: "https://other.test/child", loaderId: "LC2" } });
        }
        return { node: { backendNodeId: 88, nodeName: "INPUT" } };
      }
      return undefined;
    });
    const oopifPage = await oopifRig.ctx.state.page();
    oopifPage.oopifs.set("S-CHILD", { root: "F-CHILD", parentSession: oopifPage.session ?? "S1" });
    oopifPage.frameSessions.set("F-CHILD", "S-CHILD");
    oopifPage.frames.set("F-CHILD", { id: "F-CHILD", url: "https://sub.test/child", loader: "LC1", parent: oopifPage.mainFrame, name: "", origin: "https://sub.test" });
    oopifRig.ctx.state.frames.set(oopifPage.targetId, "F-CHILD");
    const oopifErr = await catchRejection(() => cmdForm(oopifRig.ctx, []));
    expect(oopifErr).toBeInstanceOf(BrowseError);
    expect((oopifErr as BrowseError).code).toBe("document_changed");
    expect(oopifRig.ctx.state.refs.size).toBe(0);

    const refRig = rig((method, params) => {
      if (method === "DOM.resolveNode") return { object: { objectId: "OBJ-REF" } };
      if (method === "Runtime.callFunctionOn" && String(params["functionDeclaration"] ?? "").includes("ardiaBrowse.visible(el)")) {
        return { result: { value: false } };
      }
      return undefined;
    });
    const refPage = await refRig.ctx.state.page();
    const refId = refRig.ctx.state.addRef(refPage, new Element("F1", "OBJ-REF", 200, "div"), "generic", "Box");
    const refRes = await cmdWait(refRig.ctx, [`@${refId}`, "--state", "hidden", "--timeout", "500"]);
    expect(refRes.data).toEqual({ selector: `@${refId}`, waited: "selector" });
  });
});
