#ifndef mozilla_gfx_StealthDarkFilter_h
#define mozilla_gfx_StealthDarkFilter_h

#include <stddef.h>
#include <stdint.h>

#include <array>

#ifdef STEALTH_DARK_STANDALONE
using nscolor = uint32_t;
constexpr nscolor NS_RGBA(uint8_t r, uint8_t g, uint8_t b, uint8_t a) {
  return uint32_t(r) | (uint32_t(g) << 8) | (uint32_t(b) << 16) |
         (uint32_t(a) << 24);
}
constexpr uint8_t NS_GET_R(nscolor c) { return uint8_t(c); }
constexpr uint8_t NS_GET_G(nscolor c) { return uint8_t(c >> 8); }
constexpr uint8_t NS_GET_B(nscolor c) { return uint8_t(c >> 16); }
constexpr uint8_t NS_GET_A(nscolor c) { return uint8_t(c >> 24); }
#else
#  include "nsColor.h"
#endif

namespace mozilla::gfx {

enum class DarkRole : uint8_t {
  Background = 0,
  Text = 1,
  Border = 2,
  Shadow = 3,
  Svg = 4,
};

enum class DarkModeKind : uint8_t { Off = 0, Dynamic = 1, Filter = 2 };

class StealthDarkFilter final {
 public:
  StealthDarkFilter() = default;
  bool ParseWire(const char* aData, size_t aLen);
  void Reset();

  bool IsConfigured() const { return mMode != DarkModeKind::Off; }
  bool IsActive() const { return IsConfigured() && !mAutoSkipped; }
  DarkModeKind Mode() const { return mMode; }
  bool AutoSkipDark() const { return mAutoSkipDark; }
  bool IsAutoSkipped() const { return mAutoSkipped; }
  void SetAutoSkipped(bool aSkip) { mAutoSkipped = aSkip; }
  uint8_t ImageBrightness() const { return mImageBrightness; }
  uint32_t Revision() const { return mRevision; }
  nscolor BaseBgColor() const { return mBaseBg; }

  nscolor MapColor(DarkRole aRole, nscolor aColor) const;
  static bool IsAlreadyDark(nscolor aColor);
  static const StealthDarkFilter* Current();
  static const StealthDarkFilter* SwapCurrent(const StealthDarkFilter* aNext);

 private:
  struct Oklch {
    double L, C, h;
    static Oklch FromColor(nscolor aColor);
  };
  struct Entry {
    nscolor input;
    nscolor output;
    DarkRole role;
  };

  nscolor MapUncached(DarkRole aRole, nscolor aColor) const;

  DarkModeKind mMode = DarkModeKind::Off;
  bool mAutoSkipDark = false;
  bool mAutoSkipped = false;
  uint8_t mBrightness = 100;
  uint8_t mContrast = 100;
  uint8_t mSepia = 0;
  uint8_t mGrayscale = 0;
  uint8_t mImageBrightness = 100;
  uint32_t mRevision = 0;
  nscolor mBaseBg = 0;
  double mBgLuminance = 0;
  Oklch mSurface{};
  Oklch mInk{};
  // Transparent inputs bypass the cache, so a zero input marks an empty slot.
  mutable std::array<Entry, 512> mCache{};
};

class AutoStealthDarkScope final {
 public:
  explicit AutoStealthDarkScope(const StealthDarkFilter* aFilter)
      : mPrev(StealthDarkFilter::SwapCurrent(aFilter)) {}
  ~AutoStealthDarkScope() { StealthDarkFilter::SwapCurrent(mPrev); }
  AutoStealthDarkScope(const AutoStealthDarkScope&) = delete;
  AutoStealthDarkScope& operator=(const AutoStealthDarkScope&) = delete;

 private:
  const StealthDarkFilter* mPrev;
};

}  // namespace mozilla::gfx

#endif  // mozilla_gfx_StealthDarkFilter_h
