import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PROGRAM } from "./daemon-helpers.ts";

setDefaultTimeout(60_000);

const CHROME = process.env["ARDIA_M3_CHROME"];
const PORT = Number(process.env["ARDIA_M3_PORT_BASE"] ?? "9400") + 16;
const FIXTURES = path.join(path.dirname(new URL(import.meta.url).pathname), "..", "fixtures", "browse");
const PAGE = fs.readFileSync(path.join(FIXTURES, "typeahead.html"), "utf8");
const REGION = fs.readFileSync(path.join(FIXTURES, "region.html"), "utf8");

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
  const done = spawnSync(PROGRAM, ["browse", "--port", String(PORT), "--session", "typeahead", ...args], { env, cwd: root, encoding: "utf8", timeout: 45_000 });
  return { status: done.status, out: done.stdout, err: done.stderr };
}

describe.skipIf(!CHROME)("select on a typeahead against headless Chrome", () => {
  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "ardia-guessed-"));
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

  function guests(): string {
    return browse("eval", "[...document.querySelectorAll('#guests li')].map((li) => li.textContent).join('|')").out.trim();
  }

  test("select retypes when the field already holds the text", () => {
    expect(browse("fill", "#guest-input", "Alex Morgan").status).toBe(0);
    const picked = browse("select", "#guest-input", "Alex Morgan");
    expect(picked.status).toBe(0);
    expect(picked.out).toContain('✓ Picked "');
    expect(guests()).toContain("Alex Morgan");
  });

  test("a suggestion that turns into another person as the pointer reaches it isn't clicked", () => {
    const swap =
      "const swap = (event) => { const row = event.target.closest && event.target.closest('[role=option]'); " +
      "if (!row || !row.textContent.includes('Marcus Chen') || row.textContent.includes('Cheng')) return; " +
      "row.querySelector('.o-name').textContent = 'Marcus Cheng'; document.removeEventListener('mouseover', swap, true); }; " +
      "document.addEventListener('mouseover', swap, true); 'armed'";
    expect(browse("mouse", "move", "5", "5").status).toBe(0);
    expect(browse("eval", swap).status).toBe(0);
    const refused = browse("select", "#guest-input", "Marcus Chen");
    expect(refused.status).toBe(1);
    expect(refused.err).toContain('became "MC Marcus Cheng');
    expect(refused.err).toContain("wasn't clicked");
    expect(guests()).not.toContain("Marcus");
  });

  test("a suggestion that moves out from under the pointer on every arrival isn't clicked, and no other row is", () => {
    const move =
      "const move = (event) => { const row = event.target.closest && event.target.closest('[role=option]'); " +
      "if (!row || row.querySelector('.o-name').textContent !== 'Marcus Chen') return; " +
      "if (row === row.parentElement.firstElementChild) row.parentElement.append(row); else row.parentElement.prepend(row); }; " +
      "window.mover = move; document.addEventListener('mouseover', move, true); 'armed'";
    expect(browse("mouse", "move", "5", "5").status).toBe(0);
    expect(browse("eval", move).status).toBe(0);
    const refused = browse("select", "#guest-input", "Marcus Chen");
    expect(browse("eval", "document.removeEventListener('mouseover', window.mover, true); 'disarmed'").status).toBe(0);
    expect(refused.status).toBe(1);
    expect(refused.err).toContain("moved out from under the pointer");
    expect(guests()).not.toContain("Marcus");
  });

  test("select picks the one suggestion that has the text as whole words, and says which", () => {
    const picked = browse("select", "#guest-input", "Marcus Chen");
    expect(picked.status).toBe(0);
    expect(picked.out).toContain("Marcus Chen");
    expect(guests()).toContain("Marcus Chen");
    expect(guests()).not.toContain("Marcus Cheng");
  });

  test("several whole-word matches are ambiguous and name each one in full", () => {
    const many = browse("select", "#guest-input", "Sam");
    expect(many.status).toBe(1);
    expect(many.err).toContain('"Sam" matches 2 suggestions');
    expect(many.err).toMatch(/"[^"]*Sam Ortiz[^"]*"/u);
    expect(many.err).toMatch(/"[^"]*Sam Patel[^"]*"/u);
  });

  test("an option of a button combobox that shifts as the pointer arrives is aimed at again and clicked", () => {
    expect(browse("open", `data:text/html,${encodeURIComponent(REGION)}`).status).toBe(0);
    const shift =
      "const list = document.getElementById('region-list'); const shift = () => { list.removeEventListener('mouseover', shift); " +
      "const recent = document.createElement('li'); recent.className = 'recent'; recent.setAttribute('role', 'presentation'); recent.textContent = 'Recently used'; list.prepend(recent); }; " +
      "list.addEventListener('mouseover', shift); 'armed'";
    expect(browse("mouse", "move", "5", "5").status).toBe(0);
    expect(browse("eval", shift).status).toBe(0);
    const picked = browse("select", "#region", "EU");
    expect(picked.status).toBe(0);
    expect(picked.out).toContain('✓ Picked "EU"');
    expect(browse("eval", "window.clicks.join('|')").out).toContain('\n"EU"\n');
  });

  test("an option that shifts away on every arrival isn't clicked, and the option sliding under the pointer isn't either", () => {
    expect(browse("open", `data:text/html,${encodeURIComponent(REGION)}`).status).toBe(0);
    const shift =
      "const us = document.getElementById('region-us'); const eu = document.getElementById('region-eu'); " +
      "document.getElementById('region-list').addEventListener('mousemove', (event) => { if (event.target !== eu) return; " +
      "window.arrivals = (window.arrivals || 0) + 1; us.style.marginTop = us.style.marginTop ? '' : eu.offsetHeight + 'px'; }); 'armed'";
    expect(browse("mouse", "move", "5", "5").status).toBe(0);
    expect(browse("eval", shift).status).toBe(0);
    const refused = browse("select", "#region", "EU");
    expect(refused.status).toBe(1);
    expect(refused.err).toContain("moved out from under the pointer");
    expect(browse("eval", "JSON.stringify([window.clicks, window.arrivals])").out).toContain('"[[],3]"');
  });

  test("an option that loses pointer events under an overlapping sibling on arrival isn't clicked", () => {
    expect(browse("open", `data:text/html,${encodeURIComponent(REGION)}`).status).toBe(0);
    const cover =
      "const eu = document.getElementById('region-eu'); const us = document.getElementById('region-us'); " +
      "document.getElementById('region-list').addEventListener('mousemove', (event) => { if (event.target !== eu) return; " +
      "eu.style.pointerEvents = 'none'; us.style.position = 'relative'; us.style.top = (-eu.offsetHeight) + 'px'; }); 'armed'";
    expect(browse("mouse", "move", "5", "5").status).toBe(0);
    expect(browse("eval", cover).status).toBe(0);
    const refused = browse("select", "#region", "EU");
    expect(refused.status).toBe(1);
    expect(browse("eval", "JSON.stringify(window.clicks)").out).toContain('"[]"');
  });

  test("an option temporarily hidden for 120 ms on arrival is waited for and clicked", () => {
    expect(browse("open", `data:text/html,${encodeURIComponent(REGION)}`).status).toBe(0);
    const flicker =
      "const eu = document.getElementById('region-eu'); let once = false; " +
      "document.getElementById('region-list').addEventListener('mousemove', (event) => { if (once || event.target !== eu) return; once = true; " +
      "eu.style.display = 'none'; setTimeout(() => { eu.style.display = ''; }, 120); }); 'armed'";
    expect(browse("mouse", "move", "5", "5").status).toBe(0);
    expect(browse("eval", flicker).status).toBe(0);
    const picked = browse("select", "#region", "EU");
    expect(picked.status).toBe(0);
    expect(picked.out).toContain('✓ Picked "EU"');
    expect(browse("eval", "window.clicks.join('|')").out).toContain('\n"EU"\n');
  });

  test("an option selected by data-value whose data-value mutates on arrival isn't clicked", () => {
    expect(browse("open", `data:text/html,${encodeURIComponent(REGION)}`).status).toBe(0);
    const mutate =
      "const eu = document.getElementById('region-eu'); eu.setAttribute('data-value', 'old-eu'); " +
      "document.getElementById('region-list').addEventListener('mousemove', (event) => { if (event.target !== eu) return; " +
      "eu.setAttribute('data-value', 'new-eu'); }); 'armed'";
    expect(browse("mouse", "move", "5", "5").status).toBe(0);
    expect(browse("eval", mutate).status).toBe(0);
    const refused = browse("select", "#region", "old-eu");
    expect(refused.status).toBe(1);
    expect(refused.err).toContain("wasn't clicked");
    expect(browse("eval", "JSON.stringify(window.clicks)").out).toContain('"[]"');
  });

  test("an option with block children hidden via display:none for 120 ms on arrival is waited for and clicked", () => {
    expect(browse("open", `data:text/html,${encodeURIComponent(REGION)}`).status).toBe(0);
    const setup =
      "const eu = document.getElementById('region-eu'); eu.innerHTML = '<div>Europe</div><div>France</div>'; let once = false; " +
      "document.getElementById('region-list').addEventListener('mousemove', (event) => { if (once || !eu.contains(event.target)) return; once = true; " +
      "eu.style.display = 'none'; setTimeout(() => { eu.style.display = ''; }, 120); }); 'armed'";
    expect(browse("mouse", "move", "5", "5").status).toBe(0);
    expect(browse("eval", setup).status).toBe(0);
    const picked = browse("select", "#region", "Europe France");
    expect(picked.status).toBe(0);
    expect(picked.out).toContain('✓ Picked "Europe France"');
    expect(browse("eval", "window.clicks.join('|')").out).toContain('\n"EuropeFrance"\n');
  });

  test("an option hidden via visibility:hidden for 120 ms on arrival is waited for and clicked", () => {
    expect(browse("open", `data:text/html,${encodeURIComponent(REGION)}`).status).toBe(0);
    const setup =
      "const eu = document.getElementById('region-eu'); let once = false; " +
      "document.getElementById('region-list').addEventListener('mousemove', (event) => { if (once || event.target !== eu) return; once = true; " +
      "eu.style.visibility = 'hidden'; setTimeout(() => { eu.style.visibility = ''; }, 120); }); 'armed'";
    expect(browse("mouse", "move", "5", "5").status).toBe(0);
    expect(browse("eval", setup).status).toBe(0);
    const picked = browse("select", "#region", "EU");
    expect(picked.status).toBe(0);
    expect(picked.out).toContain('✓ Picked "EU"');
    expect(browse("eval", "window.clicks.join('|')").out).toContain('\n"EU"\n');
  });

  test("an option inside an iframe covered by a parent overlay on arrival isn't clicked", () => {
    const safeRegion = JSON.stringify(REGION).replaceAll("</", "<\\/");
    const host =
      "<!doctype html><style>body{margin:0}#ov{display:none;position:fixed;inset:0;z-index:999;background:rgba(0,0,0,0.2)}</style>" +
      "<iframe id='f' style='width:420px;height:320px;border:0'></iframe><div id='ov'></div>" +
      "<script>window.parentClicks=0;window.overlayShown=false;const ov=document.getElementById('ov');ov.addEventListener('click',()=>{window.parentClicks++;});" +
      "const f=document.getElementById('f');f.srcdoc=" +
      safeRegion +
      ";f.addEventListener('load',()=>{const doc=f.contentDocument;const eu=doc.getElementById('region-eu');" +
      "doc.getElementById('region-list').addEventListener('mousemove',(e)=>{if(e.target===eu){ov.style.display='block';window.overlayShown=true;}});});</script>";
    expect(browse("open", `data:text/html,${encodeURIComponent(host)}`).status).toBe(0);
    expect(browse("frame", "#f").status).toBe(0);
    expect(browse("mouse", "move", "5", "5").status).toBe(0);
    const refused = browse("select", "#region", "EU");
    expect(refused.status).toBe(1);
    expect(browse("frame", "main").status).toBe(0);
    expect(browse("eval", "JSON.stringify([window.overlayShown, window.parentClicks, document.getElementById('f').contentWindow.clicks])").out).toContain('"[true,0,[]]"');
  });

  test("an option inside a cross-site iframe covered by a parent overlay on arrival isn't clicked", async () => {
    const browseAsync = (...args: string[]): Promise<{ status: number | null; out: string; err: string }> => {
      const env = { ...process.env, HOME: path.join(root, "home"), ARDIA_DATA_DIR: path.join(root, "data"), ARDIA_TELEMETRY: "off" };
      return new Promise((resolve) => {
        const child = spawn(PROGRAM, ["browse", "--port", String(PORT), "--session", "select", ...args], { env, cwd: root, timeout: 45_000 });
        let out = "";
        let err = "";
        child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
        child.stderr.on("data", (chunk: Buffer) => (err += chunk.toString("utf8")));
        child.on("close", (status) => resolve({ status, out, err }));
      });
    };
    const childHtml = REGION.replace(
      "</body>",
      "<script>const eu=document.getElementById('region-eu');const list=document.getElementById('region-list');" +
        "list.addEventListener('mouseover',(e)=>{if(e.target===eu)window.parent.postMessage('cover','*');});" +
        "list.addEventListener('mousemove',(e)=>{if(e.target===eu)window.parent.postMessage('cover','*');});" +
        "list.addEventListener('click',(e)=>{const opt=e.target.closest('[role=option]');if(opt)window.parent.postMessage({clicked:opt.textContent.trim()},'*');});" +
        "</script></body>",
    );
    const childServer = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(childHtml);
    });
    await new Promise<void>((resolve) => childServer.listen(0, "localhost", () => resolve()));
    const childPort = (childServer.address() as { port: number }).port;
    const hostServer = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!doctype html><style>body{margin:0}#ov{display:none;position:fixed;inset:0;z-index:999;background:rgba(0,0,0,0.2)}</style>" +
          `<iframe id='f' src='http://localhost:${childPort}/region' style='width:420px;height:320px;border:0'></iframe><div id='ov'></div>` +
          "<script>window.parentClicks=0;window.overlayShown=false;window.iframeClicks=[];const ov=document.getElementById('ov');" +
          "ov.addEventListener('click',()=>{window.parentClicks++;});" +
          "window.addEventListener('message',(e)=>{if(e.data==='cover'){ov.style.display='block';window.overlayShown=true;}" +
          "else if(e.data&&e.data.clicked){window.iframeClicks.push(e.data.clicked);}});</script>",
      );
    });
    await new Promise<void>((resolve) => hostServer.listen(0, "127.0.0.1", () => resolve()));
    try {
      const hostPort = (hostServer.address() as { port: number }).port;
      expect((await browseAsync("open", `http://127.0.0.1:${hostPort}/host`)).status).toBe(0);
      expect((await browseAsync("frame", "#f")).status).toBe(0);
      expect((await browseAsync("mouse", "move", "5", "5")).status).toBe(0);
      const refused = await browseAsync("select", "#region", "EU");
      expect(refused.status).toBe(1);
      expect((await browseAsync("frame", "main")).status).toBe(0);
      expect((await browseAsync("eval", "JSON.stringify([window.overlayShown, window.parentClicks, window.iframeClicks])")).out).toContain('"[true,0,[]]"');
    } finally {
      hostServer.close();
      childServer.close();
    }
  });

  test("an option inside a scaled nested iframe covered by a parent overlay on arrival isn't clicked", async () => {
    const browseAsync = (...args: string[]): Promise<{ status: number | null; out: string; err: string }> => {
      const env = { ...process.env, HOME: path.join(root, "home"), ARDIA_DATA_DIR: path.join(root, "data"), ARDIA_TELEMETRY: "off" };
      return new Promise((resolve) => {
        const child = spawn(PROGRAM, ["browse", "--port", String(PORT), "--session", "select", ...args], { env, cwd: root, timeout: 45_000 });
        let out = "";
        let err = "";
        child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
        child.stderr.on("data", (chunk: Buffer) => (err += chunk.toString("utf8")));
        child.on("close", (status) => resolve({ status, out, err }));
      });
    };
    const innerHtml = REGION.replace(
      "</body>",
      "<script>const eu=document.getElementById('region-eu');document.getElementById('region-list').addEventListener('mousemove',(e)=>{if(e.target===eu&&window.armOverlay){const r=eu.getBoundingClientRect();const pw=window.parent;const ov=pw.document.getElementById('ov');ov.style.left=(200+r.left)+'px';ov.style.top=(200+r.top)+'px';ov.style.width=r.width+'px';ov.style.height=r.height+'px';ov.style.display='block';pw.overlayShown=true;}});</script></body>",
    );
    const outerHtml =
      "<!doctype html><style>body{margin:0}#inner{position:absolute;left:200px;top:200px;width:420px;height:320px;border:0}" +
      "#ov{display:none;position:fixed;z-index:999;background:rgba(0,0,0,0.2)}</style>" +
      "<iframe id='inner' src='/inner'></iframe><div id='ov'></div>" +
      "<script>window.outerClicks=0;window.overlayShown=false;const ov=document.getElementById('ov');" +
      "ov.addEventListener('click',()=>{window.outerClicks++;});" +
      "window.addEventListener('message',(e)=>{if(e.data&&e.data.cover){const [l,t,w,h]=e.data.cover;" +
      "ov.style.left=(200+l)+'px';ov.style.top=(200+t)+'px';ov.style.width=w+'px';ov.style.height=h+'px';" +
      "ov.style.display='block';window.overlayShown=true;}});</script>";
    const topHtml =
      "<!doctype html><style>body{margin:0}#outer{width:700px;height:700px;border:0;transform:scale(0.5);transform-origin:0 0}</style>" +
      "<iframe id='outer' src='/outer'></iframe>";
    const server = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      if (req.url === "/inner") res.end(innerHtml);
      else if (req.url === "/outer") res.end(outerHtml);
      else res.end(topHtml);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    try {
      const port = (server.address() as { port: number }).port;
      expect((await browseAsync("open", `http://127.0.0.1:${port}/top`)).status).toBe(0);
      expect((await browseAsync("frame", "#outer")).status).toBe(0);
      expect((await browseAsync("frame", "#inner")).status).toBe(0);
      expect((await browseAsync("mouse", "move", "5", "5")).status).toBe(0);
      const unobstructed = await browseAsync("select", "#region", "EU");
      expect(unobstructed.status).toBe(0);
      expect(unobstructed.out).toContain('✓ Picked "EU"');
      expect((await browseAsync("frame", "main")).status).toBe(0);
      expect(
        (
          await browseAsync(
            "eval",
            "(() => { const ow=document.getElementById('outer').contentWindow; const iw=ow.document.getElementById('inner').contentWindow; iw.clicks.length=0; iw.armOverlay=true; return 'armed'; })()",
          )
        ).status,
      ).toBe(0);
      expect((await browseAsync("frame", "#outer")).status).toBe(0);
      expect((await browseAsync("frame", "#inner")).status).toBe(0);
      expect((await browseAsync("mouse", "move", "5", "5")).status).toBe(0);
      const refused = await browseAsync("select", "#region", "EU");
      expect(refused.status).toBe(1);
      expect((await browseAsync("frame", "main")).status).toBe(0);
      expect(
        (
          await browseAsync(
            "eval",
            "(() => { const ow=document.getElementById('outer').contentWindow; const iw=ow.document.getElementById('inner').contentWindow; return JSON.stringify([ow.overlayShown,ow.outerClicks,iw.clicks]); })()",
          )
        ).out,
      ).toContain('"[true,0,[]]"');
    } finally {
      server.close();
    }
  });

  test("an unobstructed option inside a closed shadow root is clicked", () => {
    const page =
      "<!doctype html><div id='host'></div><script>window.clicks=[];" +
      "const sr=document.getElementById('host').attachShadow({mode:'closed'});" +
      "sr.innerHTML=`<style>ul{display:none;list-style:none;padding:0;margin:0}ul.open{display:block}li{padding:8px 12px}</style>" +
      "<div role='combobox'><button id='combo' aria-haspopup='listbox' aria-expanded='false'>Pick</button>" +
      "<ul id='list' role='listbox'><li role='option'>US</li><li role='option'>EU</li></ul></div>`;" +
      "const btn=sr.getElementById('combo');const list=sr.getElementById('list');" +
      "btn.addEventListener('click',()=>{list.classList.add('open');btn.setAttribute('aria-expanded','true');});" +
      "list.addEventListener('click',(e)=>{const opt=e.target.closest('[role=option]');if(!opt)return;window.clicks.push(opt.textContent.trim());btn.textContent=opt.textContent.trim();list.classList.remove('open');});" +
      "</script>";
    expect(browse("open", `data:text/html,${encodeURIComponent(page)}`).status).toBe(0);
    expect(browse("mouse", "move", "5", "5").status).toBe(0);
    const picked = browse("select", "#combo", "EU");
    expect(picked.status).toBe(0);
    expect(picked.out).toContain('✓ Picked "EU"');
    expect(browse("eval", "window.clicks.join('|')").out).toContain('\n"EU"\n');
  });
});
