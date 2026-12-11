const DARK_MODE_DATA = "Stratacat:DarkMode";
const DARK_MODE_PREF = "stratacat.darkMode.defaultConfig";

add_task(async function darkRulesSurviveReopenAndStayWithinTheirBrand() {
  const catalog = brandModule("BrandCatalog");
  const first = await catalog.createBrand({ name: "Dark rules first" });
  const second = await catalog.createBrand({ name: "Dark rules second" });
  const site = "same.example";
  const defaultConfig = await catalog.setBrandDarkDefault(first.uuid, { mode: "native" });
  const firstRule = await catalog.setBrandDarkSite(
    first.uuid,
    "https://SAME.example:8443/path?query",
    { mode: "dynamic", brightness: 85 },
  );
  const secondRule = await catalog.setBrandDarkSite(second.uuid, site, { mode: "off" });
  Assert.equal(await catalog.getBrandDarkDefault(second.uuid), null);
  await Assert.rejects(
    catalog.setBrandDarkSite(second.uuid, "about:config", { mode: "native" }),
    /Invalid dark-mode site/,
  );

  await catalog.shutdown();
  await catalog.init();
  Assert.deepEqual(await catalog.getBrandDarkDefault(first.uuid), defaultConfig);
  Assert.deepEqual(await catalog.getBrandDarkSite(first.uuid, site), firstRule);
  Assert.deepEqual(await catalog.getBrandDarkSite(second.uuid, site), secondRule);
  const [entry] = await catalog.listBrandDarkSites(first.uuid);
  Assert.equal(entry.siteKey, site);
  Assert.deepEqual(entry.config, firstRule);
  Assert.greater(entry.updatedAt, 0);

  const updated = await catalog.setBrandDarkSite(first.uuid, site, { mode: "filter" });
  Assert.equal(updated.mode, "filter");
  Assert.equal((await catalog.listBrandDarkSites(first.uuid)).length, 1);
  await catalog.deleteBrandDarkSite(first.uuid, site);
  Assert.equal(await catalog.getBrandDarkSite(first.uuid, site), null);
  Assert.deepEqual(await catalog.getBrandDarkSite(second.uuid, site), secondRule);
  await catalog.setBrandDarkDefault(first.uuid, null);
  Assert.equal(await catalog.getBrandDarkDefault(first.uuid), null);
  await catalog.clearBrandDarkSites(second.uuid);
  Assert.deepEqual(await catalog.listBrandDarkSites(second.uuid), []);
});

add_task(async function retirementEvictsRulesAndCascadesDeletion() {
  const catalog = brandModule("BrandCatalog");
  const brand = await catalog.createBrand({ name: "Retire dark rules" });
  const site = "retire.example";
  await catalog.setBrandDarkDefault(brand.uuid, { mode: "native" });
  await catalog.setBrandDarkSite(brand.uuid, site, { mode: "filter" });
  await catalog.writeRetirementTombstone(brand);
  const rules = await catalog.getAllDarkRulesForSync();
  Assert.ok(!rules.brandDefaults.has(brand.userContextId));
  Assert.ok(!rules.siteRules.has(brand.userContextId));
  const tombstone = await catalog.claimRetirementTombstone(brand.uuid);
  Assert.ok(!JSON.stringify(tombstone).includes(site));
  await Assert.rejects(
    catalog.setBrandDarkSite(brand.uuid, site, { mode: "off" }),
    /retired/,
  );
  await Assert.rejects(catalog.clearBrandDarkSites(brand.uuid), /retired/);

  // Both rows still exist until the Brand is deleted.
  Assert.equal((await catalog.getBrandDarkDefault(brand.uuid)).mode, "native");
  Assert.equal((await catalog.getBrandDarkSite(brand.uuid, site)).mode, "filter");
  await catalog.finalizeBrandRemoval(brand.uuid);
  Assert.equal(await catalog.getBrandDarkDefault(brand.uuid), null);
  Assert.deepEqual(await catalog.listBrandDarkSites(brand.uuid), []);
});

