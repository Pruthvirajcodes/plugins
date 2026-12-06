import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import type { Readable } from "node:stream";
import zlib from "node:zlib";
import { BrowseError } from "../daemon-errors.ts";
import { MAX_BODY } from "./readurl.ts";

export type Resolver = (host: string) => Promise<string[]>;
export type PinnedInit = {
  headers: Record<string, string>;
  signal: AbortSignal;
  ca?: string[] | null;
  maxBytes?: number;
  connectMs?: number;
  responseMs?: number;
  screen?: (status: number, headers: Headers) => Error | null;
};
export type Pinned = { url: string; address: string };
export type HopGuard = { check(url: string): Promise<Pinned | null>; request(pinned: Pinned, init: PinnedInit): Promise<Response> };
export type HomeTrust = { kind: "origin" } | { kind: "exact" } | { kind: "peer"; address: string | null };

export const ORIGIN_TRUST: HomeTrust = { kind: "origin" };
export const EXACT_TRUST: HomeTrust = { kind: "exact" };
export const MAX_TRANSFER_BYTES = MAX_BODY + 1;
export const CONNECT_TIMEOUT_MS = 10000;
export const RESPONSE_TIMEOUT_MS = 60000;
export const ACCEPT_ENCODING = "gzip, deflate, br";

export class UnsafeAddress extends BrowseError {
  constructor(url: string) {
    super(`Didn't fetch ${url}: it's on a private, local or link-local address the page doesn't share an origin with`, null, "unsafe_address");
  }
}

export class UrlCredentials extends BrowseError {
  constructor(url: string) {
    super(`Didn't fetch ${withoutCredentials(url)}: its URL carries a username or password, which read never sends over HTTP`, null, "unsafe_address");
  }
}

export class TransportError extends Error {}

export function carriesCredentials(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.username !== "" || parsed.password !== "";
  } catch {
    return false;
  }
}

export function withoutCredentials(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.username = "";
    parsed.password = "";
    return parsed.href;
  } catch {
    return url;
  }
}

const V4_BLOCKS: readonly [string, number][] = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24],
  ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
];

function v4Number(ip: string): number {
  return ip.split(".").reduce((total, part) => total * 256 + Number(part), 0);
}

function v4Private(ip: string): boolean {
  const value = v4Number(ip);
  return V4_BLOCKS.some(([base, bits]) => {
    const size = 2 ** (32 - bits);
    const start = v4Number(base);
    return value >= start && value < start + size;
  });
}

function v4Of(high: number, low: number): string {
  return [high >> 8, high & 255, low >> 8, low & 255].join(".");
}

