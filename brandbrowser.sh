#!/usr/bin/env bash
set -euo pipefail

repo_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
app_root="$repo_dir/dist/app"
overlay_branding="$repo_dir/overlay/browser/branding/brandbrowser"

desktop_exec_quote() {
    local value=$1
    value=${value//\\/\\\\}
    value=${value//\"/\\\"}
    value=${value//\$/\\$}
    value=${value//\`/\\\`}
    value=${value//\%/%%}
    # The desktop entry string parser unescapes backslashes before Exec parsing.
    value=${value//\\/\\\\}
    printf '"%s"' "$value"
}

refresh_desktop_caches() {
    local data_home=$1
    if command -v gtk-update-icon-cache >/dev/null 2>&1; then
        gtk-update-icon-cache -f -t -q "$data_home/icons/hicolor" >/dev/null 2>&1 || true
    fi
    if command -v update-desktop-database >/dev/null 2>&1; then
        update-desktop-database "$data_home/applications" >/dev/null 2>&1 || true
    fi
    if command -v kbuildsycoca6 >/dev/null 2>&1; then
        kbuildsycoca6 >/dev/null 2>&1 || true
    fi
}

install_desktop_integration() {
    [[ -n "${HOME:-}" && -d "$HOME" && -w "$HOME" ]] || return 0

    local data_home="${XDG_DATA_HOME:-$HOME/.local/share}"
    local icons_root="$data_home/icons/hicolor"
    local applications_dir="$data_home/applications"
    local bundled_icons="$app_root/brand-browser/icons/hicolor"
    local template="$repo_dir/packaging/brand-browser.desktop"
    local desktop_file="$applications_dir/brand-browser.desktop"
    local size source target quoted_exec tmp line rest

    mkdir -p -- "$applications_dir" 2>/dev/null || return 0

    for size in 16 22 24 32 48 64 128 256; do
        source="$bundled_icons/${size}x${size}/apps/brand-browser.png"
        [[ -f "$source" ]] || source="$overlay_branding/default${size}.png"
        [[ -f "$source" ]] || continue
        target="$icons_root/${size}x${size}/apps/brand-browser.png"
        install -Dm644 -- "$source" "$target" >/dev/null 2>&1 || true
    done

    source="$bundled_icons/scalable/apps/brand-browser.svg"
    [[ -f "$source" ]] || source="$overlay_branding/content/about-logo.svg"
    if [[ -f "$source" ]]; then
        install -Dm644 -- "$source" "$icons_root/scalable/apps/brand-browser.svg" >/dev/null 2>&1 || true
    fi

    if [[ -f "$template" ]]; then
        quoted_exec=$(desktop_exec_quote "$repo_dir/brandbrowser.sh")
        if tmp=$(mktemp "$applications_dir/.brand-browser.desktop.XXXXXXXX" 2>/dev/null); then
            while IFS= read -r line || [[ -n "$line" ]]; do
                case "$line" in
                    Exec=brand-browser*)
                        rest=${line#Exec=brand-browser}
                        printf 'Exec=%s%s\n' "$quoted_exec" "$rest"
                        ;;
                    *)
                        printf '%s\n' "$line"
                        ;;
                esac
            done < "$template" > "$tmp"
            chmod 0644 -- "$tmp" 2>/dev/null || true
            if ! mv -fT -- "$tmp" "$desktop_file" 2>/dev/null; then
                rm -f -- "$tmp" 2>/dev/null || true
            fi
        fi
    fi

    refresh_desktop_caches "$data_home"
    return 0
}

if [[ "${1:-}" == "--install-desktop" ]]; then
    install_desktop_integration || true
    exit 0
fi

tarball="$repo_dir/dist/brand-browser-1.0-linux-$(uname -m).tar.xz"
stamp_file="$app_root/.sha256"
app_bin="$app_root/brand-browser/brand-browser"
build_bin="$repo_dir/build/obj-brandbrowser/dist/bin/brand-browser"
fresh_extract=0
browser_bin=
if [[ -f "$tarball" ]]; then
    want_sha=$(sha256sum -- "$tarball" | awk '{print $1}')
    have_sha=$(cat -- "$stamp_file" 2>/dev/null || true)
    if [[ ! -x "$app_bin" || "$want_sha" != "$have_sha" ]]; then
        mkdir -p -- "$repo_dir/dist"
        tmp_dir=$(mktemp -d "$repo_dir/dist/.app.XXXXXXXX")
        trap 'rm -rf -- "$tmp_dir"' EXIT
        tar -xf "$tarball" -C "$tmp_dir"
        printf '%s\n' "$want_sha" > "$tmp_dir/.sha256"
        rm -rf -- "$app_root"
        mv -T -- "$tmp_dir" "$app_root"
        trap - EXIT
        fresh_extract=1
    fi
    browser_bin="$app_bin"
elif [[ -x "$build_bin" ]]; then
    browser_bin="$build_bin"
else
    printf 'Brand Browser not found. Run scripts/package.sh first.\n' >&2
    exit 1
fi

desktop_file=
if [[ -n "${HOME:-}" ]]; then
    desktop_file="${XDG_DATA_HOME:-$HOME/.local/share}/applications/brand-browser.desktop"
fi
if (( fresh_extract )) || [[ -n "$desktop_file" && ! -f "$desktop_file" ]]; then
    install_desktop_integration || true
fi

exec "$browser_bin" "$@"
