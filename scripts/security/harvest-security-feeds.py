#!/usr/bin/env python3
"""Tier 2: Multi-source zero-trust security & hardening harvester for Stratacat.

Monitors:
  1. Mozilla Rapid-Release security advisories (MFSA) for Critical/High CVEs
     not fixed in our pinned Firefox ESR version, cross-checked against Bugzilla
     REST API and official mozilla-firefox/firefox commits.
  2. Tor Browser BaseBrowser tags on GitLab (filtered against Tor/Android noise).
  3. Konform Browser releases & patch directories on Codeberg (filtered against
     our explicit denylist: PiP, Sidebar, MAC, unsigned dumps, signing bypasses).
  4. LibreWolf (Codeberg) & Mullvad Browser (GitHub) releases.

Zero-trust rule:
  - Third-party fork patches are NEVER auto-merged or copied verbatim.
  - With --stage-draft-backports, ONLY official Critical/High commits fetched
    directly from mozilla-firefox/firefox that apply cleanly at --fuzz=0 onto
    the patched Stratacat ESR tree are staged under patches/backports/ for a
    Draft PR requiring human review.
"""

from __future__ import annotations

import argparse
import datetime
import json
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile
import urllib.parse
from typing import Any

SCRIPT_DIR = pathlib.Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parent.parent
sys.path.insert(0, str(SCRIPT_DIR))

from security_lib import (  # noqa: E402
    collect_tracked_backport_bugs,
    http_get_json,
    http_get_text,
    load_sources_config,
    matches_any_glob,
    mfsa_sort_key,
    parse_mfsa_yaml,
    parse_series,
    parse_upstream_lock,
    parse_version_tuple,
)

IMPACT_RANK = {"critical": 4, "high": 3, "moderate": 2, "low": 1, "": 0}
TEST_PATH_PREFIXES = (
    "testing/",
    "dom/worklet/tests/",
    "dom/media/test/",
    "js/src/jit-test/",
    "netwerk/test/",
    "devtools/",
)


def strip_non_production_hunks(raw_patch: str) -> str:
    """Keep only production code diffs from an upstream Mozilla commit patch."""
    if "\ndiff --git " not in raw_patch and not raw_patch.startswith("diff --git "):
        return ""
    idx = raw_patch.find("diff --git ")
    body = raw_patch[idx:]
    parts = body.split("\ndiff --git ")
    kept: list[str] = []
    for i, part in enumerate(parts):
        chunk = part if i == 0 else "diff --git " + part
        m = re.match(r"diff --git a/(\S+) b/(\S+)", chunk)
        if not m:
            continue
        target = m.group(2)
        if target.startswith(TEST_PATH_PREFIXES) or "/test/" in target or "/tests/" in target or "/crashtests/" in target:
            continue
        kept.append(chunk.rstrip("\n") + "\n")
    return "".join(kept)


def check_patch_applies_to_tree(tree: pathlib.Path, patch_text: str) -> tuple[bool, str]:
    if not patch_text.strip():
        return False, "No production hunks in patch"
    env = {**os.environ, "GIT_CEILING_DIRECTORIES": str(tree.parent)}
    proc = subprocess.run(
        ["git", "-C", str(tree), "apply", "--check", "-"],
        input=patch_text,
        env=env,
        capture_output=True,
        text=True,
    )
    return proc.returncode == 0, proc.stderr.strip()[:600]


def prepare_patched_tree(repo_root: pathlib.Path, upstream_dir: pathlib.Path, dest: pathlib.Path) -> pathlib.Path:
    work = dest / "patched-esr"
    shutil.copytree(upstream_dir, work, symlinks=True)
    env = {**os.environ, "GIT_CEILING_DIRECTORIES": str(dest)}
    patches_dir = repo_root / "patches"
    for rel in parse_series(patches_dir / "series"):
        subprocess.run(
            ["git", "-C", str(work), "apply", "--", str(patches_dir / rel)],
            env=env,
            check=True,
            capture_output=True,
            text=True,
        )
    return work


import os  # noqa: E402


