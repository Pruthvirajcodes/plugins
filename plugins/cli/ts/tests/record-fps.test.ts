import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { cmdRecord, encoderArgv, parseFps, recordingSummary } from "../src/browse/capture/record.ts";
import { captureOf } from "../src/browse/capture/store.ts";
import { Usage } from "../src/browse/daemon-errors.ts";
import { commandHelp } from "../src/browse/help.ts";
import { COMMAND_FLAGS } from "../src/browse/tables.ts";
import { cleanup, cleanups, emit, rig, scratchDir, tick } from "./m3/capture-helpers.ts";

afterEach(cleanup);

function visible(method: string, params: Record<string, unknown>) {
  if (method === "Runtime.callFunctionOn" && String(params["functionDeclaration"]).includes("visibilityState")) {
    return { result: { type: "boolean", value: false } };
  }
  return undefined;
}

function stubFfmpeg(exit = 0, stderr = ""): string {
  const dir = scratchDir("ardia-record-bin-");
  const script = `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/argv"\ncat > "${dir}/frames"\nprintf '${stderr}' >&2\nexit ${exit}\n`;
  fs.writeFileSync(path.join(dir, "ffmpeg"), script, { mode: 0o755 });
  const saved = process.env["PATH"];
  process.env["PATH"] = `${dir}:/usr/bin:/bin`;
  cleanups.push(() => {
    process.env["PATH"] = saved;
  });
  return dir;
}

