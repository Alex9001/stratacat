const { CustomizableUITestUtils } = ChromeUtils.importESModule(
  "resource://testing-common/CustomizableUITestUtils.sys.mjs"
);
const { UrlbarTestUtils: bookmarkUrlbarTests } = ChromeUtils.importESModule(
  "resource://testing-common/UrlbarTestUtils.sys.mjs"
);

requestLongerTimeout(3);

async function showBookmarkSidebar(win) {
  await win.SidebarController.show("viewBookmarksSidebar");
  const browser = win.SidebarController.browser;
  await TestUtils.waitForCondition(() =>
    browser.contentDocument?.getElementById("bookmarks-view")?.view
  );
  return browser.contentDocument.getElementById("bookmarks-view");
}

function bookmarkTreeRows(tree) {
  return Array.from({ length: tree.view.rowCount }, (_, i) => tree.view.nodeForTreeIndex(i));
}

async function saveNewBookmark(win) {
  const panel = win.StarUI.panel;
  const shown = BrowserTestUtils.waitForEvent(panel, "popupshown");
  await win.PlacesCommandHook.bookmarkPage();
  await shown;
  const hidden = BrowserTestUtils.waitForEvent(panel, "popuphidden");
  panel.hidePopup();
  await hidden;
  await TestUtils.waitForCondition(async () =>
    (await win.bookmarksForURL(win.gBrowser.currentURI, win.activeBookmarkBrand())).length
  );
}

