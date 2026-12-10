import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { runInNewContext } from "node:vm";

import {
  ACTIVITY_DDL,
  ACTIVITY_MIGRATION_0_TO_1,
  BRAND_STATES,
  CATALOG_DDL,
  DEFAULT_BRAND_PRIVACY,
  computeEffectiveBrandPrivacy,
  hasValidGeoSpoof,
  normalizeBrandPrivacy,
  parseGeoCoordinates,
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

function loadService(moduleName, names, globals = {}) {
  const path = new URL(
    "../../overlay/browser/components/brandbrowser/" + moduleName + ".sys.mjs",
    import.meta.url,
  );
  const source = readFileSync(path, "utf8")
    .replace(/^import\s+[\s\S]*?from\s+"[^"]+";\n/gm, "")
    .replace(/^export\s+/gm, "");
  return runInNewContext(source + "\n({" + names.join(", ") + "})", {
    ChromeUtils: { defineESModuleGetters() {}, generateQI() {} },
    ...globals,
  }, { filename: path.pathname });
}

test("catalog DDL defines every required catalog table", () => {
  for (const table of [
    "meta",
    "groups",
    "routes",
    "brands",
    "brand_items",
    "brand_privacy",
    "brand_vpn_provenance",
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
    vpnEnforced: false, blockWebRtc: false, blockPrivateNetwork: false,
    geoSpoofEnabled: false, geoSpoofLatitude: null, geoSpoofLongitude: null, geoSpoofAccuracy: 100,
    letterboxingMode: "auto", refererMode: "inherit", refererCustomOrigin: "",
  });
  assert.deepEqual(Object.keys(DEFAULT_BRAND_PRIVACY), [
    "resistFingerprinting", "letterboxing", "spoofTimezoneUtc",
    "allowDynamicTheme", "strictFirstPartyIsolation", "mockBeaconApi",
    "geoEnabled", "geoUseNetwork", "screenWakeLock", "videoWakeLock",
    "vpnEnforced", "blockWebRtc", "blockPrivateNetwork",
    "geoSpoofEnabled", "geoSpoofLatitude", "geoSpoofLongitude", "geoSpoofAccuracy",
    "letterboxingMode", "refererMode", "refererCustomOrigin",
  ]);
  assert.equal(Object.isFrozen(DEFAULT_BRAND_PRIVACY), true);
  for (const input of [undefined, null, false, {}, { unknown: true }]) {
    assert.deepEqual(normalizeBrandPrivacy(input), DEFAULT_BRAND_PRIVACY);
  }
  for (const [key, fallback] of Object.entries(DEFAULT_BRAND_PRIVACY)) {
    assert.deepEqual(normalizeBrandPrivacy({ [key]: undefined }), DEFAULT_BRAND_PRIVACY);
    if (typeof fallback !== "boolean" || key === "letterboxing") {
      continue;
    }
    for (const [value, expected] of [
      [0, false], ["", false], [null, false], [1, true],
      ["yes", true], [false, false],
    ]) {
      assert.deepEqual(normalizeBrandPrivacy({ [key]: value, unknown: 1 }),
        { ...DEFAULT_BRAND_PRIVACY, [key]: expected, letterboxing: key === "resistFingerprinting" && expected });
    }
  }
  assert.deepEqual(
    Object.keys(normalizeBrandPrivacy({ videoWakeLock: 0 })),
    Object.keys(DEFAULT_BRAND_PRIVACY),
  );
});

test("Brand spoof coordinates normalize bounds, signed zero, and cleared values", () => {
  for (const [input, expected] of [
    [[90, "-180"], [90, -180]],
    [[" -90 ", 180], [-90, 180]],
    [[-0, "-0.0"], [0, 0]],
    [[" +.25 ", "1.5e2"], [0.25, 150]],
    [[-90.001, 181], [null, null]],
    [[90.001, -181], [null, null]],
    [[null, 23.5], [null, 23.5]],
    [[12.5, null], [12.5, null]],
    [[undefined, undefined], [null, null]],
    [[true, false], [null, null]],
    [["", "  "], [null, null]],
    [[{}, [0]], [null, null]],
    [[NaN, Infinity], [null, null]],
    [["0x10", "12.5 west"], [null, null]],
  ]) {
    const settings = normalizeBrandPrivacy({
      geoSpoofEnabled: true, geoSpoofLatitude: input[0], geoSpoofLongitude: input[1],
    });
    assert.equal(settings.geoSpoofEnabled, true);
    assert.deepEqual([settings.geoSpoofLatitude, settings.geoSpoofLongitude], expected);
  }
});

test("Brand spoof accuracy clamps positive values and defaults invalid ones", () => {
  for (const [value, expected] of [
    [1, 1], [" 0.1 ", 1], [32.5, 32.5], ["42.5", 42.5],
    ["100000", 100000], [200000, 100000], [undefined, 100], [null, 100],
    [-1, 100], [0, 100], ["-0", 100], [NaN, 100], [Infinity, 100],
    ["1e999", 100], [true, 100], ["", 100], [" ", 100], [{}, 100],
    [[5], 100], ["0x10", 100], ["60m", 100],
  ]) {
    assert.equal(normalizeBrandPrivacy({ geoSpoofAccuracy: value }).geoSpoofAccuracy, expected);
  }
});

test("Brand geolocation spoofing requires explicit enablement and finite in-range coordinates", () => {
  const valid = { geoSpoofEnabled: true, geoSpoofLatitude: 90, geoSpoofLongitude: -180 };
  assert.equal(hasValidGeoSpoof(valid), true);
  assert.equal(hasValidGeoSpoof({ ...valid, geoSpoofLatitude: -90, geoSpoofLongitude: 180 }), true);
  assert.equal(hasValidGeoSpoof({ ...valid, geoSpoofLatitude: 0, geoSpoofLongitude: 0 }), true);
  for (const settings of [null, undefined, {}, DEFAULT_BRAND_PRIVACY]) {
    assert.equal(hasValidGeoSpoof(settings), false);
  }
  for (const value of [false, 1, "true", null, undefined]) {
    assert.equal(hasValidGeoSpoof({ ...valid, geoSpoofEnabled: value }), false);
  }
  for (const [key, outOfRange] of [
    ["geoSpoofLatitude", [-91, 91]],
    ["geoSpoofLongitude", [-181, 181]],
  ]) {
    for (const value of [...outOfRange, "0", null, undefined, true, NaN, Infinity, -Infinity]) {
      assert.equal(hasValidGeoSpoof({ ...valid, [key]: value }), false);
    }
  }
});

test("effective privacy follows the committed route without overwriting operator settings", () => {
  const privacy = Object.freeze({
    ...DEFAULT_BRAND_PRIVACY, geoEnabled: true, geoUseNetwork: true,
    blockPrivateNetwork: true, vpnEnforced: true,
    geoSpoofEnabled: true, geoSpoofLatitude: 40.7128, geoSpoofLongitude: -74.006,
    geoSpoofAccuracy: 275,
  });
  for (const route of [null, undefined, {}, { type: "" }, { type: "direct" }]) {
    assert.deepEqual(computeEffectiveBrandPrivacy(privacy, route, null), {
      ...privacy, vpnEnforced: false,
    });
  }
  for (const type of ["wireguard", "socks5", "http", "openvpn"]) {
    for (const failClosed of [undefined, true, false]) {
      const effective = computeEffectiveBrandPrivacy(privacy, { type, failClosed }, {});
      assert.deepEqual(effective, {
        ...privacy, vpnEnforced: true, blockWebRtc: true,
        blockPrivateNetwork: true, geoEnabled: false, geoUseNetwork: false,
      });
      assert.equal(hasValidGeoSpoof(effective), true);
    }
  }
});

function defaultWirePrivacy() {
  const wire = { ...DEFAULT_BRAND_PRIVACY, refererMode: 0 };
  delete wire.letterboxingMode;
  return wire;
}

test("Brand overrides serialize only valid context IDs in stable compact order", () => {
  const a = { userContextId: 31, settings: { screenWakeLock: 1 } };
  const b = { userContextId: "6", settings: { videoWakeLock: false } };
  const invalid = [0, -1, 2.2, undefined, true, "abc", 2 ** 32].map(userContextId => ({ userContextId }));
  const wire = defaultWirePrivacy();
  const expected = JSON.stringify({
    6: { ...wire, videoWakeLock: false },
    31: { ...wire, screenWakeLock: true },
  });
  assert.equal(serializeBrandPrivacyOverrides([a, ...invalid, b]), expected);
  assert.equal(serializeBrandPrivacyOverrides([b, a]), expected);
  assert.equal(serializeBrandPrivacyOverrides([]), "{}");
  assert.equal(serializeBrandPrivacyOverrides([a, { userContextId: 31, settings: { geoEnabled: true } }]),
    JSON.stringify({ 31: { ...wire, geoEnabled: true, screenWakeLock: false } }));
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

test("Brand override serialization preserves spoof numbers and cleared coordinates", () => {
  const json = serializeBrandPrivacyOverrides([
    {
      userContextId: 6,
      settings: {
        geoSpoofEnabled: true, geoSpoofLatitude: " 40.7128 ", geoSpoofLongitude: -74.006,
        geoSpoofAccuracy: "250.5",
      },
    },
    {
      userContextId: 7,
      settings: {
        geoSpoofEnabled: true, geoSpoofLatitude: null, geoSpoofLongitude: "-0",
        geoSpoofAccuracy: null,
      },
    },
  ]);
  assert.equal(json, JSON.stringify({
    6: {
      ...defaultWirePrivacy(), geoSpoofEnabled: true, geoSpoofLatitude: 40.7128,
      geoSpoofLongitude: -74.006, geoSpoofAccuracy: 250.5,
    },
    7: {
      ...defaultWirePrivacy(), geoSpoofEnabled: true, geoSpoofLatitude: null,
      geoSpoofLongitude: 0, geoSpoofAccuracy: 100,
    },
  }));
});

test("coordinate parser accepts decimal, labeled, and hemisphere pairs", () => {
  const expected = { latitude: 40.7128, longitude: -74.006 };
  for (const raw of [
    "40.7128, -74.0060",
    "40.7128; -74.0060",
    "40.7128 -74.0060",
    " (40.7128, -74.0060) ",
    "[40.7128, −74.0060]",
    "lat: 40.7128, lng: -74.0060",
    "longitude=-74.0060, latitude=40.7128",
    "LONG: -74.0060 LAT=40.7128",
    "lat=40.7128; lon=-74.0060",
    "40.7128° N, 74.0060° W",
    "74.0060°W, 40.7128°N",
    "N 40.7128 W 74.0060",
    "w 74.0060; 40.7128° n",
  ]) {
    assert.deepEqual(parseGeoCoordinates(raw), expected, raw);
  }
  assert.deepEqual(parseGeoCoordinates("33.8688 S, 151.2093 E"),
    { latitude: -33.8688, longitude: 151.2093 });
  assert.deepEqual(parseGeoCoordinates("-33.8688 S, 151.2093 E"),
    { latitude: -33.8688, longitude: 151.2093 });
  assert.deepEqual(parseGeoCoordinates("-0, −0"), { latitude: 0, longitude: 0 });
  assert.deepEqual(parseGeoCoordinates("-90, 180"), { latitude: -90, longitude: 180 });
});

test("coordinate parser converts degrees with minutes and seconds", () => {
  for (const [raw, latitude, longitude] of [
    ["40°42'46.1\"N 74°00'21.6\"W", 40 + 42 / 60 + 46.1 / 3600, -74.006],
    ["40° 42.768' N, 74° 0.360' W", 40.7128, -74.006],
    ["35°40'34.3\"N, 139°39'01.1\"E", 35 + 40 / 60 + 34.3 / 3600, 139 + 39 / 60 + 1.1 / 3600],
    ["W 74°0′21.6″, N 40°42′46.1″", 40 + 42 / 60 + 46.1 / 3600, -74.006],
    ["N40d42m46.1s W74d0m21.6s", 40 + 42 / 60 + 46.1 / 3600, -74.006],
    ["40°42’46.1”N, 74°0’21.6”W", 40 + 42 / 60 + 46.1 / 3600, -74.006],
    ["90°0′0″S, 180°0′0″E", -90, 180],
  ]) {
    const actual = parseGeoCoordinates(raw);
    assert.ok(actual, raw);
    assert.ok(Math.abs(actual.latitude - latitude) < 1e-12, raw);
    assert.ok(Math.abs(actual.longitude - longitude) < 1e-12, raw);
  }
});

test("coordinate parser accepts geo URIs and map links, preferring a Google Maps pin", () => {
  const expected = { latitude: 40.7128, longitude: -74.006 };
  for (const raw of [
    "geo:40.7128,-74.0060",
    "geo:40.7128,-74.0060,42;u=35?q=New%20York",
    "https://www.google.com/maps/@40.7128,-74.0060,15z",
    "https://www.google.com/maps/place/NYC/@41,-75,15z/data=!8m2!3d40.7128!4d-74.0060!16sNYC",
    "https://maps.google.com/?q=40.7128,-74.0060",
    "https://maps.google.co.uk/?ll=40.7128,-74.0060",
    "https://www.google.com/maps/search/?api=1&query=40.7128%2C%20-74.0060",
    "https://www.openstreetmap.org/#map=15/40.7128/-74.0060",
    "https://www.openstreetmap.org/?mlat=40.7128&mlon=-74.0060#map=15/41/-75",
    "https://www.bing.com/maps?cp=40.7128~-74.0060",
    "maps.apple.com/?ll=40.7128,-74.0060",
    "/@40.7128,-74.0060,15z",
    "!3d40.7128!4d-74.0060",
    "?q=40.7128,-74.0060",
    "query=40.7128,-74.0060",
    "#map=15/40.7128/-74.0060",
    "cp=40.7128~-74.0060",
  ]) {
    assert.deepEqual(parseGeoCoordinates(raw), expected, raw);
  }
});

test("coordinate parser rejects malformed and out-of-range inputs", () => {
  for (const raw of [
    undefined, null, 40, ["40", "-74"], {}, "", " \t ", "NYC",
    "91, 0", "-91, 0", "0, 181", "0, -181", "NaN, 0", "0, Infinity", "1e999, 0",
    "0x10, 20", "1,2,3", "1,,2", "1-2", "1,2 trailing", "[1,2)", "lat: 20",
    "lat: 1, latitude: 2", "lng: 1, longitude: 2", "lat: -91, lon: 0",
    "40 N, 74 S", "40 E, 74 W", "-40° N, 74° W", "40° S, −74° E",
    "40°60'N, 74°0'W", "40°-1'N, 74°0'W", "40°42'60\"N, 74°0'W",
    "40°42'-1\"N, 74°0'W", "40°42.5'1\"N, 74°0'W", "90°0.001'N, 180°0'E",
    "90°0'N, 180°0.001'E", "40°42'46.1\"N 74°00'21.6\"W extra",
    "geo:0,181", "geo:40,-74junk", "geo:40,-74,invalid",
    "https://example.com/?q=40,-74", "https://maps.google.com/?q=40%2C-74junk",
    "https://www.google.com/maps/@40,-74,15zjunk",
    "https://www.google.com/maps/@40,-74,15z/data=!3d91!4d0",
    "https://www.google.com/maps/data=!3d40!4d-74junk",
    "https://www.openstreetmap.org/#map=15/91/0",
    "https://www.openstreetmap.org/?mlat=40&mlon=NaN",
    "https://www.bing.com/maps?cp=40~-181",
    "https://maps.apple.com/?ll=40",
  ]) {
    assert.equal(parseGeoCoordinates(raw), null, JSON.stringify(raw));
  }
});

test("activity DDL defines visits and downloads", () => {
  assert.match(ACTIVITY_DDL, /CREATE TABLE IF NOT EXISTS visits/);
  assert.match(ACTIVITY_DDL, /CREATE TABLE IF NOT EXISTS downloads/);
  assert.match(ACTIVITY_DDL, /sanitized_url TEXT NOT NULL/);
});

test("activity migration keeps visits, row ordering, downloads, and indexes", async t => {
  const sql = new DatabaseSync(":memory:");
  t.after(() => sql.close());
  sql.exec(ACTIVITY_DDL.replace("id INTEGER PRIMARY KEY", "id TEXT PRIMARY KEY"));
  sql.exec(`
    INSERT INTO visits (rowid, id, brand_id, user_context_id, url_hash, sanitized_url,
                        title, transition_type, restorable, visited_at)
    VALUES (4, NULL, 'brand', 6, 'hash1', 'https://example.org/get', 'GET', 'link', 1, 100),
           (9, 'legacy', 'brand', 6, 'hash2', 'https://example.org/post', 'POST', 'form', 0, 100);
    INSERT INTO downloads (id, brand_id, user_context_id, url_hash, sanitized_url,
                           target_path, state, started_at)
    VALUES ('download', 'brand', 6, 'hash3', 'https://example.org/file', '/tmp/file', 'completed', 101);
  `);
  const connection = {
    async execute(statement, params) {
      const query = sql.prepare(statement);
      const rows = params ? query.all(params) : query.all();
      return rows.map(row => ({ getResultByName: name => row[name] }));
    },
    async tableExists(name) {
      return !!sql.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
    },
    async executeTransaction(operation) {
      sql.exec("BEGIN");
      try {
        await operation();
        sql.exec("COMMIT");
      } catch (error) {
        sql.exec("ROLLBACK");
        throw error;
      }
    },
    async close() {},
  };
  const { BrandActivityStore: activity } = loadService("BrandActivityStore", ["BrandActivityStore"], {
    ACTIVITY_DDL,
    ACTIVITY_MIGRATION_0_TO_1,
    BrandCatalog: { async init() {}, async assertBrandWritable() {} },
    IOUtils: { async makeDirectory() {} },
    PathUtils: { profileDir: "/profile", join: (...parts) => parts.join("/"), parent: () => "/profile/activity" },
    Sqlite: { async openConnection() { return connection; } },
    URL,
  });
  const uuid = "f1a5eb16-31d5-440c-8832-fbcfe83946dc";
  await activity._withDatabase(uuid, () => {});

  assert.equal(sql.prepare("PRAGMA user_version").get().user_version, 1);
  const visits = sql.prepare("SELECT * FROM visits ORDER BY visited_at DESC, id DESC").all();
  assert.deepEqual(visits.map(row => [row.id, row.title, row.transition_type, row.restorable]), [
    [9, "POST", "form", 0],
    [4, "GET", "link", 1],
  ]);
  assert.equal(visits[1].url_hash, "hash1");
  assert.equal(visits[1].user_context_id, 6);
  assert.equal(sql.prepare("SELECT target_path FROM downloads").get().target_path, "/tmp/file");
  const indexes = sql.prepare("PRAGMA index_list(visits)").all().map(row => row.name).sort();
  assert.deepEqual(indexes, ["visits_brand_time_idx", "visits_url_hash_idx"]);

  assert.equal((await activity.searchHistory(uuid, "example", 1))[0].title, "POST");
  assert.equal((await activity.searchHistory(uuid, "example", 1, { restorableOnly: true }))[0].title, "GET");
  const inserted = sql.prepare(`
    INSERT INTO visits (brand_id, user_context_id, url_hash, sanitized_url, visited_at)
    VALUES ('brand', 6, 'next-hash', 'https://example.org/next', 100) RETURNING id
  `).get();
  assert.equal(inserted.id, 10);
  activity._pool.clear();
  await activity._withDatabase(uuid, () => {});
  assert.equal(sql.prepare("SELECT count(*) AS count FROM visits").get().count, 3);
});

test("download ownership is normalized and stamped while downloads are in progress", async () => {
  let view;
  const { BrandActivityStore: activity, resolveDownloadUserContextId: resolve } = loadService(
    "BrandActivityStore", ["BrandActivityStore", "resolveDownloadUserContextId"], {
      Downloads: { async getList() { return { addView(value) { view = value; } }; } },
    },
  );
  await activity._startDownloadObservation();
  const download = {
    stopped: false,
    source: { userContextId: 0, browsingContext: { originAttributes: { userContextId: "17" } } },
  };
  view.onDownloadAdded(download);
  delete download.source.browsingContext;
  assert.equal(download.source.userContextId, 17);
  assert.equal(resolve(download), 17);
  const later = {
    stopped: false,
    source: { userContextId: true, loadInfo: { originAttributes: { userContextId: "18" } } },
  };
  assert.equal(resolve(later), 18);
  view.onDownloadChanged(later);
  assert.equal(later.source.userContextId, 18);
  for (const invalid of [undefined, null, 0, -1, 1.5, "abc", "", true, Infinity, {}]) {
    assert.equal(resolve({ source: { userContextId: invalid } }), null);
  }
  assert.equal(resolve(null), null);
});

test("retirement scrubs closed windows per tab and propagates SessionStore failures", async () => {
  const { BrandRouter } = loadService("BrandRouter", ["BrandRouter"], {
    BrandCatalog: {
      isContextIdRetiredCached: id => id === 6,
      getCachedBrandByContextId: () => null,
    },
  });
  const retired = { userContextId: 6 };
  const survivor = { userContextId: 7 };
  const closed = { closedId: 1, state: { attributes: retired } };
  const survivorCookie = { originAttributes: survivor };
  const closedWindows = [
    {
      closedId: 1,
      tabs: [retired, survivor],
      selected: 2,
      _closedTabs: [closed, { state: survivor }],
      closedTabs: [closed, { state: survivor }],
      cookies: [null, { originAttributes: retired }, survivorCookie],
      closedGroups: [null, {}, { tabs: [closed] }, { tabs: [retired, survivor] }],
    },
    { closedId: 2, tabs: [retired], selected: 1 },
  ];
  const liveWindow = { __SSi: "window" };
  const forgottenWindows = [];
  const SessionStore = {
    getClosedTabDataForWindow: () => [{ closedId: 3, state: retired }],
    forgetClosedTabById() { throw new Error("forget closed tab failed"); },
    getClosedWindowData: () => structuredClone(closedWindows),
    getCurrentState: () => ({ _closedWindows: closedWindows.slice() }),
    forgetClosedWindowById(id) {
      forgottenWindows.push(id);
      closedWindows.splice(closedWindows.findIndex(win => win.closedId === id), 1);
    },
  };
  let saves = 0;
  const SessionSaver = { async run() { saves++; } };
  const { BrandDeletionService: deletion } = loadService(
    "BrandDeletionService", ["BrandDeletionService"], {
      BrandRouter,
      ChromeUtils: { importESModule: () => ({ SessionStore, SessionSaver }) },
      Services: { wm: { getEnumerator: () => [liveWindow] } },
    },
  );
  await assert.rejects(deletion._scrubSessionStoreClosedTabs(6), /forget closed tab failed/);
  SessionStore.forgetClosedTabById = (id, win) => {
    assert.equal(id, 3);
    assert.equal(win, liveWindow);
  };
  await deletion._scrubSessionStoreClosedTabs(6);
  assert.deepEqual(forgottenWindows, [2]);
  assert.deepEqual(closedWindows[0].tabs, [survivor]);
  assert.equal(closedWindows[0].selected, 1);
  assert.deepEqual(closedWindows[0]._closedTabs, [{ state: survivor }]);
  assert.deepEqual(closedWindows[0].closedTabs, [{ state: survivor }]);
  assert.deepEqual(closedWindows[0].cookies, [null, survivorCookie]);
  assert.deepEqual(closedWindows[0].closedGroups, [{ tabs: [survivor] }]);
  assert.equal(saves, 1);
});

test("retirement removes consecutive retired entries from live SessionStore arrays", async () => {
  const { BrandRouter } = loadService("BrandRouter", ["BrandRouter"], {
    BrandCatalog: {
      isContextIdRetiredCached: id => id === 6,
      getCachedBrandByContextId: () => null,
    },
  });
  const retired = { userContextId: 6 };
  const survivor = { userContextId: 7 };
  const liveWindow = { __SSi: "window" };
  const closedTabs = [
    { closedId: 1, state: retired },
    { closedId: 2, state: retired },
    { closedId: 3, state: survivor },
  ];
  const closedWindows = [
    { closedId: 4, tabs: [retired], selected: 1 },
    { closedId: 5, tabs: [retired], selected: 1 },
    { closedId: 6 },
    { closedId: 7, tabs: [survivor], selected: 1 },
  ];
  const SessionStore = {
    getClosedTabDataForWindow: () => closedTabs,
    forgetClosedTabById(id, win) {
      assert.equal(win, liveWindow);
      closedTabs.splice(closedTabs.findIndex(tab => tab.closedId === id), 1);
    },
    getClosedWindowData: () => closedWindows,
    getCurrentState: () => ({ _closedWindows: closedWindows.slice() }),
    forgetClosedWindowById(id) {
      closedWindows.splice(closedWindows.findIndex(win => win.closedId === id), 1);
    },
  };
  let saves = 0;
  const SessionSaver = { async run() { saves++; } };
  const { BrandDeletionService: deletion } = loadService(
    "BrandDeletionService", ["BrandDeletionService"], {
      BrandRouter,
      ChromeUtils: { importESModule: () => ({ SessionStore, SessionSaver }) },
      Services: { wm: { getEnumerator: () => [liveWindow] } },
    },
  );

  await deletion._scrubSessionStoreClosedTabs(6);
  assert.deepEqual(closedTabs, [{ closedId: 3, state: survivor }]);
  assert.deepEqual(closedWindows, [{ closedId: 7, tabs: [survivor], selected: 1 }]);
  assert.equal(saves, 1);
});

test("catalog root migration requires a browser profile, matching brand, and matching root type", () => {
  const profileDir = "/home/me/.mozilla/stratacat/profile";
  const { rebaseBrandFileRoot: rebase } = loadService("BrandCatalog", ["rebaseBrandFileRoot"], {
    PathUtils: { profileDir, join: (...parts) => parts.join("/") },
  });
  const old = "/home/me/.mozilla/brandbrowser/a1b2c3d4.default-esr";
  const suffix = "/brand-files/alpha/upload_root";
  assert.equal(rebase(old + suffix + "/", "alpha", "upload_root"), profileDir + suffix);
  assert.equal(rebase(profileDir + "-old" + suffix, "alpha", "upload_root"), profileDir + suffix);
  assert.equal(rebase(old + suffix, "beta", "upload_root"), old + suffix);
  assert.equal(rebase(old + suffix, "alpha", "download_root"), old + suffix);
  const unrelated = "/mnt/custom" + suffix;
  assert.equal(rebase(unrelated, "alpha", "upload_root"), unrelated);
  assert.equal(rebase(null, "alpha", "upload_root"), null);
});

test("catalog computes override parts within the engine limit", () => {
  const { privacyOverridePartCount: parts } = loadService("BrandCatalog", ["privacyOverridePartCount"]);
  assert.equal(parts({ length: 4096 }), 0);
  assert.equal(parts({ length: 4097 }), 2);
  assert.equal(parts({ length: 4096 * 4096 }), 4096);
  assert.throws(() => parts({ length: 4096 * 4096 + 1 }), /4096-part limit/);
});

test("unchanged privacy refreshes preserve the signed chunk count and skip disk writes", () => {
  const defaults = new Map();
  const user = new Map();
  const read = (key, fallback) => user.get(key) ?? defaults.get(key) ?? fallback;
  let saves = 0;
  const prefs = {
    getDefaultBranch: () => ({ setStringPref: defaults.set.bind(defaults) }),
    getStringPref: read, getIntPref: read, getBoolPref: read,
    setStringPref: user.set.bind(user), setIntPref: user.set.bind(user),
    setBoolPref: user.set.bind(user), clearUserPref: user.delete.bind(user),
    prefIsLocked: () => false, prefHasUserValue: user.has.bind(user),
    savePrefFile() { saves++; },
  };
  const { BrandCatalog } = loadService("BrandCatalog", ["BrandCatalog"], {
    Services: { prefs }, hasValidGeoSpoof,
  });
  const entries = Array.from({ length: 20 }, (_, index) => ({
    userContextId: 6 + index, settings: { geoEnabled: true },
  }));
  const sync = () => BrandCatalog.syncPrivacyOverrides(entries, serializeBrandPrivacyOverrides(entries));
  sync();
  const countPref = "stratacat.privacy.overrideParts";
  const count = read(countPref);
  assert.ok(count > 1);
  sync();
  assert.equal(read(countPref), count);
  assert.equal(saves, 1);

  // A global exposure gate can change independently of the serialized settings.
  prefs.setBoolPref("geo.enabled", false);
  sync();
  assert.equal(read("geo.enabled"), true);
  assert.equal(read(countPref), count);
  assert.equal(saves, 2);

  entries[0].settings.mockBeaconApi = true;
  sync();
  assert.equal(read(countPref), -count);
  sync();
  assert.equal(saves, 3);
  entries.length = 0;
  sync();
  assert.equal(user.has(countPref), false);
  assert.equal(user.has(countPref + ".0"), false);
  sync();
  assert.equal(saves, 4);
});

test("catalog exposes geolocation for a routed Brand with valid spoof coordinates", () => {
  const user = new Map([["geo.enabled", false]]);
  const read = (key, fallback) => user.get(key) ?? fallback;
  const prefs = {
    getDefaultBranch: () => ({ setStringPref() {} }),
    getStringPref: read, getIntPref: read, getBoolPref: read,
    setStringPref: user.set.bind(user), setIntPref: user.set.bind(user),
    setBoolPref: user.set.bind(user), clearUserPref: user.delete.bind(user),
    prefIsLocked: () => false, prefHasUserValue: user.has.bind(user),
    savePrefFile() {},
  };
  const { BrandCatalog } = loadService("BrandCatalog", ["BrandCatalog"], {
    Services: { prefs }, hasValidGeoSpoof,
  });
  const entries = [
    { userContextId: 6, settings: { geoSpoofEnabled: true, geoSpoofLatitude: 40 } },
    { userContextId: 7, settings: computeEffectiveBrandPrivacy({
      geoEnabled: true, geoUseNetwork: true, geoSpoofEnabled: true,
      geoSpoofLatitude: 40.7128, geoSpoofLongitude: -74.006,
    }, { type: "wireguard" }) },
  ];
  const sync = () => BrandCatalog.syncPrivacyOverrides(entries, serializeBrandPrivacyOverrides(entries));
  assert.equal(entries[1].settings.geoEnabled, false);
  sync();
  assert.equal(read("geo.enabled"), true);

  entries[1].settings.geoSpoofLongitude = null;
  sync();
  assert.equal(read("geo.enabled"), false);
  assert.equal(user.has("stratacat.privacy.disabledGate.geoEnabled"), false);
});

test("catalog primes default override prefs beyond 256 parts up to the engine limit", () => {
  const partsPref = "stratacat.privacy.overrideParts";
  const defaults = new Map();
  let parts;
  const { BrandCatalog } = loadService("BrandCatalog", ["BrandCatalog"], {
    Ci: {},
    Services: {
      prefs: {
        getDefaultBranch: () => ({ setStringPref: defaults.set.bind(defaults) }),
        getIntPref: name => name === partsPref ? parts : 0,
        getStringPref: () => "",
      },
      dirsvc: { get: () => ({ append() {}, exists: () => false }) },
    },
  });
  for (const [storedParts, expected] of [[257, 257], [-4096, 4096], [4097, 4096]]) {
    parts = storedParts;
    defaults.clear();
    BrandCatalog.primeRetiredContexts();
    assert.equal(defaults.get("stratacat.privacy.overrides"), "{}");
    assert.equal(defaults.size, expected + 1);
    for (let i = 0; i < expected; i++) {
      assert.equal(defaults.get(`${partsPref}.${i}`), "");
    }
  }
});

test("catalog resolves only supported content-addressed route blob names", () => {
  const { routeBlobName } = loadService("BrandCatalog", ["routeBlobName"]);
  const configId = "a".repeat(64);
  assert.equal(routeBlobName({ type: "wireguard", configId }), configId + ".conf");
  assert.equal(routeBlobName({ type: "openvpn", configId }), configId + ".ovpn");
  assert.equal(routeBlobName({ type: "direct", configId }), null);
  assert.equal(routeBlobName({ type: "openvpn", configId: "../config" }), null);
  assert.equal(routeBlobName(null), null);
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

test("an active fetch protects its tab before planning spends the eviction budget", () => {
  const model = {
    brands: [{ id: "brand", active: false }],
    tabs: [
      { id: "fetching", brandId: "brand", lastActiveAt: 10, activeFetch: true },
      { id: "eligible", brandId: "brand", lastActiveAt: 20, activeFetch: false },
    ],
  };
  const plan = computeEvictionPlan(model, { maxEvictions: 1 });
  assert.deepEqual(plan.protectedTabIds, ["fetching"]);
  assert.deepEqual(plan.reasonsByTabId.fetching, ["active-fetch"]);
  assert.deepEqual(plan.evictBrandIds, []);
  assert.deepEqual(plan.evictTabIds, ["eligible"]);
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
