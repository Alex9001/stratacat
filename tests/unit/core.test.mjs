import test from "node:test";
import assert from "node:assert/strict";

import {
  ACTIVITY_DDL,
  BRAND_STATES,
  CATALOG_DDL,
  DEFAULT_BRAND_PRIVACY,
  normalizeBrandPrivacy,
  serializeBrandPrivacyOverrides,
  MAX_USER_CONTEXT_ID,
  allocateNextUserContextId,
  reconcileCatalogAndJournal,
  validateBrandTransition,
} from "../../overlay/browser/components/brandbrowser/core/BrandSchema.mjs";
import {
  createUrlDeduplicator,
  deduplicateHistoryEntries,
  inspectUrl,
  isSensitivePath,
  isSensitiveQueryParam,
  sanitizeUrlForHistory,
  sanitizeUrlForRestore,
} from "../../overlay/browser/components/brandbrowser/core/BrandUrlSanitizer.mjs";
import {
  detectCrossBrandFile,
  isPathInside,
  normalizePathString,
  resolvePickerDirectory,
  resolvePickerDirectoryDetailed,
  slugifyBrandName,
} from "../../overlay/browser/components/brandbrowser/core/BrandFileGuardLogic.mjs";
import {
  computeEvictionPlan,
  getProtectionReasons,
  selectEvictionCandidates,
} from "../../overlay/browser/components/brandbrowser/core/BrandUnloaderLogic.mjs";
import {
  isRouteResolutionBlocked,
  resolveRoutePolicy,
} from "../../overlay/browser/components/brandbrowser/core/BrandRoutePolicy.mjs";

test("catalog DDL defines every required catalog table", () => {
  for (const table of [
    "meta",
    "groups",
    "routes",
    "brands",
    "brand_items",
    "brand_privacy",
    "brand_bookmark_roots",
    "windows",
    "window_brand",
    "tabs",
    "tombstones",
    "operations",
  ]) {
    const pattern = table === "groups" ? /CREATE TABLE IF NOT EXISTS "groups"/ : new RegExp(`CREATE TABLE IF NOT EXISTS ${table}`);
    assert.match(CATALOG_DDL, pattern, `missing ${table}`);
  }
  assert.match(CATALOG_DDL, /user_context_id INTEGER NOT NULL UNIQUE/);
  assert.match(CATALOG_DDL, /CHECK \(type IN \('direct', 'socks5', 'http', 'wireguard', 'openvpn'\)\)/);
});

test("Brand privacy defaults and normalized keys match the engine contract", () => {
  assert.deepEqual(DEFAULT_BRAND_PRIVACY, {
    resistFingerprinting: false, letterboxing: false, spoofTimezoneUtc: true,
    allowDynamicTheme: true, strictFirstPartyIsolation: false, mockBeaconApi: false,
    geoEnabled: false, geoUseNetwork: false, screenWakeLock: false, videoWakeLock: true,
  });
  assert.deepEqual(Object.keys(DEFAULT_BRAND_PRIVACY), [
    "resistFingerprinting", "letterboxing", "spoofTimezoneUtc",
    "allowDynamicTheme", "strictFirstPartyIsolation", "mockBeaconApi",
    "geoEnabled", "geoUseNetwork", "screenWakeLock", "videoWakeLock",
  ]);
  assert.equal(Object.isFrozen(DEFAULT_BRAND_PRIVACY), true);
  for (const input of [undefined, null, false, {}, { unknown: true }]) {
    assert.deepEqual(normalizeBrandPrivacy(input), DEFAULT_BRAND_PRIVACY);
  }
  for (const key of Object.keys(DEFAULT_BRAND_PRIVACY)) {
    for (const [value, expected] of [
      [0, false], ["", false], [null, false], [1, true],
      ["yes", true], [false, false],
    ]) {
      assert.deepEqual(normalizeBrandPrivacy({ [key]: value, unknown: 1 }),
        { ...DEFAULT_BRAND_PRIVACY, [key]: expected });
    }
    assert.deepEqual(normalizeBrandPrivacy({ [key]: undefined }), DEFAULT_BRAND_PRIVACY);
  }
  assert.deepEqual(
    Object.keys(normalizeBrandPrivacy({ videoWakeLock: 0 })),
    Object.keys(DEFAULT_BRAND_PRIVACY),
  );
});

test("Brand overrides serialize only valid context IDs in stable compact order", () => {
  const a = { userContextId: 31, settings: { screenWakeLock: 1 } };
  const b = { userContextId: "6", settings: { videoWakeLock: false } };
  const invalid = [0, -1, 2.2, undefined, true, "abc", 2 ** 32].map(userContextId => ({ userContextId }));
  const expected = JSON.stringify({
    6: { ...DEFAULT_BRAND_PRIVACY, videoWakeLock: false },
    31: { ...DEFAULT_BRAND_PRIVACY, screenWakeLock: true },
  });
  assert.equal(serializeBrandPrivacyOverrides([a, ...invalid, b]), expected);
  assert.equal(serializeBrandPrivacyOverrides([b, a]), expected);
  assert.equal(serializeBrandPrivacyOverrides([]), "{}");
  assert.equal(serializeBrandPrivacyOverrides([a, { userContextId: 31, settings: { geoEnabled: true } }]),
    JSON.stringify({ 31: { ...DEFAULT_BRAND_PRIVACY, geoEnabled: true, screenWakeLock: false } }));
  assert.equal(
    serializeBrandPrivacyOverrides([
      { userContextId: 0xffffffff, settings: {} },
      { userContextId: 6, settings: {} },
    ]),
    serializeBrandPrivacyOverrides([
      { userContextId: 6, settings: {} },
      { userContextId: 0xffffffff, settings: {} },
    ]),
  );
  assert.equal(serializeBrandPrivacyOverrides([null, undefined, {}]), "{}");
});

