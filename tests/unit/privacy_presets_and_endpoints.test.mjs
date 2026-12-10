import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import {
  ENDPOINT_KEYS, normalizeEndpoint, normalizeRefererOrigin,
} from "../../overlay/browser/components/brandbrowser/core/BrandEndpointPolicy.mjs";
import { IMMUTABLE_LOCKS } from "../../overlay/browser/components/brandbrowser/core/BrandInvariantLocks.mjs";
import {
  PRESET_IDS, PRESET_MANAGED_KEYS, materializePresetPrefs,
} from "../../overlay/browser/components/brandbrowser/core/BrandPrivacyPresets.mjs";
import {
  computeEffectiveBrandPrivacy, normalizeBrandPrivacy, serializeBrandPrivacyOverrides,
} from "../../overlay/browser/components/brandbrowser/core/BrandSchema.mjs";

const saved = Object.freeze(Object.fromEntries(ENDPOINT_KEYS.map(key => [
  key, (key === "pushServerUrl" ? "wss" : "https") + "://services.example/" + key,
])));
const airgap = materializePresetPrefs("airgap");
const prefs = Object.fromEntries(PRESET_IDS.map(id => [id, materializePresetPrefs(id, saved)]));

for (const from of PRESET_IDS) {
  for (const to of PRESET_IDS) {
    test(from + " to " + to + " installs the complete target", () => {
      const branch = { ...prefs[from] };
      Object.assign(branch, materializePresetPrefs(to, saved, { previous: from }));
      assert.deepEqual(branch, prefs[to]);
      assert.deepEqual(Object.keys(branch).sort(), [...PRESET_MANAGED_KEYS].sort());
      Object.assign(branch, materializePresetPrefs(to, saved));
      assert.deepEqual(branch, prefs[to]);
    });
  }
}

test("Airgap masks stored endpoints and Daily recovers them", () => {
  assert.deepEqual(prefs.airgap, airgap);
  assert.equal(airgap["services.settings.server"], "https://remote-settings.stratacat.invalid/v1");
  assert.equal(airgap["services.settings.poll_interval"], -1);
  assert.equal(airgap["stratacat.remoteSettings.enabled"], false);
  assert.equal(airgap["stratacat.remoteSettings.allowedCollections"], "");
  assert.throws(() => materializePresetPrefs("unknown"));
  assert.equal(materializePresetPrefs("open", { remoteSettingsServer: "data:,bad" })["services.settings.server"],
    materializePresetPrefs("open")["services.settings.server"]);
});

test("all ten saved endpoints are gated by the target tier", () => {
  const bindings = [
    ["remoteSettingsServer", "services.settings.server", ["vault", "daily", "open"]],
    ["geoNetworkUrl", "geo.provider.network.url", ["daily", "open"]],
    ["pushServerUrl", "dom.push.serverURL", ["open"]],
    ["captivePortalUrl", "captivedetect.canonicalURL", ["open"]],
    ["connectivityIpv4Url", "network.connectivity-service.IPv4.url", ["open"]],
    ["connectivityIpv6Url", "network.connectivity-service.IPv6.url", ["open"]],
    ["dohUri", "network.trr.uri", ["vault", "daily", "open"]],
    ["addonUpdateUrl", "extensions.update.url", ["daily", "open"]],
    ["addonGetUrl", "extensions.getAddons.get.url", ["daily", "open"]],
  ];
  assert.deepEqual(["remoteSettingsAttachments", ...bindings.map(([key]) => key)].sort(), [...ENDPOINT_KEYS].sort());
  for (const id of PRESET_IDS) {
    for (const [key, pref, enabled] of bindings) {
      assert.equal(prefs[id][pref], enabled.includes(id) ? saved[key] : airgap[pref], id + " " + pref);
    }
    assert.equal(prefs[id]["extensions.update.background.url"], prefs[id]["extensions.update.url"]);
    assert.equal(prefs[id]["network.trr.mode"], id === "airgap" ? 5 : 3);
    assert.equal(materializePresetPrefs(id)["network.trr.mode"], 5);
    // Utils reads the attachment override directly under this gate.
    assert.equal(prefs[id]["stratacat.remoteSettings.enabled"], id !== "airgap");
    assert.ok(!Object.hasOwn(prefs[id], "stratacat.endpoints.remoteSettingsAttachments"));
  }
  assert.equal(normalizeEndpoint("remoteSettingsAttachments", saved.remoteSettingsAttachments),
    "https://services.example/remoteSettingsAttachments/");
});

