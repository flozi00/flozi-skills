#!/usr/bin/env python3
"""Tests for repo_map.py (stdlib unittest only)."""

import contextlib
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import repo_map  # noqa: E402


def write(root, rel, content):
    path = os.path.join(root, *rel.split("/"))
    parent = os.path.dirname(path)
    if parent:
        os.makedirs(parent, exist_ok=True)
    with open(path, "w", encoding="utf-8", newline="\n") as fh:
        fh.write(content)


def run_main(argv):
    out, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        try:
            rc = repo_map.main(argv)
        except SystemExit as exc:
            rc = exc.code if isinstance(exc.code, int) else 2
    return rc, out.getvalue(), err.getvalue()


class LocTests(unittest.TestCase):
    def test_line_comments_and_blanks(self):
        text = "# comment\n\nx = 1  # trailing\n\"\"\"doc\"\"\"\n"
        code, comment, blank = repo_map.classify_lines(text, ("#",), None)
        self.assertEqual((code, comment, blank), (2, 1, 1))

    def test_block_comments(self):
        text = "/* a\n b */\nx = 1\n"
        code, comment, blank = repo_map.classify_lines(
            text, ("//",), ("/*", "*/")
        )
        self.assertEqual((code, comment, blank), (1, 2, 0))

    def test_code_with_trailing_block_comment_is_code(self):
        text = "x = 1 /* note */\n"
        code, comment, blank = repo_map.classify_lines(
            text, ("//",), ("/*", "*/")
        )
        self.assertEqual((code, comment, blank), (1, 0, 0))

    def test_scan_loc_on_fixture(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/a/mod.py", "# c\n\nx = 1\n")
            result = repo_map.scan(tmp)
            f = result.files[0]
            self.assertEqual((f.code, f.comment, f.blank), (1, 1, 1))
            self.assertEqual(f.loc, 3)


class ModuleGroupingTests(unittest.TestCase):
    def test_source_root(self):
        self.assertEqual(repo_map.module_for("src/api/handlers.py", 2), "src/api")

    def test_source_root_shallow(self):
        self.assertEqual(repo_map.module_for("src/a.py", 2), "src")

    def test_plain_directory(self):
        self.assertEqual(repo_map.module_for("docs/guide.md", 2), "docs")

    def test_root_file(self):
        self.assertEqual(repo_map.module_for("README.md", 2), "(root)")

    def test_nested_package(self):
        self.assertEqual(
            repo_map.module_for("packages/foo/src/index.ts", 2),
            "packages/foo/src",
        )

    def test_lib_root(self):
        self.assertEqual(
            repo_map.module_for("lib/utils/strings.py", 2), "lib/utils"
        )


class EdgeTests(unittest.TestCase):
    def test_python_import_edge(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/api/handlers.py",
                  "from src.core.engine import run\n")
            write(tmp, "src/core/engine.py", "def run():\n    return 1\n")
            result = repo_map.scan(tmp)
            edges = {(e["from"], e["to"]) for e in result.edges}
            self.assertIn(("src/api", "src/core"), edges)

    def test_js_relative_import_edge(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/web/app.ts",
                  "import { x } from '../core/util';\n")
            write(tmp, "src/core/util.ts", "export const x = 1;\n")
            result = repo_map.scan(tmp)
            edges = {(e["from"], e["to"]) for e in result.edges}
            self.assertIn(("src/web", "src/core"), edges)

    def test_cycle_detection(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/a/x.py", "import src.b.y\n")
            write(tmp, "src/b/y.py", "import src.a.x\n")
            result = repo_map.scan(tmp)
            self.assertEqual(result.cycles, [["src/a", "src/b"]])


class DuplicateTests(unittest.TestCase):
    def test_duplicate_windows(self):
        block = "\n".join(f"line_{i} = {i}" for i in range(10)) + "\n"
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/a/one.py", block)
            write(tmp, "src/b/two.py", block)
            result = repo_map.scan(tmp, want_dupes=True)
            self.assertGreater(result.duplicates["ratio"], 0.0)
            self.assertTrue(result.duplicates["pairs"])
            self.assertEqual(result.duplicates["pairs"][0]["lines"], 20)


class CliTests(unittest.TestCase):
    def test_check_pass_and_fail(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/a/x.py", "x = 1\n")
            doc = os.path.join(tmp, "ARCH.md")
            rc, _, _ = run_main([tmp, "--out", doc])
            self.assertEqual(rc, 0)
            rc, _, _ = run_main([tmp, "--check", doc])
            self.assertEqual(rc, 0)
            write(tmp, "src/a/x.py", "x = 2\ny = 3\n")
            rc, _, err = run_main([tmp, "--check", doc])
            self.assertEqual(rc, 1)
            self.assertIn("drift", err)

    def test_out_preserves_manual_content(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/a/x.py", "x = 1\n")
            doc = os.path.join(tmp, "ARCH.md")
            with open(doc, "w", encoding="utf-8", newline="\n") as fh:
                fh.write(
                    "# Manual\n\nIntro text.\n\n"
                    "<!-- repo-map:start -->\nold\n<!-- repo-map:end -->\n\n"
                    "Footer text.\n"
                )
            rc, _, _ = run_main([tmp, "--out", doc])
            self.assertEqual(rc, 0)
            with open(doc, encoding="utf-8") as fh:
                text = fh.read()
            self.assertIn("Intro text.", text)
            self.assertIn("Footer text.", text)
            self.assertNotIn("old", text)
            self.assertIn("## Snapshot", text)

    def test_check_missing_markers_is_usage_error(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/a/x.py", "x = 1\n")
            doc = os.path.join(tmp, "ARCH.md")
            write(tmp, "ARCH.md", "no markers here\n")
            rc, _, _ = run_main([tmp, "--check", doc])
            self.assertEqual(rc, 2)

    def test_out_existing_without_markers_is_usage_error(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/a/x.py", "x = 1\n")
            doc = os.path.join(tmp, "ARCH.md")
            write(tmp, "ARCH.md", "no markers here\n")
            rc, _, _ = run_main([tmp, "--out", doc])
            self.assertEqual(rc, 2)

    def test_json_shape(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/a/x.py", "import os\n")
            rc, out, _ = run_main([tmp, "--json"])
            self.assertEqual(rc, 0)
            data = json.loads(out)
            for key in (
                "root", "totals", "languages", "modules", "edges", "cycles",
                "hotspots", "removal_candidates", "decoupling_candidates",
                "duplicates",
            ):
                self.assertIn(key, data)
            self.assertEqual(data["totals"]["files"], 1)
            self.assertEqual(data["totals"]["modules"], 1)
            self.assertIsInstance(data["duplicates"]["ratio"], float)

    def test_exclude_behavior(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "node_modules/pkg/x.py", "x = 1\n")
            write(tmp, "src/a/x.py", "x = 1\n")
            write(tmp, "src/a/gen.gen.py", "y = 2\n")
            result = repo_map.scan(tmp)
            paths = [f.path for f in result.files]
            self.assertNotIn("node_modules/pkg/x.py", paths)
            self.assertIn("src/a/x.py", paths)
            result = repo_map.scan(tmp, excludes=["*.gen.py"])
            paths = [f.path for f in result.files]
            self.assertNotIn("src/a/gen.gen.py", paths)


class MoreTests(unittest.TestCase):
    def test_deterministic_render(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/a/x.py", "import src.b.y\n")
            write(tmp, "src/b/y.py", "x = 1\n")
            first = repo_map.render_markdown(repo_map.scan(tmp))
            second = repo_map.render_markdown(repo_map.scan(tmp))
            self.assertEqual(first, second)

    def test_no_graph(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/a/x.py", "x = 1\n")
            rc, out, _ = run_main([tmp, "--no-graph"])
            self.assertEqual(rc, 0)
            self.assertNotIn("## Dependency graph", out)

    def test_dupes_cli(self):
        block = "\n".join(f"line_{i} = {i}" for i in range(10)) + "\n"
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/a/one.py", block)
            write(tmp, "src/b/two.py", block)
            rc, out, _ = run_main([tmp, "--dupes"])
            self.assertEqual(rc, 0)
            self.assertIn("## Duplicate report", out)

    def test_module_depth(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/api/v1/x.py", "x = 1\n")
            shallow = repo_map.scan(tmp, depth=1)
            deep = repo_map.scan(tmp, depth=3)
            self.assertEqual([m["name"] for m in shallow.modules], ["src/api"])
            self.assertEqual([m["name"] for m in deep.modules], ["src/api/v1"])

    def test_max_file_lines(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/a/x.py", "x = 1\ny = 2\n")
            result = repo_map.scan(tmp, max_file_lines=1)
            self.assertEqual([h["path"] for h in result.hotspots], ["src/a/x.py"])

    def test_version(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), self.assertRaises(SystemExit) as ctx:
            repo_map.main(["--version"])
        self.assertEqual(ctx.exception.code, 0)
        self.assertIn("repo_map", out.getvalue())

    def test_json_with_out_is_usage_error(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/a/x.py", "x = 1\n")
            rc, _, _ = run_main(
                [tmp, "--json", "--out", os.path.join(tmp, "ARCH.md")]
            )
            self.assertEqual(rc, 2)

    def test_out_new_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/a/x.py", "x = 1\n")
            doc = os.path.join(tmp, "ARCH.md")
            rc, _, _ = run_main([tmp, "--out", doc])
            self.assertEqual(rc, 0)
            with open(doc, encoding="utf-8") as fh:
                text = fh.read()
            self.assertIn("# Architecture Map", text)
            self.assertIn("<!-- repo-map:start -->", text)
            self.assertIn("<!-- repo-map:end -->", text)

    def test_check_missing_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/a/x.py", "x = 1\n")
            rc, _, _ = run_main(
                [tmp, "--check", os.path.join(tmp, "missing.md")]
            )
            self.assertEqual(rc, 2)

    def test_go_import_edge(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(
                tmp,
                "src/api/main.go",
                'package main\nimport "example.com/proj/src/core"\n',
            )
            write(tmp, "src/core/core.go", "package core\n")
            result = repo_map.scan(tmp)
            edges = {(e["from"], e["to"]) for e in result.edges}
            self.assertIn(("src/api", "src/core"), edges)

    def test_rust_import_edge(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/api/lib.rs", "use crate::core::engine;\n")
            write(tmp, "src/api/core/engine.rs", "pub fn run() {}\n")
            result = repo_map.scan(tmp)
            edges = {(e["from"], e["to"]) for e in result.edges}
            self.assertIn(("src/api", "src/api/core"), edges)

    def test_rust_super_import(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/api/net/server.rs", "use super::util;\n")
            write(tmp, "src/api/util/mod.rs", "pub fn x() {}\n")
            result = repo_map.scan(tmp, depth=3)
            edges = {(e["from"], e["to"]) for e in result.edges}
            self.assertIn(("src/api/net", "src/api/util"), edges)

    def test_removal_candidate(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/a/used.py", "x = 1\n")
            write(tmp, "src/b/consumer.py", "import src.a.used\n")
            write(tmp, "src/b/orphan.py", "y = 2\n")
            result = repo_map.scan(tmp)
            paths = [r["path"] for r in result.removal_candidates]
            self.assertIn("src/b/orphan.py", paths)
            self.assertNotIn("src/a/used.py", paths)

    def test_package_marker_not_removal_candidate(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/a/__init__.py", "")
            write(tmp, "src/a/x.py", "x = 1\n")
            result = repo_map.scan(tmp)
            paths = [r["path"] for r in result.removal_candidates]
            self.assertNotIn("src/a/__init__.py", paths)

    def test_decoupling_signals(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/a/x.py", "import src.b.y\n")
            write(tmp, "src/b/y.py", "import src.a.x\n")
            for i in range(5):
                write(tmp, f"src/m{i}/x.py", "import src.a.x\n")
            result = repo_map.scan(tmp)
            signals = {
                (d["module"], d["signal"])
                for d in result.decoupling_candidates
            }
            self.assertIn(("src/a", "cycle"), signals)
            self.assertIn(("src/a", "high fan-in"), signals)

    def test_graph_includes_isolated_modules(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/a/x.py", "x = 1\n")
            block = repo_map.render_markdown(repo_map.scan(tmp))
            self.assertIn('src_a["src/a"]', block)

    def test_duplicate_normalization_collapses_whitespace(self):
        a = "\n".join(f"line_{i}   =   {i}" for i in range(10)) + "\n"
        b = "\n".join(f"line_{i} = {i}" for i in range(10)) + "\n"
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/a/one.py", a)
            write(tmp, "src/b/two.py", b)
            result = repo_map.scan(tmp, want_dupes=True)
            self.assertEqual(result.duplicates["ratio"], 1.0)

    def test_render_shape(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/a/x.py", "x = 1\n")
            block = repo_map.render_markdown(repo_map.scan(tmp))
            for section in (
                "<!-- repo-map:start -->",
                "## Snapshot",
                "## Module inventory",
                "## Dependency graph",
                "## Cycles",
                "## Hotspots",
                "## Removal candidates",
                "## Decoupling candidates",
                "<!-- repo-map:end -->",
            ):
                self.assertIn(section, block)

    def test_lockfile_and_minified_excluded(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "package-lock.json", "{}\n")
            write(tmp, "src/a/app.min.js", "var x=1;\n")
            write(tmp, "src/a/x.py", "x = 1\n")
            result = repo_map.scan(tmp)
            paths = [f.path for f in result.files]
            self.assertNotIn("package-lock.json", paths)
            self.assertNotIn("src/a/app.min.js", paths)
            self.assertIn("src/a/x.py", paths)


class RegressionTests(unittest.TestCase):
    def test_check_autodetects_dupes(self):
        block = "\n".join(f"line_{i} = {i}" for i in range(10)) + "\n"
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/a/one.py", block)
            write(tmp, "src/b/two.py", block)
            doc = os.path.join(tmp, "ARCH.md")
            rc, _, _ = run_main([tmp, "--dupes", "--out", doc])
            self.assertEqual(rc, 0)
            rc, _, _ = run_main([tmp, "--check", doc])
            self.assertEqual(rc, 0)

    def test_deterministic_across_hash_seeds(self):
        script = os.path.join(
            os.path.dirname(os.path.abspath(__file__)), "repo_map.py"
        )
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/a/x.py", "import src.b.y\n")
            write(tmp, "src/b/y.py", "x = 1\n")
            outputs = []
            for seed in ("0", "1", "12345"):
                env = dict(os.environ, PYTHONHASHSEED=seed)
                proc = subprocess.run(
                    [sys.executable, script, tmp],
                    capture_output=True, text=True, env=env,
                )
                self.assertEqual(proc.returncode, 0, proc.stderr)
                outputs.append(proc.stdout)
            self.assertEqual(len(set(outputs)), 1)

    def test_compound_extension_not_removal_candidate(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/a/foo.service.ts", "export const x = 1;\n")
            write(tmp, "src/b/bar.ts", "import { x } from '../a/foo.service';\n")
            result = repo_map.scan(tmp)
            paths = [r["path"] for r in result.removal_candidates]
            self.assertNotIn("src/a/foo.service.ts", paths)

    def test_cycle_path_is_real(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/a/x.py", "import src.c.z\n")
            write(tmp, "src/c/z.py", "import src.b.y\n")
            write(tmp, "src/b/y.py", "import src.a.x\n")
            result = repo_map.scan(tmp)
            self.assertEqual(len(result.cycle_paths), 1)
            path = result.cycle_paths[0]
            self.assertEqual(path[0], path[-1])
            edges = {(e["from"], e["to"]) for e in result.edges}
            for a, b in zip(path, path[1:]):
                self.assertIn((a, b), edges)

    def test_module_depth_zero_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/a/x.py", "x = 1\n")
            rc, _, _ = run_main([tmp, "--module-depth", "0"])
            self.assertEqual(rc, 2)

    def test_max_file_lines_zero_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/a/x.py", "x = 1\n")
            rc, _, _ = run_main([tmp, "--max-file-lines", "0"])
            self.assertEqual(rc, 2)

    def test_json_with_check_is_usage_error(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/a/x.py", "x = 1\n")
            doc = os.path.join(tmp, "ARCH.md")
            rc, _, _ = run_main([tmp, "--json", "--check", doc])
            self.assertEqual(rc, 2)

    def test_out_idempotent(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/a/x.py", "x = 1\n")
            doc = os.path.join(tmp, "ARCH.md")
            run_main([tmp, "--out", doc])
            with open(doc, "rb") as fh:
                first = fh.read()
            run_main([tmp, "--out", doc])
            with open(doc, "rb") as fh:
                second = fh.read()
            self.assertEqual(first, second)

    def test_out_target_not_in_map(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/a/x.py", "x = 1\n")
            doc = os.path.join(tmp, "ARCH.md")
            run_main([tmp, "--out", doc])
            with open(doc, encoding="utf-8") as fh:
                text = fh.read()
            self.assertIn("- Files: 1", text)

    def test_relative_import(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/api/handlers.py", "from ..core import engine\n")
            write(tmp, "src/core/engine.py", "x = 1\n")
            result = repo_map.scan(tmp)
            edges = {(e["from"], e["to"]) for e in result.edges}
            self.assertIn(("src/api", "src/core"), edges)

    def test_js_side_effect_import(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/web/app.ts", "import '../core/setup';\n")
            write(tmp, "src/core/setup.ts", "export const x = 1;\n")
            result = repo_map.scan(tmp)
            edges = {(e["from"], e["to"]) for e in result.edges}
            self.assertIn(("src/web", "src/core"), edges)

    def test_go_block_import(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(
                tmp,
                "src/api/main.go",
                'package main\nimport (\n  "example.com/proj/src/core"\n)\n',
            )
            write(tmp, "src/core/core.go", "package core\n")
            result = repo_map.scan(tmp)
            edges = {(e["from"], e["to"]) for e in result.edges}
            self.assertIn(("src/api", "src/core"), edges)

    def test_self_loop_not_reported(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/a/x.py", "import src.a.y\n")
            write(tmp, "src/a/y.py", "x = 1\n")
            result = repo_map.scan(tmp)
            self.assertEqual(result.cycles, [])

    def test_multiple_sccs(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/a/x.py", "import src.b.y\n")
            write(tmp, "src/b/y.py", "import src.a.x\n")
            write(tmp, "src/c/x.py", "import src.d.y\n")
            write(tmp, "src/d/y.py", "import src.c.x\n")
            result = repo_map.scan(tmp)
            self.assertEqual(len(result.cycles), 2)

    def test_manifest_entry_point(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "package.json", '{"main": "src/index.js"}\n')
            write(tmp, "src/index.js", "console.log(1);\n")
            result = repo_map.scan(tmp)
            paths = [r["path"] for r in result.removal_candidates]
            self.assertNotIn("src/index.js", paths)

    def test_poetry_script_entry_point(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(
                tmp,
                "pyproject.toml",
                '[tool.poetry.scripts]\nfoo = "pkg.cli:main"\n',
            )
            write(tmp, "pkg/cli.py", "def main():\n    pass\n")
            result = repo_map.scan(tmp)
            paths = [r["path"] for r in result.removal_candidates]
            self.assertNotIn("pkg/cli.py", paths)

    def test_empty_repo(self):
        with tempfile.TemporaryDirectory() as tmp:
            rc, out, _ = run_main([tmp])
            self.assertEqual(rc, 0)
            self.assertIn("## Snapshot", out)
            self.assertIn("- Files: 0", out)

    def test_binary_file_skipped(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/a/x.py", "x = 1\n")
            with open(os.path.join(tmp, "src", "a", "blob.py"), "wb") as fh:
                fh.write(b"\x00\x01\x02")
            result = repo_map.scan(tmp)
            self.assertEqual(result.totals["skipped"], 1)
            self.assertEqual(result.totals["files"], 1)

    def test_crlf_check(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/a/x.py", "x = 1\n")
            doc = os.path.join(tmp, "ARCH.md")
            run_main([tmp, "--out", doc])
            with open(doc, "r", encoding="utf-8", newline="") as fh:
                text = fh.read()
            with open(doc, "w", encoding="utf-8", newline="") as fh:
                fh.write(text.replace("\n", "\r\n"))
            rc, _, _ = run_main([tmp, "--check", doc])
            self.assertEqual(rc, 0)

    def test_mermaid_id_collision(self):
        ids = repo_map.mermaid_ids(["a/b", "a-b", "a_b"])
        self.assertEqual(len(set(ids.values())), 3)

    def test_duplicate_exact_ratio(self):
        block = "\n".join(f"line_{i} = {i}" for i in range(10)) + "\n"
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/a/one.py", block)
            write(tmp, "src/b/two.py", block)
            result = repo_map.scan(tmp, want_dupes=True)
            self.assertEqual(result.duplicates["ratio"], 1.0)
            self.assertEqual(result.duplicates["pairs"][0]["lines"], 20)

    def test_block_comment_body_not_code(self):
        text = "/*\nplain comment\n*/\nx = 1\n"
        code, comment, blank = repo_map.classify_lines(
            text, ("//",), ("/*", "*/")
        )
        self.assertEqual((code, comment, blank), (1, 3, 0))

    def test_multiple_block_comments_one_line(self):
        text = "/* a */ /* b */\nx = 1\n"
        code, comment, blank = repo_map.classify_lines(
            text, ("//",), ("/*", "*/")
        )
        self.assertEqual((code, comment, blank), (1, 1, 0))

    def test_duplicate_ratio_never_exceeds_one(self):
        text = (
            "/*\nplain comment\n*/\n"
            + "\n".join(f"line_{i} = {i}" for i in range(10))
            + "\n"
        )
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/a/one.py", text)
            write(tmp, "src/b/two.py", text)
            result = repo_map.scan(tmp, want_dupes=True)
            self.assertLessEqual(result.duplicates["ratio"], 1.0)


class LanguageTests(unittest.TestCase):
    """Every supported language must produce a real module edge."""

    CASES = [
        # (importer, target, importer text, target text)
        ("src/web/app.ts", "src/core/engine.ts",
         'import { x } from "@/core/engine";\n', "export const x = 1;\n"),
        ("src/routes/page.svelte", "src/lib/store.ts",
         "<script>\n  import { y } from '$lib/store';\n</script>\n",
         "export const y = 2;\n"),
        ("src/ui/Button.tsx", "src/core/engine.tsx",
         "import { z } from '../core/engine';\n", "export const z = 3;\n"),
        ("src/rust/main.rs", "src/rust/net/server.rs",
         "use crate::net::server;\n", "pub fn run() {}\n"),
        ("src/py/app.py", "src/py/lib/helper.py",
         "from src.py.lib import helper\n", "x = 1\n"),
        ("src/node/app/index.js", "src/node/lib/util.js",
         "const a = require('../lib/util');\n", "module.exports = 1;\n"),
        ("src/go/cmd/main.go", "src/go/core/core.go",
         'package main\nimport (\n  "example.com/proj/src/go/core"\n)\n',
         "package core\n"),
        ("src/java/com/acme/app/App.java", "src/java/com/acme/util/Helper.java",
         "import com.acme.util.Helper;\n", "package com.acme.util;\n"),
        ("src/cs/Program.cs", "src/cs/Util/Helper.cs",
         "using Acme.Util;\n", "namespace Acme.Util {}\n"),
        ("src/c/main.c", "src/c/util/helper.h",
         '#include "util/helper.h"\n', "#pragma once\n"),
        ("src/rb/app.rb", "src/rb/lib/helper.rb",
         "require_relative 'lib/helper'\n", "x = 1\n"),
        ("src/php/index.php", "src/php/lib/helper.php",
         "<?php\nrequire 'lib/helper.php';\n", "<?php\n"),
        ("src/sh/run.sh", "src/sh/lib/common.sh",
         "source ./lib/common.sh\n", "echo hi\n"),
        ("src/swift/App.swift", "src/swift/Acme/Util/Helper.swift",
         "import Acme.Util\n", "struct Helper {}\n"),
        ("src/dart/lib/main.dart", "src/dart/lib/util/helper.dart",
         "import 'package:app/util/helper.dart';\n", "class Helper {}\n"),
        ("src/ex/lib/app.ex", "src/ex/lib/app/util/helper.ex",
         "alias App.Util.Helper\n", "defmodule App.Util.Helper do\nend\n"),
        ("src/lua/main.lua", "src/lua/lib/helper.lua",
         "local h = require('lib.helper')\n", "return {}\n"),
        ("src/r/main.R", "src/r/lib/helper.R",
         'source("lib/helper.R")\n', "x <- 1\n"),
        ("src/pl/app.pl", "src/pl/App/Util/Helper.pm",
         "use App::Util::Helper;\n", "package App::Util::Helper;\n"),
    ]

    def test_every_language_edge(self):
        depth = 4
        with tempfile.TemporaryDirectory() as tmp:
            write(
                tmp, "tsconfig.json",
                '{\n  // comment\n  "compilerOptions": {\n'
                '    "baseUrl": ".",\n'
                '    "paths": { "@/*": ["src/*"] }\n  }\n}\n',
            )
            for importer, target, itext, ttext in self.CASES:
                write(tmp, importer, itext)
                write(tmp, target, ttext)
            result = repo_map.scan(tmp, depth=depth)
            edges = {(e["from"], e["to"]) for e in result.edges}
            for importer, target, _, _ in self.CASES:
                a = repo_map.module_for(importer, depth)
                b = repo_map.module_for(target, depth)
                self.assertIn((a, b), edges, f"{importer} -> {target}")

    def test_language_mix_names_every_language(self):
        with tempfile.TemporaryDirectory() as tmp:
            for importer, target, itext, ttext in self.CASES:
                write(tmp, importer, itext)
                write(tmp, target, ttext)
            result = repo_map.scan(tmp)
            names = {l["name"] for l in result.languages}
            for expected in (
                "TypeScript", "Svelte", "Rust", "Python", "JavaScript",
                "Go", "Java", "C#", "C/C++", "Ruby", "PHP", "Shell",
                "Swift", "Dart", "Elixir", "Lua", "R", "Perl",
            ):
                self.assertIn(expected, names)

    def test_tsconfig_alias(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(
                tmp, "tsconfig.json",
                '{"compilerOptions": {"baseUrl": ".", '
                '"paths": {"@/*": ["src/*"]}}}\n',
            )
            write(tmp, "src/web/app.ts", 'import { x } from "@/core/engine";\n')
            write(tmp, "src/core/engine.ts", "export const x = 1;\n")
            result = repo_map.scan(tmp)
            edges = {(e["from"], e["to"]) for e in result.edges}
            self.assertIn(("src/web", "src/core"), edges)

    def test_svelte_lib_alias(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/routes/page.svelte",
                  "<script>\n  import { y } from '$lib/store';\n</script>\n")
            write(tmp, "src/lib/store.ts", "export const y = 2;\n")
            result = repo_map.scan(tmp)
            edges = {(e["from"], e["to"]) for e in result.edges}
            self.assertIn(("src/routes", "src/lib"), edges)

    def test_cross_package_import_not_misbound(self):
        # A C# namespace must not bind to a Swift module that ends in "Util".
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/cs/Program.cs", "using Acme.Util;\n")
            write(tmp, "src/cs/Util/Helper.cs", "namespace Acme.Util {}\n")
            write(tmp, "src/swift/Acme/Util/Helper.swift", "struct Helper {}\n")
            result = repo_map.scan(tmp)
            edges = {(e["from"], e["to"]) for e in result.edges}
            self.assertIn(("src/cs", "src/cs/Util"), edges)
            self.assertNotIn(("src/cs", "src/swift/Acme/Util"), edges)


class ReviewRegressionTests(unittest.TestCase):
    def test_check_rejects_stale_second_block(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/a/x.py", "x = 1\n")
            doc = os.path.join(tmp, "ARCH.md")
            run_main([tmp, "--out", doc])
            with open(doc, encoding="utf-8") as fh:
                text = fh.read()
            block = repo_map.extract_block(text)
            with open(doc, "w", encoding="utf-8", newline="\n") as fh:
                fh.write(text + "\n" + block.replace("Files: 1", "Files: 99"))
            rc, _, _ = run_main([tmp, "--check", doc])
            self.assertEqual(rc, 1)

    def test_out_replaces_all_blocks(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/a/x.py", "x = 1\n")
            doc = os.path.join(tmp, "ARCH.md")
            run_main([tmp, "--out", doc])
            with open(doc, encoding="utf-8") as fh:
                text = fh.read()
            block = repo_map.extract_block(text)
            with open(doc, "w", encoding="utf-8", newline="\n") as fh:
                fh.write(text + "\n" + block.replace("Files: 1", "Files: 99"))
            run_main([tmp, "--out", doc])
            with open(doc, encoding="utf-8") as fh:
                updated = fh.read()
            self.assertNotIn("Files: 99", updated)
            self.assertEqual(updated.count(repo_map.START_MARKER), 2)

    def test_out_creates_parent_dirs(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/a/x.py", "x = 1\n")
            doc = os.path.join(tmp, "docs", "nested", "ARCH.md")
            rc, _, _ = run_main([tmp, "--out", doc])
            self.assertEqual(rc, 0)
            self.assertTrue(os.path.exists(doc))

    def test_exclude_is_case_sensitive(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/a/x.py", "x = 1\n")
            write(tmp, "src/a/Gen.py", "y = 2\n")
            result = repo_map.scan(tmp, excludes=["gen.py"])
            paths = [f.path for f in result.files]
            self.assertIn("src/a/Gen.py", paths)

    def test_display_root_trailing_slash(self):
        self.assertEqual(repo_map.display_root("foo/"), "foo")
        self.assertEqual(repo_map.display_root("./"), ".")

    def test_python_root_relative_import(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/pkg/__init__.py", "")
            write(tmp, "src/pkg/mod.py", "from . import helper\n")
            write(tmp, "src/pkg/helper.py", "x = 1\n")
            result = repo_map.scan(tmp)
            # Resolves to the same module, so no cross-module edge is created.
            self.assertEqual(result.edges, [])

    def test_python_relative_subpackage_import(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/pkg/mod.py", "from .sub import helper\n")
            write(tmp, "src/pkg/sub/helper.py", "x = 1\n")
            result = repo_map.scan(tmp)
            edges = {(e["from"], e["to"]) for e in result.edges}
            self.assertIn(("src/pkg", "src/pkg/sub"), edges)

    def test_python_multiline_import(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/api/handlers.py",
                  "from src.core import (\n    engine,\n    store,\n)\n")
            write(tmp, "src/core/engine.py", "x = 1\n")
            result = repo_map.scan(tmp)
            edges = {(e["from"], e["to"]) for e in result.edges}
            self.assertIn(("src/api", "src/core"), edges)

    def test_js_comment_lines_ignored(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/web/app.ts",
                  "// import { x } from '../core/engine';\n"
                  "/* import { y } from '../core/engine'; */\n"
                  "export const z = 1;\n")
            write(tmp, "src/core/engine.ts", "export const x = 1;\n")
            result = repo_map.scan(tmp)
            edges = {(e["from"], e["to"]) for e in result.edges}
            self.assertNotIn(("src/web", "src/core"), edges)

    def test_dts_not_removal_candidate(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/a/types.d.ts", "export type X = 1;\n")
            result = repo_map.scan(tmp)
            paths = [r["path"] for r in result.removal_candidates]
            self.assertNotIn("src/a/types.d.ts", paths)

    def test_json_includes_cycle_paths(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/a/x.py", "import src.b.y\n")
            write(tmp, "src/b/y.py", "import src.a.x\n")
            result = repo_map.scan(tmp)
            data = repo_map.to_json(result, tmp)
            self.assertIn("cycle_paths", data)
            self.assertEqual(data["cycle_paths"][0][0], data["cycle_paths"][0][-1])

    def test_language_line_avoids_double_other(self):
        languages = [
            {"name": "other", "loc": 10},
            {"name": "Python", "loc": 10},
            {"name": "Go", "loc": 10},
            {"name": "Rust", "loc": 10},
            {"name": "Java", "loc": 10},
            {"name": "Ruby", "loc": 10},
            {"name": "PHP", "loc": 10},
        ]
        line = repo_map._language_line(languages)
        self.assertIn("rest", line)
        self.assertEqual(line.count("other"), 1)


class ParserEdgeCaseTests(unittest.TestCase):
    def _edges(self, tmp, depth=3):
        result = repo_map.scan(tmp, depth=depth)
        return {(e["from"], e["to"]) for e in result.edges}

    def test_ts_import_type_and_export_from(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/web/a.ts", "import type { X } from '../core/x';\n")
            write(tmp, "src/core/x.ts", "export type X = 1;\n")
            write(tmp, "src/web/b.ts", "export * from '../core/y';\n")
            write(tmp, "src/core/y.ts", "export const y = 1;\n")
            edges = self._edges(tmp)
            self.assertIn(("src/web", "src/core"), edges)

    def test_ts_require_resolve(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/web/c.ts", "require.resolve('../core/z');\n")
            write(tmp, "src/core/z.ts", "export const z = 1;\n")
            edges = self._edges(tmp)
            self.assertIn(("src/web", "src/core"), edges)

    def test_rust_brace_group(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/rust/main.rs", "use crate::{net, util};\n")
            write(tmp, "src/rust/net/mod.rs", "pub fn a() {}\n")
            write(tmp, "src/rust/util/mod.rs", "pub fn b() {}\n")
            edges = self._edges(tmp)
            self.assertIn(("src/rust", "src/rust/net"), edges)
            self.assertIn(("src/rust", "src/rust/util"), edges)

    def test_cs_global_using(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/cs/Program.cs", "global using Acme.Util;\n")
            write(tmp, "src/cs/Util/Helper.cs", "namespace Acme.Util {}\n")
            edges = self._edges(tmp)
            self.assertIn(("src/cs", "src/cs/Util"), edges)

    def test_php_use_function(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/php/index.php",
                  "<?php\nuse function App\\helpers\\foo;\n")
            write(tmp, "src/php/helpers/foo.php", "<?php\nfunction foo() {}\n")
            edges = self._edges(tmp)
            self.assertIn(("src/php", "src/php/helpers"), edges)

    def test_dart_export(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/dart/lib/main.dart",
                  "export 'package:app/util/helper.dart';\n")
            write(tmp, "src/dart/lib/util/helper.dart", "class Helper {}\n")
            edges = self._edges(tmp)
            self.assertIn(("src/dart/lib", "src/dart/lib/util"), edges)

    def test_go_aliased_blank_dot_imports(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/go/cmd/main.go",
                  'package main\nimport (\n  foo "example.com/proj/src/go/a"\n'
                  '  _ "example.com/proj/src/go/b"\n'
                  '  . "example.com/proj/src/go/c"\n)\n')
            write(tmp, "src/go/a/a.go", "package a\n")
            write(tmp, "src/go/b/b.go", "package b\n")
            write(tmp, "src/go/c/c.go", "package c\n")
            edges = self._edges(tmp)
            for target in ("src/go/a", "src/go/b", "src/go/c"):
                self.assertIn(("src/go/cmd", target), edges)

    def test_swift_testable_import(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/swift/App.swift", "@testable import Acme.Util\n")
            write(tmp, "src/swift/Acme/Util/Helper.swift", "struct Helper {}\n")
            edges = self._edges(tmp)
            self.assertIn(("src/swift", "src/swift/Acme/Util"), edges)

    def test_stdlib_imports_create_no_edge(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/rb/app.rb", "require 'json'\n")
            write(tmp, "src/ex/lib/app.ex", "use GenServer\n")
            write(tmp, "src/pl/app.pl", "use parent 'Foo';\n")
            result = repo_map.scan(tmp)
            self.assertEqual(result.edges, [])

    def test_js_multiline_block_comment_ignored(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/web/app.ts",
                  "/*\nimport { x } from '../core/engine';\n*/\n"
                  "export const z = 1;\n")
            write(tmp, "src/core/engine.ts", "export const x = 1;\n")
            result = repo_map.scan(tmp)
            self.assertEqual(result.edges, [])

    def test_js_trailing_comment_ignored(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/web/app.ts",
                  "const a = 1; // import { x } from '../core/engine'\n")
            write(tmp, "src/core/engine.ts", "export const x = 1;\n")
            result = repo_map.scan(tmp)
            self.assertEqual(result.edges, [])

    def test_js_url_in_string_survives(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/web/app.ts",
                  "const u = 'http://example.com/x';\n"
                  "import { x } from '../core/engine';\n")
            write(tmp, "src/core/engine.ts", "export const x = 1;\n")
            edges = self._edges(tmp)
            self.assertIn(("src/web", "src/core"), edges)

    def test_svelte_apostrophe_in_markup(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/routes/page.svelte",
                  "<p>don't panic</p>\n"
                  "<script>\n  import { y } from '$lib/store';\n</script>\n")
            write(tmp, "src/lib/store.ts", "export const y = 2;\n")
            edges = self._edges(tmp)
            self.assertIn(("src/routes", "src/lib"), edges)

    def test_lua_commented_require_ignored(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/lua/main.lua", "-- require('lib.helper')\n")
            write(tmp, "src/lua/lib/helper.lua", "return {}\n")
            result = repo_map.scan(tmp)
            self.assertEqual(result.edges, [])

    def test_r_commented_source_ignored(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/r/main.R", '# source("lib/helper.R")\n')
            write(tmp, "src/r/lib/helper.R", "x <- 1\n")
            result = repo_map.scan(tmp)
            self.assertEqual(result.edges, [])

    def test_rust_use_as_alias(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/rust/main.rs", "use crate::net::server as srv;\n")
            write(tmp, "src/rust/net/server.rs", "pub fn run() {}\n")
            edges = self._edges(tmp)
            self.assertIn(("src/rust", "src/rust/net"), edges)

    def test_swift_import_kind(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/swift/App.swift", "import struct Acme.Util.Helper\n")
            write(tmp, "src/swift/Acme/Util/Helper.swift", "struct Helper {}\n")
            edges = self._edges(tmp)
            self.assertIn(("src/swift", "src/swift/Acme/Util"), edges)

    def test_go_block_with_trailing_comment(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/go/cmd/main.go",
                  'package main\nimport ( // stdlib\n'
                  '  "example.com/proj/src/go/core"\n)\n')
            write(tmp, "src/go/core/core.go", "package core\n")
            edges = self._edges(tmp)
            self.assertIn(("src/go/cmd", "src/go/core"), edges)

    def test_shallow_file_cross_package_not_misbound(self):
        # src/Program.cs is directly under a source root; its package root is
        # src, so a C# namespace must not bind to a Swift module ending in Util.
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/Program.cs", "using Acme.Util;\n")
            write(tmp, "src/Util/Helper.cs", "namespace Acme.Util {}\n")
            write(tmp, "src/swift/Acme/Util/Helper.swift", "struct Helper {}\n")
            result = repo_map.scan(tmp)
            edges = {(e["from"], e["to"]) for e in result.edges}
            self.assertIn(("src", "src/Util"), edges)
            self.assertNotIn(("src", "src/swift/Acme/Util"), edges)

    def test_php_attribute_counts_as_code(self):
        with tempfile.TemporaryDirectory() as tmp:
            write(tmp, "src/php/Controller.php",
                  "<?php\n#[Route('/x')]\nclass Controller {}\n")
            result = repo_map.scan(tmp)
            f = next(f for f in result.files if f.path.endswith("Controller.php"))
            self.assertEqual(f.code, 3)
            self.assertEqual(f.comment, 0)


if __name__ == "__main__":
    unittest.main()