test("activity DDL defines visits and downloads", () => {
  assert.match(ACTIVITY_DDL, /CREATE TABLE IF NOT EXISTS visits/);
  assert.match(ACTIVITY_DDL, /CREATE TABLE IF NOT EXISTS downloads/);
  assert.match(ACTIVITY_DDL, /sanitized_url TEXT NOT NULL/);
});

test("allocateNextUserContextId skips reserved, active, and tombstoned IDs", () => {
  assert.equal(allocateNextUserContextId(), 6);
  assert.equal(allocateNextUserContextId([6, 7], [8]), 9);
  assert.equal(
    allocateNextUserContextId({ activeIds: [{ userContextId: 6 }, { user_context_id: "7" }], tombstonedIds: [8] }),
    9,
  );
  assert.equal(allocateNextUserContextId([], [], { reservedIds: [6, 7, 8], startAt: 6 }), 9);
  assert.equal(allocateNextUserContextId("6", "7"), 8);
  assert.equal(allocateNextUserContextId([], [], { startAt: MAX_USER_CONTEXT_ID }), MAX_USER_CONTEXT_ID);
  assert.throws(
    () => allocateNextUserContextId([6], [], { startAt: 6, maxId: 6 }),
    /No allocatable userContextId/,
  );
});

test("brand lifecycle FSM accepts only declared transitions", () => {
  assert.equal(validateBrandTransition(BRAND_STATES.CREATING, BRAND_STATES.ACTIVE), true);
  assert.equal(validateBrandTransition(BRAND_STATES.ACTIVE, BRAND_STATES.INACTIVE), true);
  assert.equal(validateBrandTransition(BRAND_STATES.INACTIVE, BRAND_STATES.ACTIVE), true);
  assert.equal(validateBrandTransition(BRAND_STATES.ARCHIVED, BRAND_STATES.INACTIVE), true);
  assert.equal(validateBrandTransition(BRAND_STATES.DELETING, BRAND_STATES.DELETED), true);
  assert.equal(validateBrandTransition(BRAND_STATES.DELETED, BRAND_STATES.ACTIVE), false);
  assert.equal(validateBrandTransition(BRAND_STATES.ACTIVE, BRAND_STATES.DELETED), false);
  assert.equal(validateBrandTransition(BRAND_STATES.ACTIVE, BRAND_STATES.ACTIVE), false);
  assert.equal(validateBrandTransition(BRAND_STATES.ACTIVE, BRAND_STATES.ACTIVE, { allowNoop: true }), true);
  assert.equal(validateBrandTransition("missing", BRAND_STATES.ACTIVE), false);
});

test("reconcileCatalogAndJournal rejects catalog tombstone resurrection but preserves survivors", () => {
  const result = reconcileCatalogAndJournal({
    brands: [
      { id: "good", userContextId: 10, name: "Good" },
      { id: "dead", userContextId: 11, name: "Dead" },
    ],
    tombstones: [{ entityType: "brand", entityId: "dead", userContextId: 11 }],
  });

  assert.equal(result.ok, false);
  assert.deepEqual(result.survivingBrands.map((brand) => brand.id), ["good"]);
  assert.deepEqual(result.tombstoneResurrections, ["dead"]);
  assert.equal(result.errors.some((error) => error.code === "tombstone-resurrection"), true);
});

test("reconcileCatalogAndJournal flags duplicate brand and context IDs without wiping survivors", () => {
  const result = reconcileCatalogAndJournal({
    brands: [
      { id: "dup", userContextId: 20, name: "first" },
      { id: "dup", userContextId: 21, name: "second" },
      { id: "other", userContextId: 20, name: "context duplicate" },
      { id: "survivor", userContextId: 22, name: "survivor" },
    ],
    tabs: [{ id: "tab-1", brandId: "survivor" }],
  });

  assert.equal(result.ok, false);
  assert.deepEqual(result.duplicateIds.brands, ["dup"]);
  assert.deepEqual(result.duplicateIds.userContextIds, ["20"]);
  assert.deepEqual(result.survivingBrands.map((brand) => brand.id), ["dup", "survivor"]);
  assert.equal(result.survivingBrands[0].name, "first");
});

test("reconcileCatalogAndJournal applies ordered operations and permanently bars resurrection", () => {
  const result = reconcileCatalogAndJournal(
    { brands: [{ id: "keep", userContextId: 30, name: "Keep" }] },
    [
      { seq: 3, op: "restore", entityType: "brand", entityId: "temp" },
      { seq: 1, op: "create", entityType: "brand", entityId: "temp", payload: { userContextId: 31, name: "Temp" } },
      { seq: 2, op: "delete", entityType: "brand", entityId: "temp" },
      { seq: 4, op: "create", entityType: "brand", entityId: "other", payload: { userContextId: 31, name: "Reuse" } },
    ],
  );

  assert.equal(result.ok, false);
  assert.deepEqual(result.survivingBrands.map((brand) => brand.id), ["keep"]);
  assert.equal(result.tombstoneResurrections.includes("temp"), true);
  assert.equal(result.rejectedOperations.filter((operation) => operation.code === "tombstone-resurrection").length, 2);
  assert.equal(result.errors.some((error) => error.code === "tombstone-resurrection"), true);
});

