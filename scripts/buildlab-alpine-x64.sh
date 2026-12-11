#!/usr/bin/env bash
set -euo pipefail
source "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"

[[ $(uname -m) == x86_64 && $(linux_platform) == alpine && $(cat /etc/alpine-release) == 3.24.* ]] ||
    die "Expected an Alpine 3.24.x x86_64 BuildLab container."
output=${BUILDLAB_ARTIFACTS:-"$repo_dir/dist"}
mkdir -p -- "$output" "$build_dir"
output=$(CDPATH= cd -- "$output" && pwd -P)
stage=$(mktemp -d "$build_dir/.alpine.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT

apk add --no-cache build-base linux-headers bsd-compat-headers clang22 clang22-libclang \
    llvm22-dev lld22 compiler-rt rust cargo cbindgen go nodejs python3 uv bash curl \
    git patch autoconf automake libtool perl coreutils findutils grep sed tar xz zip unzip flock nasm yasm pkgconf \
    alsa-lib-dev pulseaudio-dev dbus-glib-dev gtk+3.0-dev libxt-dev libxcomposite-dev \
    mesa-dev mesa-dri-gallium libnotify-dev pipewire-dev nss-dev wireless-tools-dev \
    patchelf mimalloc2-insecure scudo-malloc dbus xvfb-run
cd "$repo_dir"
export STRATACAT_SRC_DIR="$stage/source" STRATACAT_OBJ_DIR="$stage/obj"
export MOZBUILD_STATE_PATH="$stage/mozbuild" UV_PYTHON_INSTALL_DIR="$stage/python"
export STRATACAT_DISABLE_TESTS=1
if ! find_mach_python >/dev/null; then uv python install 3.12; fi

bash scripts/fetch-upstream.sh
bash scripts/apply-patches.sh

# Fetch only the firefox-esr port from the aports tree following the 153.9.0
# update. Git authenticates the checksum manifest against this immutable commit.
aports_revision=0964a78c3f18309e3bed857d20a16f9d4e0c2e91
aports="$stage/aports"
git init -q "$aports"
git -C "$aports" remote add origin https://github.com/alpinelinux/aports.git
git -C "$aports" fetch --depth=1 --filter=blob:none origin "$aports_revision"
git -C "$aports" checkout "$aports_revision" -- community/firefox-esr
port="$aports/community/firefox-esr"
grep -Fx "pkgver=${UPSTREAM_VERSION%esr}" "$port/APKBUILD" >/dev/null ||
    die "The pinned Alpine patch set does not match Firefox $UPSTREAM_VERSION."

# Follow the port's order and use only build compatibility patches for x86_64.
(
    cd "$port"
    awk '$2 ~ /\.patch$|^stab\.h$/ && length($1) == 128 { print $1 "  " $2 }' APKBUILD > "$stage/patch-sums"
    [[ -s "$stage/patch-sums" ]] || die "Missing aports SHA-512 manifest"
    sha512sum --check "$stage/patch-sums"
    : > "$stage/applied"
    while read -r digest patch; do
        case "$patch" in
            stab.h) cp -- "$patch" "$STRATACAT_SRC_DIR/toolkit/crashreporter/google-breakpad/src/" ;;
            *ppc*|loong*|esr-metainfo.patch|widevine.patch) ;;
            *)
                patch --batch --forward -d "$STRATACAT_SRC_DIR" -p1 < "$patch"
                printf '%s\n' "$port/$patch" >> "$stage/applied"
                ;;
        esac
    done < "$stage/patch-sums"
)

# Refresh Cargo's per-file hashes for vendored sources touched by Alpine.
python3 - "$STRATACAT_SRC_DIR" "$stage/applied" <<'PY'
from pathlib import Path
import hashlib
import json
import re
import sys

tree, applied = map(Path, sys.argv[1:])
for patch in map(Path, applied.read_text().splitlines()):
    changes = re.findall(r"^(?:\+\+\+|---) [^/\s]+/(third_party/rust/[^/]+)/([^\s]+)", patch.read_text(), re.M)
    for crate, name in sorted(set(changes)):
        manifest = tree / crate / ".cargo-checksum.json"
        path = tree / crate / name
        if not manifest.exists() or path == manifest:
            continue
        data = json.loads(manifest.read_bytes())
        if path.is_file():
            data["files"][name] = hashlib.sha256(path.read_bytes()).hexdigest()
        else:
            data["files"].pop(name, None)
        manifest.write_text(json.dumps(data))
PY

export PATH="/usr/lib/llvm22/bin:$PATH"
export RUST_TARGET
RUST_TARGET=$(rustc -vV | sed -n 's/^host: //p')
LD_PRELOAD=/usr/lib/libmimalloc-insecure.so.2 bash scripts/build.sh
bash scripts/package.sh
tarball="$repo_dir/dist/stratacat-$stratacat_version-linux-musl-x86_64.tar.xz"
apk_file=$(bash scripts/package-alpine.sh --tarball "$tarball")
apk add --allow-untrusted "$apk_file"
dbus-run-session -- xvfb-run -a python3 scripts/verify-native-runtime.py \
    /opt/stratacat "$output/alpine-x64-runtime-report.json"
if [[ ! "$repo_dir/dist" -ef "$output" ]]; then
    cp -- "$tarball" "$apk_file" "$output/"
fi
update_linux_checksums "$output" "${tarball##*/}" "${apk_file##*/}"
