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
  for (const [name, expected] of [
    ["privacy.userContext.enabled", true],
    ["permissions.isolateBy.userContext", true],
    ["signon.autofillForms", false],
    ["network.proxy.failover_direct", false],
    ["media.peerconnection.ice.default_address_only", true],
    ["media.peerconnection.ice.proxy_only_if_behind_proxy", true],
    ["browser.urlbar.suggest.openpage", false],
    ["browser.urlbar.suggest.bookmark", false],
    ["browser.urlbar.suggest.history", false],
    ["browser.urlbar.suggest.topsites", false],
  ]) {
    ok(Services.prefs.prefIsLocked(name), `${name} is locked`);
    is(Services.prefs.getBoolPref(name), expected);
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