add_task(async function vpnDowngradeWipesSiteRulesAndPreservesBrandDefault() {
  const catalog = brandModule("BrandCatalog");
  const deletion = brandModule("BrandDeletionService");
  const activity = brandModule("BrandActivityStore");
  registerCleanupFunction(() => activity.shutdown());
  const service = brandModule("BrandDarkModeService");
  const brand = await catalog.createBrand({ name: "VPN with dark sites", route: { type: "wireguard" } });
  const site = "vpn-only.example";
  await catalog.setBrandDarkDefault(brand.uuid, { mode: "native" });
  await catalog.setBrandDarkSite(brand.uuid, site, { mode: "filter" });
  await service.init();
  const sharedData = Services.cpmm.sharedData;
  const before = sharedData.get(DARK_MODE_DATA);
  const clearData = deletion._clearData;
  const started = Promise.withResolvers();
  const clearResult = Promise.withResolvers();
  deletion._clearData = () => {
    started.resolve();
    return clearResult.promise;
  };
  try {
    const downgrade = catalog.wipeBrandDataAndChangeRoute(brand.uuid, { type: "direct" }, {
      expectedRevision: brand.vpnProvenance.policyRevision,
    });
    await Promise.race([started.promise, downgrade]);
    const queuedEdit = Assert.rejects(
      catalog.setBrandDarkSite(brand.userContextId, "queued-vpn-only.example", { mode: "native" }),
      /Brand data was wiped/,
    );
    clearResult.resolve(0);
    const [downgraded] = await Promise.all([downgrade, queuedEdit]);
    Assert.equal(downgraded.route.type, "direct");
    Assert.deepEqual(await catalog.listBrandDarkSites(brand.uuid), []);
    Assert.equal(service.getEffectiveConfig(brand.userContextId, site).source, "brand");
    const after = sharedData.get(DARK_MODE_DATA);
    Assert.notEqual(after.salt, before.salt);
    Assert.equal(Object.keys(after.siteRules).length, 0);
  } finally {
    clearResult.resolve(0);
    deletion._clearData = clearData;
    service.uninit();
  }
});

add_task(async function serviceResolvesAndPublishesSaltedRules() {
  const catalog = brandModule("BrandCatalog");
  const service = brandModule("BrandDarkModeService");
  const sharedData = Services.cpmm.sharedData;
  const brand = await catalog.createBrand({ name: "Sync dark sites" });
  const retiring = await catalog.createBrand({ name: "Evict synced dark sites" });
  const site = "secret.example";
  const target = { userContextId: brand.userContextId, brandUuid: brand.uuid, siteKey: site };
  try {
    await service.init();
    service.setProfileDefault({ mode: "native" });
    Assert.equal(service.getEffectiveConfig(brand.userContextId, site).source, "profile");
    await service.setBrandDefault(brand.uuid, { mode: "dynamic" });
    Assert.equal(service.getEffectiveConfig(brand.userContextId, site).source, "brand");
    await service.setSiteConfig({ ...target, config: { mode: "off" } });
    await service.setSiteConfig({
      userContextId: retiring.userContextId,
      brandUuid: retiring.uuid,
      siteKey: site,
      config: { mode: "filter" },
    });
    Assert.equal(service.getEffectiveConfig(brand.userContextId, site).source, "site");
    Assert.equal(service.getEffectiveConfig(brand.userContextId, site).config.mode, "off");

    const before = sharedData.get(DARK_MODE_DATA);
    Assert.ok(/^[0-9a-f]{32}$/.test(before.salt), "salt should be 32 hex chars");
    Assert.ok(before.hasAnyActiveRule);
    Assert.ok(!JSON.stringify(before).includes(site));
    const hashKey = (salt, contextId) => {
      const bytes = new TextEncoder().encode(`${salt}\0${contextId}\0${site}`);
      const hash = Cc["@mozilla.org/security/hash;1"].createInstance(Ci.nsICryptoHash);
      hash.initWithString("sha256");
      hash.update(bytes, bytes.length);
      return Array.from(hash.finish(false).slice(0, 16), char =>
        char.charCodeAt(0).toString(16).padStart(2, "0")
      ).join("");
    };
    const oldKey = hashKey(before.salt, brand.userContextId);
    Assert.equal(before.siteRules[oldKey].mode, "off");
    Assert.equal(before.siteRules[hashKey(before.salt, retiring.userContextId)].mode, "filter");

    const privateTarget = { ...target, isPrivate: true };
    Assert.equal(service.getEffectiveConfig(brand.userContextId, site, privateTarget).source, "brand");
    await service.setSiteConfig({ ...privateTarget, config: { mode: "filter" } });
    Assert.equal(service.getEffectiveConfig(brand.userContextId, site, privateTarget).config.mode, "filter");
    Assert.equal((await catalog.getBrandDarkSite(brand.uuid, site)).mode, "off");
    Assert.equal(sharedData.get(DARK_MODE_DATA).siteRules[oldKey].mode, "off");
    Services.obs.notifyObservers(null, "last-pb-context-exited");
    Assert.equal(service.getEffectiveConfig(brand.userContextId, site, privateTarget).source, "brand");

    await catalog.writeRetirementTombstone(retiring);
    const after = sharedData.get(DARK_MODE_DATA);
    Assert.notEqual(after.salt, before.salt);
    Assert.greater(after.revision, before.revision);
    Assert.ok(!(oldKey in after.siteRules));
    Assert.equal(after.siteRules[hashKey(after.salt, brand.userContextId)].mode, "off");
    Assert.equal(Object.keys(after.siteRules).length, 1);
    Assert.equal(service.getEffectiveConfig(retiring.userContextId, site).config.mode, "off");
    await service.refreshFromCatalog();
  } finally {
    service.uninit();
    Services.prefs.clearUserPref(DARK_MODE_PREF);
  }
});

