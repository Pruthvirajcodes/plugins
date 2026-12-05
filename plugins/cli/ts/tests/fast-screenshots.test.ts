import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import "./libc-loaded.ts";
import { capturePng, cmdScreenshot, diffScreenshot } from "../src/browse/media/commands.ts";
import { LABEL } from "../src/browse/media/draw.ts";
import { decodePng, encodePng, Image } from "../src/browse/media/png.ts";
import { mediaHooks } from "../src/browse/commands/read.ts";
import { cleanup, rig } from "./m3/capture-helpers.ts";

afterEach(cleanup);

function solidPng(width: number, height: number, rgb: readonly [number, number, number] = [240, 240, 240]): Uint8Array {
  const pixels = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    pixels[i * 4] = rgb[0];
    pixels[i * 4 + 1] = rgb[1];
    pixels[i * 4 + 2] = rgb[2];
    pixels[i * 4 + 3] = 255;
  }
  return encodePng(new Image(width, height, pixels));
}

describe("fast screenshot pipeline and redundant layout elimination", () => {
  test("capturePng sets optimizeForSpeed for lossy WebP and throwaway PNGs while omitting it for lossless WebP, plain PNG and JPEG", async () => {
    const img = solidPng(4, 4);
    const webp = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPVP8 ")]);
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
    const { browser, ctx } = rig((method, params) =>
      method === "Page.captureScreenshot" ? { data: Buffer.from(params["format"] === "webp" ? webp : params["format"] === "jpeg" ? jpeg : img).toString("base64") } : undefined,
    );
    const page = await ctx.state.page();

    await capturePng(page, false, null, "png");
    await capturePng(page, false, null, "png", null, 1, true, true);
    await capturePng(page, false, null, "jpeg", 75, 1, true, true);
    await capturePng(page, false, null, "webp");
    await capturePng(page, false, null, "webp", 75);
    await capturePng(page, false, null, "webp", 100);

    const sent = browser.sent.filter((entry) => entry.method === "Page.captureScreenshot").map((entry) => entry.params);
    expect(sent).toEqual([
      { format: "png", fromSurface: true },
      { format: "png", fromSurface: true, optimizeForSpeed: true },
      { format: "jpeg", fromSurface: true, quality: 75 },
      { format: "webp", fromSurface: true, optimizeForSpeed: true },
      { format: "webp", fromSurface: true, quality: 75, optimizeForSpeed: true },
      { format: "webp", fromSurface: true, quality: 100 },
    ]);
  });

  test("cmdScreenshot --annotate uses fast capture for viewport and keeps fresh height and scroll offset for --annotate --full", async () => {
    const imgViewport = solidPng(800, 600);
    const imgFull = solidPng(800, 2200);
    const ax = [
      { nodeId: "1", role: { value: "RootWebArea" }, name: { value: "App" }, childIds: ["2"], backendDOMNodeId: 1 },
      { nodeId: "2", parentId: "1", role: { value: "button" }, name: { value: "Save" }, childIds: [], backendDOMNodeId: 42 },
    ];
    let fullShot = false;
    let layoutCalls = 0;
    const { browser, ctx } = rig((method, params) => {
      if (method === "Page.captureScreenshot") {
        return { data: Buffer.from(fullShot ? imgFull : imgViewport).toString("base64") };
      }
      if (method === "Page.getLayoutMetrics") {
        layoutCalls += 1;
        const height = layoutCalls <= 1 ? 1200 : 2200;
        return {
          cssVisualViewport: { clientWidth: 800, clientHeight: 600, pageX: 0, pageY: 300 },
          cssContentSize: { width: 800, height },
        };
      }
      if (method === "Accessibility.getFullAXTree") return { nodes: ax };
      if (method === "DOM.getContentQuads") return { quads: [[100, 50, 180, 50, 180, 90, 100, 90]] };
      if (method === "Runtime.callFunctionOn" && String(params["functionDeclaration"] ?? "").includes("ardiaBrowse.viewport")) {
        return { result: { value: { scrollX: 0, scrollY: 500 } } };
      }
      return undefined;
    });

    await ctx.state.page();
    layoutCalls = 0;
    const viewRes = await cmdScreenshot(ctx, ["view-ann.png", "--annotate"]);
    expect(viewRes.text).toContain('button "Save"');
    expect(browser.sent.filter((entry) => entry.method === "Page.captureScreenshot").at(-1)?.params).toEqual({
      format: "png",
      fromSurface: true,
      optimizeForSpeed: true,
    });

    fullShot = true;
    layoutCalls = 0;
    const fullRes = await cmdScreenshot(ctx, ["full-ann.png", "--annotate", "--full"]);
    expect(fullRes.text).toContain('button "Save"');
    expect(browser.sent.filter((entry) => entry.method === "Page.captureScreenshot").at(-1)?.params).toEqual({
      format: "png",
      fromSurface: true,
      optimizeForSpeed: true,
      clip: { x: 0, y: 0, width: 800, height: 2200, scale: 1 },
      captureBeyondViewport: true,
    });
    const drawn = decodePng(fs.readFileSync(ctx.path("full-ann.png")));
    const pixel = new Uint32Array(drawn.pixels.buffer, drawn.pixels.byteOffset, drawn.width * drawn.height)[550 * drawn.width + 100] as number;
    expect([pixel & 0xff, (pixel >> 8) & 0xff, (pixel >> 16) & 0xff]).toEqual([...LABEL]);
  });

  test("framedScreenshot skips redundant selector layoutOf, keeps growing full-page height fresh, and enables fast capture for --marks and framed --annotate", async () => {
    const img = solidPng(400, 300);
    const ax = [
      { nodeId: "1", role: { value: "RootWebArea" }, name: { value: "App" }, childIds: ["2"], backendDOMNodeId: 1 },
      { nodeId: "2", parentId: "1", role: { value: "button" }, name: { value: "Go" }, childIds: [], backendDOMNodeId: 12 },
    ];
    let layoutCalls = 0;
    let scrolled = false;
    let contentHeight = 1200;
    const { browser, ctx } = rig((method, params) => {
      if (method === "Page.captureScreenshot") return { data: Buffer.from(img).toString("base64") };
      if (method === "Page.getLayoutMetrics") {
        layoutCalls += 1;
        const height = contentHeight;
        contentHeight = 2200;
        return {
          cssVisualViewport: { clientWidth: 800, clientHeight: 600, pageX: 0, pageY: scrolled ? 400 : 0 },
          visualViewport: { clientWidth: 1600, clientHeight: 1200 },
          cssContentSize: { width: 800, height },
        };
      }
      if (method === "Accessibility.getFullAXTree") return { nodes: ax };
      if (method === "DOM.getContentQuads") return { quads: [[10, 10, 90, 10, 90, 40, 10, 40]] };
      if (method === "DOM.describeNode") return { node: { backendNodeId: 99, nodeName: "DIV" } };
      if (method === "DOM.scrollIntoViewIfNeeded") {
        scrolled = true;
        return {};
      }
      if (method === "Runtime.callFunctionOn") {
        const fn = String(params["functionDeclaration"] ?? "");
        if (fn.includes("devicePixelRatio")) return { result: { value: 2 } };
        if (fn.includes("ardiaBrowse.query")) return { result: { type: "object", subtype: "node", objectId: "OBJ1" } };
        if (fn.includes("ardiaBrowse.rect")) return { result: { value: { x: 20, y: 30, width: 200, height: 100 } } };
      }
      return undefined;
    });

    await ctx.state.page();
    layoutCalls = 0;
    contentHeight = 1200;
    await cmdScreenshot(ctx, ["full-scaled.png", "--full", "--scale", "0.5"]);
    const fullShot = browser.sent.filter((entry) => entry.method === "Page.captureScreenshot").at(-1)?.params;
    expect(fullShot).toEqual({
      format: "png",
      fromSurface: true,
      clip: { x: 0, y: 0, width: 800, height: 2200, scale: 0.25 },
      captureBeyondViewport: true,
    });

    layoutCalls = 0;
    scrolled = false;
    await cmdScreenshot(ctx, ["#card", "card.png", "--scale", "0.5"]);
    expect(layoutCalls).toBe(1);
    const selShot = JSON.parse(JSON.stringify(browser.sent.filter((entry) => entry.method === "Page.captureScreenshot").at(-1)?.params));
    expect(selShot).toEqual({
      format: "png",
      fromSurface: true,
      clip: { x: 20, y: 430, width: 200, height: 100, scale: 0.25 },
      captureBeyondViewport: true,
    });

    await cmdScreenshot(ctx, ["marked.png", "--marks", "--scale", "0.5"]);
    expect(browser.sent.filter((entry) => entry.method === "Page.captureScreenshot").at(-1)?.params?.["optimizeForSpeed"]).toBe(true);

    await cmdScreenshot(ctx, ["framed-ann.png", "--annotate", "--scale", "0.5"]);
    expect(browser.sent.filter((entry) => entry.method === "Page.captureScreenshot").at(-1)?.params?.["optimizeForSpeed"]).toBe(true);

    await cmdScreenshot(ctx, ["full-marked.png", "--full", "--marks", "--scale", "0.5"]);
    expect(browser.sent.filter((entry) => entry.method === "Page.captureScreenshot").at(-1)?.params?.["optimizeForSpeed"]).toBe(true);
  });

  test("diffScreenshot and diff url comparison hook use fast capture for throwaway PNGs", async () => {
    const red = solidPng(4, 4, [255, 0, 0]);
    const blue = solidPng(4, 4, [0, 0, 255]);
    const { browser, ctx } = rig((method) => (method === "Page.captureScreenshot" ? { data: Buffer.from(blue).toString("base64") } : undefined));
    fs.writeFileSync(ctx.path("base.png"), red);

    const diffRes = await diffScreenshot(ctx, ["--baseline", "base.png", "--output", "diff.png"]);
    expect(diffRes.text).toContain("16 of 16 pixels differ (100.0%)");
    expect(browser.sent.filter((entry) => entry.method === "Page.captureScreenshot").at(-1)?.params).toEqual({
      format: "png",
      fromSurface: true,
      optimizeForSpeed: true,
    });

    const page = await ctx.state.page();
    await mediaHooks.capturePng(page, false);
    expect(browser.sent.filter((entry) => entry.method === "Page.captureScreenshot").at(-1)?.params).toEqual({
      format: "png",
      fromSurface: true,
      optimizeForSpeed: true,
    });
  });
});
