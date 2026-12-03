add_task(async function openerOwnsPopupAfterOperatorSwitch() {
  const a = await testBrand("Opener");
  const b = await testBrand("Selected");
  const opener = brandTab(a);
  gBrowser.selectedTab = brandTab(b);
  const router = brandService("BrandRouter");
  const popup = await router.resolvePopupOwnership({
    openerBrowser: opener.linkedBrowser,
    window,
    freshOperatorAction: true,
  });
  is(popup.userContextId, a.userContextId);
  const fresh = await router.resolveTabOwnership({
    window,
    freshOperatorAction: true,
  });
  is(fresh.userContextId, b.userContextId);
  is((await router.resolvePopupOwnership({ window })).userContextId, 0);
});

add_task(async function contentPopupInheritsItsOpener() {
  await SpecialPowers.pushPrefEnv({
    set: [["dom.disable_open_during_load", false]],
  });
  const brand = await testBrand("Popup owner");
  const tab = brandTab(brand);
  const url = "https://example.com/";
  const loaded = BrowserTestUtils.browserLoaded(tab.linkedBrowser, false, url);
  BrowserTestUtils.startLoadingURIString(tab.linkedBrowser, url);
  await loaded;
  const opened = BrowserTestUtils.waitForNewWindow({ url });
  await SpecialPowers.spawn(tab.linkedBrowser, [url], (target) => {
    content.open(target, "_blank", "popup,width=420,height=320");
  });
  const popup = await opened;
  try {
    is(
      popup.gBrowser.selectedBrowser.browsingContext.originAttributes
        .userContextId,
      brand.userContextId,
    );
  } finally {
    await BrowserTestUtils.closeWindow(popup);
  }
});
