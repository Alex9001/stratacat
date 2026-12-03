add_task(async function unavailableMandatoryTunnelRejectsChannel() {
  const catalog = brandModule("BrandCatalog");
  const manager = brandModule("BrandTunnelManager");
  const brand = await catalog.createBrand({
    name: "Mandatory",
    route: { type: "wireguard", failClosed: true },
  });
  await manager.init();
  registerCleanupFunction(() => manager.shutdown());
  let canceled = false;
  const channel = {
    loadInfo: { originAttributes: { userContextId: brand.userContextId } },
    cancel() {
      canceled = true;
    },
  };
  let calls = 0;
  manager.applyFilter(channel, null, {
    onProxyFilterResult(proxy) {
      calls++;
      Assert.ok(canceled);
      Assert.equal(proxy.type, "socks");
      Assert.equal(proxy.host, "127.0.0.1");
      Assert.ok(proxy.flags & Ci.nsIProxyInfo.TRANSPARENT_PROXY_RESOLVES_HOST);
      Assert.equal(proxy.failoverProxy, null);
    },
  });
  Assert.equal(calls, 1);
  Assert.equal(manager.getTunnelStatus(brand.uuid), "blocked");

  await catalog.updateBrand(brand.uuid, {
    route: { type: "socks5", host: "127.0.0.1", port: 1080, failClosed: true },
  });
  canceled = false;
  manager.applyFilter(channel, null, {
    onProxyFilterResult(proxy) {
      Assert.ok(!canceled);
      Assert.equal(proxy.port, 1080);
      Assert.ok(proxy.flags & Ci.nsIProxyInfo.TRANSPARENT_PROXY_RESOLVES_HOST);
      Assert.equal(proxy.failoverProxy, null);
    },
  });
});
