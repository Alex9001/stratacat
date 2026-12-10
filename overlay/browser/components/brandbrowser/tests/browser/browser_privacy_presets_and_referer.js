/* Any copyright is dedicated to the Public Domain.
   http://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

let glue;
add_setup(function preserveProfilePreset() {
  glue = useTestPrivacyPresets();
});

add_task(function test_custom_endpoints_in_airgap() {
  const key = "remoteSettingsServer";
  const original = glue.getProfileHardeningState().endpoints[key];
  const attachments = "stratacat.endpoints.remoteSettingsAttachments";
  const originalAttachments = glue.getProfileHardeningState().endpoints.remoteSettingsAttachments;
  registerCleanupFunction(() => glue.saveEndpointOverrides({
    [key]: original, remoteSettingsAttachments: originalAttachments,
  }));
  const defaults = Services.prefs.getDefaultBranch("");
  const endpoint = "https://lists.example.invalid/v1";
  glue.applyPrivacyPreset("airgap");
  glue.saveEndpointOverrides({ [key]: endpoint, remoteSettingsAttachments: "https://CDN.example.invalid/files" });
  for (const id of ["daily", "airgap", "daily"]) {
    glue.applyPrivacyPreset(id);
    is(defaults.getStringPref("services.settings.server"),
      id === "airgap" ? "https://remote-settings.stratacat.invalid/v1" : endpoint, id);
    is(glue.getProfileHardeningState().endpoints[key], endpoint, "Saved endpoint survives");
    is(Services.prefs.getStringPref(attachments), "https://cdn.example.invalid/files/", "Attachment override survives");
    is(Services.prefs.getBoolPref("stratacat.remoteSettings.enabled"), id !== "airgap", "Attachment gate follows tier");
  }
  Assert.throws(() => glue.saveEndpointOverrides({ [key]: "", pushServerUrl: "http://push.invalid" }),
    /scheme/, "Invalid sibling leaves the whole edit unapplied");
  is(glue.getProfileHardeningState().endpoints[key], endpoint, "Valid sibling preserved");
  glue.saveEndpointOverrides({ [key]: "" });
  is(defaults.getStringPref("services.settings.server"), "https://firefox.settings.services.mozilla.com/v1");
});

add_task(function test_doh_endpoint_save_replaces_only_its_user_overrides() {
  const prefs = Services.prefs;
  const uri = "network.trr.uri";
  const mode = "network.trr.mode";
  const unrelated = "media.eme.enabled";
  const original = glue.getProfileHardeningState().endpoints.dohUri;
  glue.applyPrivacyPreset("daily");
  glue.saveEndpointOverrides({ dohUri: "https://old.example.invalid/dns-query" });
  prefs.setStringPref(uri, "https://inline.example.invalid/dns-query");
  prefs.setIntPref(mode, 2);
  prefs.setBoolPref(unrelated, true);
  const observed = [];
  const observer = () => observed.push(prefs.getStringPref(uri));
  const target = "https://new.example.invalid/dns-query";
  prefs.addObserver(uri, observer);
  try {
    glue.saveEndpointOverrides({ dohUri: target });
    ok(observed.length > 0 && observed.every(value => value === target),
      "URI observers see the saved endpoint immediately");
    is(prefs.getIntPref(mode), 3, "The custom endpoint selects TRR-only mode");
    ok(!prefs.prefHasUserValue(uri) && !prefs.prefHasUserValue(mode), "Both DoH overrides cleared");
    ok(prefs.getBoolPref(unrelated), "The unrelated user preference survives");
  } finally {
    prefs.removeObserver(uri, observer);
    glue.saveEndpointOverrides({ dohUri: original });
  }
});

add_task(function test_downgrade_closes_services_before_changing_urls() {
  glue.applyPrivacyPreset("open");
  const prefs = Services.prefs;
  const url = "dom.push.serverURL";
  prefs.setStringPref(url, "wss://custom.example.invalid/");
  const observations = [];
  const observeURL = () => observations.push([
    prefs.getBoolPref("dom.push.enabled"), prefs.getBoolPref("dom.push.connection.enabled"),
    prefs.getBoolPref("network.connectivity-service.enabled"), prefs.getIntPref("network.trr.mode"),
  ]);
  prefs.setIntPref("network.trr.mode", 3);
  prefs.addObserver(url, observeURL);
  try {
    glue.applyPrivacyPreset("airgap");
    ok(observations.length > 0, "Downgrade changed the push URL");
    for (const gates of observations) {
      Assert.deepEqual(gates, [false, false, false, 5], "URL observers see disabled services");
    }
    ok(!prefs.prefHasUserValue(url), "Switch cleared the user URL");
    is(prefs.getStringPref(url), "", "Airgap masks the URL");
    for (const key of ["media.eme.enabled", "browser.safebrowsing.downloads.remote.enabled", "extensions.update.enabled"]) {
      prefs.setBoolPref(key, true);
    }
    glue.applyPrivacyPreset("airgap");
    for (const key of ["media.eme.enabled", "browser.safebrowsing.downloads.remote.enabled", "extensions.update.enabled"]) {
      ok(!prefs.getBoolPref(key) && !prefs.prefHasUserValue(key), "Reapplying clears " + key);
    }
  } finally {
    prefs.removeObserver(url, observeURL);
  }
});

add_task(async function test_settings_switcher_and_editors() {
  const brand = await testBrand("Settings controls");
  await switchToBrand(brand);
  glue.applyPrivacyPreset("airgap");
  const geckoPrefs = ["XOriginPolicy", "XOriginTrimmingPolicy", "spoofSource"].map(
    key => "network.http.referer." + key
  );
  const restore = snapshotUserPrefs("stratacat.referer.defaultMode", "stratacat.referer.defaultCustomOrigin",
    ...geckoPrefs);
  Services.prefs.setIntPref("stratacat.referer.defaultMode", 0);
  Services.prefs.setIntPref(geckoPrefs[0], 0);
  Services.prefs.setIntPref(geckoPrefs[1], 0);
  Services.prefs.setBoolPref(geckoPrefs[2], false);
  const url = "about:preferences#privacy";
  const tab = brandTab(brand, url);
  gBrowser.selectedTab = tab;
  await BrowserTestUtils.browserLoaded(tab.linkedBrowser, false, url);
  const original = glue.getProfileHardeningState().endpoints.geoNetworkUrl;
  try {
    await SpecialPowers.spawn(tab.linkedBrowser, [geckoPrefs], async names => {
      const doc = content.document;
      await ContentTaskUtils.waitForCondition(() =>
        doc.querySelector("#brandbrowser-privacy-card fieldset:enabled"), "Brand controls are ready");
      const card = doc.querySelector("#brandbrowser-profile-hardening");
      const muted = card.querySelector('[data-l10n-id="brand-settings-airgap-muted"]');
      muted.closest("details").open = true;
      for (const id of ["vault", "daily", "open", "airgap"]) {
        card.querySelector(`button[data-preset="${id}"]`).click();
        for (const button of card.querySelectorAll("button[data-preset]")) {
          const active = button.dataset.preset === id;
          is(button.getAttribute("aria-pressed"), String(active), button.dataset.preset + " after clicking " + id);
          is(button.querySelector("small").hidden, !active, "Only the active badge is visible");
        }
        is(muted.hidden, id !== "airgap", "Endpoint notice follows " + id);
      }
      is(card.querySelector("select[name=refererMode]").value, "default", "Profile mode zero uses default");
      for (const [i, name] of names.entries()) {
        const select = card.querySelector(`select[name="${name}"]`);
        select.closest("details").open = true;
        is(select.value, "0", name + " reads the saved value");
        select.value = i === 2 ? "1" : "2";
        select.dispatchEvent(new content.Event("change", { bubbles: true }));
      }
      const input = card.querySelector("input[name=geoNetworkUrl]");
      input.closest("details").open = true;
      input.value = "javascript:bad";
      input.form.requestSubmit();
      is(input.form.querySelector('[role="status"]').getAttribute("data-l10n-id"),
        "brand-settings-invalid-endpoint", "Invalid endpoint has local feedback");
      input.value = "https://Geo.Example.invalid/api";
      input.form.requestSubmit();
      is(input.value, "https://geo.example.invalid/api", "Saved endpoint is normalized");
      input.form.querySelector('button[type="button"]').click();
      is(input.value, "", "Endpoint reset removes the override");
      for (const section of [card, doc.querySelector("#brandbrowser-privacy-card")]) {
        if (section !== card) {
          await ContentTaskUtils.waitForCondition(() => !section.querySelector("fieldset").disabled,
            "Profile refresh finished");
        }
        const mode = section.querySelector("select[name=refererMode]");
        mode.value = "custom-origin";
        mode.dispatchEvent(new content.Event("change", { bubbles: true }));
        const origin = mode.form.querySelector("input[name=refererCustomOrigin]");
        origin.value = "https://Example.invalid:443/";
        mode.form.requestSubmit();
        if (section === card) {
          const status = mode.form.querySelector('[role="status"]');
          origin.value = "https://-";
          mode.form.requestSubmit();
          ok(!status.hidden, "Invalid Referer is reported");
          origin.value = "HTTPS://EXAMPLE.invalid:443";
          mode.form.requestSubmit();
          ok(status.hidden, "Resubmitting the saved origin clears the error");
          is(origin.value, "https://example.invalid/", "Unchanged origin is canonicalized");
        }
      }
      await ContentTaskUtils.waitForCondition(() =>
        doc.querySelector("#brandbrowser-privacy-card fieldset:enabled") &&
        doc.querySelector("#brandbrowser-privacy-card input[name=refererCustomOrigin]").value === "https://example.invalid/",
        "Brand origin saved and refreshed");
    });
    is(glue.getProfileHardeningState().presetId, "airgap");
    is(Services.prefs.getIntPref("stratacat.referer.defaultMode"), 6);
    is(Services.prefs.getStringPref("stratacat.referer.defaultCustomOrigin"), "https://example.invalid/");
    is(Services.prefs.getIntPref(geckoPrefs[0]), 2, "Gecko cross-origin policy saved");
    is(Services.prefs.getIntPref(geckoPrefs[1]), 2, "Gecko cross-origin trimming saved");
    ok(Services.prefs.getBoolPref(geckoPrefs[2]), "Gecko source spoofing saved");
    const privacy = await brandService("BrandCatalog").getBrandPrivacy(brand.uuid);
    is(privacy.refererMode, "custom-origin");
    is(privacy.refererCustomOrigin, "https://example.invalid/");
  } finally {
    glue.saveEndpointOverrides({ geoNetworkUrl: original });
    restore();
    await BrowserTestUtils.removeTab(tab);
  }
});

add_task(async function test_profile_and_brand_referer_headers() {
  const { HttpServer } = ChromeUtils.importESModule("resource://testing-common/httpd.sys.mjs");
  const server = new HttpServer();
  server.registerPathHandler("/source", (_request, response) => {
    response.setHeader("Content-Type", "text/html", false);
    response.write("<!doctype html><title>Referer source</title>");
  });
  server.registerPathHandler("/echo", (request, response) => {
    response.setHeader("Access-Control-Allow-Origin", "*", false);
    response.setHeader("Cache-Control", "no-store", false);
    response.write(request.hasHeader("Referer") ? request.getHeader("Referer") : "");
  });
  server.start(-1);
  registerCleanupFunction(() => new Promise(resolve => server.stop(resolve)));
  const port = server.identity.primaryPort;
  server.identity.add("http", "127.0.0.1", port);
  const source = "http://localhost:" + port;
  const target = "http://127.0.0.1:" + port;
  const custom = "http://custom.example/";
  const catalog = brandService("BrandCatalog");
  const brand = await testBrand("Referer header policy");
  await switchToBrand(brand);
  const page = source + "/source";
  const tab = brandTab(brand, page);
  await BrowserTestUtils.browserLoaded(tab.linkedBrowser, false, page);
  async function echo(base, method = "GET", referrerPolicy = "unsafe-url") {
    return SpecialPowers.spawn(tab.linkedBrowser, [base, method, referrerPolicy], async (url, verb, policy) => {
      const response = await content.fetch(url + "/echo", { method: verb, referrerPolicy: policy });
      return response.text();
    });
  }
  await SpecialPowers.pushPrefEnv({ set: [
    ["stratacat.referer.defaultMode", 4],
    ["network.http.referer.XOriginPolicy", 0],
    ["network.http.referer.XOriginTrimmingPolicy", 0],
    ["network.http.referer.spoofSource", false],
  ] });
  try {
    is(await echo(source), "", "Inherit observes profile strip");
    for (const [refererMode, expected] of [
      ["default", page], ["strict-trim", source + "/"], ["same-origin", ""],
      ["strip", ""], ["spoof-target-origin", target + "/"], ["custom-origin", custom],
    ]) {
      await catalog.setBrandPrivacy(brand.uuid, { refererMode, refererCustomOrigin: custom });
      // The stock policy may trim cross-origin URLs before a Brand sees them.
      if (refererMode === "default") {
        is(await echo(source), expected, "Brand default overrides profile strip");
      } else {
        is(await echo(target), expected, refererMode + " on a cross-origin GET");
      }
      if (refererMode === "custom-origin" || refererMode === "spoof-target-origin") {
        is(await echo(target, "POST"), "", "Cross-origin POST suppresses spoofing");
        is(await echo(source, "GET", "no-referrer"), "", "Stock suppression takes precedence");
      }
    }
  } finally {
    await SpecialPowers.popPrefEnv();
    await BrowserTestUtils.removeTab(tab);
  }
});