add_task(async function siteToggleRestoresActiveModeAndHonorsInheritedDefaults() {
  const catalog = brandModule("BrandCatalog");
  const service = brandModule("BrandDarkModeService");
  const brand = await catalog.createBrand({ name: "Toggle dark sites" });
  const site = "toggle.example";
  const browser = {
    currentURI: Services.io.newURI("https://" + site),
    browsingContext: { originAttributes: { userContextId: brand.userContextId } },
  };
  try {
    await service.init();
    await service.setBrandDefault(brand.uuid, { mode: "filter" });
    Assert.equal((await service.toggleSiteForBrowser(browser)).config.mode, "off");
    Assert.equal((await catalog.getBrandDarkSite(brand.uuid, site)).mode, "off");
    const enabled = await service.toggleSiteForBrowser(browser);
    Assert.equal(enabled.config.mode, "filter");
    Assert.equal(enabled.config.autoSkipDark, false);
    await service.setBrandDefault(brand.uuid, { mode: "off" });
    Assert.equal((await service.toggleSiteForBrowser(browser)).config.mode, "off");
    Assert.equal(await catalog.getBrandDarkSite(brand.uuid, site), null);
  } finally {
    service.uninit();
  }
});

add_task(async function catalogWriteSharesRefreshAndNewWriteInvalidatesSnapshot() {
  const catalog = brandModule("BrandCatalog");
  const service = brandModule("BrandDarkModeService");
  const brand = await catalog.createBrand({ name: "Dark rule refresh" });
  const getRules = catalog.getAllDarkRulesForSync;
  const snapshotReady = Promise.withResolvers();
  const releaseSnapshot = Promise.withResolvers();
  let reads = 0;
  let holdNextSnapshot = false;
  try {
    await service.init();
    catalog.getAllDarkRulesForSync = async function () {
      reads++;
      const snapshot = await getRules.call(this);
      if (holdNextSnapshot) {
        holdNextSnapshot = false;
        snapshotReady.resolve();
        await releaseSnapshot.promise;
      }
      return snapshot;
    };

    await service.setBrandDefault(brand.uuid, { mode: "native" });
    Assert.equal(reads, 1, "The observer and the write share a catalog read");

    holdNextSnapshot = true;
    const refresh = service.refreshFromCatalog();
    await Promise.race([snapshotReady.promise, refresh]);
    await catalog.setBrandDarkDefault(brand.uuid, { mode: "filter" });
    releaseSnapshot.resolve();
    await refresh;
    Assert.equal(reads, 3, "A newer catalog write invalidates the in-flight snapshot");
    Assert.equal(service.getEffectiveConfig(brand.userContextId, null).config.mode, "filter");
  } finally {
    releaseSnapshot.resolve();
    catalog.getAllDarkRulesForSync = getRules;
    service.uninit();
  }
});

add_task(function documentChannelSkipsMissingLoadInfoAndResponseStatus() {
  const service = brandModule("BrandDarkModeService");
  const response = "http-on-examine-response";
  service._observeDocumentChannel({ loadInfo: null }, response);
  service._observeDocumentChannel({
    loadInfo: {
      externalContentPolicyType: Ci.nsIContentPolicy.TYPE_IMAGE,
      get targetBrowsingContext() {
        Assert.ok(false, "Only document channels should read targetBrowsingContext");
      },
    },
  }, response);

  const bc = { id: 101, embedderElement: {} };
  bc.top = bc;
  service._observeDocumentChannel({
    status: Cr.NS_OK,
    loadInfo: {
      externalContentPolicyType: Ci.nsIContentPolicy.TYPE_DOCUMENT,
      targetBrowsingContext: bc,
    },
    get responseStatus() {
      throw Components.Exception("Response unavailable", Cr.NS_ERROR_NOT_AVAILABLE);
    },
  }, response);
  Assert.ok(!service._navigations.has(bc.id));
});

