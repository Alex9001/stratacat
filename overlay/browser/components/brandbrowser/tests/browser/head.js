function brandService(name) {
  return ChromeUtils.importESModule(
    "resource:///modules/brandbrowser/" + name + ".sys.mjs",
  )[name];
}
async function testBrand(name) {
  const catalog = brandService("BrandCatalog");
  const brand = await catalog.createBrand({ name });
  registerCleanupFunction(async () => {
    if (await catalog.getBrand(brand.uuid)) {
      await brandService("BrandDeletionService").deleteBrand(brand.uuid);
    }
  });
  return brand;
}
function brandTab(brand, url = "about:blank") {
  return gBrowser.addTab(url, {
    userContextId: brand.userContextId,
    triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
  });
}
