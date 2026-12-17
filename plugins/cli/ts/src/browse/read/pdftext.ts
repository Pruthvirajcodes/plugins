import { type GroupChild, helperEnv, spawnGroup } from "../../proc/group.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { currentSignal, later, untilCancelled, withSignal } from "../cdp/cancel.ts";
import { BrowseError } from "../daemon-errors.ts";
import { PDFTEXT_FETCH, PDFTEXT_JXA } from "../js/index.ts";
import { flag } from "../metrics.ts";
import type { Page } from "../state/page.ts";
import { quiet } from "../state/page.ts";
import { record } from "../state/records.ts";
import { monotonic } from "../state/wait.ts";
import { trimSpace } from "../../util/space.ts";

export const MAX_BYTES = 40 * 1024 * 1024;
export const EXTRACT_TIMEOUT = 120;
export const NO_TEXT = "(this PDF has no text layer, so it is probably scanned pages; look at it with `ardia browse screenshot`)";
export const tools = { osascript: process.platform === "darwin" ? "/usr/bin/osascript" : "osascript" };
export const limits = { textBytes: 32 * 1024 * 1024 };

class TextTooLong extends Error {}

export function isPdfType(kind: unknown): boolean {
  return trimSpace(String(kind ?? "").split(";")[0] as string).toLowerCase() === "application/pdf";
}

export async function pageIsPdf(page: Page, frame: string | null = null, timeout: number | null = null): Promise<boolean> {
  try {
    return isPdfType(await page.call("() => document.contentType", [], { frame: frame || page.mainFrame, read: true, ...(timeout === null ? {} : { timeout }) }));
  } catch (error) {
    if (quiet(error)) return false;
    throw error;
  }
}

function startsPdf(data: Uint8Array): boolean {
  return data[0] === 0x25 && data[1] === 0x50 && data[2] === 0x44 && data[3] === 0x46;
}

function run(file: string): { done: Promise<[string, number]>; kill: () => Promise<void> } {
  const started = spawnGroup([tools.osascript, "-l", "JavaScript", "-e", PDFTEXT_JXA, file], { stdout: "pipe", env: helperEnv(["__CF_USER_TEXT_ENCODING"]) });
  let group: GroupChild | null = null;
  let killed = false;
  const cap = limits.textBytes;
  const done = started.then((child) => {
    group = child;
    if (killed) child.terminate().catch(() => {});
    const chunks: Buffer[] = [];
    let size = 0;
    let overflowed = false;
    child.child.stdout?.on("data", (chunk: Buffer) => {
      if (overflowed) return;
      size += chunk.length;
      if (size > cap) {
        overflowed = true;
        chunks.length = 0;
        child.child.stdout?.destroy();
        child.terminate().catch(() => {});
        return;
      }
      chunks.push(chunk);
    });
    return child.closed.then((code): [string, number] => {
      child.forget();
      if (overflowed) throw new TextTooLong();
      return [new TextDecoder("utf-8").decode(Buffer.concat(chunks)).replace(/\r\n?/gu, "\n"), code < 0 ? 1 : code];
    });
  });
  return {
    done,
    kill: async () => {
      killed = true;
      await (group as GroupChild | null)?.terminate();
    },
  };
}

function timeLeft(deadline: number | null): number {
  if (deadline === null) return EXTRACT_TIMEOUT;
  const left = deadline - monotonic();
  if (left <= 0) throw new BrowseError("the page's time ran out before its PDF text could be read", null, "timeout");
  return Math.min(EXTRACT_TIMEOUT, left);
}

class DeadlineReached extends Error {}

async function beforeDeadline<T>(deadline: number | null, work: () => Promise<T>): Promise<T> {
  if (deadline === null) return work();
  const left = timeLeft(deadline);
  const outer = currentSignal();
  const stop = new AbortController();
  const forward = () => stop.abort();
  outer?.addEventListener("abort", forward, { once: true });
  if (outer?.aborted) stop.abort();
  const cancelTimer = later(left * 1000, () => stop.abort(new DeadlineReached()));
  try {
    return await untilCancelled(withSignal(stop.signal, work), stop.signal);
  } catch (error) {
    if (stop.signal.reason instanceof DeadlineReached && !outer?.aborted) throw new BrowseError("the page's time ran out while its PDF was fetched", null, "timeout");
    throw error;
  } finally {
    cancelTimer();
    outer?.removeEventListener("abort", forward);
  }
}

export async function textFromBytes(data: Uint8Array, deadline: number | null = null): Promise<string> {
  if (!startsPdf(data)) throw new BrowseError("the document said it was a PDF but isn't one", null, "pdf_unreadable");
  timeLeft(deadline);
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "ardia-pdf-"));
  let status: number;
  let stdout: string;
  try {
    const file = path.join(folder, "document.pdf");
    const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    try {
      fs.writeSync(fd, data);
    } finally {
      fs.closeSync(fd);
    }
    const allowed = timeLeft(deadline);
    const child = run(file);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill().catch(() => {});
    }, allowed * 1000);
    try {
      [stdout, status] = await untilCancelled(child.done);
    } catch (error) {
      await child.kill();
      if (error instanceof TextTooLong) throw new BrowseError(`the PDF's text is over ${limits.textBytes} bytes, more than read takes`, null, "pdf_unreadable");
      throw error;
    } finally {
      clearTimeout(timer);
    }
    if (timedOut && allowed < EXTRACT_TIMEOUT) throw new BrowseError("the page's time ran out while its PDF text was read", null, "timeout");
    if (timedOut) throw new BrowseError(`reading the PDF's text took over ${EXTRACT_TIMEOUT} s`, null, "pdf_unreadable");
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
  if (status || stdout.startsWith("\0")) throw new BrowseError("macOS couldn't open the PDF to read its text", null, "pdf_unreadable");
  const pages = stdout.replace(/\n+$/u, "").split("\f");
  const text = pages
    .map((page, index) => [index + 1, page] as const)
    .filter(([, page]) => trimSpace(page))
    .map(([number, page]) => `[page ${number} of ${pages.length}]\n${trimSpace(page)}`)
    .join("\n\n");
  return text || NO_TEXT;
}

export async function pageText(page: Page, deadline: number | null = null): Promise<string> {
  const got = record(await beforeDeadline(deadline, () => page.call(PDFTEXT_FETCH, [MAX_BYTES], { frame: page.mainFrame, read: true, timeout: timeLeft(deadline) })));
  if (got["error"]) throw new BrowseError(`couldn't fetch the PDF to read it: ${got["error"]}`, null, "pdf_unreadable");
  flag("read_pdf", true);
  return textFromBytes(Buffer.from(String(got["data"] ?? ""), "base64"), deadline);
}
