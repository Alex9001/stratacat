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
    ["brandbrowser.sidebar.disabled", true],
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
  await BrowserTestUtils.waitForCondition(
    () => document.getElementById("brandbrowser-stylesheet")?.sheet,
    "The Brand Browser stylesheet is loaded",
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
  const tabsOnBottomPref = "brandbrowser.tabsOnBottom";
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

add_task(async function cyberBrandStudioIsRegisteredAsDefaultUnlockedTheme() {
  await awaitBrandController();
  const { AddonManager } = ChromeUtils.importESModule(
    "resource://gre/modules/AddonManager.sys.mjs",
  );
  const glue = brandService("BrandBrowserGlue");
  const addon = await AddonManager.getAddonByID("cyber-brand@cyberbrand.net");
  ok(addon, "CYBER BRAND Studio is installed");
  is(
    addon?.name,
    "CYBER BRAND Studio",
    "The installed theme has the expected name",
  );
  // Mochitest's harness calls Tester.setupDefaultTheme() right before running
  // tests, which activates default-theme@mozilla.org after startup. Verify
  // startup applied CYBER BRAND Studio once, then exercise _ensureDefaultTheme()
  // directly and confirm live tint toggling across theme switches.
  is(
    Services.prefs.getBoolPref("brandbrowser.defaultThemeApplied", false),
    true,
    "BrandBrowserGlue activated CYBER BRAND Studio on startup",
  );
  const previousThemeId = Services.prefs.getStringPref(
    "extensions.activeThemeID",
    "default-theme@mozilla.org",
  );
  try {
    Services.prefs.clearUserPref("brandbrowser.defaultThemeApplied");
    await glue._ensureDefaultTheme();
    is(addon.isActive, true, "CYBER BRAND Studio activates from default theme");
    is(
      addon.version,
      "1.1.0",
      "The active CYBER BRAND Studio add-on is version 1.1.0",
    );
    is(
      Services.prefs.getBoolPref("brandbrowser.defaultThemeApplied", false),
      true,
      "brandbrowser.defaultThemeApplied is recorded after activation",
    );
    await BrowserTestUtils.waitForCondition(
      () => document.documentElement.hasAttribute("brandbrowser-tint-chrome"),
      "CYBER BRAND Studio enables dynamic brand chrome tinting",
    );
    const { LightweightThemeManager } = ChromeUtils.importESModule(
      "resource://gre/modules/LightweightThemeManager.sys.mjs",
    );
    const sameColor = (actual, expected) => {
      if (!actual) {
        return false;
      }
      const a = InspectorUtils.colorToRGBA(actual);
      const b = InspectorUtils.colorToRGBA(expected);
      return Boolean(a && b && a.r === b.r && a.g === b.g && a.b === b.b && a.a === b.a);
    };
    await BrowserTestUtils.waitForCondition(() => {
      const themeData = LightweightThemeManager.themeData;
      return (
        themeData?.theme?.version === "1.1.0" &&
        themeData?.darkTheme?.version === "1.1.0" &&
        sameColor(themeData?.theme?.accentcolor, "#f3f2f7") &&
        sameColor(themeData?.darkTheme?.accentcolor, "#111015")
      );
    }, "CYBER BRAND Studio 1.1.0 loads obsidian and pearl frames");
    const themeData = LightweightThemeManager.themeData;
    is(themeData.theme.version, "1.1.0", "Loaded light theme data is version 1.1.0");
    is(themeData.darkTheme.version, "1.1.0", "Loaded dark theme data is version 1.1.0");
    ok(
      sameColor(themeData.theme.accentcolor, "#f3f2f7"),
      `The light frame is pearl #f3f2f7 rather than the stale 1.0.0 neon theme (got ${themeData.theme.accentcolor})`,
    );
    ok(
      sameColor(themeData.darkTheme.accentcolor, "#111015"),
      `The dark frame is obsidian #111015 rather than the stale 1.0.0 neon theme (got ${themeData.darkTheme.accentcolor})`,
    );
    ok(
      document.documentElement.hasAttribute("brandbrowser-tint-chrome"),
      "CYBER BRAND Studio enables dynamic brand chrome tinting",
    );

    const alpenglow = await AddonManager.getAddonByID(
      "firefox-alpenglow@mozilla.org",
    );
    if (alpenglow) {
      await alpenglow.enable();
      await BrowserTestUtils.waitForCondition(
        () => !document.documentElement.hasAttribute("brandbrowser-tint-chrome"),
        "Non-adaptive themes disable dynamic brand chrome tinting",
      );
      ok(
        !document.documentElement.hasAttribute("brandbrowser-tint-chrome"),
        "Non-adaptive themes keep their own colors without brand tinting",
      );
      Services.prefs.clearUserPref("brandbrowser.defaultThemeApplied");
      await glue._ensureDefaultTheme();
      is(
        alpenglow.isActive,
        true,
        "_ensureDefaultTheme preserves a user-chosen non-default theme",
      );
    }
  } finally {
    const restoreAddon = await AddonManager.getAddonByID(previousThemeId);
    if (restoreAddon && !restoreAddon.isActive) {
      await restoreAddon.enable();
    }
    Services.prefs.setBoolPref("brandbrowser.defaultThemeApplied", true);
  }
  const { BuiltInThemeConfig } = ChromeUtils.importESModule(
    "resource:///modules/BuiltInThemeConfig.sys.mjs",
  );
  ok(
    BuiltInThemeConfig.has("cyber-brand@cyberbrand.net"),
    "CYBER BRAND Studio is registered as a built-in theme",
  );
  const themeInfo = BuiltInThemeConfig.get("cyber-brand@cyberbrand.net");
  is(themeInfo.version, "1.1.0", "CYBER BRAND Studio has the expected version");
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
