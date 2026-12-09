import { Downloads } from "resource://gre/modules/Downloads.sys.mjs";
import { setTimeout } from "resource://gre/modules/Timer.sys.mjs";
import { BrandCatalog } from "resource:///modules/brandbrowser/BrandCatalog.sys.mjs";
import { BrandBookmarks } from "resource:///modules/brandbrowser/BrandBookmarks.sys.mjs";
import { BrandActivityStore } from "resource:///modules/brandbrowser/BrandActivityStore.sys.mjs";
import { BrandTunnelManager } from "resource:///modules/brandbrowser/BrandTunnelManager.sys.mjs";
import { BrandRouter } from "resource:///modules/brandbrowser/BrandRouter.sys.mjs";

function userContextIdForTab(tab) {
  return Number(
    tab?.userContextId ??
      tab?.linkedBrowser?.browsingContext?.originAttributes?.userContextId ??
      tab?.getAttribute?.("usercontextid") ??
      0,
  );
}

function errorText(error) {
  if (!error) {
    return "Unknown error";
  }
  return error.stack || error.message || String(error);
}

function describeClearDataFlags(flags) {
  let names = [];
  for (let name of Object.getOwnPropertyNames(Ci.nsIClearDataService)) {
    if (!name.startsWith("CLEAR_") || name == "CLEAR_ALL") {
      continue;
    }
    let value = Ci.nsIClearDataService[name];
    if (typeof value == "number" && value != 0 && (flags & value) == value) {
      names.push(name);
    }
  }
  return names;
}

function clearDataFromOriginAttributesPattern(pattern) {
  return new Promise((resolve) => {
    Services.clearData.deleteDataFromOriginAttributesPattern(pattern, {
      onDataDeleted: resolve,
      QueryInterface: ChromeUtils.generateQI(["nsIClearDataCallback"]),
    });
  });
}

function sessionStateUserContextId(state) {
  return Number(
    state?.userContextId ?? state?.state?.userContextId ?? 0,
  );
}

function closedWindowContainsContext(windowState, userContextId) {
  return (windowState?.tabs ?? []).some(
    (tab) => sessionStateUserContextId(tab) === userContextId,
  );
}

