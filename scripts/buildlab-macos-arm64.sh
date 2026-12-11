#!/usr/bin/env bash
# Build, package, and natively runtime-verify Stratacat for macOS ARM64 inside a
# disposable BuildLab job directory without modifying the host environment.
set -euo pipefail

if [[ -z "${STRATACAT_CAFFEINATED:-}" ]] && command -v caffeinate >/dev/null 2>&1; then
  export STRATACAT_CAFFEINATED=1
  exec caffeinate -ims -- "$0" "$@"
fi

REPO_DIR=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
JOB_TOOLS="$REPO_DIR/.job-tools"
ARTIFACTS_DIR="${BUILDLAB_ARTIFACTS:-$REPO_DIR/dist}"

mkdir -p "$JOB_TOOLS/bin" "$JOB_TOOLS/uv-stage" "$ARTIFACTS_DIR"
MNT="$JOB_TOOLS/dmg-mnt"
cleanup_job() {
  if mount | grep -Fq " on $MNT "; then
    hdiutil detach -force "$MNT" >/dev/null 2>&1 || true
  fi
  chmod -R u+w "$JOB_TOOLS" 2>/dev/null || true
}
trap cleanup_job EXIT

export MOZBUILD_STATE_PATH="$JOB_TOOLS/mozbuild"
export RUSTUP_HOME="$JOB_TOOLS/rustup"
export CARGO_HOME="$JOB_TOOLS/cargo"
export UV_CACHE_DIR="$JOB_TOOLS/uv-cache"
export UV_PYTHON_INSTALL_DIR="$JOB_TOOLS/uv-python"
export GOROOT="$JOB_TOOLS/go"
export GOPATH="$JOB_TOOLS/gopath"
export GOCACHE="$JOB_TOOLS/gocache"
export GOMODCACHE="$JOB_TOOLS/gomodcache"
export XDG_CACHE_HOME="$JOB_TOOLS/xdg-cache"
export XDG_CONFIG_HOME="$JOB_TOOLS/xdg-config"
export XDG_DATA_HOME="$JOB_TOOLS/xdg-data"

echo "=== [1/6] Staging job-scoped macOS ARM64 toolchain in $JOB_TOOLS ==="
curl --http1.1 -4 -fsSL --retry 5 --retry-all-errors --connect-timeout 15 --speed-time 30 --speed-limit 10240 \
  https://github.com/astral-sh/uv/releases/latest/download/uv-aarch64-apple-darwin.tar.gz \
  | tar -xz -C "$JOB_TOOLS/uv-stage"
UV_BIN=$(find "$JOB_TOOLS/uv-stage" -maxdepth 3 -name uv -type f | head -n 1)
[[ -n "$UV_BIN" ]] || { echo "Failed to locate extracted uv binary" >&2; exit 1; }
install -m755 "$UV_BIN" "$JOB_TOOLS/bin/uv"

curl --http1.1 -4 -fsSL --retry 5 --retry-all-errors --connect-timeout 15 --speed-time 30 --speed-limit 10240 \
  https://dl.google.com/go/go1.27.5.darwin-arm64.tar.gz \
  | tar -xz -C "$JOB_TOOLS"

export PATH="$JOB_TOOLS/go/bin:$JOB_TOOLS/cargo/bin:$JOB_TOOLS/bin:$PATH"

curl --http1.1 -4 -fsSL --retry 5 --retry-all-errors --connect-timeout 15 --speed-time 30 --speed-limit 10240 \
  -o "$JOB_TOOLS/bin/rustup-init" \
  https://static.rust-lang.org/rustup/dist/aarch64-apple-darwin/rustup-init
chmod +x "$JOB_TOOLS/bin/rustup-init"
RUSTUP_USE_CURL=1 "$JOB_TOOLS/bin/rustup-init" -y --no-modify-path --profile minimal --default-toolchain stable

curl --http1.1 -4 -fsSL --retry 5 --retry-all-errors --connect-timeout 15 --speed-time 30 --speed-limit 10240 \
  https://nodejs.org/dist/v22.21.1/node-v22.21.1-darwin-arm64.tar.xz \
  | tar -xJ -C "$JOB_TOOLS"
NODE_DIR="$JOB_TOOLS/node-v22.21.1-darwin-arm64"
export PATH="$NODE_DIR/bin:$PATH"
export NODEJS="$NODE_DIR/bin/node"

"$JOB_TOOLS/bin/uv" python install 3.12
STRATACAT_PYTHON=$("$JOB_TOOLS/bin/uv" python find --managed-python 3.12)
export STRATACAT_PYTHON

# Stage Mozilla's pinned macOS ARM64 clang-23 + ld64.lld + libclang toolchain
# (built against MacOSX27.2.sdk with full arm64e.x1 TAPI support; Apple CLT omits lld).
CLANG_TAR="$JOB_TOOLS/clang.tar.zst"
CLANG_URL="https://firefox-ci-tc.services.mozilla.com/api/queue/v1/task/B7EVYsFKR1S6z2mTbSCRHQ/artifacts/public/build/clang.tar.zst"
CLANG_SHA256="fca085c1929abfd98c30ee4a35a90325e25b12c9226a5cc7901af053a6df0ba6"
clang_fetched=0
for _attempt in $(seq 1 20); do
  if curl --http1.1 -4 --fail --location --silent --show-error \
      --connect-timeout 20 --speed-time 30 --speed-limit 10240 \
      --continue-at - --output "$CLANG_TAR" "$CLANG_URL"; then
    clang_fetched=1
    break
  fi
  sleep 3
