#!/usr/bin/env bash
set -euo pipefail
source "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"

(( $# == 0 )) || die "Usage: scripts/fetch-upstream.sh"
if ! [[ -f "$archive" ]] || ! verify_archive "$archive"; then
    mkdir -p -- "$(dirname -- "$archive")"
    download=$(mktemp "$archive.part.XXXXXXXX")
    trap 'rm -f -- "$download"' EXIT
    curl --fail --location --silent --show-error --retry 3 --output "$download" "$UPSTREAM_URL"
    verify_archive "$download" || die "SHA-256 mismatch for $UPSTREAM_TARBALL"
    mv -fT -- "$download" "$archive"
fi
ensure_ublock_xpi
ensure_localcdn_xpi
printf '%s\n' "$archive" "$ublock_xpi" "$localcdn_xpi"