function v6Groups(ip: string): number[] | null {
  let text = ip.toLowerCase();
  const dotted = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/u.exec(text);
  if (dotted) {
    const v4 = dotted[2] as string;
    if (!net.isIPv4(v4)) return null;
    const value = v4Number(v4);
    text = `${dotted[1]}${Math.floor(value / 65536).toString(16)}:${(value % 65536).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":").map((part) => parseInt(part, 16)) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":").map((part) => parseInt(part, 16)) : [];
  const fill = 8 - left.length - right.length;
  if ((halves.length === 1 && fill !== 0) || fill < 0) return null;
  const groups = [...left, ...Array(fill).fill(0), ...right];
  return groups.every((group) => Number.isInteger(group) && group >= 0 && group <= 0xffff) ? groups : null;
}

function v6Private(groups: readonly number[]): boolean {
  const [first, second, third, fourth, , sixth, seventh, eighth] = groups as [number, number, number, number, number, number, number, number];
  const zeroThrough = (end: number) => groups.slice(0, end).every((group) => group === 0);
  const tail = v4Of(seventh, eighth);
  if (zeroThrough(5) && sixth === 0xffff) return v4Private(tail);
  if (zeroThrough(4) && groups[4] === 0xffff && sixth === 0) return v4Private(tail);
  if (zeroThrough(6)) return true;
  if (first === 0x64 && second === 0xff9b && groups.slice(2, 6).every((group) => group === 0)) return v4Private(tail);
  if (first === 0x64 && second === 0xff9b && third === 1) return true;
  if (first === 0x2002) return v4Private(v4Of(second, third));
  if (first === 0x2001 && second === 0) return v4Private(v4Of(seventh ^ 0xffff, eighth ^ 0xffff)) || v4Private(v4Of(third, fourth));
  if (first === 0x2001 && second === 0x0db8) return true;
  if (first === 0x0100 && second === 0 && third === 0 && fourth === 0) return true;
  return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xffc0) === 0xfec0 || (first & 0xff00) === 0xff00;
}

export function privateAddress(address: string): boolean {
  const ip = address.replace(/^\[|\]$/gu, "").split("%")[0] as string;
  if (net.isIPv4(ip)) return v4Private(ip);
  if (!net.isIPv6(ip)) return true;
  const groups = v6Groups(ip);
  return groups === null ? true : v6Private(groups);
}

export const dnsResolve: Resolver = async (host) => (await lookup(host, { all: true, verbatim: true })).map((entry) => entry.address);

function originOf(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : null;
  } catch {
    return null;
  }
}

function withoutFragment(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.hash = "";
    return parsed.href;
  } catch {
    return url;
  }
}

function localName(host: string): boolean {
  return host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") || !host.includes(".");
}

function hostOf(url: string): string {
  return new URL(url).hostname.replace(/^\[|\]$/gu, "").toLowerCase();
}

function decoderFor(encoding: string): zlib.Gunzip | zlib.Inflate | zlib.BrotliDecompress | null {
  if (encoding === "" || encoding === "identity") return null;
  if (encoding === "gzip" || encoding === "x-gzip") return zlib.createGunzip();
  if (encoding === "deflate") return zlib.createInflate();
  if (encoding === "br") return zlib.createBrotliDecompress();
  throw new TransportError(`the server sent its body in an encoding read doesn't decode (${encoding})`);
}

function webBody(source: Readable, maxBytes: number, release: () => void): ReadableStream<Uint8Array> {
  const chunks = source[Symbol.asyncIterator]();
  let taken = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await chunks.next();
        if (next.done) {
          release();
          controller.close();
          return;
        }
        const chunk = next.value as Buffer;
        const room = maxBytes - taken;
        const kept = chunk.length > room ? chunk.subarray(0, room) : chunk;
        taken += kept.length;
        controller.enqueue(new Uint8Array(kept));
        if (taken >= maxBytes) {
          release();
          controller.close();
        }
      } catch (error) {
        release();
        controller.error(error);
      }
    },
    cancel() {
      release();
    },
  });
}

function reportedByReader(): void {}