def harvest_mozilla_rapid_release_gaps(
    cfg: dict[str, Any],
    esr_version: str,
    tracked_bugs: set[str],
    triaged_bugs: set[str],
    patched_tree: pathlib.Path | None,
) -> list[dict[str, Any]]:
    adv_cfg = cfg["mozilla_advisories"]
    repo = adv_cfg["repo"]
    branch = adv_cfg.get("branch", "main")
    mirror = adv_cfg["mirror"]
    bz_api = adv_cfg["bugzilla_api"].rstrip("/")
    min_rank = IMPACT_RANK.get(adv_cfg.get("min_impact", "high").lower(), 3)
    ignore_components = {c.lower() for c in adv_cfg.get("ignore_components", [])}

    maj, minor, _ = parse_version_tuple(esr_version)
    esr_field = f"cf_status_firefox_esr{maj}"
    now_year = datetime.datetime.now(datetime.timezone.utc).year

    list_url = f"https://api.github.com/repos/{repo}/contents/announce/{now_year}?ref={branch}"
    entries = http_get_json(list_url)
    yml_names = sorted(
        (e["name"] for e in entries if isinstance(e, dict) and e.get("name", "").endswith(".yml")),
        key=mfsa_sort_key,
        reverse=True,
    )

    esr_fixed_cves: set[str] = set()
    rapid_advisories: list[dict[str, Any]] = []
    for name in yml_names[:20]:
        raw_url = f"https://raw.githubusercontent.com/{repo}/{branch}/announce/{now_year}/{name}"
        try:
            parsed = parse_mfsa_yaml(http_get_text(raw_url), filename=name)
        except Exception:
            continue
        fixed_list = [f.lower() for f in parsed.get("fixed_in", [])]
        if any(f"firefox esr {maj}." in f for f in fixed_list):
            # Track CVEs already fixed in our ESR version or earlier on this major line.
            for fl in fixed_list:
                m = re.search(rf"firefox esr {maj}\.(\d+)", fl)
                if m and int(m.group(1)) <= minor:
                    for a in parsed["advisories"]:
                        esr_fixed_cves.add(a["cve"])
        elif any(re.match(r"firefox \d+", f) and "esr" not in f for f in fixed_list):
            rapid_advisories.append(parsed)

    candidates: list[dict[str, Any]] = []
    seen_bugs: set[str] = set()
    for mfsa in rapid_advisories[:4]:
        for adv in mfsa.get("advisories", []):
            cve = adv["cve"]
            if cve in esr_fixed_cves:
                continue
            impact = adv.get("impact", "").lower()
            if IMPACT_RANK.get(impact, 0) < min_rank:
                continue
            title_low = adv.get("title", "").lower()
            if any(comp in title_low for comp in ignore_components):
                continue
            for bug_id in adv.get("bugs", []):
                if bug_id in tracked_bugs or bug_id in triaged_bugs or bug_id in seen_bugs:
                    continue
                seen_bugs.add(bug_id)
                if len(candidates) >= 25:
                    break

                bz_info: dict[str, Any] = {"access": "unknown", "esr_status": "unknown", "summary": "", "component": ""}
                try:
                    bz = http_get_json(
                        f"{bz_api}/{bug_id}?include_fields=id,summary,status,resolution,component,{esr_field}"
                    )
                    bug_obj = (bz.get("bugs") or [{}])[0]
                    bz_info = {
                        "access": "public",
                        "esr_status": str(bug_obj.get(esr_field, "---")),
                        "summary": str(bug_obj.get("summary", "")),
                        "component": str(bug_obj.get("component", "")),
                    }
                except Exception:
                    bz_info["access"] = "restricted"

                if bz_info["esr_status"].lower() in ("fixed", "verified", "unaffected"):
                    continue

                commit_sha = ""
                commit_url = ""
                apply_status = "unchecked"
                staged_patch = ""
                if bz_info["access"] == "public":
                    try:
                        q = urllib.parse.quote(f"Bug {bug_id} repo:{mirror}")
                        search = http_get_json(f"https://api.github.com/search/commits?q={q}&per_page=3")
                        items = search.get("items") or []
                        if items:
                            commit_sha = items[0]["sha"]
                            commit_url = f"https://github.com/{mirror}/commit/{commit_sha}"
                            if patched_tree is not None:
                                raw_patch = http_get_text(f"{commit_url}.patch")
                                prod_patch = strip_non_production_hunks(raw_patch)
                                ok, err = check_patch_applies_to_tree(patched_tree, prod_patch)
                                apply_status = "applies-clean" if ok else f"needs-rebase: {err.splitlines()[0] if err else 'conflict'}"
                                if ok:
                                    staged_patch = prod_patch
                    except Exception:
                        pass

                candidates.append(
                    {
                        "mfsa_id": mfsa["id"],
                        "fixed_in": mfsa["fixed_in"],
                        "cve": cve,
                        "impact": impact,
                        "title": adv.get("title", ""),
                        "bug_id": bug_id,
                        "bugzilla": bz_info,
                        "commit_sha": commit_sha,
                        "commit_url": commit_url,
                        "apply_status": apply_status,
                        "staged_patch": staged_patch,
                    }
                )
    return candidates


