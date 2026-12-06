import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "bun:test";
import "./libc-loaded.ts";
import { daemonTiming } from "../src/computer/daemon.ts";
import { displayTiming } from "../src/computer/linux.ts";
import {
  agentSetup, alive, box, emitSignal, holdLock, run, script, serves, SLOW_MS, strangerDaemon, useFixture,
} from "./computer-linux-fixture.ts";

useFixture();

test("r3 6 SIGTERM while a plain serve waits for the lock starts nothing", async () => {
  const b = box();
  await agentSetup(b);
  const release = await holdLock(b);
  displayTiming.lockTimeoutMs = 4000;
  try {
    const listening = process.listenerCount("SIGTERM");
    const pending = run(b, ["serve"]);
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && process.listenerCount("SIGTERM") <= listening) await Bun.sleep(10);
    assert.ok(process.listenerCount("SIGTERM") > listening, "serve never started listening for SIGTERM");
    emitSignal("SIGTERM");
    assert.equal(await pending, 143);
    assert.equal(b.io.errorCode, "interrupted");
  } finally {
    release();
  }
  assert.equal(serves(b), 0);
}, SLOW_MS);

test("r3 b SIGTERM while a plain serve waits for its child to bind is interrupted", async () => {
  const b = box();
  await agentSetup(b);
  process.env.FAKE_SERVE_HANG = "1";
  daemonTiming.startTimeoutMs = 8000;
  const pending = run(b, ["serve"]);
  const hang = path.join(b.cli, "cua-driver", "hang.pid");
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && !fs.existsSync(hang)) await Bun.sleep(20);
  emitSignal("SIGTERM");
  assert.equal(await pending, 143);
  assert.equal(b.io.errorCode, "interrupted");
  assert.ok(!alive(Number.parseInt(fs.readFileSync(hang, "utf8"), 10)));
}, SLOW_MS);

test("r3 7 display run passes SIGTERM to the program", async () => {
  const b = box();
  await agentSetup(b);
  const ready = path.join(b.root, "trap-ready");
  script(path.join(b.bin, "trapper"), `#!/bin/sh\ntrap 'exit 9' TERM\n: > "${ready}"\nsleep 20 &\nwait\n`);
  process.env.PATH = `${b.bin}:${process.env.PATH}`;
  try {
    const pending = run(b, ["display", "run", "trapper"]);
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && !fs.existsSync(ready)) await Bun.sleep(20);
    assert.ok(fs.existsSync(ready), "the trapper never installed its trap");
    emitSignal("SIGTERM");
    assert.equal(await pending, 9);
  } finally {
    process.env.PATH = (process.env.PATH ?? "").slice(b.bin.length + 1);
  }
}, SLOW_MS);

test("r4 492 SIGTERM while a plain serve brings the display up returns 143 and touches no service", async () => {
  const b = box();
  await agentSetup(b);
  fs.rmSync(path.join(b.runtime, "ardia-agent-display.env"));
  process.env.FAKE_DISPLAY_BROKEN = "1";
  displayTiming.startTimeoutMs = 8000;
  const pending = run(b, ["serve"]);
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && !b.log("systemctl").some((line) => line.includes("restart") || line.includes(" start "))) await Bun.sleep(20);
  emitSignal("SIGTERM");
  const started = performance.now();
  assert.equal(await pending, 143);
  assert.ok(performance.now() - started < 3000);
  assert.equal(b.io.errorCode, "interrupted");
  assert.deepEqual(b.log("driver"), []);
}, SLOW_MS);

test("r4 492 SIGTERM while a plain serve waits for a stop that then fails is interrupted, not daemon_mismatch", async () => {
  const b = box();
  await agentSetup(b);
  await strangerDaemon(b, { WAYLAND_DISPLAY: "wayland-0" });
  process.env.FAKE_STOP_SLOW_FAIL = "1";
  const pending = run(b, ["serve"]);
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && !b.log("driver").some((line) => line.startsWith("stop "))) await Bun.sleep(20);
  emitSignal("SIGTERM");
  fs.writeFileSync(path.join(b.cli, "cua-driver", "stop.release"), "");
  assert.equal(await pending, 143);
  assert.equal(b.io.errorCode, "interrupted");
  assert.equal(serves(b), 0);
}, SLOW_MS);