test("reconcileCatalogAndJournal understands serialized operation payloads", () => {
  const result = reconcileCatalogAndJournal(
    { brands: [] },
    [
      {
        seq: 1,
        op: "create",
        entity_type: "brand",
        entity_id: "serialized",
        payload_json: JSON.stringify({ userContextId: 40, name: "Serialized" }),
      },
    ],
  );
  assert.equal(result.ok, true);
  assert.deepEqual(result.survivingBrands.map((brand) => brand.id), ["serialized"]);
  assert.equal(result.survivingBrands[0].userContextId, 40);
});

test("journal deletes reserve the catalog context ID when the payload disagrees", () => {
  const deletion = { seq: 1, op: "delete", entityId: "deleted", payload: { userContextId: 42 } };
  const reuse = { seq: 2, op: "create", entityId: "reuse", payload: { userContextId: 41 } };
  const result = reconcileCatalogAndJournal(
    { brands: [{ id: "deleted", user_context_id: 41 }, { id: "keep", userContextId: 42 }] },
    [deletion, reuse],
  );

  assert.deepEqual(result.brandIds, ["keep"]);
  assert.deepEqual(result.acceptedOperations, [deletion]);
  assert.equal(result.rejectedOperations[0].operation, reuse);
  assert.equal(result.rejectedOperations[0].code, "tombstone-resurrection");
});

test("sensitive query parameter matching covers exact names and required prefixes", () => {
  for (const name of [
    "code",
    "state",
    "id_token",
    "access_token",
    "refresh_token",
    "token",
    "sig",
    "signature",
    "reset",
    "password",
    "secret",
    "session",
    "X-Amz-Signature",
    "x-goog-upload-token",
    "oauth_token",
  ]) {
    assert.equal(isSensitiveQueryParam(name), true, name);
  }
  assert.equal(isSensitiveQueryParam("safe"), false);
  assert.equal(isSensitiveQueryParam("amazon"), false);
});

test("URL sanitizer strips userinfo and credentials while preserving safe query parameters", () => {
  const input = "https://user:pass@Example.COM:443/path?safe=1&code=abc&x-amz-signature=x&oauth_token=o&token=t#frag";
  assert.equal(sanitizeUrlForHistory(input), "https://example.com/path?safe=1#frag");
  const inspected = inspectUrl(input);
  assert.equal(inspected.ok, true);
  assert.equal(inspected.strippedUserinfo, true);
  assert.deepEqual(inspected.removedQueryParams.sort(), ["code", "oauth_token", "token", "x-amz-signature"].sort());
});

test("URL sanitizer preserves percent-encoded fragment data while removing token parameters", () => {
  assert.equal(
    sanitizeUrlForHistory("https://example.com/app#foo=%26encoded%26&access_token=secret"),
    "https://example.com/app#foo=%26encoded%26",
  );
});

test("URL sanitizer removes credential fragment parameters alongside bare flags", () => {
  for (const fragment of ["access_token=secret&flag", "flag&%61ccess_token=secret", "&flag&secret=abc&"]) {
    const url = `https://example.com/app#${fragment}`;
    assert.equal(sanitizeUrlForHistory(url), "https://example.com/app#flag", fragment);
    assert.equal(sanitizeUrlForRestore({ url, method: "GET" }), "https://example.com/app#flag", fragment);
  }
});

test("URL sanitizer rejects reset and auth callback fragment paths without a leading slash", () => {
  for (const fragment of ["reset-password/abc", "auth/callback?code=abc"]) {
    const url = `https://example.com/app#${fragment}`;
    assert.equal(inspectUrl(url).reason, "sensitive-path", fragment);
    assert.equal(sanitizeUrlForHistory(url), null, fragment);
    assert.equal(sanitizeUrlForRestore(url), null, fragment);
  }
});

test("URL sanitizer removes credential parameters from slash fragments without a query delimiter", () => {
  const base = "https://example.com/app";
  for (const [fragment, suffix, removed] of [
    ["/access_token=secret&state=xyz", "", ["access_token", "state"]],
    ["tab/1&access_token=secret", "#tab/1", ["access_token"]],
    ["/tab/1&flag&%61ccess_token=secret&view=grid", "#/tab/1&flag&view=grid", ["access_token"]],
    ["tab/1&access_token=secret?view=grid&code=abc", "#tab/1?view=grid", ["access_token", "code"]],
    ["access_token=secret&#anchor", "##anchor", ["access_token"]],
  ]) {
    const url = `${base}#${fragment}`;
    const expected = `${base}${suffix}`;
    assert.deepEqual(inspectUrl(url).removedQueryParams, removed, fragment);
    assert.equal(sanitizeUrlForHistory(url), expected, fragment);
    assert.equal(sanitizeUrlForRestore(url), expected, fragment);
    assert.equal(sanitizeUrlForHistory(expected), expected, fragment);
  }
});

