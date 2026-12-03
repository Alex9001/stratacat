#!/usr/bin/env bash
set -euo pipefail
source "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"

enter_source
require_build
if (( $# == 0 )); then
    set -- browser/components/enterprisepolicies/tests
fi
run_mach test "$@"
