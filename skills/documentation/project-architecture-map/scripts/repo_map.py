#!/usr/bin/env python3
"""Deterministic repository architecture map generator (stdlib only).

Scans a tree and emits a machine-generated markdown block (or JSON) with a
module inventory, LOC metrics, dependency edges, cycles, hotspots, removal
candidates, decoupling candidates and an optional duplicate report. Designed
to run in CI with ``--check``: the same tree always produces a byte-identical
block (no timestamps, no absolute paths, sorted output, ``\\n`` line endings).

Heuristics and limitations
--------------------------
Module grouping
    Paths are normalised to ``/``. If the first directory is a source root
    (``src``, ``lib``, ``app``, ``packages``, ...) it becomes a prefix and the
    remaining directories are grouped; otherwise the whole directory path is
    grouped. The module is the first ``--module-depth`` directory components
    (default 2), or all of them when the path is shallower. Files at the root
    map to ``(root)``. The filename is never part of the module name. This is
    a deliberate refinement of the literal spec formula so that
    ``src/api/handlers.py`` maps to ``src/api`` and not ``src/api/handlers.py``.

LOC
    Physical lines are classified as code, comment or blank. Line comments
    are recognised for ``#``, ``//``, ``--``, ``%`` and ``;`` per extension;
    block comments for ``/* ... */`` and ``<!-- ... -->``. A line with code
    plus a trailing comment counts as code. Python docstrings are *not*
    counted as comments (they are string literals), and a ``/*`` inside a
    string literal can start a false block comment. Both are conservative.

Dependencies
    Imports are parsed with regular expressions, not a parser. The supported
    languages and their import forms are listed in ``LANGUAGES`` and in
    ``references/tooling.md``; adding a language is a registry entry, not a
    new code path. Unknown languages produce no edges. Dynamic imports,
    reflection, route conventions and string-built paths are invisible.
    Intra-module imports are not edges, so self-loops are not reported.

Removal candidates
    A code file whose basename (without extension) is not referenced in any
    other scanned file. Known entry points (``main.py``, ``index.ts``, ...)
    and entry points declared in ``package.json``, ``pyproject.toml`` and
    ``Cargo.toml`` are skipped. Heuristic only: verify before deleting.

Duplicates
    Lines are trimmed, internal whitespace runs collapse to one space,
    blank/comment-only lines are dropped, and 8-line windows are hashed with
    SHA-1. Windows appearing in 2+ distinct files are duplicates. ``ratio`` is
    duplicated code lines / total code lines. Pair ``lines`` is the union of
    original line indices covered by windows shared by both files.

Usage
    python3 repo_map.py [ROOT] [--out PATH] [--check PATH] [--json]
                        [--module-depth N] [--exclude GLOB]...
                        [--max-file-lines N] [--dupes] [--no-graph]
                        [--version]

Exit codes: 0 ok, 1 drift, 2 usage or I/O error.
"""

from __future__ import annotations

import argparse
import fnmatch
import hashlib
import json
import os
import posixpath
import re
import sys
from collections import defaultdict
from dataclasses import dataclass, field

VERSION = "0.1.0"
START_MARKER = "<!-- repo-map:start -->"
END_MARKER = "<!-- repo-map:end -->"
DEFAULT_MODULE_DEPTH = 2
DEFAULT_MAX_FILE_LINES = 400
DUPE_WINDOW = 8
DUPE_MIN_FILES = 2
DUPE_PAIR_LIMIT = 10
HOTSPOT_LIMIT = 20
FAN_IN_THRESHOLD = 5
FAN_OUT_THRESHOLD = 10
MODULE_LOC_THRESHOLD = 5000
MAX_FILE_BYTES = 2_000_000

DEFAULT_EXCLUDES = (
    ".git", "node_modules", "vendor", "dist", "build", "target", ".venv",
    "venv", "__pycache__", ".next", "coverage", ".mypy_cache",
    ".pytest_cache", ".ruff_cache", ".tox", ".idea", ".vscode",
    "package-lock.json", "yarn.lock", "pnpm-lock.yaml", "Cargo.lock",
    "poetry.lock", "composer.lock", "Gemfile.lock", "*.lock",
    "*.min.js", "*.min.css", "*.map",
)

SOURCE_ROOTS = frozenset({
    "src", "lib", "app", "apps", "packages", "services", "modules",
    "crates", "cmd", "internal", "pkg", "backend", "frontend",
    "source", "Sources", "android", "ios",
})

ENTRY_BASENAMES = frozenset({
    "main.py", "__main__.py", "index.ts", "index.tsx", "index.js",
    "index.jsx", "main.go", "main.rs", "Program.cs", "App.java",
    "manage.py", "cli.py", "server.py", "app.py",
    "main.rb", "config.ru", "index.php", "main.swift", "main.dart",
    "main.kt", "main.scala", "main.c", "main.cpp", "main.cc",
    "mix.exs", "init.lua", "main.lua", "main.R", "main.pl",
})

NON_REMOVABLE_BASENAMES = frozenset({
    "__init__.py", "__main__.py", "conftest.py", "setup.py",
    "lib.rs", "mod.rs", "build.rs",
})

@dataclass(frozen=True)
class Language:
    """One language: extensions, comment syntax, code flag, import parser."""

    name: str
    extensions: tuple
    line_comments: tuple
    block_comment: tuple | None
    code: bool
    parser: str | None


# Single source of truth. Add a language here and it is picked up by the
# scanner, the comment classifier, the language mix and the import dispatch.
LANGUAGES = (
    Language("Python", (".py", ".pyi"), ("#",), None, True, "python"),
    Language("TypeScript", (".ts", ".tsx", ".mts", ".cts"),
             ("//",), ("/*", "*/"), True, "js"),
    Language("JavaScript", (".js", ".jsx", ".mjs", ".cjs"),
             ("//",), ("/*", "*/"), True, "js"),
    Language("Svelte", (".svelte",), ("//",), ("/*", "*/"), True, "js"),
    Language("Vue", (".vue",), ("//",), ("/*", "*/"), True, "js"),
    Language("Astro", (".astro",), ("//",), ("/*", "*/"), True, "js"),
    Language("MDX", (".mdx",), ("//",), ("/*", "*/"), True, "js"),
    Language("Go", (".go",), ("//",), ("/*", "*/"), True, "go"),
    Language("Rust", (".rs",), ("//",), ("/*", "*/"), True, "rust"),
    Language("Java", (".java",), ("//",), ("/*", "*/"), True, "jvm"),
    Language("Kotlin", (".kt", ".kts"), ("//",), ("/*", "*/"), True, "jvm"),
    Language("Scala", (".scala",), ("//",), ("/*", "*/"), True, "jvm"),
    Language("C#", (".cs",), ("//",), ("/*", "*/"), True, "cs"),
    Language("C/C++", (".c", ".h", ".cc", ".cpp", ".cxx", ".hpp", ".hh"),
             ("//",), ("/*", "*/"), True, "c"),
    Language("Ruby", (".rb",), ("#",), None, True, "ruby"),
    Language("PHP", (".php",), ("//", "#"), ("/*", "*/"), True, "php"),
    Language("Shell", (".sh", ".bash", ".zsh", ".ksh", ".ps1"),
             ("#",), None, True, "shell"),
    Language("Swift", (".swift",), ("//",), ("/*", "*/"), True, "swift"),
    Language("Dart", (".dart",), ("//",), ("/*", "*/"), True, "dart"),
    Language("Elixir", (".ex", ".exs"), ("#",), None, True, "elixir"),
    Language("Lua", (".lua",), ("--",), None, True, "lua"),
    Language("R", (".r",), ("#",), None, True, "r"),
    Language("Perl", (".pl", ".pm"), ("#",), None, True, "perl"),
    Language("Markdown", (".md", ".markdown"), (), ("<!--", "-->"), False, None),
    Language("JSON", (".json", ".jsonc"), (), None, False, None),
    Language("YAML", (".yaml", ".yml"), ("#",), None, False, None),
    Language("TOML", (".toml",), ("#",), None, False, None),
    Language("SQL", (".sql",), ("--",), ("/*", "*/"), False, None),
    Language("HTML", (".html", ".htm"), (), ("<!--", "-->"), False, None),
    Language("XML", (".xml",), (), ("<!--", "-->"), False, None),
    Language("CSS", (".css", ".scss", ".less", ".sass"),
             (), ("/*", "*/"), False, None),
    Language("Proto", (".proto",), ("//",), ("/*", "*/"), False, None),
    Language("Gradle", (".gradle",), ("//",), ("/*", "*/"), False, None),
    Language("TeX", (".tex",), ("%",), None, False, None),
    Language("Erlang", (".erl", ".hrl"), ("%",), None, False, None),
    Language("INI", (".ini", ".cfg", ".conf"), (";", "#"), None, False, None),
    Language("GraphQL", (".graphql", ".gql"), ("#",), None, False, None),
    Language("Terraform", (".tf", ".tfvars"), ("#", "//"),
             ("/*", "*/"), False, None),
)

