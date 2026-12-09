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
    ["places.history.enabled", false],
    ["stratacat.sidebar.disabled", true],
    ["sidebar.revamp", false],
    ["sidebar.verticalTabs", false],
    ["sidebar.visibility", "hide-sidebar"],
    ["media.videocontrols.picture-in-picture.enabled", false],
    ["media.videocontrols.picture-in-picture.video-toggle.enabled", false],
    ["media.videocontrols.picture-in-picture.enable-when-switching-tabs.enabled", false],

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
    ["browser.settings-redesign.promo.dismissed", true],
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
    ["browser.newtabpage.enabled", false],
    ["browser.startup.homepage.abouthome_cache.enabled", false],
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
    !document.getElementById("brandbrowser-active-pill"),
    "The active brand pill is not mounted",
  );
  const stylesheet = document.head.querySelector(
    'link[rel="stylesheet"][href="chrome://browser/content/brandbrowser/brandbrowser.css"]',
  );
  ok(
    stylesheet?.sheet,
    "The Brand Browser stylesheet is linked in the document head and loaded",
  );
  const allTabsButton = document.getElementById("alltabs-button");
  ok(allTabsButton, "The all-tabs button exists in the browser markup");
  is(
    window.getComputedStyle(allTabsButton).display,
    "none",
    "The all-tabs button is hidden",
  );
});

add_task(async function tabsOnBottomOrdersToolbarsAndAvoidsDuplicateWindowControls() {
  await awaitBrandController();
  const tabsOnBottomPref = "stratacat.tabsOnBottom";
  const verticalTabsPref = "sidebar.verticalTabs";
  const root = document.documentElement;
  const toolbox = document.getElementById("navigator-toolbox");
  const menubar = document.getElementById("toolbar-menubar");
  const navBar = document.getElementById("nav-bar");
  const personalToolbar = document.getElementById("PersonalToolbar");
  const tabsToolbar = document.getElementById("TabsToolbar");
  Assert.ok(
    toolbox && menubar && navBar && personalToolbar && tabsToolbar,
    "The navigator toolbox toolbars exist",
  );
  const navButtonBox = navBar.querySelector(
    ":scope > .titlebar-buttonbox-container",
  );
  Assert.ok(navButtonBox, "The nav-bar window controls exist");

  const prefs = [tabsOnBottomPref].map((name) => ({
    name,
    hadUserValue: Services.prefs.prefHasUserValue(name),
    value: Services.prefs.getBoolPref(name, false),
  }));
  const attributes = [
    [root, "customtitlebar"],
    [menubar, "autohide"],
    [menubar, "collapsed"],
  ].map(([element, name]) => ({
    element,
    name,
    hadValue: element.hasAttribute(name),
    value: element.getAttribute(name),
  }));
  const restoreAttribute = ({ element, name, hadValue, value }) => {
    if (hadValue) {
      element.setAttribute(name, value);
    } else {
      element.removeAttribute(name);
    }
  };
  const isMac = Services.appinfo.OS === "Darwin";

  try {
    ok(Services.prefs.prefIsLocked(verticalTabsPref), "sidebar.verticalTabs is locked");
    is(Services.prefs.getBoolPref(verticalTabsPref), false, "sidebar.verticalTabs is false");
    Services.prefs.setBoolPref(tabsOnBottomPref, true);
    root.setAttribute("customtitlebar", "");
    menubar.removeAttribute("collapsed");

    for (const autohide of ["true", "false"]) {
      menubar.setAttribute("autohide", autohide);
      const expectedDisplay =
        autohide === "true" || isMac ? "flex" : "none";
      const layoutMatches = () =>
        window.getComputedStyle(toolbox).display === "flex" &&
        window.getComputedStyle(toolbox).flexDirection === "column" &&
        window.getComputedStyle(menubar).order === "0" &&
        window.getComputedStyle(navBar).order === "1" &&
        window.getComputedStyle(navBar).zIndex === "2" &&
        window.getComputedStyle(personalToolbar).order === "2" &&
        window.getComputedStyle(tabsToolbar).order === "3" &&
        window.getComputedStyle(navButtonBox).display === expectedDisplay;
      await BrowserTestUtils.waitForCondition(
        layoutMatches,
        `tabs-on-bottom layout applies with autohide="${autohide}"`,
      );

      is(
        window.getComputedStyle(toolbox).flexDirection,
        "column",
        `The toolbox is a column with autohide="${autohide}"`,
      );
      for (const [element, order] of [
        [menubar, "0"],
        [navBar, "1"],
        [personalToolbar, "2"],
        [tabsToolbar, "3"],
      ]) {
        is(
          window.getComputedStyle(element).order,
          order,
          `${element.id} has computed order ${order} with autohide="${autohide}"`,
        );
      }
      is(
        window.getComputedStyle(navButtonBox).display,
        expectedDisplay,
        `nav-bar window controls display with autohide="${autohide}"`,
      );
    }
  } finally {
    for (const attribute of attributes) {
      restoreAttribute(attribute);
    }
    for (const pref of prefs) {
      if (pref.hadUserValue) {
        Services.prefs.setBoolPref(pref.name, pref.value);
      } else {
        Services.prefs.clearUserPref(pref.name);
      }
    }
  }
});

