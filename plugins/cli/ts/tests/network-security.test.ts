import { afterEach, describe, expect, test } from "bun:test";
import { cmdNetwork, requestRow } from "../src/browse/capture/network.ts";
import { CdpError } from "../src/browse/daemon-errors.ts";
import { cleanup, emit, rig } from "./m3/capture-helpers.ts";

afterEach(cleanup);

describe("network security and response bodies", () => {
  test("network requests and network request strip credential headers case-insensitively", async () => {
    const { ctx, state } = rig((method) => (method === "Network.getResponseBody" ? { body: '{"ok":true}', base64Encoded: false } : undefined));
    await cmdNetwork(ctx, ["requests"]);
    const page = await state.page();
    emit(state, page, "Network.requestWillBeSent", {
      requestId: "R1",
      type: "Fetch",
      request: {
        url: "https://api.example/me",
        method: "GET",
        headers: {
          Authorization: "Bearer secret-token",
          "proxy-authorization": "Basic abc",
          Cookie: "sid=secret",
          " Cookie2 ": "old=secret",
          Accept: "application/json",
        },
      },
      wallTime: 1,
    });
    emit(state, page, "Network.responseReceived", {
      requestId: "R1",
      response: {
        status: 200,
        statusText: "OK",
        mimeType: "application/json",
        headers: {
          "Set-Cookie": "sid=new; HttpOnly",
          "SET-COOKIE2": "old=new",
          authorization: "should-not-leak",
          "Content-Type": "application/json",
        },
      },
    });
    emit(state, page, "Network.loadingFinished", { requestId: "R1", timestamp: 2, encodedDataLength: 11 });

    const listed = await cmdNetwork(ctx, ["requests"]);
    const rows = ((listed.data as Record<string, unknown>)["requests"] ?? []) as Record<string, unknown>[];
    expect(rows).toHaveLength(1);
    expect(rows[0]?.["headers"]).toEqual({ Accept: "application/json" });
    expect(rows[0]?.["responseHeaders"]).toEqual({ "Content-Type": "application/json" });

    const detail = await cmdNetwork(ctx, ["request", "R1"]);
    const detailData = detail.data as Record<string, unknown>;
    expect(detailData["headers"]).toEqual({ Accept: "application/json" });
    expect(detailData["responseHeaders"]).toEqual({ "Content-Type": "application/json" });
    expect(detail.text).not.toContain("Bearer");
    expect(detail.text).not.toContain("secret");
    expect(detail.text).not.toContain("Authorization");
    expect(detail.text).not.toContain("Set-Cookie");
    expect(detail.text).toContain('{"ok":true}');
  });

  test("requestRow and network request sanitize raw entries that were not clipped on ingest", async () => {
    const { ctx, state } = rig((method) => (method === "Network.getResponseBody" ? { body: '{"ok":true}', base64Encoded: false } : undefined));
    const page = await state.page();
    page.network.requests.set("RAW1", {
      requestId: "RAW1",
      url: "https://api.example/raw",
      method: "GET",
      status: 200,
      finished: 2,
      mimeType: "application/json",
      headers: { AUTHORIZATION: "Bearer leaked", Cookie: "a=b", "X-Keep": "1" },
      responseHeaders: { "set-cookie": "s=1", "Content-Type": "application/json" },
    });

    const row = requestRow(page.network.requests.get("RAW1") as Record<string, unknown>);
    expect(row["headers"]).toEqual({ "X-Keep": "1" });
    expect(row["responseHeaders"]).toEqual({ "Content-Type": "application/json" });

    const detail = await cmdNetwork(ctx, ["request", "RAW1"]);
    expect(detail.text).not.toContain("leaked");
    expect(detail.text).not.toContain("AUTHORIZATION");
    expect(detail.text).not.toContain("set-cookie");
    expect(detail.text).toContain("X-Keep: 1");
  });

  test("network request waits for loadingFinished and decodes base64 JSON response bodies", async () => {
    let finished = false;
    const payload = JSON.stringify({ items: [1, 2, 3], ok: true });
    const { ctx, state } = rig((method) => {
      if (method !== "Network.getResponseBody") return undefined;
      if (!finished) return new CdpError("Network.getResponseBody", "No data found for resource with given identifier", null, -32000);
      return { body: Buffer.from(payload, "utf8").toString("base64"), base64Encoded: true };
    });
    await cmdNetwork(ctx, ["requests"]);
    const page = await state.page();
    emit(state, page, "Network.requestWillBeSent", {
      requestId: "R2",
      type: "Fetch",
      request: { url: "https://api.example/items", method: "GET", headers: {} },
      wallTime: 1,
    });
    emit(state, page, "Network.responseReceived", {
      requestId: "R2",
      response: { status: 200, statusText: "OK", mimeType: "application/json; charset=utf-8", headers: {} },
    });
    setTimeout(() => {
      finished = true;
      emit(state, page, "Network.loadingFinished", { requestId: "R2", timestamp: 2, encodedDataLength: payload.length });
    }, 60);

    const detail = await cmdNetwork(ctx, ["request", "R2"]);
    const detailData = detail.data as Record<string, unknown>;
    expect(detailData["body"]).toBe(payload);
    expect(detailData["base64Encoded"]).toBe(false);
    expect(detail.text).toContain(payload);
  });

  test("network request keeps a text body base64 when its bytes aren't valid UTF-8", async () => {
    const bytes = Buffer.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0xfe, 0x22, 0x7d]);
    const { ctx, state } = rig((method) => (method === "Network.getResponseBody" ? { body: bytes.toString("base64"), base64Encoded: true } : undefined));
    await cmdNetwork(ctx, ["requests"]);
    const page = await state.page();
    emit(state, page, "Network.requestWillBeSent", { requestId: "R9", type: "Fetch", request: { url: "https://api.example/raw", method: "GET", headers: {} }, wallTime: 1 });
    emit(state, page, "Network.responseReceived", { requestId: "R9", response: { status: 200, statusText: "OK", mimeType: "text/plain", headers: {} } });
    emit(state, page, "Network.loadingFinished", { requestId: "R9", timestamp: 2, encodedDataLength: bytes.length });
    const detail = await cmdNetwork(ctx, ["request", "R9"]);
    const data = detail.data as Record<string, unknown>;
    expect(data["base64Encoded"]).toBe(true);
    expect(Buffer.from(String(data["body"]), "base64").equals(bytes)).toBe(true);
    expect(String(data["body"])).not.toContain("\uFFFD");
  });

  test("enableNetwork resets the 1MB watch buffer when upgrading from networkWatched", async () => {
    const { browser, ctx, state } = rig();
    const page = await state.page();
    page.networkWatched = true;
    await cmdNetwork(ctx, ["requests"]);
    const netCalls = browser.sent.filter((entry) => entry.method === "Network.disable" || entry.method === "Network.enable");
    expect(netCalls.map((entry) => entry.method)).toEqual(["Network.disable", "Network.enable"]);
    expect(netCalls[1]?.params).toEqual({ maxTotalBufferSize: 50 * 1024 * 1024, maxResourceBufferSize: 10 * 1024 * 1024 });
    expect(page.networkOn).toBe(true);
    expect(page.networkWatched).toBe(false);
  });

  test("network request reports bodyError when CDP cannot return the response body", async () => {
    const { ctx, state } = rig((method) => {
      if (method === "Network.getResponseBody") return new CdpError("Network.getResponseBody", "No resource with given identifier found", null, -32000);
      return undefined;
    });
    await cmdNetwork(ctx, ["requests"]);
    const page = await state.page();
    emit(state, page, "Network.requestWillBeSent", {
      requestId: "R3",
      type: "Fetch",
      request: { url: "https://api.example/evicted", method: "GET", headers: {} },
      wallTime: 1,
    });
    emit(state, page, "Network.responseReceived", {
      requestId: "R3",
      response: { status: 200, statusText: "OK", mimeType: "application/json", headers: {} },
    });
    emit(state, page, "Network.loadingFinished", { requestId: "R3", timestamp: 2, encodedDataLength: 50 });

    const detail = await cmdNetwork(ctx, ["request", "R3"]);
    const detailData = detail.data as Record<string, unknown>;
    expect(detailData["body"]).toBeNull();
    expect(String(detailData["bodyError"])).toContain("No resource with given identifier found");
    expect(detail.text).toContain("body: (unavailable:");
  });
});