EXT_LANGUAGE = {}
COMMENT_CONFIG = {}
CODE_LANGUAGES = set()
PARSER_BY_EXT = {}
for _lang in LANGUAGES:
    for _ext in _lang.extensions:
        EXT_LANGUAGE[_ext] = _lang.name
        COMMENT_CONFIG[_ext] = (_lang.line_comments, _lang.block_comment)
        if _lang.code:
            CODE_LANGUAGES.add(_lang.name)
        if _lang.parser:
            PARSER_BY_EXT[_ext] = _lang.parser

JS_EXTS = tuple(
    ext for ext, parser in PARSER_BY_EXT.items() if parser == "js"
)
C_EXTS = tuple(
    ext for ext, parser in PARSER_BY_EXT.items() if parser == "c"
)
SHELL_EXTS = tuple(
    ext for ext, parser in PARSER_BY_EXT.items() if parser == "shell"
)

IDENT_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
PY_IMPORT_RE = re.compile(r"^\s*import\s+(.+)$")
PY_FROM_RE = re.compile(r"^\s*from\s+(\.*)([\w.]*)\s+import\s+(.+)$")
JS_FROM_RE = re.compile(r"""\bfrom\s+['"]([^'"]+)['"]""")
JS_REQUIRE_RE = re.compile(r"""\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)""")
JS_RESOLVE_RE = re.compile(r"""\brequire\.resolve\s*\(\s*['"]([^'"]+)['"]\s*\)""")
JS_DYNAMIC_RE = re.compile(r"""\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)""")
JS_SIDE_RE = re.compile(r"""^\s*import\s+['"]([^'"]+)['"]""", re.M)
GO_SINGLE_RE = re.compile(r'^\s*import\s+(?:[\w.]+\s+)?"([^"]+)"')
GO_BLOCK_RE = re.compile(r'^import\s*\(')
GO_ITEM_RE = re.compile(r'(?:[\w.]+\s+)?"([^"]+)"')
RUST_USE_RE = re.compile(r"^\s*(?:pub\s+)?use\s+([^;]+);")
JVM_IMPORT_RE = re.compile(r"^\s*import\s+(?:static\s+)?([\w.]+)\s*;?")
CS_USING_RE = re.compile(
    r"^\s*(?:global\s+)?using\s+(?:static\s+)?([\w.]+)\s*;"
)
C_INCLUDE_RE = re.compile(r'^\s*#\s*include\s*[<"]([^>"]+)[>"]')
RUBY_REQ_RE = re.compile(
    r"""^\s*(require_relative|require|load)\s*\(?\s*['"]([^'"]+)['"]"""
)
PHP_REQ_RE = re.compile(
    r"""^\s*(?:require|include)(?:_once)?\s*\(?\s*['"]([^'"]+)['"]"""
)
PHP_USE_RE = re.compile(r"^\s*use\s+(?:function\s+|const\s+)?([\w\\]+)")
SHELL_SOURCE_RE = re.compile(r"""^\s*(?:source|\.)\s+['"]?([^'"\s;]+)['"]?""")
SWIFT_IMPORT_RE = re.compile(
    r"^\s*(?:@testable\s+)?import\s+"
    r"(?:(?:struct|class|enum|protocol|func|var|let|typealias)\s+)?([\w.]+)"
)
DART_IMPORT_RE = re.compile(r"""^\s*(?:import|export)\s+['"]([^'"]+)['"]""")
ELIXIR_RE = re.compile(r"^\s*(?:import|alias|use|require)\s+([A-Z][\w.]*)")
LUA_REQUIRE_RE = re.compile(r"""\brequire\s*\(?\s*['"]([^'"]+)['"]""")
R_SOURCE_RE = re.compile(r"""\bsource\s*\(\s*['"]([^'"]+)['"]""")
PERL_USE_RE = re.compile(r"^\s*(?:use|require)\s+([\w:]+)")


@dataclass
class FileInfo:
    path: str
    module: str
    language: str
    loc: int
    code: int
    comment: int
    blank: int
    text: str


@dataclass
class ScanResult:
    files: list
    modules: list
    edges: list
    cycles: list
    cycle_paths: list
    hotspots: list
    removal_candidates: list
    decoupling_candidates: list
    duplicates: object
    totals: dict
    languages: list
    # (file path, target module, count) for site generation; not rendered.
    file_edges: list = field(default_factory=list)
    entry_points: object = None


def fmt(n):
    return f"{n:,}"


def pct(x):
    return f"{x * 100:.1f}%"


def display_root(root):
    if os.path.isabs(root):
        return os.path.basename(os.path.normpath(root)) or "."
    norm = root.replace("\\", "/").rstrip("/")
    if norm in (".", ""):
        return "."
    return norm


def module_for(rel_path, depth):
    """Group a repo-relative path into a module name (see module docstring)."""
    depth = max(1, depth)
    parts = rel_path.split("/")
    dirs = parts[:-1]
    if dirs and dirs[0] in SOURCE_ROOTS and len(dirs) > 1:
        base = dirs[1:]
        prefix = dirs[0] + "/"
    else:
        base = dirs
        prefix = ""
    if len(base) >= depth:
        return prefix + "/".join(base[:depth])
    return prefix + "/".join(base) or "(root)"


def _line_has_code(line, line_prefixes, block, in_block):
    """Return (has_code, new_in_block) for one physical line.

    Scans the line left to right so that several block comments on one line,
    a block comment that opens and closes on the same line, and a block
    comment that opens after code are all classified correctly. A line is
    code when at least one non-whitespace character sits outside a comment.
    """
    start_tok, end_tok = block if block else (None, None)
    i = 0
    n = len(line)
    has_code = False
    while i < n:
        if in_block:
            idx = line.find(end_tok, i)
            if idx == -1:
                return has_code, True
            i = idx + len(end_tok)
            in_block = False
            continue
        # PHP 8 attributes (``#[Route(...)]``) start with ``#`` but are code.
        if line.startswith("#[", i):
            has_code = True
            i += 2
            continue
        if line_prefixes and line.startswith(line_prefixes, i):
            break
        if start_tok and line.startswith(start_tok, i):
            idx = line.find(end_tok, i + len(start_tok))
            if idx == -1:
                in_block = True
                break
            i = idx + len(end_tok)
            continue
        if not line[i].isspace():
            has_code = True
        i += 1
    return has_code, in_block


def classify_line_states(text, line_prefixes, block):
    """Return a list of 'code'/'comment'/'blank' per physical line."""
    lines = text.split("\n")
    if lines and lines[-1] == "":
        lines.pop()
    states = []
    in_block = False
    for raw in lines:
        if not raw.strip():
            states.append("blank")
            continue
        has_code, in_block = _line_has_code(raw, line_prefixes, block, in_block)
        states.append("code" if has_code else "comment")
    return states


def classify_lines(text, line_prefixes, block):
    """Return (code, comment, blank) for a file's physical lines."""
    states = classify_line_states(text, line_prefixes, block)
    return states.count("code"), states.count("comment"), states.count("blank")


def read_text(abs_path):
    try:
        with open(abs_path, "rb") as fh:
            data = fh.read(MAX_FILE_BYTES + 1)
    except OSError:
        return None
    if len(data) > MAX_FILE_BYTES:
        return None
    if b"\x00" in data[:8192]:
        return None
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        text = data.decode("utf-8", errors="replace")
    return text.replace("\r\n", "\n").replace("\r", "\n")