add_task(async function nativeBookmarksFollowTheSelectedBrand() {
  await SpecialPowers.pushPrefEnv({ set: [
    ["browser.toolbars.bookmarks.visibility", "always"],
    ["browser.bookmarks.editDialog.showForNewBookmarks", true],
  ] });
  const { bookmarks } = ChromeUtils.importESModule(
    "resource://gre/modules/PlacesUtils.sys.mjs"
  ).PlacesUtils;
  const service = brandService("BrandBookmarks");
  const a = await testBrand("Bookmark A");
  const b = await testBrand("Bookmark B");
  const rootA = service.getCachedFolderGuid(a.uuid);
  const rootB = service.getCachedFolderGuid(b.uuid);
  ok(rootA && rootB && rootA !== rootB, "Each Brand starts with its own folder");

  const url = "https://example.com/?brand-bookmark";
  const global = await bookmarks.insert({ url, parentGuid: bookmarks.toolbarGuid });
  registerCleanupFunction(() => bookmarks.remove(global.guid));
  const openURL = async brand => {
    await switchToBrand(brand);
    const browser = gBrowser.selectedBrowser;
    const loaded = BrowserTestUtils.browserLoaded(browser, false, url);
    BrowserTestUtils.startLoadingURIString(browser, url);
    await loaded;
  };
  const toolbarHas = guid => Array.from(
    document.getElementById("PlacesToolbarItems").children
  ).some(node => !node.hidden && node._placesNode?.bookmarkGuid === guid);
  const waitForStar = starred => TestUtils.waitForCondition(() =>
    !BookmarkingUI._pendingUpdate && BookmarkingUI.star.hasAttribute("starred") === starred
  );

  await openURL(a);
  await waitForStar(false);
  const editShown = BrowserTestUtils.waitForEvent(StarUI.panel, "popupshown");
  EventUtils.synthesizeKey("d", { accelKey: true });
  await editShown;
  const editHidden = BrowserTestUtils.waitForEvent(StarUI.panel, "popuphidden");
  await switchToBrand(b);
  await editHidden;
  Assert.deepEqual(await service.listBookmarksForBrand(a.uuid), [],
    "Switching away discards A's unsaved edit");
  Assert.deepEqual(await service.listBookmarksForBrand(b.uuid), [],
    "The new Brand did not receive A's pending edit");

  await openURL(a);
  await saveNewBookmark(window);
  const [itemA] = await service.listBookmarksForBrand(a.uuid);
  is(itemA.url, url, "Star command saved the URL in A");
  await waitForStar(true);
  await TestUtils.waitForCondition(() => toolbarHas(itemA.id));

  await openURL(b);
  await waitForStar(false);
  await TestUtils.waitForCondition(() => !toolbarHas(itemA.id));
  ok(!toolbarHas(global.guid), "The global toolbar bookmark is hidden");
  await saveNewBookmark(window);
  const [itemB] = await service.listBookmarksForBrand(b.uuid);
  isnot(itemA.id, itemB.id, "B created an independent bookmark for the same URL");
  await waitForStar(true);
  await TestUtils.waitForCondition(() => toolbarHas(itemB.id));

  // Removing via the native edit panel must recheck membership even when
  // the same URL is bookmarked in the other Brand and on the global toolbar.
  const shown = BrowserTestUtils.waitForEvent(StarUI.panel, "popupshown");
  await PlacesCommandHook.bookmarkPage();
  await shown;
  const hidden = BrowserTestUtils.waitForEvent(StarUI.panel, "popuphidden");
  StarUI.removeBookmarkButtonCommand();
  await hidden;
  await waitForStar(false);
  ok(await bookmarks.fetch(itemA.id), "Removing from B preserved A");
  ok(await bookmarks.fetch(global.guid), "Removing from B preserved the global bookmark");
  await saveNewBookmark(window);
  const [replacement] = await service.listBookmarksForBrand(b.uuid);

  const privateURL = "https://example.com/?private-brand-bookmark";
  const onlyInA = await bookmarks.insert({ url: privateURL, parentGuid: rootA });
  const privateWin = await BrowserTestUtils.openNewBrowserWindow({ private: true });
  try {
    const browser = privateWin.gBrowser.selectedBrowser;
    const loaded = BrowserTestUtils.browserLoaded(browser, false, privateURL);
    BrowserTestUtils.startLoadingURIString(browser, privateURL);
    await loaded;
    await privateWin.BookmarkingUI.updateStarState();
    is(service.getActiveBrandUuidForWindow(privateWin), null, "Private windows have global scope");
    ok(!privateWin.BookmarkingUI.star.hasAttribute("starred"), "A Brand-only URL is unstarred");
    Assert.deepEqual(await privateWin.bookmarksForURL(privateURL, null), [],
      "Private lookup excludes the Brand bookmark");
    const matches = await privateWin.bookmarksForURL(url, null);
    Assert.deepEqual(matches.map(item => item.guid), [global.guid],
      "Only the global copy of a shared URL is visible");
    await saveNewBookmark(privateWin);
    const [privateGlobal] = await privateWin.bookmarksForURL(privateURL, null);
    ok(privateGlobal && privateGlobal.guid !== onlyInA.guid, "Private star creates a global copy");
    registerCleanupFunction(async () => {
      if (await bookmarks.fetch(privateGlobal.guid)) {
        await bookmarks.remove(privateGlobal.guid);
      }
    });
    await privateWin.BookmarkingUI.updateStarState();
    ok(privateWin.BookmarkingUI.star.hasAttribute("starred"), "The private window stars its global copy");
    const panel = privateWin.StarUI.panel;
    const shownInPrivate = BrowserTestUtils.waitForEvent(panel, "popupshown");
    await privateWin.PlacesCommandHook.bookmarkPage();
    await shownInPrivate;
    const hiddenInPrivate = BrowserTestUtils.waitForEvent(panel, "popuphidden");
    privateWin.StarUI.removeBookmarkButtonCommand();
    await hiddenInPrivate;
    await TestUtils.waitForCondition(() => !privateWin.BookmarkingUI._pendingUpdate &&
      !privateWin.BookmarkingUI.star.hasAttribute("starred"));
    is(await bookmarks.fetch(privateGlobal.guid), null, "Private removal deletes its global copy");
    ok(await bookmarks.fetch(onlyInA.guid), "Private removal preserves the Brand bookmark");
  } finally {
    await BrowserTestUtils.closeWindow(privateWin);
  }

  const catalog = brandService("BrandCatalog");
  await catalog.moveBrand(b.uuid, { beforeUuid: catalog.getCachedBrands()[0].uuid, pinned: true });
  await switchToBrand(a);
  const sidebar = await showBookmarkSidebar(window);
  await TestUtils.waitForCondition(() =>
    bookmarkTreeRows(sidebar).some(node => node.bookmarkGuid === itemA.id)
  );
  is(service.getActiveBrandUuidForWindow(window), a.uuid, "A is active when retirement starts");
  await brandService("BrandDeletionService").deleteBrand(a.uuid);
  await TestUtils.waitForCondition(() => service.getActiveBrandUuidForWindow(window) === b.uuid);
  await TestUtils.waitForCondition(() => toolbarHas(replacement.id) && !toolbarHas(itemA.id));
  await TestUtils.waitForCondition(() =>
    bookmarkTreeRows(sidebar).some(node => node.bookmarkGuid === replacement.id)
  );
  ok(!bookmarkTreeRows(sidebar).some(node => node.bookmarkGuid === itemA.id),
    "Sidebar switched to the survivor without reopening");
  const survivorMatches = await window.bookmarksForURL(gBrowser.currentURI, b.uuid);
  await waitForStar(!!survivorMatches.length);
  Assert.deepEqual([...BookmarkingUI._itemGuids].sort(),
    survivorMatches.map(bookmark => bookmark.guid).sort(), "Star tracks the survivor's own GUIDs");
  window.SidebarController.hide();
  is(await bookmarks.fetch(rootA), null, "Deletion removed A's folder");
  ok(await bookmarks.fetch(rootB), "Deletion preserved B's folder");
  ok(await bookmarks.fetch(replacement.id), "Deletion preserved B's bookmark");
  ok(await bookmarks.fetch(global.guid), "Deletion preserved the global bookmark");
});

