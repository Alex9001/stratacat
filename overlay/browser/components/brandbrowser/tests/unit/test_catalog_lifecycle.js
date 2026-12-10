add_task(async function lifecycleSurvivesReopen() {
  const catalog = brandModule("BrandCatalog");
  const [first] = await catalog.listBrands();
  Assert.equal(first.name, "Default Profile");
  const second = await catalog.saveBrand({
    name: "Support",
    socialTemplates: [
      {
        id: "inbox",
        url: "https://example.org/inbox",
        expectedHandle: "support",
      },
    ],
  });
  Assert.notEqual(second.userContextId, first.userContextId);
  await catalog.saveBrand({ name: "Customer Support" }, second.uuid);
  Assert.equal((await catalog.items(second.uuid, "pin")).length, 1);
  await catalog.moveBrand(second.uuid, {
    beforeUuid: first.uuid,
    group: "Work",
    pinned: true,
  });
  await catalog.archiveBrand(second.uuid);
  const backup = await catalog.backupCatalog();
  Assert.ok(await IOUtils.exists(backup));
  await catalog.shutdown();
  await catalog.init();
  const [saved] = await catalog.listBrands();
  Assert.equal(saved.uuid, second.uuid);
  Assert.ok(saved.archived && saved.pinned);
  Assert.equal(saved.group, "Work");
  Assert.equal(saved.socialTemplates[0].expectedHandle, "support");
  Assert.equal(
    (await catalog.getByContextId(saved.userContextId)).name,
    "Customer Support",
  );
  Assert.ok(!(await catalog.unarchiveBrand(saved.uuid)).archived);
});

add_task(async function concurrentActivityKeepsFourDatabasesOpen() {
  const catalog = brandModule("BrandCatalog");
  const activity = brandModule("BrandActivityStore");
  registerCleanupFunction(() => activity.shutdown());
  const brands = await Promise.all(
    Array.from({ length: 6 }, (_, i) =>
      catalog.createBrand({ name: "Activity " + i }),
    ),
  );
  await Promise.all(
    brands.map((brand, i) =>
      activity.recordCommittedNavigation({
        userContextId: brand.userContextId,
        url: "https://example.org/visit/" + i + "?access_token=private",
        title: brand.name,
      }),
    ),
  );
  Assert.equal(activity._pool.size, 4);
  for (const [i, brand] of brands.entries()) {
    const [visit] = await activity.searchHistory(brand.uuid, "visit", 1);
    Assert.equal(visit.url, "https://example.org/visit/" + i);
    Assert.equal(activity._pool.size, 4);
  }
});

add_task(async function allocationSkipsNativeIdsAndIgnoresSentinels() {
  const { ContextualIdentityService: identities } = ChromeUtils.importESModule(
    "resource://gre/modules/ContextualIdentityService.sys.mjs",
  );
  const getPublic = identities.getPublicIdentities;
  const getPrivate = identities.getPrivateUserContextIds;
  const occupied = Array.from({ length: 32 }, (_, index) => index + 1);
  identities.getPublicIdentities = () => [
    ...getPublic.call(identities),
    ...occupied.slice(0, 16).map(id => ({ userContextId: String(id) })),
  ];
  identities.getPrivateUserContextIds = () => [
    ...getPrivate.call(identities),
    ...occupied.slice(16).map(String),
    0x7fffffff, 0xffffffff,
  ];
  try {
    const brand = await brandModule("BrandCatalog").createBrand({ name: "Allocated" });
    Assert.ok(Number.isInteger(brand.userContextId));
    Assert.ok(brand.userContextId > 32 && brand.userContextId < 0x7fffffff);
  } finally {
    identities.getPublicIdentities = getPublic;
    identities.getPrivateUserContextIds = getPrivate;
  }
});

add_task(async function legacyPrivacyAdoptsAutoAndRemembersAnExplicitOptOut() {
  const catalog = brandModule("BrandCatalog");
  const brand = await catalog.createBrand({ name: "Legacy letterboxing" });
  await catalog._db.execute(
    "UPDATE brand_privacy SET settings_json=:settings WHERE brand_uuid=:uuid",
    { uuid: brand.uuid, settings: JSON.stringify({ resistFingerprinting: false, letterboxing: false }) },
  );
  await catalog.shutdown();
  await catalog.init();
  Assert.equal((await catalog.getBrandPrivacy(brand.uuid)).letterboxingMode, "auto");
  const enabled = await catalog.setBrandPrivacy(brand.uuid, { resistFingerprinting: true });
  Assert.ok(enabled.letterboxing);
  await catalog.setBrandPrivacy(brand.uuid, { letterboxing: false });
  await catalog.shutdown();
  await catalog.init();
  const edited = await catalog.updateBrand(brand.uuid, { privacy: { mockBeaconApi: true } });
  Assert.equal(edited.privacy.letterboxingMode, "off");
  Assert.ok(!edited.privacy.letterboxing);
});
