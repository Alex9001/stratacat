import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  applyColorAdjustments, createColorMapper, oklchToSrgb, parseCssColor,
} from "../../overlay/browser/components/brandbrowser/core/BrandDarkColorMath.mjs";
import {
  DARK_SURFACE_PRESETS, normalizeDarkConfig,
} from "../../overlay/browser/components/brandbrowser/core/BrandDarkModeSchema.mjs";

const thebes = fileURLToPath(new URL("../../overlay/gfx/thebes/", import.meta.url));
const roles = ["bg", "text", "border", "shadow", "svg"];
const baseline = "v1:1,1,14171f,e8edf5,100,100,0,0,92,1";

const harness = String.raw`
#include "StealthDarkFilter.h"

#include <cassert>
#include <iostream>
#include <string>
#include <thread>
#include <type_traits>

using namespace mozilla::gfx;
static_assert(NS_RGBA(0x11, 0x22, 0x33, 0x44) == 0x44332211u);
static_assert(!std::is_copy_constructible_v<AutoStealthDarkScope>);
static_assert(!std::is_copy_assignable_v<AutoStealthDarkScope>);

constexpr char baseline[] = "v1:1,1,14171f,e8edf5,100,100,0,0,92,1";
constexpr nscolor white = NS_RGBA(255, 255, 255, 255);

void checkOff(const StealthDarkFilter& f) {
  assert(!f.IsConfigured() && !f.IsActive() && !f.IsAutoSkipped());
  assert(f.Mode() == DarkModeKind::Off && f.Revision() == 0);
  assert(f.MapColor(DarkRole::Background, white) == white);
}

void checkAPI() {
  StealthDarkFilter f, other;
  checkOff(f);
  assert(!f.ParseWire(nullptr, 7));
  std::string bounded = std::string(baseline) + "junk";
  assert(f.ParseWire(bounded.data(), sizeof(baseline) - 1));
  assert(f.IsConfigured() && f.IsActive() && f.Mode() == DarkModeKind::Dynamic);
  assert(f.AutoSkipDark() && f.ImageBrightness() == 92 && f.Revision() == 1);
  assert(f.BaseBgColor() == NS_RGBA(20, 23, 31, 255));
  assert(f.MapColor(DarkRole::Background, white) == f.BaseBgColor());
  f.SetAutoSkipped(true);
  assert(f.IsAutoSkipped() && f.IsConfigured() && !f.IsActive());
  assert(f.MapColor(DarkRole::Background, white) == white);
  f.SetAutoSkipped(false);
  assert(f.MapColor(DarkRole::Background, white) == f.BaseBgColor());

  // Reuse the exact same cache key after reconfiguration, even at the same revision.
  constexpr char different[] = "v1:1,0,102030,ffffff,100,100,0,0,50,1";
  assert(f.ParseWire(different, sizeof(different) - 1));
  assert(f.MapColor(DarkRole::Background, white) == NS_RGBA(16, 32, 48, 255));
  constexpr char filter[] = "v1:2,0,112233,445566,50,150,100,100,100,4294967295";
  f.SetAutoSkipped(true);
  assert(f.ParseWire(filter, sizeof(filter) - 1));
  assert(f.Mode() == DarkModeKind::Filter && f.IsActive() && !f.AutoSkipDark());
  assert(f.ImageBrightness() == 100 && f.Revision() == UINT32_MAX);
  f.Reset();
  checkOff(f);

  assert(StealthDarkFilter::IsAlreadyDark(NS_RGBA(111, 111, 111, 255)));
  assert(!StealthDarkFilter::IsAlreadyDark(NS_RGBA(112, 112, 112, 255)));
  assert(StealthDarkFilter::IsAlreadyDark(NS_RGBA(0, 0, 255, 230)));
  assert(!StealthDarkFilter::IsAlreadyDark(NS_RGBA(0, 0, 255, 229)));
  assert(!StealthDarkFilter::IsAlreadyDark(NS_RGBA(0, 255, 0, 255)));
  assert(!StealthDarkFilter::IsAlreadyDark(0));

  assert(StealthDarkFilter::Current() == nullptr);
  {
    AutoStealthDarkScope outer(&f);
    {
      AutoStealthDarkScope inner(&other);
      {
        AutoStealthDarkScope mask(nullptr);
        assert(StealthDarkFilter::Current() == nullptr);
      }
      assert(StealthDarkFilter::Current() == &other);
    }
    std::thread worker([&] {
      assert(StealthDarkFilter::Current() == nullptr);
      assert(StealthDarkFilter::SwapCurrent(&other) == nullptr);
      assert(StealthDarkFilter::Current() == &other);
    });
    worker.join();
    assert(StealthDarkFilter::Current() == &f);
  }
  assert(StealthDarkFilter::Current() == nullptr);
}

void checkCache() {
  StealthDarkFilter cached, cold;
  assert(cached.ParseWire(baseline, sizeof(baseline) - 1));
  // More distinct keys than slots guarantees replacement. Include every role
  // for each input, then visit the same keys in reverse order.
  for (int pass = 0; pass < 2; ++pass) {
    for (unsigned i = 0; i < 1024; ++i) {
      unsigned n = pass == 0 ? i : 1023 - i;
      nscolor input = NS_RGBA(n & 255, n >> 8, (n * 13) & 255, 220);
      for (auto role : {DarkRole::Background, DarkRole::Text, DarkRole::Border,
                        DarkRole::Shadow, DarkRole::Svg}) {
        assert(cold.ParseWire(baseline, sizeof(baseline) - 1));
        nscolor expected = cold.MapColor(role, input);
        assert(cached.MapColor(role, input) == expected);
        assert(cached.MapColor(role, input) == expected);
      }
    }
  }
}

int main(int argc, char** argv) {
  assert(argc == 2);
  std::string suite = argv[1];
  StealthDarkFilter f;
  if (suite == "api") {
    checkAPI();
    checkCache();
  } else if (suite == "invalid") {
    std::string wire;
    while (std::getline(std::cin, wire)) {
      assert(f.ParseWire(baseline, sizeof(baseline) - 1));
      f.SetAutoSkipped(true);
      if (f.ParseWire(wire.data(), wire.size())) {
        std::cerr << "accepted invalid wire " << wire << '\n';
        return 1;
      }
      checkOff(f);
    }
  } else {
    assert(suite == "colors");
    std::string token;
    while (std::cin >> token) {
      if (token.front() == 'v') {
        assert(f.ParseWire(token.data(), token.size()));
      } else {
        nscolor input;
        assert(std::cin >> input);
        auto role = static_cast<DarkRole>(std::stoi(token));
        std::cout << f.MapColor(role, input) << '\n';
      }
    }
  }
}
`;

