#!/usr/bin/env bash
# shellcheck source-path=SCRIPTDIR
set -euo pipefail
# shellcheck source=common.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"

enter_source
require_build
if (( $# > 0 )); then
    run_mach test "$@"
else
    node --test "$repo_dir/tests/unit/core.test.mjs" "$repo_dir/tests/unit/agent_protocol.test.mjs"
    node --test "$overlay_dir/browser/components/brandbrowser/content/brand-ui.test.mjs"
    go test -C "$repo_dir/tools/vpn-bridge" -count=1 -race ./...
    go test -C "$repo_dir/tools/agent-mcp" -count=1 -race ./...
    run_mach xpcshell-test browser/components/brandbrowser/tests/unit/
    run_mach mochitest --headless browser/components/brandbrowser/tests/browser/
fi
