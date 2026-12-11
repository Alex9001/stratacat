add_task(async function nullLoadInfoPassesThroughUntouched() {
  const manager = brandModule("BrandTunnelManager");
  const sentinel = { direct: true };
  let cancelCalls = 0;
  let results = 0;
  manager.applyFilter(
    {
      loadInfo: null,
      cancel() {
        cancelCalls++;
      },
    },
    sentinel,
    {
      onProxyFilterResult(result) {
        results++;
        Assert.equal(result, sentinel);
      },
    },
  );
  Assert.equal(results, 1);
  Assert.equal(cancelCalls, 0);
});

add_task(async function bridgeStdoutIsSplitAndDrained() {
  const { readBridgePort } = ChromeUtils.importESModule(
    "resource:///modules/brandbrowser/BrandTunnelManager.sys.mjs",
  );
  const chunks = ["control add", "ress: 127.0.0.1:1234\nfirst log\n"];
  let releasePipe;
  const nextLog = new Promise(resolve => { releasePipe = resolve; });
  let finishDrain;
  const drained = new Promise(resolve => { finishDrain = resolve; });
  let reads = 0;
  const stdout = {
    async readString() {
      reads++;
      if (chunks.length) {
        return chunks.shift();
      }
      if (reads === 3) {
        return nextLog;
      }
      finishDrain();
      return "";
    },
  };
  Assert.equal(await readBridgePort(stdout), 1234);
  Assert.equal(reads, 3, "Reading logs starts before the bridge exits");
  releasePipe("another log");
  await drained;
  Assert.equal(reads, 4);
});

