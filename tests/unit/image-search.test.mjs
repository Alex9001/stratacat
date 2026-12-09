/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import assert from "node:assert/strict";
import test from "node:test";

import {
  BUILTIN_IMAGE_SEARCH_SERVICES,
  BrandImageSearch,
  buildImageSearchUrl,
  normalizeImageSearchConfig,
  validateCustomImageSearchService,
} from "../../overlay/browser/components/brandbrowser/BrandImageSearch.sys.mjs";

const CONFIG_PREF = "stratacat.imageSearch.config";
const [lens] = BUILTIN_IMAGE_SEARCH_SERVICES;
const imageUrl = "https://example.com/photo.png?size=2&caption=café#preview";

function mockServices(t) {
  const prefs = new Map();
  const principal = {};
  const original = Object.getOwnPropertyDescriptor(globalThis, "Services");
  Object.defineProperty(globalThis, "Services", {
    configurable: true,
    value: {
      prefs: {
        getStringPref: (key, fallback) => prefs.get(key) ?? fallback,
        setStringPref: (key, value) => prefs.set(key, value),
        clearUserPref: key => prefs.delete(key),
      },
      scriptSecurityManager: { getSystemPrincipal: () => principal },
      uuid: { generateUUID: () => "{5e4a89fe-2e39-4d5c-aa9d-4615bf6a94ae}" },
    },
  });
  t.after(() => {
    if (original) {
      Object.defineProperty(globalThis, "Services", original);
    } else {
      delete globalThis.Services;
    }
  });
  return { prefs, principal };
}

test("the six built-in services are available with only Google Lens enabled", () => {
  assert.deepEqual(
    BrandImageSearch.getServices().map(({ id }) => id),
    ["google-lens", "yandex", "tineye", "bing", "saucenao", "iqdb"],
  );
  assert.deepEqual(BrandImageSearch.getEnabledServices(), [lens]);
  assert.deepEqual(normalizeImageSearchConfig("bad JSON"), BUILTIN_IMAGE_SEARCH_SERVICES);
});

test("normalization keeps canonical built-ins and drops invalid custom services", () => {
  const [normalizedLens, ...remaining] = normalizeImageSearchConfig([
    { id: lens.id, name: "Changed", urlTemplate: "javascript:{url}", enabled: false },
    { id: "broken", name: "Broken", urlTemplate: "file:///{url}" },
  ]);
  assert.deepEqual(normalizedLens, { ...lens, enabled: false });
  assert.deepEqual(remaining, BUILTIN_IMAGE_SEARCH_SERVICES.slice(1));
});

test("custom services require a non-empty name and an HTTP(S) template with {url}", () => {
  const name = "Finder";
  const urlTemplate = "http://finder.example/search?src={url}";
  assert.equal(validateCustomImageSearchService({ name, urlTemplate }), true);
  assert.equal(validateCustomImageSearchService({ name: "  ", urlTemplate }), false);
  for (const invalidTemplate of [
    "javascript:alert('{url}')",
    "data:text/html,{url}",
    "file:///{url}",
    "https://finder.example/search",
    "//finder.example/search?src={url}",
    "https://",
  ]) {
    assert.equal(validateCustomImageSearchService({ name, urlTemplate: invalidTemplate }), false);
  }
});

test("search URLs encode the original image URL at every placeholder", () => {
  const encoded = "https%3A%2F%2Fexample.com%2Fphoto.png%3Fsize%3D2%26caption%3Dcaf%C3%A9%23preview";
  assert.equal(buildImageSearchUrl(lens, imageUrl), "https://lens.google.com/uploadbyurl?url=" + encoded);
  assert.equal(
    buildImageSearchUrl({ urlTemplate: "https://finder.example/compare?a={url}&b={url}" }, imageUrl),
    `https://finder.example/compare?a=${encoded}&b=${encoded}`,
  );
});

test("search URL building rejects non-HTTP(S) image and destination URLs", () => {
  for (const url of ["data:image/png;base64,AAAA", "blob:https://example.com/id",
    "file:///photo.png", "javascript:alert(1)", "/photo.png", "https://"]) {
    assert.equal(buildImageSearchUrl(lens, url), null);
  }
  assert.equal(buildImageSearchUrl({ urlTemplate: "javascript:'{url}'" }, imageUrl), null);
});

