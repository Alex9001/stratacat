add_task(async function nativePickerBagAndDownloadOwnership() {
  const a = await testBrand("File A");
  const b = await testBrand("File B");
  const guard = brandService("BrandFileGuard");
  const activity = brandService("BrandActivityStore");
  const picker = {};
  ok(
    guard.prepareFilePicker(
      { filePicker: picker },
      a.userContextId + ":" + Ci.nsIFilePicker.modeOpen,
    ),
  );
  is(picker.displayDirectory.path, a.uploadDir);
  const file = guard.getDownloadDirForContext(b.userContextId);
  file.append("new-folder");
  file.append("receipt.txt");
  const bag = Cc["@mozilla.org/hash-property-bag;1"].createInstance(
    Ci.nsIWritablePropertyBag2,
  );
  bag.setPropertyAsUint32("userContextId", a.userContextId);
  bag.setPropertyAsInt32("mode", Ci.nsIFilePicker.modeSave);
  bag.setPropertyAsAString("paths", file.path);
  bag.setPropertyAsBool("cancelled", false);
  const confirm = guard._confirmCrossBrandFile;
  let prompts = 0;
  guard._confirmCrossBrandFile = () => {
    prompts++;
    return false;
  };
  try {
    Services.obs.notifyObservers(bag, "brandbrowser-validate-filepicker");
  } finally {
    guard._confirmCrossBrandFile = confirm;
  }
  is(prompts, 1);
  ok(bag.getPropertyAsBool("cancelled"));
  await activity.recordDownload({
    succeeded: true,
    source: {
      userContextId: b.userContextId,
      url: "https://example.org/receipt",
    },
    target: { path: file.path },
    startTime: new Date(),
  });
  is((await activity.listDownloads(b.uuid))[0].name, "receipt.txt");
  is((await activity.listDownloads(a.uuid)).length, 0);
});

add_task(async function pickerFallsBackWhenLastDirectoryIsAFile() {
  const brand = await testBrand("Path guard");
  const guard = brandService("BrandFileGuard");
  const file = guard.getDownloadDirForContext(brand.userContextId);
  file.append("plain-file.txt");
  file.create(Ci.nsIFile.NORMAL_FILE_TYPE, 0o600);
  registerCleanupFunction(() => IOUtils.remove(file.path, { ignoreAbsent: true }));
  await brandService("BrandCatalog").setBrandFileLocations(brand.uuid, {
    uploadLastDir: file.path,
  });

  const picker = {};
  ok(guard.prepareFilePicker(
    { filePicker: picker },
    brand.userContextId + ":" + Ci.nsIFilePicker.modeOpen,
  ));
  is(picker.displayDirectory.path, brand.uploadDir);
});
