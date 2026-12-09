#!/usr/bin/env bash
# shellcheck source-path=SCRIPTDIR
set -euo pipefail
# shellcheck source=common.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"

ensure_fresh_binary_buildid() {
    local bin_dir="$obj_dir/dist/bin" build_id=
    local purge_file="$bin_dir/browser/.purgecaches"
    if [[ -f "$obj_dir/buildid.h" ]]; then
        build_id=$(sed -nE 's/^#define[[:blank:]]+MOZ_BUILDID[[:blank:]]+"?([0-9]+)"?[[:space:]]*$/\1/p' "$obj_dir/buildid.h")
    fi
    if [[ -z "$build_id" && -f "$bin_dir/application.ini" ]]; then
        build_id=$(sed -nE 's/^BuildID=([0-9]+)[[:space:]]*$/\1/p' "$bin_dir/application.ini")
    fi

    # A faster build can update browser resources without relinking either binary.
    if [[ -e "$purge_file" || -z "$build_id" ]] ||
        ! grep -aFq -- "$build_id" "$bin_dir/stratacat" 2>/dev/null ||
        ! grep -aFq -- "$build_id" "$bin_dir/libxul.so" 2>/dev/null; then
        MOZ_BUILD_DATE="${MOZ_BUILD_DATE:-$(date +%Y%m%d%H%M%S)}" run_mach build
        rm -f -- "$purge_file"
    fi
}

(( $# == 0 )) || die "Usage: scripts/package.sh"
enter_source
require_build
ensure_ublock_xpi
ensure_localcdn_xpi
ensure_fresh_binary_buildid
run_mach package

mach_dist="$obj_dir/dist"
package_name="$mach_dist/package_name.txt"
shopt -s nullglob
if [[ -f "$package_name" ]]; then
    package_path="$mach_dist/$(<"$package_name")"
else
    packages=("$mach_dist"/stratacat-*.tar.*)
    (( ${#packages[@]} == 1 )) || die "Expected one Stratacat tarball in $mach_dist. Found ${#packages[@]}."
    package_path="${packages[0]}"
fi
[[ -f "$package_path" ]] || die "Missing $package_path"

dist_dir="$repo_dir/dist"
mkdir -p -- "$dist_dir"
stage=$(mktemp -d "$dist_dir/.package.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
mkdir -- "$stage/unpacked"
tar -xf "$package_path" -C "$stage/unpacked"
entries=("$stage/unpacked"/*)
(( ${#entries[@]} == 1 )) && [[ -f "${entries[0]}/application.ini" ]] ||
    die "Expected a single browser application directory in $package_path"
app_dir="${entries[0]}"
bridge="$stage/stratacat-vpn-bridge"
if [[ -v STRATACAT_PREBUILT_VPN_BRIDGE || -v BRANDBROWSER_PREBUILT_VPN_BRIDGE ]]; then
    bridge="$build_dir/bin/stratacat-vpn-bridge"
    [[ -f "$bridge" ]] || die "Missing $bridge"
else
    command -v go >/dev/null || die "Install Go or set STRATACAT_PREBUILT_VPN_BRIDGE or BRANDBROWSER_PREBUILT_VPN_BRIDGE to use the prebuilt bridge."
    go build -C "$repo_dir/tools/vpn-bridge" -trimpath -o "$bridge" ./cmd/brandbrowser-vpn-bridge
fi
install -m755 -- "$bridge" "$app_dir/stratacat-vpn-bridge"
agent="$stage/stratacat-agent"
if [[ -v STRATACAT_PREBUILT_AGENT || -v BRANDBROWSER_PREBUILT_AGENT ]]; then
    agent="$build_dir/bin/stratacat-agent"
    [[ -f "$agent" ]] || die "Missing $agent"
else
    command -v go >/dev/null || die "Install Go or set STRATACAT_PREBUILT_AGENT or BRANDBROWSER_PREBUILT_AGENT to use the prebuilt agent."
    go build -C "$repo_dir/tools/agent-mcp" -trimpath -o "$agent" ./cmd/brandbrowser-agent
fi
install -m755 -- "$agent" "$app_dir/stratacat-agent"
install -Dm644 -- "$repo_dir/config/policies.json" "$app_dir/distribution/policies.json"
install -Dm644 -- "$ublock_xpi" "$app_dir/distribution/extensions/$UBLOCK_ORIGIN_XPI"
install -Dm644 -- "$localcdn_xpi" "$app_dir/distribution/extensions/$LOCALCDN_XPI"
if [[ -f "$repo_dir/packaging/stratacat.desktop" ]]; then
    install -m644 -- "$repo_dir/packaging/stratacat.desktop" "$app_dir/stratacat.desktop"
fi
branding_dir="$repo_dir/overlay/browser/branding/stratacat"
for size in 16 22 24 32 48 64 128 256; do
    icon="$branding_dir/default${size}.png"
    [[ -f "$icon" ]] || die "Missing $icon"
    install -Dm644 -- "$icon" "$app_dir/icons/hicolor/${size}x${size}/apps/stratacat.png"
done
svg_icon="$branding_dir/content/about-logo.svg"
[[ -f "$svg_icon" ]] || die "Missing $svg_icon"
install -Dm644 -- "$svg_icon" "$app_dir/icons/hicolor/scalable/apps/stratacat.svg"
install -m644 -- "$repo_dir/LICENSE" "$repo_dir/THIRD_PARTY_NOTICES.md" "$app_dir/"

artifact="stratacat-1.0-linux-$(uname -m).tar.xz"
rm -f -- "$app_dir/browser/.purgecaches"
tar -cJf "$stage/$artifact" -C "$stage/unpacked" -- "${app_dir##*/}"
(cd -- "$stage" && sha256sum -- "$artifact") > "$stage/SHA256SUMS"
# Serialize publication of the tarball and its checksum.
exec 8<"$dist_dir"
flock -x 8
mv -fT -- "$stage/$artifact" "$dist_dir/$artifact"
mv -fT -- "$stage/SHA256SUMS" "$dist_dir/SHA256SUMS"
printf '%s\n' "$dist_dir/$artifact"
