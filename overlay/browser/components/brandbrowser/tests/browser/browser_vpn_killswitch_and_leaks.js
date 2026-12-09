/* Any copyright is dedicated to the Public Domain.
   http://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

const { HttpServer } = ChromeUtils.importESModule("resource://testing-common/httpd.sys.mjs");

add_task(function test_locked_network_preferences() {
  for (const [pref, value] of [
    ["network.webtransport.enabled", false],
    ["network.http.altsvc.enabled", false],
    ["network.http.altsvc.oe", false],
    ["network.early-hints.enabled", false],
    ["network.early-hints.preconnect.enabled", false],
    ["network.dns.disablePrefetchFromHTTPS", true],
    ["network.dns.native_https_query", false],
    ["network.dns.echconfig.enabled", false],
    ["network.http.happy_eyeballs_enabled", false],
    ["security.OCSP.enabled", 0],
    ["security.pki.crlite_mode", 2],
    ["dom.push.enabled", false],
    ["dom.push.connection.enabled", false],
    ["network.captive-portal-service.enabled", false],
    ["network.connectivity-service.enabled", false],
    ["browser.safebrowsing.downloads.remote.enabled", false],
    ["browser.places.speculativeConnect.enabled", false],
    ["browser.urlbar.speculativeConnect.enabled", false],
  ]) {
    ok(Services.prefs.prefIsLocked(pref), pref + " is locked");
    is(typeof value === "number" ? Services.prefs.getIntPref(pref) : Services.prefs.getBoolPref(pref),
      value, pref + " has its anti-leak value");
  }
  ok(!Services.prefs.prefIsLocked("browser.search.suggest.enabled"), "Search suggestions remain configurable");
});

async function checkPeerConnections(browser, expected) {
  const results = await SpecialPowers.spawn(browser, [], async () => {
    function probe(win) {
      try {
        new win.RTCPeerConnection().close();
        return "allowed";
      } catch (error) {
        return error.name;
      }
    }
    const results = [probe(content)];
    const blob = content.URL.createObjectURL(new content.Blob(["<!doctype html>"], { type: "text/html" }));
    try {
      for (const [attr, value] of [["src", "about:blank"], ["srcdoc", "<!doctype html>"], ["src", blob]]) {
        const frame = content.document.createElement("iframe");
        const loaded = new Promise(resolve => frame.addEventListener("load", resolve, { once: true }));
        frame.setAttribute(attr, value);
        content.document.body.append(frame);
        await loaded;
        results.push(probe(frame.contentWindow));
        frame.remove();
      }
    } finally {
      content.URL.revokeObjectURL(blob);
    }
    return results;
  });
  Assert.deepEqual(results, Array(4).fill(expected), "WebRTC in main, about:blank, srcdoc and blob documents");
}

function checkDnsStatus(userContextId) {
  return new Promise((resolve, reject) => {
    try {
      Services.dns.asyncResolve("localhost", Ci.nsIDNSService.RESOLVE_TYPE_DEFAULT, 0, null,
        { onLookupComplete(_request, _record, status) { resolve(status); } },
        Services.tm.currentThread, { userContextId });
    } catch (error) {
      if (error.result === undefined) {
        reject(error);
      } else {
        resolve(error.result);
      }
    }
  });
}

add_task(async function test_per_profile_leakage_and_error_page() {
  is(Services.prefs.getBoolPref("network.proxy.allow_hijacking_localhost"), false,
    "The browser disables proxy hijacking of localhost");
  const server = new HttpServer();
  server.registerPathHandler("/page", (_request, response) => {
    response.setHeader("Content-Type", "text/html", false);
    response.write("<!doctype html><title>Profile network checks</title><body></body>");
  });
  let hits = 0;
  server.registerPathHandler("/probe", (_request, response) => {
    hits++;
    response.setHeader("Access-Control-Allow-Origin", "*", false);
    response.setHeader("Cache-Control", "no-store", false);
    response.write("reached");
  });
  server.start(-1);
  registerCleanupFunction(() => new Promise(resolve => server.stop(resolve)));
  const port = server.identity.primaryPort;
  server.identity.add("http", "127.0.0.1", port);
  const page = "http://localhost:" + port + "/page";
  const direct = await testBrand("Direct network control");
  const vpn = await testBrand("VPN leakage checks");
  const catalog = brandService("BrandCatalog");

  // Load a real, same-origin document before binding the second profile to its
  // route. Its live window and newly created descendants must adopt the policy.
  for (const brand of [direct, vpn]) {
    await switchToBrand(brand);
    const tab = brandTab(brand, page);
    gBrowser.selectedTab = tab;
    const browser = tab.linkedBrowser;
    await BrowserTestUtils.browserLoaded(browser, false, page);
    const protectedProfile = brand === vpn;
    if (protectedProfile) {
      await catalog.updateBrand(vpn.uuid, { route: { type: "wireguard", failClosed: true } });
    }
    await checkPeerConnections(browser, protectedProfile ? "SecurityError" : "allowed");
    is(await checkDnsStatus(brand.userContextId),
      protectedProfile ? Cr.NS_ERROR_UNKNOWN_PROXY_HOST : Cr.NS_OK, "DNS uses the caller's profile policy");

    if (protectedProfile) {
      // Even with a usable local HTTP proxy, neither spelling of loopback
      // may bypass the private-network gate. The server can detect a leak.
      await catalog.updateBrand(vpn.uuid, {
        route: { type: "http", host: "127.0.0.1", port, failClosed: true },
      });
    }
    const previousHits = hits;
    const results = await SpecialPowers.spawn(browser, [port], async serverPort => {
      const responses = [];
      for (const host of ["127.0.0.1", "localhost"]) {
        try {
          const response = await content.fetch("http://" + host + ":" + serverPort + "/probe", { cache: "no-store" });
          responses.push(await response.text());
        } catch (error) {
          responses.push(error.name);
        }
      }
      return responses;
    });
    Assert.deepEqual(results, Array(2).fill(protectedProfile ? "TypeError" : "reached"), "Loopback fetch results");
    is(hits - previousHits, protectedProfile ? 0 : 2, "Server sees only the Direct profile's requests");

    if (protectedProfile) {
      // The missing WireGuard configuration deterministically blocks this route.
      await catalog.updateBrand(vpn.uuid, { route: { type: "wireguard", failClosed: true } });
      const attempted = "https://example.invalid/profile-blocked";
      const failed = BrowserTestUtils.waitForErrorPage(browser);
      BrowserTestUtils.startLoadingURIString(browser, attempted);
      await failed;
      await SpecialPowers.spawn(browser, [attempted, brand.name], async (url, name) => {
        const doc = content.document;
        await ContentTaskUtils.waitForCondition(() =>
          doc.getElementById("brandbrowser-kill-switch")?.textContent.includes(name),
        "Localized VPN interstitial rendered in the failed document");
        ok(doc.documentURI.startsWith("about:neterror"), "Gecko retains its neterror document");
        ok(doc.querySelector("#brandbrowser-kill-switch input").checked, "The failed GET can retry after reconnecting");
        is(content.location.href, url, "The location retains the attempted URL");
        is(doc.querySelector("h1").textContent, "Traffic Blocked by VPN Kill Switch — Real IP Protected",
          "Kill switch explains why this profile is blocked");
      });
      is(browser.currentURI.spec, attempted, "Retry and F5 target the attempted navigation");
    }
    await BrowserTestUtils.removeTab(tab);
  }
});