def harvest_tor_basebrowser(cfg: dict[str, Any], cursor: dict[str, Any]) -> dict[str, Any]:
    tor_cfg = cfg["tor_browser"]
    api = tor_cfg["gitlab_api"].rstrip("/")
    proj = urllib.parse.quote(tor_cfg["project"], safe="")
    prefix = tor_cfg["tag_prefix"]
    ignore_kw = [k.lower() for k in tor_cfg.get("ignore_keywords", [])]
    last_tag = cursor.get("tor_browser_last_tag", "")

    tags = http_get_json(f"{api}/projects/{proj}/repository/tags?per_page=10&search={urllib.parse.quote(prefix)}")
    matching = [t["name"] for t in tags if t.get("name", "").startswith(prefix)]
    latest_tag = matching[0] if matching else ""
    commits: list[dict[str, str]] = []
    if latest_tag and last_tag and latest_tag != last_tag:
        cmp_url = f"{api}/projects/{proj}/repository/compare?from={urllib.parse.quote(last_tag)}&to={urllib.parse.quote(latest_tag)}"
        try:
            diff = http_get_json(cmp_url)
            for c in diff.get("commits", []):
                title = str(c.get("title", ""))
                low = title.lower()
                if any(kw in low for kw in ignore_kw):
                    continue
                # Skip upstream Mozilla ESR uplift commits (already pulled by Tier 1 ESR bumps).
                if re.search(r"\ba=(?:dmeehan|release|ryanvm|pascalc)\b", low) or low.startswith("no bug"):
                    continue
                if any(tag in low for tag in ("bug ", "fix", "rfp", "proxy", "security", "leak", "sandbox", "referer", "letterbox", "tor-browser#", "base-browser")):
                    commits.append(
                        {
                            "sha": c["short_id"],
                            "title": title,
                            "url": c.get("web_url", ""),
                        }
                    )
        except Exception:
            pass
    return {
        "last_tag": last_tag,
        "latest_tag": latest_tag,
        "has_update": bool(latest_tag and latest_tag != last_tag),
        "commits": commits[:25],
    }


def harvest_konform(cfg: dict[str, Any], cursor: dict[str, Any], tracked_bugs: set[str]) -> dict[str, Any]:
    kon_cfg = cfg["konform_browser"]
    api = kon_cfg["codeberg_api"].rstrip("/")
    repo = kon_cfg["repo"]
    ignore_pats = kon_cfg.get("ignore_patterns", [])
    last_rel = cursor.get("konform_last_release", "")

    releases = http_get_json(f"{api}/repos/{repo}/releases?limit=3")
    latest = releases[0] if releases else {}
    latest_tag = str(latest.get("tag_name", ""))
    candidates: list[dict[str, str]] = []

    if latest_tag:
        # Inspect esr153.*-next and newest rapid-release dir under patches/moz-backports.
        try:
            dirs = http_get_json(f"{api}/repos/{repo}/contents/patches/moz-backports?ref={urllib.parse.quote(latest_tag)}")
            watch_subdirs = [
                d["path"] for d in dirs
                if isinstance(d, dict) and d.get("type") == "dir" and (d["name"].startswith("esr") or d["name"] in ("r161", "r162", "r163"))
            ]
            for subdir in watch_subdirs:
                files = http_get_json(f"{api}/repos/{repo}/contents/{subdir}?ref={urllib.parse.quote(latest_tag)}")
                for f in files:
                    name = f.get("name", "")
                    if not name.endswith(".patch") or matches_any_glob(name, ignore_pats):
                        continue
                    bugs = re.findall(r"bug(\d+)", name, re.I)
                    if bugs and all(b in tracked_bugs for b in bugs):
                        continue
                    candidates.append(
                        {
                            "path": f.get("path", name),
                            "bugs": ",".join(bugs),
                            "url": f.get("html_url", ""),
                        }
                    )
        except Exception:
            pass

    return {
        "last_release": last_rel,
        "latest_release": latest_tag,
        "published_at": str(latest.get("published_at", "")),
        "has_update": bool(latest_tag and latest_tag != last_rel),
        "url": str(latest.get("html_url", "")),
        "new_backport_signals": candidates[:25],
    }


