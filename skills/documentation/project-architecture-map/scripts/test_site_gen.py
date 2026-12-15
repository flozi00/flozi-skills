#!/usr/bin/env python3
"""Tests for site_gen.py, system_map.py and runtime_catalog.py (stdlib only)."""

import contextlib
import io
import json
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import repo_map  # noqa: E402
import runtime_catalog  # noqa: E402
import site_gen  # noqa: E402
import system_map  # noqa: E402


def write(root, rel, content=""):
    path = os.path.join(root, *rel.split("/"))
    os.makedirs(os.path.dirname(path) or root, exist_ok=True)
    with open(path, "w", encoding="utf-8", newline="\n") as fh:
        fh.write(content)


COMPOSE = """services:
  web:
    build: ./web
    depends_on: [api]
  api:
    build:
      context: ./api
    environment:
      - REDIS_URL=redis://cache:6379/0
      - DB=postgresql://db:5432/app
    depends_on:
      db:
        condition: service_started
  cache:
    image: redis:7
  db:
    image: postgres:16
"""


def make_repo(root):
    write(root, "docker-compose.yml", COMPOSE)
    write(root, "web/package.json", '{"name":"web"}')
    write(root, "web/src/App.tsx",
          'import React from "react";\nimport {P} from "./components/P";\n')
    write(root, "web/src/components/P.tsx", 'import axios from "axios";\n')
    write(root, "api/pyproject.toml", "[project]\nname='api'\n")
    for d in ("app", "app/core", "app/routes"):
        write(root, f"api/{d}/__init__.py")
    write(root, "api/app/main.py",
          "import trio\nfrom fastapi import FastAPI\nfrom app.core.db import s\n")
    write(root, "api/app/core/db.py", "import redis\nfrom sqlalchemy import x\n")
    write(root, "docs/architecture-map.md",
          "## Feature inventory\n\n| Feature | Modules | Entry points | LOC | Depends on | Used by | Status |\n"
          "|---|---|---|---|---|---|---|\n"
          "| Browse | web/src, api/app/core | `GET /x` | 1 | | | active |\n"
          "| Ghost | api/nope | `x` | 1 | | | active |\n")


class ComposeTests(unittest.TestCase):
    def test_parse_block_flow_and_map_forms(self):
        svc = system_map.parse_compose(COMPOSE)
        self.assertEqual(svc["web"]["depends_on"], ["api"])
        self.assertEqual(svc["api"]["build"], "./api")
        self.assertEqual(svc["api"]["depends_on"], ["db"])
        self.assertIn("REDIS_URL=redis://cache:6379/0", svc["api"]["env"])
        self.assertEqual(svc["cache"]["image"], "redis:7")

    def test_four_space_indent(self):
        text = "services:\n    a:\n        image: x\n        depends_on:\n            - b\n    b:\n        image: y\n"
        self.assertEqual(system_map.parse_compose(text)["a"]["depends_on"], ["b"])


class SiteTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = self.tmp.name
        make_repo(self.root)
        self.data = site_gen.build_data(
            self.root, 3, list(repo_map.DEFAULT_EXCLUDES),
            os.path.join(self.root, "docs", "architecture-map.md"))

    def tearDown(self):
        self.tmp.cleanup()

    def links(self):
        return {(l["from"], l["to"]): l for l in self.data["system"]["links"]}

    def test_units_and_kinds(self):
        kinds = {u["id"]: u["kind"] for u in self.data["system"]["units"]}
        self.assertEqual(kinds["web"], "client")
        self.assertEqual(kinds["api"], "service")
        self.assertEqual(kinds["cache"], "cache")
        self.assertEqual(kinds["db"], "database")

    def test_links_declared_from_compose(self):
        lk = self.links()
        self.assertEqual(lk[("api", "cache")]["protocols"], ["Redis"])
        self.assertEqual(lk[("api", "cache")]["confidence"], "declared")
        self.assertEqual(lk[("api", "db")]["protocols"], ["SQL"])
        self.assertIn(("web", "api"), lk)

    def test_runtime_tiers_and_concurrency(self):
        rt = self.data["runtime"]["api"]
        ids = {t["id"] for t in rt["tiers"]}
        self.assertTrue({"backend", "cache", "database"} <= ids)
        backend = next(t for t in rt["tiers"] if t["id"] == "backend")
        self.assertEqual([m["id"] for m in backend["models"]], ["trio"])
        self.assertIn("Structured concurrency", backend["models"][0]["principle"])

    def test_client_http_does_not_create_external_tier(self):
        ids = {t["id"] for t in self.data["runtime"]["web"]["tiers"]}
        self.assertEqual(ids, {"client"})

    def test_python_subproject_imports_resolve(self):
        pairs = {(e["from"], e["to"]) for e in self.data["edges"]}
        self.assertIn(("api/app", "api/app/core"), pairs)

    def test_features_link_and_broken_reference_warns(self):
        feats = {f["name"]: f for f in self.data["features"]}
        self.assertEqual(feats["Browse"]["modules"], ["web/src", "api/app/core"])
        self.assertTrue(any("api/nope" in w for w in self.data["warnings"]))

    def test_overrides_add_curated_unit_and_link(self):
        ov = {"units": [{"id": "sensor", "kind": "device", "label": "Sensor"}],
              "links": [{"from": "sensor", "to": "api", "protocol": "LoRa"},
                        {"from": "sensor", "to": "missing", "protocol": "x"}]}
        data = site_gen.build_data(self.root, 3, list(repo_map.DEFAULT_EXCLUDES), None, ov)
        lk = {(l["from"], l["to"]): l for l in data["system"]["links"]}
        self.assertEqual(lk[("sensor", "api")]["confidence"], "curated")
        self.assertNotIn(("sensor", "missing"), lk)
        self.assertTrue(any("missing" in w for w in data["warnings"]))

    def test_tree_has_ancestors_and_totals(self):
        ids = {n["id"] for n in self.data["tree"]}
        self.assertTrue({"api", "api/app", "api/app/core"} <= ids)
        api = next(n for n in self.data["tree"] if n["id"] == "api")
        self.assertGreaterEqual(api["files"], 3)


class CliTests(unittest.TestCase):
    def run_cli(self, argv):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            rc = site_gen.main(argv)
        return rc, out.getvalue(), err.getvalue()

    def test_write_is_deterministic_and_check_detects_drift(self):
        with tempfile.TemporaryDirectory() as root:
            make_repo(root)
            out = os.path.join(root, "docs", "map")
            args = [root, "--out", out]
            self.assertEqual(self.run_cli(args)[0], 0)
            with open(os.path.join(out, "index.html"), encoding="utf-8") as fh:
                first = fh.read()
            self.assertEqual(self.run_cli(args)[0], 0)
            with open(os.path.join(out, "index.html"), encoding="utf-8") as fh:
                self.assertEqual(first, fh.read())
            self.assertEqual(self.run_cli(args + ["--check"])[0], 0)
            write(root, "api/app/extra.py", "import trio\n")
            rc, _, err = self.run_cli(args + ["--check"])
            self.assertEqual(rc, 1)
            self.assertIn("stale", err)

    def test_html_is_self_contained_and_json_safe(self):
        with tempfile.TemporaryDirectory() as root:
            make_repo(root)
            write(root, "api/app/evil.py", "x = '</script><b>'\n")
            out = os.path.join(root, "docs", "map")
            self.run_cli([root, "--out", out])
            with open(os.path.join(out, "index.html"), encoding="utf-8") as fh:
                html = fh.read()
            self.assertNotIn("src=\"http", html)
            self.assertEqual(html.count("</script>"), 2)
            self.assertNotIn("__DATA__", html)
            self.assertNotIn("__REPO__", html)

    def test_strict_fails_on_broken_reference(self):
        with tempfile.TemporaryDirectory() as root:
            make_repo(root)
            rc, _, _ = self.run_cli([root, "--out", os.path.join(root, "m"), "--strict",
                                     "--map", os.path.join(root, "docs", "architecture-map.md")])
            self.assertEqual(rc, 1)


class CatalogTests(unittest.TestCase):
    def test_every_tier_known_and_ids_unique(self):
        techs = runtime_catalog.build_catalog()
        ids = [t["id"] for t in techs]
        self.assertEqual(len(ids), len(set(ids)))
        for t in techs:
            self.assertTrue(t["tier"] in runtime_catalog.TIERS or t["tier"] == runtime_catalog.CONCURRENCY, t["id"])
            self.assertTrue(t["principle"], t["id"])

    def test_tests_are_not_evidence(self):
        self.assertTrue(runtime_catalog.is_test_path("tests/test_x.py"))
        self.assertTrue(runtime_catalog.is_test_path("web/src/a.test.ts"))
        self.assertFalse(runtime_catalog.is_test_path("src/contest/app.py"))


if __name__ == "__main__":
    unittest.main()
