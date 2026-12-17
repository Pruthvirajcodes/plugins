import { type GroupChild, spawnGroup } from "../../proc/group.ts";
import { Cancelled, currentSignal, sleep } from "../cdp/cancel.ts";
import { navigate } from "../commands/core.ts";
import type { Ctx } from "../commands/ctx.ts";
import { register } from "../commands/index.ts";
import { need, normalizeUrl, parse } from "../commands/parse.ts";
import { currentOrNew } from "../commands/shared.ts";
import { BrowseError, Gated, Usage } from "../daemon-errors.ts";
import { Result } from "../daemon/render.ts";
import { type Page } from "../state/page.ts";
import { monotonic } from "../state/wait.ts";
import { Screencast } from "./screencast.ts";
import { activate, captureOf, releaseClaim } from "./store.ts";
import { recordInteractions } from "../commands/record.ts";
import { codePoints } from "../../util/codepoints.ts";
import { trimSpace } from "../../util/space.ts";

export const FRAME_RATE = 25;
export const MIN_FPS = 1;
export const MAX_FPS = 60;
export const LAG_RATIO = 0.9;
export const ENCODER_WAIT = 60;
export const STDERR_TAIL = 400;
export const RECORD_FLAGS = { "--fps": "value" } as const;

export type Encoder = { group: GroupChild; stderr: Buffer[]; status: number | null };
export type RecordingStats = { writtenFrames: number; uniqueFrames: number; repeatedFrames: number };
export type StoppedRecording = {
  path: string;
  fps: number;
  frames: number;
  uniqueFrames: number;
  repeatedFrames: number;
  receivedFrames: number;
  achievedFps: number | null;
  lagged: boolean;
};
export type Recording = {
  cast: Screencast;
  process: Encoder;
  path: string;
  fps: number;
  stats: RecordingStats;
  pump: Promise<void>;
  halt: AbortController;
};

export function parseFps(value: unknown): number {
  if (value === undefined) return FRAME_RATE;
  const text = String(value);
  if (!/^[0-9]+$/u.test(text)) throw new Usage(`--fps must be a whole number between ${MIN_FPS} and ${MAX_FPS}`);
  const fps = Number(text);
  if (!Number.isSafeInteger(fps) || fps < MIN_FPS || fps > MAX_FPS) {
    throw new Usage(`--fps must be a whole number between ${MIN_FPS} and ${MAX_FPS}`);
  }
  return fps;
}

export function recordingSummary(path: string, fps: number, stats: RecordingStats, receivedFrames: number): StoppedRecording {
  const { writtenFrames: frames, uniqueFrames, repeatedFrames } = stats;
  const achievedFps = frames > 0 ? Math.round(((uniqueFrames / frames) * fps) * 10) / 10 : null;
  const lagged = frames > 0 && repeatedFrames > 0 && uniqueFrames / frames < LAG_RATIO;
  return { path, fps, frames, uniqueFrames, repeatedFrames, receivedFrames, achievedFps, lagged };
}

function stoppedText(stopped: StoppedRecording): string {
  const saved = `✓ Recording saved to ${stopped.path}`;
  if (!stopped.lagged) return saved;
  return `${saved}\nNote: screencast delivered ~${stopped.achievedFps} unique fps against ${stopped.fps} fps target (${stopped.repeatedFrames} of ${stopped.frames} frames repeated)`;
}

export function encoderArgv(ffmpeg: string, target: string, fps = FRAME_RATE): string[] {
  return [
    ffmpeg,
    "-loglevel",
    "error",
    "-y",
    "-f",
    "image2pipe",
    "-framerate",
    String(fps),
    "-c:v",
    "mjpeg",
    "-i",
    "-",
    "-c:v",
    "libvpx-vp9",
    "-b:v",
    "1500k",
    "-deadline",
    "realtime",
    "-cpu-used",
    "8",
    "-pix_fmt",
    "yuv420p",
    target,
  ];
}

export async function spawnEncoder(ffmpeg: string, target: string, fps = FRAME_RATE): Promise<Encoder> {
  const group = await spawnGroup(encoderArgv(ffmpeg, target, fps), { stdin: "pipe", stdout: "ignore", stderr: "pipe" });
  const encoder: Encoder = { group, stderr: [], status: null };
  group.child.stdin?.on("error", () => {});
  group.child.stderr?.on("data", (chunk: Buffer) => encoder.stderr.push(chunk));
  void group.closed.then((status) => {
    encoder.status = status;
    group.forget();
  });
  return encoder;
}

function write(encoder: Encoder, data: Buffer): Promise<void> {
  const stdin = encoder.group.child.stdin;
  if (stdin === null || stdin.destroyed) return Promise.reject(new Error("closed"));
  return new Promise((resolve, reject) => {
    stdin.write(data, (error) => (error ? reject(error) : resolve()));
  });
}

async function pump(cast: Screencast, encoder: Encoder, fps: number, stats: RecordingStats, halt: AbortSignal): Promise<void> {
  const interval = 1 / fps;
  let next = monotonic() + interval;
  let lastSeq = -1;
  let cached: Buffer | null = null;
  try {
    for (;;) {
      const wait = next - monotonic();
      if (wait > 0) await sleep(wait, halt);
      else if (halt.aborted) return;
      const now = monotonic();
      next = now - next > interval ? now + interval : next + interval;
      const latest = cast.latest;
      if (latest === null) continue;
      if (latest[0] !== lastSeq || cached === null) {
        const frame = Buffer.from(latest[1], "base64");
        await write(encoder, frame);
        cached = frame;
        lastSeq = latest[0];
        stats.writtenFrames += 1;
        stats.uniqueFrames += 1;
      } else {
        await write(encoder, cached);
        stats.writtenFrames += 1;
        stats.repeatedFrames += 1;
      }
    }
  } catch {
    return;
  }
}

