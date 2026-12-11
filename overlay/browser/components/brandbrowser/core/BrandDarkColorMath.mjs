import { normalizeDarkConfig } from "./BrandDarkModeSchema.mjs";

// CSS named colors, including the gray/grey aliases and rebeccapurple.
const NAMED_COLORS = new Map(`
aliceblue:f0f8ff antiquewhite:faebd7 aqua:00ffff aquamarine:7fffd4 azure:f0ffff
beige:f5f5dc bisque:ffe4c4 black:000000 blanchedalmond:ffebcd blue:0000ff
blueviolet:8a2be2 brown:a52a2a burlywood:deb887 cadetblue:5f9ea0 chartreuse:7fff00
chocolate:d2691e coral:ff7f50 cornflowerblue:6495ed cornsilk:fff8dc crimson:dc143c
cyan:00ffff darkblue:00008b darkcyan:008b8b darkgoldenrod:b8860b darkgray:a9a9a9
darkgreen:006400 darkgrey:a9a9a9 darkkhaki:bdb76b darkmagenta:8b008b darkolivegreen:556b2f
darkorange:ff8c00 darkorchid:9932cc darkred:8b0000 darksalmon:e9967a darkseagreen:8fbc8f
darkslateblue:483d8b darkslategray:2f4f4f darkslategrey:2f4f4f darkturquoise:00ced1
darkviolet:9400d3 deeppink:ff1493 deepskyblue:00bfff dimgray:696969 dimgrey:696969
dodgerblue:1e90ff firebrick:b22222 floralwhite:fffaf0 forestgreen:228b22 fuchsia:ff00ff
gainsboro:dcdcdc ghostwhite:f8f8ff gold:ffd700 goldenrod:daa520 gray:808080 green:008000
greenyellow:adff2f grey:808080 honeydew:f0fff0 hotpink:ff69b4 indianred:cd5c5c indigo:4b0082
ivory:fffff0 khaki:f0e68c lavender:e6e6fa lavenderblush:fff0f5 lawngreen:7cfc00
lemonchiffon:fffacd lightblue:add8e6 lightcoral:f08080 lightcyan:e0ffff
lightgoldenrodyellow:fafad2 lightgray:d3d3d3 lightgreen:90ee90 lightgrey:d3d3d3
lightpink:ffb6c1 lightsalmon:ffa07a lightseagreen:20b2aa lightskyblue:87cefa
lightslategray:778899 lightslategrey:778899 lightsteelblue:b0c4de lightyellow:ffffe0
lime:00ff00 limegreen:32cd32 linen:faf0e6 magenta:ff00ff maroon:800000
mediumaquamarine:66cdaa mediumblue:0000cd mediumorchid:ba55d3 mediumpurple:9370db
mediumseagreen:3cb371 mediumslateblue:7b68ee mediumspringgreen:00fa9a
mediumturquoise:48d1cc mediumvioletred:c71585 midnightblue:191970 mintcream:f5fffa
mistyrose:ffe4e1 moccasin:ffe4b5 navajowhite:ffdead navy:000080 oldlace:fdf5e6
olive:808000 olivedrab:6b8e23 orange:ffa500 orangered:ff4500 orchid:da70d6
palegoldenrod:eee8aa palegreen:98fb98 paleturquoise:afeeee palevioletred:db7093
papayawhip:ffefd5 peachpuff:ffdab9 peru:cd853f pink:ffc0cb plum:dda0dd powderblue:b0e0e6
purple:800080 rebeccapurple:663399 red:ff0000 rosybrown:bc8f8f royalblue:4169e1
saddlebrown:8b4513 salmon:fa8072 sandybrown:f4a460 seagreen:2e8b57 seashell:fff5ee
sienna:a0522d silver:c0c0c0 skyblue:87ceeb slateblue:6a5acd slategray:708090
slategrey:708090 snow:fffafa springgreen:00ff7f steelblue:4682b4 tan:d2b48c teal:008080
thistle:d8bfd8 tomato:ff6347 turquoise:40e0d0 violet:ee82ee wheat:f5deb3 white:ffffff
whitesmoke:f5f5f5 yellow:ffff00 yellowgreen:9acd32
`.trim().split(/\s+/).map(entry => entry.split(":")));

const CSS_NUMBER = String.raw`[+-]?(?:\d*\.\d+|\d+)(?:e[+-]?\d+)?`;
const NUMBER_UNIT = new RegExp(`^(${CSS_NUMBER})(%|deg|grad|rad|turn)?$`);
const RGB_TRIPLET = new RegExp(
  String.raw`^(${CSS_NUMBER})(?:\s*,\s*(${CSS_NUMBER})\s*,\s*(${CSS_NUMBER})|\s+(${CSS_NUMBER})\s+(${CSS_NUMBER}))$`, "i",
);

