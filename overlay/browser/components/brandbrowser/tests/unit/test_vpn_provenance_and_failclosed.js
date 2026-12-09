const { BrandCatalog: catalog, BrandBackendAdapter: backend, VpnProvenanceError } =
  ChromeUtils.importESModule("resource:///modules/brandbrowser/BrandCatalog.sys.mjs");

function overrides(brand) {
  return JSON.parse(Services.prefs.getStringPref("stratacat.privacy.overrides"))[brand.userContextId];
}

add_task(async function editorPrivacySurvivesCatalogReopen() {
  const brand = await catalog.createBrand({
    name: "Editor safeguards",
    route: { type: "http", host: "proxy.example", port: 8080 },
    privacy: { strictFirstPartyIsolation: true, mockBeaconApi: true },
  });
  await catalog.shutdown();
  await catalog.init();
  Assert.ok((await catalog.getBrandPrivacy(brand.uuid)).strictFirstPartyIsolation);
  Assert.ok(overrides(brand).mockBeaconApi);

  const topic = "brandbrowser-privacy-changed";
  const notifications = [];
  const observer = (_subject, _topic, uuid) => notifications.push(uuid);
  Services.obs.addObserver(observer, topic);
  try {
    const draft = { privacy: { resistFingerprinting: true, spoofTimezoneUtc: false } };
    const updated = await catalog.updateBrand(brand.uuid, draft);
    Assert.ok(Object.isFrozen(updated.privacy));
    Assert.ok(updated.privacy.strictFirstPartyIsolation);
    Assert.ok(overrides(brand).resistFingerprinting);
    await catalog.updateBrand(brand.uuid, draft);
    Assert.deepEqual(notifications, [brand.uuid]);
  } finally {
    Services.obs.removeObserver(observer, topic);
  }
  await catalog.shutdown();
  await catalog.init();
  const saved = await catalog.getBrandPrivacy(brand.uuid);
  Assert.ok(saved.strictFirstPartyIsolation && saved.mockBeaconApi && saved.resistFingerprinting);
  Assert.equal(saved.spoofTimezoneUtc, false);
  await catalog.setBrandPrivacy(brand.uuid, {
    vpnEnforced: false, blockWebRtc: false, blockPrivateNetwork: false, geoEnabled: true,
  });
  const effective = overrides(brand);
  Assert.ok(effective.vpnEnforced && effective.blockWebRtc && effective.blockPrivateNetwork);
  Assert.equal(effective.geoEnabled, false);
});

add_task(async function consentIsBoundToBrandRevisionAndAction() {
  const brand = await catalog.createBrand({ name: "Revision guard" });
  Assert.equal(brand.vpnProvenance, null);
  const route = { type: "socks5", host: "proxy.example", port: 1080 };
  const bound = await catalog.updateBrand(brand.uuid, { route });
  Assert.ok(overrides(brand).vpnEnforced);
  const { policyRevision, vpnBoundSince } = bound.vpnProvenance;
  Assert.equal(policyRevision, 1);
  const direct = { route: { type: "direct" } };
  const consent = {
    action: "keep_data_expose_ip",
    expectedRevision: policyRevision,
    confirmedBrandName: brand.name,
  };
  async function assertDowngradeRejected(promise) {
    const error = await promise.then(() => null, rejection => rejection);
    Assert.ok(error instanceof VpnProvenanceError);
    Assert.equal(error.code, "VPN_PROVENANCE_REQUIRED");
    Assert.equal(error.policyRevision, policyRevision);
    Assert.equal(error.brandUuid, brand.uuid);
    Assert.equal(error.action, consent.action);
  }
  for (const invalid of [undefined, { ...consent, expectedRevision: 0 },
    { ...consent, confirmedBrandName: "Other" }, { ...consent, action: "disable_kill_switch" }]) {
    await assertDowngradeRejected(backend.saveBrand(direct, brand.uuid, { vpnDowngradeConsent: invalid }));
  }
  await assertDowngradeRejected(catalog.updateBrand(brand.uuid, { route: null }));
  Assert.deepEqual((await catalog.getBrand(brand.uuid)).vpnProvenance, bound.vpnProvenance);

  const exposed = await backend.saveBrand(direct, brand.uuid, { vpnDowngradeConsent: consent });
  Assert.equal(exposed.vpnProvenance.unprotectedMode, "direct_kept_data");
  Assert.ok(exposed.vpnProvenance.unprotectedAckAt >= vpnBoundSince);
  Assert.equal(exposed.vpnProvenance.policyRevision, 2);
  Assert.ok(!overrides(brand).vpnEnforced);

  const edited = await catalog.updateBrand(brand.uuid, {
    name: "Renamed guard", icon: "star", agentAllowed: true,
    route: { type: "direct", failClosed: false },
  });
  Assert.deepEqual(edited.vpnProvenance, exposed.vpnProvenance);
  const implicitDirect = await catalog.updateBrand(brand.uuid, { route: null });
  Assert.deepEqual(implicitDirect.vpnProvenance, exposed.vpnProvenance);
  const protectedAgain = await catalog.updateBrand(brand.uuid, { route });
  Assert.equal(protectedAgain.vpnProvenance.vpnBoundSince, vpnBoundSince);
  Assert.equal(protectedAgain.vpnProvenance.unprotectedAckAt, null);
  const optional = { route: { ...route, failClosed: false } };
  await Assert.rejects(catalog.updateBrand(brand.uuid, optional), /disable_kill_switch/);
  const result = await catalog.updateBrand(brand.uuid, optional, {
    vpnDowngradeConsent: {
      confirmedBrandName: edited.name, action: "disable_kill_switch",
      expectedRevision: protectedAgain.vpnProvenance.policyRevision,
    },
  });
  Assert.equal(result.vpnProvenance.unprotectedMode, "kill_switch_disabled");
  const reordered = await catalog.updateBrand(brand.uuid, {
    route: { type: "socks5", failClosed: false, port: 1080, host: "proxy.example" },
    privacy: { mockBeaconApi: true }, avatar: "",
  });
  Assert.deepEqual(reordered.vpnProvenance, result.vpnProvenance);
  await catalog.shutdown();
  await catalog.init();
  Assert.deepEqual((await catalog.getBrand(brand.uuid)).vpnProvenance, result.vpnProvenance);
  Assert.ok(!overrides(brand).vpnEnforced && overrides(brand).blockWebRtc);
});