function pack({ r, g, b, a = 1 }) {
  return (r | (g << 8) | (b << 16) | (Math.round(a * 255) << 24)) >>> 0;
}

function colors() {
  const samples = [
    "transparent", "rebeccapurple", "darkorchid", "blue", "steelblue", "navy",
    "antiquewhite", "gold", "lime", "magenta", "red", "cyan", "#010203",
    "#fefdfc", "#ffffff01", "#385acf00", "#1c2345a0", "#2b2c2d80",
  ].map(parseCssColor);
  for (let i = 0; i < 256; ++i) {
    samples.push({ r: i, g: i, b: i, a: 1 });
    samples.push({ r: (i * 33) % 256, g: (i * 71) % 256, b: 255 - i, a: i / 255 });
  }
  for (let hue = 228; hue <= 302; hue += 2) {
    const { r, g, b } = oklchToSrgb(0.52, 0.17, hue);
    samples.push({ r: Math.round(r), g: Math.round(g), b: Math.round(b), a: 1 });
  }
  return samples;
}

function filterColor({ r, g, b, a }, config) {
  if (a === 0) {
    return { r, g, b, a };
  }
  const inverted = [255 - r, 255 - g, 255 - b];
  const rotated = [
    [-0.574, 1.430, 0.144],
    [0.426, 0.430, 0.144],
    [0.426, 1.430, -0.856],
  ].map(row => Math.max(0, Math.min(255,
    row.reduce((sum, weight, i) => sum + weight * inverted[i], 0))));
  return { ...applyColorAdjustments(...rotated, config), a };
}

