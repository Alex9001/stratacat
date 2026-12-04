add_task(async function unloaderKeepsEvictingAfterFirstDiscard() {
  const brand = await testBrand("Unloadable");
  await switchToBrand(brand);
  await removeOtherTabs(gBrowser.selectedTab);
  const tabs = [brandTab(brand), brandTab(brand)];
  try {
    for (const [i, tab] of tabs.entries()) {
      const url = "https://example.com/?eviction=" + i;
      const loaded = BrowserTestUtils.browserLoaded(tab.linkedBrowser, false, url);
      BrowserTestUtils.startLoadingURIString(tab.linkedBrowser, url);
      await loaded;
      Object.defineProperty(tab, "lastAccessed", {
        configurable: true,
        value: Date.now() - 7 * 24 * 60 * 60 * 1000 + i,
      });
    }
    const unloader = brandService("BrandTabUnloader");
    await TestUtils.waitForCondition(() => unloader.collectTabSignals()
      .filter(signal => tabs.includes(signal.tab)).every(signal => !signal.activeFetch));
    for (let pass = 0; pass < tabs.length; pass++) {
      const evicted = await unloader.evaluate({ reason: "periodic" });
      is(evicted.length, 1, "One eligible tab is discarded on each pass");
      is(tabs.filter(tab => tab.hasAttribute("pending")).length, pass + 1);
    }
  } finally {
    for (const tab of tabs) {
      gBrowser.removeTab(tab, { skipPermitUnload: true });
    }
  }
});

add_task(async function sameOriginCookiesStayInTheirContainer() {
  const a = await testBrand("Cookie A");
  const b = await testBrand("Cookie B");
  const read = async (brand, value) => {
    const tab = brandTab(brand);
    const url = "https://example.com/";
    const loaded = BrowserTestUtils.browserLoaded(
      tab.linkedBrowser,
      false,
      url,
    );
    BrowserTestUtils.startLoadingURIString(tab.linkedBrowser, url);
    await loaded;
    return SpecialPowers.spawn(tab.linkedBrowser, [value], (marker) => {
      if (marker) {
        content.document.cookie = "brand_probe=" + marker + "; Path=/";
      }
      return content.document.cookie;
    });
  };
  ok((await read(a, "alpha")).includes("brand_probe=alpha"));
  ok(!(await read(b)).includes("brand_probe="));
  ok((await read(b, "beta")).includes("brand_probe=beta"));
  ok((await read(a)).includes("brand_probe=alpha"));
});

add_task(async function closingTheLastVisibleBrandTabKeepsTheWindowAlive() {
  const a = await testBrand("Visible brand");
  const b = await testBrand("Background brand");
  const visibleTab = brandTab(a);
  const backgroundTab = brandTab(b);
  await switchToBrand(a);
  await removeOtherTabs(visibleTab, backgroundTab);
  is(gBrowser.tabs.length, 2, "Only the two test tabs are open");
  is(gBrowser.selectedTab, visibleTab, "Brand A's only tab is selected");
  is(
    backgroundTab.getAttribute("brand-hidden"),
    "true",
    "Brand B's background tab is hidden",
  );

  await BrowserTestUtils.removeTab(visibleTab);
  await TestUtils.waitForCondition(() => {
    const tab = gBrowser.selectedTab;
    return (
      !visibleTab.isConnected &&
      !window.closed &&
      !tab?.closing &&
      tab?.linkedBrowser?.isConnected &&
      !tab.hidden &&
      !tab.hasAttribute("brand-hidden")
    );
  }, "The window has a live, visible selected browser after the close");
  ok(backgroundTab.isConnected, "Brand B's tab remains open");
});
