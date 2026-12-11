#!/usr/bin/env python3
"""Tier 1: Cryptographically verified Firefox ESR & bundled AMO add-on updater.

Checks Mozilla's official product-details feed for newer Firefox ESR releases,
verifies Mozilla's PGP signature on SHA256SUMS.asc against config/mozilla-release.asc,
parses MFSA security advisories for CVE tables, auto-prunes landed backports under
patches/backports/, dry-runs patches/series at --fuzz=0, and checks signed AMO
releases for uBlock Origin and LocalCDN.
"""

from __future__ import annotations

import argparse
import datetime
import json
import pathlib
import subprocess
import sys
import tempfile
import urllib.error
from typing import Any

SCRIPT_DIR = pathlib.Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parent.parent
sys.path.insert(0, str(SCRIPT_DIR))

from security_lib import (  # noqa: E402
    dry_run_patch_series,
    extract_sha256_for_tarball,
    http_get_bytes,
    http_get_json,
    http_get_text,
    is_newer_version,
    load_sources_config,
    mfsa_sort_key,
    parse_mfsa_yaml,
    parse_upstream_lock,
    parse_version_tuple,
    prune_landed_backports,
    same_esr_major,
    sha256_file,
    update_upstream_lock,
    validate_amo_download,
    verify_mozilla_pgp_signature,
)


def resolve_firefox_commit(github_mirror: str, version: str) -> tuple[str, str]:
    base_ver = version.removesuffix("esr")
    tag_name = f"FIREFOX_{base_ver.replace('.', '_')}esr_RELEASE"
    url = f"https://api.github.com/repos/{github_mirror}/git/ref/tags/{tag_name}"
    try:
        ref = http_get_json(url)
        obj = ref.get("object", {})
        sha = obj.get("sha", "")
        if obj.get("type") == "tag" and obj.get("url"):
            tag_obj = http_get_json(obj["url"])
            sha = tag_obj.get("object", {}).get("sha", sha)
        return tag_name, sha[:12]
    except Exception:
        return tag_name, ""


def fetch_mfsa_for_esr(advisories_cfg: dict[str, Any], esr_version: str) -> list[dict[str, Any]]:
    """Fetch MFSA YAML advisories fixing the given Firefox ESR version."""
    repo = advisories_cfg["repo"]
    branch = advisories_cfg.get("branch", "main")
    maj, minor, patch = parse_version_tuple(esr_version)
    target_labels = {
        f"firefox esr {maj}.{minor}",
        f"firefox esr {maj}.{minor}.{patch}",
    }
    now_year = datetime.datetime.now(datetime.timezone.utc).year
    years = [now_year, now_year - 1]
    matched: list[dict[str, Any]] = []

    for year in years:
        list_url = f"https://api.github.com/repos/{repo}/contents/announce/{year}?ref={branch}"
        try:
            entries = http_get_json(list_url)
        except Exception:
            continue
        yml_names = sorted(
            (e["name"] for e in entries if isinstance(e, dict) and e.get("name", "").endswith(".yml")),
            key=mfsa_sort_key,
            reverse=True,
        )
        # Inspect recent advisories (up to 35 newest per year to keep API usage lean).
        for name in yml_names[:35]:
            raw_url = f"https://raw.githubusercontent.com/{repo}/{branch}/announce/{year}/{name}"
            try:
                parsed = parse_mfsa_yaml(http_get_text(raw_url), filename=name)
            except Exception:
                continue
            fixed_lower = {f.strip().lower() for f in parsed.get("fixed_in", [])}
            if fixed_lower & target_labels:
                matched.append(parsed)
        if matched:
            break
    return matched