def harvest_release_signal(name: str, api_url: str, last_release: str) -> dict[str, Any]:
    try:
        items = http_get_json(api_url)
        latest = items[0] if isinstance(items, list) and items else {}
        tag = str(latest.get("tag_name", ""))
        return {
            "name": name,
            "last_release": last_release,
            "latest_release": tag,
            "published_at": str(latest.get("published_at", "")),
            "url": str(latest.get("html_url", "")),
            "has_update": bool(tag and tag != last_release),
        }
    except Exception as exc:
        return {"name": name, "error": str(exc), "has_update": False}


def stage_draft_backports(
    candidates: list[dict[str, Any]],
    patches_dir: pathlib.Path,
    series_path: pathlib.Path,
    draft_impacts: set[str],
) -> list[str]:
    staged: list[str] = []
    bp_dir = patches_dir / "backports"
    bp_dir.mkdir(parents=True, exist_ok=True)
    series_text = series_path.read_text(encoding="utf-8").rstrip("\n") + "\n"
    existing = set(parse_series(series_path))

    for c in candidates:
        if c["impact"] not in draft_impacts or c["apply_status"] != "applies-clean" or not c.get("staged_patch"):
            continue
        slug = re.sub(r"[^a-z0-9]+", "-", c["title"].lower()).strip("-")[:48] or "security-fix"
        rel = f"backports/bug{c['bug_id']}-{slug}.patch"
        if rel in existing:
            continue
        header = (
            f"# Stratacat-Backport-Bug: {c['bug_id']}\n"
            f"# Stratacat-Backport-CVE: {c['cve']}\n"
            f"# Stratacat-Backport-Source: {c['commit_url']}\n"
            f"# Stratacat-Backport-Origin: {c['mfsa_id']}\n"
            f"# Stratacat-Backport-Summary: {c['title']}\n"
        )
        (patches_dir / rel).write_text(header + c["staged_patch"], encoding="utf-8")
        series_text += rel + "\n"
        existing.add(rel)
        staged.append(rel)

    if staged:
        series_path.write_text(series_text, encoding="utf-8")
    return staged


def render_digest_markdown(report: dict[str, Any]) -> str:
    lines: list[str] = [
        f"## Stratacat Security Triage Digest (Pinned ESR `{report['pinned_esr']}`)",
        "",
        "> Zero-trust policy: Third-party fork signals are never auto-merged. Only official Mozilla commits verified from `mozilla-firefox/firefox` are eligible for Draft PR staging.",
        "",
    ]

    gaps = report.get("mozilla_rapid_release_gaps") or []
    lines.append(f"### 1. Mozilla Rapid-Release Critical/High CVEs Not in ESR `{report['pinned_esr']}` ({len(gaps)})")
    if gaps:
        lines.append("| CVE | Impact | Bugzilla | ESR Status | Patch Check | Summary |")
        lines.append("| --- | --- | --- | --- | --- | --- |")
        for g in gaps:
            bz = g["bugzilla"]
            bug_link = f"[Bug {g['bug_id']}](https://bugzilla.mozilla.org/show_bug.cgi?id={g['bug_id']})"
            commit_note = f" ([commit]({g['commit_url']}))" if g.get("commit_url") else ""
            title = g["title"].replace("|", "\\|")
            lines.append(
                f"| `{g['cve']}` | `{g['impact']}` | {bug_link} ({bz['access']}) | `{bz['esr_status']}` | `{g['apply_status']}`{commit_note} | {title} |"
            )
    else:
        lines.append("- No new unported Critical/High Rapid-Release CVEs detected.")
    lines.append("")

    tor = report.get("tor_browser") or {}
    lines.append(f"### 2. Tor Browser BaseBrowser (`{tor.get('last_tag', '')}` -> `{tor.get('latest_tag', '')}`)")
    if tor.get("has_update"):
        commits = tor.get("commits") or []
        lines.append(f"- New tag `{tor['latest_tag']}` detected ({len(commits)} filtered security/privacy commits).")
        for c in commits[:15]:
            lines.append(f"  - [`{c['sha']}`]({c['url']}) {c['title']}")
    else:
        lines.append("- No newer BaseBrowser tag since last review.")
    lines.append("")

    kon = report.get("konform_browser") or {}
    lines.append(f"### 3. Konform Browser (`{kon.get('last_release', '')}` -> `{kon.get('latest_release', '')}`)")
    if kon.get("has_update"):
        lines.append(f"- New release [`{kon['latest_release']}`]({kon.get('url', '')}) published `{kon.get('published_at', '')}`.")
    sigs = kon.get("new_backport_signals") or []
    if sigs:
        lines.append(f"- **{len(sigs)}** filtered backport signals not yet in `patches/backports/` (verify directly against upstream Mozilla commits before porting):")
        for s in sigs[:15]:
            bug_tag = f" (Bug {s['bugs']})" if s.get("bugs") else ""
            lines.append(f"  - [`{s['path']}`]({s['url']}){bug_tag}")
    elif not kon.get("has_update"):
        lines.append("- No new Konform signals.")
    lines.append("")

    lines.append("### 4. LibreWolf & Mullvad Browser Watch")
    for rel in report.get("other_browsers") or []:
        if rel.get("has_update"):
            lines.append(f"- **{rel['name']}**: new release [`{rel['latest_release']}`]({rel.get('url', '')}) (cursor `{rel['last_release']}`)")
        elif rel.get("error"):
            lines.append(f"- **{rel['name']}**: feed error (`{rel['error']}`)")
        else:
            lines.append(f"- **{rel['name']}**: up to date (`{rel.get('latest_release', rel.get('last_release', ''))}`)")
    lines.append("")

    staged = report.get("staged_draft_backports") or []
    if staged:
        lines.append("### Staged Official Mozilla Draft Backports")
        for s in staged:
            lines.append(f"- `{s}`")
        lines.append("")

    return "\n".join(lines).rstrip() + "\n"


