#!/usr/bin/env bash
set -euo pipefail

repo_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
app_root="$repo_dir/dist/app"
overlay_branding="$repo_dir/overlay/browser/branding/stratacat"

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
    local data_home=$1 group
    if [[ -d "$data_home/icons/hicolor" ]]; then
        touch -- "$data_home/icons/hicolor" >/dev/null 2>&1 || true
    fi
    if command -v gtk-update-icon-cache >/dev/null 2>&1; then
        gtk-update-icon-cache -f -t -q "$data_home/icons/hicolor" >/dev/null 2>&1 || true
    fi
    if command -v update-desktop-database >/dev/null 2>&1; then
        update-desktop-database "$data_home/applications" >/dev/null 2>&1 || true
    fi
    rm -f -- "${XDG_CACHE_HOME:-$HOME/.cache}/icon-cache.kcache" >/dev/null 2>&1 || true
    if command -v kbuildsycoca6 >/dev/null 2>&1; then
        kbuildsycoca6 --noincremental >/dev/null 2>&1 || true
    elif command -v kbuildsycoca5 >/dev/null 2>&1; then
        kbuildsycoca5 --noincremental >/dev/null 2>&1 || true
    fi
    if command -v dbus-send >/dev/null 2>&1; then
        for group in 0 1 2 3 4 5; do
            dbus-send --session --type=signal /KIconLoader org.kde.KIconLoader.iconChanged "int32:$group" >/dev/null 2>&1 || break
        done
    fi
}

desktop_icons_need_refresh() {
    command -v cmp >/dev/null 2>&1 || return 1
    local icons_root="${XDG_DATA_HOME:-$HOME/.local/share}/icons/hicolor"
    local bundled_icons="$app_root/stratacat/icons/hicolor"
    local size source target
    for size in 16 22 24 32 48 64 128 256; do
        source="$bundled_icons/${size}x${size}/apps/stratacat.png"
        [[ -f "$source" ]] || source="$overlay_branding/default${size}.png"
        target="$icons_root/${size}x${size}/apps/stratacat.png"
        if [[ -f "$source" ]] && ! cmp -s -- "$source" "$target"; then
            return 0
        fi
    done
    source="$bundled_icons/scalable/apps/stratacat.svg"
    [[ -f "$source" ]] || source="$overlay_branding/content/about-logo.svg"
    target="$icons_root/scalable/apps/stratacat.svg"
    if [[ -f "$source" ]] && ! cmp -s -- "$source" "$target"; then
        return 0
    fi
    return 1
}