def _excluded(name, rel_dir, patterns):
    rel = (rel_dir + "/" + name) if rel_dir else name
    for pat in patterns:
        if fnmatch.fnmatchcase(name, pat) or fnmatch.fnmatchcase(rel, pat):
            return True
    return False


def discover_files(root, excludes):
    files = []
    for dirpath, dirnames, filenames in os.walk(root):
        rel_dir = os.path.relpath(dirpath, root).replace("\\", "/")
        if rel_dir == ".":
            rel_dir = ""
        dirnames[:] = sorted(
            d for d in dirnames if not _excluded(d, rel_dir, excludes)
        )
        for fn in sorted(filenames):
            if _excluded(fn, rel_dir, excludes):
                continue
            ext = posixpath.splitext(fn)[1].lower()
            if ext not in EXT_LANGUAGE:
                continue
            rel = (rel_dir + "/" + fn) if rel_dir else fn
            files.append(rel)
    return sorted(files)

def _first_name(names):
    s = names.strip().strip("()")
    if not s:
        return ""
    first = s.split(",")[0].strip()
    return first.split(" as ")[0].strip()


PY_PROJECT_MARKERS = frozenset({"pyproject.toml", "setup.py", "setup.cfg", "manage.py"})


def _py_project_roots(files):
    """Directories that hold a Python project (imports resolve relative to them)."""
    return sorted(
        {posixpath.dirname(f.path) for f in files
         if posixpath.basename(f.path) in PY_PROJECT_MARKERS} - {""},
        key=len, reverse=True)


def build_py_index(files):
    idx = {}
    roots = _py_project_roots(files)
    pending = []
    for f in files:
        if not f.path.endswith(".py"):
            continue
        parts = f.path[:-3].split("/")
        if parts and parts[-1] == "__init__":
            parts = parts[:-1]
        if not parts:
            continue
        idx.setdefault(".".join(parts), f.module)
        if parts[0] in SOURCE_ROOTS and len(parts) > 1:
            idx.setdefault(".".join(parts[1:]), f.module)
        # Sub-projects (monorepo): `from app.x import y` inside api/ means api/app/x.
        root = next((r for r in roots if f.path.startswith(r + "/")), None)
        if root:
            rel = parts[len(root.split("/")):]
            if rel:
                pending.append((rel, f.module))
                if rel[0] in SOURCE_ROOTS and len(rel) > 1:
                    pending.append((rel[1:], f.module))
    # Repo-root dotted names win; project-relative names only fill gaps.
    for rel, module in pending:
        idx.setdefault(".".join(rel), module)
    return idx


def resolve_dotted(dotted, idx):
    parts = dotted.split(".")
    for i in range(len(parts), 0, -1):
        cand = ".".join(parts[:i])
        if cand in idx:
            return idx[cand]
    return None


def _package_root(path):
    """Top-level package directory of a file (``src/cs`` for ``src/cs/x.cs``).

    The filename is never part of the result: ``src/Program.cs`` belongs to
    ``src``, not to a module named after the file.
    """
    dirs = path.split("/")[:-1]
    if not dirs:
        return ""
    if dirs[0] in SOURCE_ROOTS and len(dirs) >= 2:
        return dirs[0] + "/" + dirs[1]
    return dirs[0]


def match_module_by_suffix(path, module_set, prefer=None):
    """Map a package/namespace path to a module.

    Import paths and module names rarely line up exactly. Within the
    importer's own package root (``prefer``) every contiguous subpath is
    tried, longest first, and among equal lengths the later (more specific)
    subpath wins. That resolves a C# namespace root, an Elixir file name, or
    a PHP symbol suffix without a per-language rule, while a leading segment
    such as ``Acme`` cannot beat the trailing ``Util`` that names the real
    directory. The fallback over all modules is more conservative: full path
    first, then dropping trailing segments, then dropping leading segments,
    so a common segment such as ``util`` cannot bind to an unrelated package.
    """
    parts = path.split("/")

    def find(cand, pool):
        if cand in pool:
            return cand
        for mod in sorted(pool):
            if mod == cand or mod.endswith("/" + cand):
                return mod
        return None

    if prefer:
        pool = {
            m for m in module_set
            if m == prefer or m.startswith(prefer + "/")
        }
        candidates = []
        for i in range(len(parts)):
            for j in range(len(parts), i, -1):
                candidates.append((i, "/".join(parts[i:j])))
        candidates.sort(key=lambda c: (-len(c[1]), -c[0], c[1]))
        for _, cand in candidates:
            hit = find(cand, pool)
            if hit:
                return hit

    hit = find(path, module_set)
    if hit:
        return hit
    for j in range(len(parts) - 1, 0, -1):
        hit = find("/".join(parts[:j]), module_set)
        if hit:
            return hit
    for i in range(1, len(parts)):
        hit = find("/".join(parts[i:]), module_set)
        if hit:
            return hit
    return None


def resolve_path_prefix(path, module_set):
    parts = path.split("/")
    for i in range(len(parts), 0, -1):
        cand = "/".join(parts[:i])
        if cand in module_set:
            return cand
    return None


def _js_candidates(base):
    out = [base]
    for ext in JS_EXTS:
        out.append(base + ext)
    for ext in JS_EXTS:
        out.append(base + "/index" + ext)
    return out


def _join_paren_continuations(text):
    """Join lines inside a ``from ... import (`` block onto one line."""
    lines = text.split("\n")
    out = []
    i = 0
    while i < len(lines):
        line = lines[i]
        if re.match(r"^\s*from\s+\S+\s+import\s*\(", line):
            buf = line
            depth = line.count("(") - line.count(")")
            i += 1
            while i < len(lines) and depth > 0:
                buf += " " + lines[i].strip()
                depth += lines[i].count("(") - lines[i].count(")")
                i += 1
            out.append(buf)
        else:
            out.append(line)
            i += 1
    return "\n".join(out)


def python_imports(f, ctx):
    out = []
    py_index = ctx.py_index
    pkg = f.path[:-3].split("/")[:-1]
    for line in _join_paren_continuations(f.text).split("\n"):
        m = PY_FROM_RE.match(line)
        if m:
            dots, mod, names = m.group(1), m.group(2), m.group(3)
            if dots:
                level = len(dots)
                if level - 1 > len(pkg):
                    base = []
                elif level > 1:
                    base = pkg[: len(pkg) - (level - 1)]
                else:
                    base = list(pkg)
                if mod:
                    base = base + mod.split(".")
                dotted = ".".join(base)
                target = resolve_dotted(dotted, py_index) if dotted else None
                if target is None and names:
                    first = _first_name(names)
                    if first:
                        candidate = (dotted + "." + first) if dotted else first
                        target = resolve_dotted(candidate, py_index)
            else:
                target = resolve_dotted(mod, py_index)
                if target is None and names:
                    first = _first_name(names)
                    if first:
                        target = resolve_dotted(mod + "." + first, py_index)
            if target:
                out.append(target)
            continue
        m = PY_IMPORT_RE.match(line)
        if m:
            for item in m.group(1).split(","):
                name = item.strip().split(" as ")[0].strip()
                if not name:
                    continue
                target = resolve_dotted(name, py_index)
                if target:
                    out.append(target)
    return out


@dataclass
class ImportContext:
    """Everything an import parser needs to map a specifier to a module."""

    py_index: dict
    module_set: set
    file_set: set
    module_of: dict
    aliases: list
    rust_roots: set


def _strip_jsonc(text):
    """Strip // and /* */ comments and trailing commas from JSONC."""
    out = []
    i = 0
    n = len(text)
    in_str = False
    while i < n:
        c = text[i]
        if in_str:
            out.append(c)
            if c == "\\" and i + 1 < n:
                out.append(text[i + 1])
                i += 2
                continue
            if c == '"':
                in_str = False
            i += 1
            continue
        if c == '"':
            in_str = True
            out.append(c)
            i += 1
            continue
        if c == "/" and i + 1 < n and text[i + 1] == "/":
            j = text.find("\n", i)
            if j == -1:
                break
            i = j
            continue
        if c == "/" and i + 1 < n and text[i + 1] == "*":
            j = text.find("*/", i + 2)
            if j == -1:
                break
            i = j + 2
            continue
        out.append(c)
        i += 1
    return re.sub(r",(\s*[}\]])", r"\1", "".join(out))


