"""KB source-change detector — the "trigger" the review checklist asked for.

Every knowledge-base/*.md doc lists its official lpnu.ua sources in frontmatter.
This script fetches each source URL, hashes the response, and compares it with
the committed baseline (.github/kb-source-hashes.json):

  - changed page  -> reported via step output (workflow opens a review issue)
  - unchanged    -> no-op

The baseline file is rewritten with the fresh hashes either way, so the next
run compares against today's reality. Stdlib only.
"""
from __future__ import annotations

import glob
import hashlib
import json
import os
import re
import sys
import urllib.request

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
KB_DIR = os.path.join(ROOT, "knowledge-base")
BASELINE = os.path.join(ROOT, ".github", "kb-source-hashes.json")
UA = "polytech-ai-kb-refresh/1.0 (github actions; +mailto:zakhar.aleksandruk@lpnu.ua)"
TIMEOUT = 30


def source_urls() -> list[str]:
    """Collect sources: URLs from the frontmatter of every KB document."""
    urls: list[str] = []
    fm = re.compile(r"^---\s*\n(.*?)\n---\s*\n", re.DOTALL)
    for path in sorted(glob.glob(os.path.join(KB_DIR, "*.md"))):
        with open(path, encoding="utf-8") as f:
            raw = f.read()
        m = fm.match(raw)
        if not m:
            continue
        in_sources = False
        for line in m.group(1).splitlines():
            s = line.strip()
            if s.startswith("sources:"):
                in_sources = True
                continue
            if in_sources:
                if s.startswith("- ") and "http" in s:
                    urls.append(s[2:].strip().split()[0])
                elif not s.startswith("- "):
                    in_sources = False
    return sorted(set(urls))


def fetch_hash(url: str) -> str | None:
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as r:
            body = r.read()
        return hashlib.sha256(body).hexdigest()
    except Exception as e:  # noqa: BLE001 — report, don't crash the whole run
        print(f"warn: {url}: {e}", file=sys.stderr)
        return None


def main() -> None:
    baseline: dict[str, str] = {}
    if os.path.exists(BASELINE):
        with open(BASELINE, encoding="utf-8") as f:
            baseline = json.load(f)

    urls = source_urls()
    print(f"[kb-refresh] checking {len(urls)} source URLs…")
    changed: list[str] = []
    unreachable: list[str] = []

    fresh: dict[str, str] = {}
    for u in urls:
        h = fetch_hash(u)
        if h is None:
            unreachable.append(u)
            if u in baseline:
                fresh[u] = baseline[u]  # keep the old hash, don't lose the baseline
            continue
        fresh[u] = h
        if u in baseline and baseline[u] != h:
            changed.append(u)
            print(f"[kb-refresh] CHANGED: {u}")
        elif u not in baseline:
            print(f"[kb-refresh] new source tracked: {u}")

    os.makedirs(os.path.dirname(BASELINE), exist_ok=True)
    with open(BASELINE, "w", encoding="utf-8") as f:
        json.dump(dict(sorted(fresh.items())), f, indent=2, ensure_ascii=False)
        f.write("\n")

    # outputs for the workflow steps (optional outside GitHub Actions)
    out_path = os.environ.get("GITHUB_OUTPUT")
    if out_path:
        with open(out_path, "a", encoding="utf-8") as out:
            out.write(f"changed={len(changed)}\n")
            out.write(f"unreachable={len(unreachable)}\n")
    sum_path = os.environ.get("GITHUB_STEP_SUMMARY")
    if sum_path:
        with open(sum_path, "a", encoding="utf-8") as s:
            s.write(f"## KB source check\n\n- URLs checked: {len(urls)}\n")
            s.write(f"- Changed: {len(changed)}\n- Unreachable: {len(unreachable)}\n")
            if changed:
                s.write("\n### Changed pages (curated markdown needs review)\n")
                for u in changed:
                    s.write(f"- {u}\n")
            if unreachable:
                s.write("\n### Unreachable (kept old baseline hash)\n")
                for u in unreachable:
                    s.write(f"- {u}\n")

    # also write a machine-readable list for the issue body
    with open("/tmp/kb-changed.json", "w", encoding="utf-8") as f:
        json.dump({"changed": changed, "unreachable": unreachable}, f, indent=2)

    print(f"[kb-refresh] done: {len(changed)} changed, {len(unreachable)} unreachable")


if __name__ == "__main__":
    main()