done
(( clang_fetched == 1 )) || { echo "Failed to download Mozilla macOS ARM64 clang-21 toolchain" >&2; exit 1; }
actual_clang_sha=$(shasum -a 256 "$CLANG_TAR" | awk '{print $1}')
[[ "$actual_clang_sha" == "$CLANG_SHA256" ]] || {
  echo "SHA-256 mismatch for clang.tar.zst: got $actual_clang_sha expected $CLANG_SHA256" >&2
  exit 1
}
if ! tar -xf "$CLANG_TAR" -C "$JOB_TOOLS" 2>/dev/null; then
  "$JOB_TOOLS/bin/uv" run --python "$STRATACAT_PYTHON" --with zstandard python3 - "$CLANG_TAR" "$JOB_TOOLS" <<'PY'
import sys, tarfile, zstandard
src, dst = sys.argv[1], sys.argv[2]
with open(src, "rb") as fh, zstandard.ZstdDecompressor().stream_reader(fh) as reader:
    with tarfile.open(fileobj=reader, mode="r|") as tf:
        tf.extractall(dst, filter="tar")
PY
fi
rm -f "$CLANG_TAR"
CLANG_DIR="$JOB_TOOLS/clang"
[[ -x "$CLANG_DIR/bin/clang" && -x "$CLANG_DIR/bin/ld64.lld" ]] || {
  echo "Missing extracted clang or ld64.lld under $CLANG_DIR/bin" >&2
  exit 1
}

cargo install --locked cbindgen
export CBINDGEN="$CARGO_HOME/bin/cbindgen"

echo "Host:     $(uname -a)"
echo "SDK:      $(xcrun --show-sdk-path) ($(xcrun --show-sdk-version))"
echo "Clang:    $("$CLANG_DIR/bin/clang" --version | head -n 1)"
echo "LLD:      $("$CLANG_DIR/bin/ld64.lld" --version | head -n 1)"
echo "Python:   $("$STRATACAT_PYTHON" --version)"
echo "Go:       $(go version)"
echo "Rust:     $(rustc --version)"
echo "Cargo:    $(cargo --version)"
echo "Node:     $("$NODEJS" --version)"
echo "cbindgen: $("$CBINDGEN" --version)"

echo "=== [2/6] Running native macOS ARM64 Go test suites (-race) ==="
go test -C "$REPO_DIR/tools/vpn-bridge" -count=1 -race ./...
go test -C "$REPO_DIR/tools/agent-mcp" -count=1 -race ./...

echo "=== [3/6] Fetching Firefox ESR 153 + XPIs and applying Stratacat patches ==="
cd "$REPO_DIR"
./scripts/fetch-upstream.sh
./scripts/apply-patches.sh

echo "=== [4/6] Building and packaging Stratacat for macOS ARM64 ==="
PATH="$CLANG_DIR/bin:$PATH" \
  CC="$CLANG_DIR/bin/clang" \
  CXX="$CLANG_DIR/bin/clang++" \
  LIBCLANG_PATH="$CLANG_DIR/lib" \
  STRATACAT_DISABLE_TESTS=1 ./scripts/build.sh
(
  export PATH="$CLANG_DIR/bin:$PATH"
  export CC="$CLANG_DIR/bin/clang"
  export CXX="$CLANG_DIR/bin/clang++"
  export LIBCLANG_PATH="$CLANG_DIR/lib"
  # shellcheck source=common.sh
  source "$REPO_DIR/scripts/common.sh"
  enter_source
  STRATACAT_DISABLE_TESTS=1 run_mach package
)
./scripts/package-macos.sh --arch arm64

source "$REPO_DIR/scripts/common.sh"
DMG="$REPO_DIR/dist/stratacat-$stratacat_version-macos-arm64.dmg"
TARBALL="$REPO_DIR/dist/stratacat-$stratacat_version-macos-arm64.tar.gz"
[[ -f "$DMG" && -f "$TARBALL" ]] || { echo "Expected packaged DMG and tarball in $REPO_DIR/dist" >&2; exit 1; }

echo "=== [5/6] Mounting packaged DMG and running native macOS ARM64 runtime verification ==="
MNT="$JOB_TOOLS/dmg-mount"
VERIFY_ROOT="$JOB_TOOLS/verify-app"
mkdir -p "$MNT" "$VERIFY_ROOT"

hdiutil attach -nobrowse -readonly -mountpoint "$MNT" "$DMG"
ditto "$MNT/Stratacat.app" "$VERIFY_ROOT/Stratacat.app"
hdiutil detach "$MNT"

VERIFY_APP="$VERIFY_ROOT/Stratacat.app"
for bin in \
  "$VERIFY_APP/Contents/MacOS/stratacat" \
  "$VERIFY_APP/Contents/MacOS/XUL" \
  "$VERIFY_APP/Contents/MacOS/stratacat-vpn-bridge" \
  "$VERIFY_APP/Contents/MacOS/stratacat-agent"; do
  [[ -f "$bin" ]] || { echo "Missing bundle binary: $bin" >&2; exit 1; }
  lipo -verify_arch arm64 "$bin"
done
codesign --verify --deep --strict --verbose=2 "$VERIFY_APP"

"$STRATACAT_PYTHON" "$REPO_DIR/scripts/verify-native-runtime.py" \
  "$VERIFY_APP/Contents/MacOS" \
  "$ARTIFACTS_DIR/macos-arm64-runtime-report.json"

echo "=== [6/6] Exporting verified macOS ARM64 artifacts to $ARTIFACTS_DIR ==="
if [[ ! "$REPO_DIR/dist" -ef "$ARTIFACTS_DIR" ]]; then
  cp -f "$DMG" "$TARBALL" "$REPO_DIR/dist/SHA256SUMS" "$ARTIFACTS_DIR/"
fi
ls -lh "$ARTIFACTS_DIR"