def main() -> int:
    parser = argparse.ArgumentParser(description="Harvest multi-source browser security feeds safely.")
    parser.add_argument("--repo-root", type=pathlib.Path, default=REPO_ROOT)
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--stage-draft-backports", action="store_true", help="Stage clean official Mozilla Critical/High commits into patches/backports/")
    parser.add_argument("--upstream-dir", type=pathlib.Path, help="Extracted ESR tree for dry-run patch apply checks")
    parser.add_argument("--report-json", type=pathlib.Path)
    parser.add_argument("--report-md", type=pathlib.Path)
    args = parser.parse_args()

    root = args.repo_root.resolve()
    cfg = load_sources_config(root / "config/security-sources.toml")
    lock = parse_upstream_lock(root / "upstream.lock")
    cursor_path = root / "config/security-feed-cursor.json"
    cursor = json.loads(cursor_path.read_text(encoding="utf-8")) if cursor_path.is_file() else {}
    tracked_bugs = collect_tracked_backport_bugs(root / "patches", root / "patches/series")
    triaged_bugs = {str(b) for b in cursor.get("triaged_bugs", [])}

    with tempfile.TemporaryDirectory(prefix="stratacat-harvest-") as tmpdir:
        patched_tree: pathlib.Path | None = None
        if args.upstream_dir and (args.upstream_dir / "mach").is_file():
            patched_tree = prepare_patched_tree(root, args.upstream_dir.resolve(), pathlib.Path(tmpdir))

        gaps = harvest_mozilla_rapid_release_gaps(cfg, lock["UPSTREAM_VERSION"], tracked_bugs, triaged_bugs, patched_tree)
        tor = harvest_tor_basebrowser(cfg, cursor)
        kon = harvest_konform(cfg, cursor, tracked_bugs)
        others = [
            harvest_release_signal(
                "LibreWolf",
                f"{cfg['librewolf']['codeberg_api'].rstrip('/')}/repos/{cfg['librewolf']['repo']}/releases?limit=1",
                cursor.get("librewolf_last_release", ""),
            ),
            harvest_release_signal(
                "Mullvad Browser",
                f"https://api.github.com/repos/{cfg['mullvad_browser']['github_repo']}/releases?per_page=1",
                cursor.get("mullvad_last_release", ""),
            ),
        ]

        staged: list[str] = []
        if args.stage_draft_backports and not args.dry_run:
            draft_impacts = {x.lower() for x in cfg["mozilla_advisories"].get("draft_pr_impacts", ["critical", "high"])}
            staged = stage_draft_backports(gaps, root / "patches", root / "patches/series", draft_impacts)

    # Omit raw patch text from JSON report to keep artifacts concise.
    clean_gaps = [{k: v for k, v in g.items() if k != "staged_patch"} for g in gaps]
    has_signals = bool(
        clean_gaps
        or tor.get("has_update")
        or kon.get("has_update")
        or kon.get("new_backport_signals")
        or any(o.get("has_update") for o in others)
    )

    report = {
        "checked_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "pinned_esr": lock["UPSTREAM_VERSION"],
        "has_signals": has_signals,
        "mozilla_rapid_release_gaps": clean_gaps,
        "tor_browser": tor,
        "konform_browser": kon,
        "other_browsers": others,
        "staged_draft_backports": staged,
    }

    md = render_digest_markdown(report)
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
