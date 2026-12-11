/* Any copyright is dedicated to the Public Domain.
   http://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

const { HttpServer } = ChromeUtils.importESModule("resource://testing-common/httpd.sys.mjs");
const { STEALTH_UNDER_RFP_PREF } = ChromeUtils.importESModule(
  "resource:///modules/brandbrowser/core/BrandDarkModeSchema.mjs",
);

function stealthFixture() {
  const server = new HttpServer();
  server.start(-1);
  registerCleanupFunction(() => new Promise(resolve => server.stop(resolve)));
  const port = server.identity.primaryPort;
  server.identity.add("http", "127.0.0.1", port);
  const hits = [];
  const dark = "(prefers-color-scheme: dark)";
  function serve(path, type, body) {
    server.registerPathHandler(path, (_request, response) => {
      response.setHeader("Content-Type", type, false);
      response.write(body);
    });
  }
  for (const probe of ["media", "import", "picture", "link"]) {
    server.registerPathHandler("/beacon-" + probe, (_request, response) => {
      hits.push(probe);
      response.setHeader("Content-Type", "image/svg+xml", false);
      response.write('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>');
    });
  }
  // A browser may fetch CSS for unmatched media. Its background image is
  // requested only when the imported rules actually participate in the cascade.
  serve("/import.css", "text/css", "#imported { background-image: url(/beacon-import) }");
  serve("/frame", "text/html", '<!doctype html><body style="background:#eee">');
  serve("/page", "text/html; charset=utf-8", `<!doctype html>
    <link rel="preload" as="image" href="/beacon-link" media="${dark}">
    <style>
      @import url("/import.css") ${dark};
      @media ${dark} { #media { background-image: url(/beacon-media) } }
      :root { --surface: #fff; color-scheme: light; }
      body { margin: 0; min-height: 150vh; background: var(--surface); color: #161616; }
      #ink { position: absolute; top: 4px; left: 8px; font: bold 32px/40px sans-serif; }
      iframe { position: absolute; top: 54px; left: 8px; width: 64px; height: 40px; border: 0; }
      #fixed { position: fixed; right: 9px; bottom: 17px; border: 2px solid #135; }
      #controls { margin-top: 110px; }
      #media, #imported { width: 8px; height: 8px; }
    </style>
    <span id="ink">MMMM</span>
    <iframe src="http://127.0.0.1:${port}/frame"></iframe>
    <div id="fixed">fixed</div>
    <div id="controls"><button>Button</button><input value="Input">
      <svg width="12" height="12"><rect width="12" height="12" fill="#123456" stroke="#aaa"/></svg>
      <div id="media"></div><div id="imported"></div>
      <picture><source media="${dark}" srcset="/beacon-picture"><img alt="" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'/%3E"></picture>
    </div>
    <script>
      const query = matchMedia("${dark}");
      let sawDark = query.matches;
      query.addEventListener("change", event => { sawDark ||= event.matches; });
      const adopted = new CSSStyleSheet();
      adopted.replaceSync("input { --input-tone: #fed; }");
      document.adoptedStyleSheets = [adopted];
      const original = [...document.styleSheets];
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 8;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#124a82";
      ctx.fillRect(0, 0, 8, 8);
      ctx.fillStyle = "#f08020";
      ctx.fillRect(3, 2, 4, 4);

      // Run these probes with the page's principal, including canvas extraction.
      window.readStealthProbe = () => {
        const styles = {};
        for (const [selector, properties] of Object.entries({
          html: ["color-scheme", "filter", "--surface"],
          body: ["background-color", "color", "filter", "--surface"],
          "#ink": ["color", "text-shadow"], "#fixed": ["border-top-color"],
          rect: ["fill", "stroke"],
          button: ["background-color", "border-top-color", "color", "color-scheme"],
          input: ["background-color", "border-top-color", "color", "color-scheme", "--input-tone"],
        })) {
          const style = getComputedStyle(document.querySelector(selector));
          styles[selector] = Object.fromEntries(properties.map(key => [key, style.getPropertyValue(key)]));
        }
        const sheets = [...document.styleSheets];
        return JSON.stringify({
          prefersDark: query.matches, sawDark, styles,
          sheets: sheets.map(sheet => Array.from(sheet.cssRules, rule => rule.cssText)),
          sameSheets: original.length === sheets.length && original.every((sheet, i) => sheet === sheets[i]),
          sameAdopted: document.adoptedStyleSheets.length === 1 && document.adoptedStyleSheets[0] === adopted,
          adoptedRules: Array.from(adopted.cssRules, rule => rule.cssText),
          rect: document.querySelector("#fixed").getBoundingClientRect().toJSON(),
          png: canvas.toDataURL(), rgba: Array.from(ctx.getImageData(0, 0, 8, 8).data),
        });
      };
    </script>`);
  return { page: `http://localhost:${port}/page`, hits };
}

async function readProbe(browser) {
  return JSON.parse(await SpecialPowers.spawn(browser, [], () =>
    content.wrappedJSObject.readStealthProbe()));
}

async function paintSamples(browser, inkPoint) {
  const width = 180;
  const height = 96;
  const bitmap = await browser.browsingContext.currentWindowGlobal.drawSnapshot(
    new DOMRect(0, 0, width, height), 1, "white",
  );
  try {
    const ctx = new OffscreenCanvas(width, height).getContext("2d");
    ctx.drawImage(bitmap, 0, 0);
    const { data } = ctx.getImageData(0, 0, width, height);
    function luminance(x, y) {
      const i = 4 * (y * width + x);
      const linear = value => {
        const c = value / 255;
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      };
      return linear(data[i]) * 0.2126 + linear(data[i + 1]) * 0.7152 + linear(data[i + 2]) * 0.0722;
    }
    if (!inkPoint) {
      // Locate an opaque glyph pixel independently of the platform's font.
      inkPoint = [8, 4];
      for (let y = 4; y < 44; y++) {
        for (let x = 8; x < 150; x++) {
          if (luminance(x, y) < luminance(...inkPoint)) {
            inkPoint = [x, y];
          }
        }
      }
    }
    return { inkPoint, ink: luminance(...inkPoint), body: luminance(2, 2), frame: luminance(30, 75) };
  } finally {
    bitmap.close();
  }
}

add_task(async function test_rfp_stealth_observables_and_paint() {
  const appearance = "layout.css.prefers-color-scheme.content-override";
  await SpecialPowers.pushPrefEnv({ set: [[appearance, 1], [STEALTH_UNDER_RFP_PREF, true]] });
  const { page, hits } = stealthFixture();
  const brand = await testBrand("Stealth probe");
  const catalog = brandService("BrandCatalog");
  const service = brandService("BrandDarkModeService");
  await catalog.setBrandPrivacy(brand.uuid, {
    resistFingerprinting: true, allowDynamicTheme: false, letterboxing: false,
  });
  await service.setBrandDefault(brand.uuid, { mode: "off" });
  await switchToBrand(brand);
  const tab = brandTab(brand);
  gBrowser.selectedTab = tab;
  const browser = tab.linkedBrowser;
  const loaded = BrowserTestUtils.browserLoaded(browser, false, page);
  BrowserTestUtils.startLoadingURIString(browser, page);
  await loaded;
  const principal = browser.contentPrincipal;
  Services.perms.addFromPrincipal(principal, "canvas", Services.perms.ALLOW_ACTION);
  registerCleanupFunction(() => Services.perms.removeFromPrincipal(principal, "canvas"));
  const bc = browser.browsingContext;
  const baseline = await readProbe(browser);
  ok(!baseline.prefersDark && !baseline.sawDark, "The fixture starts with a light preference");
  ok(baseline.sameSheets && baseline.sameAdopted, "The stylesheet identity probes are armed");
  Assert.deepEqual(baseline.rgba.slice(0, 4), [18, 74, 130, 255], "Canvas extraction reads the painted sample");
  ok(baseline.png.startsWith("data:image/png;base64,"), "Canvas encoding produced a PNG");
  let light;
  await BrowserTestUtils.waitForCondition(async () => {
    light = await paintSamples(browser);
    return light.body > 0.95 && light.frame > 0.8 && light.frame < 0.9 && light.ink < 0.02;
  }, "The snapshot resolves the white body, gray cross-origin frame and dark glyph");
  const target = { userContextId: brand.userContextId, brandUuid: brand.uuid, siteKey: "localhost" };
  const setMode = mode => service.setSiteConfig({ ...target, config: { mode, autoSkipDark: false } });
  const sample = () => paintSamples(browser, light.inkPoint);

  async function assertStealth(label) {
    await BrowserTestUtils.waitForCondition(async () => {
      const { body, frame, ink } = await sample();
      return body < 0.1 && frame < 0.1 && ink > 0.4;
    }, label + " paints a dark body and cross-origin frame with light text");
    is(bc.prefersColorSchemeOverride, "none", label + " releases the color scheme override");
    const observed = await readProbe(browser);
    ok(!observed.prefersDark && !observed.sawDark, label + " keeps matchMedia light");
    Assert.deepEqual(observed.styles, baseline.styles, label + " preserves all sampled computed properties");
    Assert.deepEqual(observed.sheets, baseline.sheets, label + " preserves stylesheet rules");
    ok(observed.sameSheets && observed.sameAdopted, label + " preserves stylesheet identity and order");
    Assert.deepEqual(observed.adoptedRules, baseline.adoptedRules, label + " preserves adopted rules");
    Assert.deepEqual(observed.rect, baseline.rect, label + " preserves the fixed element's viewport rect");
    is(observed.png, baseline.png, label + " preserves encoded canvas bytes");
    Assert.deepEqual(observed.rgba, baseline.rgba, label + " preserves raw canvas bytes");
    Assert.deepEqual(hits, [], label + " makes zero dark-only HTTP requests");
  }

  await SpecialPowers.pushPrefEnv({ set: [[appearance, 0]] });
  const automatic = service.getEffectiveConfigForBrowser(browser);
  ok(automatic.stealthAutoActive && automatic.config.autoSkipDark, "Dark Website appearance enables auto-skip");
  is(automatic.source, "rfp-stealth", "The automatic mode is inherited");
  await assertStealth("Automatic mode");
  const reload = async () => {
    const reloaded = BrowserTestUtils.browserLoaded(browser, false, page);
    browser.reload();
    await reloaded;
  };
  await reload();
  await assertStealth("Automatic mode during page load");
  await service.toggleSiteForBrowser(browser);
  is((await catalog.getBrandDarkSite(brand.uuid, target.siteKey)).mode, "off", "The toggle saves an exclusion");
  is(bc.stealthDarkConfig, "", "The exclusion clears the paint configuration");
  await BrowserTestUtils.waitForCondition(async () => (await sample()).body === light.body, "Off paints light");
  await service.resetSiteConfig(target);
  await assertStealth("Reset to automatic");
  await SpecialPowers.pushPrefEnv({ set: [[STEALTH_UNDER_RFP_PREF, false]] });
  is(bc.stealthDarkConfig, "", "Disabling automatic stealth releases paint while Website appearance stays Dark");

  await setMode("dynamic");
  await assertStealth("Dynamic");
  const before = await sample();
  const panel = document.getElementById("brandbrowser-darkmode-panel");
  const shown = BrowserTestUtils.waitForEvent(panel, "popupshown");
  document.getElementById("brandbrowser-darkmode-menu-btn").click();
  await shown;
  const slider = panel.querySelector('[name="brightness"]');
  slider.value = 60;
  slider.dispatchEvent(new Event("input", { bubbles: true }));
  is(bc.stealthDarkConfig.split(",")[4], "60", "The preview reaches paint on the input event");
  is(service.getEffectiveConfigForBrowser(browser).config.brightness, 100, "The saved rule still has its old value");
  await BrowserTestUtils.waitForCondition(async () => (await sample()).body < before.body,
    "Dragging brightness darkens the painted body");
  Assert.deepEqual((await readProbe(browser)).styles, baseline.styles, "Live tuning preserves computed style");
  await BrowserTestUtils.waitForCondition(async () =>
    (await catalog.getBrandDarkSite(brand.uuid, target.siteKey)).brightness === 60, "Slider edit saved");
  const hidden = BrowserTestUtils.waitForEvent(panel, "popuphidden");
  panel.hidePopup();
  await hidden;

  await service.setSiteConfig({ ...target, config: { mode: "filter", brightness: 100 } });
  await assertStealth("Filter");
  is((await sample()).body, 0, "Filter maps white to black");
  await setMode("native");
  is(bc.stealthDarkConfig, "", "Native releases the paint configuration");
  await BrowserTestUtils.waitForCondition(async () => (await readProbe(browser)).prefersDark,
    "Native intentionally reveals Dark");
  // Reload in Native to exercise the parser and preload scanner as a positive control.
  await reload();
  await BrowserTestUtils.waitForCondition(() => new Set(hits).size === 4,
    "Each dark-only HTTP beacon is reachable when Dark is revealed");
});