test("URL sanitizer rejects sensitive fragment paths followed by ampersand fields", () => {
  for (const fragment of ["reset-password&code=abc", "callback&flag", "access_token=secret&callback"]) {
    const url = `https://example.com/app#${fragment}`;
    assert.equal(inspectUrl(url).reason, "sensitive-path", fragment);
    assert.equal(sanitizeUrlForHistory(url), null, fragment);
    assert.equal(sanitizeUrlForRestore(url), null, fragment);
  }
});

test("URL sanitizer rejects non-http(s), OAuth callback, and reset paths", () => {
  for (const url of [
    "file:///etc/passwd",
    "javascript:alert(1)",
    "ftp://example.com/file",
    "https://example.com/oauth/callback",
    "https://example.com/login/oauth2/code/google",
    "https://example.com/reset-password/abc",
    "https://example.com/password/reset",
    "https://example.com/app#/reset-password?token=abc",
  ]) {
    assert.equal(sanitizeUrlForHistory(url), null, url);
  }
  assert.equal(isSensitivePath("/oauth/callback"), true);
  assert.equal(isSensitivePath("/docs/oauth-explained"), false);
});

test("URL sanitizer sanitizes key-value fragments and enforces safe GET restore", () => {
  assert.equal(
    sanitizeUrlForHistory("https://example.com/app#access_token=secret&foo=1"),
    "https://example.com/app#foo=1",
  );
  assert.equal(
    sanitizeUrlForRestore({ url: "https://example.com/?code=abc&safe=1", method: "GET" }),
    "https://example.com/?safe=1",
  );
  assert.equal(
    sanitizeUrlForRestore({ url: "https://example.com/form", method: "POST" }),
    null,
  );
  const inspected = inspectUrl({ url: "https://example.com/form", method: "POST" });
  assert.equal(inspected.ok, true);
  assert.equal(inspected.restorable, false);
  assert.equal(inspected.reason, "non-get-method");
});

test("URL deduplicator collapses rapid reloads but not later legitimate revisits", () => {
  const deduplicator = createUrlDeduplicator({ reloadWindowMs: 1000 });
  assert.equal(deduplicator.shouldRecord("https://example.com/a", 1000).record, true);
  const duplicate = deduplicator.shouldRecord("https://example.com/a", 1500);
  assert.equal(duplicate.record, false);
  assert.equal(duplicate.reason, "duplicate-reload");
  assert.equal(deduplicator.shouldRecord("https://example.com/a", 3000).record, true);
});

test("URL deduplicator treats explicit reloads as duplicates even outside the rapid window", () => {
  const deduplicator = createUrlDeduplicator({ reloadWindowMs: 1000 });
  assert.equal(deduplicator.shouldRecord("https://example.com/a", 1000).record, true);
  const reload = deduplicator.shouldRecord({ url: "https://example.com/a", navigationType: "reload" }, 10000);
  assert.equal(reload.record, false);
  assert.equal(reload.reason, "duplicate-reload");
});

test("URL deduplicator infers rapid fragment-only SPA navigation without metadata", () => {
  const deduplicator = createUrlDeduplicator({ spaChurnWindowMs: 5000, reloadWindowMs: 0 });
  assert.equal(deduplicator.shouldRecord("https://example.com/app#one", 1000).record, true);
  const churn = deduplicator.shouldRecord("https://example.com/app#two", 1500);
  assert.equal(churn.record, false);
  assert.equal(churn.reason, "rapid-spa-churn");
});

test("URL deduplicator collapses rapid same-document SPA churn only across consecutive entries", () => {
  const deduplicator = createUrlDeduplicator({ spaChurnWindowMs: 5000, reloadWindowMs: 0 });
  assert.equal(
    deduplicator.shouldRecord({ url: "https://example.com/app#one", sameDocument: true }, 1000).record,
    true,
  );
  const churn = deduplicator.shouldRecord({ url: "https://example.com/app#two", sameDocument: true }, 2000);
  assert.equal(churn.record, false);
  assert.equal(churn.reason, "rapid-spa-churn");
  const queryChurn = deduplicator.shouldRecord({ url: "https://example.com/app?filter=new#three", sameDocument: true }, 2400);
  assert.equal(queryChurn.record, false);
  assert.equal(queryChurn.reason, "rapid-spa-churn");
  assert.equal(deduplicator.shouldRecord("https://example.com/other", 2500).record, true);
  assert.equal(
    deduplicator.shouldRecord({ url: "https://example.com/app#three", sameDocument: true }, 3000).record,
    true,
  );
});

test("deduplicateHistoryEntries returns sanitized accepted entries and suppresses invalid rows", () => {
  const entries = deduplicateHistoryEntries([
    { url: "https://user@example.com/a?token=x&safe=1", timestamp: 1000 },
    { url: "https://example.com/a?safe=1", timestamp: 1200 },
    { url: "file:///etc/passwd", timestamp: 1300 },
    { url: "https://example.com/b", timestamp: 5000 },
  ]);
  assert.deepEqual(entries.map((entry) => entry.url), ["https://example.com/a?safe=1", "https://example.com/b"]);
  assert.equal(entries[0].sanitizedUrl, "https://example.com/a?safe=1");
});

test("slugifyBrandName produces stable unicode-aware slugs", () => {
  assert.equal(slugifyBrandName("My Brand!"), "my-brand");
  assert.equal(slugifyBrandName("  Crème Brûlée -- 2026  "), "creme-brulee-2026");
  assert.equal(slugifyBrandName(" "), "brand");
  assert.equal(slugifyBrandName("!!!"), "brand");
  assert.equal(slugifyBrandName("very long brand name", { maxLength: 8 }), "very");
});

