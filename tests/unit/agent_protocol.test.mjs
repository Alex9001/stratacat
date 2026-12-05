import assert from "node:assert/strict";
import test from "node:test";
import { CATALOG_DDL } from "../../overlay/browser/components/brandbrowser/core/BrandSchema.mjs";

import {
  AGENT_CAPABILITIES, CONTROL_LANE_METHODS, NdjsonFramer, RPC_METHODS,
  computeAgentSocketLayout, formatFrameRef, isOriginAllowed, isRedirectAllowed,
  makeRpcErrorResponse, makeRpcResult, normalizeAllowedOrigins, parseFrameRef,
  validateRpcParams, validateRpcRequest,
} from "../../overlay/browser/components/brandbrowser/core/BrandAgentProtocol.mjs";

test("navigation compares complete origins including scheme and effective port", () => {
  const policy = ["HTTPS://example.org:443/"];
  assert.ok(isOriginAllowed("https://example.org/a?q=1", policy));
  assert.ok(isOriginAllowed("about:blank", []));
  for (const url of [
    "http://example.org", "https://example.org:444", "https://example.org.invalid",
    "https://example.org@elsewhere.invalid", "https://child.example.org",
  ]) {
    assert.equal(isOriginAllowed(url, policy), false, url);
  }
  assert.equal(isOriginAllowed("https://example.org", []), false);
  assert.ok(isOriginAllowed("https://example.org:8443", ["*"]));
  for (const url of [
    "javascript:void(0)", "file:///tmp/foo", "chrome://browser/content/",
    "resource:///modules/", "about:config", "about:blanket", "data:text/html,test",
    "blob:https://example.org/uuid", "tel:123", "ftp://example.org", "garbage",
  ]) {
    assert.equal(isOriginAllowed(url, ["*"]), false, url);
  }
});

test("policy normalization never promotes an invalid rule to wildcard", () => {
  assert.deepEqual(normalizeAllowedOrigins([
    " https://a.example:443 ", "https://A.example/", "http://b.example:8080",
    "https://*", "https://*.example", "a.example", "https://a.example/upload",
    "https://user@a.example", null, "", "https://a.example?query",
  ]), ["https://a.example", "http://b.example:8080"]);
  assert.deepEqual(normalizeAllowedOrigins("*"), []);
});

test("both ends of a redirect require permission", () => {
  const policy = ["https://one.example", "https://two.example"];
  assert.ok(isRedirectAllowed("https://one.example", "https://two.example/page", policy));
  assert.equal(isRedirectAllowed("https://one.example", "https://blocked.example", policy), false);
  assert.equal(isRedirectAllowed("https://blocked.example", "https://one.example", policy), false);
  assert.equal(isRedirectAllowed("https://one.example", "file:///tmp", ["*"]), false);
});

test("socket layout reserves 28 bytes and measures the full encoded pathname", () => {
  const layout = runtimeDir => computeAgentSocketLayout({
    runtimeDir, uid: 1234, pid: 4294967295, profileHash: "abcd1234ffffffff",
  });
  const boundary = "/" + "é".repeat(35) + "a";
  const exact = layout(boundary);
  assert.equal(exact.directory, boundary + "/bb");
  assert.equal(Buffer.byteLength(exact.directory) + 28, 103);
  assert.equal(exact.socketPath, boundary + "/bb/abcd1234-4294967295.sock");
  assert.equal(exact.discoveryName, "abcd1234-4294967295.json");
  for (const path of [boundary + "a", "/" + "界".repeat(32), "", "relative", null, 42, {}]) {
    const result = layout(path);
    assert.equal(result.directory, "/tmp/bb-1234");
    assert.ok(result.usedFallback);
    assert.ok(Buffer.byteLength(result.socketPath) <= 103);
  }
});

test("NDJSON frames survive every split including UTF-8 and CRLF boundaries", () => {
  const frames = [{ id: 0, text: "雪🌱" }, false, null, [1]];
  const bytes = new TextEncoder().encode("\n" + frames.map(JSON.stringify).join("\r\n") + "\r\n");
  for (let i = 0; i <= bytes.length; i++) {
    const parser = new NdjsonFramer();
    assert.deepEqual([...parser.push(bytes.subarray(0, i)), ...parser.push(bytes.subarray(i))], frames);
    assert.equal(parser.pendingBytes, 0);
  }
});