def load_js_aliases(files):
    """Read ``baseUrl``/``paths`` from tsconfig.json and jsconfig.json."""
    aliases = []
    for f in files:
        if posixpath.basename(f.path) not in ("tsconfig.json", "jsconfig.json"):
            continue
        try:
            data = json.loads(_strip_jsonc(f.text))
        except (ValueError, TypeError):
            continue
        if not isinstance(data, dict):
            continue
        opts = data.get("compilerOptions")
        if not isinstance(opts, dict):
            continue
        d = posixpath.dirname(f.path)
        base_url = opts.get("baseUrl")
        if isinstance(base_url, str):
            base_dir = posixpath.normpath(
                posixpath.join(d, base_url) if d else base_url
            )
        else:
            base_dir = d
        paths = opts.get("paths")
        if not isinstance(paths, dict):
            continue
        for key in sorted(paths):
            targets = paths[key]
            if not isinstance(targets, list):
                continue
            resolved = []
            for t in targets:
                if not isinstance(t, str):
                    continue
                p = posixpath.normpath(
                    posixpath.join(base_dir, t) if base_dir else t
                )
                resolved.append(p)
            if resolved:
                aliases.append((key, resolved))
    aliases.sort(key=lambda kv: (-len(kv[0]), kv[0]))
    return aliases


def _apply_alias(spec, aliases):
    for pattern, targets in aliases:
        if pattern.endswith("*"):
            prefix = pattern[:-1]
            if spec.startswith(prefix):
                rest = spec[len(prefix):]
                return [
                    (t[:-1] + rest) if t.endswith("*") else (t + "/" + rest)
                    for t in targets
                ]
        elif spec == pattern:
            return list(targets)
    return []


def _first_file_module(base, ctx):
    for cand in _js_candidates(base):
        if cand in ctx.file_set:
            return ctx.module_of[cand]
    return None


def _resolve_relative(spec, importer, ctx, exts):
    base = posixpath.normpath(
        posixpath.join(posixpath.dirname(importer), spec)
    )
    if base.startswith("../") or base == "..":
        return None
    cands = [base]
    for ext in exts:
        cands.append(base + ext)
    for ext in exts:
        cands.append(base + "/index" + ext)
    for cand in cands:
        if cand in ctx.file_set:
            return ctx.module_of[cand]
    return None


def resolve_js_spec(spec, importer, ctx):
    if spec.startswith(".") or spec.startswith("/"):
        base = posixpath.normpath(
            posixpath.join(posixpath.dirname(importer), spec)
        )
        if base.startswith("../") or base == "..":
            return None
        return _first_file_module(base, ctx)
    for base in _apply_alias(spec, ctx.aliases):
        target = _first_file_module(base, ctx)
        if target:
            return target
    # SvelteKit and common bundler conventions.
    for prefix, root in (("$lib/", "src/lib/"), ("@/", "src/"), ("~/", "src/")):
        if spec.startswith(prefix):
            target = _first_file_module(root + spec[len(prefix):], ctx)
            if target:
                return target
    if spec in ctx.module_set:
        return spec
    target = _first_file_module(spec, ctx)
    if target:
        return target
    return match_module_by_suffix(
        spec, ctx.module_set, prefer=_package_root(importer)
    )


def _strip_js_comments(text):
    """Blank out JS/TS comments while preserving strings and line structure.

    A regex over raw text would match an import inside a block comment or
    after a trailing ``//``. This scanner tracks single, double and template
    quotes, so ``"http://x"`` survives, and replaces comment characters with
    spaces (newlines kept) so line numbers and the regexes stay valid.
    """
    out = []
    i = 0
    n = len(text)
    quote = None
    while i < n:
        ch = text[i]
        if quote:
            out.append(ch)
            if ch == "\\" and i + 1 < n:
                out.append(text[i + 1])
                i += 2
                continue
            if ch == quote:
                quote = None
            elif ch == "\n" and quote != "`":
                # A single/double-quoted string cannot span a newline; this
                # keeps an apostrophe in Svelte/Vue markup from swallowing
                # the rest of the file.
                quote = None
            i += 1
            continue
        if ch in "'\"`":
            quote = ch
            out.append(ch)
            i += 1
            continue
        if ch == "/" and i + 1 < n and text[i + 1] == "/":
            j = text.find("\n", i)
            if j == -1:
                j = n
            out.append(" " * (j - i))
            i = j
            continue
        if ch == "/" and i + 1 < n and text[i + 1] == "*":
            j = text.find("*/", i + 2)
            j = n if j == -1 else j + 2
            out.append("".join("\n" if c == "\n" else " " for c in text[i:j]))
            i = j
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def js_imports(f, ctx):
    out = []
    specs = []
    for line in _strip_js_comments(f.text).split("\n"):
        for rx in (JS_FROM_RE, JS_REQUIRE_RE, JS_RESOLVE_RE, JS_DYNAMIC_RE,
                   JS_SIDE_RE):
            specs.extend(rx.findall(line))
    for spec in specs:
        target = resolve_js_spec(spec, f.path, ctx)
        if target:
            out.append(target)
    return out


def go_imports(f, ctx):
    out = []
    in_block = False
    for line in f.text.split("\n"):
        s = line.strip()
        if in_block:
            if s.startswith(")"):
                in_block = False
                continue
            m = GO_ITEM_RE.match(s)
            if m:
                target = match_module_by_suffix(
                    m.group(1), ctx.module_set, prefer=_package_root(f.path)
                )
                if target:
                    out.append(target)
            continue
        if GO_BLOCK_RE.match(s):
            in_block = True
            continue
        m = GO_SINGLE_RE.match(line)
        if m:
            target = match_module_by_suffix(
                m.group(1), ctx.module_set, prefer=_package_root(f.path)
            )
            if target:
                out.append(target)
    return out


def _rust_root_for(path, roots):
    best = None
    for root in roots:
        if root == "" or path == root or path.startswith(root + "/"):
            if best is None or len(root) > len(best):
                best = root
    return best


def rust_candidates(expr, f, rust_roots):
    expr = re.sub(r"\s+as\s+\w+", "", expr).strip()
    if "{" in expr:
        prefix, _, group = expr.partition("{")
        prefix = prefix.rstrip(": ")
        group = group.split("}", 1)[0]
        out = []
        for item in group.split(","):
            item = item.strip()
            if not item:
                continue
            out.extend(rust_candidates(prefix + "::" + item, f, rust_roots))
        return out
    segs = [s for s in expr.split("::") if s]
    if not segs:
        return []
    head, rest = segs[0], segs[1:]
    file_dir = posixpath.dirname(f.path)
    if head == "crate":
        root = _rust_root_for(f.path, rust_roots)
        base = root if root is not None else file_dir
        joined = "/".join(([base] if base else []) + rest)
        return [joined] if joined else []
    if head == "super":
        parent = posixpath.dirname(file_dir)
        joined = "/".join(([parent] if parent else []) + rest)
        return [joined] if joined else []
    if head == "self":
        joined = "/".join(([file_dir] if file_dir else []) + rest)
        return [joined] if joined else []
    return ["/".join(segs), "src/" + "/".join(segs)]


def rust_imports(f, ctx):
    out = []
    for line in f.text.split("\n"):
        m = RUST_USE_RE.match(line)
        if not m:
            continue
        for cand in rust_candidates(m.group(1), f, ctx.rust_roots):
            target = resolve_path_prefix(cand, ctx.module_set)
            if target:
                out.append(target)
    return list(dict.fromkeys(out))


def jvm_imports(f, ctx):
    out = []
    for line in f.text.split("\n"):
        m = JVM_IMPORT_RE.match(line)
        if not m:
            continue
        parts = m.group(1).split(".")
        pkg = "/".join(parts[:-1]) if len(parts) > 1 else parts[0]
        target = match_module_by_suffix(
            pkg, ctx.module_set, prefer=_package_root(f.path)
        )
        if target:
            out.append(target)
    return out


