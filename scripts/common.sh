#!/usr/bin/env bash
set -euo pipefail

repo_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
build_dir="$repo_dir/build"
patch_dir="$repo_dir/patches"

die() {
    printf 'Brand Browser: %s\n' "$*" >&2
    exit 1
}

[[ -f "$repo_dir/upstream.lock" ]] || die "Missing $repo_dir/upstream.lock"
# shellcheck source=../upstream.lock
source "$repo_dir/upstream.lock"
archive="$build_dir/downloads/$UPSTREAM_TARBALL"

verify_archive() {
    printf '%s  %s\n' "$UPSTREAM_SHA256" "$1" | sha256sum --check --status
}

select_source() {
    [[ -d "$patch_dir" ]] || die "Missing patch directory: $patch_dir"
    local LC_ALL=C patch_id
    shopt -s nullglob
    patches=("$patch_dir"/*.patch)
    shopt -u nullglob
    (( ${#patches[@]} > 0 )) || die "No Firefox patches found in $patch_dir"
    patch_id=$(cd -- "$patch_dir" && sha256sum -- "${patches[@]##*/}" | sha256sum)
    source_dir="$build_dir/$UPSTREAM_EXTRACTED_DIR/${UPSTREAM_SHA256:0:16}-${patch_id:0:16}"
    obj_dir="$source_dir/obj-brand-browser"
}

enter_source() {
    select_source
    [[ -f "$source_dir/mach" ]] || die "Missing $source_dir/mach. Run scripts/apply-patches.sh first."
    exec 9>"$source_dir/.mach.lock"
    flock -x 9
    cd -- "$source_dir"
}

require_build() {
    [[ -f "$obj_dir/dist/bin/application.ini" ]] ||
        die "Missing $obj_dir/dist/bin/application.ini. Run scripts/build.sh first."
}

run_mach() {
    local python
    if command -v python3.12 >/dev/null; then
        python=$(command -v python3.12)
    elif command -v uv >/dev/null; then
        python=$(uv python find --managed-python 3.12) ||
            die "Python 3.12 is required. Run uv python install 3.12."
    else
        die "Install Python 3.12 or install it with uv python install 3.12."
    fi
    MOZCONFIG="$repo_dir/scripts/mozconfig" GIT_CEILING_DIRECTORIES="$(dirname -- "$source_dir")" \
        "$python" ./mach "$@" 9>&-
}