add_task(async function removedFolderIsRepairedWithoutAdoptingNamedFolders() {
  const { PlacesUtils } = ChromeUtils.importESModule("resource://gre/modules/PlacesUtils.sys.mjs");
  const { bookmarks } = PlacesUtils;
  const service = brandService("BrandBookmarks");
  const brand = await testBrand("Folder repair");
  const root = service.getCachedFolderGuid(brand.uuid);
  const { parentGuid } = await bookmarks.fetch(root);
  const namesake = await bookmarks.insert({
    parentGuid, type: bookmarks.TYPE_FOLDER, title: brand.name,
  });
  registerCleanupFunction(() => bookmarks.remove(namesake.guid));
  const unrelated = await bookmarks.insert({ parentGuid: namesake.guid, url: "https://example.org/" });
  await bookmarks.remove(root);
  const repaired = await service.ensureBrandFolder(brand.uuid);
  isnot(repaired, namesake.guid, "Repair uses the reserved GUID independently of folder titles");
  const nested = await bookmarks.insert({
    parentGuid: repaired, type: bookmarks.TYPE_FOLDER, title: "Nested",
  });
  const owned = await bookmarks.insert({ parentGuid: nested.guid, url: unrelated.url });
  const filtered = await service.filterBookmarksForBrand([unrelated, owned], brand.uuid);
  Assert.deepEqual(filtered.map(item => item.guid), [owned.guid], "Membership follows the subtree");
  ok(await service.isInsideBrandContainer(parentGuid), "The container itself is private to Brands");
  ok(await service.isInsideBrandContainer(owned.guid), "Nested Brand bookmarks are protected");
  const library = await brandService("BrandCatalog").getBrandLibrary(brand.uuid);
  Assert.deepEqual(library.bookmarks.map(item => item.id), [owned.guid], "Drawer includes the nested bookmark");
  await brandService("BrandDeletionService").deleteBrand(brand.uuid);
  ok(await bookmarks.fetch(unrelated.guid), "The pre-existing namesake and its contents survive deletion");
});

