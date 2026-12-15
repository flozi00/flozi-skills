#!/usr/bin/env python3
"""Generate the interactive, clickable architecture site (stdlib only).

    python3 scripts/site_gen.py . --out docs/map --map docs/architecture-map.md

Writes <out>/index.html (self-contained: data, CSS and JS inline, opens from
disk) and <out>/map.json. Output is deterministic (no timestamps), so
`--check` can fail CI when the site is stale.

Zoom levels, each clickable in both directions:
  0 System    deployable units and who talks to whom
  1 Runtime   tiers inside one unit: client, backend, queue, cache, database
  2 Modules   directory tree with aggregated dependency edges
  3 Files     files of a module and the modules they import
Features (from the hand-written map) link to modules and back.

Needs repo_map.py, runtime_catalog.py, system_map.py and map_site.html next
to this file.
"""

from __future__ import annotations

import argparse
import json
import os
import posixpath
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import repo_map  # noqa: E402
from runtime_catalog import build_catalog  # noqa: E402
from system_map import build_system, discover_manifests  # noqa: E402

COMPOSE_RE = re.compile(r"(?:^|/)(?:docker-)?compose(?:\.[\w-]+)?\.ya?ml$")
SITE_VERSION = "1"


def _ancestors(name):
    """'src/api/v1' -> ['src', 'src/api', 'src/api/v1']; '(root)' -> ['(root)']."""
    parts = name.split("/")
    return ["/".join(parts[:i]) for i in range(1, len(parts) + 1)]


def build_tree(result):
    nodes = {}
    real = {m["name"]: m for m in result.modules}
    for name in real:
        for a in _ancestors(name):
            nodes.setdefault(a, {
                "id": a, "parent": posixpath.dirname(a) if "/" in a else "",
                "own_files": 0, "own_loc": 0, "files": 0, "loc": 0,
                "fan_in": 0, "fan_out": 0, "entry_points": [], "module": False})
    for name, m in real.items():
        n = nodes[name]
        n.update(module=True, own_files=m["files"], own_loc=m["loc"],
                 fan_in=m["fan_in"], fan_out=m["fan_out"],
                 entry_points=m["entry_points"])
        for a in _ancestors(name):
            nodes[a]["files"] += m["files"]
            nodes[a]["loc"] += m["loc"]
    return [nodes[k] for k in sorted(nodes)]


def parse_features(map_path, node_ids):
    """Read the Feature inventory table; return (features, warnings)."""
    try:
        with open(map_path, "r", encoding="utf-8") as fh:
            text = fh.read().replace("\r\n", "\n")
    except OSError as exc:
        return [], [f"cannot read --map {map_path}: {exc}"]
    m = re.search(r"^##\s+Feature inventory\s*$(.*?)(?=^##\s|\Z)", text, re.M | re.S)
    if not m:
        return [], [f"{map_path}: no '## Feature inventory' section"]
    rows = [ln for ln in m.group(1).split("\n") if ln.strip().startswith("|")]
    if len(rows) < 3:
        return [], []
    header = [c.strip().lower() for c in rows[0].strip().strip("|").split("|")]
    feats, warns = [], []
    for ln in rows[2:]:
        cells = [c.strip() for c in ln.strip().strip("|").split("|")]
        row = dict(zip(header, cells))
        name = row.get("feature", "").strip("` ")
        if not name:
            continue
        mods = [x.strip("` ") for x in re.split(r"[,;]", row.get("modules", "")) if x.strip("` ")]
        ok = [x for x in mods if x in node_ids]
        for x in mods:
            if x not in node_ids:
                warns.append(f"feature '{name}': module '{x}' does not exist in the scan")
        feats.append({
            "id": "feature:" + re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-"),
            "name": name, "modules": ok,
            "entry_points": row.get("entry points", "").replace("`", ""), "status": row.get("status", ""),
            "depends_on": row.get("depends on", ""), "used_by": row.get("used by", ""),
            "loc": row.get("loc", ""),
        })
    return feats, warns


