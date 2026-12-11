export const STEALTH_UNDER_RFP_PREF = "stratacat.darkMode.stealthUnderRfp";

export const DARK_MODES = Object.freeze(["off", "native", "dynamic", "filter"]);

export const DARK_SURFACE_PRESETS = Object.freeze({
  midnight: Object.freeze({ bgHex: "#14171f", fgHex: "#e8edf5" }),
  obsidian: Object.freeze({ bgHex: "#181a1b", fgHex: "#e8e6e3" }),
  amoled: Object.freeze({ bgHex: "#000000", fgHex: "#e6e6e6" }),
  slate: Object.freeze({ bgHex: "#1e232b", fgHex: "#e2e8f0" }),
  warm: Object.freeze({ bgHex: "#1c1917", fgHex: "#e7e1d8" }),
});

export const DEFAULT_DARK_CONFIG = Object.freeze({
  mode: "off",
  surface: "midnight",
  ...DARK_SURFACE_PRESETS.midnight,
  brightness: 100,
  contrast: 100,
  sepia: 0,
  grayscale: 0,
  imageBrightness: 92,
  autoSkipDark: true,
});

const SLIDER_RANGES = {
  brightness: [50, 150],
  contrast: [50, 150],
  sepia: [0, 100],
  grayscale: [0, 100],
  imageBrightness: [50, 100],
};

export function normalizeHexColor(raw, fallback) {
  const hex = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (/^#[0-9a-f]{6}$/.test(hex)) {
    return hex;
  }
  if (/^#[0-9a-f]{3}$/.test(hex)) {
    return "#" + [...hex.slice(1)].map(digit => digit + digit).join("");
  }
  return fallback;
}

function isSurface(value) {
  return typeof value === "string" &&
    (value === "custom" || Object.hasOwn(DARK_SURFACE_PRESETS, value));
}

function normalizeSlider(raw, min, max, fallback) {
  const number = typeof raw === "string" && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(raw.trim())
    ? Number(raw)
    : raw;
  return Number.isFinite(number) ? Math.min(max, Math.max(min, Math.round(number))) : fallback;
}

export function normalizeDarkConfig(raw, fallback = DEFAULT_DARK_CONFIG) {
  const fallbackSurface = isSurface(fallback?.surface) ? fallback.surface : DEFAULT_DARK_CONFIG.surface;
  const surface = isSurface(raw?.surface) ? raw.surface : fallbackSurface;
  const preset = DARK_SURFACE_PRESETS[surface] ?? DARK_SURFACE_PRESETS.midnight;
  const inheritColors = surface === fallbackSurface || surface === "custom";
  const config = {
    mode: DARK_MODES.includes(raw?.mode) ? raw.mode
      : DARK_MODES.includes(fallback?.mode) ? fallback.mode : DEFAULT_DARK_CONFIG.mode,
    surface,
    bgHex: normalizeHexColor(raw?.bgHex,
      inheritColors ? normalizeHexColor(fallback?.bgHex, preset.bgHex) : preset.bgHex),
    fgHex: normalizeHexColor(raw?.fgHex,
      inheritColors ? normalizeHexColor(fallback?.fgHex, preset.fgHex) : preset.fgHex),
  };
  for (const [key, [min, max]] of Object.entries(SLIDER_RANGES)) {
    config[key] = normalizeSlider(raw?.[key], min, max,
      normalizeSlider(fallback?.[key], min, max, DEFAULT_DARK_CONFIG[key]));
  }
  config.autoSkipDark = typeof raw?.autoSkipDark === "boolean" ? raw.autoSkipDark
    : typeof fallback?.autoSkipDark === "boolean" ? fallback.autoSkipDark : DEFAULT_DARK_CONFIG.autoSkipDark;
  return config;
}

export function serializeStealthDarkConfig(config, revision = 1) {
  if (config?.mode !== "dynamic" && config?.mode !== "filter") {
    return "";
  }
  const normalized = normalizeDarkConfig(config);
  return "v1:" + [
    normalized.mode === "dynamic" ? 1 : 2, Number(normalized.autoSkipDark),
    normalized.bgHex.slice(1), normalized.fgHex.slice(1),
    normalized.brightness, normalized.contrast, normalized.sepia, normalized.grayscale,
    normalized.imageBrightness, revision >>> 0,
  ].join(",");
}

export function canonicalizeSiteKey(input) {
  if (typeof input !== "string" || !input.trim()) {
    return null;
  }
  let address = input.trim();
  if (!/^https?:\/\//i.test(address)) {
    const barePort = /^(?:[^:/?#@]+\.[^:/?#@]*|localhost):\d+(?:[/?#]|$)/i;
    if ((/^[a-z][a-z\d+.-]*:/i.test(address) && !barePort.test(address)) ||
        /^[/?#\\]/.test(address)) {
      return null;
    }
    address = "https://" + address;
  }
  try {
    return new URL(address).hostname.toLowerCase().replace(/\.$/, "") || null;
  } catch {
    return null;
  }
}

export function resolveEffectiveDarkConfig({ profileDefault, brandDefault, siteRule } = {}) {
  let config = normalizeDarkConfig(profileDefault);
  const hasBrandDefault = brandDefault != null;
  const hasSiteRule = siteRule != null;
  if (hasBrandDefault) {
    config = normalizeDarkConfig(brandDefault, config);
  }
  if (hasSiteRule) {
    config = normalizeDarkConfig(siteRule, config);
  }
  return {
    config,
    source: hasSiteRule ? "site" : hasBrandDefault ? "brand" : "profile",
    hasSiteRule,
    hasBrandDefault,
  };
}

export function isDarkModeActive(config) {
  const mode = config && typeof config === "object" ? config.mode : undefined;
  return DARK_MODES.includes(mode) && mode !== "off";
}
