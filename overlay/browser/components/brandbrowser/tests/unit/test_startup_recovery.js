add_task(async function corruptCatalogDoesNotPreventServiceStartupOrPrefLocks() {
  const catalog = brandModule("BrandCatalog");
  const glue = brandModule("BrandBrowserGlue");
  const [direct] = await catalog.listBrands();
  const routed = await catalog.createBrand({
    name: "Requires VPN",
    route: { type: "wireguard", failClosed: true },
  });
  await catalog.shutdown();
  await IOUtils.write(
    catalog.databasePath,
    new TextEncoder().encode("this is not a sqlite database"),
  );

  const branch = Services.prefs.getDefaultBranch("");
  branch.setBoolPref("media.eme.enabled", true);
  Services.prefs.lockPref("media.eme.enabled");
  registerCleanupFunction(() => {
    Services.prefs.unlockPref("media.eme.enabled");
  });
  Services.prefs.setStringPref("stratacat.privacy.preset", "open");
  Services.prefs.setBoolPref("stratacat.privacy.onboardingCompleted", false);
  const attachment = "stratacat.endpoints.remoteSettingsAttachments";
  const push = "stratacat.endpoints.pushServerUrl";
  Services.prefs.setStringPref(attachment, "https://CDN.example.invalid:443/files");
  Services.prefs.setStringPref(push, "wss://-:0/");
  Services.prefs.setIntPref("network.trr.mode", 3);
  const ready = glue.init();
  Assert.equal(branch.getIntPref("services.settings.poll_interval"), -1);
  Assert.equal(branch.getStringPref("services.settings.server"), "https://remote-settings.stratacat.invalid/v1");
  Assert.equal(glue.getProfileHardeningState().presetId, "airgap");
  Assert.equal(Services.prefs.getStringPref(attachment), "https://cdn.example.invalid/files/");
  Assert.ok(!Services.prefs.prefHasUserValue(push), "Malformed endpoint removed on startup");
  Assert.equal(Services.prefs.getIntPref("network.trr.mode"), 3, "Startup preserves user overrides");
  Assert.equal(branch.getIntPref("network.trr.mode"), 5, "Airgap default takes effect below user.js");
  Assert.ok(branch.getBoolPref("media.eme.enabled"), "Enterprise lock survives synchronous startup");
  glue.applyPrivacyPreset("vault");
  Assert.ok(!Services.prefs.prefHasUserValue("network.trr.mode"));
  Assert.equal(Services.prefs.getIntPref("network.trr.mode"), 5);
  Assert.ok(Services.prefs.prefIsLocked("media.eme.enabled"));
  Assert.ok(branch.getBoolPref("media.eme.enabled"), "Switching preserves the enterprise default");
  await ready;
  registerCleanupFunction(() => glue.shutdown());

  for (const name of [
    "places.history.enabled",
    "stratacat.sidebar.disabled",
    "sidebar.revamp",
    "sidebar.verticalTabs",
    "media.videocontrols.picture-in-picture.enabled",
    "privacy.userContext.enabled",
    "network.proxy.failover_direct",
  ]) {
    Assert.ok(Services.prefs.prefIsLocked(name), `${name} is locked`);
  }
  for (const name of [
    "browser.urlbar.suggest.openpage",
    "browser.urlbar.suggest.bookmark",
    "browser.urlbar.suggest.history",
    "browser.urlbar.suggest.searches",
    "browser.search.suggest.enabled",
  ]) {
    Assert.ok(!Services.prefs.prefIsLocked(name), `${name} remains unlocked`);
  }
  const manager = brandModule("BrandTunnelManager");
  for (const [brand, blocked] of [[direct, false], [routed, true]]) {
    const previous = { nativeProxy: true };
    let canceled = false;
    let result;
    manager.applyFilter({
      loadInfo: { originAttributes: { userContextId: brand.userContextId } },
      cancel() { canceled = true; },
    }, previous, { onProxyFilterResult(proxy) { result = proxy; } });
    Assert.equal(canceled, blocked);
    Assert.equal(result === previous, !blocked);
  }

  const controller = brandModule("BrandWindowController");
  const attach = controller.attach;
  const win = { addEventListener() {} };
  let attachments = 0;
  try {
    controller.attach = async (attachedWindow, backend) => {
      Assert.equal(attachedWindow, win);
      Assert.deepEqual(await backend.listBrands(), []);
      attachments++;
    };
    glue.observe(win, "browser-delayed-startup-finished");
    await glue.onWindowDelayedStartup(win);
    Assert.equal(attachments, 1);
  } finally {
    controller.attach = attach;
  }
});

add_task(function lockedPresetOverridesOnlyUnmanagedOnboarding() {
  const glue = brandModule("BrandBrowserGlue");
  const prefs = Services.prefs;
  const defaults = prefs.getDefaultBranch("");
  const preset = "stratacat.privacy.preset";
  const onboarded = "stratacat.privacy.onboardingCompleted";
  defaults.setStringPref(preset, "daily");
  prefs.lockPref(preset);
  prefs.setBoolPref(onboarded, false);
  try {
    Assert.equal(glue.getProfileHardeningState().presetId, "daily");
    defaults.setBoolPref(onboarded, false);
    prefs.lockPref(onboarded);
    Assert.equal(glue.getProfileHardeningState().presetId, "airgap");
    prefs.unlockPref(onboarded);
    defaults.setBoolPref(onboarded, true);
    prefs.lockPref(onboarded);
    Assert.equal(glue.getProfileHardeningState().presetId, "daily");
  } finally {
    prefs.unlockPref(onboarded);
    prefs.unlockPref(preset);
  }
});
