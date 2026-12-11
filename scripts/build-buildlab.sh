#!/usr/bin/env bash
# shellcheck source-path=SCRIPTDIR
set -euo pipefail

die() {
    printf 'Stratacat BuildLab: %s\n' "$*" >&2
    exit 1
}

usage() {
    cat <<'EOF'
Usage: scripts/build-buildlab.sh <status|deb|arch|windows|macos|helpers|all>

  status    Show external reachability, host diagnostics, and builder status.
  deb       Build a Debian package on the Linux builder.
  arch      Build an Arch Linux package on the Linux builder.
  windows   Build the x86_64 ZIP on external Windows or its KVM fallback.
  macos     Build Apple Silicon packages externally and Intel packages on KVM.
  helpers   Cross-build both Go helpers for Linux, Windows, and both Mac architectures.
  all       Attempt every build and return failure if any build fails.

BUILDLAB_BIN defaults to /run/media/user/edat/VMs/buildlab.
BUILDLAB_TIMEOUT defaults to 21600 seconds per job.
BuildLab reports each run's artifact directory.
EOF
}

repo_dir=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)

build_helpers() {
    local os=$1 cpu=$2 output=$3 extension=
    [[ "$os" != windows ]] || extension=.exe
    mkdir -p -- "$output"
    export GOOS="$os" GOARCH="$cpu" CGO_ENABLED=0
    go build -C "$repo_dir/tools/vpn-bridge" -trimpath -o "$output/stratacat-vpn-bridge$extension" ./cmd/brandbrowser-vpn-bridge
    go build -C "$repo_dir/tools/agent-mcp" -trimpath -o "$output/stratacat-agent$extension" ./cmd/brandbrowser-agent
}