def check_amo_addons(amo_cfg: dict[str, Any], lock: dict[str, str]) -> list[dict[str, Any]]:
    api_base = amo_cfg["api_base"].rstrip("/")
    allowed_hosts = amo_cfg.get("allowed_download_hosts", ["addons.mozilla.org"])
    updates: list[dict[str, Any]] = []
    for key, entry in amo_cfg.items():
        if not isinstance(entry, dict) or "slug" not in entry:
            continue
        slug = entry["slug"]
        prefix = entry["lock_prefix"]
        current_ver = lock.get(f"{prefix}_VERSION", "")
        url = f"{api_base}/{slug}/versions/?page_size=1"
        payload = http_get_json(url)
        results = payload.get("results") or []
        if not results:
            continue
        latest = results[0]
        latest_ver = str(latest.get("version", "")).strip()
        file_info = latest.get("file") or {}
        dl_url, sha256_hex = validate_amo_download(
            str(file_info.get("url", "")),
            str(file_info.get("hash", "")),
            allowed_hosts,
        )
        changed = bool(latest_ver and latest_ver != current_ver)
        updates.append(
            {
                "name": key,
                "slug": slug,
                "lock_prefix": prefix,
                "current_version": current_ver,
                "latest_version": latest_ver,
                "url": dl_url,
                "sha256": sha256_hex,
                "changed": changed,
            }
        )
    return updates


def ensure_tarball_and_extract(
    version: str,
    tarball_url: str,
    expected_sha256: str,
    downloads_dir: pathlib.Path,
    dest_dir: pathlib.Path,
) -> pathlib.Path:
    downloads_dir.mkdir(parents=True, exist_ok=True)
    tarball_name = f"firefox-{version}.source.tar.xz"
    tarball_path = downloads_dir / tarball_name
    if not tarball_path.is_file() or sha256_file(tarball_path) != expected_sha256:
        part = downloads_dir / f"{tarball_name}.part"
        try:
            subprocess.run(
                ["curl", "--fail", "--location", "--silent", "--show-error", "--retry", "3", "-o", str(part), tarball_url],
                check=True,
            )
            actual = sha256_file(part)
            if actual != expected_sha256:
                raise RuntimeError(
                    f"Downloaded tarball SHA-256 mismatch: got {actual}, expected {expected_sha256}"
                )
            part.replace(tarball_path)
        finally:
            part.unlink(missing_ok=True)

    subprocess.run(
        ["tar", "-xJf", str(tarball_path), "-C", str(dest_dir), "--no-same-owner"],
        check=True,
    )
    extracted_name = f"firefox-{version.removesuffix('esr')}"
    extracted = dest_dir / extracted_name
    if not (extracted / "mach").is_file():
        raise RuntimeError(f"Expected extracted source dir at {extracted}")
    return extracted