test("pure string path normalization handles dot segments, slash runs, and Windows drives", () => {
  assert.equal(normalizePathString("/a//b/./c/../d"), "/a/b/d");
  assert.equal(normalizePathString("/a/../../b"), "/b");
  assert.equal(normalizePathString("C:\\Users\\Me\\..\\Other\\", { windows: true }), "c:/Users/Other");
  assert.equal(isPathInside("/root/child", "/root"), true);
  assert.equal(isPathInside("/rootish/child", "/root"), false);
  assert.equal(isPathInside("/root", "/root"), true);
  assert.equal(isPathInside("C:\\Users\\ME\\file", "c:/Users/me", { windows: true }), true);
});

const fileBrands = () => [
  {
    id: "a",
    name: "A",
    basePath: "/data/a",
    uploadRoot: "/data/a/uploads",
    downloadRoot: "/data/a/downloads",
  },
  {
    id: "b",
    name: "B",
    basePath: "/data/b",
    uploadRoot: "/data/b/uploads",
    downloadRoot: "/data/b/downloads",
  },
];

function existsUnderData(path) {
  return path.startsWith("/data/");
}

test("resolvePickerDirectory prefers a valid lastDir", () => {
  const brand = { ...fileBrands()[0], lastDir: "/data/a/downloads/subdir" };
  assert.equal(
    resolvePickerDirectory(brand, { brands: fileBrands(), existsFn: existsUnderData, purpose: "download" }),
    "/data/a/downloads/subdir",
  );
});

test("resolvePickerDirectory rejects lastDir inside another brand and falls back in order", () => {
  const brand = { ...fileBrands()[0], lastDir: "/data/b/downloads" };
  assert.equal(
    resolvePickerDirectory(brand, { brands: fileBrands(), existsFn: existsUnderData, purpose: "download" }),
    "/data/a/downloads",
  );

  const missingDownload = { ...brand, downloadRoot: "/missing/downloads" };
  assert.equal(
    resolvePickerDirectory(missingDownload, { brands: fileBrands(), existsFn: existsUnderData, purpose: "download" }),
    "/data/a",
  );
});

test("resolvePickerDirectory is symlink-aware through injectable realpathFn", () => {
  const brand = { ...fileBrands()[0], lastDir: "/data/a/link-to-b" };
  const realpathFn = (path) => (path === "/data/a/link-to-b" ? "/data/b/secret" : path);
  const detailed = resolvePickerDirectoryDetailed(brand, {
    brands: fileBrands(),
    existsFn: existsUnderData,
    realpathFn,
    purpose: "upload",
  });
  assert.equal(detailed.directory, "/data/a/uploads");
  assert.equal(
    detailed.rejected.some((entry) => entry.reason === "inside-other-brand-root" && entry.conflictBrandId === "b"),
    true,
  );
});

test("detectCrossBrandFile reports exact boundary-aware conflicts", () => {
  const brands = fileBrands();
  const conflicts = detectCrossBrandFile("/data/b/docs/file.txt", brands[0], { brands });
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].brandId, "b");
  assert.equal(conflicts[0].brandRoot, "/data/b");
  assert.equal(conflicts[0].field, "base");
  assert.equal(conflicts[0].conflictType, "inside-brand-root");

  assert.deepEqual(detectCrossBrandFile("/data/b2/file.txt", brands[0], { brands }), []);
  assert.deepEqual(detectCrossBrandFile("/data/a/file.txt", brands[0], { brands }), []);
});

test("detectCrossBrandFile uses canonical symlink targets", () => {
  const brands = fileBrands();
  const realpathFn = (path) => (path === "/data/a/link/file.txt" ? "/data/b/file.txt" : path);
  const conflicts = detectCrossBrandFile("/data/a/link/file.txt", brands[0], { brands, realpathFn });
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].brandId, "b");
  assert.equal(conflicts[0].canonicalPath, "/data/b/file.txt");
});

test("file guard resolves symlinks before collapsing parent segments", () => {
  const brands = fileBrands();
  const file = "/data/a/link/../file.txt";
  const lastDir = "/data/a/link/../docs";
  const realpathFn = (path) => {
    if (path === file) {
      return "/data/b/file.txt";
    }
    if (path === lastDir) {
      return "/data/b/docs";
    }
    return path;
  };

  const conflicts = detectCrossBrandFile(file, brands[0], { brands, realpathFn });
  assert.deepEqual(conflicts.map(({ brandId, canonicalPath }) => [brandId, canonicalPath]), [["b", "/data/b/file.txt"]]);

  const brand = { ...brands[0], lastDir };
  const options = { brands, existsFn: existsUnderData, realpathFn, purpose: "upload" };
  assert.equal(resolvePickerDirectory(brand, options), "/data/a/uploads");
  const [rejection] = resolvePickerDirectoryDetailed(brand, options).rejected;
  assert.equal(rejection.reason, "inside-other-brand-root");
  assert.equal(rejection.conflictBrandId, "b");
  assert.equal(rejection.canonicalPath, "/data/b/docs");
});

