import { AsyncShutdown } from "resource://gre/modules/AsyncShutdown.sys.mjs";
import {
  BrandBackendAdapter,
  BrandCatalog,
} from "resource:///modules/brandbrowser/BrandCatalog.sys.mjs";
import { BrandBookmarks } from "resource:///modules/brandbrowser/BrandBookmarks.sys.mjs";
import { BrandActivityStore } from "resource:///modules/brandbrowser/BrandActivityStore.sys.mjs";
import { BrandDeletionService } from "resource:///modules/brandbrowser/BrandDeletionService.sys.mjs";
import { BrandFileGuard } from "resource:///modules/brandbrowser/BrandFileGuard.sys.mjs";
import { BrandRouter } from "resource:///modules/brandbrowser/BrandRouter.sys.mjs";
import { BrandTabUnloader } from "resource:///modules/brandbrowser/BrandTabUnloader.sys.mjs";
import { BrandTunnelManager } from "resource:///modules/brandbrowser/BrandTunnelManager.sys.mjs";

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  AddonManager: "resource://gre/modules/AddonManager.sys.mjs",
  BuiltInThemes: "resource:///modules/BuiltInThemes.sys.mjs",
  BrandUrlbarProvider:
    "resource:///modules/brandbrowser/BrandUrlbarProvider.sys.mjs",
  BrandWindowController:
    "resource:///modules/brandbrowser/BrandWindowController.sys.mjs",
  BrandAgentManager:
    "resource:///modules/brandbrowser/BrandAgentManager.sys.mjs",
  BrandAgentServer:
    "resource:///modules/brandbrowser/BrandAgentServer.sys.mjs",
});
const windowTopic = "browser-delayed-startup-finished";
const locks = {
  "brandbrowser.guard_containers": true,
  "privacy.userContext.enabled": true,
  "privacy.userContext.ui.enabled": true,
  "permissions.isolateBy.userContext": true,
  "places.history.enabled": false,
  "layout.css.visited_links_enabled": false,
  "browser.zoom.siteSpecific": false,
  "signon.autofillForms": false,
  "network.proxy.failover_direct": false,
  "network.proxy.allow_hijacking_localhost": false,
  "network.proxy.socks_remote_dns": true,
  "network.trr.mode": 5,
  "network.http.http3.enable": false,
  "network.dns.disablePrefetch": true,
  "network.prefetch-next": false,
  "network.predictor.enabled": false,
  "network.http.speculative-parallel-limit": 0,
  "media.peerconnection.ice.default_address_only": true,
  "media.peerconnection.ice.proxy_only_if_behind_proxy": true,
  "media.peerconnection.ice.no_host": true,
  "browser.urlbar.suggest.openpage": false,
  "browser.urlbar.suggest.bookmark": false,
  "browser.urlbar.suggest.history": false,
  "browser.urlbar.suggest.topsites": false,
  "browser.urlbar.suggest.engines": false,
  "browser.urlbar.suggest.quickactions": false,
  "browser.urlbar.quicksuggest.enabled": false,
  "browser.urlbar.quicksuggest.online.enabled": false,
  "browser.urlbar.trending.featureGate": false,
  "browser.urlbar.weather.featureGate": false,

  "browser.ml.enable": false,
  "browser.ml.chat.enabled": false,
  "browser.ml.chat.sidebar": false,
  "browser.ml.chat.page": false,
  "browser.ml.chat.menu": false,
  "browser.ml.chat.shortcuts": false,
  "browser.ml.linkPreview.enabled": false,
  "browser.smartwindow.enabled": false,
  "browser.tabs.groups.smart.enabled": false,
  "browser.tabs.groups.smart.userEnabled": false,
  "browser.preferences.aiControls": false,
  "browser.ai.control.default": "blocked",
  "browser.ai.control.sidebarChatbot": "blocked",
  "browser.ai.control.smartTabGroups": "blocked",
  "browser.ai.control.linkPreviewKeyPoints": "blocked",
  "browser.ai.control.smartWindow": "blocked",
  "browser.ai.control.pdfjsAltText": "blocked",
  "browser.ai.control.translations": "blocked",
  "extensions.ml.enabled": false,
  "pdfjs.enableAltText": false,
  "pdfjs.enableAltTextModelDownload": false,
  "browser.translations.enable": false,

  "browser.preferences.experimental.hidden": true,
  "browser.preferences.moreFromMozilla": false,
  "browser.settings-redesign.promo.dismissed": true,
  "nimbus.rollouts.enabled": false,
  "app.normandy.enabled": false,
  "app.shield.optoutstudies.enabled": false,
  "toolkit.telemetry.unified": false,
  "toolkit.telemetry.enabled": false,
  "toolkit.telemetry.archive.enabled": false,
  "datareporting.healthreport.uploadEnabled": false,
  "datareporting.policy.dataSubmissionEnabled": false,
  "datareporting.usage.uploadEnabled": false,
  "browser.ping-centre.telemetry": false,
  "browser.discovery.enabled": false,
  "extensions.pocket.enabled": false,
  "extensions.getAddons.showPane": false,
  "extensions.htmlaboutaddons.recommendations.enabled": false,
  "extensions.htmlaboutaddons.local_model_management": false,
  "browser.shopping.experience2023.enabled": false,
  "browser.vpn_promo.enabled": false,
  "browser.ipProtection.enabled": false,
  "browser.newtabpage.enabled": false,
  "browser.startup.homepage.abouthome_cache.enabled": false,
  "sidebar.main.tools": "",
};

