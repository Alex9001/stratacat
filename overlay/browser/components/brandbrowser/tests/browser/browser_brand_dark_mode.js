/* Any copyright is dedicated to the Public Domain.
   http://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

const { HttpServer } = ChromeUtils.importESModule("resource://testing-common/httpd.sys.mjs");
const { DEFAULT_DARK_CONFIG } = ChromeUtils.importESModule(
  "resource:///modules/brandbrowser/core/BrandDarkModeSchema.mjs",
);

function darkModeFixture() {
  const server = new HttpServer();
  server.start(-1);
  const port = server.identity.primaryPort;
  const sameSite = `http://localhost:${port}`;
  const otherSite = `http://127.0.0.1:${port}`;
  server.identity.add("http", "127.0.0.1", port);
  server.registerPathHandler("/page", (_request, response) => {
    response.setHeader("Content-Type", "text/html; charset=utf-8", false);
    response.setHeader(
      "Content-Security-Policy",
      `default-src 'none'; style-src 'self' ${otherSite}; img-src 'self'`,
      false,
    );
    response.write(`<!doctype html>
      <title>Dark Mode fixture</title>
      <link rel="stylesheet" href="/local.css">
      <link rel="stylesheet" href="${otherSite}/cross-origin.css">
      <h1>News headline</h1>
      <button id="read">Read more</button>
      <p id="external">Styled by the cross-origin sheet</p>
      <p id="native">Responds to the native color scheme</p>
      <img src="/photo.png" width="32" height="24" alt="Mountain view">
      <script>window.inlineScriptRan = true;</script>`);
  });
  server.registerPathHandler("/local.css", (_request, response) => {
    response.setHeader("Content-Type", "text/css", false);
    response.write(`
      :root { --color-primary-white: #fff; }
      body { background-color: var(--color-primary-white); color: #25252a; }
      #external { position: fixed; left: 8px; top: 8px; width: 32px; height: 24px; margin: 0; overflow: hidden; text-indent: 50px; }
      #read { background-color: #171923; color: var(--color-primary-white); }
      #native { background-color: white; }
      @media (prefers-color-scheme: dark) { #native { background-color: #202020; } }
    `);
  });
  server.registerPathHandler("/cross-origin.css", (_request, response) => {
    response.setHeader("Content-Type", "text/css", false);
    response.write("#external { background-color: #eee; }");
  });
  server.registerPathHandler("/photo.png", (_request, response) => {
    response.setHeader("Content-Type", "image/png", false);
    // A small color landscape with saturated sky and foreground.
    response.write(atob(
      "iVBORw0KGgoAAAANSUhEUgAAACAAAAAYCAIAAAAUMWhjAAAAZ0lEQVR4nGNIW/+Zpohh1IJRC0Yt+Mxw4f5X" +
      "miJyLHDIr0VGVLMAzVxMRKYFBM3FbxNOC/DovzrNGxnhtwndAuLNxURYdTFQbi5+mxioaC5Wm9At8GnSpS5" +
      "ioJG5CAtoZ/SoBYPFAgC1ABN7NKd+3wAAAABJRU5ErkJggg=="
    ));
  });
  registerCleanupFunction(() => new Promise(resolve => server.stop(resolve)));
  return { page: sameSite + "/page", otherPage: otherSite + "/page" };
}

async function loadDarkModePage(browser, url) {
  const loaded = BrowserTestUtils.browserLoaded(browser, false, url);
  BrowserTestUtils.startLoadingURIString(browser, url);
  await loaded;
}

function readDarkModePage(browser) {
  return SpecialPowers.spawn(browser, [], () => {
    const doc = content.document;
    const find = selector => doc.querySelector(selector);
    const style = selector => content.getComputedStyle(find(selector));
    const img = find("img");
    function rgb(color) {
      return color.match(/^rgba?\((\d+), (\d+), (\d+)/).slice(1).map(Number);
    }
    return {
      background: rgb(style("body").backgroundColor),
      buttonText: rgb(style("#read").color),
      buttonBackground: rgb(style("#read").backgroundColor),
      externalBackground: rgb(style("#external").backgroundColor),
      nativeBackground: rgb(style("#native").backgroundColor),
      filter: style("html").filter,
      photo: [img.currentSrc, img.naturalWidth, img.naturalHeight],
      photoFilter: style("img").filter,
      prefersDark: content.matchMedia("(prefers-color-scheme: dark)").matches,
      scriptRan: Boolean(content.wrappedJSObject.inlineScriptRan),
      timeOrigin: content.performance.timeOrigin,
    };
  });
}

async function darkModePixels(browser) {
  const bitmap = await browser.browsingContext.currentWindowGlobal.drawSnapshot(
    new DOMRect(0, 0, 48, 32), 1, "white",
  );
  try {
    const ctx = new OffscreenCanvas(48, 32).getContext("2d");
    ctx.drawImage(bitmap, 0, 0);
    const pixel = (x, y) => Math.max(...ctx.getImageData(x, y, 1, 1).data.slice(0, 3));
    return { body: pixel(2, 2), external: pixel(10, 10) };
  } finally {
    bitmap.close();
  }
}

async function openDarkModePanel() {
  const panel = document.getElementById("brandbrowser-darkmode-panel");
  const shown = BrowserTestUtils.waitForEvent(panel, "popupshown");
  document.getElementById("brandbrowser-darkmode-menu-btn").click();
  await shown;
  return panel;
}

async function closeDarkModePanel(panel) {
  const hidden = BrowserTestUtils.waitForEvent(panel, "popuphidden");
  panel.hidePopup();
  await hidden;
}

add_task(async function test_dark_mode_urlbar_and_settings() {
  await SpecialPowers.pushPrefEnv({ set: [
    ["layout.css.prefers-color-scheme.content-override", 1],
    ["stratacat.darkMode.defaultConfig", JSON.stringify(DEFAULT_DARK_CONFIG)],
  ] });
  const { page, otherPage } = darkModeFixture();
  const service = brandService("BrandDarkModeService");
  const catalog = brandService("BrandCatalog");
  const a = await testBrand("Dark Mode A");
  const b = await testBrand("Dark Mode B");
  await catalog.setBrandPrivacy(a.uuid, {
    resistFingerprinting: true,
    letterboxing: false,
    allowDynamicTheme: false,
  });
  await switchToBrand(a);
  const tab = brandTab(a);
  gBrowser.selectedTab = tab;
  const browser = tab.linkedBrowser;
  await loadDarkModePage(browser, page);
  const initial = await readDarkModePage(browser);
  Assert.deepEqual(initial.background, [255, 255, 255], "Fixture starts light");
  Assert.deepEqual(initial.externalBackground, [238, 238, 238], "Cross-origin sheet loaded");
  Assert.deepEqual(initial.photo, [new URL("/photo.png", page).href, 32, 24], "The color landscape loaded");
  ok(!initial.scriptRan, "Strict CSP blocks inline scripts");
  ok(!initial.prefersDark, "RFP masks Website appearance on the unforced site");

  Assert.deepEqual(await darkModePixels(browser), { body: 255, external: 238 }, "Fixture paints light");
  const box = document.getElementById("brandbrowser-darkmode-box");
  const toggle = document.getElementById("brandbrowser-darkmode-toggle");
  const pageActions = document.getElementById("page-action-buttons");
  const input = document.querySelector("#urlbar .urlbar-input-box");
  is(box.parentElement, pageActions, "The split control belongs to the page actions");
  is(box.nextElementSibling.id, "star-button-box", "The split control precedes the bookmark star");
  ok(input.getBoundingClientRect().right <= pageActions.getBoundingClientRect().left,
    "The URL input stays to the left of the page actions");
  is(getComputedStyle(toggle).borderRadius, "0px", "The moon button has square corners");

  EventUtils.synthesizeMouseAtCenter(toggle, {});
  const isDark = channels => Math.max(...channels) < 100;
  await BrowserTestUtils.waitForCondition(async () => {
    const pixels = await darkModePixels(browser);
    return pixels.body < 100 && pixels.external < 100;
  }, "One click darkens both the reused CSS background token and the cross-origin sheet");
  const dark = await readDarkModePage(browser);
  is(toggle.getAttribute("active"), "true", "The split control shows Dark Mode as active");
  ok(browser.hasAttribute("stratacat-forcedark"), "The active browser is marked as forced");
  ok(!dark.prefersDark, "Dynamic mode retains RFP's light preference");
  is(dark.filter, "none", "Dynamic mode leaves the root filter alone");
  Assert.deepEqual(dark.background, initial.background);
  Assert.deepEqual(dark.externalBackground, initial.externalBackground);
  ok(isDark(dark.buttonBackground) && Math.min(...dark.buttonText) >= 200,
    "The shared white token remains legible white text on the dark button");
  Assert.deepEqual(dark.photo, initial.photo, "Dark Mode preserves the decoded photo and its source");
  is(dark.photoFilter, "none", "Photo dimming is invisible to CSSOM");
  ok(!dark.scriptRan, "Applying the dark style leaves CSP in force");

  const reload = async () => {
    const loaded = BrowserTestUtils.browserLoaded(browser, false, page);
    browser.reload();
    await loaded;
  };
  await reload();
  await BrowserTestUtils.waitForCondition(async () =>
    (await darkModePixels(browser)).body < 100, "Dark Mode is remembered after reload");

  let panel = await openDarkModePanel();
  is(panel.getAttribute("type"), "arrow", "The chevron opens an arrow panel");
  is(panel.parentElement.id, "mainPopupSet", "The panel belongs to the main popup set");
  is(panel.querySelector(".brand-darkmode-body").getBoundingClientRect().width, 300,
    "The tuning controls have the expected panel width");
  is(panel.querySelector("#brandbrowser-darkmode-host").textContent, "localhost", "The panel shows the site");
  is(panel.querySelector(".brand-darkmode-pill").textContent, a.name, "The panel shows the active Brand");
  is(panel.querySelectorAll("[data-surface]").length, 5, "The panel offers all five surface tones");
  is(panel.querySelectorAll('input[type="color"]').length, 2, "The panel offers custom foreground and background");
  is(panel.querySelectorAll('input[type="range"]').length, 5, "The panel offers all five live sliders");
  ok(!panel.querySelector('[name="autoSkipDark"]').checked, "One-click forcing bypasses auto-skip");

  const beforeEdit = await readDarkModePage(browser);
  const beforePixels = await darkModePixels(browser);
  const brightness = panel.querySelector('[name="brightness"]');
  brightness.value = 65;
  brightness.dispatchEvent(new Event("input", { bubbles: true }));
  is(document.l10n.getAttributes(brightness.closest(".brand-darkmode-slider").lastElementChild).args.value,
    0.65, "The numeric slider readout updates on input");
  await BrowserTestUtils.waitForCondition(async () =>
    (await darkModePixels(browser)).body < beforePixels.body, "Dragging the slider updates the live rendered background");
  is((await readDarkModePage(browser)).timeOrigin, beforeEdit.timeOrigin, "Live tuning leaves the same document loaded");
  const remembered = async () => (await service.listBrandSites(a.uuid)).find(site => site.siteKey === "localhost");
  await BrowserTestUtils.waitForCondition(async () => (await remembered())?.config.brightness === 65,
    "The debounced slider change is written to the remembered site");
  brightness.value = 70;
  brightness.dispatchEvent(new Event("change", { bubbles: true }));
  await BrowserTestUtils.waitForCondition(async () => (await remembered())?.config.brightness === 70,
    "Finishing a slider change saves its final value");
  await closeDarkModePanel(panel);
  await reload();
  panel = await openDarkModePanel();
  is(panel.querySelector('[name="brightness"]').value, "70", "The final slider value survives reload");

  panel.querySelector('button[data-mode="filter"]').click();
  await BrowserTestUtils.waitForCondition(async () =>
    browser.browsingContext.stealthDarkConfig.startsWith("v1:2,") &&
    (await darkModePixels(browser)).body === 0, "Filter mode paints white as black");
  const filtered = await readDarkModePage(browser);
  is(filtered.filter, "none", "Filter mode leaves the root CSS filter alone");
  is(filtered.photoFilter, "none", "Filter mode leaves the photo CSS filter alone");
  Assert.deepEqual(filtered.background, initial.background);
  ok(!filtered.prefersDark, "Filter mode retains RFP's light preference");

  panel.querySelector('button[data-mode="native"]').click();
  await BrowserTestUtils.waitForCondition(async () => {
    const current = await readDarkModePage(browser);
    return current.prefersDark && current.filter === "none" &&
      current.background.every(value => value === 255) && isDark(current.nativeBackground);
  }, "Native mode lets the site use its own dark media query");

  const enabled = panel.querySelector("#brandbrowser-darkmode-enabled");
  ok(enabled.checked, "The panel switch reflects the active Native mode");
  enabled.click();
  await BrowserTestUtils.waitForCondition(async () => !(await readDarkModePage(browser)).prefersDark,
    "The panel switch turns Dark Mode off");
  enabled.click();
  await BrowserTestUtils.waitForCondition(async () => (await readDarkModePage(browser)).prefersDark,
    "The panel switch turns Dark Mode on again");

  panel.querySelector("#brandbrowser-darkmode-reset-site").click();
  await BrowserTestUtils.waitForCondition(async () => !(await remembered()) &&
    !(await readDarkModePage(browser)).prefersDark, "Reset restores the inherited light appearance");
  await closeDarkModePanel(panel);
  EventUtils.synthesizeKey("D", { altKey: true, shiftKey: true });
  await BrowserTestUtils.waitForCondition(async () => (await darkModePixels(browser)).body < 100,
    "Alt+Shift+D forces Dark Mode through the same site toggle");

  const unforcedTab = brandTab(a);
  gBrowser.selectedTab = unforcedTab;
  await loadDarkModePage(unforcedTab.linkedBrowser, otherPage);
  ok(!(await readDarkModePage(unforcedTab.linkedBrowser)).prefersDark, "An unforced RFP tab still reports light");
  is(toggle.getAttribute("active"), "false", "The toggle follows tab selection");
  gBrowser.selectedTab = tab;
  await loadDarkModePage(browser, otherPage);
  await BrowserTestUtils.waitForCondition(async () =>
    !browser.browsingContext.stealthDarkConfig && !(await readDarkModePage(browser)).prefersDark &&
    !browser.hasAttribute("stratacat-forcedark"),
  "Navigating away from a forced site clears the color scheme override and browser state");
  await loadDarkModePage(browser, page);

  await switchToBrand(b);
  const tabB = brandTab(b);
  gBrowser.selectedTab = tabB;
  await loadDarkModePage(tabB.linkedBrowser, page);
  Assert.deepEqual((await readDarkModePage(tabB.linkedBrowser)).background, initial.background,
    "Brand A's remembered site stays light in Brand B");
  is((await darkModePixels(tabB.linkedBrowser)).body, 255, "The page paints light in Brand B");
  is(toggle.getAttribute("active"), "false", "Brand B does not inherit Brand A's remembered rule");
  await switchToBrand(a);
  gBrowser.selectedTab = tab;

  panel = await openDarkModePanel();
  const settingsTab = BrowserTestUtils.waitForNewTab(gBrowser, "about:preferences#appearance", true);
  panel.querySelector("footer a").click();
  const prefs = await settingsTab;
  testTabs.add(prefs);
  const prefsBrowser = prefs.linkedBrowser;
  await SpecialPowers.spawn(prefsBrowser, [], async () => {
    const doc = content.document;
    await ContentTaskUtils.waitForCondition(() => doc.querySelector("brand-dark-mode tbody select"),
      "The light-DOM Dark Mode element has loaded its remembered sites");
    const host = doc.querySelector("brand-dark-mode");
    const notice = host.querySelector("#brandbrowser-darkmode-rfp-notice");
    Assert.ok(!notice.hidden, "RFP shows the Website appearance notice");
    const profile = host.querySelector("#brandbrowser-darkmode-profile-fields");
    profile.querySelector('button[data-surface="warm"]').click();
    const search = host.querySelector('[type="search"]');
    search.value = "no-such-host";
    search.dispatchEvent(new content.Event("input", { bubbles: true }));
    Assert.ok(host.querySelector("table").hidden, "An unmatched query hides the site rows");
    search.value = "LOCAL";
    search.dispatchEvent(new content.Event("input", { bubbles: true }));
    Assert.equal(host.querySelector("tbody th").textContent, "localhost", "Search matches the hostname case-insensitively");
    const mode = host.querySelector("tbody select");
    mode.value = "filter";
    mode.dispatchEvent(new content.Event("change", { bubbles: true }));
    notice.querySelector("button").click();
    await ContentTaskUtils.waitForCondition(() => notice.hidden, "The notice clears after clicking Allow dynamic theme");

    const fields = host.querySelector("#brandbrowser-darkmode-brand-fields");
    Assert.ok(fields.disabled, "A new Brand inherits the Profile Default");
    const inherit = host.querySelector("#brandbrowser-darkmode-use-profile-default");
    Assert.ok(inherit.checked, "Use Profile Default is checked while the Brand inherits");
    inherit.click();
  });
  await BrowserTestUtils.waitForCondition(() => service.getBrandDefault(a.uuid)?.surface === "warm",
    "The Brand override starts from the edited Profile Default");
  is(service.getProfileDefault().surface, "warm", "The profile surface change persists");
  is((await remembered()).config.mode, "filter", "Changing the Settings row mode saves the site rule");
  const privacy = await catalog.getBrandPrivacy(a.uuid);
  ok(privacy.allowDynamicTheme && privacy.resistFingerprinting, "One click allows dynamic theme while keeping RFP enabled");
  await SpecialPowers.spawn(prefsBrowser, [], () => {
    content.document.querySelector(".brand-darkmode-site-actions button").click();
  });
  await BrowserTestUtils.waitForCondition(async () => !(await service.listBrandSites(a.uuid)).length,
    "Clear All removes the active Brand's remembered sites");
});
