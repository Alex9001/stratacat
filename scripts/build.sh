#!/usr/bin/env bash
# shellcheck source-path=SCRIPTDIR
set -euo pipefail
# shellcheck source=common.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"

case "$#:${1:-}" in
    0:) ;;
    1:--faster) ;;
    *) die "Usage: scripts/build.sh [--faster]" ;;
esac

enter_source
browser_dir="$obj_dir/dist/bin/browser"
if [[ ${1:-} == --faster ]]; then
    require_build
    run_mach build faster
    if [[ -d "$browser_dir" ]]; then
        touch -- "$browser_dir/.purgecaches"
    fi
else
    # Keep the export and misc tiers on the same BuildID.
    MOZ_BUILD_DATE="${MOZ_BUILD_DATE:-$(date +%Y%m%d%H%M%S)}" run_mach build
    rm -f -- "$browser_dir/.purgecaches"
fi

pointer=$(latest_build_pointer)
mkdir -p -- "$(dirname -- "$pointer")"
tmp_pointer=$(mktemp "$pointer.XXXXXXXX")
trap 'rm -f -- "$tmp_pointer"' EXIT
obj_pointer=$obj_dir
if declare -F mach_path >/dev/null; then
    obj_pointer=$(mach_path "$obj_dir")
fi
printf '%s\n' "$obj_pointer" > "$tmp_pointer"
[[ ! -d "$pointer" ]] || die "Expected a file at $pointer"
mv -f -- "$tmp_pointer" "$pointer"