test("NDJSON enforces a byte limit per frame independently of chunking", () => {
  const parser = new NdjsonFramer({ maxLineBytes: 5 });
  assert.deepEqual(parser.push('"雪"\r'), []);
  assert.deepEqual(parser.push("\n" + "true\n".repeat(5000)), ["雪", ...Array(5000).fill(true)]);
  for (const chunk of ['"🌱"\n', '"🌱"', " ".repeat(10000)]) {
    assert.throws(() => parser.push(chunk), { code: "NDJSON_LINE_TOO_LONG" });
    assert.equal(parser.pendingBytes, 0);
  }
  parser.push("123");
  assert.throws(() => parser.end({ allowPartial: false }), { code: "NDJSON_TRUNCATED_FRAME" });
  assert.deepEqual(parser.push("null\n"), [null]);
  assert.throws(() => parser.push(Uint8Array.of(255, 10)), { code: "NDJSON_INVALID_UTF8" });
  assert.throws(() => parser.push("!\n"), { code: "NDJSON_INVALID_JSON" });
  assert.throws(() => new NdjsonFramer({ maxLineBytes: 0 }), RangeError);
});

test("refs are qualified by frame and use safe integer indexes", () => {
  assert.deepEqual(parseFrameRef("@f0e12"), { frameIndex: 0, elementIndex: 12 });
  assert.equal(formatFrameRef(24, 8192), "@f24e8192");
  for (const ref of ["e1", "@f1e", "@f-1e2", "@f1e2x", "@f0e9007199254740992", null]) {
    assert.equal(parseFrameRef(ref), null);
  }
});

test("RPC helpers preserve IDs and distinguish notifications from invalid frames", () => {
  const frame = { jsonrpc: "2.0", method: "brands.list" };
  assert.equal(validateRpcRequest(frame).value.notification, true);
  for (const id of [null, 0, "client-7"]) {
    assert.deepEqual(validateRpcRequest({ ...frame, id }).value, { ...frame, id, params: {}, notification: false });
    assert.deepEqual(makeRpcResult(id, false), { jsonrpc: "2.0", id, result: false });
    assert.equal(makeRpcErrorResponse(id, -32602, "invalid parameters").error.code, -32602);
  }
  for (const invalid of [[], null, { ...frame, id: {} }, { ...frame, params: [] }, { ...frame, jsonrpc: "1.0" }]) {
    assert.equal(validateRpcRequest(invalid).ok, false);
  }
  assert.deepEqual(AGENT_CAPABILITIES, RPC_METHODS.filter(method => method !== "auth"));
  assert.deepEqual(CONTROL_LANE_METHODS, ["dialog.handle", "session.status", "session.stop"]);
});

test("RPC parameter validation rejects partial coordinates, malformed refs and missing text", () => {
  const target = { session_id: "session", tab_id: "tab" };
  for (const [method, params] of [
    ["input.click", { ...target, x: 1 }],
    ["input.hover", { ...target, ref: "node-3" }],
    ["input.fill", { ...target, ref: "@f0e1" }],
    ["dialog.handle", { ...target, accept: 1 }],
    ["session.start", { brand: "example", ttl_ms: "5" }],
  ]) {
    assert.equal(validateRpcParams(method, params).ok, false, method);
  }
  assert.ok(validateRpcParams("input.fill", { ...target, ref: "@f0e1", text: "" }).ok);
  assert.ok(validateRpcParams("input.click", { ...target, x: 0, y: 0 }).ok);
  assert.ok(validateRpcParams("tab.navigate", { ...target, action: "reload" }).ok);
});