test("picker checks the symlink-resolved directory when a parent segment changes the target", () => {
  const brand = { ...fileBrands()[0], lastDir: "/data/a/link/../docs" };
  const resolvedDir = "/data/a/nested/docs";
  assert.equal(resolvePickerDirectory(brand, {
    brands: fileBrands(),
    existsFn: (path) => path === resolvedDir,
    realpathFn: (path) => path === brand.lastDir ? resolvedDir : path,
  }), resolvedDir);
});

test("detectCrossBrandFile resolves symlinked parent directories for not-yet-created files", () => {
  const brands = fileBrands();
  const realpathFn = (path) => {
    if (path === "/data/a/link") {
      return "/data/b";
    }
    if (path.startsWith("/data/")) {
      return path;
    }
    throw new Error("not found");
  };
  const conflicts = detectCrossBrandFile("/data/a/link/new-file.txt", brands[0], { brands, realpathFn });
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].brandId, "b");
  assert.equal(conflicts[0].canonicalPath, "/data/b/new-file.txt");
});

test("file guard falls back to existing ancestors when realpath cannot resolve a leaf", () => {
  const brands = fileBrands();
  const file = "/data/a/link/../new-file.txt";
  const resolve = (path) => {
    if (path === "/data/a/link") {
      return "/data/b/nested";
    }
    return path.startsWith("/data/a/link/") ? null : path;
  };
  const realpathFn = (path) => {
    if (path === file) {
      throw new Error("not found");
    }
    return resolve(path);
  };
  const [conflict] = detectCrossBrandFile(file, brands[0], { brands, realpathFn });
  assert.equal(conflict.brandId, "b");
  assert.equal(conflict.canonicalPath, "/data/b/new-file.txt");
  assert.deepEqual(detectCrossBrandFile(file, brands[0], { brands, realpathFn: () => null }), []);
});

test("tab protection reasons cover every mandatory protection class", () => {
  const now = 100000;
  const cases = [
    [{ selected: true }, "selected-tab"],
    [{ upload: { active: true } }, "active-upload"],
    [{ upload: { state: "chunked", lastChunkAt: now - 1000 } }, "chunked-upload"],
    [{ mediaCapture: true }, "webrtc-media-capture"],
    [{ playingAudio: true }, "playing-audio"],
    [{ pictureInPicture: true }, "picture-in-picture"],
    [{ pendingAuthPrompt: true }, "pending-auth-prompt"],
    [{ pendingPickerPrompt: true }, "pending-picker-prompt"],
    [{ keepAwake: true }, "keep-awake"],
    [{ publisherDraft: { dirty: true } }, "dirty-publisher-draft"],
  ];
  for (const [tab, reason] of cases) {
    assert.ok(
      getProtectionReasons({ id: "tab", ...tab }, { now }).includes(reason),
      `${reason} missing from ${JSON.stringify(getProtectionReasons({ id: "tab", ...tab }, { now }))}`,
    );
  }
});

test("independent tab protection signals prevent eviction despite earlier false flags", () => {
  const now = 100000;
  const cases = [
    [{ webrtc: false, mediaCapture: true }, "webrtc-media-capture"],
    [{ playingAudio: false, audible: true }, "playing-audio"],
    [{ playingAudio: false, pictureInPicture: false, pip: true }, "picture-in-picture"],
    [{ upload: false, chunkedUpload: { chunked: false, resumable: true, lastChunkAt: now - 10 } }, "chunked-upload"],
    [{ uploads: [], activeUploads: [{ active: false, running: true }] }, "active-upload"],
    [{ uploading: false, hasActiveUpload: true }, "active-upload"],
    [{ selected: false, isSelected: true }, "selected-tab"],
    [{ pendingAuthPrompt: false, authPromptPending: true }, "pending-auth-prompt"],
    [{ pendingPickerPrompt: false, filePickerOpen: true }, "pending-picker-prompt"],
    [{ keepAwake: false, keepAlive: true }, "keep-awake"],
    [{ dirtyPublisherDraft: false, publisherDraftDirty: true }, "dirty-publisher-draft"],
  ];
  for (const [signals, reason] of cases) {
    const tab = { id: "tab", brandId: "brand", ...signals };
    assert.deepEqual(getProtectionReasons(tab, { now, uploadGraceMs: 10 }), [reason]);
    const plan = computeEvictionPlan({ brands: [{ id: "brand", active: false }], tabs: [tab] }, { now });
    assert.deepEqual(plan.evictTabIds, [], reason);
    assert.deepEqual(plan.evictBrandIds, [], reason);
  }
});

test("chunked upload grace window is configurable and strict when activity is unknown", () => {
  const now = 100000;
  assert.deepEqual(getProtectionReasons({ upload: { state: "chunked", lastChunkAt: now - 50 } }, { now, uploadGraceMs: 100 }), ["chunked-upload"]);
  assert.deepEqual(getProtectionReasons({ upload: { state: "chunked", lastChunkAt: now - 101 } }, { now, uploadGraceMs: 100 }), []);
  assert.deepEqual(getProtectionReasons({ upload: { state: "chunked" } }, { now, uploadGraceMs: 0 }), ["chunked-upload"]);
});