add_task(async function reopeningBackfillsLegacyRoutes() {
  for (const failClosed of [false, true]) {
    const route = { type: "http", host: "proxy.example", port: 8080, failClosed };
    const brand = await catalog.createBrand({ name: "Legacy proxy", route });
    await catalog._db.execute("DELETE FROM brand_vpn_provenance WHERE brand_id=:id", { id: brand.uuid });
    await catalog.shutdown();
    await catalog.init();
    const { vpnProvenance } = await catalog.getBrand(brand.uuid);
    Assert.equal(vpnProvenance.firstRouteType, "http");
    Assert.equal(vpnProvenance.lastVpnRouteType, "http");
    Assert.equal(vpnProvenance.policyRevision, 1);
    Assert.equal(vpnProvenance.unprotectedMode, failClosed ? "none" : "kill_switch_disabled");
    Assert.equal(overrides(brand).vpnEnforced, failClosed);
  }
});

add_task(async function wipeChangesPolicyOnlyAfterSuccessfulScrub() {
  const brand = await catalog.createBrand({ name: "Wipe", route: { type: "wireguard" } });
  const deletion = brandModule("BrandDeletionService");
  const router = brandModule("BrandRouter");
  const original = deletion._clearData;
  const expectedRevision = brand.vpnProvenance.policyRevision;
  let failedFlags = Ci.nsIClearDataService.CLEAR_COOKIES;
  let clears = 0;
  deletion._clearData = async ({ userContextId }) => {
    Assert.equal(userContextId, brand.userContextId);
    Assert.ok(router.isContextBlocked(userContextId));
    Assert.ok(overrides(brand).vpnEnforced);
    clears++;
    return failedFlags;
  };
  const wipe = revision => backend.wipeBrandDataAndChangeRoute(brand.uuid, { type: "direct" }, {
    expectedRevision: revision,
  });
  try {
    await Assert.rejects(wipe(expectedRevision + 1), /wipe_and_switch/);
    Assert.equal(clears, 0);
    await Assert.rejects(wipe(expectedRevision), /ClearDataService failed/);
    const beforeRetry = await catalog.getBrand(brand.uuid);
    Assert.deepEqual(beforeRetry.vpnProvenance, brand.vpnProvenance);
    Assert.equal(beforeRetry.route.type, "wireguard");
    Assert.ok(overrides(brand).vpnEnforced);

    failedFlags = 0;
    const wiped = await wipe(expectedRevision);
    Assert.equal(clears, 2);
    Assert.equal(wiped.route.type, "direct");
    Assert.equal(wiped.userContextId, brand.userContextId);
    Assert.equal(wiped.vpnProvenance, null);
    Assert.ok(!overrides(brand).vpnEnforced);
    Assert.ok(!router.isContextBlocked(brand.userContextId));

    const rebound = await catalog.updateBrand(brand.uuid, { route: brand.route });
    Assert.greater(rebound.vpnProvenance.policyRevision, expectedRevision);
    await Assert.rejects(wipe(expectedRevision), /wipe_and_switch/);
    Assert.equal(clears, 2);
  } finally {
    deletion._clearData = original;
  }
});

add_task(async function conflictingPrincipalsAndBlockedTunnelDetails() {
  const manager = brandModule("BrandTunnelManager");
  const brand = await catalog.createBrand({ name: "No config", route: { type: "wireguard" } });
  Assert.equal(backend.getBlockDetails(undefined), null);
  await manager.init();
  registerCleanupFunction(() => manager.shutdown());
  let canceled;
  let result;
  manager.applyFilter({
    loadInfo: {
      originAttributes: { userContextId: 0 },
      triggeringPrincipal: { originAttributes: { userContextId: 1 } },
      loadingPrincipal: { originAttributes: { userContextId: 2 } },
    },
    cancel(status) { canceled = status; },
  }, null, { onProxyFilterResult(proxy) { result = proxy; } });
  Assert.equal(canceled, Cr.NS_ERROR_PROXY_CONNECTION_REFUSED);
  Assert.equal(result.port, 1);
  Assert.equal(result.failoverProxy, null);
  Assert.deepEqual(backend.getBlockDetails(brand.userContextId), {
    blocked: true, brandUuid: brand.uuid, brandName: brand.name, userContextId: brand.userContextId,
    routeType: "wireguard", status: "blocked", reasonCode: "config_invalid", detail: "Missing tunnel config",
  });
  Assert.equal(backend.getBlockDetails(0), null);
  // Hold bridge cleanup until the new route has been published to readers.
  let resume;
  const gate = new Promise(resolve => { resume = resolve; });
  manager._run(() => gate);
  try {
    await catalog.updateBrand(brand.uuid, { route: { type: "openvpn" } });
    const details = backend.getBlockDetails(brand.userContextId);
    Assert.equal(details.routeType, "openvpn");
    Assert.equal(details.status, "pending");
    Assert.equal(details.reasonCode, "handshaking");
    Assert.equal(details.detail, null);
  } finally {
    resume();
    await manager._queue;
  }
});
