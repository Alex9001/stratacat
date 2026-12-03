add_task(async function providerCombinesOnlyOwnedSources() {
  const a = await testBrand("Search A");
  const b = await testBrand("Search B");
  const catalog = brandService("BrandCatalog");
  const activity = brandService("BrandActivityStore");
  for (const [brand, path] of [
    [a, "first"],
    [b, "second"],
  ]) {
    await catalog.saveItem(brand.uuid, {
      title: "Probe bookmark",
      url: "https://example.org/" + path,
    });
    await activity.recordCommittedNavigation({
      userContextId: brand.userContextId,
      url: "https://example.org/" + path + "/probe?access_token=secret",
      title: "Probe visit",
    });
  }
  for (const [brand, slug] of [
    [a, "first"],
    [b, "second"],
  ]) {
    const tab = brandTab(brand);
    const url = "https://example.com/#probe-" + slug;
    const loaded = BrowserTestUtils.browserLoaded(
      tab.linkedBrowser,
      false,
      url,
    );
    BrowserTestUtils.startLoadingURIString(tab.linkedBrowser, url);
    await loaded;
  }
  const provider = brandService("BrandUrlbarProvider");
  const query = {
    searchString: "probe",
    brandUserContextId: a.userContextId,
    maxResults: 10,
  };
  const urls = [];
  await provider.startQuery(query, (_, result) =>
    urls.push(result.payload.url),
  );
  is(urls.length, 3);
  ok(
    urls.includes("https://example.com/#probe-first"),
    "Open tab from the active container",
  );
  ok(urls.every((url) => url.includes("first") && !url.includes("secret")));
  query.searchString = "bookmark";
  const pending = provider.startQuery(query, () =>
    ok(false, "Canceled query emitted a result"),
  );
  provider.cancelQuery(query);
  await pending;
  await activity.clearBrandHistory(a.uuid);
  ok(
    (await activity.searchHistory(b.uuid, "probe")).some((visit) =>
      visit.url.includes("/second/probe"),
    ),
  );
});

add_task(async function gURLBarIntegratesScopedProvider() {
  const { UrlbarTestUtils } = ChromeUtils.importESModule(
    "resource://testing-common/UrlbarTestUtils.sys.mjs",
  );
  UrlbarTestUtils.init(globalThis);
  const a = await testBrand("Urlbar active");
  const b = await testBrand("Urlbar other");
  const tabs = [];
  const loadBrandTab = async (brand, slug) => {
    const tab = brandTab(brand);
    tabs.push(tab);
    const url = `https://example.com/?brandprobe-${slug}`;
    const loaded = BrowserTestUtils.browserLoaded(
      tab.linkedBrowser,
      false,
      url,
    );
    BrowserTestUtils.startLoadingURIString(tab.linkedBrowser, url);
    await loaded;
    return tab;
  };
  const activeTab = await loadBrandTab(a, "active");
  await loadBrandTab(b, "other");
  await brandService("BrandBrowserGlue").init();
  gBrowser.selectedTab = activeTab;

  try {
    await UrlbarTestUtils.promiseAutocompleteResultPopup({
      window,
      value: "brandprobe",
      waitForFocus,
    });
    const results = [];
    for (let i = 0; i < UrlbarTestUtils.getResultCount(window); i++) {
      results.push(await UrlbarTestUtils.getDetailsOfResultAt(window, i));
    }
    ok(results.some(({ result }) =>
      result.providerName === "BrandBrowser" && result.payload.url?.includes("brandprobe-active")
    ), "The gURLBar query includes the active brand tab");
    ok(results.every(({ result }) => !result.payload.url?.includes("brandprobe-other")),
      "Every provider honors the brand boundary");

    for (const value of ["https://example.org/new-address", "fresh search terms"]) {
      await UrlbarTestUtils.promiseAutocompleteResultPopup({ window, value, waitForFocus });
      const { result } = await UrlbarTestUtils.getDetailsOfResultAt(window, 0);
      ok(result.heuristic, "Firefox still supplies a heuristic for " + value);
    }
  } finally {
    await UrlbarTestUtils.promisePopupClose(window);
    for (const tab of tabs) {
      if (tab.isConnected) {
        gBrowser.removeTab(tab, { skipPermitUnload: true });
      }
    }
  }
});
