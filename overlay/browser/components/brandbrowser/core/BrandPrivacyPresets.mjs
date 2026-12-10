import { normalizeEndpoint } from "./BrandEndpointPolicy.mjs";

const securityCollections = [
  "monitor/changes", "security-state/onecrl", "security-state/intermediates",
  "security-state/cert-revocations", "security-state/ct-logs", "blocklists/addons-bloomfilters",
  "blocklists/addons", "blocklists/gfx", "main/public-suffix-list", "main/query-stripping",
  "main/hijack-blocklists", "main/tracking-protection-lists", "main/anti-tracking-url-decoration",
  "main/url-classifier-skip-urls",
];
const dailyCollections = [
  ...securityCollections, "main/cookie-banner-rules-list", "main/password-recipes",
  "main/password-rules", "main/devtools-devices", "main/devtools-compatibility-browsers",
  "main/moz-essential-domain-fallbacks", "main/url-parser-default-unknown-schemes-interventions",
  "main/websites-with-shared-credential-backends", "main/language-dictionaries",
  "main/fingerprinting-protection-overrides", "main/webcompat-interventions",
];

export const PRESET_IDS = Object.freeze(["airgap", "vault", "daily", "open"]);
const allowedCollections = Object.freeze({
  airgap: "", vault: securityCollections.join(","), daily: dailyCollections.join(","), open: "*",
});

// patches/0020's Utils.baseAttachmentsURL() reads the Layer 3 pref
// stratacat.endpoints.remoteSettingsAttachments directly, only when
// stratacat.remoteSettings.enabled is true. Airgap masks the saved URL.
// URLs precede their enable switches so synchronous pref observers see the
// destination for the new tier when starting a service.
function buildPrefs(presetId, savedEndpoints) {
  const online = presetId !== "airgap";
  const open = presetId === "open";
  const daily = open || presetId === "daily";
  function endpoint(key, fallback = "") {
    try {
      return normalizeEndpoint(key, savedEndpoints?.[key] ?? "") || fallback;
    } catch {
      // A malformed value from an older profile must not interrupt startup.
      return fallback;
    }
  }
  const doh = online ? endpoint("dohUri") : "";
  const addonUpdateUrl = daily
    ? endpoint("addonUpdateUrl", "https://versioncheck.addons.mozilla.org/update/VersionCheck.php?reqVersion=%REQ_VERSION%&id=%ITEM_ID%&version=%ITEM_VERSION%&appID=%APP_ID%&appVersion=%APP_VERSION%&appOS=%APP_OS%&appABI=%APP_ABI%") : "";
  return {
    "stratacat.remoteSettings.allowedCollections": allowedCollections[presetId],
    "services.settings.server": online
      ? endpoint("remoteSettingsServer", "https://firefox.settings.services.mozilla.com/v1")
      : "https://remote-settings.stratacat.invalid/v1",
    "services.settings.poll_interval": online ? 86400 : -1,
    "stratacat.remoteSettings.enabled": online,
    "media.eme.enabled": open,
    "media.gmp-provider.enabled": open,
    "media.gmp-manager.updateEnabled": open,
    "media.gmp-gmpopenh264.enabled": open,
    "media.gmp-widevinecdm.enabled": open,
    "dom.webgpu.enabled": daily,
    "webgl.disabled": !daily,
    "extensions.webcompat.enable_shims": daily,
    "extensions.webcompat.perform_injections": daily,
    "dom.push.serverURL": open ? endpoint("pushServerUrl", "wss://push.services.mozilla.com/") : "",
    "dom.push.enabled": open,
    "dom.push.connection.enabled": open,
    "captivedetect.canonicalURL": open
      ? endpoint("captivePortalUrl", "http://detectportal.firefox.com/canonical.html") : "",
    "network.captive-portal-service.enabled": open,
    "network.connectivity-service.IPv4.url": open
      ? endpoint("connectivityIpv4Url", "http://detectportal.firefox.com/success.txt?ipv4") : "",
    "network.connectivity-service.IPv6.url": open
      ? endpoint("connectivityIpv6Url", "http://detectportal.firefox.com/success.txt?ipv6") : "",
    "network.connectivity-service.enabled": open,
    "network.trr.uri": doh,
    "network.trr.mode": doh ? 3 : 5,
    "geo.provider.network.url": daily
      ? endpoint("geoNetworkUrl", "https://www.googleapis.com/geolocation/v1/geolocate?key=%GOOGLE_LOCATION_SERVICE_API_KEY%") : "",
    "browser.safebrowsing.malware.enabled": online,
    "browser.safebrowsing.phishing.enabled": online,
    "browser.safebrowsing.blockedURIs.enabled": online,
    "browser.safebrowsing.downloads.enabled": online,
    "browser.safebrowsing.downloads.remote.enabled": open,
    "extensions.update.background.url": addonUpdateUrl,
    "extensions.update.url": addonUpdateUrl,
    "extensions.getAddons.get.url": daily
      ? endpoint("addonGetUrl", "https://services.addons.mozilla.org/api/v4/addons/search/?guid=%IDS%") : "",
    "extensions.update.enabled": daily,
    "extensions.getAddons.cache.enabled": daily,
  };
}

export const PRIVACY_PRESETS = Object.freeze(Object.fromEntries(PRESET_IDS.map(id => [
  id, Object.freeze({
    nameId: "brandbrowser-preset-" + id,
    descriptionId: "brandbrowser-preset-" + id + "-description",
    prefs: Object.freeze(buildPrefs(id, {})),
  }),
])));

export const PRESET_MANAGED_KEYS = Object.freeze(Object.keys(PRIVACY_PRESETS.airgap.prefs));

export function materializePresetPrefs(presetId, savedEndpoints = {}, _options = {}) {
  if (!PRESET_IDS.includes(presetId)) {
    throw new TypeError("Unknown privacy preset");
  }
  if (presetId === "airgap") {
    return { ...PRIVACY_PRESETS.airgap.prefs };
  }
  return buildPrefs(presetId, savedEndpoints);
}