add_task(async function vpnConfigImportEnforcesSizeCapsAndTamperFailsClosed() {
  const { BrandCatalog, TUNNEL_CONFIG_LIMITS, sha256Hex } = ChromeUtils.importESModule(
    "resource:///modules/brandbrowser/BrandCatalog.sys.mjs",
  );
  const { BrandTunnelManager } = ChromeUtils.importESModule(
    "resource:///modules/brandbrowser/BrandTunnelManager.sys.mjs",
  );
  await BrandCatalog.init();

  const tmpDir = PathUtils.join(PathUtils.profileDir, "tmp-vpn-import-tests");
  await IOUtils.makeDirectory(tmpDir);
  const makeLocalFile = async (name, bytes) => {
    const filePath = PathUtils.join(tmpDir, name);
    await IOUtils.write(filePath, bytes);
    const file = Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
    file.initWithPath(filePath);
    return file;
  };

  // Oversized WireGuard (> 128 KiB) and OpenVPN (> 1 MiB) configs must fail before persisting.
  const wgOver = new Uint8Array(TUNNEL_CONFIG_LIMITS.wireguard + 1);
  wgOver.fill(0x41);
  const wgOverFile = await makeLocalFile("oversize.conf", wgOver);
  await Assert.rejects(
    BrandCatalog.createBrand({
      name: "Oversize WG",
      route: { type: "wireguard", failClosed: true, configFile: wgOverFile },
    }),
    /size limit/i,
    "Oversized WireGuard config must be rejected before persistence",
  );
  Assert.equal(
    await IOUtils.exists(PathUtils.join(PathUtils.profileDir, "routes", sha256Hex(wgOver) + ".conf")),
    false,
    "Oversized WireGuard config must not be written to routes/",
  );

  const ovpnOver = new Uint8Array(TUNNEL_CONFIG_LIMITS.openvpn + 1);
  ovpnOver.fill(0x42);
  const ovpnOverFile = await makeLocalFile("oversize.ovpn", ovpnOver);
  await Assert.rejects(
    BrandCatalog.createBrand({
      name: "Oversize OVPN",
      route: { type: "openvpn", failClosed: true, configFile: ovpnOverFile },
    }),
    /size limit/i,
    "Oversized OpenVPN config must be rejected before persistence",
  );
  Assert.equal(
    await IOUtils.exists(PathUtils.join(PathUtils.profileDir, "routes", sha256Hex(ovpnOver) + ".ovpn")),
    false,
    "Oversized OpenVPN config must not be written to routes/",
  );

  // Exact-cap WireGuard config succeeds and computes matching SHA-256 configId.
  const wgExact = new Uint8Array(TUNNEL_CONFIG_LIMITS.wireguard);
  wgExact.fill(0x23); // '#' comment bytes
  const wgExactFile = await makeLocalFile("exact.conf", wgExact);
  const exactBrand = await BrandCatalog.createBrand({
    name: "Exact WG",
    route: { type: "wireguard", failClosed: false, configFile: wgExactFile },
  });
  Assert.equal(exactBrand.route.configId, sha256Hex(wgExact));
  const storedPath = PathUtils.join(PathUtils.profileDir, "routes", exactBrand.route.configId + ".conf");
  Assert.ok(await IOUtils.exists(storedPath), "Exact-cap config must persist under its SHA-256 ID");

  // Same-size tampered bytes must fail closed even when failClosed is false.
  const tamperedSameSize = new Uint8Array(wgExact);
  tamperedSameSize[0] = 0x58;
  await IOUtils.write(storedPath, tamperedSameSize);
  BrandTunnelManager._ready = true;
  await BrandTunnelManager._sync(true);
  Assert.equal(BrandTunnelManager.getTunnelStatus(exactBrand.uuid), "blocked");
  Assert.equal(
    BrandTunnelManager.getBlockDetails(exactBrand.userContextId)?.reasonCode,
    "config_invalid",
    "Digest-tampered stored config must report config_invalid block details",
  );
  Assert.equal(
    BrandTunnelManager._policy(BrandCatalog.getCachedBrand(exactBrand.uuid)).action,
    "block",
    "Digest-tampered stored config must block even when failClosed is false",
  );

  // Oversize-padded tampered bytes on a second failClosed:false brand must also trigger
  // ConfigIntegrityError fail-closed (never fail open to Direct).
  const wgExact2 = new Uint8Array(TUNNEL_CONFIG_LIMITS.wireguard);
  wgExact2.fill(0x24);
  const wgExact2File = await makeLocalFile("exact2.conf", wgExact2);
  const oversizeBrand = await BrandCatalog.createBrand({
    name: "Exact WG Oversize Tamper",
    route: { type: "wireguard", failClosed: false, configFile: wgExact2File },
  });
  const storedPath2 = PathUtils.join(PathUtils.profileDir, "routes", oversizeBrand.route.configId + ".conf");
  const tamperedOversize = new Uint8Array(TUNNEL_CONFIG_LIMITS.wireguard + 16);
  tamperedOversize.fill(0x59);
  await IOUtils.write(storedPath2, tamperedOversize);
  await BrandTunnelManager._sync(true);
  Assert.equal(BrandTunnelManager.getTunnelStatus(oversizeBrand.uuid), "blocked");
  Assert.equal(
    BrandTunnelManager.getBlockDetails(oversizeBrand.userContextId)?.reasonCode,
    "config_invalid",
    "Oversize-tampered stored config must report config_invalid block details",
  );
  Assert.equal(
    BrandTunnelManager._policy(BrandCatalog.getCachedBrand(oversizeBrand.uuid)).action,
    "block",
    "Oversize-tampered stored config must block even when failClosed is false",
  );

  // Re-importing the original valid file must overwrite and heal the corrupted stored blob.
  await BrandCatalog.updateBrand(exactBrand.uuid, {
    route: { type: "wireguard", failClosed: false, configFile: wgExactFile },
  });
  const healed = await IOUtils.read(storedPath);
  Assert.equal(sha256Hex(healed), exactBrand.route.configId, "Re-importing valid config heals tampered stored file");

  await IOUtils.remove(tmpDir, { recursive: true, ignoreAbsent: true });
});