add_task(function colorSchemeOverridesPreserveDevToolsRDM() {
  const service = brandModule("BrandDarkModeService");
  const bc = { id: 101, inRDMPane: true, prefersColorSchemeOverride: "none" };
  try {
    service._setColorScheme(bc, true);
    Assert.equal(bc.prefersColorSchemeOverride, "none");
    Assert.ok(!service._ownedOverrides.has(bc.id));

    bc.inRDMPane = false;
    service._setColorScheme(bc, true);
    Assert.equal(bc.prefersColorSchemeOverride, "dark");
    Assert.ok(service._ownedOverrides.has(bc.id));
    service._setColorScheme(bc, false);
    Assert.equal(bc.prefersColorSchemeOverride, "none");
    Assert.ok(!service._ownedOverrides.has(bc.id));

    service._setColorScheme(bc, true);
    bc.inRDMPane = true;
    bc.prefersColorSchemeOverride = "light";
    service._setColorScheme(bc, false);
    Assert.equal(bc.prefersColorSchemeOverride, "light");

    bc.inRDMPane = false;
    service._setColorScheme(bc, false);
    Assert.ok(!service._ownedOverrides.has(bc.id));
    service._setColorScheme(bc, true);
    Assert.equal(bc.prefersColorSchemeOverride, "light");
    Assert.ok(!service._ownedOverrides.has(bc.id));
  } finally {
    service._ownedOverrides.delete(bc.id);
  }
});

add_task(async function previewAndPrivacyChangesUpdatePaintAndScheme() {
  const catalog = brandModule("BrandCatalog");
  const service = brandModule("BrandDarkModeService");
  const { uuid, userContextId } = await catalog.createBrand({ name: "Preview dark sites" });
  await catalog.setBrandPrivacy(uuid, { resistFingerprinting: true, allowDynamicTheme: false });
  await catalog.setBrandDarkDefault(uuid, { mode: "off" });
  const siteKey = "preview.example";
  const bc = {
    id: 101,
    originAttributes: { userContextId },
    prefersColorSchemeOverride: "none",
    stealthDarkConfig: "",
  };
  const browser = { browsingContext: bc, currentURI: Services.io.newURI("https://" + siteKey) };
  const otherBrowser = {
    browsingContext: { ...bc, id: 102 },
    currentURI: Services.io.newURI("https://other.example"),
  };
  const appearance = "layout.css.prefers-color-scheme.content-override";
  const originalAppearance = Services.prefs.prefHasUserValue(appearance) ? Services.prefs.getIntPref(appearance) : null;
  Services.prefs.setIntPref(appearance, 1);
  const browsers = service._browsers;
  try {
    await service.init();
    service._browsers = () => [browser, otherBrowser];
    Assert.ok(service.getEffectiveConfigForBrowser(browser).rfpMasksColorScheme);

    const config = service.previewSiteConfig({ browser, siteKey, config: { mode: "dynamic", brightness: 80 } });
    const shared = Services.cpmm.sharedData.get(DARK_MODE_DATA);
    Assert.deepEqual(shared.activeTabs[bc.id].config, config);
    Assert.equal(config.brightness, 80);
    Assert.equal(bc.stealthDarkConfig, "v1:1,1,14171f,e8edf5,80,100,0,0,92," + shared.revision);
    Assert.equal(bc.prefersColorSchemeOverride, "none");
    Assert.equal(otherBrowser.browsingContext.stealthDarkConfig, "");
    Assert.ok(service.getEffectiveConfigForBrowser(browser).rfpMasksColorScheme);
    Assert.equal(await catalog.getBrandDarkSite(uuid, siteKey), null);

    await catalog.setBrandPrivacy(uuid, { allowDynamicTheme: true });
    Assert.equal(bc.prefersColorSchemeOverride, "dark", "Dynamic preview can request native colors outside RFP");
    await catalog.setBrandPrivacy(uuid, { allowDynamicTheme: false });
    Assert.equal(bc.prefersColorSchemeOverride, "none", "Re-enabling masking releases the override");
    service.previewSiteConfig({ browser, siteKey, config: { mode: "native" } });
    Assert.equal(bc.prefersColorSchemeOverride, "dark");
    Assert.equal(bc.stealthDarkConfig, "");
    service.previewSiteConfig({ browser, siteKey, config: { mode: "filter" } });
    Assert.equal(bc.prefersColorSchemeOverride, "none");
    Assert.ok(bc.stealthDarkConfig.startsWith("v1:2,"));
    await service.resetSiteConfig({ userContextId, siteKey });
    Assert.equal(bc.stealthDarkConfig, "");
    Assert.ok(service.getEffectiveConfigForBrowser(browser).rfpMasksColorScheme);
  } finally {
    if (originalAppearance === null) {
      Services.prefs.clearUserPref(appearance);
    } else {
      Services.prefs.setIntPref(appearance, originalAppearance);
    }
    service._browsers = browsers;
    service._setColorScheme(bc, false);
    service.uninit();
  }
});
