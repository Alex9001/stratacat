#!/usr/bin/env bash
# shellcheck source-path=SCRIPTDIR
set -euo pipefail

desktop_icon_sizes=(16 22 24 32 48 64 128 256)

die() {
    printf 'Stratacat: %s\n' "$*" >&2
    exit 1
}

latest_build_pointer() {
    printf '%s/build/latest-obj-dir\n' "$repo_dir"
}

# The launcher only needs checkout and desktop integration settings.
if [[ ${stratacat_launcher_only:-} == 1 ]]; then
    return 0
fi

repo_dir=${STRATACAT_REPO_DIR:-${BRANDBROWSER_REPO_DIR:-$(dirname -- "${BASH_SOURCE[0]}")/..}}
repo_dir=$(CDPATH= cd -- "$repo_dir" && pwd -P) || die "Could not resolve repository directory"
build_dir="$repo_dir/build"
patch_dir="$repo_dir/patches"
overlay_dir="$repo_dir/overlay"

[[ -f "$repo_dir/upstream.lock" ]] || die "Missing $repo_dir/upstream.lock"
# shellcheck source=../upstream.lock
source "$repo_dir/upstream.lock"
archive="$build_dir/downloads/$UPSTREAM_TARBALL"
ublock_xpi="$build_dir/downloads/$UBLOCK_ORIGIN_XPI"
localcdn_xpi="$build_dir/downloads/$LOCALCDN_XPI"

verify_archive() {
    printf '%s  %s\n' "$UPSTREAM_SHA256" "$1" | sha256sum --check --status
}

verify_ublock_xpi() {
    printf '%s  %s\n' "$UBLOCK_ORIGIN_SHA256" "$1" | sha256sum --check --status
}

verify_localcdn_xpi() {
    printf '%s  %s\n' "$LOCALCDN_SHA256" "$1" | sha256sum --check --status
}

ensure_xpi() (
    local xpi="$1" url="$2" verify="$3" download
    local filename="${xpi##*/}"
    if [[ -f "$xpi" ]] && "$verify" "$xpi"; then
        return 0
    fi

    mkdir -p -- "$(dirname -- "$xpi")"
    download=$(mktemp "$xpi.part.XXXXXXXX")
    trap 'rm -f -- "$download"' EXIT
    curl --fail --location --silent --show-error --retry 3 --output "$download" "$url" ||
        die "Failed to download $filename"
    "$verify" "$download" || die "SHA-256 mismatch for $filename"
    mv -fT -- "$download" "$xpi"
)

ensure_ublock_xpi() {
    ensure_xpi "$ublock_xpi" "$UBLOCK_ORIGIN_URL" verify_ublock_xpi
}

ensure_localcdn_xpi() {
    ensure_xpi "$localcdn_xpi" "$LOCALCDN_URL" verify_localcdn_xpi
}

hash_overlay_entries() {
    local entry
    find overlay -print0 | LC_ALL=C sort -z | while IFS= read -r -d '' entry; do
        LC_ALL=C stat --printf '%n\0%F\0%a\0' -- "$entry" || return 1
        if [[ -L "$entry" ]]; then
            readlink -z -- "$entry" || return 1
        elif [[ -f "$entry" ]]; then
            sha256sum < "$entry" || return 1
        fi
    done
}