function configurations() {
  const palettes = [
    ...Object.keys(DARK_SURFACE_PRESETS).map(surface => ({ surface })),
    { surface: "custom", bgHex: "#8abdee", fgHex: "#23074f" },
    { surface: "custom", bgHex: "#04010f", fgHex: "#527abc" },
  ];
  const sliders = [
    {}, { brightness: 50, contrast: 150 }, { brightness: 150, contrast: 50 },
    { sepia: 100 }, { grayscale: 100 },
    { brightness: 133, contrast: 71, sepia: 37, grayscale: 63, imageBrightness: 50 },
  ];
  return palettes.flatMap(palette => sliders.map(values =>
    normalizeDarkConfig({ ...palette, ...values })));
}

function wireFor(mode, config, revision) {
  return "v1:" + [mode, +config.autoSkipDark, config.bgHex.slice(1), config.fgHex.slice(1),
    config.brightness, config.contrast, config.sepia, config.grayscale,
    config.imageBrightness, revision].join(",");
}

function checkParity(binary, mode) {
  const samples = colors();
  for (const [revision, config] of configurations().entries()) {
    const wire = wireFor(mode, config, revision);
    const mapper = createColorMapper(config);
    const commands = [wire];
    const expected = [];
    for (const rgba of samples) {
      for (const [index, role] of roles.entries()) {
        commands.push(index + " " + pack(rgba));
        expected.push(mode === 1 ? mapper.mapColor(role, rgba) : filterColor(rgba, config));
      }
    }
    const output = execFileSync(binary, ["colors"], {
      input: commands.join("\n"), encoding: "utf8",
    }).trim().split("\n").map(Number);
    assert.equal(output.length, expected.length);
    for (const [i, rgba] of expected.entries()) {
      const actual = output[i];
      const tolerance = mode === 1 && rgba.a !== 0 ? 1 : 0;
      if (Math.abs((actual & 255) - rgba.r) > tolerance ||
          Math.abs(((actual >>> 8) & 255) - rgba.g) > tolerance ||
          Math.abs(((actual >>> 16) & 255) - rgba.b) > tolerance ||
          (actual >>> 24) !== Math.round(rgba.a * 255)) {
        assert.fail(wire + " input " + commands[i + 1] + " expected " +
          JSON.stringify(rgba) + " got 0x" + actual.toString(16));
      }
    }
  }
}

function malformedWires() {
  const cases = new Set(["", "v2:" + baseline.slice(3), baseline + ",", baseline + "\r"]);
  for (let i = 0; i < baseline.length; ++i) {
    cases.add(baseline.slice(0, i));
    for (const invalid of ["!", "\0", "\t", "é"]) {
      cases.add(baseline.slice(0, i) + invalid + baseline.slice(i + 1));
    }
  }
  const fields = baseline.slice(3).split(",");
  const invalidFields = [
    ["0", "3", "01"], ["2", "01"], ["#123456", "abcde", "ABCDEF"],
    ["abcdef0", "abcdeg"], ["49", "151"], ["49", "151"], ["101"], ["101"],
    ["49", "101"], ["4294967296", "9".repeat(1000)],
  ];
  for (const [index, values] of invalidFields.entries()) {
    for (const invalid of [...values, "", "-1", "+1", " 1", "1 ", "1.0", "1x"]) {
      const mutated = fields.slice();
      mutated[index] = invalid;
      cases.add("v1:" + mutated.join(","));
    }
  }
  return [...cases].join("\n") + "\n";
}

test("standalone StealthDarkFilter", async t => {
  const directory = mkdtempSync(join(tmpdir(), "stealth-dark-parity-"));
  try {
    const source = join(directory, "harness.cpp");
    const binary = join(directory, "harness");
    writeFileSync(source, harness);
    execFileSync("clang++", ["-std=c++20", "-DSTEALTH_DARK_STANDALONE",
      "-Wall", "-Wextra", "-Werror", "-pthread", "-I", thebes,
      source, join(thebes, "StealthDarkFilter.cpp"), "-o", binary]);
    await t.test("filter state, scoped thread isolation and cache collisions", () => {
      execFileSync(binary, ["api"]);
    });
    await t.test("invalid wire mutations fail closed", () => {
      execFileSync(binary, ["invalid"], { input: malformedWires() });
    });
    await t.test("Dynamic matches the JavaScript mapper", () => checkParity(binary, 1));
    await t.test("Filter matches CSS inversion and adjustments", () => checkParity(binary, 2));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
