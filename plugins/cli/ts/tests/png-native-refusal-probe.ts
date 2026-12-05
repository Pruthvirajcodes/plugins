import { mock } from "bun:test";
import { writeSync } from "node:fs";
import { deflateSync } from "node:zlib";
import * as libc from "../src/libc.ts";

const calls: string[] = [];
mock.module("../src/libc.ts", () => ({
  ...libc,
  pngUnfilterNative: () => {
    calls.push("unfilter");
    throw new libc.NativePngRefused("unfilter", "ENOMEM");
  },
  pngPackRgbaNative: () => {
    calls.push("pack");
    throw new libc.NativePngRefused("pack", "ENOMEM");
  },
  pngCompareNative: () => {
    calls.push("compare");
    throw new libc.NativePngRefused("compare", "ERANGE");
  },
}));

const { decodePng, encodePng, comparePixels, Image } = await import("../src/browse/media/png.ts");

function part(kind: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  new DataView(out.buffer).setUint32(0, data.length);
  for (let index = 0; index < 4; index += 1) out[4 + index] = kind.charCodeAt(index);
  out.set(data, 8);
  return out;
}

const head = new Uint8Array(13);
new DataView(head.buffer).setUint32(0, 2);
new DataView(head.buffer).setUint32(4, 2);
head[8] = 8;
head[9] = 6;
const file = Buffer.concat([Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), part("IHDR", head), part("IDAT", deflateSync(new Uint8Array(18))), part("IEND", new Uint8Array(0))]);
const image = new Image(2, 2, new Uint8Array(16));

function outcome(run: () => unknown): string {
  try {
    run();
    return "returned";
  } catch (error) {
    return (error as Error).constructor.name;
  }
}

const results = [outcome(() => decodePng(file)), outcome(() => encodePng(image)), outcome(() => comparePixels(image, image, 0.1))];
writeSync(1, `${JSON.stringify({ results, calls })}\n`);