def build_data(root, depth, excludes, map_path=None, overrides=None, source_url=""):
    result = repo_map.scan(root, excludes=excludes, depth=depth)
    repo = repo_map.display_root(root)
    if repo == ".":
        repo = os.path.basename(os.path.abspath(root)) or "repo"
    techs = build_catalog((overrides or {}).get("techs"))
    compose = [{"path": f.path, "text": f.text} for f in result.files if COMPOSE_RE.search(f.path)]
    manifests = discover_manifests(root, excludes, repo_map._excluded)
    system = build_system(result.files, techs, repo, compose, overrides, manifests)
    tree = build_tree(result)
    ids = {n["id"] for n in tree}
    features, warns = (parse_features(map_path, ids) if map_path else ([], []))
    entries = result.entry_points or set()
    imports = {}
    for path, target, count in result.file_edges:
        imports.setdefault(path, []).append([target, count])
    files = [{
        "p": f.path, "m": f.module, "l": f.loc, "lang": f.language,
        "e": 1 if f.path in entries else 0, "i": imports.get(f.path, []),
    } for f in result.files]
    warns = system.pop("warnings") + warns
    return {
        "version": SITE_VERSION, "repo": repo, "source_url": source_url,
        "totals": result.totals, "languages": result.languages,
        "tree": tree, "edges": result.edges, "files": files,
        "cycles": result.cycle_paths, "features": features,
        "system": {"units": system["units"], "links": system["links"],
                   "unit_files": system["unit_files"]},
        "runtime": system["runtime"],
        "warnings": warns,
    }


def render_html(data):
    with open(os.path.join(HERE, "map_site.html"), "r", encoding="utf-8") as fh:
        tpl = fh.read()
    blob = json.dumps(data, separators=(",", ":"), ensure_ascii=False)
    blob = blob.replace("</", "<\\/").replace("\u2028", "\\u2028").replace("\u2029", "\\u2029")
    tpl = tpl.replace("__REPO__", _esc(data["repo"]))
    return tpl.replace("__DATA__", blob, 1)


def _esc(s):
    return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def build_parser():
    ap = argparse.ArgumentParser(prog="site_gen.py", description=__doc__.split("\n")[0])
    ap.add_argument("root", nargs="?", default=".")
    ap.add_argument("--out", default="docs/map", metavar="DIR")
    ap.add_argument("--map", metavar="PATH", help="architecture-map.md for the feature inventory")
    ap.add_argument("--overrides", metavar="JSON", help="hand-curated units, links, techs")
    ap.add_argument("--module-depth", type=int, default=3)
    ap.add_argument("--exclude", action="append", default=[], metavar="GLOB")
    ap.add_argument("--source-url", default="", metavar="TEMPLATE",
                    help="link template for files, e.g. https://github.com/o/r/blob/<sha>/{path}")
    ap.add_argument("--check", action="store_true", help="fail if the site on disk is stale")
    ap.add_argument("--strict", action="store_true", help="fail on broken references")
    return ap


def main(argv=None):
    ap = build_parser()
    args = ap.parse_args(argv)
    if args.module_depth < 1:
        ap.error("--module-depth must be >= 1")
    if not os.path.isdir(args.root):
        print(f"error: not a directory: {args.root}", file=sys.stderr)
        return 2
    overrides = None
    if args.overrides:
        with open(args.overrides, "r", encoding="utf-8") as fh:
            overrides = json.load(fh)
    excludes = list(repo_map.DEFAULT_EXCLUDES) + list(args.exclude)
    out_rel = os.path.relpath(os.path.abspath(args.out), os.path.abspath(args.root))
    if not out_rel.startswith(".."):
        excludes.append(out_rel.replace("\\", "/").rstrip("/") + "/*")
        excludes.append(out_rel.replace("\\", "/").rstrip("/"))
    data = build_data(args.root, args.module_depth, excludes, args.map, overrides, args.source_url)
    html = render_html(data)
    js = json.dumps(data, indent=1, ensure_ascii=False) + "\n"
    for w in data["warnings"]:
        print(f"warning: {w}", file=sys.stderr)
    if args.check:
        try:
            with open(os.path.join(args.out, "index.html"), "r", encoding="utf-8", newline="") as fh:
                current = fh.read()
        except OSError:
            print(f"stale: {args.out}/index.html is missing", file=sys.stderr)
            return 1
        if current != html:
            print(f"stale: {args.out}/index.html differs from the current tree; "
                  f"regenerate with site_gen.py", file=sys.stderr)
            return 1
        print("site is up to date")
        return 1 if (args.strict and data["warnings"]) else 0
    os.makedirs(args.out, exist_ok=True)
    with open(os.path.join(args.out, "index.html"), "w", encoding="utf-8", newline="\n") as fh:
        fh.write(html)
    with open(os.path.join(args.out, "map.json"), "w", encoding="utf-8", newline="\n") as fh:
        fh.write(js)
    print(f"wrote {args.out}/index.html ({len(data['system']['units'])} units, "
          f"{len(data['tree'])} tree nodes, {len(data['files'])} files)")
    return 1 if (args.strict and data["warnings"]) else 0


if __name__ == "__main__":
    sys.exit(main())
