add_task(async function deletingTheLastTabKeepsTheOnlyWindowAlive() {
  const controller = await awaitBrandController();
  const survivor = controller.activeBrand;
  is(gBrowser.tabs.length, 1, "Only the initial test tab is open");
  const brand = await testBrand("Only brand");
  await switchToBrand(brand);
  const doomed = gBrowser.selectedTab;
  await removeOtherTabs(doomed);
  is(gBrowser.tabs.length, 1, "The brand owns the last tab");
  is(doomed.userContextId, brand.userContextId);
  const normalWindows = Array.from(
    Services.wm.getEnumerator("navigator:browser"),
  ).filter((win) => win.gBrowser && win.toolbar.visible);
  is(normalWindows.length, 1);

  await brandService("BrandDeletionService").deleteBrand(brand.uuid);
  await controller.refreshBrands();
  ok(!window.closed, "Deletion completed in the original window");
  ok(!doomed.isConnected, "The retired brand's tab was closed");
  is(gBrowser.tabs.length, 1, "The replacement is the only tab");
  is(
    gBrowser.selectedTab.userContextId,
    survivor.userContextId,
    "The replacement belongs to the surviving brand",
  );
});

add_task(async function replayTombstoneAndKeepUnrelatedBrand() {
  const a = await testBrand("Pending removal");
  const b = await testBrand("Survivor");
  const catalog = brandService("BrandCatalog");
  const activity = brandService("BrandActivityStore");
  const doomed = brandTab(a);
  const survivor = brandTab(b);
  await activity.recordCommittedNavigation({
    userContextId: a.userContextId,
    url: "https://example.org/",
  });
  const path = PathUtils.join(
    PathUtils.profileDir,
    "activity",
    a.uuid + ".sqlite",
  );
  ok(await IOUtils.exists(path));
  const deletion = brandService("BrandDeletionService");
  const clearData = deletion._clearData;
  const failed = Ci.nsIClearDataService.CLEAR_COOKIES;
  deletion._clearData = async (pattern) => {
    is(pattern.userContextId, a.userContextId);
    return failed;
  };
  try {
    await Assert.rejects(
      deletion.deleteBrand(a.uuid),
      /ClearDataService failed/,
    );
    const pending = await catalog.getRetirementTombstone(a.uuid);
    is(pending.state, "failed");
    is(pending.failedFlags, failed);
    ok(await IOUtils.exists(path), "A failed clear leaves the job retryable");
    await Assert.rejects(
      catalog.updateBrand(a.uuid, { name: "Too late" }),
      /retired/,
    );
  } finally {
    deletion._clearData = clearData;
  }
  await deletion.retryPendingDeletions();
  is(await catalog.getBrand(a.uuid), null);
  is((await catalog.getRetirementTombstone(a.uuid)).state, "deleted");
  ok(!(await IOUtils.exists(path)));
  ok(!doomed.isConnected);
  ok(survivor.isConnected);
  ok(catalog.isContextIdRetiredCached(a.userContextId));
  is((await catalog.getBrand(b.uuid)).uuid, b.uuid);
});