build_linux_package() (
    local kind=$1 output=$2 tarball app root artifact
    bash scripts/fetch-upstream.sh
    bash scripts/apply-patches.sh
    bash scripts/build.sh
    tarball=$(bash scripts/package.sh | tail -n 1)
    [[ -f "$tarball" ]] || die "The Linux packager did not produce a tarball."
    stage=$(mktemp -d "$repo_dir/build/.linux-package.XXXXXXXX")
    trap 'rm -rf -- "$stage"' EXIT
    root="$stage/root"
    mkdir -p -- "$stage/unpacked" "$root/opt" "$root/usr/bin"
    tar -xJf "$tarball" -C "$stage/unpacked"
    app=("$stage/unpacked"/*)
    [[ ${#app[@]} == 1 && -x "${app[0]}/stratacat" ]] || die "Expected one Stratacat application in $tarball."
    mv -- "${app[0]}" "$root/opt/stratacat"
    ln -s /opt/stratacat/stratacat "$root/usr/bin/stratacat"
    if [[ -f "$root/opt/stratacat/stratacat.desktop" ]]; then
        install -Dm644 "$root/opt/stratacat/stratacat.desktop" "$root/usr/share/applications/stratacat.desktop"
    fi
    if [[ -d "$root/opt/stratacat/icons/hicolor" ]]; then
        mkdir -p -- "$root/usr/share/icons"
        cp -a -- "$root/opt/stratacat/icons/hicolor" "$root/usr/share/icons/"
    fi

    mkdir -p -- "$output"
    if [[ "$kind" == deb ]]; then
        artifact=stratacat_1.1.0-1_amd64.deb
        mkdir -- "$root/DEBIAN"
        cat > "$root/DEBIAN/control" <<'EOF'
Package: stratacat
Version: 1.1.0-1
Architecture: amd64
Maintainer: CYBER FRACTURE <https://cyberfracture.com>
Section: web
Priority: optional
Depends: libgtk-3-0t64 | libgtk-3-0, libasound2t64 | libasound2, libpulse0, libdbus-glib-1-2, libnss3, libx11-xcb1
Homepage: https://cyberfracture.com
Description: Stratacat web browser based on Firefox ESR
EOF
        dpkg-deb --root-owner-group --build "$root" "$stage/$artifact"
    else
        artifact=stratacat-1.1.0-1-x86_64.pkg.tar.xz
        cat > "$root/.PKGINFO" <<EOF
pkgname = stratacat
pkgbase = stratacat
pkgver = 1.1.0-1
pkgdesc = Stratacat web browser based on Firefox ESR
url = https://cyberfracture.com
builddate = ${SOURCE_DATE_EPOCH:-$(date +%s)}
packager = CYBER FRACTURE
size = $(du -sb "$root" | cut -f1)
arch = x86_64
license = MPL-2.0
depend = gtk3
depend = alsa-lib
depend = libpulse
depend = dbus-glib
depend = nss
depend = libx11
EOF
        tar --owner=0 --group=0 --numeric-owner -cJf "$stage/$artifact" -C "$root" .PKGINFO opt usr
    fi
    (CDPATH= cd -- "$stage" && sha256sum "$artifact") > "$stage/SHA256SUMS"
    mv -- "$stage/$artifact" "$stage/SHA256SUMS" "$output/"
)

build_native_browser() (
    local platform=$1 source_tree actual patch python
    # shellcheck source=common.sh
    source "$repo_dir/scripts/common.sh"
    mkdir -p -- "$build_dir"
    stage=$(mktemp -d "$build_dir/.native.XXXXXXXX")
    trap 'rm -rf -- "$stage"' EXIT
    archive="$stage/$UPSTREAM_TARBALL"
    source_tree="$stage/$UPSTREAM_EXTRACTED_DIR"
    curl --fail --location --silent --show-error --retry 3 --output "$archive" "$UPSTREAM_URL"
    if command -v sha256sum >/dev/null; then
        actual=$(sha256sum < "$archive")
    else
        actual=$(shasum -a 256 < "$archive")
    fi
    [[ "${actual%% *}" == "$UPSTREAM_SHA256" ]] || die "SHA-256 mismatch for $UPSTREAM_TARBALL."
    tar -xJf "$archive" -C "$stage"
    rm -- "$archive"
    export GIT_CEILING_DIRECTORIES="$stage"
    if [[ "$platform" == windows-* ]]; then
        GIT_CEILING_DIRECTORIES=$(cygpath -am "$stage")
    fi
    while IFS= read -r patch || [[ -n "$patch" ]]; do
        patch=${patch%%#*}
        patch=${patch#"${patch%%[![:space:]]*}"}
        patch=${patch%"${patch##*[![:space:]]}"}
        [[ -n "$patch" ]] || continue
        git -C "$source_tree" apply -- "$patch_dir/$patch"
    done < "$patch_dir/series"
    cp -R -- "$overlay_dir/." "$source_tree/"

    export MOZCONFIG="$repo_dir/config/mozconfig.$platform"
    export STRATACAT_OBJ_DIR="$stage/obj"
    python=${STRATACAT_MACH_PYTHON:-python3}
    if [[ "$platform" == windows-* ]]; then
        MOZCONFIG=$(cygpath -am "$MOZCONFIG")
        STRATACAT_OBJ_DIR=$(cygpath -am "$STRATACAT_OBJ_DIR")
        if [[ -z ${STRATACAT_MACH_PYTHON:-} ]] && ! command -v "$python" >/dev/null; then
            python=python
        fi
    fi
    (CDPATH= cd -- "$source_tree" && "$python" ./mach build && "$python" ./mach package)
    if [[ "$platform" == windows-* ]]; then
        powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass \
            -File "$(cygpath -aw "$repo_dir/scripts/package-windows.ps1")" -ObjDir "$STRATACAT_OBJ_DIR"
    else
        bash "$repo_dir/scripts/package-macos.sh" --arch "${platform#macos-}" --objdir "$STRATACAT_OBJ_DIR"
    fi
)

guest() {
    local task=$1 output platform
    case "$task" in
        deb|arch|helpers) output=${BUILDLAB_ARTIFACTS:?This command runs inside a BuildLab job.} ;;
    esac
    CDPATH= cd -- "$repo_dir"
    [[ -f tools/vpn-bridge/go.mod ]] || die "Missing tools/vpn-bridge/go.mod in the project snapshot."
    [[ -f tools/agent-mcp/go.mod ]] || die "Missing tools/agent-mcp/go.mod in the project snapshot."
    if [[ "$task" != helpers ]]; then
        [[ -s patches/series ]] || die "Missing or empty patches/series in the project snapshot."
        [[ -d overlay/browser/branding/stratacat ]] || die "Missing overlay/browser/branding/stratacat in the project snapshot."
    fi
    case "$task" in
        deb|arch) build_linux_package "$task" "$output" ;;
        windows-x86_64|macos-arm64|macos-x86_64) build_native_browser "$task" ;;
        helpers)
            for platform in linux/amd64 windows/amd64 darwin/arm64 darwin/amd64; do
                build_helpers "${platform%/*}" "${platform#*/}" "$output/${platform//\//-}"
            done
            ;;
        *) die "Unknown guest task $task." ;;
    esac
}

