import type { Attr } from "../../pylib/html.ts";
import { HTMLParser } from "../../pylib/htmlparser.ts";
import { PY_SPACE_CLASS } from "../../pylib/re.ts";
import { isSpaceCode, pyStrip, splitlines } from "../../pylib/str.ts";
import { urljoin, urlsplit, urlunsplit } from "../../pylib/urllib.ts";
import { URL_FLAGS } from "./args.ts";

export const FLAGS: Readonly<Record<string, string>> = URL_FLAGS;
export const MAX_BODY = 8 * 1024 * 1024;
export const MARKDOWN_TYPES = ["text/markdown", "text/x-markdown"];
const LINK = new RegExp(`\\[([^\\]]+)\\]\\(([^)${PY_SPACE_CLASS}]+)\\)`, "g");
const SKIP_BASE = new Set(["script", "style", "noscript", "template", "svg", "head"]);
const SKIP = new Set([...SKIP_BASE, "nav", "footer"]);
const BLOCK = new Set(["p", "div", "section", "article", "main", "header", "ul", "ol", "table", "tr", "blockquote", "pre", "br", "hr", "form", "dl", "dt", "dd"]);
const HEADING = /^h[1-6]$/;
const MARKDOWN_HEADING = /^#{1,6} /;

export function collapseSpaces(text: string): string {
  let out = "";
  let index = 0;
  let copied = 0;
  while (index < text.length) {
    if (!isSpaceCode(text.charCodeAt(index))) {
      index += 1;
      continue;
    }
    let end = index + 1;
    while (end < text.length && isSpaceCode(text.charCodeAt(end))) end += 1;
    out += `${text.slice(copied, index)} `;
    copied = end;
    index = end;
  }
  return out + text.slice(copied);
}

function attrValue(attrs: readonly Attr[] | undefined, name: string): string | null {
  if (!attrs) return null;
  for (const [key, value] of attrs) {
    if (key === name && value !== null) return value;
  }
  return null;
}

