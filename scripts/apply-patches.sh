#!/usr/bin/env bash
set -euo pipefail
source "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"

case "$#:${1:-}" in
    0:) check=false ;;
    1:--check) check=true ;;
    *) die "Usage: scripts/apply-patches.sh [--check]" ;;
esac

select_source
if ! "$check" && [[ -f "$source_dir/mach" ]]; then
    printf '%s\n' "$source_dir"
    exit 0
fi
[[ -f "$archive" ]] || die "Missing $archive. Run scripts/fetch-upstream.sh first."
verify_archive "$archive" || die "SHA-256 mismatch for $archive"

stage=$(mktemp -d "$build_dir/.patch.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
tar -xJf "$archive" -C "$stage" --no-same-owner
tree="$stage/$UPSTREAM_EXTRACTED_DIR"
[[ -f "$tree/mach" ]] || die "Missing $UPSTREAM_EXTRACTED_DIR/mach in $UPSTREAM_TARBALL"
for patch in "${patches[@]}"; do
    printf 'Applying %s\n' "${patch##*/}" >&2
    GIT_CEILING_DIRECTORIES="$stage" git -C "$tree" apply -- "$patch"
done

if "$check"; then
    printf '%s\n' 'Patch series applies cleanly.'
else
    mkdir -p -- "$(dirname -- "$source_dir")"
    # Publish the complete tree in one rename. Another run may publish it first.
    if ! mv -nT -- "$tree" "$source_dir" && [[ ! -f "$source_dir/mach" ]]; then
        die "Could not publish $source_dir"
    fi
    [[ -f "$source_dir/mach" ]] || die "Missing $source_dir/mach"
    printf '%s\n' "$source_dir"
fi