def cs_imports(f, ctx):
    out = []
    for line in f.text.split("\n"):
        m = CS_USING_RE.match(line)
        if not m:
            continue
        pkg = m.group(1).replace(".", "/")
        target = match_module_by_suffix(
            pkg, ctx.module_set, prefer=_package_root(f.path)
        )
        if target:
            out.append(target)
    return out


def c_imports(f, ctx):
    out = []
    for line in f.text.split("\n"):
        m = C_INCLUDE_RE.match(line)
        if not m:
            continue
        spec = m.group(1)
        target = _resolve_relative(spec, f.path, ctx, C_EXTS)
        if target is None:
            target = match_module_by_suffix(
                spec, ctx.module_set, prefer=_package_root(f.path)
            )
        if target:
            out.append(target)
    return out


def ruby_imports(f, ctx):
    out = []
    for line in f.text.split("\n"):
        m = RUBY_REQ_RE.match(line)
        if not m:
            continue
        kind, spec = m.group(1), m.group(2)
        target = _resolve_relative(spec, f.path, ctx, (".rb",))
        if target is None and kind != "require_relative" and not spec.startswith("."):
            target = match_module_by_suffix(
                spec, ctx.module_set, prefer=_package_root(f.path)
            )
        if target:
            out.append(target)
    return out


def php_imports(f, ctx):
    out = []
    for line in f.text.split("\n"):
        m = PHP_REQ_RE.match(line)
        if m:
            target = _resolve_relative(m.group(1), f.path, ctx, (".php",))
            if target:
                out.append(target)
            continue
        m = PHP_USE_RE.match(line)
        if m:
            pkg = m.group(1).replace("\\", "/")
            target = match_module_by_suffix(
                pkg, ctx.module_set, prefer=_package_root(f.path)
            )
            if target:
                out.append(target)
    return out


def shell_imports(f, ctx):
    out = []
    for line in f.text.split("\n"):
        m = SHELL_SOURCE_RE.match(line)
        if not m:
            continue
        spec = m.group(1)
        if "$" in spec:
            continue
        target = _resolve_relative(spec, f.path, ctx, SHELL_EXTS)
        if target:
            out.append(target)
    return out


def swift_imports(f, ctx):
    out = []
    for line in f.text.split("\n"):
        m = SWIFT_IMPORT_RE.match(line)
        if not m:
            continue
        target = match_module_by_suffix(
            m.group(1).replace(".", "/"), ctx.module_set,
            prefer=_package_root(f.path),
        )
        if target:
            out.append(target)
    return out


def dart_imports(f, ctx):
    out = []
    for line in f.text.split("\n"):
        m = DART_IMPORT_RE.match(line)
        if not m:
            continue
        spec = m.group(1)
        if spec.startswith("dart:"):
            continue
        if spec.startswith("package:"):
            rest = spec[len("package:"):]
            _, _, rel = rest.partition("/")
            rel = rel.rsplit(".", 1)[0]
            d = posixpath.dirname(rel)
            target = (
                match_module_by_suffix(
                    d, ctx.module_set, prefer=_package_root(f.path)
                )
                if d else None
            )
            if target is None:
                target = match_module_by_suffix(
                    rest, ctx.module_set, prefer=_package_root(f.path)
                )
        else:
            target = _resolve_relative(spec, f.path, ctx, (".dart",))
        if target:
            out.append(target)
    return out


def _snake(name):
    s = re.sub(r"(?<=[a-z0-9])([A-Z])", r"_\1", name)
    s = re.sub(r"(?<=[A-Z])([A-Z][a-z])", r"_\1", s)
    return s.lower()


def elixir_imports(f, ctx):
    out = []
    for line in f.text.split("\n"):
        m = ELIXIR_RE.match(line)
        if not m:
            continue
        segs = [_snake(s) for s in m.group(1).split(".")]
        target = match_module_by_suffix(
            "/".join(segs), ctx.module_set, prefer=_package_root(f.path)
        )
        if target:
            out.append(target)
    return out


def lua_imports(f, ctx):
    out = []
    for line in f.text.split("\n"):
        if line.lstrip().startswith("--"):
            continue
        m = LUA_REQUIRE_RE.search(line)
        if not m:
            continue
        spec = m.group(1).replace(".", "/")
        target = _resolve_relative(spec, f.path, ctx, (".lua",))
        if target is None:
            target = match_module_by_suffix(
                spec, ctx.module_set, prefer=_package_root(f.path)
            )
        if target:
            out.append(target)
    return out


def r_imports(f, ctx):
    out = []
    for line in f.text.split("\n"):
        if line.lstrip().startswith("#"):
            continue
        m = R_SOURCE_RE.search(line)
        if not m:
            continue
        target = _resolve_relative(m.group(1), f.path, ctx, (".R", ".r"))
        if target:
            out.append(target)
    return out


def perl_imports(f, ctx):
    out = []
    for line in f.text.split("\n"):
        m = PERL_USE_RE.match(line)
        if not m:
            continue
        target = match_module_by_suffix(
            m.group(1).replace("::", "/"), ctx.module_set,
            prefer=_package_root(f.path),
        )
        if target:
            out.append(target)
    return out


PARSERS = {
    "python": python_imports,
    "js": js_imports,
    "go": go_imports,
    "rust": rust_imports,
    "jvm": jvm_imports,
    "cs": cs_imports,
    "c": c_imports,
    "ruby": ruby_imports,
    "php": php_imports,
    "shell": shell_imports,
    "swift": swift_imports,
    "dart": dart_imports,
    "elixir": elixir_imports,
    "lua": lua_imports,
    "r": r_imports,
    "perl": perl_imports,
}


def imports_for(f, ctx):
    ext = posixpath.splitext(f.path)[1].lower()
    parser = PARSERS.get(PARSER_BY_EXT.get(ext))
    if parser is None:
        return []
    return parser(f, ctx)


def stem_variants(path):
    base = posixpath.basename(path)
    stem = base.rsplit(".", 1)[0]
    out = {stem}
    # Compound extensions (foo.service.ts, foo.component.ts): the import
    # specifier contains the first segment as an identifier, so index it too.
    first = stem.split(".", 1)[0]
    if first:
        out.add(first)
    if "-" in stem:
        out.add(stem.replace("-", "_"))
        out.add(stem.replace("-", ""))
    return out


def _package_json_entries(f, file_set):
    out = set()
    try:
        data = json.loads(f.text)
    except (ValueError, TypeError):
        return out
    if not isinstance(data, dict):
        return out
    d = posixpath.dirname(f.path)
    vals = []
    for key in ("main", "module", "types", "typings"):
        v = data.get(key)
        if isinstance(v, str):
            vals.append(v)
    binv = data.get("bin")
    if isinstance(binv, str):
        vals.append(binv)
    elif isinstance(binv, dict):
        vals.extend(v for v in binv.values() if isinstance(v, str))
    for v in vals:
        p = posixpath.normpath(posixpath.join(d, v)) if d else posixpath.normpath(v)
        if p in file_set:
            out.add(p)
            continue
        for cand in _js_candidates(p):
            if cand in file_set:
                out.add(cand)
                break
    return out


def _pyproject_entries(f, file_set):
    out = set()
    in_section = False
    for line in f.text.split("\n"):
        s = line.strip()
        if s.startswith("[") and s.endswith("]"):
            in_section = s in ("[project.scripts]", "[tool.poetry.scripts]")
            continue
        if not in_section or "=" not in s:
            continue
        _, _, val = s.partition("=")
        val = val.strip().strip('"').strip("'")
        mod = val.split(":")[0].strip()
        if not mod:
            continue
        path = mod.replace(".", "/")
        for cand in (path + ".py", path + "/__init__.py",
                     "src/" + path + ".py", "src/" + path + "/__init__.py"):
            if cand in file_set:
                out.add(cand)
                break
    return out


def _cargo_entries(f, file_set):
    out = set()
    in_bin = False
    for line in f.text.split("\n"):
        s = line.strip()
        if s.startswith("[["):
            in_bin = s == "[[bin]]"
            continue
        if not in_bin or "=" not in s:
            continue
        key, _, val = s.partition("=")
        if key.strip() != "path":
            continue
        val = val.strip().strip('"').strip("'")
        p = posixpath.normpath(val)
        if p in file_set:
            out.add(p)
    return out