add_task(async function glueLocksIsolationAndUrlbarPrefs() {
  await awaitBrandController();
  ok(
    /\bFirefox\/\d+/.test(navigator.userAgent),
    "User-Agent advertises Firefox for AMO compatibility",
  );
  ok(
    !/BrandBrowser/.test(navigator.userAgent),
    "User-Agent omits custom BrandBrowser token",
  );
  is(
    Services.prefs.getBoolPref("extensions.webapi.enabled"),
    true,
    "AMO WebAPI is enabled",
  );
  ok(
    window.AddonManagerPermissions.isHostPermitted("addons.mozilla.org"),
    "addons.mozilla.org can use mozAddonManager",
  );
  for (const [name, expected] of [
    ["privacy.userContext.enabled", true],
    ["permissions.isolateBy.userContext", true],
    ["signon.autofillForms", false],
    ["network.proxy.failover_direct", false],
    ["network.trr.mode", 5],
    ["media.peerconnection.ice.default_address_only", true],
    ["media.peerconnection.ice.proxy_only_if_behind_proxy", true],
    ["browser.urlbar.suggest.openpage", false],
    ["browser.urlbar.suggest.bookmark", false],
    ["browser.urlbar.suggest.history", false],
    ["browser.urlbar.suggest.topsites", false],
    ["browser.urlbar.suggest.engines", false],
    ["browser.urlbar.suggest.quickactions", false],
    ["browser.urlbar.quicksuggest.enabled", false],
    ["browser.urlbar.quicksuggest.online.enabled", false],
    ["browser.urlbar.trending.featureGate", false],
    ["browser.urlbar.weather.featureGate", false],

    ["browser.ml.enable", false],
    ["browser.ml.chat.enabled", false],
    ["browser.ml.chat.sidebar", false],
    ["browser.ml.chat.page", false],
    ["browser.ml.chat.menu", false],
    ["browser.ml.chat.shortcuts", false],
    ["browser.ml.linkPreview.enabled", false],
    ["browser.smartwindow.enabled", false],
    ["browser.tabs.groups.smart.enabled", false],
    ["browser.tabs.groups.smart.userEnabled", false],
    ["browser.preferences.aiControls", false],
    ["browser.ai.control.default", "blocked"],
    ["browser.ai.control.sidebarChatbot", "blocked"],
    ["browser.ai.control.smartTabGroups", "blocked"],
    ["browser.ai.control.linkPreviewKeyPoints", "blocked"],
    ["browser.ai.control.smartWindow", "blocked"],
    ["browser.ai.control.pdfjsAltText", "blocked"],
    ["browser.ai.control.translations", "blocked"],
    ["extensions.ml.enabled", false],
    ["pdfjs.enableAltText", false],
    ["pdfjs.enableAltTextModelDownload", false],
    ["browser.translations.enable", false],

    ["browser.preferences.experimental.hidden", true],
    ["browser.preferences.moreFromMozilla", false],
    ["nimbus.rollouts.enabled", false],
    ["app.normandy.enabled", false],
    ["app.shield.optoutstudies.enabled", false],
    ["toolkit.telemetry.unified", false],
    ["toolkit.telemetry.enabled", false],
    ["toolkit.telemetry.archive.enabled", false],
    ["datareporting.healthreport.uploadEnabled", false],
    ["datareporting.policy.dataSubmissionEnabled", false],
    ["datareporting.usage.uploadEnabled", false],
    ["browser.ping-centre.telemetry", false],
    ["browser.discovery.enabled", false],
    ["extensions.pocket.enabled", false],
    ["extensions.getAddons.showPane", false],
    ["extensions.htmlaboutaddons.recommendations.enabled", false],
    ["extensions.htmlaboutaddons.local_model_management", false],
    ["browser.shopping.experience2023.enabled", false],
    ["browser.vpn_promo.enabled", false],
    ["sidebar.main.tools", ""],
  ]) {
    ok(Services.prefs.prefIsLocked(name), `${name} is locked`);
    let actual;
    if (typeof expected === "boolean") {
      actual = Services.prefs.getBoolPref(name);
    } else if (typeof expected === "string") {
      actual = Services.prefs.getStringPref(name);
    } else {
      actual = Services.prefs.getIntPref(name);
    }
    is(actual, expected, `${name} has the expected value`);
  }
  ok(
    !Services.prefs.prefIsLocked("signon.rememberSignons"),
    "Users can choose whether Firefox saves passwords",
  );
  ok(document.getElementById("brandbrowser-rail"), "The brand rail is mounted");
  ok(
    document.getElementById("brandbrowser-active-pill"),
    "The active brand pill is mounted",
  );
});

add_task(async function cyberBrandStudioIsRegisteredAsDefaultUnlockedTheme() {
  await awaitBrandController();
  const { AddonManager } = ChromeUtils.importESModule(
    "resource://gre/modules/AddonManager.sys.mjs",
  );
  const addon = await AddonManager.getAddonByID("cyber-brand@cyberbrand.net");
  ok(addon, "CYBER BRAND Studio is installed");
  is(
    addon?.name,
    "CYBER BRAND Studio",
    "The installed theme has the expected name",
  );
  is(addon?.isActive, true, "CYBER BRAND Studio is active");
  const { BuiltInThemeConfig } = ChromeUtils.importESModule(
    "resource:///modules/BuiltInThemeConfig.sys.mjs",
  );
  ok(
    BuiltInThemeConfig.has("cyber-brand@cyberbrand.net"),
    "CYBER BRAND Studio is registered as a built-in theme",
  );
  const themeInfo = BuiltInThemeConfig.get("cyber-brand@cyberbrand.net");
  is(themeInfo.version, "1.0.0", "CYBER BRAND Studio has the expected version");
  is(
    themeInfo.path,
    "resource://builtin-themes/cyberbrand/",
    "CYBER BRAND Studio uses the packaged cyberbrand resources",
  );
  const defaultPrefs = Services.prefs.getDefaultBranch("");
  is(
    defaultPrefs.getStringPref("extensions.activeThemeID"),
    "cyber-brand@cyberbrand.net",
    "CYBER BRAND Studio is the default active theme",
  );
  ok(
    !Services.prefs.prefIsLocked("extensions.activeThemeID"),
    "Users can switch away from CYBER BRAND Studio in about:addons",
  );
});
