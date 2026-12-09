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

  await glue.init();
  registerCleanupFunction(() => glue.shutdown());

  for (const name of [
    "places.history.enabled",
    "brandbrowser.sidebar.disabled",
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