def collect_entry_points(files):
    file_set = {f.path for f in files}
    entries = set()
    for f in files:
        if posixpath.basename(f.path) in ENTRY_BASENAMES:
            entries.add(f.path)
    for f in files:
        base = posixpath.basename(f.path)
        if base == "package.json":
            entries |= _package_json_entries(f, file_set)
        elif base == "pyproject.toml":
            entries |= _pyproject_entries(f, file_set)
        elif base == "Cargo.toml":
            entries |= _cargo_entries(f, file_set)
    return entries


def tarjan_scc(nodes, adj):
    index = {}
    low = {}
    on_stack = set()
    stack = []
    result = []
    counter = [0]
    for start in nodes:
        if start in index:
            continue
        work = [(start, 0)]
        while work:
            v, pi = work[-1]
            if pi == 0:
                index[v] = low[v] = counter[0]
                counter[0] += 1
                stack.append(v)
                on_stack.add(v)
            recurse = False
            neighbors = adj.get(v, [])
            for i in range(pi, len(neighbors)):
                w = neighbors[i]
                if w not in index:
                    work[-1] = (v, i + 1)
                    work.append((w, 0))
                    recurse = True
                    break
                if w in on_stack:
                    low[v] = min(low[v], index[w])
            if recurse:
                continue
            if low[v] == index[v]:
                comp = []
                while True:
                    w = stack.pop()
                    on_stack.discard(w)
                    comp.append(w)
                    if w == v:
                        break
                result.append(sorted(comp))
            work.pop()
            if work:
                parent = work[-1][0]
                low[parent] = min(low[parent], low[v])
    return result


def build_adj(edges):
    adj = defaultdict(list)
    for e in edges:
        adj[e["from"]].append(e["to"])
    for k in adj:
        adj[k].sort()
    return adj


def compute_cycles(module_set, adj):
    comps = tarjan_scc(sorted(module_set), adj)
    cycles = [c for c in comps if len(c) > 1]
    cycles.sort()
    return cycles


def cycle_path(comp, adj):
    """Return a real cycle path through ``comp``, starting and ending at comp[0].

    The SCC is strongly connected, so a path from the first module back to
    itself exists. BFS finds the shortest one; the result is a sequence of
    modules where every consecutive pair is an actual edge.
    """
    start = comp[0]
    members = set(comp)
    prev = {start: None}
    queue = [start]
    head = 0
    while head < len(queue):
        v = queue[head]
        head += 1
        for w in adj.get(v, []):
            if w not in members:
                continue
            if w == start:
                path = [v]
                while path[-1] != start:
                    path.append(prev[path[-1]])
                path.reverse()
                return path + [start]
            if w not in prev:
                prev[w] = v
                queue.append(w)
    return None


def compute_removal(files, entry_points):
    code_files = [f for f in files if f.language in CODE_LANGUAGES]
    interest = set()
    variants = {}
    for f in code_files:
        vs = stem_variants(f.path)
        variants[f.path] = vs
        interest |= vs
    index = defaultdict(set)
    for f in files:
        for ident in set(IDENT_RE.findall(f.text)) & interest:
            bucket = index[ident]
            if len(bucket) < 2:
                bucket.add(f.path)
    out = []
    for f in code_files:
        if f.path in entry_points:
            continue
        if posixpath.basename(f.path) in NON_REMOVABLE_BASENAMES:
            continue
        if f.path.endswith(".d.ts"):
            continue
        referenced = any(index.get(v, set()) - {f.path} for v in variants[f.path])
        if not referenced:
            out.append({
                "path": f.path,
                "module": f.module,
                "reason": "basename not referenced elsewhere",
            })
    out.sort(key=lambda r: r["path"])
    return out


def compute_decoupling(modules, cycle_paths):
    out = []
    for path in cycle_paths:
        out.append({
            "module": path[0],
            "signal": "cycle",
            "evidence": " -> ".join(path),
        })
    for m in modules:
        if m["fan_in"] >= FAN_IN_THRESHOLD:
            out.append({
                "module": m["name"],
                "signal": "high fan-in",
                "evidence": f"{m['fan_in']} modules import it",
            })
        if m["fan_out"] >= FAN_OUT_THRESHOLD:
            out.append({
                "module": m["name"],
                "signal": "high fan-out",
                "evidence": f"imports {m['fan_out']} modules",
            })
        if m["loc"] >= MODULE_LOC_THRESHOLD:
            out.append({
                "module": m["name"],
                "signal": "large module",
                "evidence": f"{fmt(m['loc'])} LOC across {m['files']} files",
            })
    out.sort(key=lambda d: (d["module"], d["signal"]))
    return out


def _pair_union_lines(a, b, windows, filtered):
    per_file = {a: set(), b: set()}
    for locs in windows.values():
        files_here = {p for p, _ in locs}
        if a not in files_here or b not in files_here:
            continue
        for p, i in locs:
            if p in per_file:
                _, orig = filtered[p]
                per_file[p].update(orig[i:i + DUPE_WINDOW])
    return len(per_file[a]) + len(per_file[b])


def compute_duplicates(files):
    filtered = {}
    for f in files:
        ext = posixpath.splitext(f.path)[1].lower()
        prefixes, block = COMMENT_CONFIG.get(ext, ((), None))
        states = classify_line_states(f.text, prefixes, block)
        norm = []
        orig = []
        for i, raw in enumerate(f.text.split("\n")):
            if i >= len(states) or states[i] != "code":
                continue
            s = " ".join(raw.split())
            if not s:
                continue
            norm.append(s)
            orig.append(i)
        filtered[f.path] = (norm, orig)
    windows = defaultdict(list)
    for path, (norm, _) in filtered.items():
        for i in range(len(norm) - DUPE_WINDOW + 1):
            h = hashlib.sha1(
                "\n".join(norm[i:i + DUPE_WINDOW]).encode("utf-8")
            ).hexdigest()
            windows[h].append((path, i))
    covered = defaultdict(set)
    pair_counts = defaultdict(int)
    for locs in windows.values():
        paths = sorted({p for p, _ in locs})
        if len(paths) < DUPE_MIN_FILES:
            continue
        for p, i in locs:
            _, orig = filtered[p]
            covered[p].update(orig[i:i + DUPE_WINDOW])
        for ai in range(len(paths)):
            for bi in range(ai + 1, len(paths)):
                pair_counts[(paths[ai], paths[bi])] += 1
    total_code = sum(f.code for f in files)
    dup_lines = sum(len(s) for s in covered.values())
    ratio = (dup_lines / total_code) if total_code else 0.0
    ranked = sorted(pair_counts.items(), key=lambda kv: (-kv[1], kv[0]))
    pairs = []
    for (a, b), _ in ranked[:DUPE_PAIR_LIMIT]:
        pairs.append({
            "a": a,
            "b": b,
            "lines": _pair_union_lines(a, b, windows, filtered),
        })
    return {"ratio": round(ratio, 4), "pairs": pairs}


def build_modules(files, edges, entry_points, module_of):
    stats = {}
    for f in files:
        s = stats.setdefault(f.module, {
            "name": f.module, "files": 0, "loc": 0, "code": 0,
            "comment": 0, "blank": 0, "fan_in": 0, "fan_out": 0,
            "entry_points": [],
        })
        s["files"] += 1
        s["loc"] += f.loc
        s["code"] += f.code
        s["comment"] += f.comment
        s["blank"] += f.blank
    fan_in = defaultdict(set)
    fan_out = defaultdict(set)
    for e in edges:
        fan_out[e["from"]].add(e["to"])
        fan_in[e["to"]].add(e["from"])
    for name, s in stats.items():
        s["fan_in"] = len(fan_in.get(name, ()))
        s["fan_out"] = len(fan_out.get(name, ()))
    for path in sorted(entry_points):
        mod = module_of.get(path)
        if mod in stats:
            stats[mod]["entry_points"].append(path)
    for s in stats.values():
        s["entry_points"].sort()
    return [stats[k] for k in sorted(stats)]


