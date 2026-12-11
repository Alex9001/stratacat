#!/usr/bin/env bash
set -euo pipefail

die() {
    printf 'Stratacat: %s\n' "$*" >&2
    exit 1
}

usage() {
    cat <<'EOF'
Usage: scripts/package-arch.sh [--tarball PATH] [--output-dir DIR] [--version VER]

Build an Arch Linux package with makepkg from a local x86_64 release tarball.
Defaults: dist/stratacat-1.1.0-linux-x86_64.tar.xz, dist/, version 1.1.0.
Run as a regular user on an x86_64 host with makepkg installed.
EOF
}

repo_dir=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
source_name=stratacat-1.1.0-linux-x86_64.tar.xz
tarball="$repo_dir/dist/$source_name"
output_dir="$repo_dir/dist"
version=1.1.0
while (( $# )); do
    case "$1" in
        -h|--help) usage; exit 0 ;;
        --tarball|--output-dir|--version)
            [[ -n ${2:-} && $2 != --* ]] || die "$1 requires a value"
            case "$1" in
                --tarball) tarball=$2 ;;
                --output-dir) output_dir=$2 ;;
                --version) version=$2 ;;
            esac
            shift 2
            ;;
        *) die "Unknown option: $1 (see --help)" ;;
    esac
done

[[ $version =~ ^[0-9][0-9A-Za-z.+_]*$ ]] || die "Invalid Arch package version: $version"
[[ -f "$tarball" ]] || die "Missing tarball: $tarball"
command -v makepkg >/dev/null || die "Install makepkg to build an Arch Linux package."

umask 022
mkdir -p -- "$output_dir"
output_dir=$(CDPATH= cd -- "$output_dir" && pwd -P)
stage=$(mktemp -d "$output_dir/.package-arch.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
cp -- "$tarball" "$stage/$source_name"
checksum=$(sha256sum < "$stage/$source_name")
# Point the staged recipe at the caller's local archive and pin its contents.
sed -e "s/^pkgver=.*/pkgver=$version/" \
    -e "s/^source=.*/source=('$source_name')/" \
    -e "s/^sha256sums=.*/sha256sums=('${checksum%% *}')/" \
    "$repo_dir/packaging/arch/PKGBUILD" > "$stage/PKGBUILD"

(
    CDPATH= cd -- "$stage"
    PKGDEST="$stage" SRCDEST="$stage" BUILDDIR="$stage" LOGDEST="$stage" \
        SRCPKGDEST="$stage" PKGEXT=.pkg.tar.zst makepkg --nodeps --nosign
) >&2
artifact="stratacat-$version-1-x86_64.pkg.tar.zst"
[[ -s "$stage/$artifact" ]] && tar --zstd -tf "$stage/$artifact" >/dev/null ||
    die "makepkg did not create a readable $artifact"
mv -fT -- "$stage/$artifact" "$output_dir/$artifact"
printf '%s\n' "$output_dir/$artifact"
