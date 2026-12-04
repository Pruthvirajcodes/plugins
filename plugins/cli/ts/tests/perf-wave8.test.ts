import { describe, expect, setDefaultTimeout, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import "./libc-loaded.ts";
import { rememberShotBytes, shotBytesOf } from "../src/browse/capture/store.ts";
import { encodePng, Image } from "../src/browse/media/png.ts";
import { Runner, whenReady } from "../src/browse/script/host.ts";
import { DISPLAY_BYTES, displayAnswer, inlineShot, rememberShot } from "../src/browse/script/script.ts";
import { collect } from "../src/browse/snapshot/collect.ts";
import { markSecret } from "../src/browse/state/secrets.ts";
import type { DisplayImage } from "../src/browse/metrics.ts";
import { displayRefs } from "../src/mcp/index.ts";
import { displayContent, readDisplayImage } from "../src/mcp/server.ts";
import { type DisplayRef } from "../src/mcp/tools.ts";
import type { State } from "../src/browse/state/state.ts";
import type { Page } from "../src/browse/state/page.ts";
import { reader, run as runFlow } from "../src/browse/flows/flowrun.ts";

setDefaultTimeout(30_000);

type Answer = { ok: boolean; text?: string; data?: unknown; error?: string; code?: string };
type Answerer = (request: Record<string, unknown>) => Answer;

async function runScript(source: string, answer: Answerer): Promise<{ result: Record<string, unknown>; requests: Record<string, unknown>[] }> {
  const runner = new Runner();
  await whenReady(runner);
  try {
    runner.send({ type: "start", source, state: "{}", readBatch: 100, stateLimit: 1 << 24, repl: true, spill: 0 });
    const requests: Record<string, unknown>[] = [];
    for (;;) {
      const event = await runner.next();
      if (event.type === "request") {
        const request = JSON.parse(event.request) as Record<string, unknown>;
        requests.push(request);
        setTimeout(() => runner.send({ type: "reply", id: request["id"] as number, answer: JSON.stringify(answer(request)) }), 1);
      } else if (event.type === "done") return { result: JSON.parse(event.result) as Record<string, unknown>, requests };
      else if (event.type === "exit") throw new Error(`runner exited: ${JSON.stringify(event)}`);
    }
  } finally {
    runner.kill();
  }
}

function makePng(width: number, height: number): Uint8Array {
  return encodePng(new Image(width, height, new Uint8Array(width * height * 4).fill(180)));
}

describe("Wave 8 zero-disk MCP screenshots", () => {
  test("inlineShot + displayRefs + readDisplayImage transfer screenshots in memory without disk reads", async () => {
    const state = {} as State;
    const pngBytes = makePng(16, 12);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wave8-shot-stat-"));
    try {
      const fakePath = path.join(tmpDir, "shot-1.png");
      fs.writeFileSync(fakePath, pngBytes);
      rememberShot(state, fakePath, { path: fakePath, scale: 0.5, dpr: 2, viewport: { width: 1280, height: 800 }, image: { width: 16, height: 12 } });
      rememberShotBytes(state, fakePath, pngBytes, "png");

      const shown: DisplayImage[] = [];
      const ans = displayAnswer(state, shown, fakePath, (f) => f, (shot) => inlineShot(state, shot));
      expect(ans.ok).toBe(true);
      expect(shown.length).toBe(1);
      expect(shown[0]?.mimeType).toBe("image/png");
      expect(typeof shown[0]?.data).toBe("string");

      const parsed = displayRefs(shown);
      expect(parsed.length).toBe(1);
      expect(parsed[0]?.data).toBe(shown[0]?.data);
      expect(parsed[0]?.mimeType).toBe("image/png");

      fs.unlinkSync(fakePath);
      const image = await readDisplayImage(parsed[0] as DisplayRef, []);
      expect(image).not.toBeNull();
      expect(image?.mimeType).toBe("image/png");
      expect(image?.width).toBe(16);
      expect(image?.height).toBe(12);
      expect(Buffer.from(image!.data, "base64").equals(pngBytes)).toBe(true);

      const blocks = await displayContent(parsed, []);
      expect(blocks.length).toBe(2);
      expect(blocks[1]?.type).toBe("image");

      const realPath = path.join(tmpDir, "shot.png");
      fs.writeFileSync(realPath, pngBytes);
      rememberShotBytes(state, realPath, pngBytes, "png");
      expect(shotBytesOf(state, realPath)?.bytes.byteLength).toBe(pngBytes.byteLength);
      const diffBytes = makePng(20, 14);
      fs.writeFileSync(realPath, diffBytes);
      expect(shotBytesOf(state, realPath)).toBeNull();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("readDisplayImage rejects invalid inline magic bytes, wrong mime, and oversized payloads", async () => {
    const badMagic: DisplayRef = {
      path: "/tmp/x.png",
      scale: 1,
      dpr: 1,
      viewport: null,
      image: null,
      region: null,
      dev: null,
      ino: null,
      size: 10,
      data: Buffer.from("not-a-png-file").toString("base64"),
      mimeType: "image/png",
    };
    expect(await readDisplayImage(badMagic, [])).toBeNull();

    const badMime: DisplayRef = { ...badMagic, data: Buffer.from(makePng(4, 4)).toString("base64"), mimeType: "image/svg+xml" };
    expect(await readDisplayImage(badMime, [])).toBeNull();

    const rawB64 = Buffer.from(makePng(4, 4)).toString("base64");
    const dirtyB64: DisplayRef = { ...badMagic, data: `${rawB64.slice(0, 12)}!!!${rawB64.slice(12)}`, mimeType: "image/png" };
    expect(await readDisplayImage(dirtyB64, [])).toBeNull();

    const state = {} as State;
    const hugePath = "/tmp/never-written-on-disk/huge.png";
    rememberShot(state, hugePath, { path: hugePath });
    rememberShotBytes(state, hugePath, new Uint8Array(DISPLAY_BYTES + 10), "png");
    expect(inlineShot(state, { path: hugePath, scale: null, dpr: null, viewport: null, image: null, region: null })).toBeNull();
  });

  test("shotBuffers LRU evicts oldest entries cleanly when exceeding cap", () => {
    const state = {} as State;
    const sample = makePng(8, 8);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wave8-lru-"));
    try {
      for (let i = 0; i < 12; i += 1) {
        const file = path.join(tmpDir, `s-${i}.png`);
        fs.writeFileSync(file, sample);
        rememberShotBytes(state, file, sample, "png");
      }
      expect(shotBytesOf(state, path.join(tmpDir, "s-0.png"))).toBeNull();
      expect(shotBytesOf(state, path.join(tmpDir, "s-11.png"))).not.toBeNull();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("page.screenshot passes format and quality flags through in script prelude", async () => {
    const { result, requests } = await runScript(
      "return await page.screenshot({ format: 'jpeg', quality: 72, scale: 0.5 });",
      (req) => {
        const argv = req["argv"] as string[] | undefined;
        if (argv?.[0] === "screenshot") return { ok: true, text: "ok", data: { path: "/tmp/s.jpg" } };
        return { ok: true, text: "ok", data: {} };
      },
    );
    expect(result["kind"]).toBe("done");
    expect(requests[0]?.["argv"]).toEqual(["screenshot", "--scale", "0.5", "--screenshot-format", "jpeg", "--screenshot-quality", "72"]);
  });
});

describe("Wave 8 speculative DOM-epoch snapshot cache", () => {
  test("cached collect skips AXTree on unchanged DOM epoch and invalidates on mutation, form hash, or secret", async () => {
    let axCalls = 0;
    let mutateDuringAx = false;
    let domEpoch: Record<string, unknown> | null = { epoch: 1, url: "https://example.test/", title: "Home", sx: 0, sy: 0, vw: 1280, vh: 800, activeTag: "BODY", activeId: "", formHash: 12345, styleHash: 777 };
    const fakeFrame = { id: "F1", url: "https://example.test/", loader: "L1", parent: null, name: "", origin: "https://example.test" };
    const page = {
      targetId: "T1",
      mainFrame: "F1",
      frames: new Map([["F1", fakeFrame]]),
      frameSessions: new Map<string, string>(),
      mutationEpoch: 0,
      frameTreeSettled: true,
      refreshFrames: async () => page.frames,
      sessionFor: () => null,
      loader: () => "L1",
      send: async (method: string) => {
        if (method === "Accessibility.getFullAXTree") {
          axCalls += 1;
          if (mutateDuringAx && domEpoch !== null) {
            domEpoch = { ...domEpoch, epoch: Number(domEpoch["epoch"]) + 1 };
            mutateDuringAx = false;
          }
          return {
            nodes: [
              { nodeId: "1", role: { value: "RootWebArea" }, name: { value: "Home" }, backendDOMNodeId: 1, childIds: ["2"] },
              { nodeId: "2", role: { value: "button" }, name: { value: "Save" }, backendDOMNodeId: 10, childIds: [] },
            ],
          };
        }
        return {};
      },
      call: async (fn: string) => {
        if (fn.includes("__ardiaDomEpoch")) return domEpoch === null ? null : { ...domEpoch };
        if (fn.includes("ardiaBrowse.clickables")) return { known: [], hints: [], fresh: 0, title: "Home" };
        return [];
      },
      elementsFrom: async () => [],
    } as unknown as Page;

    let refSeq = 0;
    const state = {
      instance: "i1",
      refs: new Map(),
      frameFor: () => "F1",
      refForNode: (_p: Page, _f: string, backend: number) => `e${backend || ++refSeq}`,
      knownRef: () => null,
    } as unknown as State;

    mutateDuringAx = true;
    await collect(state, page, null, true, { cached: true });
    expect(axCalls).toBe(1);

    const first = await collect(state, page, null, true, { cached: true });
    expect(axCalls).toBe(2);
    expect(first.length).toBeGreaterThan(0);

    const second = await collect(state, page, null, true, { cached: true });
    expect(axCalls).toBe(2);
    expect(second).not.toBe(first);
    expect(second[0]?.name).toBe(first[0]?.name);

    domEpoch = { ...domEpoch!, styleHash: 888 };
    await collect(state, page, null, true, { cached: true });
    expect(axCalls).toBe(3);

    domEpoch = { ...domEpoch!, formHash: 99999 };
    await collect(state, page, null, true, { cached: true });
    expect(axCalls).toBe(4);

    await collect(state, page, null, true, { cached: true });
    expect(axCalls).toBe(4);

    page.mutationEpoch += 1;
    await collect(state, page, null, true, { cached: true });
    expect(axCalls).toBe(5);

    await collect(state, page, null, true, { cached: true });
    expect(axCalls).toBe(5);

    markSecret(state, page, "F1", "L1", 10);
    await collect(state, page, null, true, { cached: true });
    expect(axCalls).toBe(6);
  });
});

describe("Wave 8 flow run warm same-origin tab reuse", () => {
  test("reuses another session-owned attached tab on the flow origin instead of opening a temp tab", async () => {
    const origOpen = reader.open;
    const origGoto = reader.goto;
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "w8-flow-"));
    let openedNew = 0;
    let calledOnT2 = 0;
    try {
      const flowDir = path.join(tmpRoot, "flows");
      fs.mkdirSync(flowDir, { recursive: true });
      const flowFile = {
        name: "demo-list",
        site: "example.test",
        startUrl: "https://example.test/app",
        hosts: ["https://example.test"],
        params: [],
        writes: false,
        verified: true,
        output: "r1",
        steps: [
          {
            requests: [
              {
                id: "r1",
                method: "GET",
                url: "https://example.test/api/items",
                headers: { accept: "application/json" },
                kind: "json",
                expect: { signature: { items: [{ id: "any" }] }, list: "items" },
              },
            ],
          },
        ],
      };
      fs.writeFileSync(path.join(flowDir, "demo-list.json"), JSON.stringify(flowFile));

      const page1 = { targetId: "T1", url: "https://other.test/", sessionId: "S1", crashed: false, mainFrame: "F1", dialog: null, inFlight: false } as unknown as Page;
      const borrowedPage = { targetId: "T_BORROW", url: "https://example.test/borrowed", sessionId: "SB", crashed: false, mainFrame: "FB", dialog: null, inFlight: false } as unknown as Page;
      const dialogPage = { targetId: "T_DLG", url: "https://example.test/dlg", sessionId: "SD", crashed: false, mainFrame: "FD", dialog: { type: "alert" }, inFlight: false } as unknown as Page;
      const busyPage = { targetId: "T_BUSY", url: "https://example.test/busy", sessionId: "SZ", crashed: false, mainFrame: "FZ", dialog: null, inFlight: true } as unknown as Page;
      const page2 = {
        targetId: "T2",
        url: "https://example.test/dashboard",
        sessionId: "S2",
        crashed: false,
        mainFrame: "F2",
        dialog: null,
        inFlight: false,
        call: async (fn: string) => {
          if (fn.includes("location.href")) return "https://example.test/dashboard";
          calledOnT2 += 1;
          return { status: 200, mime: "application/json", text: JSON.stringify({ items: [{ id: 1 }, { id: 2 }] }) };
        },
      } as unknown as Page;

      const state = {
        config: { dataRoot: tmpRoot },
        current: "T1",
        attached: "T_BORROW",
        opened: new Set(["T1", "T_BORROW", "T_DLG", "T_BUSY", "T2"]),
        pages: new Map([
          ["T1", page1],
          ["T_BORROW", borrowedPage],
          ["T_DLG", dialogPage],
          ["T_BUSY", busyPage],
          ["T2", page2],
        ]),
        claims: { has: () => false },
        connect: async () => {},
      } as unknown as State;

      reader.open = async () => {
        openedNew += 1;
        return page2;
      };
      reader.goto = async () => {};

      const res = await runFlow({ state, options: {}, env: {}, cwd: tmpRoot, stdin: null } as never, tmpRoot, flowFile, {});
      expect(openedNew).toBe(0);
      expect(calledOnT2).toBe(1);
      expect(res.text).toContain("demo-list");
    } finally {
      reader.open = origOpen;
      reader.goto = origGoto;
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe("Wave 8 local script macros (runPlan & paginateAll)", () => {
  test("page.runPlan executes multi-step plans with expect assertions and optional failures", async () => {
    const seen: string[][] = [];
    const { result } = await runScript(
      `return await page.runPlan([
        { action: "fill", selector: "#email", value: "a@b.test" },
        { action: "select", selector: "#country", value: "US" },
        { action: "press", key: "Enter" },
        { action: "press", selector: "#search", key: "Tab" },
        { action: "click", selector: "#missing", optional: true },
        { action: "click", selector: "#submit", expect: "Saved" },
        { action: "snapshot", options: { interactive: true, cached: true } },
      ]);`,
      (req) => {
        const argv = (req["argv"] as string[]) ?? [];
        seen.push(argv);
        if (argv[0] === "click" && argv[1] === "#missing") return { ok: false, error: "not found", code: "not_found" };
        if (argv[0] === "get" && argv[1] === "text") return { ok: true, text: "Saved", data: { text: "Saved" } };
        if (argv[0] === "snapshot") return { ok: true, text: "- button \"Done\" [ref=e1]", data: {} };
        return { ok: true, text: "ok", data: {} };
      },
    );
    expect(result["kind"]).toBe("done");
    const val = result["value"] as Record<string, unknown>;
    expect(val["ok"]).toBe(true);
    expect(val["completed"]).toBe(6);
    expect(val["total"]).toBe(7);
    expect(seen).toContainEqual(["select", "#country", "US"]);
    expect(seen).toContainEqual(["press", "Enter"]);
    expect(seen).toContainEqual(["press", "#search", "Tab"]);
    expect(seen.some((a) => a[0] === "snapshot" && a.includes("--cached"))).toBe(true);
  });

  test("page.paginateAll extracts rows across pages, deduplicates typed/missing keys, waits for delayed updates, and rejects maxPages: 0", async () => {
    let pageNum = 0;
    let delayedReads = 0;
    const pagesData = [
      [{ id: 1, title: "One" }, { id: "1", title: "OneStr" }, { title: "NoIdA" }],
      [{ id: 1, title: "One" }, { id: 3, title: "Three" }, { title: "NoIdB" }],
      [{ id: 4, title: "Four" }],
    ];
    const { result } = await runScript(
      `return await page.paginateAll({
        extract: { selector: ".row", fields: ["id", "title"] },
        next: ".next-btn",
        dedupeBy: "id",
        maxPages: 10,
        changeTimeoutMs: 500,
      });`,
      (req) => {
        if (req["op"] === "sleep") return { ok: true, text: "", data: {} };
        const argv = (req["argv"] as string[]) ?? [];
        if (argv[0] === "query") {
          if (pageNum === 1 && delayedReads === 0) {
            delayedReads += 1;
            return { ok: true, text: "", data: { rows: pagesData[0] } };
          }
          if (pageNum === 2 && delayedReads === 1) {
            delayedReads += 1;
            return { ok: true, text: "", data: { rows: [] } };
          }
          return { ok: true, text: "", data: { rows: pagesData[pageNum] ?? [] } };
        }
        if (argv[0] === "get" && argv[1] === "count") return { ok: true, text: "", data: { count: pageNum < 2 ? 1 : 0 } };
        if (argv[0] === "is" && argv[1] === "visible") return { ok: true, text: "", data: { visible: true } };
        if (argv[0] === "is" && argv[1] === "enabled") return { ok: true, text: "", data: { enabled: true } };
        if (argv[0] === "click") {
          pageNum += 1;
          return { ok: true, text: "ok", data: {} };
        }
        return { ok: true, text: "ok", data: {} };
      },
    );
    expect(result["kind"]).toBe("done");
    const val = result["value"] as Record<string, unknown>;
    expect(val["pages"]).toBe(3);
    expect(val["count"]).toBe(6);
    expect(val["stoppedBecause"]).toBe("no_next");
    expect((val["items"] as { title: string }[]).map((x) => x.title)).toEqual(["One", "OneStr", "NoIdA", "Three", "NoIdB", "Four"]);

    const badMax = await runScript(`return await page.paginateAll({ extract: ".row", next: ".next", maxPages: 0 });`, () => ({ ok: true, text: "", data: {} }));
    expect(badMax.result["kind"]).toBe("error");
    expect(String(badMax.result["message"])).toContain("maxPages");
  });
});