def build_languages(files):
    agg = {}
    for f in files:
        s = agg.setdefault(f.language, {"name": f.language, "files": 0, "loc": 0})
        s["files"] += 1
        s["loc"] += f.loc
    total = sum(s["loc"] for s in agg.values())
    out = []
    for s in agg.values():
        share = (s["loc"] / total) if total else 0.0
        out.append({
            "name": s["name"],
            "files": s["files"],
            "loc": s["loc"],
            "share": round(share, 4),
        })
    out.sort(key=lambda x: (-x["loc"], x["name"]))
    return out


def _rust_roots(files):
    roots = set()
    for f in files:
        if posixpath.basename(f.path) in ("main.rs", "lib.rs"):
            roots.add(posixpath.dirname(f.path))
    return roots


def scan(root, excludes=None, depth=DEFAULT_MODULE_DEPTH,
         max_file_lines=DEFAULT_MAX_FILE_LINES, want_dupes=False):
    if excludes is None:
        excludes = DEFAULT_EXCLUDES
    depth = max(1, depth)
    paths = discover_files(root, excludes)
    files = []
    skipped = 0
    for rel in paths:
        text = read_text(os.path.join(root, *rel.split("/")))
        if text is None:
            skipped += 1
            continue
        ext = posixpath.splitext(rel)[1].lower()
        language = EXT_LANGUAGE.get(ext, "other")
        prefixes, block = COMMENT_CONFIG.get(ext, ((), None))
        code, comment, blank = classify_lines(text, prefixes, block)
        files.append(FileInfo(
            path=rel,
            module=module_for(rel, depth),
            language=language,
            loc=code + comment + blank,
            code=code,
            comment=comment,
            blank=blank,
            text=text,
        ))
    files.sort(key=lambda f: f.path)

    module_set = {f.module for f in files}
    file_set = {f.path for f in files}
    module_of = {f.path: f.module for f in files}
    py_index = build_py_index(files)
    ctx = ImportContext(
        py_index=py_index,
        module_set=module_set,
        file_set=file_set,
        module_of=module_of,
        aliases=load_js_aliases(files),
        rust_roots=_rust_roots(files),
    )

    edge_counts = defaultdict(int)
    file_edge_counts = defaultdict(int)
    for f in files:
        for target in imports_for(f, ctx):
            if target and target != f.module:
                edge_counts[(f.module, target)] += 1
                file_edge_counts[(f.path, target)] += 1
    edges = [
        {"from": a, "to": b, "count": c}
        for (a, b), c in sorted(edge_counts.items())
    ]

    entry_points = collect_entry_points(files)
    modules = build_modules(files, edges, entry_points, module_of)
    adj = build_adj(edges)
    cycles = compute_cycles(module_set, adj)
    cycle_paths = [p for p in (cycle_path(c, adj) for c in cycles) if p]
    hotspots = [
        {"path": f.path, "loc": f.loc, "module": f.module}
        for f in files if f.loc > max_file_lines
    ]
    hotspots.sort(key=lambda h: (-h["loc"], h["path"]))
    hotspots = hotspots[:HOTSPOT_LIMIT]
    removal = compute_removal(files, entry_points)
    decoupling = compute_decoupling(modules, cycle_paths)
    duplicates = compute_duplicates(files) if want_dupes else None

    totals = {
        "files": len(files),
        "loc": sum(f.loc for f in files),
        "code": sum(f.code for f in files),
        "comment": sum(f.comment for f in files),
        "blank": sum(f.blank for f in files),
        "modules": len(module_set),
        "skipped": skipped,
    }
    return ScanResult(
        files=files,
        modules=modules,
        edges=edges,
        cycles=cycles,
        cycle_paths=cycle_paths,
        hotspots=hotspots,
        removal_candidates=removal,
        decoupling_candidates=decoupling,
        duplicates=duplicates,
        totals=totals,
        languages=build_languages(files),
        file_edges=[
            (p, t, c) for (p, t), c in sorted(file_edge_counts.items())
        ],
        entry_points=entry_points,
    )

def _language_line(languages):
    if not languages:
        return "None."
    total = sum(l["loc"] for l in languages)
    if total == 0:
        return ", ".join(f"{l['name']} 0.0%" for l in languages[:6])
    top = languages[:6]
    rest = languages[6:]
    parts = [f"{l['name']} {pct(l['loc'] / total)}" for l in top]
    if rest:
        rest_loc = sum(l["loc"] for l in rest)
        label = "rest" if any(l["name"] == "other" for l in top) else "other"
        parts.append(f"{label} {pct(rest_loc / total)}")
    return ", ".join(parts)


def _label(name):
    return name.replace("\\", "\\\\").replace('"', "'").replace("|", "\\|")


def mermaid_ids(module_names):
    ids = {}
    used = set()
    for name in sorted(module_names):
        base = re.sub(r"[^A-Za-z0-9_]", "_", name)
        if not base or base[0].isdigit():
            base = "n_" + base
        cand = base
        n = 2
        while cand in used:
            cand = f"{base}_{n}"
            n += 1
        used.add(cand)
        ids[name] = cand
    return ids


def render_markdown(result, include_graph=True, include_dupes=False):
    out = [START_MARKER, "## Snapshot", ""]
    t = result.totals
    out.append(f"- Modules: {fmt(t['modules'])}")
    out.append(f"- Files: {fmt(t['files'])}")
    out.append(
        f"- LOC: {fmt(t['loc'])} (code {fmt(t['code'])} / "
        f"comment {fmt(t['comment'])} / blank {fmt(t['blank'])})"
    )
    out.append(f"- Languages: {_language_line(result.languages)}")
    if t.get("skipped"):
        out.append(
            f"- Skipped: {fmt(t['skipped'])} (binary or larger than 2 MB)"
        )
    if include_dupes and result.duplicates is not None:
        out.append(
            f"- Duplicate lines (8-line windows): "
            f"{pct(result.duplicates['ratio'])}"
        )
    out.append("")

    out.append("## Module inventory")
    out.append("")
    if result.modules:
        out.append("| Module | Files | LOC | Code | Fan-in | Fan-out | Entry points |")
        out.append("|---|---:|---:|---:|---:|---:|---|")
        for m in result.modules:
            eps = ", ".join(m["entry_points"])
            out.append(
                f"| {m['name']} | {fmt(m['files'])} | {fmt(m['loc'])} | "
                f"{fmt(m['code'])} | {m['fan_in']} | {m['fan_out']} | {eps} |"
            )
    else:
        out.append("None.")
    out.append("")

    if include_graph:
        out.append("## Dependency graph")
        out.append("")
        if result.modules:
            ids = mermaid_ids([m["name"] for m in result.modules])
            out.append("```mermaid")
            out.append("graph LR")
            for m in result.modules:
                name = m["name"]
                out.append(f'  {ids[name]}["{_label(name)}"]')
            for e in result.edges:
                a, b = e["from"], e["to"]
                out.append(f"  {ids[a]} --> {ids[b]}")
            out.append("```")
        else:
            out.append("None.")
        out.append("")

    out.append("## Cycles")
    out.append("")
    if result.cycle_paths:
        for path in result.cycle_paths:
            out.append("- " + " -> ".join(path))
    else:
        out.append("None.")
    out.append("")

    out.append("## Hotspots")
    out.append("")
    if result.hotspots:
        out.append("| File | LOC | Module |")
        out.append("|---|---:|---|")
        for h in result.hotspots:
            out.append(f"| {h['path']} | {fmt(h['loc'])} | {h['module']} |")
    else:
        out.append("None.")
    out.append("")

    out.append("## Removal candidates")
    out.append("")
    if result.removal_candidates:
        out.append(
            "> Heuristic only. Verify dynamic imports, reflection, route "
            "conventions, and stored entry points before deleting."
        )
        out.append("")
        out.append("| File | Module | Reason |")
        out.append("|---|---|---|")
        for r in result.removal_candidates:
            out.append(f"| {r['path']} | {r['module']} | {r['reason']} |")
    else:
        out.append("None.")
    out.append("")

    out.append("## Decoupling candidates")
    out.append("")
    if result.decoupling_candidates:
        out.append("| Module | Signal | Evidence |")
        out.append("|---|---|---|")
        for d in result.decoupling_candidates:
            out.append(f"| {d['module']} | {d['signal']} | {d['evidence']} |")
    else:
        out.append("None.")
    out.append("")

    if include_dupes and result.duplicates is not None:
        out.append("## Duplicate report")
        out.append("")
        out.append(
            f"- Duplicate lines: {pct(result.duplicates['ratio'])} "
            f"(8-line windows, min 2 files)"
        )
        if result.duplicates["pairs"]:
            out.append("- Top pairs:")
            for p in result.duplicates["pairs"]:
                out.append(
                    f"  - {p['a']} <-> {p['b']} "
                    f"({fmt(p['lines'])} lines)"
                )
        else:
            out.append("- Top pairs: None.")
        out.append("")

    while out and out[-1] == "":
        out.pop()
    out.append(END_MARKER)
    return "\n".join(out)


