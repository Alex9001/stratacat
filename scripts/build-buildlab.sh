#!/usr/bin/env bash
# shellcheck source-path=SCRIPTDIR
set -euo pipefail

die() {
    printf 'Stratacat BuildLab: %s\n' "$*" >&2
    exit 1
}

usage() {
    cat <<'EOF'
Usage: scripts/build-buildlab.sh <status|deb|arch|alpine|windows|macos|helpers|all>

  status    Show external reachability, host diagnostics, and builder status.
  deb       Build a Debian package on the Linux builder.
  arch      Build an Arch Linux package on the Linux builder.
  alpine    Build and verify the musl tarball and APK on alpine-x64.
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
    export GOOS="$os" GOARCH="$cpu" GOAMD64=v1 CGO_ENABLED=0
    go build -C "$repo_dir/tools/vpn-bridge" -trimpath -buildvcs=false -ldflags='-s -w' -o "$output/stratacat-vpn-bridge$extension" ./cmd/brandbrowser-vpn-bridge
    go build -C "$repo_dir/tools/agent-mcp" -trimpath -buildvcs=false -ldflags='-s -w' -o "$output/stratacat-agent$extension" ./cmd/brandbrowser-agent
}

build_linux_package() (
    local kind=$1 output=$2 tarball packager artifact available limit usage
    case "$kind" in
        deb) packager=scripts/package-deb.sh ;;
        arch)
            command -v makepkg >/dev/null && (( EUID != 0 )) ||
                die "Arch packaging requires makepkg and a non-root user. Build the Linux tarball with scripts/build-buildlab.sh deb, then run scripts/package-arch.sh --tarball PATH on an Arch host as a non-root user."
            packager=scripts/package-arch.sh
            ;;
    esac
    export STRATACAT_DISABLE_TESTS=1
    # Reserve at least 16 GiB for the linker, including the guest memory limit.
    available=$(awk '/^MemAvailable:/ { print $2 }' /proc/meminfo)
    if [[ -r /sys/fs/cgroup/memory.max && -r /sys/fs/cgroup/memory.current ]]; then
        read -r limit < /sys/fs/cgroup/memory.max
        read -r usage < /sys/fs/cgroup/memory.current
        if [[ $limit != max ]] && (( (limit - usage) / 1024 < available )); then
            available=$(( (limit - usage) / 1024 ))
        fi
    fi
    if (( available >= 16 * 1024 * 1024 )); then
        export STRATACAT_LTO=${STRATACAT_LTO-thin}
    fi
    bash scripts/fetch-upstream.sh
    bash scripts/apply-patches.sh
    bash scripts/build.sh
    tarball=$(bash scripts/package.sh | tail -n 1)
    [[ -f "$tarball" ]] || die "The Linux packager did not produce a tarball."
    artifact=$(bash "$packager" --tarball "$tarball" --output-dir "$output" | tail -n 1)
    if [[ ! "${tarball%/*}" -ef "$output" ]]; then
        cp -- "$tarball" "$output/"
    fi
    # shellcheck source=common.sh
    source "$repo_dir/scripts/common.sh"
    update_linux_checksums "$output" "${tarball##*/}" "${artifact##*/}"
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

    export MOZCONFIG STRATACAT_REPO_DIR STRATACAT_MOZCONFIG
    MOZCONFIG=$(mach_path "$repo_dir/scripts/mozconfig")
    STRATACAT_REPO_DIR=$(mach_path "$repo_dir")
    STRATACAT_MOZCONFIG=$(mach_path "$repo_dir/config/mozconfig.$platform")
    export STRATACAT_DISABLE_TESTS=1
    export STRATACAT_OBJ_DIR="$stage/obj"
    python=${STRATACAT_MACH_PYTHON:-python3}
    if [[ "$platform" == windows-* ]]; then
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
    status|deb|arch|alpine|windows|macos|helpers|all) (( $# == 1 )) || { usage >&2; exit 2; } ;;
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
        alpine) run_job alpine-x64 -- sh -ec 'command -v bash >/dev/null || apk add --no-cache bash; exec bash scripts/buildlab-alpine-x64.sh' ;;
        windows) run_windows ;;
        macos) run_macos ;;
    esac
}

if [[ "$1" == all ]]; then
    result=0
    for task in deb arch alpine windows macos helpers; do
        run_target "$task" || result=1
    done
    exit "$result"
fi
run_target "$1"
