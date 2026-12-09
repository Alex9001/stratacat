/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

const CONFIG_PREF = "stratacat.imageSearch.config";

export const BUILTIN_IMAGE_SEARCH_SERVICES = Object.freeze(
  [
    {
      id: "google-lens",
      name: "Google Lens",
      urlTemplate: "https://lens.google.com/uploadbyurl?url={url}",
      enabled: true,
    },
    {
      id: "yandex",
      name: "Yandex Images",
      urlTemplate: "https://yandex.com/images/search?rpt=imageview&url={url}",
      enabled: false,
    },
    {
      id: "tineye",
      name: "TinEye",
      urlTemplate: "https://tineye.com/search?url={url}",
      enabled: false,
    },
    {
      id: "bing",
      name: "Bing Visual Search",
      urlTemplate: "https://www.bing.com/images/search?view=detailv2&iss=sbi&q=imgurl:{url}",
      enabled: false,
    },
    {
      id: "saucenao",
      name: "SauceNAO",
      urlTemplate: "https://saucenao.com/search.php?url={url}",
      enabled: false,
    },
    {
      id: "iqdb",
      name: "IQDB",
      urlTemplate: "https://iqdb.org/?url={url}",
      enabled: false,
    },
  ].map(service => Object.freeze({ ...service, builtin: true })),
);

function isHttpUrl(url) {
  const protocol = typeof url === "string" ? URL.parse(url)?.protocol : null;
  return protocol === "http:" || protocol === "https:";
}

export function buildImageSearchUrl(service, imageUrl) {
  const template = service?.urlTemplate;
  if (typeof template !== "string" || !template.includes("{url}") ||
      !isHttpUrl(imageUrl) || !imageUrl.isWellFormed()) {
    return null;
  }
  const url = template.trim().replaceAll("{url}", encodeURIComponent(imageUrl));
  return isHttpUrl(url) ? url : null;
}

export function validateCustomImageSearchService(service) {
  return typeof service?.name === "string" && Boolean(service.name.trim()) &&
    buildImageSearchUrl(service, "https://example.com/image.png") !== null;
}

/**
 * Read a stored service array or its JSON representation. Built-in metadata
 * comes from the presets and only its enabled state is configurable.
 */
export function normalizeImageSearchConfig(config) {
  if (typeof config === "string") {
    try {
      config = JSON.parse(config);
    } catch {
      config = null;
    }
  }
  const storedServices = new Map();
  if (Array.isArray(config)) {
    for (const service of config) {
      if (typeof service?.id === "string" && service.id.trim()) {
        storedServices.set(service.id, service);
      }
    }
  }
  const services = BUILTIN_IMAGE_SEARCH_SERVICES.map(service => {
    const enabled = storedServices.get(service.id)?.enabled;
    storedServices.delete(service.id);
    return { ...service, enabled: typeof enabled === "boolean" ? enabled : service.enabled };
  });
  for (const [id, service] of storedServices) {
    if (validateCustomImageSearchService(service)) {
      services.push({
        id,
        name: service.name.trim(),
        urlTemplate: service.urlTemplate.trim(),
        enabled: service.enabled !== false,
        builtin: false,
      });
    }
  }
  return services;
}

export const BrandImageSearch = {
  getServices() {
    const stored = globalThis.Services?.prefs.getStringPref(CONFIG_PREF, "");
    return normalizeImageSearchConfig(stored);
  },

  getEnabledServices() {
    return this.getServices().filter(service => service.enabled);
  },

  canSearchImageUrl(imageUrl, config = this.getServices()) {
    const services = Array.isArray(config) ? config : normalizeImageSearchConfig(config);
    return services.some(service => service.enabled && buildImageSearchUrl(service, imageUrl));
  },

  setServiceEnabled(id, enabled) {
    const services = this.getServices();
    const service = services.find(candidate => candidate.id === id);
    if (!service) {
      return false;
    }
    service.enabled = Boolean(enabled);
    Services.prefs.setStringPref(CONFIG_PREF, JSON.stringify(services));
    return true;
  },

  addCustomService({ name, urlTemplate }) {
    if (!validateCustomImageSearchService({ name, urlTemplate })) {
      throw new TypeError("Expected a service name and an HTTP(S) template containing {url}");
    }
    const services = this.getServices();
    const uuid = Services.uuid.generateUUID().toString().slice(1, -1);
    const service = {
      id: "custom-" + uuid,
      name: name.trim(),
      urlTemplate: urlTemplate.trim(),
      enabled: true,
      builtin: false,
    };
    services.push(service);
    Services.prefs.setStringPref(CONFIG_PREF, JSON.stringify(services));
    return service;
  },

  removeCustomService(id) {
    const services = this.getServices();
    const index = services.findIndex(service => service.id === id && !service.builtin);
    if (index === -1) {
      return false;
    }
    services.splice(index, 1);
    Services.prefs.setStringPref(CONFIG_PREF, JSON.stringify(services));
    return true;
  },

  resetDefaults() {
    Services.prefs.clearUserPref(CONFIG_PREF);
  },

  buildSearchUrl: buildImageSearchUrl,

  searchImage(win, service, imageUrl, { userContextId } = {}) {
    const url = this.buildSearchUrl(service, imageUrl);
    if (!url || !globalThis.Services?.scriptSecurityManager) {
      return false;
    }
    if (userContextId == null) {
      const tab = win.gBrowser?.selectedTab;
      userContextId = Number(tab?.userContextId ?? tab?.getAttribute?.("usercontextid")) || 0;
      if (!userContextId && typeof ChromeUtils !== "undefined") {
        const { BrandRouter } = ChromeUtils.importESModule(
          "resource:///modules/brandbrowser/BrandRouter.sys.mjs",
        );
        userContextId = BrandRouter.activeWindowUserContextId(win);
      }
    }
    const options = {
      userContextId,
      triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
    };
    if (typeof win.openTrustedLinkIn === "function") {
      win.openTrustedLinkIn(url, "tab", options);
    } else {
      win.gBrowser.addTab(url, options);
    }
    return true;
  },
};