test("boolean and numeric chunked upload signals expire after the grace window", () => {
  const lastUploadActivityAt = 1000;
  const uploadGraceMs = 100;
  for (const signals of [
    { chunkedUpload: true },
    { chunkedUpload: 1 },
    { chunkedUploads: true },
    { chunkedUploads: 2 },
    { chunkedUploads: [true, 2] },
  ]) {
    const tab = { ...signals, lastUploadActivityAt };
    assert.deepEqual(getProtectionReasons(tab, { now: 1100, uploadGraceMs }), ["chunked-upload"], JSON.stringify(signals));
    assert.deepEqual(getProtectionReasons(tab, { now: 1101, uploadGraceMs }), [], JSON.stringify(signals));
  }
  assert.deepEqual(getProtectionReasons({ chunkedUpload: false, chunkedUploads: 0 }), []);
});

test("upload object aliases supply defaults that explicit fields can override", () => {
  const context = { now: 1100, uploadGraceMs: 100 };
  for (const [signals, reasons] of [
    [{ chunkedUpload: { lastChunkAt: 1000 } }, ["chunked-upload"]],
    [{ chunkedUploads: [{ lastChunkAt: 1000 }] }, ["chunked-upload"]],
    [{ chunkedUploads: [{ lastChunkAt: 999 }] }, []],
    [{ chunkedUpload: { chunked: false } }, []],
    [{ activeUpload: { updatedAt: 0 } }, ["active-upload"]],
    [{ activeUploads: [{ updatedAt: 0 }] }, ["active-upload"]],
    [{ activeUploads: [{ active: false }] }, []],
  ]) {
    assert.deepEqual(getProtectionReasons(signals, context), reasons, JSON.stringify(signals));
  }
});

test("upload type identifies chunked uploads independently of lifecycle state", () => {
  const tab = { upload: { state: "completed", type: "chunked", lastChunkAt: 1000 } };
  assert.deepEqual(getProtectionReasons(tab, { now: 1100, uploadGraceMs: 100 }), ["chunked-upload"]);
  assert.deepEqual(getProtectionReasons(tab, { now: 1101, uploadGraceMs: 100 }), []);
});

function evictionModel() {
  return {
    now: 100000,
    windows: [{ id: "window-1", activeBrandId: "active", selectedTabId: "selected" }],
    brands: [
      { id: "old-inactive", active: false, lastActiveAt: 10 },
      { id: "protected-inactive", active: false, lastActiveAt: 20 },
      { id: "active", active: true, lastActiveAt: 90 },
    ],
    tabs: [
      { id: "old-2", brandId: "old-inactive", lastActiveAt: 12 },
      { id: "old-1", brandId: "old-inactive", lastActiveAt: 11 },
      { id: "protected-upload", brandId: "protected-inactive", lastActiveAt: 21, upload: { active: true } },
      { id: "protected-free", brandId: "protected-inactive", lastActiveAt: 22 },
      { id: "inactive-new", brandId: "active", lastActiveAt: 80 },
      { id: "inactive-old", brandId: "active", lastActiveAt: 70 },
      { id: "selected", brandId: "active", lastActiveAt: 99 },
    ],
  };
}

test("eviction plan orders inactive brands before inactive tabs in the active brand", () => {
  const plan = computeEvictionPlan(evictionModel(), { now: 100000 });
  assert.equal(plan.candidates[0].type, "brand");
  assert.equal(plan.candidates[0].brandId, "old-inactive");
  assert.deepEqual(plan.candidates[0].tabIds.sort(), ["old-1", "old-2"]);

  const phases = plan.candidates.map((candidate) => candidate.phase);
  assert.ok(phases.indexOf("inactive-brand-tab") < phases.indexOf("active-brand-inactive-tab"));
  const activeBrandTabs = plan.candidates.filter((candidate) => candidate.phase === "active-brand-inactive-tab");
  assert.deepEqual(activeBrandTabs.map((candidate) => candidate.tabId), ["inactive-old", "inactive-new"]);
  assert.equal(plan.candidates.some((candidate) => candidate.tabId === "selected"), false);
  assert.equal(plan.candidates.some((candidate) => candidate.tabId === "protected-upload"), false);
  assert.deepEqual(plan.reasonsByTabId["protected-upload"], ["active-upload"]);
});

test("eviction is deterministic for equal LRU timestamps", () => {
  const model = {
    brands: [
      { id: "z-brand", active: false, lastActiveAt: 10 },
      { id: "a-brand", active: false, lastActiveAt: 10 },
    ],
    tabs: [
      { id: "z-tab", brandId: "z-brand", lastActiveAt: 10 },
      { id: "a-tab", brandId: "a-brand", lastActiveAt: 10 },
    ],
  };
  const first = selectEvictionCandidates(model).map((candidate) => candidate.id);
  const second = selectEvictionCandidates(model).map((candidate) => candidate.id);
  assert.deepEqual(first, ["a-brand", "z-brand"]);
  assert.deepEqual(first, second);
});

test("eviction victim limit is respected while protections remain strict", () => {
  const plan = computeEvictionPlan(evictionModel(), { now: 100000, maxEvictions: 2 });
  assert.equal(plan.victims.length, 2);
  assert.equal(plan.victims.some((candidate) => candidate.tabId === "protected-upload"), false);
  assert.equal(plan.victims.some((candidate) => candidate.tabId === "selected"), false);
  assert.equal(plan.evictTabIds.includes("old-1"), true);
  assert.equal(plan.evictTabIds.includes("selected"), false);
});

