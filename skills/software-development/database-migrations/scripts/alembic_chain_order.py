#!/usr/bin/env python3
"""Order Alembic revisions and scan a window for table-destroying operations.

    python alembic_chain_order.py VERSIONS_DIR REV [REV ...]
        Print each revision's topological position and ancestor chain
        (nearest first, truncated to 12).

    python alembic_chain_order.py VERSIONS_DIR --window A B [--tables t1,t2]
        List the revisions between A and B (inclusive, topological order)
        and flag upgrade() bodies that drop, rename, or batch-rebuild
        tables — optionally filtered to TABLES.

Stdlib only. Exits 2 on unknown revisions or a cyclic chain; a healthy
chain has exactly one head.
"""

import re
import sys
from pathlib import Path

REV_RE = re.compile(r"^revision(?::[^=\n]+)?\s*=\s*'([^']+)'", re.M)
DOWN_RE = re.compile(r"^down_revision(?::[^=\n]+)?\s*=\s*(.+)$", re.M)
UPGRADE_OPS_RE = re.compile(
    r"op\.(drop_table|rename_table|batch_alter_table)\(\s*['\"]([^'\"]+)['\"]"
)


def load_chain(versions_dir):
    chain, paths = {}, {}
    for path in sorted(Path(versions_dir).glob("*.py")):
        text = path.read_text(encoding="utf-8", errors="replace")
        rev = REV_RE.search(text)
        if not rev:
            continue
        down = DOWN_RE.search(text)
        # The annotation is often `str | Sequence[str] | None`: take every
        # quoted id after `=` instead of matching one annotation shape.
        parents = re.findall(r"'([^']+)'", down.group(1)) if down else []
        chain[rev.group(1)] = parents
        paths[rev.group(1)] = path
    return chain, paths


def topological_order(chain):
    children, indegree = {}, {}
    for rev, parents in chain.items():
        indegree[rev] = len(parents)
        for parent in parents:
            children.setdefault(parent, []).append(rev)
    ready = sorted(rev for rev, n in indegree.items() if n == 0)
    order = []
    while ready:
        rev = ready.pop(0)
        order.append(rev)
        for child in sorted(children.get(rev, [])):
            indegree[child] -= 1
            if indegree[child] == 0:
                ready.append(child)
    if len(order) != len(chain):
        stuck = sorted(set(chain) - set(order))
        sys.exit(f"cyclic or unresolvable chain around: {', '.join(stuck[:5])}")
    heads = [rev for rev in chain if rev not in children]
    return order, heads


def ancestors(chain, rev):
    seen, queue, out = {rev}, [rev], []
    while queue:
        current = queue.pop(0)
        for parent in chain.get(current, []):
            if parent not in seen:
                seen.add(parent)
                out.append(parent)
                queue.append(parent)
    return out


def upgrade_body(text):
    return text.split("def upgrade", 1)[-1].split("def downgrade", 1)[0]


def main():
    args = sys.argv[1:]
    if len(args) < 2:
        sys.exit(__doc__)
    versions_dir, rest = args[0], args[1:]
    chain, paths = load_chain(versions_dir)
    if not chain:
        sys.exit(f"no revisions found under {versions_dir}")
    order, heads = topological_order(chain)
    position = {rev: i for i, rev in enumerate(order)}
    print(f"{len(chain)} revisions, {len(heads)} head(s): {', '.join(heads)}")

    if rest[0] == "--window":
        if len(rest) < 3:
            sys.exit(__doc__)
        unknown = [r for r in rest[1:3] if r not in position]
        if unknown:
            sys.exit(f"unknown revision(s): {', '.join(unknown)}")
        low, high = sorted(position[r] for r in rest[1:3])
        tables = None
        if "--tables" in rest:
            idx = rest.index("--tables")
            if idx + 1 >= len(rest):
                sys.exit("--tables needs a comma-separated value")
            tables = set(rest[idx + 1].split(","))
        for rev in order[low : high + 1]:
            text = paths[rev].read_text(encoding="utf-8", errors="replace")
            hits = [
                f"{kind}({name})"
                for kind, name in UPGRADE_OPS_RE.findall(upgrade_body(text))
                if tables is None or name in tables
            ]
            note = f"  <- {'; '.join(hits)}" if hits else ""
            print(f"  pos={position[rev]:4d} {rev} {paths[rev].name}{note}")
        return

    for rev in rest:
        if rev not in position:
            sys.exit(f"unknown revision: {rev}")
        walked = ancestors(chain, rev)[:12]
        chain_text = " <- ".join(walked) or "(root)"
        print(f"pos={position[rev]:4d} {rev}\n  ancestors: {chain_text}")


if __name__ == "__main__":
    main()
