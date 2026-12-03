function adapter() {
  return ChromeUtils.importESModule(
    "resource:///modules/brandbrowser/BrandCatalog.sys.mjs",
  ).BrandBackendAdapter;
}

const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aDd0AAAAASUVORK5CYII=";
const PNG_BYTES = Uint8Array.from(atob(PNG_BASE64), char => char.charCodeAt(0));

add_task(async function adapterStoresAvatarsAndPreservesRailOrder() {
  const backend = adapter();
  const catalog = brandModule("BrandCatalog");
  const before = (await backend.listBrands()).map((brand) => brand.uuid);
  const avatar = await backend.saveAvatar(PNG_BYTES);
  Assert.ok(/^avatars\/[a-f0-9]{64}\.png$/.test(avatar));
  Assert.ok(backend.avatarURL(avatar).startsWith("file://"));

  const brand = await backend.saveBrand({ name: "Adapter avatar", avatar });
  Assert.equal(brand.avatar, avatar);
  const file = Services.dirsvc.get("ProfD", Ci.nsIFile);
  for (const component of avatar.split("/")) {
    file.append(component);
  }
  const dataUrl = "data:image/png;base64," + PNG_BASE64;
  for (const source of [file, file.path, dataUrl, PNG_BYTES]) {
    Assert.equal((await backend.saveBrand({ avatar: source }, brand.uuid)).avatar, avatar);
  }
  await backend.saveBrand({ name: "Trailing brand" });
  const afterCreate = (await backend.listBrands()).map((b) => b.uuid);
  await backend.moveBrand(brand.uuid, { pinned: true, group: "Adapter" });
  const afterPin = (await backend.listBrands()).map((b) => b.uuid);
  Assert.deepEqual(afterPin, afterCreate);
  Assert.equal((await catalog.getBrand(brand.uuid)).group, "Adapter");
  Assert.ok((await catalog.getBrand(brand.uuid)).pinned);
  Assert.equal(before[0], afterCreate[0]);
});

add_task(async function adapterLibraryHistoryAndDeleteDelegation() {
  const backend = adapter();
  const catalog = brandModule("BrandCatalog");
  const activity = brandModule("BrandActivityStore");
  registerCleanupFunction(() => activity.shutdown());
  const deletion = brandModule("BrandDeletionService");
  const brand = await backend.saveBrand({ name: "Adapter library" });
  await catalog.saveItem(brand.uuid, {
    type: "bookmark",
    title: "Adapter bookmark",
    url: "https://example.org/bookmark",
  });
  await catalog.saveItem(brand.uuid, {
    type: "pin",
    title: "Adapter pin",
    url: "https://example.org/pin",
  });
  await activity.recordCommittedNavigation({
    userContextId: brand.userContextId,
    url: "https://example.org/history?access_token=hidden",
    title: "Adapter history",
  });
  await activity.recordDownload({
    succeeded: true,
    source: {
      userContextId: brand.userContextId,
      url: "https://example.org/file?token=hidden",
    },
    target: { path: PathUtils.join(brand.downloadDir, "file.txt") },
    startTime: Date.now() - 10,
    endTime: Date.now(),
    totalBytes: 12,
    currentBytes: 12,
  });

  const library = await backend.getBrandLibrary(brand.uuid);
  Assert.equal(library.bookmarks.length, 1);
  Assert.equal(library.pinnedApps.length, 1);
  Assert.equal(library.history[0].url, "https://example.org/history");
  Assert.equal(library.downloads[0].name, "file.txt");
  Assert.equal(library.downloadDir, brand.downloadDir);

  await backend.clearBrandHistory(brand.uuid);
  Assert.equal((await backend.getBrandLibrary(brand.uuid)).history.length, 0);
  Assert.equal((await activity.searchHistory(brand.uuid, "", 10)).length, 0);

  const originalDelete = deletion.deleteBrand;
  let delegatedUuid = null;
  deletion.deleteBrand = async (uuid) => {
    delegatedUuid = uuid;
    return { uuid, deleted: true, delegated: true };
  };
  try {
    const result = await backend.deleteBrand(brand.uuid);
    Assert.equal(delegatedUuid, brand.uuid);
    Assert.ok(result.delegated);
  } finally {
    deletion.deleteBrand = originalDelete;
  }
});
