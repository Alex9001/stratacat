function brandModule(name) {
  return ChromeUtils.importESModule(
    "resource:///modules/brandbrowser/" + name + ".sys.mjs",
  )[name];
}

add_setup(async function openCatalog() {
  do_get_profile();
  Services.prefs.setBoolPref("brandbrowser.guard_containers", true);
  Services.prefs.setBoolPref("privacy.userContext.enabled", true);
  const catalog = brandModule("BrandCatalog");
  await catalog.init();
  registerCleanupFunction(() => catalog.shutdown());
});