export const BrandDeletionService = {
  _initPromise: null,
  _pendingDeletions: new Map(),
  _clearData: clearDataFromOriginAttributesPattern,

  async init() {
    if (!this._initPromise) {
      this._initPromise = this._init();
    }
    return this._initPromise;
  },

  async _init() {
    await BrandCatalog.init();
    await this.retryPendingDeletions();
  },

  async deleteBrand(uuid) {
    if (!this._pendingDeletions.has(uuid)) {
      const promise = this._beginDeletion(uuid).finally(() =>
        this._pendingDeletions.delete(uuid),
      );
      this._pendingDeletions.set(uuid, promise);
    }
    return this._pendingDeletions.get(uuid);
  },

  async _beginDeletion(uuid) {
    const brand = await BrandCatalog.getBrand(uuid);
    if (!brand) {
      if (
        (await BrandCatalog.getRetirementTombstone(uuid))?.state === "deleted"
      ) {
        return { uuid, deleted: true };
      }
      throw new Error("Unknown brand");
    }
    await BrandCatalog.writeRetirementTombstone(brand);
    return this._executeDeletionPipeline(brand);
  },

  async retryPendingDeletions() {
    await BrandCatalog.init();
    let tombstones = await BrandCatalog.listRetirementTombstones([
      "deleting",
      "failed",
    ]);
    let results = [];
    for (let tombstone of tombstones) {
      if (!tombstone?.uuid || this._pendingDeletions.has(tombstone.uuid)) {
        continue;
      }
      let promise = this._executeDeletionPipeline(tombstone, { resumed: true });
      this._pendingDeletions.set(tombstone.uuid, promise);
      try {
        results.push(await promise);
      } catch (ex) {
        console.error(
          `BrandDeletionService: pending deletion retry failed for ${tombstone.uuid}`,
          ex,
        );
      } finally {
        this._pendingDeletions.delete(tombstone.uuid);
      }
    }
    return results;
  },

  async _executeDeletionPipeline(brand, { resumed = false } = {}) {
    if (!brand?.uuid) {
      throw new Error("Cannot delete a brand without a uuid");
    }
    let uuid = brand.uuid;
    let userContextId = Number(brand.userContextId ?? 0);
    try {
      if (resumed) {
        await BrandCatalog.markRetirementTombstoneState(uuid, "deleting", {
          incrementAttempts: true,
        });
      }

      if (userContextId) {
        BrandRouter.blockContext(userContextId, "brand-deletion");
      }

      await BrandTunnelManager.stopTunnel(uuid, { reason: "brand-deletion" });
      await this.closeBrandTabsAndPopups(userContextId, uuid);

      const downloads = await Downloads.getList(Downloads.ALL);
      for (const download of await downloads.getAll()) {
        if (download.source.userContextId === userContextId) {
          if (!download.stopped) {
            await download.cancel();
          }
          if (download.canceled) {
            await download.finalize(true);
          }
          await downloads.remove(download);
        }
      }

      let failedFlags = 0;
      if (userContextId) {
        failedFlags = await this._clearData({ userContextId });
      }
      if (failedFlags) {
        let names =
          describeClearDataFlags(failedFlags).join(", ") ||
          `0x${failedFlags.toString(16)}`;
        let clearError = new Error(`ClearDataService failed for ${names}`);
        clearError.failedFlags = failedFlags;
        throw clearError;
      }

      await this._clearMediaKeysAndZoom(brand);
      await this._scrubSessionStoreClosedTabs(userContextId);
      BrandRouter.clearClosedTabs(uuid);
      await BrandActivityStore.deleteBrandActivity(uuid);

      if (userContextId) {
        await this._retireContextualIdentity(userContextId);
      }

      await BrandBookmarks.deleteBrandFolder(uuid);
      // The catalog transaction cascades to brand_privacy.
      await BrandCatalog.finalizeBrandRemoval(uuid);
      BrandCatalog.syncPrivacyOverrides();
      return { uuid, userContextId, failedFlags: 0, deleted: true };
    } catch (ex) {
      let failedFlags = ex?.failedFlags ?? 0;
      await BrandCatalog.markRetirementTombstoneState(uuid, "failed", {
        lastError: errorText(ex),
        failedFlags,
        incrementAttempts: !resumed,
      }).catch((updateError) =>
        console.error(
          "BrandDeletionService: unable to update deletion tombstone",
          updateError,
        ),
      );
      BrandCatalog.notifyListeners("brands");
      throw ex;
    } finally {
      if (userContextId) {
        BrandRouter.unblockContext(userContextId, "brand-deletion");
      }
    }
  },

  async closeBrandTabsAndPopups(userContextId, uuid) {
    if (!userContextId) {
      return 0;
    }
    const popupLikeWindow = (window) => {
      let chromeHidden =
        window.document?.documentElement?.getAttribute?.("chromehidden") ?? "";
      return (
        chromeHidden.includes("extrachrome") ||
        window.toolbar?.visible === false
      );
    };
    const browserWindows = Array.from(
      Services.wm.getEnumerator("navigator:browser"),
    ).filter((window) => window.gBrowser);
    let normalWindowCount = browserWindows.filter(
      (window) => !popupLikeWindow(window),
    ).length;
    let closed = 0;
    for (let window of browserWindows) {
      let gBrowser = window.gBrowser;
      let tabs = Array.from(gBrowser.tabs);
      let brandTabs = tabs.filter(
        (tab) => userContextIdForTab(tab) == userContextId,
      );
      if (!brandTabs.length) {
        continue;
      }
      let popupLike = popupLikeWindow(window);
      let closeWindowWithLastTab = popupLike || normalWindowCount > 1;
      if (!closeWindowWithLastTab && brandTabs.length === tabs.length) {
        const survivor = BrandCatalog.getCachedBrands().find(
          (brand) =>
            brand.uuid !== uuid &&
            brand.userContextId !== userContextId &&
            !brand.archived &&
            !BrandCatalog.isDeletionPendingCached(brand.uuid),
        );
        // Keep a tab in the context the brand controller will switch to.
        gBrowser.selectedTab = gBrowser.addTab("about:blank", {
          userContextId: survivor?.userContextId ?? 0,
          triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
        });
      }
      if (!popupLike && closeWindowWithLastTab && brandTabs.length === tabs.length) {
        // Window teardown can finish after we move on to the next window.
        normalWindowCount--;
      }
      for (let tab of brandTabs.reverse()) {
        gBrowser.removeTab(tab, {
          animate: false,
          skipPermitUnload: true,
          skipSessionStore: true,
          closeWindowWithLastTab,
        });
        closed++;
      }
    }
    return closed;
  },

  async _clearMediaKeysAndZoom(brand) {
    let userContextId = Number(brand.userContextId ?? 0);
    // Site-specific zoom is locked off at startup. Its per-tab value is
    // removed with the live and SessionStore tabs. Never erase shared host prefs.
    const root = PathUtils.join(PathUtils.profileDir, "gmp");
    if (!(await IOUtils.exists(root))) {
      return;
    }
    const service = Cc["@mozilla.org/gecko-media-plugin-service;1"].getService(
      Ci.mozIGeckoMediaPluginChromeService,
    );
    const platform = service.getStorageDir().path;
    const hosts = new Set();
    const nodes = [];
    for (const plugin of await IOUtils.getChildren(platform, {
      ignoreAbsent: true,
    })) {
      const ids = PathUtils.join(plugin, "id");
      for (const node of await IOUtils.getChildren(ids, {
        ignoreAbsent: true,
      })) {
        try {
          for (const field of ["origin", "topLevelOrigin"]) {
            const path = PathUtils.join(node, field);
            if (!(await IOUtils.exists(path))) {
              continue;
            }
            const origin = await IOUtils.readUTF8(path);
            const principal =
              Services.scriptSecurityManager.createContentPrincipalFromOrigin(
                origin,
              );
            if (principal.originAttributes.userContextId === userContextId) {
              hosts.add(principal.URI.host);
              nodes.push(node);
              break;
            }
          }
        } catch (ex) {
          console.error(
            "BrandDeletionService: unable to inspect media-key origin node",
            ex,
          );
        }
      }
    }
    for (const host of hosts) {
      try {
        service.forgetThisSite(host, JSON.stringify({ userContextId }));
      } catch (ex) {
        console.error(
          "BrandDeletionService: unable to retire media keys for host",
          ex,
        );
      }
    }
    // forgetThisSite dispatches to the GMP thread. Keep the tombstone pending
    // if that thread fails to remove the matching origin records.
    for (let attempt = 0; nodes.length && attempt < 50; attempt++) {
      if (
        !(await Promise.all(nodes.map((path) => IOUtils.exists(path)))).some(
          Boolean,
        )
      ) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (nodes.length) {
      throw new Error("Media key retirement is still pending");
    }
  },

  async _scrubSessionStoreClosedTabs(userContextId) {
    const { SessionStore } = ChromeUtils.importESModule(
      "resource:///modules/sessionstore/SessionStore.sys.mjs",
    );
    for (const win of Services.wm.getEnumerator("navigator:browser")) {
      if (win.closed || !(SessionStore.getWindowId?.(win) ?? win.__SSi)) {
        continue;
      }
      for (const closed of [...SessionStore.getClosedTabDataForWindow(win)]) {
        if (Number(closed.state?.userContextId) === userContextId) {
          try {
            SessionStore.forgetClosedTabById(closed.closedId, win);
          } catch (ex) {
            console.error(
              "BrandDeletionService: unable to forget closed tab",
              ex,
            );
          }
        }
      }
    }
    for (const closedWindow of [...SessionStore.getClosedWindowData()]) {
      if (
        closedWindowContainsContext(closedWindow, userContextId) &&
        closedWindow.closedId != null
      ) {
        SessionStore.forgetClosedWindowById(closedWindow.closedId);
      }
    }
    for (const closed of [
      ...SessionStore.getClosedTabDataFromClosedWindows(),
    ]) {
      if (Number(closed.state?.userContextId) === userContextId) {
        try {
          SessionStore.forgetClosedTabById(closed.closedId, {
            sourceClosedId: closed.sourceClosedId,
          });
        } catch (ex) {
          console.error(
            "BrandDeletionService: unable to forget closed-window tab",
            ex,
          );
        }
      }
    }
  },

  async _retireContextualIdentity(userContextId) {
    const { ContextualIdentityService } = ChromeUtils.importESModule(
      "resource://gre/modules/ContextualIdentityService.sys.mjs",
    );
    try {
      if (ContextualIdentityService.getPublicIdentityFromId?.(userContextId)) {
        ContextualIdentityService.remove(userContextId);
        if (typeof ContextualIdentityService.flushNow == "function") {
          await ContextualIdentityService.flushNow();
        } else {
          ContextualIdentityService._saver?.disarm?.();
          if (typeof ContextualIdentityService.save == "function") {
            await ContextualIdentityService.save();
          }
        }
      }
    } catch (ex) {
      console.error(
        `BrandDeletionService: contextual identity ${userContextId} could not be retired`,
        ex,
      );
      throw ex;
    }
  },

  async shutdown() {
    await Promise.allSettled(Array.from(this._pendingDeletions.values()));
    this._initPromise = null;
  },
};