test("tiers open only their designated services and collections", () => {
  const vault = "monitor/changes,security-state/onecrl,security-state/intermediates,security-state/cert-revocations,security-state/ct-logs,blocklists/addons-bloomfilters,blocklists/addons,blocklists/gfx,main/public-suffix-list,main/query-stripping,main/hijack-blocklists,main/tracking-protection-lists,main/anti-tracking-url-decoration,main/url-classifier-skip-urls";
  const daily = vault + ",main/cookie-banner-rules-list,main/password-recipes,main/password-rules,main/devtools-devices,main/devtools-compatibility-browsers,main/moz-essential-domain-fallbacks,main/url-parser-default-unknown-schemes-interventions,main/websites-with-shared-credential-backends,main/language-dictionaries,main/fingerprinting-protection-overrides,main/webcompat-interventions";
  assert.deepEqual(PRESET_IDS.map(id => prefs[id]["stratacat.remoteSettings.allowedCollections"]),
    ["", vault, daily, "*"]);
  for (const id of PRESET_IDS) {
    for (const key of ["media.eme.enabled", "media.gmp-provider.enabled", "dom.push.enabled",
      "dom.push.connection.enabled", "network.captive-portal-service.enabled",
      "network.connectivity-service.enabled", "browser.safebrowsing.downloads.remote.enabled"]) {
      assert.equal(prefs[id][key], id === "open", id + " " + key);
    }
    assert.equal(prefs[id]["dom.webgpu.enabled"], ["daily", "open"].includes(id));
    assert.equal(prefs[id]["browser.safebrowsing.phishing.enabled"], id !== "airgap");
  }
});

test("packaged Airgap defaults and enterprise invariant locks agree with runtime", () => {
  const defaults = {};
  const read = path => readFileSync(new URL(path, import.meta.url), "utf8");
  runInNewContext(read("../../overlay/browser/branding/stratacat/pref/firefox-branding.js"), {
    pref(key, value) { defaults[key] = value; },
  });
  const { Preferences } = JSON.parse(read("../../config/policies.json")).policies;
  const allowed = key => key === "security.OCSP.enabled" || [
    "browser.", "datareporting.policy.", "dom.", "extensions.", "geo.", "layout.", "media.",
    "network.", "pdfjs.", "places.", "privacy.userContext.", "sidebar.", "signon.", "webgl.",
  ].some(prefix => key.startsWith(prefix));
  for (const key of Object.keys(Preferences)) {
    assert.ok(allowed(key), key);
  }
  for (const [key, value] of Object.entries(IMMUTABLE_LOCKS)) {
    assert.ok(!PRESET_MANAGED_KEYS.includes(key), key);
    if (allowed(key)) {
      assert.deepEqual(Preferences[key], { Value: value, Status: "locked" }, key);
    } else {
      assert.equal(defaults[key], value, key);
    }
  }
  for (const [key, value] of Object.entries(airgap)) {
    assert.equal(defaults[key], value, key);
    assert.notEqual(Preferences[key]?.Status, "locked", key);
  }
});

test("endpoint schemes, credential boundaries and control characters", () => {
  for (const key of ENDPOINT_KEYS) {
    const scheme = key === "pushServerUrl" ? "wss" : "https";
    assert.equal(normalizeEndpoint(key, ""), "");
    const suffix = key === "remoteSettingsAttachments" ? "/" : "";
    assert.equal(normalizeEndpoint(key, scheme + "://EXAMPLE.org:443/a"), scheme + "://example.org/a" + suffix);
    for (const invalid of [null, 17, {}, " ", "javascript:1", "data:,x", "file:///x", "ftp://host",
      scheme + ":host", scheme + ":////host", scheme + "://@host", scheme + "://u:p@host",
      scheme + "://host:99999", scheme + "://host/a#b", scheme + "://a\\b", scheme + "://host/%0a"]) {
      assert.throws(() => normalizeEndpoint(key, invalid), { name: "TypeError" });
    }
    for (const c of [0, 1, 9, 10, 13, 31, 32, 127, 160, 0x2028]) {
      assert.throws(() => normalizeEndpoint(key, scheme + "://ho" + String.fromCharCode(c) + "st"));
    }
    if (["captivePortalUrl", "connectivityIpv4Url", "connectivityIpv6Url"].includes(key)) {
      assert.equal(normalizeEndpoint(key, "http://host/check"), "http://host/check");
    } else {
      assert.throws(() => normalizeEndpoint(key, "http://host/check"));
    }
  }
  assert.throws(() => normalizeEndpoint("pushServerUrl", "https://host"));
  assert.throws(() => normalizeEndpoint("__proto__", ""));
});