case "${1:-}" in
    _guest) (( $# == 2 )) || die "Missing guest task."; guest "$2"; exit ;;
    -h|--help) usage; exit 0 ;;
    status|deb|arch|windows|macos|helpers|all) (( $# == 1 )) || { usage >&2; exit 2; } ;;
    *) usage >&2; exit 2 ;;
esac

buildlab_bin=${BUILDLAB_BIN:-/run/media/user/edat/VMs/buildlab}
command -v -- "$buildlab_bin" >/dev/null || die "BuildLab executable not found at $buildlab_bin. Set BUILDLAB_BIN to its path."
timeout=${BUILDLAB_TIMEOUT:-21600}

if [[ "$1" == status ]]; then
    status=0
    "$buildlab_bin" external status || status=1
    "$buildlab_bin" doctor || status=1
    "$buildlab_bin" status || status=1
    exit "$status"
fi

if [[ "$1" == windows || "$1" == macos || "$1" == all ]]; then
    command -v python3 >/dev/null || die "Install python3 to read BuildLab status and doctor reports."
    if ! external_report=$("$buildlab_bin" external status); then
        external_report=
        printf 'External status failed. Run %s external status for details.\n' "$buildlab_bin" >&2
    fi
    # Doctor can return nonzero for checks unrelated to external or Linux jobs.
    doctor_report=$("$buildlab_bin" doctor) || :
fi

external_ready() {
    [[ -n "$external_report" ]] || return 1
    python3 -c '
import json, sys
target = sys.argv[1]
try:
    report = json.load(sys.stdin)
except ValueError:
    sys.exit("BuildLab external status returned invalid JSON. Run BuildLab external status for details.")
if target not in (report.get("online_targets") or []):
    builder = next((item for item in report.get("external_targets") or [] if item.get("target") == target), {})
    reason = builder.get("error") or "builder did not report reachable"
    sys.exit(f"External builder {target} is offline ({reason}). Bring it online and rerun build-buildlab.sh status.")
' "$1" <<< "$external_report"
}

kvm_ready() {
    if [[ -z "$doctor_report" ]]; then
        printf 'No BuildLab doctor report. Run %s doctor before retrying %s.\n' "$buildlab_bin" "$1" >&2
        return 1
    fi
    python3 -c '
import json, sys
target = sys.argv[1]
try:
    report = json.load(sys.stdin)
except ValueError:
    sys.exit("BuildLab doctor returned invalid JSON. Run BuildLab doctor before retrying.")
checks = {item.get("name"): item for item in report.get("checks") or []}
traversal = checks.get("libvirt_storage_traversal", {})
if traversal.get("ok") is False:
    detail = traversal.get("detail") or {}
    paths = ", ".join(detail.get("blocked_directories") or []) or "the BuildLab storage path"
    account = detail.get("user") or "the libvirt service account"
    sys.exit(f"KVM storage traversal ACLs are missing on {paths}. Restore execute ACLs for {account} (and tss if required), then rerun BuildLab doctor.")
required = ("libvirt_storage_traversal", "kvm", "libvirt", "network", "cgroup_delegation", "disk_space")
failed = [name for name in required if not checks.get(name, {}).get("ok")]
if failed and report.get("ok") is not True:
    names = ", ".join(failed)
    sys.exit(f"KVM target {target} needs these BuildLab doctor checks fixed: {names}.")
' "$1" <<< "$doctor_report"
}

run_job() {
    local target=$1
    shift
    "$buildlab_bin" run --target "$target" --repo "$repo_dir" --timeout "$timeout" "$@"
}

run_windows() {
    local target=windows-external-x64
    local run_args=(--artifact 'dist/**')
    if ! external_ready "$target"; then
        target=windows-x64
        kvm_ready "$target" || return 1
        run_args+=(--local-only)
        printf 'Using the local BuildLab target %s.\n' "$target" >&2
    fi
    run_job "$target" "${run_args[@]}" -- powershell.exe -NoProfile -NonInteractive -Command '
        $ErrorActionPreference = "Stop"
        if (-not $env:MOZILLABUILD) { $env:MOZILLABUILD = "C:/mozilla-build" }
        $bash = Join-Path $env:MOZILLABUILD "msys2/usr/bin/bash.exe"
        if (-not (Test-Path -LiteralPath $bash -PathType Leaf)) {
            throw "Install MozillaBuild on this worker or set MOZILLABUILD to its installation path."
        }
        $env:MSYSTEM = "MINGW64"
        $env:CHERE_INVOKING = "1"
        & $bash -l scripts/build-buildlab.sh _guest windows-x86_64
        exit $LASTEXITCODE
    '
}

run_macos() {
    local failed=0
    if external_ready macos-external-arm64; then
        run_job macos-external-arm64 --artifact 'dist/**' -- bash scripts/build-buildlab.sh _guest macos-arm64 || failed=1
    else
        failed=1
    fi
    if kvm_ready macos-x64; then
        run_job macos-x64 --artifact 'dist/**' -- bash scripts/build-buildlab.sh _guest macos-x86_64 || failed=1
    else
        failed=1
    fi
    return "$failed"
}

run_target() {
    case "$1" in
        deb|arch|helpers) run_job linux-x64 -- bash scripts/build-buildlab.sh _guest "$1" ;;
        windows) run_windows ;;
        macos) run_macos ;;
    esac
}

if [[ "$1" == all ]]; then
    result=0
    for task in deb arch windows macos helpers; do
        run_target "$task" || result=1
    done
    exit "$result"
fi
run_target "$1"