def to_json(result, root):
    return {
        "root": display_root(root),
        "totals": result.totals,
        "languages": result.languages,
        "modules": result.modules,
        "edges": result.edges,
        "cycles": result.cycles,
        "cycle_paths": result.cycle_paths,
        "hotspots": result.hotspots,
        "removal_candidates": result.removal_candidates,
        "decoupling_candidates": result.decoupling_candidates,
        "duplicates": (
            result.duplicates
            if result.duplicates is not None
            else {"ratio": 0.0, "pairs": []}
        ),
    }


def _normalize_newlines(text):
    return text.replace("\r\n", "\n").replace("\r", "\n")


def extract_blocks(text):
    """Return every marker-delimited block in ``text``, in order."""
    text = _normalize_newlines(text)
    blocks = []
    i = 0
    while True:
        start = text.find(START_MARKER, i)
        if start == -1:
            break
        end = text.find(END_MARKER, start)
        if end == -1:
            break
        blocks.append(text[start:end + len(END_MARKER)])
        i = end + len(END_MARKER)
    return blocks


def extract_block(text):
    blocks = extract_blocks(text)
    return blocks[0] if blocks else None


def _replace_all_blocks(text, block):
    """Replace every marker-delimited block in ``text`` with ``block``."""
    out = []
    i = 0
    while True:
        start = text.find(START_MARKER, i)
        if start == -1:
            out.append(text[i:])
            break
        end = text.find(END_MARKER, start)
        if end == -1:
            out.append(text[i:])
            break
        out.append(text[i:start])
        out.append(block)
        i = end + len(END_MARKER)
    return "".join(out)


def write_block(path, block):
    parent = os.path.dirname(os.path.abspath(path))
    if parent:
        try:
            os.makedirs(parent, exist_ok=True)
        except OSError as exc:
            print(f"error: cannot create {parent}: {exc}", file=sys.stderr)
            return 2
    if not os.path.exists(path):
        header = (
            "# Architecture Map\n\n"
            "> Generated by repo_map.py. Edit outside the markers; the "
            "block is regenerated.\n\n"
        )
        content = header + block + "\n"
    else:
        try:
            with open(path, "r", encoding="utf-8") as fh:
                text = _normalize_newlines(fh.read())
        except OSError as exc:
            print(f"error: cannot read {path}: {exc}", file=sys.stderr)
            return 2
        existing = extract_block(text)
        if existing is None:
            print(
                f"error: {path} has no {START_MARKER} / {END_MARKER} markers",
                file=sys.stderr,
            )
            return 2
        content = _replace_all_blocks(text, block)
        if not content.endswith("\n"):
            content += "\n"
    try:
        with open(path, "w", encoding="utf-8", newline="\n") as fh:
            fh.write(content)
    except OSError as exc:
        print(f"error: cannot write {path}: {exc}", file=sys.stderr)
        return 2
    return 0


def check_block(path, block):
    if not os.path.exists(path):
        print(f"error: {path} does not exist", file=sys.stderr)
        return 2
    try:
        with open(path, "r", encoding="utf-8") as fh:
            text = _normalize_newlines(fh.read())
    except OSError as exc:
        print(f"error: cannot read {path}: {exc}", file=sys.stderr)
        return 2
    blocks = extract_blocks(text)
    if not blocks:
        print(
            f"error: {path} has no {START_MARKER} / {END_MARKER} markers",
            file=sys.stderr,
        )
        return 2
    if all(existing == block for existing in blocks):
        print(f"repo-map: {path} is up to date")
        return 0
    print(f"repo-map: drift detected in {path}", file=sys.stderr)
    for index, existing in enumerate(blocks):
        if existing == block:
            continue
        if len(blocks) > 1:
            print(f"  block {index + 1} of {len(blocks)}:", file=sys.stderr)
        old_lines = existing.split("\n")
        new_lines = block.split("\n")
        for i in range(max(len(old_lines), len(new_lines))):
            old = old_lines[i] if i < len(old_lines) else "<missing>"
            new = new_lines[i] if i < len(new_lines) else "<missing>"
            if old != new:
                print(f"  first difference at line {i + 1}:", file=sys.stderr)
                print(f"    - {old}", file=sys.stderr)
                print(f"    + {new}", file=sys.stderr)
                break
        break
    return 1


def _target_exclude(root, path):
    """Return a repo-relative exclude pattern for an output/check target."""
    try:
        rel = os.path.relpath(os.path.abspath(path), os.path.abspath(root))
    except ValueError:
        return None
    rel = rel.replace("\\", "/")
    if rel == ".." or rel.startswith("../"):
        return None
    return rel


def _ensure_utf8_stdout():
    stream = sys.stdout
    if hasattr(stream, "reconfigure"):
        try:
            stream.reconfigure(encoding="utf-8")
        except (ValueError, OSError):
            pass


def build_parser():
    ap = argparse.ArgumentParser(
        prog="repo_map.py",
        description="Generate a deterministic repository architecture map.",
    )
    ap.add_argument("root", nargs="?", default=".")
    target = ap.add_mutually_exclusive_group()
    target.add_argument("--out", metavar="PATH")
    target.add_argument("--check", metavar="PATH")
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--module-depth", type=int, default=DEFAULT_MODULE_DEPTH)
    ap.add_argument("--exclude", action="append", default=[], metavar="GLOB")
    ap.add_argument("--max-file-lines", type=int, default=DEFAULT_MAX_FILE_LINES)
    ap.add_argument("--dupes", action="store_true")
    ap.add_argument("--no-graph", action="store_true")
    ap.add_argument("--version", action="version", version=f"repo_map {VERSION}")
    return ap


def _existing_has_dupes(path):
    """True when the existing block already carries a duplicate report."""
    try:
        with open(path, "r", encoding="utf-8") as fh:
            existing = extract_block(_normalize_newlines(fh.read()))
    except OSError:
        return False
    return bool(existing and "## Duplicate report" in existing)


def main(argv=None):
    _ensure_utf8_stdout()
    ap = build_parser()
    args = ap.parse_args(argv)
    if args.module_depth < 1:
        ap.error("--module-depth must be >= 1")
    if args.max_file_lines < 1:
        ap.error("--max-file-lines must be >= 1")
    if args.json and (args.out or args.check):
        ap.error("--json cannot be combined with --out or --check")
    if not os.path.isdir(args.root):
        print(f"error: not a directory: {args.root}", file=sys.stderr)
        return 2

    excludes = list(DEFAULT_EXCLUDES) + list(args.exclude)
    for target in (args.out, args.check):
        if target:
            rel = _target_exclude(args.root, target)
            if rel:
                excludes.append(rel)
    want_dupes = args.dupes
    if args.check and not want_dupes and _existing_has_dupes(args.check):
        want_dupes = True
    result = scan(
        args.root,
        excludes=excludes,
        depth=args.module_depth,
        max_file_lines=args.max_file_lines,
        want_dupes=want_dupes,
    )

    if args.json:
        print(json.dumps(to_json(result, args.root), indent=2))
        return 0

    block = render_markdown(
        result,
        include_graph=not args.no_graph,
        include_dupes=want_dupes,
    )
    if args.out:
        return write_block(args.out, block)
    if args.check:
        return check_block(args.check, block)
    sys.stdout.write(block + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())