add_task(async function stratacatIsRegisteredAsDefaultUnlockedTheme() {
  await awaitBrandController();
  const { AddonManager } = ChromeUtils.importESModule(
    "resource://gre/modules/AddonManager.sys.mjs",
  );
  const glue = brandService("BrandBrowserGlue");
  const legacyId = "cyber-brand@cyberbrand.net";
  const defaultThemeId = "stratacat@cyberfracture.com";
  const { BuiltInThemeConfig } = ChromeUtils.importESModule(
    "resource:///modules/BuiltInThemeConfig.sys.mjs",
  );
  const stratacatTheme = BuiltInThemeConfig.get(defaultThemeId);
  is(stratacatTheme?.version, "1.0.0", "The Stratacat theme version is registered");
  is(
    stratacatTheme?.path,
    "resource://builtin-themes/stratacat/",
    "The Stratacat theme resource path is registered",
  );
  ok(
    !BuiltInThemeConfig.has(legacyId),
    "cyber-brand@cyberbrand.net is not registered in BuiltInThemeConfig",
  );
  const defaultPrefs = Services.prefs.getDefaultBranch("");
  is(
    defaultPrefs.getStringPref("extensions.activeThemeID"),
    defaultThemeId,
    "extensions.activeThemeID defaults to Stratacat",
  );
  ok(
    !Services.prefs.prefIsLocked("extensions.activeThemeID"),
    "extensions.activeThemeID stays unlocked",
  );

  const previousThemeId = Services.prefs.getStringPref(
    "extensions.activeThemeID",
    defaultThemeId,
  );
  const initializedPref = "stratacat.themeInitialized";
  const hadInitializedPref = Services.prefs.prefHasUserValue(initializedPref);
  const previousInitialized = Services.prefs.getBoolPref(initializedPref, false);
  const legacy = await AddonManager.getAddonByID(legacyId);
  try {
    if (legacy) {
      await legacy.enable();
      ok(legacy.isActive, "The legacy theme can be activated before cleanup");
    } else {
      Services.prefs.setCharPref("extensions.activeThemeID", legacyId);
    }
    await glue._ensureDefaultTheme();
    is(
      Services.prefs.getStringPref("extensions.activeThemeID", ""),
      defaultThemeId,
      "_ensureDefaultTheme switches from the legacy theme to Stratacat",
    );
    const after = await AddonManager.getAddonByID(legacyId);
    ok(
      !after || !after.isActive,
      "Theme cleanup removes or deactivates cyber-brand@cyberbrand.net",
    );
    is(
      defaultPrefs.getStringPref("extensions.activeThemeID"),
      defaultThemeId,
      "The default theme remains Stratacat",
    );
    ok(
      !Services.prefs.prefIsLocked("extensions.activeThemeID"),
      "Users can still change extensions.activeThemeID",
    );
    const alpenglowId = "firefox-alpenglow@mozilla.org";
    const alpenglow = await AddonManager.getAddonByID(alpenglowId);
    Assert.ok(alpenglow, "Firefox Alpenglow is available");
    Services.prefs.setBoolPref(initializedPref, true);
    await alpenglow.enable();
    await glue._ensureDefaultTheme();
    ok(
      alpenglow.isActive,
      "_ensureDefaultTheme preserves the chosen theme after initialization",
    );
    is(Services.prefs.getStringPref("extensions.activeThemeID"), alpenglowId);
  } finally {
    if (hadInitializedPref) {
      Services.prefs.setBoolPref(initializedPref, previousInitialized);
    } else {
      Services.prefs.clearUserPref(initializedPref);
    }
    const restoreAddon = await AddonManager.getAddonByID(previousThemeId);
    if (restoreAddon && !restoreAddon.isActive) {
      await restoreAddon.enable();
    } else if (!restoreAddon && previousThemeId) {
      Services.prefs.setCharPref("extensions.activeThemeID", previousThemeId);
    }
  }

  // Verify one-time legacy brandbrowser.* -> stratacat.* pref migration.
  const hadTabsPref = Services.prefs.prefHasUserValue("stratacat.tabsOnBottom");
  const prevTabsVal = Services.prefs.getBoolPref("stratacat.tabsOnBottom", true);
  const hadUnloaderPref = Services.prefs.prefHasUserValue("stratacat.unloader.interval_ms");
  const prevUnloaderVal = Services.prefs.getIntPref("stratacat.unloader.interval_ms", 60000);
  try {
    Services.prefs.clearUserPref("stratacat.tabsOnBottom");
    Services.prefs.setBoolPref("brandbrowser.tabsOnBottom", false);
    Services.prefs.setIntPref("stratacat.unloader.interval_ms", 42000);
    Services.prefs.setIntPref("brandbrowser.unloader.interval_ms", 99000);
    Services.prefs.setBoolPref("brandbrowser.defaultThemeApplied", true);
    glue._migrateLegacyPrefs();
    is(
      Services.prefs.getBoolPref("stratacat.tabsOnBottom"),
      false,
      "Legacy bool pref migrates to stratacat.*",
    );
    ok(
      !Services.prefs.prefHasUserValue("brandbrowser.tabsOnBottom"),
      "Migrated legacy pref is cleared after copy",
    );
    is(
      Services.prefs.getIntPref("stratacat.unloader.interval_ms"),
      42000,
      "Existing stratacat.* user pref is not overwritten by legacy pref",
    );
    ok(
      !Services.prefs.prefHasUserValue("brandbrowser.defaultThemeApplied"),
      "Obsolete brandbrowser.defaultThemeApplied pref is cleared",
    );
  } finally {
    Services.prefs.clearUserPref("brandbrowser.tabsOnBottom");
    Services.prefs.clearUserPref("brandbrowser.unloader.interval_ms");
    Services.prefs.clearUserPref("brandbrowser.defaultThemeApplied");
    if (hadTabsPref) {
      Services.prefs.setBoolPref("stratacat.tabsOnBottom", prevTabsVal);
    } else {
      Services.prefs.clearUserPref("stratacat.tabsOnBottom");
    }
    if (hadUnloaderPref) {
      Services.prefs.setIntPref("stratacat.unloader.interval_ms", prevUnloaderVal);
    } else {
      Services.prefs.clearUserPref("stratacat.unloader.interval_ms");
    }
  }
});

