import fs from "node:fs";
import tls from "node:tls";
import { groupThousands } from "../../pylib/format.ts";
import { pyStrip } from "../../pylib/str.ts";
import { urljoin, urlsplit } from "../../pylib/urllib.ts";
import { Cancelled, currentSignal, untilCancelled } from "../cdp/cancel.ts";
import { BrowseError } from "../daemon-errors.ts";
import { Result } from "../daemon/render.ts";
import { normalizeUrl } from "../commands/parse.ts";
import { decode } from "./charset.ts";
import { type FastResult, type Fetcher, fastRead, type Probe } from "./fastpath.ts";
import { type HopGuard, UnsafeAddress, UrlCredentials } from "./netguard.ts";
import { textFromBytes } from "./pdftext.ts";
import { extractHtml, llmsCandidates, llmsHrefs, llmsLinks, MARKDOWN_TYPES, MAX_BODY, postProcess, sameDocument } from "./readurl.ts";

export const ACCEPT = "text/markdown, text/plain;q=0.9, text/html;q=0.8, */*;q=0.5";
export const USER_AGENT = "ardia-browse-read/1";
const CHARSET = /charset=([\p{L}\p{N}\p{M}\p{Pc}-]+)/u;
const REDIRECTS = 10;
const WEB_SCHEMES = new Set(["http", "https"]);
const TEXT_TYPES = new Set([
  "application/json", "application/ld+json", "application/x-ndjson", "application/xml", "application/xhtml+xml", "application/rss+xml",
  "application/atom+xml", "application/javascript", "application/ecmascript", "application/x-javascript", "application/x-www-form-urlencoded",
  "application/yaml", "application/x-yaml", "application/toml", "application/x-sh", "application/sql", "image/svg+xml",
  "audio/x-mpegurl", "audio/mpegurl", "application/x-mpegurl", "application/vnd.apple.mpegurl", "audio/x-scpls",
]);
const BINARY_FAMILIES = ["image/", "audio/", "video/", "font/"];
const BINARY_TYPES = new Set([
  "application/zip", "application/gzip", "application/x-gzip", "application/x-tar", "application/x-7z-compressed", "application/x-rar-compressed",
  "application/vnd.rar", "application/x-bzip2", "application/x-xz", "application/zstd", "application/wasm", "application/x-sqlite3",
  "application/protobuf", "application/x-protobuf", "application/vnd.google.protobuf", "application/msgpack", "application/x-msgpack",
  "application/cbor", "application/bson", "application/msword", "application/vnd.ms-excel", "application/vnd.ms-powerpoint", "application/x-msdownload", "application/java-archive",
]);
const QUOTED_CHARSET = /charset\s*=\s*"([^"]+)"/iu;
const NAMED_CHARSET = /charset\s*=\s*([^;"\s]+)/iu;
const TEXT_CONTROLS = new Set([0x09, 0x0a, 0x0c, 0x0d, 0x1b]);

function holdsControlBytes(body: Uint8Array): boolean {
  for (const byte of body) if (byte < 0x20 && !TEXT_CONTROLS.has(byte)) return true;
  return false;
}
const UNICODE_CHARSETS = /^utf(16|32)(le|be)?$/u;

export type Fetched = [number, string, string, string, Uint8Array?];
export type BinaryMode = "refuse" | "keep" | "skip";
export type ReadOptions = Record<string, unknown>;

let extraRoots: string[] | null | undefined;

export function trustedRoots(env: NodeJS.ProcessEnv = process.env): string[] | null {
  const extra: string[] = [];
  for (const name of ["SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS"]) {
    const file = env[name];
    if (!file) continue;
    try {
      extra.push(fs.readFileSync(file, "utf8"));
    } catch {}
  }
  return extra.length ? [...tls.rootCertificates, ...extra] : null;
}

function roots(): string[] | null {
  if (extraRoots === undefined) extraRoots = trustedRoots();
  return extraRoots;
}

export function reasonOf(error: unknown): string {
  const code = typeof error === "object" && error !== null ? String((error as { code?: unknown }).code ?? "") : "";
  const message = error instanceof Error ? error.message : String(error);
  if (code === "ConnectionRefused" || code === "ECONNREFUSED") return "[Errno 61] Connection refused";
  if (code === "ENOTFOUND" || code === "DNSException" || /getaddrinfo|DNS|resolve host/iu.test(message)) return "[Errno 8] nodename nor servname provided, or not known";
  if (/CERT|SELF_SIGNED|ALTNAME|certificate/iu.test(code + message)) return `[SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed: ${code || message}`;
  return code ? `${code}: ${message}` : message;
}

class FetchTimeout extends Error {}

export class AutoPdf extends BrowseError {
  constructor(url: string) {
    super(`${url} is a PDF, and read --auto doesn't extract PDFs; read it without --auto (ardia browse read ${url})`, null, "auto_pdf");
  }
}

function kindOf(headers: Headers): string {
  return pyStrip((headers.get("content-type") ?? "").split(";")[0] as string).toLowerCase();
}

const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

function nextHop(from: string, hop: number, status: number, headers: Headers): string | null {
  const location = headers.get("location");
  if (!REDIRECT_STATUSES.has(status) || !location || hop >= REDIRECTS) return null;
  try {
    const joined = urljoin(from, locationText(location));
    if (!WEB_SCHEMES.has(urlsplit(joined).scheme.toLowerCase())) return null;
    return requestUrl(joined);
  } catch {
    return null;
  }
}

function pdfType(headers: Headers): boolean {
  return kindOf(headers) === "application/pdf";
}

function declaredKind(response: Response): string {
  return kindOf(response.headers);
}

async function readBody(response: Response, limit: number, arm: () => void): Promise<Uint8Array> {
  const reader = (response.body as ReadableStream<Uint8Array> | null)?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < limit) {
      const { done, value } = await untilCancelled(reader.read());
      if (done) break;
      arm();
      chunks.push(value);
      size += value.length;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  const whole = Buffer.concat(chunks);
  return whole.subarray(0, Math.min(whole.length, limit));
}

export function textualType(kind: string): boolean {
  return kind.startsWith("text/") || TEXT_TYPES.has(kind) || kind.endsWith("+json") || kind.endsWith("+xml");
}

export function binaryType(kind: string): boolean {
  if (textualType(kind)) return false;
  return BINARY_TYPES.has(kind) || BINARY_FAMILIES.some((family) => kind.startsWith(family)) || kind.startsWith("application/vnd.openxmlformats-") || kind.startsWith("application/vnd.oasis.opendocument.");
}

export function binaryBody(kind: string, charset: string | null, body: Uint8Array): boolean {
  if (textualType(kind)) return false;
  if (binaryType(kind)) return true;
  if (charset !== null && UNICODE_CHARSETS.test(charset.toLowerCase().replaceAll(/[-_]/gu, ""))) return false;
  if (holdsControlBytes(body)) return true;
  const sample = body.length > MAX_BODY ? trimmedToChar(body.subarray(0, MAX_BODY)) : body;
  if (charset !== null && !/^utf-?8$/iu.test(charset)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(sample);
    return false;
  } catch {
    return true;
  }
}

function sequenceLength(lead: number): number {
  if (lead >= 0xc2 && lead <= 0xdf) return 2;
  if (lead >= 0xe0 && lead <= 0xef) return 3;
  if (lead >= 0xf0 && lead <= 0xf4) return 4;
  return 0;
}

function trimmedToChar(head: Uint8Array): Uint8Array {
  const end = head.length;
  for (let back = 1; back <= 3 && end - back >= 0; back += 1) {
    const unit = head[end - back] as number;
    if ((unit & 0xc0) === 0x80) continue;
    return sequenceLength(unit) > back ? head.subarray(0, end - back) : head;
  }
  return head;
}

export function locationText(location: string): string {
  if (!/[\x80-\xff]/u.test(location) || /[^\x00-\xff]/u.test(location)) return location;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(location, "latin1"));
  } catch {
    return location;
  }
}

