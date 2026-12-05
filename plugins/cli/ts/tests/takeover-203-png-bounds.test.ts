import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
import { BrowseError } from "../src/browse/daemon-errors.ts";
import { decodePng, PngCorrupt } from "../src/browse/media/png.ts";

const SIGNATURE = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function chunk(kind: string, body: Uint8Array, declared: number = body.length): Uint8Array {
  const out = new Uint8Array(12 + body.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, declared);
  for (let index = 0; index < 4; index += 1) out[4 + index] = kind.charCodeAt(index);
  out.set(body, 8);
  return out;
}

function header(width: number, height: number): Uint8Array {
  const body = new Uint8Array(13);
  const view = new DataView(body.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  body[8] = 8;
  body[9] = 6;
  return body;
}

function png(width: number, height: number, idat: Uint8Array): Uint8Array {
  return Buffer.concat([SIGNATURE, chunk("IHDR", header(width, height)), chunk("IDAT", idat), chunk("IEND", new Uint8Array(0))]);
}

function thrown(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("expected a throw");
}

describe("PNG decode bounds", () => {
  test("a file over the compressed input budget is refused before anything is inflated", () => {
    const rows = new Uint8Array(2 * (2 * 4 + 1));
    const file = png(2, 2, deflateSync(rows));
    expect(decodePng(file).width).toBe(2);
    const error = thrown(() => decodePng(file, { inputBytes: file.length - 1, decodedBytes: 1 << 20 }));
    expect(error).toBeInstanceOf(BrowseError);
    expect((error as Error).message).toContain("too large");
  });

  test("IHDR dimensions past the decoded byte budget are refused before inflate", () => {
    const bomb = deflateSync(new Uint8Array(4 * 1024 * 1024));
    const error = thrown(() => decodePng(png(70_000, 70_000, bomb)));
    expect(error).toBeInstanceOf(BrowseError);
    expect((error as Error).message).toContain("too large to decode");
    const tall = thrown(() => decodePng(png(1, 0x7fffffff, bomb)));
    expect((tall as Error).message).toContain("too large to decode");
    const small = thrown(() => decodePng(png(64, 64, bomb), { inputBytes: 1 << 30, decodedBytes: 64 * 64 * 4 - 1 }));
    expect((small as Error).message).toContain("too large to decode");
  });

  test("IDAT that inflates past the size its IHDR declares stops at that size", () => {
    const bomb = deflateSync(new Uint8Array(64 * 1024 * 1024));
    const started = performance.now();
    const error = thrown(() => decodePng(png(1, 1, bomb)));
    expect(error).toBeInstanceOf(PngCorrupt);
    expect((error as Error).message).toContain("past its declared size");
    expect(performance.now() - started).toBeLessThan(2000);
  });

  test("chunk lengths running past the file or past 2^31-1 are corrupt, not silently truncated", () => {
    const rows = deflateSync(new Uint8Array(2 * (2 * 4 + 1)));
    const pastEnd = Buffer.concat([SIGNATURE, chunk("IHDR", header(2, 2)), chunk("IDAT", rows, rows.length + 50)]);
    expect((thrown(() => decodePng(pastEnd)) as Error).message).toContain("runs past the end");
    const huge = Buffer.concat([SIGNATURE, chunk("IHDR", header(2, 2)), chunk("IDAT", rows, 0x80000000)]);
    expect(thrown(() => decodePng(huge))).toBeInstanceOf(PngCorrupt);
  });

  test("a zero width or height is corrupt and refused before inflate", () => {
    const bomb = deflateSync(new Uint8Array(64 * 1024 * 1024));
    for (const [width, height] of [
      [70_000, 0],
      [0, 70_000],
      [0, 0],
    ] as const) {
      const started = performance.now();
      const error = thrown(() => decodePng(png(width, height, bomb)));
      expect(error).toBeInstanceOf(PngCorrupt);
      expect((error as Error).message).toContain("out of range");
      expect(performance.now() - started).toBeLessThan(50);
    }
  });

  test("a chunk whose CRC runs past the end of the file is corrupt", () => {
    const rows = deflateSync(new Uint8Array(2 * (2 * 4 + 1)));
    const whole = Buffer.concat([SIGNATURE, chunk("IHDR", header(2, 2)), chunk("IDAT", rows)]);
    expect(decodePng(whole).width).toBe(2);
    for (const cut of [1, 4]) {
      const error = thrown(() => decodePng(whole.subarray(0, whole.length - cut)));
      expect(error).toBeInstanceOf(PngCorrupt);
      expect((error as Error).message).toContain("IDAT chunk runs past the end");
    }
  });

  test("IHDR width or height past 2^31-1 is corrupt", () => {
    const rows = deflateSync(new Uint8Array(10));
    expect(thrown(() => decodePng(png(0x80000000, 1, rows)))).toBeInstanceOf(PngCorrupt);
    expect(thrown(() => decodePng(png(1, 0x80000000, rows)))).toBeInstanceOf(PngCorrupt);
  });
});

describe("a native PNG refusal never falls open to the JS decoder", () => {
  test("decode, encode and compare surface the refusal instead of returning a JS result", () => {
    const probe = path.join(path.dirname(fileURLToPath(import.meta.url)), "png-native-refusal-probe.ts");
    const done = spawnSync(process.execPath, [probe], { encoding: "utf8", timeout: 30_000 });
    expect(done.status).toBe(0);
    expect(JSON.parse(done.stdout)).toEqual({ results: ["PngCorrupt", "BrowseError", "BrowseError"], calls: ["unfilter", "pack", "compare"] });
  });
});