const clamp = (value, min = 0, max = 1) => Math.min(max, Math.max(min, value));
const wrapHue = hue => ((hue % 360) + 360) % 360;
const mix = (start, end, amount) => start + (end - start) * amount;

function parseHex(hex) {
  if (hex.length <= 4) {
    hex = [...hex].map(digit => digit + digit).join("");
  }
  return {
    r: Number.parseInt(hex.slice(0, 2), 16),
    g: Number.parseInt(hex.slice(2, 4), 16),
    b: Number.parseInt(hex.slice(4, 6), 16),
    a: hex.length === 8 ? Number.parseInt(hex.slice(6), 16) / 255 : 1,
  };
}

function component(token, percentScale, angles = false) {
  if (token === "none") {
    return 0;
  }
  const match = NUMBER_UNIT.exec(token);
  const number = Number(match?.[1]);
  if (!Number.isFinite(number)) {
    return NaN;
  }
  switch (match[2]) {
    case undefined: return number;
    case "%": return percentScale === undefined ? NaN : (number / 100) * percentScale;
    case "deg": return angles ? number : NaN;
    case "grad": return angles ? number * 0.9 : NaN;
    case "rad": return angles ? number * (180 / Math.PI) : NaN;
    case "turn": return angles ? (number % 1) * 360 : NaN;
  }
  return NaN;
}

function parseFunctionArgs(body, legacy) {
  if (body.includes(",")) {
    if (!legacy || body.includes("/") || /\bnone\b/.test(body)) {
      return null;
    }
    const args = body.split(",").map(value => value.trim());
    return args.length === 3 || args.length === 4 ? args : null;
  }
  const [channels, alpha, extra] = body.split("/");
  const args = channels.trim().split(/\s+/);
  if (args.length !== 3 || extra !== undefined) {
    return null;
  }
  if (alpha !== undefined) {
    args.push(alpha.trim());
  }
  return args;
}

// RGB channels are in the 0–255 range and alpha is in the 0–1 range.
export function parseBareRgbTriplet(str) {
  const match = typeof str === "string" && RGB_TRIPLET.exec(str.trim());
  if (!match) {
    return null;
  }
  const r = Number(match[1]);
  const g = Number(match[2] ?? match[4]);
  const b = Number(match[3] ?? match[5]);
  return [r, g, b].every(Number.isFinite)
    ? { r: clamp(r, 0, 255), g: clamp(g, 0, 255), b: clamp(b, 0, 255), a: 1 }
    : null;
}

export function parseCssColor(str) {
  if (typeof str !== "string") {
    return null;
  }
  const value = str.trim().toLowerCase();
  if (value === "transparent") {
    return { r: 0, g: 0, b: 0, a: 0 };
  }
  if (NAMED_COLORS.has(value)) {
    return parseHex(NAMED_COLORS.get(value));
  }
  if (/^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.test(value)) {
    return parseHex(value.slice(1));
  }
  const match = /^(rgba?|hsla?|oklch|oklab)\(([\s\S]*)\)$/.exec(value);
  if (!match) {
    return parseBareRgbTriplet(value);
  }
  const [, fn, body] = match;
  const rgb = fn.startsWith("rgb");
  const hsl = fn.startsWith("hsl");
  const args = parseFunctionArgs(body, rgb || hsl);
  if (!args) {
    return null;
  }
  const [first, second, third, alpha = "1"] = args;
  const a = clamp(component(alpha, 1));
  if (!Number.isFinite(a)) {
    return null;
  }
  if (rgb) {
    const [r, g, b] = args.slice(0, 3).map(token => component(token, 255));
    return [r, g, b].every(Number.isFinite)
      ? { r: clamp(r, 0, 255), g: clamp(g, 0, 255), b: clamp(b, 0, 255), a }
      : null;
  }
  if (hsl) {
    const [h, s, l] = [component(first, undefined, true), component(second, 1), component(third, 1)];
    if (![h, s, l].every(Number.isFinite) ||
        ![second, third].every(token => token === "none" || token.endsWith("%"))) {
      return null;
    }
    const t = clamp(l);
    const amplitude = clamp(s) * Math.min(t, 1 - t);
    const channel = offset => {
      const k = (offset + wrapHue(h) / 30) % 12;
      return 255 * (t - amplitude * Math.max(-1, Math.min(k - 3, 9 - k, 1)));
    };
    return { r: channel(0), g: channel(8), b: channel(4), a };
  }
  const L = component(first, 1);
  const axis = component(second, 0.4);
  const other = fn === "oklab" ? component(third, 0.4) : component(third, undefined, true);
  if (![L, axis, other].every(Number.isFinite)) {
    return null;
  }
  const C = fn === "oklab" ? Math.hypot(axis, other) : axis;
  const h = fn === "oklab" ? Math.atan2(other, axis) * (180 / Math.PI) : other;
  return { ...oklchToSrgb(L, C, h), a };
}