add_task(async function retiringFolderMovedInsideSurvivingBrand() {
  const { bookmarks } = ChromeUtils.importESModule("resource://gre/modules/PlacesUtils.sys.mjs").PlacesUtils;
  const service = brandService("BrandBookmarks");
  const catalog = brandService("BrandCatalog");
  const retiring = await testBrand("Retiring folder");
  const survivor = await testBrand("Repair destination");
  const unrelated = await testBrand("Unrelated folder");
  const root = service.getCachedFolderGuid(retiring.uuid);
  const destination = service.getCachedFolderGuid(survivor.uuid);
  const unaffected = service.getCachedFolderGuid(unrelated.uuid);
  const owned = await bookmarks.insert({ parentGuid: root, url: "https://example.org/retiring" });
  const preserved = await bookmarks.insert({ parentGuid: destination, url: "https://example.org/survivor" });
  await catalog.writeRetirementTombstone(retiring);
  await bookmarks.update({ guid: root, parentGuid: destination, index: bookmarks.DEFAULT_INDEX });
  is(service.getCachedFolderGuid(unrelated.uuid), unaffected, "An unrelated Brand stays available");
  const deletion = brandService("BrandDeletionService").deleteBrand(retiring.uuid);
  const visible = await service.listBookmarksForBrand(survivor.uuid);
  ok(!visible.some(item => item.id === owned.guid), "Repair never exposes the retiring subtree");
  await deletion;
  is(await bookmarks.fetch(root), null, "Deletion removed the moved retiring folder");
  ok(await bookmarks.fetch(preserved.guid), "The destination Brand kept its bookmark");
});

add_task(async function deleteDisplacedRootAfterContainerLoss() {
  const { bookmarks } = ChromeUtils.importESModule("resource://gre/modules/PlacesUtils.sys.mjs").PlacesUtils;
  const { sinon } = ChromeUtils.importESModule("resource://testing-common/Sinon.sys.mjs");
  const catalog = brandService("BrandCatalog");
  const service = brandService("BrandBookmarks");
  const a = await testBrand("Interrupted deletion");
  const root = service.getCachedFolderGuid(a.uuid);
  const owned = await bookmarks.insert({ parentGuid: root, url: "https://example.com/displaced" });
  const container = await bookmarks.insert({
    parentGuid: bookmarks.unfiledGuid, type: bookmarks.TYPE_FOLDER, title: "Recovery fixture",
  });
  await catalog.writeRetirementTombstone(a);
  // Reproduce the on-disk state between sessions. Use a disposable container
  // so other Brands and existing Other Bookmarks never need to be removed.
  const sandbox = sinon.createSandbox();
  try {
    for (const parentGuid of [container.guid, bookmarks.toolbarGuid]) {
      await bookmarks.update({ guid: root, parentGuid, index: bookmarks.DEFAULT_INDEX });
    }
    await bookmarks.remove(container.guid, { preventRemovalOfNonEmptyFolders: true });
    const getContainerGuid = sandbox.stub(catalog, "getMeta")
      .withArgs("bookmarks_container_guid").resolves(container.guid);
    // Model recovery before writable Brands have begun their normal repair.
    // Load every real root mapping so unrelated folders retain their owners.
    sandbox.stub(catalog, "isDeletionPendingCached").returns(true);
    // Places notifications can make the star consult the live service during the moves.
    await service.shutdown();
    await service.init();
    ok(getContainerGuid.called, "Initialization read the test's reserved container GUID");
    is(await bookmarks.fetch(container.guid), null, "The reserved container is absent at deletion");
    ok(service.isManagedItem(owned.guid), "The displaced root still protects its bookmark");
    await service.deleteBrandFolder(a.uuid);
    is(await bookmarks.fetch(root), null, "Removed the displaced retiring root");
    is(await bookmarks.fetch(owned.guid), null, "Removed the retiring bookmark");
    is((await bookmarks.fetch(container.guid)).parentGuid, bookmarks.unfiledGuid,
      "Recreated the missing container at the expected parent");
  } finally {
    await service.shutdown();
    sandbox.restore();
    await service.init();
    if (await bookmarks.fetch(container.guid)) {
      await bookmarks.remove(container.guid, { preventRemovalOfNonEmptyFolders: true });
    }
    await brandService("BrandDeletionService").deleteBrand(a.uuid);
  }
});