export const BrandBrowserGlue = {
  _ready: null,
  _windows: new WeakMap(),
  init() {
    if (!this._ready) {
      this._ready = this._init();
    }
    return this._ready;
  },
  async _init() {
    const branch = Services.prefs.getDefaultBranch("");
    branch.setBoolPref("brandbrowser.agent.enabled", false);
    for (const [name, value] of Object.entries(locks)) {
      if (Services.prefs.prefIsLocked(name)) {
        Services.prefs.unlockPref(name);
      }
      if (typeof value === "boolean") {
        branch.setBoolPref(name, value);
      } else if (typeof value === "string") {
        branch.setStringPref(name, value);
      } else {
        branch.setIntPref(name, value);
      }
      Services.prefs.lockPref(name);
    }
    BrandTunnelManager.registerFilter();
    BrandCatalog.primeRetiredContexts();
    Services.obs.addObserver(this, windowTopic);
    AsyncShutdown.profileChangeTeardown.addBlocker(
      "Brand Browser services",
      () => this.shutdown(),
    );
    const attempt = async (label, operation) => {
      try {
        await operation();
      } catch (ex) {
        console.error(`BrandBrowserGlue: ${label} initialization failed`, ex);
      }
    };
    BrandBookmarks.armBrowserPlacesWait();
    await attempt("BrandCatalog", () => BrandCatalog.init());
    await attempt("BrandBookmarks", () => BrandBookmarks.init());
    await attempt("BrandRouter", () => BrandRouter.init());
    await attempt("BrandDeletionService", () => BrandDeletionService.init());
    await attempt("BrandFileGuard", () => BrandFileGuard.init());
    await attempt("BrandActivityStore", () => BrandActivityStore.init());
    await attempt("BrandTunnelManager", () => BrandTunnelManager.init());
    await attempt("BrandTabUnloader", () => BrandTabUnloader.init());
    await attempt("BrandAgentManager", () => lazy.BrandAgentManager.init());
    await attempt("BrandAgentServer", () => lazy.BrandAgentServer.init());
    await attempt("BrandUrlbarProvider", () => {
      this._provider = lazy.BrandUrlbarProvider;
      this._provider.register();
    });
    if (lazy.AddonManager.isReady) {
      await this._ensureDefaultThemeOnce();
    }
  },
  _ensureDefaultThemeOnce() {
    if (!this._defaultThemeReady) {
      this._defaultThemeReady = this._ensureDefaultTheme().catch((ex) => {
        console.error("BrandBrowserGlue: DefaultTheme initialization failed", ex);
      });
    }
    return this._defaultThemeReady;
  },
  async _ensureDefaultTheme() {
    const appliedPref = "brandbrowser.defaultThemeApplied";
    if (Services.prefs.getBoolPref(appliedPref, false)) {
      return;
    }
    const themeId = "cyber-brand@cyberbrand.net";
    const activeThemeId = Services.prefs.getStringPref(
      "extensions.activeThemeID",
      "default-theme@mozilla.org",
    );
    if (
      activeThemeId !== "default-theme@mozilla.org" &&
      activeThemeId !== themeId
    ) {
      Services.prefs.setBoolPref(appliedPref, true);
      return;
    }
    await lazy.AddonManager.readyPromise;
    await lazy.BuiltInThemes.ensureBuiltInThemes();
    const addon = await lazy.AddonManager.getAddonByID(themeId);
    if (addon && !addon.isActive) {
      await addon.enable();
    }
    if (addon?.isActive) {
      Services.prefs.setBoolPref(appliedPref, true);
    }
  },
  observe(win, topic) {
    if (topic === windowTopic) {
      this.onWindowDelayedStartup(win).catch(console.error);
    }
  },
  onWindowDelayedStartup(win) {
    if (!this._windows.has(win)) {
      this._windows.set(
        win,
        this.init().then(async () => {
          if (win.closed) {
            return null;
          }
          if (win.document) {
            await this._ensureDefaultThemeOnce();
          }
          BrandRouter.attachWindow(win);
          BrandActivityStore.attachWindow(win);
          BrandTabUnloader.attachWindow(win);
          const controller = await lazy.BrandWindowController.attach(win, BrandBackendAdapter);
          if (controller && !win.closed) {
            const refreshBookmarks = () => {
              if (controller.destroyed || win.closed) {
                return;
              }
              BrandBackendAdapter.onBrandSwitched(
                win, BrandBookmarks.getActiveBrandUuidForWindow(win)
              ).catch(console.error);
            };
            // TabSelect fires inside switchBrand, before the controller commits the UUID.
            controller.listen(win.gBrowser.tabContainer, "TabSelect", () =>
              win.queueMicrotask(refreshBookmarks)
            );
            refreshBookmarks();
          }
          return controller;
        }),
      );
    }
    return this._windows.get(win);
  },
  getWindowController(win) {
    return this._windows.get(win) ?? null;
  },
  shutdown() {
    return (this._shutdownPromise ??= this._shutdown());
  },
  async _shutdown() {
    Services.obs.removeObserver(this, windowTopic);
    // Initialization can still be waiting for the browser's Places startup.
    BrandBookmarks.cancelBrowserPlacesWait();
    await this._ready?.catch(console.error);
    try {
      await lazy.BrandAgentServer?.shutdown?.();
    } catch (ex) {
      console.error("BrandBrowserGlue: BrandAgentServer shutdown failed", ex);
    }
    try {
      await lazy.BrandAgentManager?.shutdown?.();
    } catch (ex) {
      console.error("BrandBrowserGlue: BrandAgentManager shutdown failed", ex);
    }
    BrandFileGuard.shutdown();
    BrandRouter.shutdown();
    BrandTabUnloader.shutdown();
    this._provider?.unregister();
    await BrandDeletionService.shutdown();
    await BrandTunnelManager.shutdown();
    await BrandActivityStore.shutdown();
    await BrandBookmarks.shutdown();
    await BrandCatalog.shutdown();
  },
};
