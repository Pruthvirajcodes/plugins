import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import "./libc-loaded.ts";
import { Cancelled, withSignal } from "../src/browse/cdp/cancel.ts";
import { DialogBlocked, refuseIfDialog } from "../src/browse/changes/dialogs.ts";
import { cmdStyles } from "../src/browse/capture/devtools.ts";
import { diffScreenshot } from "../src/browse/media/commands.ts";
import { encodePng } from "../src/browse/media/png.ts";
import { ControlRefused, controlCall, resetControlPool } from "../src/browse/state/apptabs.ts";
import type { Ctx } from "../src/browse/commands/ctx.ts";
import type { Page } from "../src/browse/state/page.ts";
import type { Listener } from "../src/browse/state/state.ts";

describe("Wave 15: pooled devtools control calls, slot reservation, event-driven dialogs, and parallel probes", () => {
  test("controlCall pools small read-only devtools RPCs, keeps devtools.batch dedicated, and shares deadline across retry", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ardia-w15-pool-"));
    const sockPath = path.join(dir, "ArdiaControl.sock");
    let connections = 0;
    let stylesCalls = 0;
    let issuesCalls = 0;
    let batchCalls = 0;
    let dropNext = false;
    let delayMs = 0;
    const server = net.createServer((socket) => {
      connections += 1;
      let buf = "";
      socket.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        for (let at = buf.indexOf("\n"); at >= 0; at = buf.indexOf("\n")) {
          const msg = JSON.parse(buf.slice(0, at)) as { id: number; method: string };
          buf = buf.slice(at + 1);
          if (msg.method === "hello") {
            socket.write(`${JSON.stringify({ id: msg.id, result: { app: "Ardia", version: "0.2.50", protocol: 4 } })}\n`);
            continue;
          }
          if (msg.method === "devtools.styles") {
            stylesCalls += 1;
            if (dropNext) {
              dropNext = false;
              setTimeout(() => socket.destroy(), delayMs);
              return;
            }
          }
          if (msg.method === "devtools.issues") {
            issuesCalls += 1;
            if (dropNext) {
              dropNext = false;
              socket.destroy();
              return;
            }
          }
          if (msg.method === "devtools.batch") {
            batchCalls += 1;
            if (dropNext) {
              dropNext = false;
              socket.destroy();
              return;
            }
          }
          const respond = () => {
            if (!socket.destroyed) socket.write(`${JSON.stringify({ id: msg.id, result: { ok: msg.method } })}\n`);
          };
          if (delayMs > 0) setTimeout(respond, delayMs);
          else respond();
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(sockPath, resolve));
    try {
      resetControlPool();
      const [a, b, c] = await Promise.all([
        controlCall(sockPath, null, "devtools.styles", { tab: "tab-1" }, 5),
        controlCall(sockPath, null, "devtools.issues", { tab: "tab-1" }, 5),
        controlCall(sockPath, null, "devtools.causeChainFunction", { tab: "tab-1" }, 5),
      ]);
      expect(a).toEqual({ ok: "devtools.styles" });
      expect(b).toEqual({ ok: "devtools.issues" });
      expect(c).toEqual({ ok: "devtools.causeChainFunction" });
      expect(connections).toBe(1);

      const batchReply = await controlCall(sockPath, null, "devtools.batch", { session: "s1", commands: [] }, 5);
      expect(batchReply).toEqual({ ok: "devtools.batch" });
      expect(connections).toBe(2);
      expect(batchCalls).toBe(1);

      dropNext = true;
      const retried = await controlCall(sockPath, null, "devtools.styles", { tab: "tab-1" }, 5);
      expect(retried).toEqual({ ok: "devtools.styles" });
      expect(connections).toBe(3);
      expect(stylesCalls).toBe(3);

      dropNext = true;
      let issuesErr: unknown = null;
      try {
        await controlCall(sockPath, null, "devtools.issues", { tab: "tab-1" }, 5);
      } catch (error) {
        issuesErr = error;
      }
      expect(issuesErr).toBeInstanceOf(ControlRefused);
      expect(issuesCalls).toBe(2);

      await controlCall(sockPath, null, "devtools.styles", { tab: "tab-1" }, 5);
      dropNext = true;
      delayMs = 80;
      let budgetErr: unknown = null;
      try {
        await controlCall(sockPath, null, "devtools.styles", { tab: "tab-1" }, 0.12);
      } catch (error) {
        budgetErr = error;
      }
      expect(budgetErr).toBeInstanceOf(ControlRefused);
      expect((budgetErr as ControlRefused).code).toBe("timeout");
    } finally {
      resetControlPool();
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("ControlConn reserves slots synchronously and counts aborted in-flight requests until server replies", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ardia-w15-cap-"));
    const sockPath = path.join(dir, "ArdiaControl.sock");
    let peakPerConn = 0;
    let totalConns = 0;
    const heldReplies: (() => void)[] = [];
    const server = net.createServer((socket) => {
      totalConns += 1;
      let inFlight = 0;
      let buf = "";
      socket.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        for (let at = buf.indexOf("\n"); at >= 0; at = buf.indexOf("\n")) {
          const msg = JSON.parse(buf.slice(0, at)) as { id: number; method: string; params?: { hold?: boolean } };
          buf = buf.slice(at + 1);
          if (msg.method === "hello") {
            socket.write(`${JSON.stringify({ id: msg.id, result: { app: "Ardia", version: "0.2.50", protocol: 4 } })}\n`);
            continue;
          }
          inFlight += 1;
          peakPerConn = Math.max(peakPerConn, inFlight);
          if (inFlight > 32) {
            socket.destroy();
            return;
          }
          const send = () => {
            inFlight -= 1;
            if (!socket.destroyed) socket.write(`${JSON.stringify({ id: msg.id, result: { id: msg.id } })}\n`);
          };
          if (msg.params?.hold) heldReplies.push(send);
          else setTimeout(send, 10);
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(sockPath, resolve));
    try {
      resetControlPool();
      await controlCall(sockPath, null, "windows", null, 5);
      expect(totalConns).toBe(1);

      const burst = await Promise.all(Array.from({ length: 33 }, () => controlCall(sockPath, null, "windows", null, 5)));
      expect(burst.length).toBe(33);
      expect(peakPerConn).toBeLessThanOrEqual(24);
      expect(totalConns).toBeGreaterThan(1);

      resetControlPool();
      peakPerConn = 0;
      await controlCall(sockPath, null, "windows", null, 5);
      const keeper = controlCall(sockPath, null, "tabs.diagnostics", { hold: true }, 5);
      const aborters = Array.from({ length: 24 }, () => new AbortController());
      const cancelled = aborters.map((ac) => controlCall(sockPath, null, "devtools.styles", { hold: true }, 5, ac.signal).catch((err) => err));
      await new Promise((resolve) => setTimeout(resolve, 20));
      for (const ac of aborters) ac.abort();
      const errs = await Promise.all(cancelled);
      expect(errs.every((e) => e instanceof Cancelled)).toBe(true);
      const extra = await controlCall(sockPath, null, "windows", null, 5);
      expect(extra).toBeTruthy();
      expect(peakPerConn).toBeLessThanOrEqual(24);
      for (const send of heldReplies.splice(0)) send();
      expect(await keeper).toBeTruthy();
    } finally {
      for (const send of heldReplies.splice(0)) send();
      resetControlPool();
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("refuseIfDialog wakes on close, honors same-turn abort, stops immediately on confirm swap, and times out stuck alert", async () => {
    const listeners: Listener[] = [];
    const page = {
      dialog: { type: "alert", message: "hello" } as Record<string, unknown> | null,
      state: { autoDialog: true, listeners },
    } as unknown as Page;
    let closedFired = false;
    setTimeout(() => {
      closedFired = true;
      page.dialog = null;
      for (const listener of [...listeners]) listener(page, "Page.javascriptDialogClosed", {}, null);
    }, 5);
    const wakeStart = performance.now();
    await refuseIfDialog(page, "click");
    expect(closedFired).toBe(true);
    expect(performance.now() - wakeStart).toBeLessThan(40);
    expect(listeners.length).toBe(0);

    page.dialog = { type: "alert", message: "race" };
    const ac = new AbortController();
    setTimeout(() => {
      page.dialog = null;
      for (const listener of [...listeners]) listener(page, "Page.javascriptDialogClosed", {}, null);
      ac.abort();
    }, 5);
    let sameTurnErr: unknown = null;
    try {
      await withSignal(ac.signal, () => refuseIfDialog(page, "click"));
    } catch (error) {
      sameTurnErr = error;
    }
    expect(sameTurnErr).toBeInstanceOf(Cancelled);
    expect(listeners.length).toBe(0);

    page.dialog = { type: "alert", message: "swapped" };
    setTimeout(() => {
      page.dialog = { type: "confirm", message: "proceed?" };
      for (const listener of [...listeners]) listener(page, "Page.javascriptDialogClosed", {}, null);
    }, 5);
    const swapStart = performance.now();
    let swappedErr: unknown = null;
    try {
      await refuseIfDialog(page, "click");
    } catch (error) {
      swappedErr = error;
    }
    expect(swappedErr).toBeInstanceOf(DialogBlocked);
    expect(performance.now() - swapStart).toBeLessThan(150);
    expect(listeners.length).toBe(0);

    page.dialog = { type: "alert", message: "stuck" };
    let stuckErr: unknown = null;
    try {
      await refuseIfDialog(page, "click");
    } catch (error) {
      stuckErr = error;
    }
    expect(stuckErr).toBeInstanceOf(DialogBlocked);
    expect(listeners.length).toBe(0);
  });

  test("cmdStyles keeps DOM.enable before CSS.enable, runs matched+computed concurrently, and diffScreenshot runs rect+viewportOf concurrently", async () => {
    const order: string[] = [];
    let domDone = false;
    let cssSawDomDone = false;
    let inFlight = 0;
    let peakStyles = 0;
    const listeners: Listener[] = [];
    const element = { frame: "main", objectId: "obj-1", backendId: 7, label: "#hero" };
    const page = {
      targetId: "t-1",
      mainFrame: "main",
      session: "sess-1",
      sessionFor: () => null,
      call: async () => null,
      send: async (method: string) => {
        order.push(method);
        if (method === "CSS.enable") cssSawDomDone = domDone;
        inFlight += 1;
        if (method === "CSS.getMatchedStylesForNode" || method === "CSS.getComputedStyleForNode") {
          peakStyles = Math.max(peakStyles, inFlight);
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
        inFlight -= 1;
        if (method === "DOM.enable") domDone = true;
        if (method === "DOM.requestNode") return { nodeId: 9 };
        if (method === "CSS.getMatchedStylesForNode") return { matchedCSSRules: [], inlineStyle: { cssProperties: [{ name: "color", value: "red" }] } };
        if (method === "CSS.getComputedStyleForNode") return { computedStyle: [{ name: "color", value: "rgb(255, 0, 0)" }] };
        return {};
      },
    } as unknown as Page;
    const ctx = {
      state: {
        listeners,
        endpoint: null,
        appTabOf: () => null,
        claims: { has: () => true, add: () => {}, delete: () => {} },
        config: { browseFd: null, key: "k" },
        page: async () => page,
        locate: async () => [page, element],
      },
      options: {},
      env: {},
    } as unknown as Ctx;

    const styled = await cmdStyles(ctx, ["#hero"]);
    expect(order.indexOf("DOM.enable")).toBeLessThan(order.indexOf("CSS.enable"));
    expect(cssSawDomDone).toBe(true);
    expect(peakStyles).toBe(2);
    expect(styled.text).toContain("color: red");

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ardia-w15-diff-"));
    try {
      const pngBytes = encodePng({ width: 2, height: 2, pixels: new Uint8Array(16).fill(255) });
      const basePath = path.join(dir, "base.png");
      const outPath = path.join(dir, "diff.png");
      fs.writeFileSync(basePath, pngBytes);
      let callInFlight = 0;
      let peakDiffCalls = 0;
      let capturedClip: unknown = null;
      const diffPage = {
        targetId: "t-2",
        mainFrame: "main",
        call: async (expr: string) => {
          callInFlight += 1;
          peakDiffCalls = Math.max(peakDiffCalls, callInFlight);
          await new Promise((resolve) => setTimeout(resolve, 10));
          callInFlight -= 1;
          if (expr.includes("rect")) return { x: 10, y: 20, width: 30, height: 40 };
          return { scrollX: 5, scrollY: 15 };
        },
        send: async (method: string, params?: Record<string, unknown>) => {
          if (method === "Page.captureScreenshot") {
            capturedClip = params?.["clip"];
            return { data: Buffer.from(pngBytes).toString("base64") };
          }
          return {};
        },
      } as unknown as Page;
      const diffCtx = {
        state: {
          page: async () => diffPage,
          locate: async () => [diffPage, element],
        },
        path: (p: string) => p,
        options: {},
        env: {},
      } as unknown as Ctx;
      const diffRes = await diffScreenshot(diffCtx, ["--baseline", basePath, "--output", outPath, "--selector", "#hero"]);
      expect(peakDiffCalls).toBe(2);
      expect(capturedClip).toEqual({ x: 15, y: 35, width: 30, height: 40, scale: 1 });
      expect((diffRes.data as Record<string, unknown>)["match"]).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
