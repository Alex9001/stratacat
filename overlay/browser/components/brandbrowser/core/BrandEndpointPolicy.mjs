// Gecko prefs whose values depend on each saved endpoint. Remote Settings
// reads the attachment override directly from its stratacat.endpoints pref.
export const ENDPOINT_PREF_KEYS = Object.freeze({
  remoteSettingsServer: ["services.settings.server"],
  remoteSettingsAttachments: [],
  geoNetworkUrl: ["geo.provider.network.url"],
  pushServerUrl: ["dom.push.serverURL"],
  captivePortalUrl: ["captivedetect.canonicalURL"],
  connectivityIpv4Url: ["network.connectivity-service.IPv4.url"],
  connectivityIpv6Url: ["network.connectivity-service.IPv6.url"],
  dohUri: ["network.trr.uri", "network.trr.mode"],
  addonUpdateUrl: ["extensions.update.url", "extensions.update.background.url"],
  addonGetUrl: ["extensions.getAddons.get.url"],
});
export const ENDPOINT_KEYS = Object.freeze(Object.keys(ENDPOINT_PREF_KEYS));

const probeEndpoints = new Set(["captivePortalUrl", "connectivityIpv4Url", "connectivityIpv6Url"]);

function parseAddress(value) {
  // Check the spelling before URL parses it: URL accepts embedded tabs,
  // backslashes, empty credentials and even authorities with missing slashes.
  if (typeof value !== "string" || /[\s\p{Cc}\\"'<>#]|%(?:0[0-9a-f]|1[0-9a-f]|7f)/iu.test(value) ||
      !/^[a-z]+:\/\/[^/?#@]+(?:[/?]|$)/i.test(value)) {
    throw new TypeError("Invalid service address");
  }
  const url = new URL(value);
  if (!/^(?:[a-z\d._-]+|\[[a-f\d:.]+\])$/i.test(url.hostname) || /^[._-]+$/.test(url.hostname) ||
      url.port === "0" || url.username || url.password) {
    throw new TypeError("Invalid service authority");
  }
  return url;
}

export function normalizeEndpoint(key, value) {
  if (!ENDPOINT_KEYS.includes(key)) {
    throw new TypeError("Unknown endpoint");
  }
  if (value === "") {
    return "";
  }
  const url = parseAddress(value);
  if (key === "pushServerUrl" ? url.protocol !== "wss:" :
      !(url.protocol === "https:" || (probeEndpoints.has(key) && url.protocol === "http:"))) {
    throw new TypeError("Unsupported endpoint scheme");
  }
  if ((key === "remoteSettingsServer" || key === "remoteSettingsAttachments") && value.includes("?")) {
    throw new TypeError("Expected a Remote Settings base URL");
  }
  if (key === "remoteSettingsAttachments" && !url.pathname.endsWith("/")) {
    url.pathname += "/";
  }
  return key === "remoteSettingsServer" ? url.href.replace(/\/$/, "") : url.href;
}

export function normalizeRefererOrigin(value) {
  if (typeof value !== "string" || value.length > 256 ||
      !/^https?:\/\/(?:[a-z\d._-]+|\[[a-f\d:.]+\])(?::\d+)?\/?$/i.test(value)) {
    throw new TypeError("Expected an HTTP origin");
  }
  const origin = parseAddress(value).origin + "/";
  if (origin.length > 256) {
    throw new TypeError("Origin exceeds 256 bytes");
  }
  return origin;
}