describe("browse record --fps", () => {
  test("parseFps accepts 1-60 integers and rejects out-of-range or non-integer values", () => {
    expect(parseFps(undefined)).toBe(25);
    expect(parseFps("1")).toBe(1);
    expect(parseFps("25")).toBe(25);
    expect(parseFps("60")).toBe(60);
    for (const bad of ["0", "61", "-5", "30.5", "abc", ""]) {
      expect(() => parseFps(bad)).toThrow(Usage);
    }
  });

  test("recordingSummary flags screencast lag only when repeated frames push unique rate below 90% of target", () => {
    expect(recordingSummary("a.webm", 60, { writtenFrames: 360, uniqueFrames: 360, repeatedFrames: 0 }, 360)).toEqual({
      path: "a.webm",
      fps: 60,
      frames: 360,
      uniqueFrames: 360,
      repeatedFrames: 0,
      receivedFrames: 360,
      achievedFps: 60,
      lagged: false,
    });
    expect(recordingSummary("b.webm", 60, { writtenFrames: 60, uniqueFrames: 56, repeatedFrames: 4 }, 60)).toMatchObject({
      achievedFps: 56,
      lagged: false,
    });
    expect(recordingSummary("c.webm", 60, { writtenFrames: 360, uniqueFrames: 220, repeatedFrames: 140 }, 220)).toEqual({
      path: "c.webm",
      fps: 60,
      frames: 360,
      uniqueFrames: 220,
      repeatedFrames: 140,
      receivedFrames: 220,
      achievedFps: 36.7,
      lagged: true,
    });
    expect(recordingSummary("empty.webm", 60, { writtenFrames: 0, uniqueFrames: 0, repeatedFrames: 0 }, 0)).toMatchObject({
      achievedFps: null,
      lagged: false,
    });
  });

  test("record start --fps 60 passes -framerate 60 to ffmpeg and reports fps in output", async () => {
    const dir = stubFfmpeg();
    const { ctx, state } = rig(visible);
    const started = await cmdRecord(ctx, ["start", "--fps", "60", "fast.webm"]);
    expect(started.text).toBe("✓ Recording started (fast.webm, 60 fps)");
    expect(started.data).toEqual({ path: "fast.webm", started: true, fps: 60 });

    const page = await state.page();
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    emit(state, page, "Page.screencastFrame", { data: jpeg.toString("base64"), metadata: {}, sessionId: 1 });
    await tick(120);

    const stopped = await cmdRecord(ctx, ["stop"]);
    const argv = fs.readFileSync(path.join(dir, "argv"), "utf8").trimEnd().split("\n");
    const rateIndex = argv.indexOf("-framerate");
    expect(rateIndex).toBeGreaterThan(-1);
    expect(argv[rateIndex + 1]).toBe("60");
    expect(argv).toEqual(encoderArgv("ffmpeg", ctx.path("fast.webm"), 60).slice(1));

    const data = stopped.data as Record<string, unknown>;
    expect(data["fps"]).toBe(60);
    expect(Number(data["frames"])).toBeGreaterThanOrEqual(4);
  });

  test("record stop stays quiet when fresh frames keep up with --fps", async () => {
    stubFfmpeg();
    const { ctx, state } = rig(visible);
    await cmdRecord(ctx, ["start", "--fps", "10", "steady.webm"]);
    const page = await state.page();
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    let seq = 1;
    const feeder = setInterval(() => {
      emit(state, page, "Page.screencastFrame", { data: jpeg.toString("base64"), metadata: {}, sessionId: seq });
      seq += 1;
    }, 20);
    cleanups.push(() => clearInterval(feeder));
    emit(state, page, "Page.screencastFrame", { data: jpeg.toString("base64"), metadata: {}, sessionId: 0 });
    await tick(260);
    clearInterval(feeder);

    const stopped = await cmdRecord(ctx, ["stop"]);
    const data = stopped.data as Record<string, unknown>;
    expect(data["fps"]).toBe(10);
    expect(Number(data["frames"])).toBeGreaterThanOrEqual(2);
    expect(data["repeatedFrames"]).toBe(0);
    expect(data["lagged"]).toBe(false);
    expect(stopped.text).toBe("✓ Recording saved to steady.webm");
  });

  test("default record start keeps 25 fps", async () => {
    const dir = stubFfmpeg();
    const { ctx } = rig(visible);
    const started = await cmdRecord(ctx, ["start", "default.webm"]);
    expect(started.text).toBe("✓ Recording started (default.webm)");
    expect(started.data).toEqual({ path: "default.webm", started: true, fps: 25 });
    await cmdRecord(ctx, ["stop"]);
    const argv = fs.readFileSync(path.join(dir, "argv"), "utf8").trimEnd().split("\n");
    expect(argv[argv.indexOf("-framerate") + 1]).toBe("25");
  });

  test("--fps validates 1-60 integer bounds before starting screencast", async () => {
    stubFfmpeg();
    const { browser, ctx } = rig(visible);
    for (const bad of ["0", "61", "-5", "30.5", "abc", ""]) {
      await expect(cmdRecord(ctx, ["start", "--fps", bad, "bad.webm"])).rejects.toBeInstanceOf(Usage);
    }
    expect(browser.methods()).not.toContain("Page.startScreencast");

    const low = await cmdRecord(ctx, ["start", "low.webm", "--fps=1"]);
    expect(low.data).toEqual({ path: "low.webm", started: true, fps: 1 });
    await cmdRecord(ctx, ["stop"]);
  });

  test("record restart accepts --fps, and bad --fps on restart or --fps on stop leaves active recording running", async () => {
    const dir = stubFfmpeg();
    const { ctx, state } = rig(visible);
    await cmdRecord(ctx, ["start", "--fps", "30", "first.webm"]);

    await expect(cmdRecord(ctx, ["stop", "--fps", "30"])).rejects.toBeInstanceOf(Usage);
    expect(captureOf(state).recording).not.toBeNull();

    await expect(cmdRecord(ctx, ["restart", "--fps", "99", "second.webm"])).rejects.toBeInstanceOf(Usage);
    expect(captureOf(state).recording).not.toBeNull();

    const restarted = await cmdRecord(ctx, ["restart", "--fps", "45", "second.webm"]);
    expect(restarted.text).toBe("✓ Recording started (second.webm, 45 fps)");
    expect(restarted.data).toEqual({ path: "second.webm", started: true, fps: 45 });
    await cmdRecord(ctx, ["stop"]);
    const argv = fs.readFileSync(path.join(dir, "argv"), "utf8").trimEnd().split("\n");
    expect(argv[argv.indexOf("-framerate") + 1]).toBe("45");
  });

  test("record stop reports repeated frames and effective unique fps when screencast cannot keep up", async () => {
    stubFfmpeg();
    const { ctx, state } = rig(visible);
    await cmdRecord(ctx, ["start", "--fps", "60", "slow.webm"]);
    const page = await state.page();
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    emit(state, page, "Page.screencastFrame", { data: jpeg.toString("base64"), metadata: {}, sessionId: 1 });
    await tick(150);
    emit(state, page, "Page.screencastFrame", { data: jpeg.toString("base64"), metadata: {}, sessionId: 2 });
    await tick(50);

    const stopped = await cmdRecord(ctx, ["stop"]);
    const data = stopped.data as Record<string, unknown>;
    expect(data["path"]).toBe("slow.webm");
    expect(data["fps"]).toBe(60);
    expect(data["lagged"]).toBe(true);
    expect(Number(data["uniqueFrames"])).toBeLessThan(Number(data["frames"]));
    expect(Number(data["repeatedFrames"])).toBe(Number(data["frames"]) - Number(data["uniqueFrames"]));
    expect(Number(data["achievedFps"])).toBeLessThan(60);
    expect(stopped.text).toContain("✓ Recording saved to slow.webm");
    expect(stopped.text).toContain("unique fps");
    expect(stopped.text).toContain("60 fps target");
    expect(stopped.text).toContain("frames repeated");
  });

  test("short low-fps recording preserves a received frame when stopped before the first interval", async () => {
    const dir = stubFfmpeg();
    const { ctx, state } = rig(visible);
    await cmdRecord(ctx, ["start", "--fps", "1", "short.webm"]);
    const page = await state.page();
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    emit(state, page, "Page.screencastFrame", { data: jpeg.toString("base64"), metadata: {}, sessionId: 1 });
    await tick(100);

    const stopped = await cmdRecord(ctx, ["stop"]);
    const data = stopped.data as Record<string, unknown>;
    expect(data["fps"]).toBe(1);
    expect(Number(data["frames"])).toBeGreaterThanOrEqual(1);
    expect(Number(data["uniqueFrames"])).toBeGreaterThanOrEqual(1);
    expect(data["repeatedFrames"]).toBe(0);
    expect(data["lagged"]).toBe(false);
    expect(fs.readFileSync(path.join(dir, "frames")).length).toBeGreaterThanOrEqual(jpeg.length);
  });

  test("CLI tables and help text expose --fps on record", () => {
    expect(COMMAND_FLAGS["record"]).toContain("--fps");
    expect(commandHelp("record")).toContain("--fps");
  });

  test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))("real ffmpeg encodes a 60 fps WebM when --fps 60 is passed", async () => {
    const dir = scratchDir("ardia-record-real-");
    const jpegPath = path.join(dir, "frame.jpg");
    const made = Bun.spawnSync(["ffmpeg", "-y", "-f", "lavfi", "-i", "color=c=blue:s=64x64:d=0.04", "-frames:v", "1", jpegPath], { stdout: "ignore", stderr: "pipe" });
    expect(made.exitCode).toBe(0);
    const frameB64 = fs.readFileSync(jpegPath).toString("base64");

    const { ctx, state } = rig(visible);
    await cmdRecord(ctx, ["start", "--fps", "60", "real.webm"]);
    const page = await state.page();
    let seq = 1;
    const feeder = setInterval(() => {
      emit(state, page, "Page.screencastFrame", { data: frameB64, metadata: {}, sessionId: seq });
      seq += 1;
    }, 10);
    cleanups.push(() => clearInterval(feeder));
    emit(state, page, "Page.screencastFrame", { data: frameB64, metadata: {}, sessionId: 0 });
    await tick(200);
    clearInterval(feeder);

    const stopped = await cmdRecord(ctx, ["stop"]);
    expect((stopped.data as Record<string, unknown>)["fps"]).toBe(60);

    const outPath = ctx.path("real.webm");
    const probe = Bun.spawnSync(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=avg_frame_rate,r_frame_rate", "-of", "default=noprint_wrappers=1", outPath], { stdout: "pipe", stderr: "pipe" });
    expect(probe.exitCode).toBe(0);
    const probeText = probe.stdout.toString("utf8");
    expect(probeText).toContain("r_frame_rate=60/1");
  });
});
