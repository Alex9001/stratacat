import { PrivateBrowsingUtils } from "resource://gre/modules/PrivateBrowsingUtils.sys.mjs";
import {
  UrlbarProvider,
  UrlbarUtils,
} from "moz-src:///browser/components/urlbar/UrlbarUtils.sys.mjs";
import { ProvidersManager } from "moz-src:///browser/components/urlbar/UrlbarProvidersManager.sys.mjs";
import { UrlbarResult } from "chrome://browser/content/urlbar/UrlbarResult.mjs";
import { BrandCatalog } from "resource:///modules/brandbrowser/BrandCatalog.sys.mjs";
import { BrandBookmarks } from "resource:///modules/brandbrowser/BrandBookmarks.sys.mjs";
import { BrandActivityStore } from "resource:///modules/brandbrowser/BrandActivityStore.sys.mjs";
import { BrandRouter } from "resource:///modules/brandbrowser/BrandRouter.sys.mjs";

function owner(context, controller) {
  const win = controller?.browserWindow ?? controller?.input?.window;
  if (win) {
    return BrandCatalog.getCachedBrand(BrandBookmarks.getActiveBrandUuidForWindow(win));
  }
  return BrandCatalog.getCachedBrandByContextId(context.brandUserContextId ?? context.userContextId);
}

export const BrandUrlbarProvider = new (class extends UrlbarProvider {
  queries = new WeakMap();
  get name() {
    return "BrandBrowser";
  }
  get type() {
    return UrlbarUtils.PROVIDER_TYPE.PROFILE;
  }
  getPriority() {
    return 0;
  }

  register() {
    this.manager = ProvidersManager.getInstanceForSap("urlbar");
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
    const sources = UrlbarUtils.RESULT_SOURCE;
    const restrictions = { "*": sources.BOOKMARKS, "^": sources.HISTORY, "%": sources.TABS };
    const input = context.searchString.trimStart();
    const prefix = input.match(/^([*^%])(?:\s+|$)/);
    const restrictedSource = context.restrictSource ?? context.searchMode?.source ??
      restrictions[prefix?.[1]] ??
      (context.sources?.length === 1 && Object.values(restrictions).includes(context.sources[0])
        ? context.sources[0] : null);
    const wantsSource = source => restrictedSource == null || restrictedSource === source;
    const query = (prefix ? input.slice(prefix[0].length) : input).trim().toLowerCase();
    const limit = context.maxResults || 10;
    const seen = new Set();
    const types = UrlbarUtils.RESULT_TYPE;
    const emit = (type, source, url, title) => {
      if (
        !current() ||
        !wantsSource(source) ||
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
      const windows = wantsSource(sources.TABS) ? Services.wm.getEnumerator("navigator:browser") : [];
      for (const win of windows) {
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
      const wantsBookmarks = wantsSource(sources.BOOKMARKS);
      const [items, history, bookmarks] = await Promise.all([
        wantsBookmarks ? BrandCatalog.listItems(brand.uuid) : [],
        wantsSource(sources.HISTORY)
          ? BrandActivityStore.searchHistory(brand.uuid, query, limit, { restorableOnly: true })
          : [],
        wantsBookmarks ? BrandBookmarks.listBookmarksForBrand(brand.uuid).catch(() => []) : [],
      ]);
      for (const item of items) {
        if (["pin", "bookmark", "pinnedApp"].includes(item.type)) {
          emit(types.URL, sources.BOOKMARKS, item.url, item.title);
        }
      }
      // A native bookmark may have moved while another source was loading.
      const root = BrandBookmarks.getCachedFolderGuid(brand.uuid);
      for (const item of bookmarks) {
        if (root && !BrandBookmarks.isHiddenInTree(root, item.id)) {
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