export async function cmdRecord(ctx: Ctx, argv: string[]): Promise<Result> {
  const [options, args] = parse(argv, RECORD_FLAGS);
  need(args, 1, "record start <path.webm> [url] | stop | restart <path.webm> [url]");
  const action = args[0] as string;
  if (action === "stop") {
    if (options["fps"] !== undefined) throw new Usage("record stop doesn't take --fps");
    const stopped = await stopRecording(ctx);
    if (!stopped) throw new BrowseError("No recording is running");
    return new Result(stopped, stoppedText(stopped));
  }
  if (action !== "start" && action !== "restart") throw new Usage(`Unknown record action: ${action}`);
  need(args, 2, `record ${action} <path.webm> [url]`);
  const fps = parseFps(options["fps"]);
  const capture = captureOf(ctx.state);
  if (action === "start" && capture.recording !== null) throw new BrowseError("A recording is already running; stop it first");
  const ffmpeg = Bun.which("ffmpeg", { PATH: process.env["PATH"] ?? ":/bin:/usr/bin" });
  if (!ffmpeg) throw new BrowseError("record needs ffmpeg on PATH to encode WebM (brew install ffmpeg)");
  if (action === "restart") await stopRecording(ctx);
  let page: Page;
  if (args.length > 2) {
    page = await currentOrNew(ctx);
    await navigate(ctx, page, normalizeUrl(args[2] as string));
  } else page = await ctx.state.page();
  await page.requireVisible();
  const cast = new Screencast(page);
  await activate(ctx, page, "record", async () => {
    try {
      await cast.start(ctx.state);
    } catch (error) {
      if (error instanceof Gated) throw error.during(`record ${action}`);
      throw error;
    }
  });
  const target = ctx.path(args[1] as string);
  let encoder: Encoder;
  try {
    encoder = await spawnEncoder(ffmpeg, target, fps);
  } catch (error) {
    await cast.stop(ctx.state);
    releaseClaim(ctx, page.targetId, "record");
    throw error;
  }
  const halt = new AbortController();
  const stats: RecordingStats = { writtenFrames: 0, uniqueFrames: 0, repeatedFrames: 0 };
  capture.recording = { cast, process: encoder, path: args[1] as string, fps, stats, pump: pump(cast, encoder, fps, stats, halt.signal), halt };
  ctx.state.leases.add("record");
  const started = options["fps"] === undefined ? `✓ Recording started (${args[1]})` : `✓ Recording started (${args[1]}, ${fps} fps)`;
  return new Result({ path: args[1], started: true, fps }, started);
}

function finished(encoder: Encoder, seconds: number, signal: AbortSignal | null): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
    };
    const cancel = () => {
      done();
      reject(new Cancelled());
    };
    const timer = setTimeout(() => {
      done();
      resolve(false);
    }, seconds * 1000);
    if (signal?.aborted) return cancel();
    signal?.addEventListener("abort", cancel, { once: true });
    void encoder.group.closed.then(() => {
      done();
      resolve(true);
    });
  });
}

export async function closeEncoder(encoder: Encoder): Promise<void> {
  try {
    encoder.group.child.stdin?.end();
  } catch {}
  let ended: boolean;
  try {
    ended = await finished(encoder, ENCODER_WAIT, currentSignal());
  } catch (error) {
    await encoder.group.terminate();
    throw error;
  }
  if (!ended) {
    await encoder.group.terminate();
    throw new BrowseError(`ffmpeg didn't finish the WebM in ${ENCODER_WAIT} s`);
  }
  if ((await encoder.group.closed) !== 0) {
    const said = codePoints(Buffer.concat(encoder.stderr).toString("utf8")).slice(-STDERR_TAIL).join("");
    throw new BrowseError(`ffmpeg failed: ${trimSpace(said)}`);
  }
}

export async function stopRecording(ctx: Ctx): Promise<StoppedRecording | null> {
  const capture = captureOf(ctx.state);
  const recording = capture.recording;
  capture.recording = null;
  if (recording === null) return null;
  ctx.state.leases.delete("record");
  try {
    releaseClaim(ctx, recording.cast.page.targetId, "record");
    recording.halt.abort();
    await recording.pump;
    if (recording.stats.writtenFrames === 0 && recording.cast.latest !== null) {
      try {
        await write(recording.process, Buffer.from(recording.cast.latest[1], "base64"));
        recording.stats.writtenFrames += 1;
        recording.stats.uniqueFrames += 1;
      } catch {}
    }
    await recording.cast.stop(ctx.state);
  } finally {
    await closeEncoder(recording.process);
  }
  return recordingSummary(recording.path, recording.fps, recording.stats, recording.cast.seq);
}

const VIDEO_ACTIONS = new Set(["start", "stop", "restart"]);

export function recordsInteractions(argv: readonly string[]): boolean {
  const first = argv[0];
  return first === undefined || (first.startsWith("--") && !VIDEO_ACTIONS.has(first));
}

register("record", (ctx, argv) => (recordsInteractions(argv) ? recordInteractions(ctx, argv) : cmdRecord(ctx, argv)));
