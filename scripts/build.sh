#!/usr/bin/env bash
set -euo pipefail
source "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"

case "$#:${1:-}" in
    0:) ;;
    1:--faster) ;;
    *) die "Usage: scripts/build.sh [--faster]" ;;
esac

enter_source
if [[ ${1:-} == --faster ]]; then
    require_build
    run_mach build faster
else
    run_mach build
fi