test("every advertised method accepts its documented parameter form", () => {
  const session = { session_id: "session" };
  const tab = { ...session, tab_id: "tab" };
  const target = { ...tab, ref: "@f0e2" };
  const requests = {
    auth: { token: "token" },
    "brands.list": {},
    "session.start": { brand: "brand", allowed_origins: ["https://example.org"] },
    "session.status": session,
    "session.stop": session,
    "tab.open": { ...session, url: "about:blank", viewport: { width: 1280, height: 800 } },
    "tab.list": session,
    "tab.close": tab,
    "tab.navigate": { ...tab, action: "forward" },
    "page.snapshot": { ...tab, scope_ref: "@f0e2", diff_from_gen: 7 },
    "page.screenshot": { ...target, format: "webp" },
    "input.click": target,
    "input.hover": { ...tab, x: 5, y: 17 },
    "input.drag": { ...tab, from_ref: "@f0e2", to_x: 50, to_y: 20 },
    "input.scroll": { ...tab, delta_y: 500 },
    "input.fill": { ...target, text: "" },
    "input.insert_text": { ...tab, text: "hello" },
    "input.press_key": { ...tab, key: "Enter" },
    "input.select_option": { ...target, values: ["one", "two"] },
    "file.stage": { ...session, path: "example.txt" },
    "file.upload": { ...target, asset_ids: ["asset"] },
    "page.wait_for": { ...tab, text: "Complete" },
    "dialog.handle": { ...tab, accept: false },
    "handoff.request": { ...tab, reason: "Review before submitting", wait: true },
  };
  assert.deepEqual(Object.keys(requests).sort(), [...RPC_METHODS].sort());
  for (const [method, params] of Object.entries(requests)) {
    assert.deepEqual(validateRpcParams(method, params), { ok: true, errors: [] }, method);
  }
});

test("agent policy has a separate opt-in table with empty origins by default", () => {
  const policy = CATALOG_DDL.match(/CREATE TABLE IF NOT EXISTS brand_agent_policy \(([^;]+)\);/u)?.[1];
  assert.match(policy, /brand_id TEXT PRIMARY KEY REFERENCES brands\(id\) ON DELETE CASCADE/u);
  assert.match(policy, /agent_allowed INTEGER NOT NULL DEFAULT 0/u);
  assert.match(policy, /allowed_origins_json TEXT NOT NULL DEFAULT '\[\]'/u);
  const items = CATALOG_DDL.match(/CREATE TABLE IF NOT EXISTS brand_items \(([^;]+)\);/u)[1];
  assert.doesNotMatch(items, /agent_allowed|allowed_origins/u);
});

test("optional nulls preserve required fields and coordinate pairs", () => {
  const tab = { session_id: "s", tab_id: "t" };
  for (const [method, params] of [
    ["session.start", { brand: "b", allowed_origins: null, ttl_ms: null, client_name: null }],
    ["tab.open", { ...tab, url: "about:blank", viewport: null }],
    ["page.screenshot", { ...tab, ref: null, format: null }],
    ["input.click", { ...tab, ref: null, x: 0, y: 1 }],
    ["input.scroll", { ...tab, ref: null, x: null, y: null }],
    ["file.upload", { ...tab, ref: "@f0e1", asset_ids: ["a"], paths: null }],
  ]) {
    assert.ok(validateRpcParams(method, params).ok, method);
  }
  assert.ok(!validateRpcParams("input.fill", { ...tab, text: "", ref: null }).ok);
  assert.ok(!validateRpcParams("input.click", { ...tab, x: null, y: 1 }).ok);
});

test("waits require meaningful document or element criteria", () => {
  const tab = { session_id: "s", tab_id: "t" };
  const valid = criteria => validateRpcParams("page.wait_for", { ...tab, ...criteria }).ok;
  for (const criteria of [{}, { other: true }, { state: "unknown" }, { text: "" },
    { url_pattern: "" }, { state: "detached" }, { value: "" }]) {
    assert.equal(valid(criteria), false, JSON.stringify(criteria));
  }
  assert.ok(valid({ state: "complete", ref: null }));
  for (const state of ["attached", "detached", "hidden", "visible"]) {
    assert.ok(valid({ state, ref: "@f1e5" }), state);
  }
  assert.ok(valid({ value: "", ref: "@f1e5" }));
});
