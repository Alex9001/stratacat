#!/usr/bin/env bash
set -euo pipefail

repo_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
tarball="$repo_dir/dist/brand-browser-1.0-linux-$(uname -m).tar.xz"
app_root="$repo_dir/dist/app"
stamp_file="$app_root/.sha256"
app_bin="$app_root/brand-browser/brand-browser"

if [[ -f "$tarball" ]]; then
    want_sha=$(sha256sum -- "$tarball" | awk '{print $1}')
    have_sha=$(cat -- "$stamp_file" 2>/dev/null || true)
    if [[ ! -x "$app_bin" || "$want_sha" != "$have_sha" ]]; then
        mkdir -p -- "$repo_dir/dist"
        tmp_dir=$(mktemp -d "$repo_dir/dist/.app.XXXXXXXX")
        trap 'rm -rf -- "$tmp_dir"' EXIT
        tar -xf "$tarball" -C "$tmp_dir"
        printf '%s\n' "$want_sha" > "$tmp_dir/.sha256"
        rm -rf -- "$app_root"
        mv -T -- "$tmp_dir" "$app_root"
        trap - EXIT
    fi
    exec "$app_bin" "$@"
elif [[ -x "$repo_dir/build/obj-brandbrowser/dist/bin/brand-browser" ]]; then
    exec "$repo_dir/build/obj-brandbrowser/dist/bin/brand-browser" "$@"
else
    printf 'Brand Browser not found. Run scripts/package.sh first.\n' >&2
    exit 1
fi