install_desktop_integration() {
    [[ -n "${HOME:-}" && -d "$HOME" && -w "$HOME" ]] || return 0

    local data_home="${XDG_DATA_HOME:-$HOME/.local/share}"
    local icons_root="$data_home/icons/hicolor"
    local applications_dir="$data_home/applications"
    local bundled_icons="$app_root/stratacat/icons/hicolor"
    local template="$repo_dir/packaging/stratacat.desktop"
    local desktop_file="$applications_dir/stratacat.desktop"
    local size source target quoted_exec tmp line rest

    mkdir -p -- "$applications_dir" 2>/dev/null || return 0
    rm -f -- "$applications_dir/brand-browser.desktop" >/dev/null 2>&1 || true

    for size in 16 22 24 32 48 64 128 256; do
        source="$bundled_icons/${size}x${size}/apps/stratacat.png"
        [[ -f "$source" ]] || source="$overlay_branding/default${size}.png"
        [[ -f "$source" ]] || continue
        target="$icons_root/${size}x${size}/apps/stratacat.png"
        install -Dm644 -- "$source" "$target" >/dev/null 2>&1 || true
    done

    source="$bundled_icons/scalable/apps/stratacat.svg"
    [[ -f "$source" ]] || source="$overlay_branding/content/about-logo.svg"
    if [[ -f "$source" ]]; then
        install -Dm644 -- "$source" "$icons_root/scalable/apps/stratacat.svg" >/dev/null 2>&1 || true
    fi

    if [[ -f "$template" ]]; then
        quoted_exec=$(desktop_exec_quote "$repo_dir/stratacat.sh")
        if tmp=$(mktemp "$applications_dir/.stratacat.desktop.XXXXXXXX" 2>/dev/null); then
            while IFS= read -r line || [[ -n "$line" ]]; do
                case "$line" in
                    Exec=stratacat*)
                        rest=${line#Exec=stratacat}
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

# Rebind a copied legacy profiles.ini/installs.ini so Stratacat claims the
# previously active default profile on first launch instead of creating an
# empty dedicated profile for the new installation directory.
rebind_migrated_profiles_ini() {
    local root=$1
    local profiles_ini="$root/profiles.ini"
    local installs_ini="$root/installs.ini"
    [[ -f "$profiles_ini" ]] || return 0

    local default_path= section= line key val
    if [[ -f "$installs_ini" ]]; then
        while IFS= read -r line || [[ -n "$line" ]]; do
            line=${line%$'\r'}
            case "$line" in
                Default=*)
                    val=${line#Default=}
                    if [[ -n "$val" ]]; then
                        default_path=$val
                        break
                    fi
                    ;;
            esac
        done < "$installs_ini"
    fi

    if [[ -z "$default_path" ]]; then
        section=
        while IFS= read -r line || [[ -n "$line" ]]; do
            line=${line%$'\r'}
            case "$line" in
                \[*\]) section=${line#\[}; section=${section%\]} ;;
                Default=*)
                    if [[ "$section" == Install* ]]; then
                        val=${line#Default=}
                        if [[ -n "$val" ]]; then
                            default_path=$val
                            break
                        fi
                    fi
                    ;;
            esac
        done < "$profiles_ini"
    fi

    local cur_path= cur_default=0 first_path=
    if [[ -z "$default_path" ]]; then
        section=
        while IFS= read -r line || [[ -n "$line" ]]; do
            line=${line%$'\r'}
            case "$line" in
                \[*\])
                    if [[ "$section" == Profile* && -n "$cur_path" ]]; then
                        [[ -n "$first_path" ]] || first_path=$cur_path
                        if (( cur_default )) && [[ -z "$default_path" ]]; then
                            default_path=$cur_path
                        fi
                    fi
                    section=${line#\[}; section=${section%\]}
                    cur_path=
                    cur_default=0
                    ;;
                Path=*) cur_path=${line#Path=} ;;
                Default=1) cur_default=1 ;;
            esac
        done < "$profiles_ini"
        if [[ "$section" == Profile* && -n "$cur_path" ]]; then
            [[ -n "$first_path" ]] || first_path=$cur_path
            if (( cur_default )) && [[ -z "$default_path" ]]; then
                default_path=$cur_path
            fi
        fi
        [[ -n "$default_path" ]] || default_path=$first_path
    fi

    rm -f -- "$installs_ini"

    local tmp_ini
    tmp_ini=$(mktemp "$root/.profiles.ini.migrating.XXXXXXXX")
    local -a sec_lines=()
    local sec_path= sec_rel=1 default_dir=
    flush_profile_section() {
        local l
        if [[ -z "$section" ]]; then
            return 0
        fi
        if [[ "$section" == Install* ]]; then
            return 0
        fi
        printf '[%s]\n' "$section" >> "$tmp_ini"
        for l in "${sec_lines[@]}"; do
            if [[ "$section" == Profile* && "$l" == Default=* ]]; then
                continue
            fi
            printf '%s\n' "$l" >> "$tmp_ini"
        done
        if [[ "$section" == Profile* && -n "$default_path" && "$sec_path" == "$default_path" ]]; then
            printf 'Default=1\n' >> "$tmp_ini"
            if (( sec_rel )); then
                default_dir="$root/$sec_path"
            else
                default_dir="$sec_path"
            fi
        fi
        printf '\n' >> "$tmp_ini"
    }

    section=
    sec_lines=()
    sec_path=
    sec_rel=1
    while IFS= read -r line || [[ -n "$line" ]]; do
        line=${line%$'\r'}
        case "$line" in
            \[*\])
                flush_profile_section
                section=${line#\[}; section=${section%\]}
                sec_lines=()
                sec_path=
                sec_rel=1
                ;;
            '')
                ;;
            *)
                if [[ -n "$section" ]]; then
                    sec_lines+=("$line")
                    case "$line" in
                        Path=*) sec_path=${line#Path=} ;;
                        IsRelative=0) sec_rel=0 ;;
                        IsRelative=1) sec_rel=1 ;;
                    esac
                fi
                ;;
        esac
    done < "$profiles_ini"
    flush_profile_section
    mv -fT -- "$tmp_ini" "$profiles_ini"

    if [[ -n "$default_dir" && -d "$default_dir" ]]; then
        local copied_root
        copied_root=$(realpath -e -- "$root")
        default_dir=$(realpath -e -- "$default_dir")
        if [[ "$default_dir" == "$copied_root" || "$default_dir" == "$copied_root/"* ]]; then
            printf '[Compatibility]\nLastVersion=0\n' > "$default_dir/compatibility.ini"
        fi
    fi
}