add_task(async function tabAndDistributionAddonDefaultsAreUnlocked() {
  const defaultPrefs = Services.prefs.getDefaultBranch("");
  is(
    defaultPrefs.getBoolPref("browser.tabs.insertRelatedAfterCurrent"),
    false,
    "Related tabs are not inserted after the current tab by default",
  );
  ok(
    !Services.prefs.prefIsLocked("browser.tabs.insertRelatedAfterCurrent"),
    "Users can change where related tabs are inserted",
  );
  is(
    defaultPrefs.getBoolPref("extensions.installDistroAddons"),
    true,
    "Distribution add-on installation is enabled by default",
  );
  ok(
    !Services.prefs.prefIsLocked("extensions.installDistroAddons"),
    "Distribution add-on installation is unlocked",
  );
});

add_task(async function firefoxHomeDisabledAndNewTabsAreBlank() {
  const controller = await awaitBrandController();
  const userContextId = controller.activeBrand?.userContextId ?? 0;
  const defaultPrefs = Services.prefs.getDefaultBranch("");
  is(
    defaultPrefs.getIntPref("browser.startup.page"),
    1,
    "Startup opens the homepage by default",
  );
  is(
    defaultPrefs.getStringPref("browser.startup.homepage"),
    "chrome://browser/content/blanktab.html",
    "The default homepage is the blank tab document",
  );
  is(
    defaultPrefs.getBoolPref(
      "browser.startup.homepage.abouthome_cache.enabled",
    ),
    false,
    "The about:home startup cache is disabled by default",
  );
  is(
    defaultPrefs.getBoolPref("browser.newtabpage.enabled"),
    false,
    "Firefox Home is disabled by default",
  );
  is(
    Services.prefs.getBoolPref("browser.newtabpage.enabled"),
    false,
    "Firefox Home is effectively disabled",
  );
  is(
    Services.prefs.getBoolPref(
      "browser.startup.homepage.abouthome_cache.enabled",
    ),
    false,
    "The about:home startup cache is effectively disabled",
  );
  ok(
    !Services.prefs.prefIsLocked("browser.startup.page"),
    "Users can restore previous sessions at startup",
  );
  ok(
    !Services.prefs.prefIsLocked("browser.startup.homepage"),
    "Users can choose a custom homepage URL",
  );

  for (const url of ["about:newtab", "about:home", "controller.createTab"]) {
    const tab = url === "controller.createTab"
      ? controller.createTab(controller.active_brand_uuid)
      : BrowserTestUtils.addTab(gBrowser, "about:blank", {
          userContextId,
          skipAnimation: true,
        });
    testTabs.add(tab);
    try {
      if (url === "controller.createTab") {
        if (!(
          !tab.linkedBrowser.webProgress.isLoadingDocument &&
          tab.linkedBrowser.currentURI?.spec === "about:newtab"
        )) {
          await BrowserTestUtils.browserLoaded(tab.linkedBrowser);
        }
      } else {
        const loaded = BrowserTestUtils.browserLoaded(tab.linkedBrowser);
        BrowserTestUtils.startLoadingURIString(tab.linkedBrowser, url);
        await loaded;
      }
      is(
        tab.linkedBrowser.currentURI.spec,
        url === "controller.createTab" ? "about:newtab" : url,
        `${url} keeps the expected current URI`,
      );
      const page = await SpecialPowers.spawn(tab.linkedBrowser, [], () => {
        const activityStreamSelectors = [
          "body.activity-stream",
          "#root",
          "[data-section-id]",
          ".top-sites",
          ".topstories",
          ".ds-card",
          ".customize-menu",
          "script[src='about:home?jscache']",
        ].join(", ");
        const activityStreamMarkup = content.document.querySelector(
          activityStreamSelectors,
        );
        return {
          bodyChildren: content.document.body?.childElementCount ?? -1,
          bodyText: content.document.body?.textContent.trim() ?? "missing body",
          colorScheme: content.document.querySelector(
            "meta[name='color-scheme']",
          )?.content,
          hasActivityStreamMarkup: !!activityStreamMarkup,
          scriptCount: content.document.querySelectorAll("script").length,
        };
      });
      is(
        page.colorScheme,
        "light dark",
        `${url} uses the light/dark blank tab color scheme`,
      );
      is(page.bodyChildren, 0, `${url} has an empty body`);
      is(page.bodyText, "", `${url} has no visible homepage content`);
      is(page.scriptCount, 0, `${url} has no Activity Stream scripts`);
      ok(
        !page.hasActivityStreamMarkup,
        `${url} has no Activity Stream or Firefox Home markup`,
      );
    } finally {
      if (tab.isConnected) {
        await BrowserTestUtils.removeTab(tab, { skipPermitUnload: true });
      }
    }
  }
});
