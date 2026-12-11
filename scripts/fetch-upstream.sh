#!/usr/bin/env bash
set -euo pipefail
source "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"

(( $# == 0 )) || die "Usage: scripts/fetch-upstream.sh"
if ! [[ -f "$archive" ]] || ! verify_archive "$archive"; then
    mkdir -p -- "$(dirname -- "$archive")"
    download=$(mktemp "$archive.part.XXXXXXXX")
    trap 'rm -f -- "$download"' EXIT
    fetched=0
    for _attempt in $(seq 1 20); do
        if curl --http1.1 --fail --location --silent --show-error \
            --connect-timeout 20 --speed-time 30 --speed-limit 10240 \
            --continue-at - --output "$download" "$UPSTREAM_URL"; then
            fetched=1
            break
        fi
        sleep 3
    done
    (( fetched == 1 )) || die "Failed to download $UPSTREAM_TARBALL"
    verify_archive "$download" || die "SHA-256 mismatch for $UPSTREAM_TARBALL"
    [[ ! -d "$archive" ]] || die "Expected a file at $archive"
    mv -f -- "$download" "$archive"
fi
ensure_ublock_xpi
ensure_localcdn_xpi
printf '%s\n' "$archive" "$ublock_xpi" "$localcdn_xpi"