# Stage a clean copy before moving the destination aside, leaving the legacy
# tree in place. Lock the profile root to serialize concurrent launchers.
migrate_profile_root() (
    local root=$1 force=${2:-0} tmp previous= entry timestamp
    [[ -n "$root" && -d "$root/brandbrowser" ]] || return 0
    local legacy="$root/brandbrowser" dest="$root/stratacat"
    exec 9< "$root"
    flock -x 9

    if (( ! force )); then
        [[ ! -e "$dest/profiles.ini" ]] || return 0
        # Only replace a directory stub during automatic migration.
        if [[ -L "$dest" || ( -e "$dest" && ! -d "$dest" ) ]]; then
            return 0
        fi
        if [[ ! -e "$legacy/profiles.ini" && -d "$dest" ]]; then
            entry=$(find "$dest" -mindepth 1 -maxdepth 1 -print -quit)
            [[ -z "$entry" ]] || return 0
        fi
    fi

    tmp=$(mktemp -d "$root/stratacat.migrating.XXXXXXXX")
    trap 'rm -rf -- "$tmp"' EXIT
    cp -a -- "$legacy/." "$tmp"
    find "$tmp" \( -name compatibility.ini -o -name startupCache -o -name lock -o -name .parentlock \) -prune -exec rm -rf -- {} +
    rebind_migrated_profiles_ini "$tmp"

    if [[ -e "$dest" || -L "$dest" ]]; then
        if (( force )); then
            timestamp=$(date +%Y%m%d-%H%M%S)
            previous="$root/stratacat.backup.$timestamp.$$"
        else
            previous="$root/stratacat.stub.$$"
        fi
        if [[ -e "$previous" || -L "$previous" ]]; then
            printf 'Cannot move %s aside because %s already exists.\n' "$dest" "$previous" >&2
            return 1
        fi
        mv -T -- "$dest" "$previous"
    fi

    if ! mv -nT -- "$tmp" "$dest" || [[ -d "$tmp" ]]; then
        if [[ -n "$previous" ]]; then
            if ! mv -nT -- "$previous" "$dest" || [[ -e "$previous" || -L "$previous" ]]; then
                printf 'Previous Stratacat profile remains at %s.\n' "$previous" >&2
            fi
        fi
        printf 'Could not install the migrated profile at %s.\n' "$dest" >&2
        return 1
    fi
    if (( force )); then
        printf 'Migrated legacy Brand Browser profiles from %s to %s.\n' "$legacy" "$dest"
        if [[ -n "$previous" ]]; then
            printf 'Previous Stratacat profile backed up to %s.\n' "$previous"
        fi
    elif [[ -n "$previous" ]]; then
        rm -rf -- "$previous"
    fi
)

migrate_legacy_profiles() {
    local force=$1 arg root config_root= found=0
    shift
    for arg in "$@"; do
        case "$arg" in
            --profile|--profile=*|-profile|-profile=*)
                return 0
                ;;
        esac
    done
    if [[ -n "${XDG_CONFIG_HOME:-}" ]]; then
        config_root="$XDG_CONFIG_HOME/mozilla"
    elif [[ -n "${HOME:-}" && -d "$HOME" ]]; then
        config_root="$HOME/.config/mozilla"
    fi
    local -a roots=("$config_root")
    if [[ -n "${HOME:-}" && -d "$HOME" && ! "$HOME/.mozilla" -ef "$config_root" ]]; then
        roots+=("$HOME/.mozilla")
    fi
    for root in "${roots[@]}"; do
        if [[ -n "$root" && -d "$root/brandbrowser" ]]; then
            migrate_profile_root "$root" "$force"
            found=1
        fi
    done
    if (( force && ! found )); then
        printf 'No legacy Brand Browser profile directory found.\n'
    fi
}

if [[ "${1:-}" == "--install-desktop" ]]; then
    install_desktop_integration || true
    exit 0
fi
if [[ "${1:-}" == "--migrate-legacy" ]]; then
    migrate_legacy_profiles 1
    exit 0
fi

tarball="$repo_dir/dist/stratacat-1.0-linux-$(uname -m).tar.xz"
stamp_file="$app_root/.sha256"
app_bin="$app_root/stratacat/stratacat"
build_bin="$repo_dir/build/obj-stratacat/dist/bin/stratacat"
legacy_build_bin="$repo_dir/build/obj-brandbrowser/dist/bin/stratacat"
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
        if [[ -d "$tmp_dir/stratacat/browser" ]]; then
            touch -- "$tmp_dir/stratacat/browser/.purgecaches"
        fi
        printf '%s\n' "$want_sha" > "$tmp_dir/.sha256"
        rm -rf -- "$app_root"
        mv -T -- "$tmp_dir" "$app_root"
        trap - EXIT
        fresh_extract=1
    fi
    browser_bin="$app_bin"
elif [[ -x "$build_bin" ]]; then
    browser_bin="$build_bin"
elif [[ -x "$legacy_build_bin" ]]; then
    browser_bin="$legacy_build_bin"
else
    printf 'Stratacat not found. Run scripts/package.sh first.\n' >&2
    exit 1
fi

desktop_file=
if [[ -n "${HOME:-}" ]]; then
    desktop_file="${XDG_DATA_HOME:-$HOME/.local/share}/applications/stratacat.desktop"
fi
if (( fresh_extract )) || [[ -n "$desktop_file" && ! -f "$desktop_file" ]] || \
    { [[ -n "$desktop_file" ]] && desktop_icons_need_refresh; }; then
    install_desktop_integration || true
fi

migrate_legacy_profiles 0 "$@"

exec "$browser_bin" "$@"
