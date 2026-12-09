#!/usr/bin/env bash
# shellcheck source-path=SCRIPTDIR
set -euo pipefail
# shellcheck source=common.sh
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
if [[ -n "$upstream_dir" ]]; then
    [[ -f "$upstream_dir/mach" ]] || die "Missing $upstream_dir/mach"
else
    [[ -f "$archive" ]] || die "Missing $archive. Run scripts/fetch-upstream.sh first."
fi

stage_parent="$build_dir"
if ! "$check"; then
    stage_parent=$(dirname -- "$source_dir")
fi
mkdir -p -- "$stage_parent"
stage=$(mktemp -d "$stage_parent/.patch.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
tree="$stage/$UPSTREAM_EXTRACTED_DIR"
if [[ -n "$upstream_dir" ]]; then
    mkdir -- "$tree"
    cp -a --reflink=auto -- "$upstream_dir/." "$tree/"
else
    cp --reflink=auto -- "$archive" "$stage/upstream.tar.xz"
    verify_archive "$stage/upstream.tar.xz" || die "SHA-256 mismatch for $archive"
    tar -xJf "$stage/upstream.tar.xz" -C "$stage" --no-same-owner
    [[ -f "$tree/mach" ]] || die "Missing $UPSTREAM_EXTRACTED_DIR/mach in $UPSTREAM_TARBALL"
fi
for patch in "${patches[@]}"; do
    printf 'Applying %s\n' "${patch##*/}" >&2
    GIT_CEILING_DIRECTORIES="$stage" git -C "$tree" apply -- "$patch"
done
if [[ -d "$overlay_dir" ]]; then
    cp -a -- "$overlay_dir/." "$tree/"
fi

if "$check"; then
    printf '%s\n' 'Patch series applies cleanly.'
else
    # Publish the complete tree in one rename. Another run may publish it first.
    if ! mv -nT -- "$tree" "$source_dir" && [[ ! -f "$source_dir/mach" ]]; then
        die "Could not publish $source_dir"
    fi
    [[ -f "$source_dir/mach" ]] || die "Missing $source_dir/mach"
    printf '%s\n' "$source_dir"
fi