function routeSet() {
  return [
    { id: "direct", type: "direct", status: "up" },
    {
      id: "socks",
      type: "socks5",
      status: "connected",
      host: "proxy.example",
      port: 1080,
      config: { block_udp_ice: true },
    },
    { id: "http", type: "http", status: "up", host: "proxy.example", port: 8080 },
    { id: "wg", type: "wireguard", status: "connected", interfaceName: "wg0", block_udp_ice: true },
    { id: "ovpn", type: "openvpn", status: "connected", interfaceName: "tun0" },
  ];
}

test("route policy resolves direct, proxy, and tunnel routes with isolation defaults", () => {
  const routes = routeSet();
  const direct = resolveRoutePolicy({ routeId: "direct" }, { routes });
  assert.equal(direct.action, "direct");
  assert.equal(direct.remoteDns, false);

  const socks = resolveRoutePolicy({ routeId: "socks" }, { routes });
  assert.equal(socks.action, "proxy");
  assert.equal(socks.proxy.host, "proxy.example");
  assert.equal(socks.proxy.port, 1080);
  assert.equal(socks.remoteDns, true);
  assert.equal(socks.disableHttp3, true);
  assert.equal(socks.blockCnameUncloaking, true);
  assert.equal(socks.blockUdpIce, true);

  const http = resolveRoutePolicy({ routeId: "http" }, { routes });
  assert.equal(http.action, "proxy");
  assert.equal(http.remoteDns, true);
  assert.equal(http.blockUdpIce, false);

  for (const [routeId, interfaceName] of [["wg", "wg0"], ["ovpn", "tun0"]]) {
    const tunnel = resolveRoutePolicy({ routeId }, { routes });
    assert.equal(tunnel.action, "tunnel");
    assert.equal(tunnel.tunneled, true);
    assert.equal(tunnel.tunnel.interfaceName, interfaceName);
    assert.equal(tunnel.remoteDns, true);
    assert.equal(tunnel.disableHttp3, true);
    assert.equal(tunnel.blockCnameUncloaking, true);
  }
});

test("route policy reads serialized route config for UDP ICE blocking and proxy endpoints", () => {
  const policy = resolveRoutePolicy({
    type: "socks5",
    status: "up",
    config_json: JSON.stringify({ host: "json-proxy.example", port: 1099, block_udp_ice: true }),
  });
  assert.equal(policy.action, "proxy");
  assert.equal(policy.proxy.host, "json-proxy.example");
  assert.equal(policy.proxy.port, 1099);
  assert.equal(policy.blockUdpIce, true);
});

test("route policy fails closed for missing, down, starting, and errored mandatory routes", () => {
  const missing = resolveRoutePolicy({ routeId: "absent" }, { routes: routeSet() });
  assert.equal(missing.action, "block");
  assert.equal(missing.reason, "missing-route");
  assert.equal(isRouteResolutionBlocked(missing), true);

  for (const status of ["down", "starting", "errored"]) {
    const policy = resolveRoutePolicy(
      { routeId: "bad" },
      { routes: [{ id: "bad", type: "socks5", status }] },
    );
    assert.equal(policy.action, "block", status);
    assert.equal(policy.reason, `route-${status}`);
    assert.notEqual(policy.action, "direct");
    assert.equal(policy.remoteDns, true);
    assert.equal(policy.disableHttp3, true);
    assert.equal(policy.blockCnameUncloaking, true);
    assert.equal(policy.blockUdpIce, true);
  }
});

test("route policy treats unknown status and unsupported types as unsafe", () => {
  const unknown = resolveRoutePolicy({ type: "socks5", status: "mystery" });
  assert.equal(unknown.action, "block");
  assert.equal(unknown.reason, "route-down");

  const unsupported = resolveRoutePolicy({ type: "shadowsocks", status: "up" });
  assert.equal(unsupported.action, "block");
  assert.equal(unsupported.reason, "unsupported-route-type");
});

test("route policy honors negative health flags even when a positive status is present", () => {
  const policy = resolveRoutePolicy({ type: "wireguard", status: "connected", enabled: false });
  assert.equal(policy.action, "block");
  assert.equal(policy.reason, "route-down");
});

test("invalid mandatory values keep unavailable routes blocked", () => {
  const route = { id: "r", type: "socks5", status: "down", mandatory: 1 };
  for (const invalid of ["invalid", "", null, 2, "off"]) {
    const policy = resolveRoutePolicy({ routeId: "r", routeMandatory: invalid }, { routes: [route] });
    assert.equal(policy.action, "block", String(invalid));
    assert.equal(policy.mandatory, true);
  }
  assert.equal(resolveRoutePolicy({ ...route, mandatory: "invalid" }).action, "block");
  assert.equal(resolveRoutePolicy({ routeId: "r", routeMandatory: null }, {
    routes: [{ ...route, mandatory: false }],
  }).action, "block");
  assert.equal(resolveRoutePolicy({ routeMandatory: "invalid" }).action, "block");
});

test("explicitly optional unavailable routes may fall back to direct, mandatory routes never do", () => {
  for (const routeMandatory of [false, 0, "0", "false"]) {
    const optional = resolveRoutePolicy(
      { routeId: "opt", routeMandatory },
      { routes: [{ id: "opt", type: "socks5", status: "down" }] },
    );
    assert.equal(optional.action, "direct");
    assert.equal(optional.reason, "optional-route-down");
  }

  const mandatory = resolveRoutePolicy(
    { routeId: "req", routeMandatory: true },
    { routes: [{ id: "req", type: "socks5", status: "down" }] },
  );
  assert.equal(mandatory.action, "block");
});