add_task(async function globalAndBrandBookmarkViews() {
  bookmarkUrlbarTests.init({ Assert, info, registerCleanupFunction, EventUtils, SimpleTest });
  const { PlacesUtils } = ChromeUtils.importESModule("resource://gre/modules/PlacesUtils.sys.mjs");
  const { PlacesUIUtils } = ChromeUtils.importESModule("moz-src:///browser/components/places/PlacesUIUtils.sys.mjs");
  const { sinon } = ChromeUtils.importESModule("resource://testing-common/Sinon.sys.mjs");
  const { bookmarks } = PlacesUtils;
  const { UrlbarUtils } = ChromeUtils.importESModule(
    "moz-src:///browser/components/urlbar/UrlbarUtils.sys.mjs"
  );
  const catalog = brandService("BrandCatalog");
  const service = brandService("BrandBookmarks");
  await SpecialPowers.pushPrefEnv({ set: [
    ["browser.toolbars.bookmarks.visibility", "always"],
    ["browser.toolbars.bookmarks.showOtherBookmarks", true],
  ] });
  const token = "brandbookmarkscopeproof";
  const insert = (parentGuid, name) => bookmarks.insert({
    parentGuid, title: token + name, url: `https://example.org/${token}/${name}`,
  });
  const global = await insert(bookmarks.unfiledGuid, "global");
  registerCleanupFunction(() => bookmarks.remove(global.guid));
  const a = await testBrand("Search and drawer A");
  const b = await testBrand("Search and drawer B");
  const own = await insert(service.getCachedFolderGuid(a.uuid), "own");
  const foreign = await insert(service.getCachedFolderGuid(b.uuid), "foreign");
  const pin = `https://example.org/${token}/pin`;
  await catalog.saveItem(a.uuid, { type: "pin", title: token, url: pin });

  async function searchURLBar(win, expected) {
    await bookmarkUrlbarTests.promiseAutocompleteResultPopup({ window: win, value: "* " + token, waitForFocus });
    try {
      const urls = [];
      for (let i = 0; i < bookmarkUrlbarTests.getResultCount(win); i++) {
        const result = await bookmarkUrlbarTests.getDetailsOfResultAt(win, i);
        if (result.url?.startsWith(`https://example.org/${token}/`)) {
          urls.push(result.url);
        }
      }
      Assert.deepEqual(urls.sort(), expected.sort(), "URL bar bookmark restriction respects the window");
    } finally {
      await bookmarkUrlbarTests.promisePopupClose(win);
    }
  }

  async function checkPanel(win, expectedGuid, excluded) {
    const cui = new CustomizableUITestUtils(win);
    try {
      await cui.openMainMenu();
      const button = win.document.getElementById("appMenu-bookmarks-button");
      Assert.ok(button, "AppMenu bookmarks button is present");
      const shown = BrowserTestUtils.waitForEvent(win.PanelUI.panel, "ViewShown", false,
        event => event.target.id === "PanelUI-bookmarks");
      button.click();
      await shown;
      const items = () => Array.from(
        win.document.getElementById("panelMenu_bookmarksMenu").children
      ).filter(node => node._placesNode);
      if (expectedGuid === null) {
        is(items().length, 0, "No previous bookmark buttons remain when the Brand folder is unavailable");
      } else {
        const visible = () => items().filter(node => !node.hidden).map(node => node._placesNode.bookmarkGuid);
        await TestUtils.waitForCondition(() => visible().includes(expectedGuid));
        ok(!visible().some(excluded), "PanelUI shows only bookmarks in the window's scope");
      }
    } finally {
      if (win.PanelUI.panel.state !== "closed") {
        await cui.hideMainMenu();
      }
    }
  }

  async function checkDialogScope(parent, expectedGuid, message) {
    const owner = parent ?? window;
    const open = owner.gDialogBox
      ? sinon.stub(owner.gDialogBox, "open").resolves()
      : sinon.stub(owner, "openDialog");
    try {
      for (const { guid } of [own, global]) {
        await PlacesUIUtils.showBookmarkDialog({ action: "edit", node: { bookmarkGuid: guid } }, parent);
      }
      Assert.deepEqual(open.getCalls().map(call => call.args.at(-1).node.bookmarkGuid), [expectedGuid], message);
    } finally {
      open.restore();
    }
  }

  await switchToBrand(a);
  await checkPanel(window, own.guid, guid => guid === foreign.guid || guid === global.guid);
  const unavailable = sinon.stub(service, "getActiveFolderGuidForWindow").returns(null);
  try {
    // First reopen a previously populated panel during folder loss, then
    // switch to a Brand whose folder is also unavailable.
    await checkPanel(window, null);
    await switchToBrand(b);
    await checkPanel(window, null);
  } finally {
    unavailable.restore();
  }
  await switchToBrand(a);
  await SimpleTest.promiseFocus(window);
  await TestUtils.waitForCondition(() => Services.wm.getMostRecentWindow(null) === window);
  await checkDialogScope(null, own.guid, "A parentless dialog uses the focused Brand window");
  try {
    const scopedTree = await showBookmarkSidebar(window);
    const sidebarWin = scopedTree.ownerDocument.defaultView;
    ok(sidebarWin, "Sidebar tree has a window");
    await checkDialogScope(sidebarWin, own.guid, "Sidebar edits follow the embedding Brand");
    const brandSearch = scopedTree.ownerDocument.getElementById("search-box");
    brandSearch.value = token;
    brandSearch.dispatchEvent(new sidebarWin.Event("MozInputSearch:search"));
    await TestUtils.waitForCondition(() => scopedTree.view.rowCount === 1 &&
      scopedTree.view.nodeForTreeIndex(0).bookmarkGuid === own.guid);
  } finally {
    window.SidebarController.hide();
  }

  const drawer = brandService("BrandWindowController").forWindow(window).drawer;
  const previousOrganizer = Services.wm.getMostRecentWindow("Places:Organizer");
  if (drawer.isOpen) {
    drawer.close();
  }
  PlacesCommandHook.showPlacesOrganizer("BookmarksMenu");
  await TestUtils.waitForCondition(() => drawer.isOpen);
  is(Services.wm.getMostRecentWindow("Places:Organizer"), previousOrganizer,
    "The Brand bookmark command opened its drawer");
  drawer.close();
  await searchURLBar(window, [own.url.href, pin]);
  await BrowserTestUtils.withNewTab({ gBrowser, url: "about:preferences" }, async () => {
    const { UrlbarProviderPlaces } = ChromeUtils.importESModule(
      "moz-src:///browser/components/urlbar/UrlbarProviderPlaces.sys.mjs"
    );
    is(
      await new UrlbarProviderPlaces().isActive(
        { isPrivate: false, trimmedSearchString: token },
        { browserWindow: window },
      ),
      false,
      "UrlbarProviderPlaces stays inactive in a Brand window even without brandUserContextId",
    );
    is(service.getActiveBrandUuidForWindow(window), a.uuid, "The Brand stays active on Settings");
    await searchURLBar(window, [own.url.href, pin]);
  });
  const emptyMatches = [];
  await brandService("BrandUrlbarProvider").startQuery({
    searchString: "", sources: [UrlbarUtils.RESULT_SOURCE.BOOKMARKS],
    brandUserContextId: a.userContextId, maxResults: 100,
  }, (_, result) => emptyMatches.push(result.payload.url));
  Assert.deepEqual(emptyMatches.sort(), [own.url.href, pin].sort(),
    "Empty bookmark mode includes both the native bookmark and the legacy pin");
  await switchToBrand(b);
  await searchURLBar(window, [foreign.url.href]);

  await catalog.saveItem(a.uuid, { type: "bookmark", title: token, url: own.url.href });
  is((await catalog.getBrandLibrary(a.uuid)).bookmarks.filter(item => item.url === own.url.href).length,
    1, "The drawer merges duplicate native and legacy URLs");

  const privateWin = await BrowserTestUtils.openNewBrowserWindow({ private: true });
  try {
    const tree = await showBookmarkSidebar(privateWin);
    is(tree.place, "place:type=" + Ci.nsINavHistoryQueryOptions.RESULTS_AS_ROOTS_QUERY,
      "Private sidebar retains the native roots hierarchy");
    const otherRow = bookmarkTreeRows(tree).findIndex(node =>
      PlacesUtils.getConcreteItemGuid(node) === bookmarks.unfiledGuid
    );
    ok(otherRow >= 0, "Other Bookmarks has its own tree row");
    if (!tree.view.isContainerOpen(otherRow)) {
      tree.view.toggleOpenState(otherRow);
    }
    const hasGlobal = () => bookmarkTreeRows(tree).some(node => node.bookmarkGuid === global.guid);
    await TestUtils.waitForCondition(hasGlobal);
    ok(!bookmarkTreeRows(tree).some(node => service.isManagedItem(node.bookmarkGuid)),
      "The global tree hides all Brand folders");
    const privateSidebarWin = tree.ownerDocument.defaultView;
    ok(privateSidebarWin, "Private sidebar tree has a window");
    const searchBox = tree.ownerDocument.getElementById("search-box");
    searchBox.value = token;
    searchBox.dispatchEvent(new privateSidebarWin.Event("MozInputSearch:search"));
    await TestUtils.waitForCondition(() => tree.view.rowCount === 1 && hasGlobal());

    const getOther = () => privateWin.document.getElementById("OtherBookmarks");
    await TestUtils.waitForCondition(() => getOther()?.hidden === false);
    const previousOther = getOther();
    const nested = await bookmarks.insert({
      parentGuid: service.getCachedFolderGuid(a.uuid),
      type: bookmarks.TYPE_FOLDER,
      title: "Movable folder",
    });
    try {
      const child = await insert(nested.guid, "moving");
      const matchingGuids = () => bookmarkTreeRows(tree).map(node => node.bookmarkGuid);
      await bookmarks.update({
        guid: nested.guid, parentGuid: bookmarks.unfiledGuid, index: bookmarks.DEFAULT_INDEX,
      });
      await TestUtils.waitForCondition(() => matchingGuids().includes(child.guid));
      Assert.deepEqual(matchingGuids().sort(), [global.guid, child.guid].sort(),
        "An open private search picks up the newly global descendant");
      await bookmarks.update({
        guid: nested.guid, parentGuid: service.getCachedFolderGuid(b.uuid), index: bookmarks.DEFAULT_INDEX,
      });
      await TestUtils.waitForCondition(() => tree.view.rowCount === 1 && hasGlobal());
      is(searchBox.value, token, "Moving the folder back into a Brand preserves the private search");
    } finally {
      await bookmarks.remove(nested.guid);
    }

    await checkPanel(privateWin, global.guid, guid => service.isManagedItem(guid));

    // Moving the folder between scopes above forced the toolbar to rebuild.
    await TestUtils.waitForCondition(() => {
      const folder = getOther();
      return folder?.hidden === false && folder !== previousOther;
    }, "The rebuilt Other Bookmarks folder stays visible after the scope refresh");
    const other = getOther();
    const popup = privateWin.document.getElementById("OtherBookmarksPopup");
    const opened = BrowserTestUtils.waitForEvent(popup, "popupshown");
    other.open = true;
    await opened;
    const visibleOther = Array.from(popup.children).filter(node => node._placesNode && !node.hidden);
    ok(visibleOther.some(node => node._placesNode.bookmarkGuid === global.guid),
      "The global unfiled bookmark appears directly in Other Bookmarks");
    ok(!visibleOther.some(node => service.isManagedItem(node._placesNode.bookmarkGuid)),
      "The managed container is hidden in Other Bookmarks");
    const closed = BrowserTestUtils.waitForEvent(popup, "popuphidden");
    popup.hidePopup();
    await closed;

    privateWin.PlacesCommandHook.showPlacesOrganizer("UnfiledBookmarks");
    await TestUtils.waitForCondition(() =>
      Services.wm.getMostRecentWindow("Places:Organizer")?.document.getElementById("placeContent")?.view
    );
    const organizer = Services.wm.getMostRecentWindow("Places:Organizer");
    try {
      const libraryParent = { document: organizer.document, opener: window, openDialog() {} };
      await checkDialogScope(libraryParent, global.guid,
        "Library edits stay global even when a Brand browser window is the opener");
      const library = organizer.document.getElementById("placeContent");
      library.applyFilter(token, bookmarks.userContentRoots);
      await TestUtils.waitForCondition(() => library.view.rowCount === 1);
      is(library.view.nodeForTreeIndex(0).bookmarkGuid, global.guid,
        "The actual Library search excludes both Brands' bookmarks");
    } finally {
      if (organizer !== previousOrganizer) {
        await BrowserTestUtils.closeWindow(organizer);
      }
    }
    await searchURLBar(privateWin, [global.url.href]);
  } finally {
    await BrowserTestUtils.closeWindow(privateWin);
  }
});
