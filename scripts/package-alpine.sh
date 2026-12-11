#!/usr/bin/env bash
set -euo pipefail
source "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"

tarball="$repo_dir/dist/stratacat-$stratacat_version-linux-musl-x86_64.tar.xz"
output_dir="$repo_dir/dist"
version=$stratacat_version
while (( $# )); do
    case "$1" in
        -h|--help)
            echo 'Usage: scripts/package-alpine.sh [--tarball PATH] [--output-dir DIR] [--version VER]'
            exit ;;
        --tarball|--output-dir|--version)
            [[ -n ${2:-} && $2 != --* ]] || die "$1 requires a value"
            case "$1" in
                --tarball) tarball=$2 ;;
                --output-dir) output_dir=$2 ;;
                --version) version=$2 ;;
            esac
            shift 2 ;;
        *) die "Unknown option: $1" ;;
    esac
done

[[ -f $tarball ]] || die "Missing tarball: $tarball"
command -v apk >/dev/null || die "Install apk-tools to build an Alpine package."
command -v patchelf >/dev/null || die "Install patchelf to validate the musl interpreter."
as_root=()
if (( EUID != 0 )); then
    command -v fakeroot >/dev/null || die "Install fakeroot to build an Alpine package as a regular user."
    as_root=(fakeroot)
fi
[[ $version =~ ^[0-9][a-z0-9._]*$ ]] && apk version --check "$version" >/dev/null 2>&1 || die "Invalid APK version: $version"
umask 022
mkdir -p -- "$output_dir"
output_dir=$(CDPATH= cd -- "$output_dir" && pwd -P)
stage=$(mktemp -d "$output_dir/.package-alpine.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
srcdir="$stage/src"
pkgdir="$stage/pkg"
mkdir "$srcdir" "$pkgdir"
tar -o -xJf "$tarball" -C "$srcdir"
source "$repo_dir/packaging/alpine/APKBUILD"
package
artifact="$pkgname-$version-r$pkgrel.apk"
"${as_root[@]}" apk mkpkg --files "$pkgdir" --output "$stage/$artifact" \
    --info "name:$pkgname" --info "version:$version-r$pkgrel" --info "arch:$arch" \
    --info "description:$pkgdesc" --info "license:$license" --info "url:$url" \
    --info "depends:$depends" >&2
apk verify --allow-untrusted "$stage/$artifact" >&2
[[ ! -d "$output_dir/$artifact" ]] || die "Expected a file at $output_dir/$artifact"
mv -f -- "$stage/$artifact" "$output_dir/$artifact"
printf '%s\n' "$output_dir/$artifact"