function codeLanguage(attrs: readonly Attr[] | undefined): string {
  if (!attrs) return "";
  for (const [key, value] of attrs) {
    if (value === null) continue;
    if (key === "data-language" || key === "data-lang") {
      const cleaned = pyStrip(value).split(/\s+/u)[0] ?? "";
      if (/^[a-zA-Z0-9_+#.-]+$/u.test(cleaned)) return cleaned;
    }
    if (key === "class") {
      for (const token of value.split(/\s+/u)) {
        const match = /^(?:language|lang)-([a-zA-Z0-9_+#.-]+)$/u.exec(token);
        if (match) return match[1] as string;
      }
    }
  }
  return "";
}

function codeFence(code: string): string {
  let maxRun = 2;
  for (const match of code.matchAll(/`{3,}/gu)) {
    if (match[0].length > maxRun) maxRun = match[0].length;
  }
  return "`".repeat(maxRun + 1);
}

const LINK_SCHEMES: ReadonlySet<string> = new Set(["http:", "https:", "mailto:", "tel:", "ftp:"]);

function resolveHref(raw: string | null, baseUrl: string): string | null {
  if (raw === null) return null;
  const trimmed = pyStrip(raw);
  if (!trimmed || trimmed.startsWith("#")) return null;
  let parsed: URL | null = null;
  try {
    parsed = baseUrl ? new URL(trimmed, baseUrl) : new URL(trimmed);
  } catch {}
  if (parsed !== null) {
    if (!LINK_SCHEMES.has(parsed.protocol)) return null;
    parsed.username = "";
    parsed.password = "";
    return linkDestination(parsed.href);
  }
  if (/^[a-z][a-z0-9+.-]*:/iu.test(trimmed.replace(/[\u0000-\u0020]/gu, ""))) return null;
  return linkDestination(trimmed.replace(/\s+/gu, "%20"));
}

function linkDestination(href: string): string {
  return href.replaceAll("(", "%28").replaceAll(")", "%29");
}

function linkLabel(label: string): string {
  return label.replace(/[\\[\]]/gu, "\\$&");
}

export class TextExtractor {
  readonly lines: string[] = [];
  private buffer: string[] = [];
  private skip = 0;
  private heading: number | null = null;
  private rowCells: string[] | null = null;
  private cellBuf: string[] | null = null;
  private nestedTable = 0;
  private preDepth = 0;
  private preBuf: string[] = [];
  private preLang = "";
  private linkHref: string | null = null;
  private preHref: string | null = null;
  private linkBuf: string[] | null = null;
  title = "";
  private inTitle = false;
  private readonly readable: boolean;
  private readonly skipTags: ReadonlySet<string>;
  private readonly baseUrl: string;
  private readonly parser = new HTMLParser({
    starttag: (tag, attrs) => this.starttag(tag, attrs),
    endtag: (tag) => this.endtag(tag),
    data: (text) => this.data(text),
  });

  constructor(readable = false, keepChrome = false, baseUrl = "") {
    this.readable = readable;
    this.skipTags = keepChrome ? SKIP_BASE : SKIP;
    this.baseUrl = baseUrl;
  }

  feed(text: string): void {
    this.parser.feed(text);
  }

  private appendInline(text: string): void {
    if (this.readable && this.cellBuf !== null) this.cellBuf.push(text);
    else this.buffer.push(text);
  }

  private finishLink(): void {
    if (this.linkBuf === null) return;
    const href = this.linkHref;
    const raw = collapseSpaces(this.linkBuf.join(""));
    const label = pyStrip(raw);
    this.linkHref = null;
    this.linkBuf = null;
    if (!label) return;
    const lead = raw.startsWith(" ") ? " " : "";
    const trail = raw.endsWith(" ") ? " " : "";
    if (href && label !== href) this.appendInline(`${lead}[${linkLabel(label)}](${href})${trail}`);
    else this.appendInline(`${lead}${label}${trail}`);
  }

  private finishPre(): void {
    const code = this.preBuf.join("").replace(/^\r?\n/u, "").replace(/\r\n/gu, "\n").replace(/\n+$/u, "");
    const lang = this.preLang;
    const href = this.preHref;
    this.preBuf = [];
    this.preLang = "";
    this.preHref = null;
    this.preDepth = 0;
    if (!code) return;
    const label = pyStrip(collapseSpaces(code.split("\n").find((line) => pyStrip(line) !== "") ?? ""));
    if (href !== null && label) this.lines.push(label === href ? href : `[${linkLabel(label)}](${href})`);
    const fence = codeFence(code);
    this.lines.push(`${fence}${lang}`, code, fence);
  }

  private flush(): void {
    this.finishLink();
    const text = pyStrip(collapseSpaces(this.buffer.join("")));
    if (text) this.lines.push(text);
    this.buffer = [];
  }

  private finishCell(): void {
    this.finishLink();
    if (this.cellBuf !== null && this.rowCells !== null) {
      this.rowCells.push(pyStrip(collapseSpaces(this.cellBuf.join(""))));
      this.cellBuf = null;
    }
  }

  private finishRow(): void {
    this.finishCell();
    if (this.rowCells !== null) {
      if (this.rowCells.some((cell) => cell !== "")) this.lines.push(this.rowCells.join(" | "));
      this.rowCells = null;
    }
  }

  private starttag(tag: string, attrs?: Attr[]): void {
    if (tag === "title") this.inTitle = true;
    if (this.skipTags.has(tag)) {
      this.skip += 1;
      return;
    }
    if (this.readable && this.skip) return;
    if (this.readable && this.preDepth > 0) {
      if (tag === "pre") this.preDepth += 1;
      else if (tag === "br") this.preBuf.push("\n");
      else if (tag === "code" && !this.preLang && this.preBuf.every((part) => !pyStrip(part))) this.preLang = codeLanguage(attrs);
      return;
    }
    if (this.readable && tag === "pre") {
      const bareHref = this.linkBuf !== null && pyStrip(this.linkBuf.join("")) === "" ? this.linkHref : null;
      if (bareHref !== null) {
        this.linkBuf = null;
        this.linkHref = null;
      }
      if (this.rowCells !== null || this.cellBuf !== null) {
        this.finishRow();
        this.nestedTable = 0;
      }
      this.flush();
      this.preDepth = 1;
      this.preBuf = [];
      this.preLang = codeLanguage(attrs);
      this.preHref = bareHref;
      return;
    }
    if (this.readable && tag === "a" && this.preDepth === 0) {
      this.finishLink();
      const href = resolveHref(attrValue(attrs, "href"), this.baseUrl);
      if (href !== null) {
        this.linkHref = href;
        this.linkBuf = [];
      }
      return;
    }
    if (this.readable && this.linkBuf !== null) {
      if (this.cellBuf !== null && this.nestedTable === 0 && (tag === "tr" || tag === "td" || tag === "th")) {
        this.finishLink();
      } else {
        if (this.cellBuf !== null && tag === "table") this.nestedTable += 1;
        if (tag === "tr" || tag === "td" || tag === "th" || BLOCK.has(tag) || HEADING.test(tag) || tag === "li") this.linkBuf.push(" ");
        return;
      }
    }
    if (this.readable && this.cellBuf !== null) {
      if (tag === "table") {
        this.nestedTable += 1;
        this.cellBuf.push(" ");
        return;
      }
      if (this.nestedTable > 0) {
        if (tag === "tr" || tag === "td" || tag === "th" || BLOCK.has(tag) || HEADING.test(tag) || tag === "li") this.cellBuf.push(" ");
        return;
      }
      if (tag !== "tr" && tag !== "td" && tag !== "th") {
        if (BLOCK.has(tag) || HEADING.test(tag) || tag === "li") this.cellBuf.push(" ");
        return;
      }
    }
    if (this.readable && tag === "tr") {
      this.finishRow();
      this.flush();
      this.rowCells = [];
      return;
    }
    if (this.readable && (tag === "td" || tag === "th")) {
      if (this.rowCells === null) {
        this.flush();
        this.rowCells = [];
      }
      this.finishCell();
      this.cellBuf = [];
      return;
    }
    if (HEADING.test(tag)) {
      this.flush();
      this.heading = Number(tag[1]);
    } else if (tag === "li") {
      this.flush();
      this.buffer.push("- ");
    } else if (BLOCK.has(tag)) this.flush();
  }

  private endtag(tag: string): void {
    if (tag === "title") this.inTitle = false;
    if (this.skipTags.has(tag)) {
      this.skip = Math.max(0, this.skip - 1);
      return;
    }
    if (this.readable && this.skip) return;
    if (this.readable && this.preDepth > 0) {
      if (tag === "pre") {
        this.preDepth -= 1;
        if (this.preDepth === 0) this.finishPre();
      }
      return;
    }
    if (this.readable && tag === "a" && this.linkBuf !== null) {
      this.finishLink();
      return;
    }
    if (this.readable && this.linkBuf !== null) {
      if (this.cellBuf !== null && this.nestedTable === 0 && (tag === "tr" || tag === "td" || tag === "th" || tag === "table")) {
        this.finishLink();
      } else {
        if (this.cellBuf !== null && this.nestedTable > 0 && tag === "table") this.nestedTable -= 1;
        if (tag === "tr" || tag === "td" || tag === "th" || BLOCK.has(tag) || HEADING.test(tag) || tag === "li") this.linkBuf.push(" ");
        return;
      }
    }
    if (this.readable && this.cellBuf !== null && this.nestedTable > 0) {
      if (tag === "table") this.nestedTable -= 1;
      if (tag === "tr" || tag === "td" || tag === "th" || BLOCK.has(tag) || HEADING.test(tag) || tag === "li") this.cellBuf.push(" ");
      return;
    }
    if (this.readable && (tag === "td" || tag === "th")) {
      this.finishCell();
      return;
    }
    if (this.readable && (tag === "tr" || tag === "table")) {
      this.finishRow();
      return;
    }
    if (this.readable && this.cellBuf !== null) {
      if (BLOCK.has(tag) || HEADING.test(tag) || tag === "li") this.cellBuf.push(" ");
      return;
    }
    if (HEADING.test(tag) && this.heading) {
      this.finishLink();
      const text = pyStrip(collapseSpaces(this.buffer.join("")));
      this.buffer = [];
      if (text) this.lines.push("", `${"#".repeat(this.heading)} ${text}`, "");
      this.heading = null;
    } else if (BLOCK.has(tag) || tag === "li") this.flush();
  }

  private data(text: string): void {
    if (this.inTitle) this.title += text;
    if (!this.skip) {
      if (this.readable && this.preDepth > 0) this.preBuf.push(text);
      else if (this.readable && this.linkBuf !== null) this.linkBuf.push(text);
      else if (this.readable && this.cellBuf !== null) this.cellBuf.push(text);
      else this.buffer.push(text);
    }
  }

  text(): string {
    if (this.readable) {
      if (this.preDepth > 0) this.finishPre();
      this.finishRow();
    }
    this.flush();
    const out: string[] = [];
    for (const line of this.lines) {
      if (line === "" && (out.length === 0 || out.at(-1) === "")) continue;
      out.push(line);
    }
    return pyStrip(out.join("\n"));
  }
}

export function extractHtml(html: string, readable = false, keepChrome = false, baseUrl = ""): { content: string; title: string } {
  const extractor = new TextExtractor(readable, keepChrome, baseUrl);
  extractor.feed(html);
  const content = extractor.text();
  return { content, title: pyStrip(collapseSpaces(extractor.title)) };
}

export function htmlLinks(html: string, pageUrl: string): string[] {
  let base: string | null = null;
  let templates = 0;
  const hrefs: string[] = [];
  const take = (tag: string, attrs: Attr[]) => {
    if (templates > 0) return;
    const href = attrValue(attrs, "href");
    if (href === null) return;
    if (tag === "base") base ??= pyStrip(href);
    else if (tag === "a") hrefs.push(pyStrip(href));
  };
  const parser = new HTMLParser({
    starttag: (tag, attrs) => {
      take(tag, attrs);
      if (tag === "template") templates += 1;
    },
    startendtag: (tag, attrs) => {
      take(tag, attrs);
      if (tag === "template") templates += 1;
    },
    endtag: (tag) => {
      if (tag === "template" && templates > 0) templates -= 1;
    },
  });
  parser.feed(html);
  parser.close();
  let resolved = pageUrl;
  if (base !== null) {
    try {
      resolved = new URL(base, pageUrl).href;
    } catch {}
  }
  const out: string[] = [];
  for (const href of hrefs) {
    try {
      const url = new URL(href, resolved);
      if (url.protocol === "http:" || url.protocol === "https:") out.push(url.href);
    } catch {}
  }
  return out;
}

export function sections(markdown: string): [string, string[]][] {
  const out: [string, string[]][] = [["", []]];
  for (const line of splitlines(markdown)) {
    if (MARKDOWN_HEADING.test(line)) out.push([line, [line]]);
    else (out.at(-1) as [string, string[]])[1].push(line);
  }
  return out;
}

function stripHashes(line: string): string {
  let start = 0;
  while (line[start] === "#") start += 1;
  return line.slice(start);
}

export function postProcess(content: string, options: { outline?: unknown; filter?: string | null }): string {
  if (options.outline) {
    let headings = splitlines(content).filter((line) => MARKDOWN_HEADING.test(line));
    if (options.filter) {
      const wanted = options.filter.toLowerCase();
      headings = headings.filter((line) => line.toLowerCase().includes(wanted));
    }
    return headings.map((line) => "  ".repeat(Math.max(0, line.length - stripHashes(line).length - 1)) + pyStrip(stripHashes(line))).join("\n");
  }
  if (options.filter) {
    const wanted = options.filter.toLowerCase();
    let kept = sections(content).filter(([heading]) => heading && heading.toLowerCase().includes(wanted)).map(([, lines]) => pyStrip(lines.join("\n")));
    if (kept.length === 0) kept = sections(content).filter(([, lines]) => lines.join("\n").toLowerCase().includes(wanted)).map(([, lines]) => pyStrip(lines.join("\n")));
    return kept.join("\n\n");
  }
  return content;
}

export function llmsLinks(text: string, source: string, filter?: string | null): string[] {
  let links = [...text.matchAll(LINK)].map((match) => `- ${match[1]}: ${urljoin(source, match[2] as string)}`);
  if (filter) {
    const wanted = filter.toLowerCase();
    links = links.filter((line) => line.toLowerCase().includes(wanted));
  }
  return links;
}

export function llmsHrefs(text: string): string[] {
  return [...text.matchAll(LINK)].map((match) => match[2] as string);
}

export function llmsCandidates(url: string, name = "llms.txt"): string[] {
  const parts = urlsplit(url);
  let path = parts.path.replace(/\/+$/, "");
  const out: string[] = [];
  for (;;) {
    out.push(urlunsplit(parts.scheme, parts.netloc, `${path || ""}/${name}`, "", ""));
    if (!path) return out;
    path = path.slice(0, Math.max(0, path.lastIndexOf("/")));
  }
}

function canonicalUrl(text: string): string {
  try {
    return new URL(text).href;
  } catch {
    return text;
  }
}

export function sameDocument(target: string, final: string): boolean {
  const trim = (text: string) => {
    const bare = canonicalUrl(text).replace(/\/+$/, "");
    return bare.endsWith(".md") ? bare.slice(0, -3) : bare;
  };
  return trim(target) === trim(final) && target.endsWith(".md");
}
