import { PrivateBrowsingUtils } from "resource://gre/modules/PrivateBrowsingUtils.sys.mjs";
import { BrandCatalog } from "resource:///modules/brandbrowser/BrandCatalog.sys.mjs";
import { BrandActivityStore } from "resource:///modules/brandbrowser/BrandActivityStore.sys.mjs";
import { BrandRouter } from "resource:///modules/brandbrowser/BrandRouter.sys.mjs";

// Some ESR packages expose these through browser resource aliases. The source
// build uses moz-src for the manager and chrome for the result constructor.
function importUrlbar(alias, packaged, fallback) {
  try {
    return ChromeUtils.importESModule(alias);
  } catch (error) {
    if (
      error.result !== Cr.NS_ERROR_FILE_NOT_FOUND &&
      error.result !== Cr.NS_ERROR_NOT_AVAILABLE &&
      !String(error).includes("load")
    ) {
      throw error;
    }
    return fallback ? importUrlbar(packaged, fallback) : ChromeUtils.importESModule(packaged);
  }
}
const { UrlbarProvider, UrlbarUtils } = importUrlbar(
  "resource:///modules/UrlbarUtils.sys.mjs",
  "moz-src:///browser/components/urlbar/UrlbarUtils.sys.mjs",
);
const managers = importUrlbar(
  "resource:///modules/UrlbarProvidersManager.sys.mjs",
  "moz-src:///browser/components/urlbar/UrlbarProvidersManager.sys.mjs",
);
const { UrlbarResult } = importUrlbar(
  "resource:///modules/UrlbarResult.sys.mjs",
  "moz-src:///browser/components/urlbar/UrlbarResult.sys.mjs",
  "chrome://browser/content/urlbar/UrlbarResult.mjs",
);

const urlbarConstants = UrlbarUtils.RESULT_TYPE ? UrlbarUtils :
  ChromeUtils.importESModule("chrome://browser/content/urlbar/UrlbarShared.mjs").UrlbarShared;

function owner(context, controller) {
  const win = controller?.browserWindow ?? controller?.input?.window;
  const id = win
    ? BrandRouter.getWindowUserContextId(win)
    : (context.brandUserContextId ?? context.userContextId);
  return BrandCatalog.getCachedBrandByContextId(id);
}

export const BrandUrlbarProvider = new (class extends UrlbarProvider {
  queries = new WeakMap();
  get name() {
    return "BrandBrowser";
  }
  get type() {
    return urlbarConstants.PROVIDER_TYPE.PROFILE;
  }
  getPriority() {
    return 0;
  }

  register() {
    this.manager =
      managers.UrlbarProvidersManager ??
      managers.ProvidersManager.getInstanceForSap("urlbar");
    this.manager.registerProvider(this);
  }
  unregister() {
    this.manager?.unregisterProvider(this);
  }
  async isActive(context, controller) {
    return !context.isPrivate && !!owner(context, controller);
  }
  cancelQuery(context) {
    this.queries.delete(context);
  }

  async startQuery(context, add, controller) {
    const brand = owner(context, controller);
    if (
      context.isPrivate ||
      !brand ||
      BrandRouter.isContextBlocked(brand.userContextId)
    ) {
      return;
    }
    const token = {};
    this.queries.set(context, token);
    const current = () =>
      this.queries.get(context) === token &&
      owner(context, controller)?.uuid === brand.uuid &&
      !BrandRouter.isContextBlocked(brand.userContextId);
    const query = context.searchString.trim().toLowerCase();
    const limit = context.maxResults || 10;
    const seen = new Set();
    const types = urlbarConstants.RESULT_TYPE;
    const sources = urlbarConstants.RESULT_SOURCE;
    const emit = (type, source, url, title) => {
      if (
        !current() ||
        seen.size >= limit ||
        seen.has(url) ||
        !/^https?:\/\//i.test(url) ||
        ![url, title].some((v) => v?.toLowerCase().includes(query))
      ) {
        return;
      }
      // With global Places suggestions disabled, the manager accepts OTHER_LOCAL
      // for ordinary queries. In scoped search modes it requires the native source.
      if (context.sources && !context.sources.includes(source)) {
        if (!context.sources.includes(sources.OTHER_LOCAL)) {
          return;
        }
        source = sources.OTHER_LOCAL;
      }
      seen.add(url);
      const payload = { url, title: title || url };
      if (type === types.TAB_SWITCH) {
        if (UrlbarUtils.getUserContextData) {
          payload.userContext = UrlbarUtils.getUserContextData(brand.userContextId);
        } else {
          payload.userContextId = brand.userContextId;
        }
      }
      const result = UrlbarResult.length > 1
        ? new UrlbarResult(type, source, payload)
        : new UrlbarResult({ type, source, payload });
      add(this, result);
    };
    try {
      for (const win of Services.wm.getEnumerator("navigator:browser")) {
        if (PrivateBrowsingUtils.isWindowPrivate(win)) {
          continue;
        }
        for (const tab of win.gBrowser?.tabs ?? []) {
          const browser = tab.linkedBrowser;
          if (
            Number(tab.userContextId) === brand.userContextId &&
            !tab.closing &&
            !browser?.browsingContext?.originAttributes?.privateBrowsingId
          ) {
            emit(
              types.TAB_SWITCH,
              sources.TABS,
              browser?.currentURI?.spec,
              tab.label,
            );
          }
        }
      }
      const [items, history] = await Promise.all([
        BrandCatalog.listItems(brand.uuid),
        BrandActivityStore.searchHistory(brand.uuid, query, limit),
      ]);
      for (const item of items) {
        if (["pin", "bookmark", "pinnedApp"].includes(item.type)) {
          emit(types.URL, sources.BOOKMARKS, item.url, item.title);
        }
      }
      for (const visit of history) {
        emit(types.URL, sources.HISTORY, visit.url, visit.title);
      }
    } finally {
      if (this.queries.get(context) === token) {
        this.queries.delete(context);
      }
    }
  }
})();
