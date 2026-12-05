import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PROGRAM } from "./daemon-helpers.ts";

setDefaultTimeout(60_000);

const CHROME = process.env["ARDIA_M3_CHROME"];
const PORT = Number(process.env["ARDIA_M3_PORT_BASE"] ?? "9400") + 22;
const PAGE =
  "<!doctype html><title>Checkout</title><main><h1>Checkout</h1><p>Total due today: $120.</p>" +
  "<details><summary>Fee breakdown</summary><h3>Fees</h3><p>Service fee: $15.</p>" +
  "<ul><li>Booking fee<br>details<span style='display:none'>SECRET</span><span hidden>HIDDEN</span><svg><text>SVG_NOISE</text></svg></li><li><div>Service fee</div><div>$15</div></li><li><span>foo</span><span>bar</span></li><li>Card fee $2</li></ul>" +
  "<pre>fee = 0.05 * total<br>tax = 0.02 * total</pre>" +
  "<pre><span style='display:block'>one</span><span style='display:block'>two</span></pre>" +
  "<div id='shadow-box'></div>" +
  "<section><h3>Recommended</h3><p>Extra warranty</p></section></details>" +
  "<details open><summary>Specs</summary><ul><li>Weight 2 kg</li></ul></details><p>Questions? Read the FAQ.</p></main>" +
  "<script>const host = document.getElementById('shadow-box'); const sr = host.attachShadow({ mode: 'open' }); " +
  "sr.innerHTML = '<h4>Shadow Notes</h4><h3>Visible<slot><slot hidden>SLOT_SECRET</slot></slot></h3><ul><li>Shadow item 1</li></ul><pre>shadow_code = 1</pre>';</script>";

let root = "";
let chrome: ChildProcess | null = null;

function answers(): Promise<boolean> {
  return new Promise((resolve) => {
    const request = http.get({ host: "127.0.0.1", port: PORT, path: "/json/version", timeout: 500, agent: false }, (response) => {
      response.resume();
      resolve(response.statusCode === 200);
    });
    request.on("error", () => resolve(false));
    request.on("timeout", () => request.destroy());
  });
}

function browse(...args: string[]): { status: number | null; out: string; err: string } {
  const env = { ...process.env, HOME: path.join(root, "home"), ARDIA_DATA_DIR: path.join(root, "data"), ARDIA_TELEMETRY: "off" };
  const done = spawnSync(PROGRAM, ["browse", "--port", String(PORT), "--session", "details", ...args], { env, cwd: root, encoding: "utf8", timeout: 45_000 });
  return { status: done.status, out: done.stdout, err: done.stderr };
}

describe.skipIf(!CHROME)("read on a page with collapsed <details> against headless Chrome", () => {
  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "ardia-details-"));
    fs.mkdirSync(path.join(root, "home"));
    fs.mkdirSync(path.join(root, "data"), { mode: 0o700 });
    chrome = spawn(CHROME as string, ["--headless", "--no-first-run", `--remote-debugging-port=${PORT}`, `--user-data-dir=${path.join(root, "profile")}`, "about:blank"], {
      stdio: "ignore",
      detached: true,
    });
    const deadline = performance.now() + 30_000;
    while (performance.now() < deadline && !(await answers())) await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await answers()).toBe(true);
    expect(browse("open", `data:text/html,${encodeURIComponent(PAGE)}`).status).toBe(0);
  }, 60_000);

  afterAll(() => {
    if (root) browse("close");
    if (chrome?.pid) {
      try {
        process.kill(-chrome.pid, "SIGKILL");
      } catch {}
    }
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  test("a closed <details> keeps its headings, list items, shadow content and code while skipping hidden descendants", () => {
    const read = browse("read");
    expect(read.status).toBe(0);
    expect(read.out).toContain("Fee breakdown\n");
    expect(read.out).toContain("### Fees");
    expect(read.out).toContain("Service fee: $15.");
    expect(read.out).toContain("- Booking fee details\n- Service fee $15\n- foobar\n- Card fee $2\n");
    expect(read.out).not.toContain("Service fee$15");
    expect(read.out).not.toContain("SVG_NOISE");
    expect(read.out).not.toContain("SECRET");
    expect(read.out).not.toContain("HIDDEN");
    expect(read.out).toContain("```\nfee = 0.05 * total\ntax = 0.02 * total\n```");
    expect(read.out).toContain("```\none\ntwo\n```");
    expect(read.out).toContain("#### Shadow Notes");
    expect(read.out).toContain("### Visible");
    expect(read.out).not.toContain("SLOT_SECRET");
    expect(read.out).toContain("- Shadow item 1");
    expect(read.out).toContain("```\nshadow_code = 1\n```");
    expect(read.out).toContain("- Weight 2 kg");
    expect(read.out).toContain("[Recommended");
  });
});