def render_markdown_report(report: dict[str, Any]) -> str:
    lines: list[str] = []
    esr = report.get("esr") or {}
    if esr.get("update_available"):
        lines.append(f"## Upstream Firefox ESR Security Update: `{esr['current_version']}` -> `{esr['latest_version']}`")
        lines.append("")
        pgp = esr.get("pgp") or {}
        lines.append("### Cryptographic Verification")
        lines.append(f"- **Primary Mozilla PGP Fingerprint:** `{pgp.get('primary_fingerprint', 'N/A')}` (pinned in `config/mozilla-release.asc`)")
        lines.append(f"- **Signing Subkey:** `{pgp.get('signing_subkey', 'N/A')}`")
        lines.append(f"- **Tarball SHA-256:** `{esr.get('sha256', '')}`")
        if esr.get("commit"):
            lines.append(f"- **Upstream Tag / Commit:** `{esr.get('tag')}` (`{esr.get('commit')}`)")
        lines.append("")

        mfsas = esr.get("mfsas") or []
        all_advisories = [a for m in mfsas for a in m.get("advisories", [])]
        if mfsas:
            counts: dict[str, int] = {}
            for a in all_advisories:
                imp = a.get("impact", "unknown").lower()
                counts[imp] = counts.get(imp, 0) + 1
            summary = ", ".join(f"**{k}:** {v}" for k, v in sorted(counts.items()))
            lines.append(f"### Mozilla Security Advisories ({len(all_advisories)} CVEs fixed)")
            lines.append("")
            for m in mfsas:
                mfsa_id = m["id"]
                lines.append(f"- **[{mfsa_id}](https://www.mozilla.org/security/advisories/{mfsa_id.lower()}/)** ({m.get('announced', '')}, overall impact: `{m.get('impact', '')}`): {m.get('title', '')}")
            if summary:
                lines.append(f"- Impact breakdown: {summary}")
            lines.append("")
            lines.append("<details>")
            lines.append(f"<summary>Full CVE list ({len(all_advisories)} entries)</summary>")
            lines.append("")
            lines.append("| CVE | Impact | Bugs | Summary |")
            lines.append("| --- | --- | --- | --- |")
            for a in all_advisories:
                bug_links = ", ".join(f"[Bug {b}](https://bugzilla.mozilla.org/show_bug.cgi?id={b})" for b in a.get("bugs", []))
                title = a.get("title", "").replace("|", "\\|")
                lines.append(f"| `{a['cve']}` | `{a.get('impact', '')}` | {bug_links} | {title} |")
            lines.append("")
            lines.append("</details>")
            lines.append("")

        pruned = report.get("pruned_backports") or []
        lines.append("### Backport Auto-Pruning (`patches/backports/`)")
        if pruned:
            for item in pruned:
                bugs = ", ".join(f"Bug {b}" for b in item.get("bugs", []))
                lines.append(f"- Dropped `{item['patch']}` ({bugs}): already landed in `{esr['latest_version']}`")
        else:
            lines.append("- No backports were superseded by this ESR release.")
        lines.append("")

        apply_res = report.get("apply_check")
        if apply_res:
            status = "PASS (`--fuzz=0`)" if apply_res["all_clean"] else f"NEEDS REBASE ({apply_res['failed_count']} patch(es) failed)"
            lines.append(f"### Patch Series Check: {status}")
            lines.append(f"- Checked **{apply_res['total']}** patches: **{apply_res['passed']}** applied cleanly, **{apply_res['failed_count']}** failed.")
            for fail in apply_res.get("failed", []):
                lines.append(f"- **`{fail['patch']}` failed:**")
                lines.append("  ```text")
                for err_line in fail["error"].splitlines()[:15]:
                    lines.append("  " + err_line)
                lines.append("  ```")
            lines.append("")
    elif esr.get("major_esr_available"):
        lines.append(f"## New Major Firefox ESR Line Available: `{esr['current_version']}` -> `{esr['latest_version']}`")
        lines.append("Automatic minor bumps stay on the active ESR major line (`stay_on_major = true`). Plan a dedicated major ESR migration.")
        lines.append("")

    addon_changes = [a for a in (report.get("addons") or []) if a.get("changed")]
    if addon_changes:
        lines.append("### Bundled Extension Updates (Mozilla AMO Verified)")
        for a in addon_changes:
            lines.append(f"- **{a['slug']}**: `{a['current_version']}` -> `{a['latest_version']}` (`sha256:{a['sha256']}`)")
        lines.append("")

    if not lines:
        lines.append(f"Stratacat is up to date on Firefox `{esr.get('current_version', 'unknown')}` and bundled extensions.")
    return "\n".join(lines).rstrip() + "\n"


