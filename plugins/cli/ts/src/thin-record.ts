import { readSync } from "node:fs";

export const THIN_RECORD_PAYLOAD_LIMIT = 65536;
export const THIN_RECORD_REPLY_LIMIT = 4096;
const THIN_RECORD_WAIT_S = 0.15;
const SESSION_SOCKET = /^[0-9a-f]{24}\.sock$/u;

export async function checkThinRecorded(sockPath: string, reqId: string): Promise<boolean> {
  const path = await import("node:path");
  const name = path.basename(sockPath);
  const browse = path.dirname(sockPath);
  if (!path.isAbsolute(sockPath) || !SESSION_SOCKET.test(name) || path.basename(browse) !== "Browse") return false;
  const [{ openBrowseDir }, { connect, exchange }, { closeDir }] = await Promise.all([import("./browse/session.ts"), import("./browse/exchange.ts"), import("./privatefs.ts")]);
  let dir;
  try {
    dir = openBrowseDir(path.dirname(browse));
  } catch {
    return false;
  }
  try {
    const link = await connect(dir, name, performance.now() + THIN_RECORD_WAIT_S * 1000);
    const raw = await exchange(link, Buffer.from(`${JSON.stringify({ thin_check_recorded: reqId })}\n`, "utf8"), "", THIN_RECORD_WAIT_S, THIN_RECORD_REPLY_LIMIT);
    return (JSON.parse(raw.toString("utf8")) as Record<string, unknown>)["recorded"] === true;
  } catch {
    return false;
  } finally {
    closeDir(dir);
  }
}

export function readBoundedStdin(limit: number, fd = 0): Buffer | null {
  const buffer = Buffer.alloc(limit + 1);
  let length = 0;
  for (;;) {
    let count: number;
    try {
      count = readSync(fd, buffer, length, buffer.length - length, null);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EAGAIN" || (error as NodeJS.ErrnoException).code === "EINTR") continue;
      return null;
    }
    if (count === 0) break;
    length += count;
    if (length > limit) return null;
  }
  return buffer.subarray(0, length);
}