export function requestUrl(url: string): string {
  try {
    return new URL(url).href;
  } catch {
    throw new BrowseError(`${url} isn't a URL read can fetch`, null, "usage");
  }
}

function raceSignal<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    work.catch(() => {});
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

export async function fetchUrl(
  url: string,
  timeout: number,
  accept = ACCEPT,
  binary: BinaryMode = "refuse",
  guard: HopGuard | null = null,
  speculative = false,
): Promise<Fetched> {
  const parts = urlsplit(url);
  if (parts.scheme !== "http" && parts.scheme !== "https") throw new BrowseError(`read fetches http(s) URLs only, not ${url}`);
  const requested = requestUrl(url);
  const controller = new AbortController();
  const outer = currentSignal();
  const stop = () => controller.abort(new Cancelled());
  outer?.addEventListener("abort", stop, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let armedOnce = false;
  const arm = () => {
    if (speculative && armedOnce) return;
    armedOnce = true;
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(new FetchTimeout("timed out")), Math.max(1, timeout * 1000));
  };
  arm();
  try {
    let response: Response;
    let body: Uint8Array;
    try {
      const ca = roots();
      let target = requested;
      let landed = url;
      for (let hop = 0; ; hop += 1) {
        const from = target;
        const onward = (status: number, headers: Headers): string | null => nextHop(from, hop, status, headers);
        const pinned = guard === null ? null : await untilCancelled(raceSignal(guard.check(target), controller.signal));
        if (guard !== null && pinned === null) throw new UnsafeAddress(target);
        response = await untilCancelled(
          guard !== null && pinned !== null
            ? guard.request(pinned, {
                headers: { Accept: accept, "User-Agent": USER_AGENT },
                signal: controller.signal,
                ca,
                maxBytes: MAX_BODY + 1,
                connectMs: Math.max(1, timeout * 1000),
                ...(speculative ? { responseMs: Math.max(1, timeout * 1000), screen: (status: number, headers: Headers) => (onward(status, headers) === null && pdfType(headers) ? new AutoPdf(url) : null) } : {}),
              })
            : fetch(target, {
                headers: { Accept: accept, "User-Agent": USER_AGENT },
                redirect: "manual",
                signal: controller.signal,
                ...(ca ? { tls: { ca } } : {}),
              } as RequestInit),
        );
        const next = onward(response.status, response.headers);
        if (next === null) break;
        response.body?.cancel().catch(() => {});
        target = next;
        landed = next;
        arm();
      }
      if (speculative && pdfType(response.headers)) {
        response.body?.cancel().catch(() => {});
        throw new AutoPdf(url);
      }
      if (response.status < 200 || response.status >= 300) {
        response.body?.cancel().catch(() => {});
        return [response.status, "", "", url];
      }
      arm();
      body = await readBody(response, MAX_BODY + 1, arm);
      Object.defineProperty(response, "finalUrl", { value: landed });
    } catch (error) {
      if (error instanceof UnsafeAddress || error instanceof UrlCredentials || error instanceof AutoPdf) throw error;
      if (error instanceof Cancelled || controller.signal.reason instanceof Cancelled) throw new Cancelled();
      if (controller.signal.reason instanceof FetchTimeout) throw new BrowseError(`Couldn't fetch ${url}: timed out`);
      throw new BrowseError(`Couldn't fetch ${url}: ${reasonOf(error)}`);
    }
    const contentType = response.headers.get("content-type") ?? "";
    const final = (response as unknown as { finalUrl: string }).finalUrl;
    const sentKind = declaredKind(response);
    const pdf = sentKind === "application/pdf" || (body[0] === 0x25 && body[1] === 0x50 && body[2] === 0x44 && body[3] === 0x46);
    if (speculative && pdf) throw new AutoPdf(url);
    const readableKind = speculative ? speculativeKind(sentKind, body) : sentKind;
    if (readableKind === null) throw new BrowseError(`${url} sent ${sentKind || "no content type"}, which HTTP reads don't take as a page`, null, "http_incomplete");
    const kind = readableKind;
    if (pdf && binary === "skip") return [response.status, "application/pdf", "", final, new Uint8Array()];
    if (pdf && binary === "keep") {
      if (body.length > MAX_BODY) throw new BrowseError(`${url} sent a binary file over ${groupThousands(String(MAX_BODY))} bytes; read --http --out saves files up to that size`, null, "result_too_large");
      return [response.status, "application/pdf", "", final, body];
    }
    if (pdf) {
      if (body.length > MAX_BODY) throw new BrowseError(`${url} is a PDF over ${MAX_BODY} bytes; read it in a tab instead (drop --http)`);
      return [response.status, "application/pdf", await textFromBytes(body), final];
    }
    const charset = CHARSET.exec(contentType) ?? QUOTED_CHARSET.exec(contentType) ?? NAMED_CHARSET.exec(contentType);
    const declared = charset ? (charset[1] as string) : null;
    if (binaryBody(kind, declared, body)) {
      const size = body.length > MAX_BODY ? `over ${groupThousands(String(MAX_BODY))}` : groupThousands(String(body.length));
      if (binary === "skip") return [response.status, kind || "application/octet-stream", "", final, new Uint8Array()];
      if (binary === "refuse") throw new BrowseError(`${url} sent a binary file (${kind || "no content type"}, ${size} bytes), not text; save it with read --http ${url} --out <file>`, null, "binary_body");
      if (body.length > MAX_BODY) throw new BrowseError(`${url} sent a binary file over ${groupThousands(String(MAX_BODY))} bytes; read --http --out saves files up to that size`, null, "result_too_large");
      return [response.status, kind || "application/octet-stream", "", final, body];
    }
    if (binary === "keep" && body.length > MAX_BODY) throw new BrowseError(`${url} sent over ${groupThousands(String(MAX_BODY))} bytes; read --http --out saves responses up to that size`, null, "result_too_large");
    if (binary === "skip" && body.length > MAX_BODY) return [response.status, kind, "", final];
    if (speculative && body.length > MAX_BODY) throw new BrowseError(`${url} sent over ${groupThousands(String(MAX_BODY))} bytes, more than HTTP reads whole`, null, "http_incomplete");
    const text = speculative ? speculativeText(url, body, kind, declared) : decode(body.subarray(0, MAX_BODY), declared ?? "utf-8");
    if (speculative && text.includes("\uFFFD")) throw new BrowseError(`${url} isn't valid text in the charset it declares`, null, "http_incomplete");
    return [response.status, kind, text, final];
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener("abort", stop);
  }
}