def main() -> int:
    parser = argparse.ArgumentParser(description="Check & verify upstream Firefox ESR + AMO updates.")
    parser.add_argument("--repo-root", type=pathlib.Path, default=REPO_ROOT)
    parser.add_argument("--dry-run", action="store_true", help="Do not modify upstream.lock or patches/")
    parser.add_argument("--apply", action="store_true", help="Update upstream.lock and prune landed backports")
    parser.add_argument("--apply-check", action="store_true", help="Extract new ESR tarball, check backport pruning, and run fuzz=0 patch check")
    parser.add_argument("--check-addons", action="store_true", default=True, help="Also check uBlock Origin & LocalCDN via AMO v5")
    parser.add_argument("--no-addons", dest="check_addons", action="store_false")
    parser.add_argument("--allow-major", action="store_true", help="Allow bumping across major ESR lines")
    parser.add_argument("--upstream-dir", type=pathlib.Path, help="Use an already-extracted ESR tree instead of downloading tarball")
    parser.add_argument("--report-json", type=pathlib.Path)
    parser.add_argument("--report-md", type=pathlib.Path)
    args = parser.parse_args()

    if args.dry_run and args.apply:
        parser.error("Cannot combine --dry-run and --apply")

    root = args.repo_root.resolve()
    lock_path = root / "upstream.lock"
    cfg = load_sources_config(root / "config/security-sources.toml")
    lock = parse_upstream_lock(lock_path)
    esr_cfg = cfg["mozilla_esr"]

    current_esr = lock["UPSTREAM_VERSION"]
    versions = http_get_json(esr_cfg["product_details_url"])
    latest_esr = str(versions["FIREFOX_ESR"]).strip()

    report: dict[str, Any] = {
        "checked_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "esr": {
            "current_version": current_esr,
            "latest_version": latest_esr,
            "update_available": False,
            "major_esr_available": False,
        },
        "addons": [],
        "pruned_backports": [],
        "apply_check": None,
        "has_changes": False,
    }

    lock_updates: dict[str, str] = {}
    same_major = same_esr_major(latest_esr, current_esr)
    newer = is_newer_version(latest_esr, current_esr)

    if newer and not same_major and esr_cfg.get("stay_on_major", True) and not args.allow_major:
        report["esr"]["major_esr_available"] = True
    elif newer:
        base_url = esr_cfg["releases_base_url"].rstrip("/")
        sums_bytes = http_get_bytes(f"{base_url}/{latest_esr}/SHA256SUMS")
        asc_bytes = http_get_bytes(f"{base_url}/{latest_esr}/SHA256SUMS.asc")
        pgp = verify_mozilla_pgp_signature(
            sums_bytes,
            asc_bytes,
            root / esr_cfg["pgp_key_file"],
            esr_cfg["pgp_fingerprint"],
        )
        tarball_rel = f"source/firefox-{latest_esr}.source.tar.xz"
        tarball_sha256 = extract_sha256_for_tarball(sums_bytes.decode("utf-8"), tarball_rel)
        tarball_url = f"{base_url}/{latest_esr}/{tarball_rel}"
        tag_name, commit_sha = resolve_firefox_commit(esr_cfg["github_mirror"], latest_esr)
        mfsas = fetch_mfsa_for_esr(cfg["mozilla_advisories"], latest_esr)

        report["esr"].update(
            {
                "update_available": True,
                "tarball_url": tarball_url,
                "sha256": tarball_sha256,
                "tag": tag_name,
                "commit": commit_sha,
                "pgp": pgp,
                "mfsas": mfsas,
                "cve_count": sum(len(m.get("advisories", [])) for m in mfsas),
            }
        )
        report["has_changes"] = True

        extracted_name = f"firefox-{latest_esr.removesuffix('esr')}"
        lock_updates.update(
            {
                "UPSTREAM_VERSION": latest_esr,
                "UPSTREAM_TAG": tag_name,
                "UPSTREAM_TARBALL": f"firefox-{latest_esr}.source.tar.xz",
                "UPSTREAM_URL": tarball_url,
                "UPSTREAM_SHA256": tarball_sha256,
                "UPSTREAM_EXTRACTED_DIR": extracted_name,
            }
        )
        if commit_sha:
            lock_updates["UPSTREAM_COMMIT"] = commit_sha

        if args.apply_check:
            patches_dir = root / "patches"
            series_path = patches_dir / "series"
            with tempfile.TemporaryDirectory(prefix="stratacat-esr-check-") as tmpdir:
                if args.upstream_dir:
                    extracted_tree = args.upstream_dir.resolve()
                else:
                    extracted_tree = ensure_tarball_and_extract(
                        latest_esr,
                        tarball_url,
                        tarball_sha256,
                        root / "build/downloads",
                        pathlib.Path(tmpdir),
                    )
                pruned = prune_landed_backports(
                    extracted_tree,
                    patches_dir,
                    series_path,
                    dry_run=not args.apply,
                )
                report["pruned_backports"] = pruned
                skip_set = {p["patch"] for p in pruned} if not args.apply else set()
                report["apply_check"] = dry_run_patch_series(
                    extracted_tree,
                    patches_dir,
                    series_path,
                    skip_patches=skip_set,
                )

    if args.check_addons:
        addons = check_amo_addons(cfg["amo_addons"], lock)
        report["addons"] = addons
        for a in addons:
            if a["changed"]:
                report["has_changes"] = True
                prefix = a["lock_prefix"]
                lock_updates[f"{prefix}_VERSION"] = a["latest_version"]
                lock_updates[f"{prefix}_URL"] = a["url"]
                lock_updates[f"{prefix}_SHA256"] = a["sha256"]

    if args.apply and lock_updates:
        update_upstream_lock(lock_path, lock_updates)

    md = render_markdown_report(report)
    if args.report_json:
        args.report_json.parent.mkdir(parents=True, exist_ok=True)
        args.report_json.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    if args.report_md:
        args.report_md.parent.mkdir(parents=True, exist_ok=True)
        args.report_md.write_text(md, encoding="utf-8")

    print(md)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