test("preferences persist service toggles and reset to the built-in defaults", t => {
  const { prefs } = mockServices(t);
  assert.equal(BrandImageSearch.setServiceEnabled("google-lens", false), true);
  assert.deepEqual(BrandImageSearch.getEnabledServices(), []);
  assert.equal(BrandImageSearch.setServiceEnabled("tineye", true), true);
  assert.deepEqual(BrandImageSearch.getEnabledServices().map(({ id }) => id), ["tineye"]);
  assert.equal(BrandImageSearch.setServiceEnabled("unknown", true), false);
  assert.equal(JSON.parse(prefs.get(CONFIG_PREF))[0].enabled, false);
  BrandImageSearch.resetDefaults();
  assert.equal(prefs.has(CONFIG_PREF), false);
  assert.deepEqual(BrandImageSearch.getEnabledServices(), [lens]);
});

test("custom services can be added and removed while built-ins are protected", t => {
  mockServices(t);
  assert.throws(() => BrandImageSearch.addCustomService({
    name: "Invalid",
    urlTemplate: "javascript:alert('{url}')",
  }), TypeError);
  const custom = BrandImageSearch.addCustomService({
    name: "  Finder  ",
    urlTemplate: "  https://finder.example/search?src={url}  ",
  });
  assert.equal(custom.builtin, false);
  assert.equal(custom.name, "Finder");
  assert.equal(custom.urlTemplate, "https://finder.example/search?src={url}");
  assert.deepEqual(BrandImageSearch.getEnabledServices(), [lens, custom]);
  assert.equal(BrandImageSearch.removeCustomService(lens.id), false);
  assert.equal(BrandImageSearch.removeCustomService(custom.id), true);
  assert.equal(BrandImageSearch.removeCustomService(custom.id), false);
  assert.deepEqual(BrandImageSearch.getServices(), BUILTIN_IMAGE_SEARCH_SERVICES);
});

test("search opens a trusted tab in the specified or selected container", t => {
  const { principal } = mockServices(t);
  const calls = [];
  const win = {
    openTrustedLinkIn: (...args) => calls.push(args),
    gBrowser: {
      selectedTab: { userContextId: 11 },
      addTab: (...args) => calls.push(args),
    },
  };
  const url = buildImageSearchUrl(lens, imageUrl);
  assert.equal(BrandImageSearch.searchImage(win, lens, imageUrl, { userContextId: 12 }), true);
  assert.deepEqual(calls.pop(), [url, "tab", { userContextId: 12, triggeringPrincipal: principal }]);

  delete win.openTrustedLinkIn;
  assert.equal(BrandImageSearch.searchImage(win, lens, imageUrl), true);
  assert.deepEqual(calls.pop(), [url, { userContextId: 11, triggeringPrincipal: principal }]);
  assert.equal(BrandImageSearch.searchImage(win, lens, "data:image/png;base64,AAAA"), false);
  assert.deepEqual(calls, []);
});

test("image search eligibility follows enabled services and the selected image URL", t => {
  mockServices(t);
  assert.equal(BrandImageSearch.canSearchImageUrl(imageUrl), true);
  for (const url of ["data:image/png;base64,AAAA", "blob:https://example.com/id", undefined]) {
    assert.equal(BrandImageSearch.canSearchImageUrl(url), false);
  }
  BrandImageSearch.setServiceEnabled(lens.id, false);
  assert.equal(BrandImageSearch.canSearchImageUrl(imageUrl), false);
  const invalid = { enabled: true, urlTemplate: "file:///{url}" };
  assert.equal(BrandImageSearch.canSearchImageUrl(imageUrl, [invalid]), false);
  assert.equal(BrandImageSearch.canSearchImageUrl(imageUrl, [invalid, lens]), true);
});

test("image search eligibility accepts null and serialized service configurations", () => {
  const enabled = JSON.stringify([{ id: lens.id, enabled: true }]);
  const disabled = JSON.stringify([{ id: lens.id, enabled: false }]);
  for (const config of [null, enabled]) {
    assert.equal(BrandImageSearch.canSearchImageUrl(imageUrl, config), true);
    assert.equal(BrandImageSearch.canSearchImageUrl("data:image/png;base64,AAAA", config), false);
    assert.equal(BrandImageSearch.canSearchImageUrl("blob:https://example.com/id", config), false);
  }
  assert.equal(BrandImageSearch.canSearchImageUrl(imageUrl, disabled), false);
});
