#!/usr/bin/env bash
# shellcheck source-path=SCRIPTDIR
set -euo pipefail

usage() {
    cat <<'EOF'
Usage: scripts/package-macos.sh [--arch arm64|x86_64] [--app PATH | --objdir PATH]
                                [--helpers-dir PATH]

Package Stratacat.app as a tar.gz and, on macOS, a DMG. The default objdir
comes from STRATACAT_OBJ_DIR or build/latest-obj-dir. Go helpers are built
from source unless --helpers-dir points to prebuilt macOS binaries.
EOF
}

arch=$(uname -m)
[[ "$arch" != aarch64 ]] || arch=arm64
app=
obj=${STRATACAT_OBJ_DIR:-}
helpers=
while (( $# )); do
    case "$1" in
        -h|--help) usage; exit 0 ;;
        --arch|--app|--objdir|--helpers-dir)
            if (( $# < 2 )) || [[ -z "$2" ]]; then usage >&2; exit 2; fi
            case "$1" in
                --arch) arch=$2 ;;
                --app) app=$2 ;;
                --objdir) obj=$2 ;;
                --helpers-dir) helpers=$2 ;;
            esac
            shift 2
            ;;
        *) usage >&2; exit 2 ;;
    esac
done

# shellcheck source=common.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"

case "$arch" in
    arm64) goarch=arm64 ;;
    x86_64) goarch=amd64 ;;
    *) die "Unsupported macOS architecture $arch. Use arm64 or x86_64." ;;
esac
if [[ -z "$app" ]]; then
    pointer=$(latest_build_pointer)
    if [[ -z "$obj" && -f "$pointer" ]]; then obj=$(<"$pointer"); fi
    [[ -n "$obj" ]] || die "Pass --app or --objdir with a built Stratacat bundle."
    app="$obj/dist/Stratacat.app"
    if [[ -d "$obj/dist/stratacat/Stratacat.app" ]]; then
        app="$obj/dist/stratacat/Stratacat.app"
    fi
fi
[[ -x "$app/Contents/MacOS/stratacat" && -f "$app/Contents/Info.plist" ]] ||
    die "Missing a built Stratacat.app at $app. Run mach package or pass --app."

macos=0
if [[ $(uname -s) == Darwin ]]; then
    macos=1
    lipo -verify_arch "$arch" "$app/Contents/MacOS/stratacat" ||
        die "$app does not contain a $arch browser executable."
fi

if command -v shasum >/dev/null; then
    sha256=(shasum -a 256)
elif command -v sha256sum >/dev/null; then
    sha256=(sha256sum)
else
    die "Install shasum or sha256sum to verify XPIs and write SHA256SUMS."
fi

dist="$repo_dir/dist"
mkdir -p -- "$dist"
stage=$(mktemp -d "$dist/.package-macos.XXXXXXXX")
lock="$dist/.package.lock"
locked=0
cleanup() {
    if (( locked )); then rmdir -- "$lock" || :; fi
    rm -rf -- "$stage"
}
trap cleanup EXIT

staged_app="$stage/image/Stratacat.app"
mkdir -- "$stage/image"
if (( macos )); then
    ditto "$app" "$staged_app"
else
    cp -a -- "$app" "$staged_app"
fi

stage_xpi() {
    local name=$1 url=$2 expected=$3 output="$extensions/$1" actual
    if [[ -f "$build_dir/downloads/$name" ]]; then
        cp -- "$build_dir/downloads/$name" "$output"
    else
        curl --fail --location --silent --show-error --retry 3 --output "$output" "$url"
    fi
    actual=$("${sha256[@]}" < "$output")
    [[ "${actual%% *}" == "$expected" ]] || die "SHA-256 mismatch for $name. Check build/downloads and upstream.lock."
}

install_helper() {
    local name=$1 module=$2 command_name=$3 binary="$staged_app/Contents/MacOS/$1"
    if [[ -n "$helpers" ]]; then
        install -m755 -- "$helpers/$name" "$binary"
    else
        [[ -f "$repo_dir/tools/$module/go.mod" ]] || die "Missing tools/$module/go.mod. Restore the helper source or pass --helpers-dir."
        command -v go >/dev/null || die "Install Go or pass --helpers-dir."
        GOOS=darwin GOARCH="$goarch" GOAMD64=v1 CGO_ENABLED=0 \
            go build -C "$repo_dir/tools/$module" -trimpath -buildvcs=false -ldflags='-s -w' -o "$binary" "./cmd/$command_name"
    fi
    if (( macos )); then
        lipo -verify_arch "$arch" "$binary" || die "$name does not contain a $arch executable."
        codesign --force --sign - "$binary"
    fi
}

install_helper stratacat-vpn-bridge vpn-bridge brandbrowser-vpn-bridge
install_helper stratacat-agent agent-mcp brandbrowser-agent
resources="$staged_app/Contents/Resources"
extensions="$resources/distribution/extensions"
mkdir -p -- "$extensions"
install -m644 -- "$repo_dir/config/policies.json" "$resources/distribution/policies.json"
install -m644 -- "$repo_dir/LICENSE" "$repo_dir/THIRD_PARTY_NOTICES.md" "$resources/"
stage_xpi "$UBLOCK_ORIGIN_XPI" "$UBLOCK_ORIGIN_URL" "$UBLOCK_ORIGIN_SHA256"
stage_xpi "$LOCALCDN_XPI" "$LOCALCDN_URL" "$LOCALCDN_SHA256"

base="stratacat-$stratacat_version-macos-$arch"
artifacts=("$base.tar.gz")
if (( macos )); then
    # Re-sign nested bundles inside-out so ad-hoc linker-signed helpers like
    # plugin-container.app get a valid _CodeSignature/CodeResources before
    # sealing the outer Stratacat.app bundle.
    while IFS= read -r -d '' sub; do
        codesign --force --sign - "$sub"
    done < <(find "$staged_app/Contents" -maxdepth 4 \( -name '*.app' -o -name '*.framework' \) -print0)
    # Changes to the bundle require a new signature over its resources.
    codesign --force --sign - "$staged_app"
    codesign --verify --deep --strict "$staged_app"
    hdiutil create -volname Stratacat -srcfolder "$stage/image" -format UDZO "$stage/$base.dmg"
    artifacts+=("$base.dmg")
fi
tar -czf "$stage/$base.tar.gz" -C "$stage/image" Stratacat.app
(CDPATH= cd -- "$stage" && "${sha256[@]}" "${artifacts[@]}") > "$stage/new-sums"

# Serialize checksum updates from concurrent macOS packaging runs.
for (( attempt=0; attempt<30; attempt++ )); do
    if mkdir -- "$lock" 2>/dev/null; then locked=1; break; fi
    sleep 1
done
(( locked )) || die "Could not lock $dist. Check for an active packager before removing $lock."
if [[ -f "$dist/SHA256SUMS" ]]; then
    awk -v stem="$base" -v dmg="$macos" '
        $2 != stem ".tar.gz" && (!dmg || $2 != stem ".dmg")
    ' "$dist/SHA256SUMS" > "$stage/SHA256SUMS"
else
    : > "$stage/SHA256SUMS"
fi
cat "$stage/new-sums" >> "$stage/SHA256SUMS"
mv -f -- "$stage/SHA256SUMS" "$dist/SHA256SUMS"
for artifact in "${artifacts[@]}"; do
    mv -f -- "$stage/$artifact" "$dist/$artifact"
    printf '%s\n' "$dist/$artifact"
done