select_source() {
    local series="$patch_dir/series" patch patch_id cache_root pinned_root provenance
    [[ -f "$series" ]] || die "Missing $series"
    patches=()
    while IFS= read -r patch || [[ -n "$patch" ]]; do
        patch=${patch%%#*}
        patch=${patch#"${patch%%[![:space:]]*}"}
        patch=${patch%"${patch##*[![:space:]]}"}
        [[ -n "$patch" ]] || continue
        [[ -f "$patch_dir/$patch" ]] || die "Missing patch listed in $series: $patch_dir/$patch"
        patches+=("$patch_dir/$patch")
    done < "$series"
    (( ${#patches[@]} > 0 )) || die "No Firefox patches listed in $series"

    patch_id=$(
        CDPATH= cd -- "$repo_dir" && {
            sha256sum -- patches/series "${patches[@]#"$repo_dir/"}" || exit 1
            if [[ -e "$overlay_dir" || -L "$overlay_dir" ]]; then
                [[ -d "$overlay_dir" && ! -L "$overlay_dir" ]] || exit 1
                hash_overlay_entries
            fi
        } | sha256sum
    ) || die "Could not hash patch and overlay inputs"
    pinned_root=$(realpath -m -- "$build_dir/$UPSTREAM_EXTRACTED_DIR")
    cache_root="$pinned_root"
    upstream_dir=${STRATACAT_UPSTREAM_DIR:-${BRANDBROWSER_UPSTREAM_DIR:-}}
    if [[ -n "$upstream_dir" ]]; then
        upstream_dir=$(realpath -e -- "$upstream_dir") ||
            die "Could not resolve upstream override"
        provenance=$(printf '%s\0' "$upstream_dir" | sha256sum)
        cache_root="$build_dir/upstream-overrides/${provenance%% *}/$UPSTREAM_EXTRACTED_DIR"
    fi
    local default_source="$cache_root/${UPSTREAM_SHA256:0:16}-${patch_id:0:16}"
    source_dir=$(realpath -m -- "${STRATACAT_SRC_DIR:-${BRANDBROWSER_SRC_DIR:-$default_source}}")
    if [[ -n "$upstream_dir" && ( "$source_dir" == "$pinned_root" || "$source_dir" == "$pinned_root/"* ) ]]; then
        die "Upstream overrides cannot use the pinned upstream source cache: $source_dir"
    fi
    obj_dir=$(realpath -m -- "${STRATACAT_OBJ_DIR:-${BRANDBROWSER_OBJ_DIR:-$source_dir/obj-brand-browser}}")
}

enter_source() {
    select_source
    [[ -f "$source_dir/mach" ]] || die "Missing $source_dir/mach. Run scripts/apply-patches.sh first."
    exec 9>"$source_dir/.mach.lock"
    flock -x 9
    mkdir -p -- "$(dirname -- "$obj_dir")"
    exec 7>"$obj_dir.mach.lock"
    flock -x 7
    CDPATH= cd -- "$source_dir"
}

require_build() {
    [[ -f "$obj_dir/dist/bin/application.ini" ]] ||
        die "Missing $obj_dir/dist/bin/application.ini. Run scripts/build.sh first."
}

run_mach() {
    local python
    local -x PATH="$HOME/.cargo/bin:$PATH"
    if ! command -v ld.lld >/dev/null && [[ -x /opt/rocm/lib/llvm/bin/ld.lld ]]; then
        PATH="/opt/rocm/lib/llvm/bin:$PATH"
    fi

    if command -v python3.12 >/dev/null; then
        python=$(command -v python3.12)
    elif command -v uv >/dev/null; then
        python=$(uv python find --managed-python 3.12) ||
            die "Python 3.12 is required. Run uv python install 3.12."
    else
        die "Install Python 3.12 or install it with uv python install 3.12."
    fi
    STRATACAT_REPO_DIR="$repo_dir" BRANDBROWSER_REPO_DIR="$repo_dir" \
    STRATACAT_SRC_DIR="$source_dir" BRANDBROWSER_SRC_DIR="$source_dir" \
    STRATACAT_OBJ_DIR="$obj_dir" BRANDBROWSER_OBJ_DIR="$obj_dir" \
    STRATACAT_UPSTREAM_DIR="$upstream_dir" BRANDBROWSER_UPSTREAM_DIR="$upstream_dir" \
        MACH_BUILD_PYTHON_NATIVE_PACKAGE_SOURCE=none \
        MOZCONFIG="${MOZCONFIG:-$repo_dir/scripts/mozconfig}" \
        GIT_CEILING_DIRECTORIES="$(dirname -- "$source_dir")" \
        "$python" ./mach "$@" 7>&- 9>&-
}
