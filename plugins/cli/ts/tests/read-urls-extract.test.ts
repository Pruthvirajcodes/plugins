import { describe, expect, test } from "bun:test";
import { contentOf, fetchedOf } from "../src/browse/commands/read-urls.ts";
import { dedupeChrome } from "../src/browse/read/chrome.ts";
import { extractHtml } from "../src/browse/read/readurl.ts";

describe("read-urls HTML extraction preserves fenced code blocks and links", () => {
  test("preserves fenced code blocks with indentation, blank lines, language, and nested backticks", () => {
    const html = `<html><body>
      <h1>Guide</h1>
      <p>Install it:</p>
      <pre><code class="language-ts">const x = 1;\n\n  if (x) {\n    console.log("ok");\n  }\n</code></pre>
      <pre data-language="markdown">\`\`\`js\nhello()\n\`\`\`</pre>
      <pre><span>line 1</span><br><span>line 2</span></pre>
    </body></html>`;
    const { content } = extractHtml(html, true, false, "https://docs.example/guide");
    expect(content).toContain("```ts\nconst x = 1;\n\n  if (x) {\n    console.log(\"ok\");\n  }\n```");
    expect(content).toContain("````markdown\n```js\nhello()\n```\n````");
    expect(content).toContain("```\nline 1\nline 2\n```");
  });

  test("preserves link destinations resolved against baseUrl and skips non-navigable schemes", () => {
    const html = `<html><body>
      <p>Read <a href="/docs/api">the API docs</a> and <a href="https://other.example/x(1)">spec</a>.</p>
      <p>Skip <a href="#top">top</a>, <a href="javascript:void(0)">js</a>, <a href="data:text/plain,hi">data</a>, and <a href="https://docs.example/same">https://docs.example/same</a>.</p>
      <table><tr><td><a href="guide/start">Start</td><td><a href="/next">Next</a></td></tr></table>
    </body></html>`;
    const { content } = extractHtml(html, true, false, "https://docs.example/ref/index.html");
    expect(content).toContain("Read [the API docs](https://docs.example/docs/api) and [spec](https://other.example/x%281%29).");
    expect(content).toContain("Skip top, js, data, and https://docs.example/same.");
    expect(content).toContain("[Start](https://docs.example/ref/guide/start) | [Next](https://docs.example/next)");
  });

  test("drops links whose scheme only shows after the URL parser strips tabs, newlines and controls, with or without a base", () => {
    const hrefs = ["java&#9;script:alert(1)", "java&#10;script:alert(1)", "java\nscript:alert(1)", " JavaScript:alert(1)", "&#1;javascript:alert(1)", "vbscript:x", "data:text/html,x", "file:///etc/hosts", "blob:https://a.test/x"];
    for (const base of ["https://docs.example/", ""]) {
      for (const href of hrefs) {
        const { content } = extractHtml(`<p><a href="${href}">label</a></p>`, true, false, base);
        expect(content).toBe("label");
      }
    }
  });

  test("keeps web, mail and relative links, resolving relative ones only when there is a base", () => {
    const html = `<p><a href="https://a.test/x">web</a> <a href="mailto:me@a.test">mail</a> <a href="/docs/api">rel</a></p>`;
    expect(extractHtml(html, true, false, "https://docs.example/").content).toBe("[web](https://a.test/x) [mail](mailto:me@a.test) [rel](https://docs.example/docs/api)");
    expect(extractHtml(html, true, false, "").content).toBe("[web](https://a.test/x) [mail](mailto:me@a.test) [rel](/docs/api)");
  });

  test("code in a table cell keeps its fence and indentation", () => {
    const html = `<table><tr><td>Install</td><td><pre><code class="language-sh">npm i ardia\n  --save</code></pre></td></tr><tr><td>Run</td><td>ardia</td></tr></table>`;
    const { content } = extractHtml(html, true, false, "https://docs.example/");
    expect(content).toContain("```sh\nnpm i ardia\n  --save\n```");
    expect(content).toContain("Install");
    expect(content).toContain("Run | ardia");
  });

  test("code inside a link keeps its fence and indentation", () => {
    const html = `<p><a href="/snippet">See <pre>  a = 1\n    b = 2</pre></a> after</p>`;
    const { content } = extractHtml(html, true, false, "https://docs.example/");
    expect(content).toContain("```\n  a = 1\n    b = 2\n```");
    expect(content).toContain("[See](https://docs.example/snippet)");
  });

  test("a link whose whole label is a code block keeps its destination, labelled with the code's first line", () => {
    const html = `<p>Install:</p><a href="/snippet"><pre>  npm install ardia\n  ardia browse open</pre></a><p>after</p>`;
    const { content } = extractHtml(html, true, false, "https://docs.example/");
    expect(content).toContain("[npm install ardia](https://docs.example/snippet)\n```\n  npm install ardia\n  ardia browse open\n```");
    expect(content).toContain("after");
  });

  test("a code-block link to a dropped scheme keeps the code and no link", () => {
    const { content } = extractHtml(`<a href="javascript:run()"><pre>run()</pre></a>`, true, false, "https://docs.example/");
    expect(content).toBe("```\nrun()\n```");
  });

  test("brackets in a link label are escaped so the Markdown link still parses", () => {
    const { content } = extractHtml(`<p><a href="/docs">Use ] here [or there</a></p>`, true, false, "https://docs.example/");
    expect(content).toBe("[Use \\] here \\[or there](https://docs.example/docs)");
  });

  test("a code-block link whose first line has an unmatched bracket and whose URL has parentheses stays one link", () => {
    const { content } = extractHtml(`<a href="https://a.test/f(1)"><pre>arr[0]] = 1</pre></a>`, true, false, "https://docs.example/");
    expect(content).toBe("[arr\\[0\\]\\] = 1](https://a.test/f%281%29)\n```\narr[0]] = 1\n```");
  });

  test("a link wrapping a nested table keeps the inner rows inside the outer cell", () => {
    const html = `<table><tr><td><a href="/a">Outer<table><tr><td>in1</td><td>in2</td></tr></table></a></td><td>Second</td></tr></table>`;
    const { content } = extractHtml(html, true, false, "https://docs.example/");
    expect(content).toBe("[Outer in1 in2](https://docs.example/a) | Second");
  });

  test("keeps code inside pre untouched by link formatting", () => {
    const html = `<pre><code class="lang-html"><a href="/a">hi</a></code></pre>`;
    const { content } = extractHtml(html, true, false, "https://docs.example/");
    expect(content).toBe("```html\nhi\n```");
  });

  test("contentOf and fetchedOf pass finalUrl so read-urls keeps fenced code and absolute links", () => {
    const body = `<html><head><title>Ref</title></head><body><p>See <a href="/cli">CLI</a></p><pre><code class="language-bash">ardia browse open https://a.test</code></pre></body></html>`;
    const extracted = contentOf(body, "text/html", true, false, "https://ardia.example/docs/intro");
    expect(extracted.title).toBe("Ref");
    expect(extracted.content).toContain("[CLI](https://ardia.example/cli)");
    expect(extracted.content).toContain("```bash\nardia browse open https://a.test\n```");

    const item = fetchedOf(
      { url: "https://ardia.example/old", finalUrl: "https://ardia.example/docs/intro", status: 200, ok: true, contentType: "text/html", body, wasHtml: true, binary: false },
      "https://ardia.example",
      4000,
    );
    expect(item.error).toBeNull();
    expect(item.content).toContain("[CLI](https://ardia.example/cli)");
    expect(item.content).toContain("```bash\nardia browse open https://a.test\n```");
  });

  test("dedupeChrome never strips code fence lines shared across pages", () => {
    const pages = [
      ["```ts", "const a = 1;", "```", "Page one body"].join("\n"),
      ["```ts", "const b = 2;", "```", "Page two body"].join("\n"),
      ["```ts", "const c = 3;", "```", "Page three body"].join("\n"),
    ];
    const deduped = dedupeChrome(pages, ["https://docs.example", "https://docs.example", "https://docs.example"]);
    expect(deduped.omitted).toBe(0);
    for (const text of deduped.texts) {
      expect(text.startsWith("```ts\n")).toBe(true);
      expect(text).toContain("\n```\n");
    }
  });
});