test("service addresses and Referer origins reject empty host identities and port zero", () => {
  for (const authority of [".", "_", "-", "._-", "example.org:0", "[::1]:000"]) {
    assert.throws(() => normalizeRefererOrigin("https://" + authority + "/"), TypeError);
    for (const key of ENDPOINT_KEYS) {
      const scheme = key === "pushServerUrl" ? "wss" : "https";
      assert.throws(() => normalizeEndpoint(key, scheme + "://" + authority + "/"), TypeError);
    }
  }
});

test("Referer accepts canonical HTTP origins up to 256 ASCII bytes", () => {
  assert.equal(normalizeRefererOrigin("HTTPS://EXAMPLE.org:443"), "https://example.org/");
  assert.equal(normalizeRefererOrigin("http://[::1]:123/"), "http://[::1]:123/");
  const longest = "https://" + "a.".repeat(122) + "abc/";
  assert.equal(normalizeRefererOrigin(longest), longest);
  for (const invalid of ["", longest + "a", longest.replace("abc", "abcd"), "https://a/.",
    "https://a/%2e", "https://a/path/..", "https://a?", "https://a#", "https://a\\",
    "https://a/\r\n", "https://a b", "https://u@a", "https://@a", "http://ab'c",
    'http://ab"c', "https://é", "file://host", "javascript://host", "wss://host"]) {
    assert.throws(() => normalizeRefererOrigin(invalid));
  }
});

test("auto-letterboxing survives normalization and an explicit opt-out survives RFP toggles", () => {
  const enabled = normalizeBrandPrivacy({ resistFingerprinting: true });
  assert.equal(enabled.letterboxingMode, "auto");
  assert.equal(enabled.letterboxing, true);
  assert.deepEqual(normalizeBrandPrivacy(enabled), enabled);
  const optedOut = normalizeBrandPrivacy({ resistFingerprinting: true, letterboxing: false });
  assert.equal(optedOut.letterboxingMode, "off");
  assert.equal(optedOut.letterboxing, false);
  const disabled = normalizeBrandPrivacy({ ...optedOut, resistFingerprinting: false });
  assert.equal(normalizeBrandPrivacy({ ...disabled, resistFingerprinting: true }).letterboxing, false);
  assert.equal(normalizeBrandPrivacy({ letterboxingMode: "on" }).letterboxing, false);
});

test("wire modes match BrandOverridesReader and carry an origin only for custom mode", () => {
  const modes = ["inherit", "default", "strict-trim", "same-origin", "strip", "spoof-target-origin", "custom-origin"];
  for (const [index, refererMode] of modes.entries()) {
    const settings = { refererMode, refererCustomOrigin: "https://EXAMPLE.com:443", resistFingerprinting: true };
    const wire = JSON.parse(serializeBrandPrivacyOverrides([{ userContextId: 7, settings }]))["7"];
    assert.equal(wire.refererMode, index);
    assert.equal(wire.refererCustomOrigin, index === 6 ? "https://example.com/" : "");
    assert.equal(wire.letterboxing, true);
    assert.ok(!("letterboxingMode" in wire));
  }
  assert.equal(normalizeBrandPrivacy({ refererMode: "custom-origin", refererCustomOrigin: "data:," }).refererCustomOrigin, "");
});

test("routed Brands require both the route flag and committed downgrade provenance", () => {
  for (const failClosed of [undefined, false, true]) {
    for (const unprotectedMode of [undefined, "none", "direct_kept_data", "kill_switch_disabled"]) {
      const effective = computeEffectiveBrandPrivacy({ geoEnabled: true, geoUseNetwork: true },
        { type: "wireguard", failClosed }, { unprotectedMode });
      assert.equal(effective.vpnEnforced, !(failClosed === false && unprotectedMode === "kill_switch_disabled"));
      assert.ok(effective.blockPrivateNetwork && effective.blockWebRtc);
      assert.ok(!effective.geoEnabled && !effective.geoUseNetwork);
    }
  }
});
