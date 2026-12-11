#include "StealthDarkFilter.h"

#include <algorithm>
#include <charconv>
#include <cmath>
#include <string_view>

namespace mozilla::gfx {
namespace {
namespace stealth_dark {

thread_local const StealthDarkFilter* sCurrent = nullptr;
constexpr double kPi = 3.14159265358979323846;

struct RGB {
  double r, g, b;

  static RGB Unpack(nscolor c) {
    return {double(NS_GET_R(c)), double(NS_GET_G(c)), double(NS_GET_B(c))};
  }

  // Call only after adjustment or contrast correction has rounded the channels.
  nscolor Pack(uint8_t alpha) const {
    return NS_RGBA(uint8_t(r), uint8_t(g), uint8_t(b), alpha);
  }
};

double Mix(double from, double to, double amount) {
  return from + (to - from) * amount;
}

double LinearChannel(double channel) {
  const double c = channel / 255;
  return c <= 0.04045 ? c / 12.92 : std::pow((c + 0.055) / 1.055, 2.4);
}

double EncodedChannel(double channel) {
  const double c = std::clamp(channel, 0.0, 1.0);
  return 255 * (c <= 0.0031308 ? c * 12.92
                               : 1.055 * std::pow(c, 1 / 2.4) - 0.055);
}

double Luminance(RGB c) {
  return 0.2126 * LinearChannel(c.r) + 0.7152 * LinearChannel(c.g) +
         0.0722 * LinearChannel(c.b);
}

double Cube(double x) { return x * x * x; }

RGB OklabToLinear(double L, double a, double b) {
  const double l = Cube(L + 0.3963377774 * a + 0.2158037573 * b);
  const double m = Cube(L - 0.1055613458 * a - 0.0638541728 * b);
  const double s = Cube(L - 0.0894841775 * a - 1.291485548 * b);
  return {4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
          -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
          -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s};
}

bool InGamut(RGB c) {
  constexpr double epsilon = 1e-7;
  return c.r >= -epsilon && c.r <= 1 + epsilon && c.g >= -epsilon &&
         c.g <= 1 + epsilon && c.b >= -epsilon && c.b <= 1 + epsilon;
}

RGB OklchToSrgb(double L, double C, double h) {
  L = std::clamp(L, 0.0, 1.0);
  if (L == 0 || L == 1 || C <= 0) {
    const double gray = EncodedChannel(Cube(L));
    return {gray, gray, gray};
  }
  const double angle = h * (kPi / 180);
  const double cosHue = std::cos(angle);
  const double sinHue = std::sin(angle);
  double high = std::min(C, 0.5);
  RGB color = OklabToLinear(L, high * cosHue, high * sinHue);
  if (!InGamut(color)) {
    double low = 0;
    color = OklabToLinear(L, 0, 0);
    for (int i = 0; i < 16; ++i) {
      const double chroma = (low + high) / 2;
      const RGB candidate = OklabToLinear(L, chroma * cosHue, chroma * sinHue);
      if (InGamut(candidate)) {
        low = chroma;
        color = candidate;
      } else {
        high = chroma;
      }
    }
  }
  return {EncodedChannel(color.r), EncodedChannel(color.g),
          EncodedChannel(color.b)};
}

double ClampByte(double x) { return std::clamp(x, 0.0, 255.0); }

RGB FilterColor(RGB input) {
  const double r = 255 - input.r;
  const double g = 255 - input.g;
  const double b = 255 - input.b;
  return {ClampByte(-0.574 * r + 1.430 * g + 0.144 * b),
          ClampByte(0.426 * r + 0.430 * g + 0.144 * b),
          ClampByte(0.426 * r + 1.430 * g - 0.856 * b)};
}

RGB Adjust(RGB c, uint8_t brightness, uint8_t contrast, uint8_t sepia,
           uint8_t grayscale) {
  const double gain = brightness / 100.0;
  const double slope = contrast / 100.0;
  auto adjust = [&](double x) {
    return ClampByte((ClampByte(x * gain) - 127.5) * slope + 127.5);
  };
  c = {adjust(c.r), adjust(c.g), adjust(c.b)};
  if (sepia) {
    const double amount = sepia / 100.0;
    c = {ClampByte(Mix(c.r, 0.393 * c.r + 0.769 * c.g + 0.189 * c.b, amount)),
         ClampByte(Mix(c.g, 0.349 * c.r + 0.686 * c.g + 0.168 * c.b, amount)),
         ClampByte(Mix(c.b, 0.272 * c.r + 0.534 * c.g + 0.131 * c.b, amount))};
  }
  if (grayscale) {
    const double gray = 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
    const double amount = grayscale / 100.0;
    c = {Mix(c.r, gray, amount), Mix(c.g, gray, amount), Mix(c.b, gray, amount)};
  }
  return {std::round(c.r), std::round(c.g), std::round(c.b)};
}

RGB EnsureContrast(RGB ink, RGB bg, double bgLuminance, double alpha) {
  const double backdrop = bgLuminance + 0.05;
  auto ratio = [&](RGB c) {
    if (alpha != 1) {
      c = {Mix(bg.r, c.r, alpha), Mix(bg.g, c.g, alpha), Mix(bg.b, c.b, alpha)};
    }
    const double value = Luminance(c) + 0.05;
    return std::max(value, backdrop) / std::min(value, backdrop);
  };
  if (ratio(ink) >= 4.5) {
    return ink;
  }
  const double whiteRatio = ratio({255, 255, 255});
  const double blackRatio = ratio({0, 0, 0});
  const double endpoint = whiteRatio >= blackRatio ? 255 : 0;
  RGB best{endpoint, endpoint, endpoint};
  if (std::max(whiteRatio, blackRatio) < 4.5) {
    return best;
  }
  double low = 0;
  double high = 1;
  for (int i = 0; i < 9; ++i) {
    const double amount = (low + high) / 2;
    const RGB candidate{std::round(Mix(ink.r, endpoint, amount)),
                        std::round(Mix(ink.g, endpoint, amount)),
                        std::round(Mix(ink.b, endpoint, amount))};
    if (ratio(candidate) >= 4.5) {
      high = amount;
      best = candidate;
    } else {
      low = amount;
    }
  }
  return best;
}

template <typename T>
bool ParseDecimal(std::string_view field, unsigned min, unsigned max, T& out) {
  unsigned value;
  const auto end = field.data() + field.size();
  const auto parsed = std::from_chars(field.data(), end, value);
  if (parsed.ec != std::errc{} || parsed.ptr != end || value < min || value > max) {
    return false;
  }
  out = static_cast<T>(value);
  return true;
}

bool ParseHex(std::string_view field, nscolor& out) {
  if (field.size() != 6 || field.find_first_not_of("0123456789abcdef") !=
                               std::string_view::npos) {
    return false;
  }
  uint32_t rgb = 0;
  const auto end = field.data() + field.size();
  const auto parsed = std::from_chars(field.data(), end, rgb, 16);
  if (parsed.ec != std::errc{} || parsed.ptr != end) {
    return false;
  }
  out = NS_RGBA((rgb >> 16) & 255, (rgb >> 8) & 255, rgb & 255, 255);
  return true;
}

}  // namespace stealth_dark
}  // namespace

StealthDarkFilter::Oklch StealthDarkFilter::Oklch::FromColor(nscolor aColor) {
  using namespace stealth_dark;
  const double r = LinearChannel(NS_GET_R(aColor));
  const double g = LinearChannel(NS_GET_G(aColor));
  const double b = LinearChannel(NS_GET_B(aColor));
  const double l = std::cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const double m = std::cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const double s = std::cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const double L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const double a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const double bAxis = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  const double C = std::hypot(a, bAxis);
  if (C < 1e-7) {
    return {L, 0, 0};
  }
  const double hue = std::atan2(bAxis, a) * (180 / kPi);
  return {L, C, hue < 0 ? hue + 360 : hue};
}

void StealthDarkFilter::Reset() {
  mMode = DarkModeKind::Off;
  mAutoSkipDark = false;
  mAutoSkipped = false;
  mBrightness = 100;
  mContrast = 100;
  mSepia = 0;
  mGrayscale = 0;
  mImageBrightness = 100;
  mRevision = 0;
  mBaseBg = 0;
  mBgLuminance = 0;
  mSurface = {};
  mInk = {};
  mCache.fill({});
}

bool StealthDarkFilter::ParseWire(const char* aData, size_t aLen) {
  using namespace stealth_dark;
  Reset();
  if (!aData) {
    return false;
  }
  std::string_view wire(aData, aLen);
  if (wire.substr(0, 3) != "v1:") {
    return false;
  }
  wire.remove_prefix(3);
  std::array<std::string_view, 10> fields;
  for (size_t i = 0; i + 1 < fields.size(); ++i) {
    const size_t comma = wire.find(',');
    if (comma == std::string_view::npos) {
      return false;
    }
    fields[i] = wire.substr(0, comma);
    wire.remove_prefix(comma + 1);
  }
  fields.back() = wire;
  nscolor bg, fg;
  uint8_t brightness, contrast, sepia, grayscale, imageBrightness;
  uint32_t revision;
  if ((fields[0] != "1" && fields[0] != "2") ||
      (fields[1] != "0" && fields[1] != "1") ||
      !ParseHex(fields[2], bg) || !ParseHex(fields[3], fg) ||
      !ParseDecimal(fields[4], 50, 150, brightness) ||
      !ParseDecimal(fields[5], 50, 150, contrast) ||
      !ParseDecimal(fields[6], 0, 100, sepia) ||
      !ParseDecimal(fields[7], 0, 100, grayscale) ||
      !ParseDecimal(fields[8], 50, 100, imageBrightness) ||
      !ParseDecimal(fields[9], 0, UINT32_MAX, revision)) {
    return false;
  }
  mMode = fields[0] == "1" ? DarkModeKind::Dynamic : DarkModeKind::Filter;
  mAutoSkipDark = fields[1] == "1";
  mBrightness = brightness;
  mContrast = contrast;
  mSepia = sepia;
  mGrayscale = grayscale;
  mImageBrightness = imageBrightness;
  mRevision = revision;
  mSurface = Oklch::FromColor(bg);
  mInk = Oklch::FromColor(fg);
  const RGB adjusted = Adjust(RGB::Unpack(bg), mBrightness, mContrast, mSepia,
                              mGrayscale);
  mBaseBg = adjusted.Pack(255);
  mBgLuminance = Luminance(adjusted);
  return true;
}

nscolor StealthDarkFilter::MapUncached(DarkRole aRole, nscolor aColor) const {
  using namespace stealth_dark;
  const uint8_t alpha = NS_GET_A(aColor);
  RGB color = RGB::Unpack(aColor);
  bool enforceContrast = false;
  if (mMode == DarkModeKind::Filter) {
    color = FilterColor(color);
  } else {
    if (aRole == DarkRole::Background && color.r == 255 && color.g == 255 &&
        color.b == 255) {
      return RGB::Unpack(mBaseBg).Pack(alpha);
    }
    const auto [L, C, h] = Oklch::FromColor(aColor);
    switch (aRole) {
      case DarkRole::Background:
        if (L <= 0.32) {
          break;
        }
        if (C > 0.10 && L <= 0.72) {
          color = OklchToSrgb(Mix(0.34, 0.54, (L - 0.32) / 0.4), C, h);
        } else if (L > 0.35) {
          const double t = std::clamp((L - 0.35) / 0.65, 0.0, 1.0);
          color = OklchToSrgb(Mix(0.36, mSurface.L, t),
                              C < 0.04 ? Mix(C, mSurface.C, t) : C,
                              C < 0.04 ? mSurface.h : h);
        }
        break;
      case DarkRole::Svg:
        if (C >= 0.10) {
          break;
        }
        [[fallthrough]];
      case DarkRole::Text:
        enforceContrast = true;
        if (L < 0.78) {
          const double lightnessFloor = h >= 230 && h <= 300 ? 0.75 : 0.66;
          const double lightness = std::max(lightnessFloor, mInk.L - 0.32 * L);
          color = OklchToSrgb(lightness, C < 0.015 ? mInk.C : C,
                              C < 0.015 ? mInk.h : h);
        }
        break;
      case DarkRole::Border:
        color = OklchToSrgb(std::clamp(L, 0.28, 0.46), C * 0.65, h);
        break;
      case DarkRole::Shadow:
        color = OklchToSrgb(std::min(L, 0.08), C * 0.25, h);
        break;
    }
  }
  color = Adjust(color, mBrightness, mContrast, mSepia, mGrayscale);
  if (enforceContrast) {
    color = EnsureContrast(color, RGB::Unpack(mBaseBg), mBgLuminance, alpha / 255.0);
  }
  return color.Pack(alpha);
}

nscolor StealthDarkFilter::MapColor(DarkRole aRole, nscolor aColor) const {
  if (!IsActive() || !NS_GET_A(aColor)) {
    return aColor;
  }
  const uint32_t hash = (aColor ^ uint32_t(aRole)) * 0x9e3779b9u;
  Entry& entry = mCache[hash >> (32 - 9)];
  if (entry.input != aColor || entry.role != aRole) {
    entry = {aColor, MapUncached(aRole, aColor), aRole};
  }
  return entry.output;
}

bool StealthDarkFilter::IsAlreadyDark(nscolor aColor) {
  return NS_GET_A(aColor) >= 230 &&
         stealth_dark::Luminance(stealth_dark::RGB::Unpack(aColor)) < 0.16;
}

const StealthDarkFilter* StealthDarkFilter::Current() {
  return stealth_dark::sCurrent;
}

const StealthDarkFilter* StealthDarkFilter::SwapCurrent(
    const StealthDarkFilter* aNext) {
  const auto* prev = stealth_dark::sCurrent;
  stealth_dark::sCurrent = aNext;
  return prev;
}

}  // namespace mozilla::gfx
