#!/usr/bin/env python3
"""Generate the skills table in README.md from skills/*/*/SKILL.md.

The table lives between two HTML comment markers so it can be regenerated
without touching the surrounding prose.

Usage:
    python3 scripts/gen_skills_table.py            # print the block to stdout
    python3 scripts/gen_skills_table.py --check    # exit 1 if README.md is stale
    python3 scripts/gen_skills_table.py --write    # rewrite the block in README.md

Exit codes: 0 ok, 1 drift (--check), 2 missing markers or bad usage.
Stdlib only; frontmatter parsing is shared with validate.py.
"""

from __future__ import annotations

import argparse
import difflib
import os
import sys

sys.dont_write_bytecode = True  # keep the repo free of __pycache__ from the import below
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import validate  # noqa: E402  (same directory, stdlib-only helpers)

START = "<!-- skills-table:start -->"
END = "<!-- skills-table:end -->"
HEADER = ("| Skill | Kategorie | Beschreibung | Pfad |", "|---|---|---|---|")


def repo_root() -> str:
    return os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def read_skill(path: str) -> tuple[str, str]:
    """Return (frontmatter name, description) for one SKILL.md."""
    with open(path, "r", encoding="utf-8") as fh:
        text = fh.read()
    fm_lines, _ = validate.split_frontmatter(text)
    if fm_lines is None:
        raise ValueError(f"{path}: missing or unterminated frontmatter")
    fields = validate.top_level_fields(fm_lines)
    name = validate.unquote(validate.strip_comment(fields.get("name", ("", []))[0]))
    raw, cont = fields.get("description", ("", []))
    return name, validate.description_value(raw, cont)


def collect(root: str) -> list[tuple[str, str, str, str]]:
    """Return (category, name, description, path) rows sorted by category, name."""
    rows: list[tuple[str, str, str, str]] = []
    skills_dir = os.path.join(root, "skills")
    for category in sorted(os.listdir(skills_dir)):
        cat_path = os.path.join(skills_dir, category)
        if not os.path.isdir(cat_path):
            continue
        for dirname in sorted(os.listdir(cat_path)):
            skill_md = os.path.join(cat_path, dirname, "SKILL.md")
            if not os.path.isfile(skill_md):
                continue
            name, description = read_skill(skill_md)
            rel = f"skills/{category}/{dirname}/SKILL.md"
            rows.append((category, name or dirname, description, rel))
    rows.sort(key=lambda row: (row[0], row[1]))
    return rows


def cell(text: str) -> str:
    return text.replace("\\", "\\\\").replace("|", "\\|").strip()


def render(root: str) -> str:
    lines = [START, *HEADER]
    for category, name, description, rel in collect(root):
        lines.append(f"| {cell(name)} | {cell(category)} | {cell(description)} | `{rel}` |")
    lines.append(END)
    return "\n".join(lines)


def find_block(text: str) -> tuple[int, int] | None:
    start = text.find(START)
    end = text.find(END)
    if start == -1 or end == -1 or end < start:
        return None
    return start, end + len(END)


def normalize(text: str) -> str:
    return text.replace("\r\n", "\n").replace("\r", "\n")


def emit(text: str) -> None:
    """Write UTF-8 regardless of the console code page (Windows cp1252)."""
    data = (text + "\n").encode("utf-8")
    buffer = getattr(sys.stdout, "buffer", None)
    if buffer is not None:
        buffer.write(data)
    else:
        sys.stdout.write(text + "\n")


def read_readme(root: str) -> tuple[str, str]:
    path = os.path.join(root, "README.md")
    with open(path, "r", encoding="utf-8", newline="") as fh:
        return path, fh.read()


def check(root: str) -> int:
    path, text = read_readme(root)
    span = find_block(text)
    if span is None:
        print(f"error: {path} is missing the {START} / {END} markers", file=sys.stderr)
        return 2
    existing = normalize(text[span[0]:span[1]])
    expected = render(root)
    if existing == expected:
        emit("skills table is up to date")
        return 0
    diff = difflib.unified_diff(
        existing.splitlines(),
        expected.splitlines(),
        fromfile="README.md (current)",
        tofile="README.md (generated)",
        lineterm="",
    )
    emit("\n".join(diff))
    print("\nskills table is stale -- run: python3 scripts/gen_skills_table.py --write", file=sys.stderr)
    return 1


def write(root: str) -> int:
    path, text = read_readme(root)
    span = find_block(text)
    if span is None:
        print(f"error: {path} is missing the {START} / {END} markers", file=sys.stderr)
        return 2
    newline = "\r\n" if "\r\n" in text else "\n"
    block = render(root).replace("\n", newline)
    with open(path, "w", encoding="utf-8", newline="") as fh:
        fh.write(text[:span[0]] + block + text[span[1]:])
    print(f"updated {path}")
    return 0


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--check", action="store_true", help="exit 1 if README.md is stale")
    group.add_argument("--write", action="store_true", help="rewrite the block in README.md")
    parser.add_argument("root", nargs="?", help="repository root (default: parent of scripts/)")
    args = parser.parse_args(argv[1:])

    root = os.path.abspath(args.root) if args.root else repo_root()
    if args.check:
        return check(root)
    if args.write:
        return write(root)
    emit(render(root))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