function pinnedRequest(pinned: Pinned, init: PinnedInit): Promise<Response> {
  return new Promise((resolveResponse, reject) => {
    const url = pinned.url;
    if (carriesCredentials(url)) {
      reject(new UrlCredentials(url));
      return;
    }
    const parsed = new URL(url);
    const host = hostOf(url);
    const maxBytes = init.maxBytes ?? MAX_TRANSFER_BYTES;
    const lookupPinned = (_name: string, options: unknown, callback: (...args: unknown[]) => void) => {
      const address = pinned.address;
      const family = net.isIPv6(address) ? 6 : 4;
      if (options && typeof options === "object" && (options as { all?: boolean }).all) callback(null, [{ address, family }]);
      else callback(null, address, family);
    };
    const transport = parsed.protocol === "https:" ? https : http;
    const options: Record<string, unknown> = { method: "GET", headers: { "Accept-Encoding": ACCEPT_ENCODING, ...init.headers }, lookup: lookupPinned, agent: false, signal: init.signal };
    if (parsed.protocol === "https:") {
      options["servername"] = net.isIP(host) ? undefined : host;
      if (init.ca) options["ca"] = init.ca;
    }
    let answered = false;
    let incoming: http.IncomingMessage | null = null;
    let decoder: ReturnType<typeof decoderFor> = null;
    const stopTimers = () => {
      clearTimeout(headersTimer);
      clearTimeout(responseTimer);
    };
    const release = () => {
      stopTimers();
      decoder?.destroy();
      incoming?.destroy();
    };
    const abandon = (error: Error) => {
      stopTimers();
      if (!answered) {
        answered = true;
        reject(error);
      }
      decoder?.destroy(error);
      incoming?.destroy(error);
      outgoing.destroy(error);
    };
    const outgoing = transport.request(url, options, (answer) => {
      clearTimeout(headersTimer);
      incoming = answer;
      const headers = new Headers();
      for (const [name, value] of Object.entries(answer.headers)) {
        if (value === undefined) continue;
        for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item);
      }
      const status = answer.statusCode ?? 502;
      const shownStatus = status < 200 || status > 599 ? 502 : status;
      const refused = init.screen?.(status, headers) ?? null;
      if (refused !== null) {
        abandon(refused);
        return;
      }
      if (status === 204 || status === 304) {
        answered = true;
        release();
        resolveResponse(new Response(null, { status: shownStatus, headers }));
        return;
      }
      try {
        decoder = decoderFor((headers.get("content-encoding") ?? "").trim().toLowerCase());
      } catch (error) {
        abandon(error as Error);
        return;
      }
      let source: Readable = answer;
      answer.on("error", reportedByReader);
      if (decoder !== null) {
        const unpacked = decoder;
        headers.delete("content-encoding");
        headers.delete("content-length");
        let encoded = 0;
        answer.on("data", (chunk: Buffer) => {
          encoded += chunk.length;
          if (encoded > maxBytes) abandon(new TransportError(`the server sent over ${maxBytes} bytes`));
        });
        unpacked.on("error", reportedByReader);
        answer.on("error", (error: Error) => unpacked.destroy(error));
        answer.pipe(unpacked);
        source = unpacked;
      }
      try {
        resolveResponse(new Response(webBody(source, maxBytes, release), { status: shownStatus, headers }));
        answered = true;
      } catch (error) {
        abandon(error as Error);
      }
    });
    const headersTimer = setTimeout(() => abandon(new TransportError("timed out waiting for the response headers")), init.connectMs ?? CONNECT_TIMEOUT_MS);
    const responseTimer = setTimeout(() => abandon(new TransportError("timed out reading the response")), init.responseMs ?? RESPONSE_TIMEOUT_MS);
    responseTimer.unref?.();
    const aborted = () => abandon(init.signal.reason instanceof Error ? init.signal.reason : new TransportError("the request was stopped"));
    if (init.signal.aborted) aborted();
    else init.signal.addEventListener("abort", aborted, { once: true });
    outgoing.on("error", (error: Error) => abandon(error));
    outgoing.end();
  });
}

export function hopGuard(base: string, resolve: Resolver = dnsResolve, trust: HomeTrust = ORIGIN_TRUST): HopGuard {
  const home = originOf(base);
  const homeTarget = withoutFragment(base);
  let pinnedHome: string | null = home !== null && trust.kind === "peer" ? trust.address : null;
  let homeSeenPublic = false;
  const trusted = (url: string) => home !== null && (trust.kind === "exact" ? withoutFragment(url) === homeTarget : originOf(url) === home);
  const pick = async (url: string): Promise<string | null> => {
    const host = hostOf(url);
    const atHome = trusted(url);
    if (net.isIP(host)) return atHome || !privateAddress(host) ? host : null;
    if (atHome && pinnedHome !== null) return pinnedHome;
    if (!atHome && localName(host)) return null;
    let addresses: string[];
    try {
      addresses = await resolve(host);
    } catch {
      return null;
    }
    if (addresses.length === 0) return null;
    if (addresses.every((address) => !privateAddress(address))) {
      if (atHome) homeSeenPublic = true;
      return addresses[0] as string;
    }
    if (atHome && trust.kind !== "peer" && !homeSeenPublic && addresses.every(privateAddress)) {
      pinnedHome = addresses[0] as string;
      return pinnedHome;
    }
    return null;
  };
  const check = async (url: string): Promise<Pinned | null> => {
    if (originOf(url) === null) return null;
    if (carriesCredentials(url)) throw new UrlCredentials(url);
    const address = await pick(url);
    return address === null ? null : { url, address };
  };
  return { check, request: pinnedRequest };
}
