#!/usr/bin/env bash
set -euo pipefail
source "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"

(( $# == 0 )) || die "Usage: scripts/package.sh"
enter_source
require_build
run_mach package

package_name="$obj_dir/dist/package_name.txt"
[[ -f "$package_name" ]] || die "Missing $package_name"
package_path="$obj_dir/dist/$(<"$package_name")"
[[ -f "$package_path" ]] || die "Missing $package_path"

dist_dir="$repo_dir/dist"
mkdir -p -- "$dist_dir"
stage=$(mktemp -d "$dist_dir/.package.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
mkdir -- "$stage/unpacked"
tar -xf "$package_path" -C "$stage/unpacked"
shopt -s nullglob
entries=("$stage/unpacked"/*)
(( ${#entries[@]} == 1 )) && [[ -f "${entries[0]}/application.ini" ]] ||
    die "Expected a single browser application directory in $package_path"
app_dir="${entries[0]}"
install -Dm644 -- "$repo_dir/config/policies.json" "$app_dir/distribution/policies.json"
install -m644 -- "$repo_dir/LICENSE" "$repo_dir/THIRD_PARTY_NOTICES.md" "$app_dir/"

artifact="brand-browser-1.0-linux-$(uname -m).tar.xz"
tar -cJf "$stage/$artifact" -C "$stage/unpacked" -- "${app_dir##*/}"
mv -fT -- "$stage/$artifact" "$dist_dir/$artifact"
printf '%s\n' "$dist_dir/$artifact"