const SPECULATIVE_KINDS: ReadonlyMap<string, string> = new Map([
  ["text/html", "text/html"],
  ["application/xhtml+xml", "text/html"],
  ["text/plain", "text/plain"],
  ["text/markdown", "text/markdown"],
  ["text/x-markdown", "text/markdown"],
]);
const HTML_START = /^\s*(?:<!doctype\s+html|<html[\s>]|<head[\s>]|<body[\s>])/iu;

export function speculativeKind(kind: string, body: Uint8Array): string | null {
  if (holdsControlBytes(body.subarray(0, MAX_BODY))) return null;
  if (kind === "") return HTML_START.test(Buffer.from(body.subarray(0, 512)).toString("latin1").replace(/^\uFEFF|^\xEF\xBB\xBF/u, "")) ? "text/html" : null;
  return SPECULATIVE_KINDS.get(kind) ?? null;
}

const META_SNIFF_BYTES = 1024;
const META_OR_COMMENT = /<!--[\s\S]*?(?:-->|$)|<meta\b([^>]*)>/giu;
const META_ATTRIBUTE = /([^\s"'=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/gu;
const CONTENT_CHARSET = /charset\s*=\s*["']?\s*([\w.:-]+)/iu;
const UTF8_LABEL = /^(?:utf-?8|unicode-1-1-utf-8)$/iu;

function metaAttributes(source: string): Map<string, string> {
  const attributes = new Map<string, string>();
  for (const match of source.matchAll(META_ATTRIBUTE)) {
    const name = (match[1] as string).toLowerCase();
    if (!attributes.has(name)) attributes.set(name, match[2] ?? match[3] ?? match[4] ?? "");
  }
  return attributes;
}

export function metaCharset(body: Uint8Array): string | null {
  const head = Buffer.from(body.subarray(0, META_SNIFF_BYTES)).toString("latin1");
  for (const match of head.matchAll(META_OR_COMMENT)) {
    if (match[1] === undefined) continue;
    const attributes = metaAttributes(match[1]);
    const charset = attributes.get("charset")?.trim();
    if (charset) return charset;
    if (attributes.get("http-equiv")?.trim().toLowerCase() !== "content-type") continue;
    const declared = CONTENT_CHARSET.exec(attributes.get("content") ?? "")?.[1];
    if (declared) return declared;
  }
  return null;
}

function validUtf8(body: Uint8Array): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(body);
    return true;
  } catch {
    return false;
  }
}

function speculativeText(url: string, body: Uint8Array, kind: string, declared: string | null): string {
  const charset = declared ?? (kind === "text/html" ? metaCharset(body) : null);
  if (charset === null || UTF8_LABEL.test(charset)) return decode(body, "utf-8");
  const unicode = UNICODE_CHARSETS.test(charset.toLowerCase().replaceAll(/[-_]/gu, ""));
  if (!unicode && body.some((byte) => byte > 0x7f) && validUtf8(body)) {
    throw new BrowseError(`${url} declares ${charset} but its bytes read as UTF-8, so HTTP can't tell how to read it`, null, "http_incomplete");
  }
  try {
    return decode(body, charset);
  } catch (error) {
    if (error instanceof BrowseError || !(error instanceof Error)) throw error;
    throw new BrowseError(`${url} declares a charset HTTP can't decode (${charset})`, null, "http_incomplete");
  }
}

export async function nearestLlms(url: string, timeout: number, name = "llms.txt", guard: HopGuard | null = null): Promise<[string | null, string | null]> {
  for (const candidate of llmsCandidates(url, name)) {
    const [status, , text, final] = await fetchUrl(candidate, timeout, "text/plain, text/markdown", "skip", guard);
    if (status === 200 && text && !text.slice(0, 500).toLowerCase().includes("<html")) return [final, text];
  }
  return [null, null];
}

function rstripSlash(text: string): string {
  return text.replace(/\/+$/u, "");
}

export function fastResult(url: string, found: FastResult): Result {
  const note = `[read via ${found.method} from ${found.source}]`;
  return new Result(
    { content: found.content, contentType: found.contentType, finalUrl: found.finalUrl, method: found.method, source: found.source, title: found.title, tried: found.tried, truncated: false, url },
    found.content ? `${found.content}\n${note}` : note,
    true,
  );
}

const SPA_HTML_MARKER = /<div[^>]+id=["'](?:root|app|__next|__nuxt)["'][^>]*>\s*<\/div>|<noscript[^>]*>[\s\S]{0,240}(?:enable javascript|javascript (?:is )?required|turn javascript on)/iu;

export async function run(given: string, options: ReadOptions, globalOptions: ReadOptions, guard: HopGuard | null = null): Promise<Result> {
  const url = normalizeUrl(given);
  const timeout = Number(options["timeout"] || 10000) / 1000;
  const speculative = Boolean(options["speculative"]);
  const filter = (options["filter"] as string | undefined) ?? null;
  if (options["fast"]) {
    const probe: Probe = { tried: [], binary: null, guard: null };
    const fetcher: Fetcher = guard === null ? fetchUrl : (target, seconds, accept, binary) => fetchUrl(target, seconds, accept, binary, guard);
    const found = await fastRead(url, timeout, fetcher, { outline: options["outline"], filter }, true, probe);
    if (found !== null) return fastResult(url, found);
    if (probe.binary === null) throw new BrowseError(`Couldn't read ${url}: it sent no Markdown, llms.txt, ard.json or HTML`, null, "navigation_failed");
    const { fast, ...plain } = options;
    const read = await run(given, plain, globalOptions, guard ?? probe.guard);
    const data = read.data as Record<string, unknown>;
    data["method"] = "raw";
    data["tried"] = [...probe.tried, "raw"];
    return read;
  }
  if (options["llms"]) {
    const mode = options["llms"];
    if (mode !== "index" && mode !== "full") throw new BrowseError("--llms takes index or full");
    const [source, text] = await nearestLlms(url, timeout, mode === "index" ? "llms.txt" : "llms-full.txt", guard);
    if (text === null || source === null) throw new BrowseError(`No ${mode === "index" ? "llms.txt" : "llms-full.txt"} found at or above ${url}`);
    const content = mode === "index" ? llmsLinks(text, source, filter).join("\n") : postProcess(text, { outline: options["outline"], filter });
    return new Result({ content, source, contentType: "text/plain", url }, content, true);
  }
  const saving = Boolean(globalOptions["out_body"]);
  let [status, kind, text, final, binary] = await fetchUrl(url, timeout, ACCEPT, saving ? "keep" : "refuse", guard, speculative);
  if (status >= 400) throw new BrowseError(`${url} answered HTTP ${status}`);
  if (binary !== undefined) {
    if (options["require_md"]) throw new BrowseError(`${url} didn't answer with text/markdown (got ${kind})`);
    const result = new Result({ url, finalUrl: final, contentType: kind, source: "response", bytes: binary.length }, `a ${kind} file of ${groupThousands(String(binary.length))} bytes`, true);
    result.body = binary;
    return result;
  }
  let source = "response";
  if (!speculative && !MARKDOWN_TYPES.includes(kind) && !options["raw"]) {
    if (!urlsplit(final).path.endsWith(".md")) {
      const [mdStatus, mdKind, mdText, mdFinal] = await fetchUrl(`${rstripSlash(final)}.md`, timeout, ACCEPT, "skip", guard);
      if (mdStatus === 200 && mdText && (MARKDOWN_TYPES.includes(mdKind) || (mdKind === "text/plain" && mdText && !mdText.slice(0, 300).toLowerCase().includes("<html")))) {
        [status, kind, text, final, source] = [mdStatus, "text/markdown", mdText, mdFinal, "md-suffix"];
      }
    }
    if (!MARKDOWN_TYPES.includes(kind)) {
      const [llmsSource, llmsText] = await nearestLlms(final, timeout, "llms.txt", guard);
      if (llmsText && llmsSource) {
        for (const href of llmsHrefs(llmsText)) {
          const target = urljoin(llmsSource, href);
          if (sameDocument(target, final)) {
            const [mdStatus, , mdText, mdFinal, mdBinary] = await fetchUrl(target, timeout, ACCEPT, "skip", guard);
            if (mdStatus === 200 && mdBinary === undefined && mdText) [status, kind, text, final, source] = [mdStatus, "text/markdown", mdText, mdFinal, "llms.txt"];
            break;
          }
        }
      }
    }
  }
  if (options["require_md"] && !MARKDOWN_TYPES.includes(kind)) throw new BrowseError(`${url} didn't answer with text/markdown (got ${kind || "nothing"})`);
  let content = text;
  let title = "";
  let spaHint = false;
  if (!options["raw"] && kind === "text/html") {
    spaHint = SPA_HTML_MARKER.test(text);
    const extracted = extractHtml(text, true, Boolean(options["nav"]), final);
    content = extracted.content;
    title = extracted.title;
    source = "html-extract";
  }
  if (!options["raw"]) content = postProcess(content, { outline: options["outline"], filter });
  const maxOutput = globalOptions["max_output"];
  const truncated = Boolean(maxOutput && [...content].length > Number(maxOutput));
  const payload: Record<string, unknown> = { content, contentType: kind, finalUrl: final, source, title, truncated, url };
  if (speculative && spaHint) payload["spaHint"] = true;
  return new Result(payload, content, true);
}
