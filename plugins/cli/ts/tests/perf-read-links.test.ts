import { afterAll, describe, expect, test } from "bun:test";
import * as pages from "../src/browse/read/pages.ts";
import { canonicalLink, distinctLinks, wantedUrls } from "../src/browse/read/pages.ts";

const servers: { stop: (force: boolean) => void }[] = [];

afterAll(() => {
  for (const server of servers) server.stop(true);
});

function reference(raw: readonly string[]): string[] {
  const out: string[] = [];
  for (const given of raw) {
    const url = canonicalLink(given);
    if (!out.includes(url)) out.push(url);
  }
  return out;
}

function timed<T>(run: () => T): [T, number] {
  const started = performance.now();
  const value = run();
  return [value, performance.now() - started];
}

describe("link lists stay linear in the number of links", () => {
  test("distinctLinks keeps first-seen order and drops repeats and fragments like the quadratic scan did", () => {
    let seed = 7;
    const next = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff);
    const raw: string[] = [];
    for (let index = 0; index < 4000; index += 1) {
      const page = next() % 900;
      const tail = ["", "#top", "#/route", "#!bang", "?q=1", "?q=1#x"][next() % 6] as string;
      raw.push(`https://example.com/wiki/Page_${page}${tail}`);
    }
    expect(distinctLinks(raw)).toEqual(reference(raw));
    expect(distinctLinks([])).toEqual([]);
  });

  test("30,000 links are deduplicated many times faster than one scan per link", () => {
    const raw = Array.from({ length: 30_000 }, (_, index) => `https://en.wikipedia.org/wiki/Some_Long_Article_Title_${index % 24_000}#s${index}`);
    const [expected, scanned] = timed(() => reference(raw));
    const [links, took] = timed(() => distinctLinks(raw));
    expect(links).toEqual(expected);
    expect(took * 10).toBeLessThan(scanned);
  }, 60_000);

  test("wantedUrls drops repeated addresses from a long stdin list in order", () => {
    const given = Array.from({ length: 30_000 }, (_, index) => `https://example.com/doc/${index % 24_000}`);
    const [expected, scanned] = timed(() => {
      const out: string[] = [];
      for (const url of given) if (!out.includes(url)) out.push(url);
      return out;
    });
    const [urls, took] = timed(() => wantedUrls({ stdin: true }, [], given.join("\n")));
    expect(urls).toEqual(expected);
    expect(took * 10).toBeLessThan(scanned);
  }, 60_000);

  test("listings read over HTTP keep the first copy of each link, in the order the pages gave them", async () => {
    const body = (links: readonly string[]) =>
      new Response(`<html><body>${links.map((href) => `<a href="${href}">x</a>`).join("")}</body></html>`, { headers: { "content-type": "text/html" } });
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (request) =>
        new URL(request.url).pathname === "/one"
          ? body(["/a", "/a#top", "/a/", "b", "/a", "/two", "/c?x=1", "/A"])
          : body(["/c?x=1", "/d", "/a", "/one", "./d", "/e#/route"]),
    });
    servers.push(server);
    const base = `http://127.0.0.1:${server.port}`;
    const [, links, picked] = await pages.collectLinksOverHttp([`${base}/one`, `${base}/two`], "*", 3);
    expect(links).toEqual(["/a", "/a/", "/b", "/two", "/c?x=1", "/A", "/d", "/one", "/e#/route"].map((path) => base + path));
    expect(picked).toEqual(["/a", "/a/", "/b", "/c?x=1", "/A", "/d", "/e#/route"].map((path) => base + path));
  });
});
