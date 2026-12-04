const testBrandUuids = new Set();
const testTabs = new Set();

add_setup(async function setupBrandBrowser() {
  const controller = await awaitBrandController();
  registerCleanupFunction(async () => {
    await controller.refreshBrands();
    const survivingBrand = controller.availableBrands.find(
      (brand) => !testBrandUuids.has(brand.uuid),
    );
    controller.switchBrand(survivingBrand?.uuid ?? null);
    await removeOtherTabs(gBrowser.selectedTab);

    const catalog = brandService("BrandCatalog");
    const deletion = brandService("BrandDeletionService");
    for (const uuid of testBrandUuids) {
      if (await catalog.getBrand(uuid)) {
        await deletion.deleteBrand(uuid);
      }
    }
  });
  await removeOtherTabs(gBrowser.selectedTab);
});

function brandService(name) {
  return ChromeUtils.importESModule(
    "resource:///modules/brandbrowser/" + name + ".sys.mjs",
  )[name];
}

async function awaitBrandController(win = window) {
  const glue = brandService("BrandBrowserGlue");
  await glue.onWindowDelayedStartup(win);
  return glue.getWindowController(win);
}

async function switchToBrand(brand, win = window) {
  const controller = await awaitBrandController(win);
  await controller.refreshBrands();
  ok(controller.switchBrand(brand.uuid), `Switched to ${brand.name}`);
}

async function testBrand(name) {
  const catalog = brandService("BrandCatalog");
  const brand = await catalog.createBrand({ name });
  testBrandUuids.add(brand.uuid);
  return brand;
}

function brandTab(brand, url = "about:blank") {
  const tab = gBrowser.addTab(url, {
    userContextId: brand.userContextId,
    triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
  });
  testTabs.add(tab);
  return tab;
}

async function removeOtherTabs(...keepTabs) {
  // Include tabs the controller opened when switching brands.
  for (const tab of new Set([...testTabs, ...gBrowser.tabs])) {
    if (tab.isConnected && !keepTabs.includes(tab)) {
      await BrowserTestUtils.removeTab(tab);
    }
  }
}