function linearChannel(channel) {
  const c = channel / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function encodedChannel(channel) {
  const c = clamp(channel);
  return 255 * (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055);
}

export function srgbToOklch(r, g, b) {
  r = linearChannel(r);
  g = linearChannel(g);
  b = linearChannel(b);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const bAxis = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  const C = Math.hypot(a, bAxis);
  return C < 1e-7 ? { L, C: 0, h: 0 } : { L, C, h: wrapHue(Math.atan2(bAxis, a) * (180 / Math.PI)) };
}

function oklabToLinearSrgb(L, a, b) {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return {
    r: 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    g: -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    b: -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  };
}

function inGamut({ r, g, b }) {
  const epsilon = 1e-7;
  return r >= -epsilon && r <= 1 + epsilon &&
    g >= -epsilon && g <= 1 + epsilon && b >= -epsilon && b <= 1 + epsilon;
}

export function oklchToSrgb(L, C, h) {
  L = clamp(L);
  if (L === 0 || L === 1 || C <= 0) {
    const channel = encodedChannel(L ** 3);
    return { r: channel, g: channel, b: channel };
  }
  const radians = wrapHue(h) * (Math.PI / 180);
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  let high = Math.min(C, 0.5);
  let color = oklabToLinearSrgb(L, high * cos, high * sin);
  if (!inGamut(color)) {
    // Reduce chroma at fixed lightness and hue to reach the sRGB boundary.
    let low = 0;
    color = oklabToLinearSrgb(L, 0, 0);
    for (let i = 0; i < 16; i++) {
      const chroma = (low + high) / 2;
      const candidate = oklabToLinearSrgb(L, chroma * cos, chroma * sin);
      if (inGamut(candidate)) {
        low = chroma;
        color = candidate;
      } else {
        high = chroma;
      }
    }
  }
  return { r: encodedChannel(color.r), g: encodedChannel(color.g), b: encodedChannel(color.b) };
}

export function relativeLuminance(r, g, b) {
  return 0.2126 * linearChannel(r) + 0.7152 * linearChannel(g) + 0.0722 * linearChannel(b);
}

export function contrastRatio(a, b) {
  const first = relativeLuminance(a.r, a.g, a.b);
  const second = relativeLuminance(b.r, b.g, b.b);
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

export function applyColorAdjustments(r, g, b, {
  brightness = 100, contrast = 100, sepia = 0, grayscale = 0,
} = {}) {
  const gain = brightness / 100;
  const slope = contrast / 100;
  const adjust = channel => clamp((clamp(channel * gain, 0, 255) - 127.5) * slope + 127.5, 0, 255);
  r = adjust(r);
  g = adjust(g);
  b = adjust(b);
  if (sepia) {
    const amount = sepia / 100;
    [r, g, b] = [
      clamp(mix(r, 0.393 * r + 0.769 * g + 0.189 * b, amount), 0, 255),
      clamp(mix(g, 0.349 * r + 0.686 * g + 0.168 * b, amount), 0, 255),
      clamp(mix(b, 0.272 * r + 0.534 * g + 0.131 * b, amount), 0, 255),
    ];
  }
  if (grayscale) {
    const amount = grayscale / 100;
    const gray = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    [r, g, b] = [mix(r, gray, amount), mix(g, gray, amount), mix(b, gray, amount)];
  }
  return { r: Math.round(r), g: Math.round(g), b: Math.round(b) };
}

function hexColor({ r, g, b }) {
  return "#" + [r, g, b].map(channel => Math.round(channel).toString(16).padStart(2, "0")).join("");
}

function ensureTextContrast(color, bg, bgLuminance, alpha = 1) {
  const backdrop = bgLuminance + 0.05;
  function ratio({ r, g, b }) {
    const ink = (alpha === 1 ? relativeLuminance(r, g, b) : relativeLuminance(
      mix(bg.r, r, alpha), mix(bg.g, g, alpha), mix(bg.b, b, alpha),
    )) + 0.05;
    return ink >= backdrop ? ink / backdrop : backdrop / ink;
  }
  if (ratio(color) >= 4.5) {
    return color;
  }
  const white = { r: 255, g: 255, b: 255 };
  const black = { r: 0, g: 0, b: 0 };
  const whiteRatio = ratio(white);
  const blackRatio = ratio(black);
  const endpoint = whiteRatio >= blackRatio ? 255 : 0;
  let best = endpoint === 255 ? white : black;
  if (Math.max(whiteRatio, blackRatio) < 4.5) {
    return best;
  }
  let low = 0;
  let high = 1;
  for (let i = 0; i < 9; i++) {
    const amount = (low + high) / 2;
    const candidate = {
      r: Math.round(mix(color.r, endpoint, amount)),
      g: Math.round(mix(color.g, endpoint, amount)),
      b: Math.round(mix(color.b, endpoint, amount)),
    };
    if (ratio(candidate) >= 4.5) {
      high = amount;
      best = candidate;
    } else {
      low = amount;
    }
  }
  return best;
}

export function createColorMapper(rawConfig, palette) {
  const config = normalizeDarkConfig(rawConfig);
  const surface = parseCssColor(config.bgHex);
  const ink = parseCssColor(config.fgHex);
  const base = srgbToOklch(surface.r, surface.g, surface.b);
  const foreground = srgbToOklch(ink.r, ink.g, ink.b);
  const adjust = ({ r, g, b }) => applyColorAdjustments(r, g, b, config);
  const background = adjust(surface);
  const bgLuminance = relativeLuminance(background.r, background.g, background.b);

  function mapPerceptualColor(role, rgba, { L, C, h }) {
    let color = rgba;
    switch (role) {
      case "bg":
        if (L <= 0.32) {
          break;
        }
        if (C > 0.10 && L <= 0.72) {
          color = oklchToSrgb(mix(0.34, 0.54, (L - 0.32) / 0.4), C, h);
        } else if (L > 0.35) {
          const amount = clamp((L - 0.35) / 0.65);
          color = oklchToSrgb(mix(0.36, base.L, amount),
            C < 0.04 ? mix(C, base.C, amount) : C, C < 0.04 ? base.h : h);
        }
        break;
      case "svg":
        if (C >= 0.10) {
          break;
        }
        // Low-chroma SVG ink follows text contrast.
      case "text":
        if (L < 0.78) {
          const floor = h >= 230 && h <= 300 ? 0.75 : 0.66;
          const lightness = Math.max(floor, foreground.L - 0.32 * L);
          color = C < 0.015 ? oklchToSrgb(lightness, foreground.C, foreground.h)
            : oklchToSrgb(lightness, C, h);
        }
        break;
      case "border":
        color = oklchToSrgb(clamp(L, 0.28, 0.46), C * 0.65, h);
        break;
      case "shadow":
        color = oklchToSrgb(Math.min(L, 0.08), C * 0.25, h);
        break;
    }
    return color;
  }

  function mapColor(role, rgba) {
    const { r, g, b, a = 1 } = rgba;
    if (a === 0) {
      return { r, g, b, a };
    }
    if (role === "bg" && r === 255 && g === 255 && b === 255) {
      return { ...background, a };
    }
    // Template slots can retain the OKLCH projection while sliders change.
    let entry = palette?.get(rgba);
    if (!entry || entry.role !== role || entry.bgHex !== config.bgHex || entry.fgHex !== config.fgHex) {
      const oklch = entry?.oklch ?? srgbToOklch(r, g, b);
      entry = { role, oklch, bgHex: config.bgHex, fgHex: config.fgHex,
        color: mapPerceptualColor(role, rgba, oklch) };
      palette?.set(rgba, entry);
    }
    const enforceContrast = role === "text" || (role === "svg" && entry.oklch.C < 0.10);
    const adjusted = adjust(entry.color);
    return { ...(enforceContrast ? ensureTextContrast(adjusted, background, bgLuminance, a) : adjusted), a };
  }

  return {
    mapColor,
    mapCssColorString(role, str) {
      const parsed = parseCssColor(str);
      if (!parsed) {
        return str;
      }
      const color = mapColor(role, parsed);
      return color.a === 1 ? hexColor(color) : `rgba(${color.r}, ${color.g}, ${color.b}, ${color.a})`;
    },
    mapTriplet(role, str) {
      const parsed = parseBareRgbTriplet(str);
      if (!parsed) {
        return str;
      }
      const { r, g, b } = mapColor(role, parsed);
      return [r, g, b].join(str.includes(",") ? ", " : " ");
    },
    baseBgHex: hexColor(background),
    baseFgHex: hexColor(ensureTextContrast(adjust(ink), background, bgLuminance)),
    borderHex: hexColor(mapColor("border", parseCssColor("#c0c0c0"))),
    linkHex: hexColor(mapColor("text", parseCssColor("#2563eb"))),
  };
}
