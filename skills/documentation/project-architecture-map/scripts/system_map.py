"""System level: deployable units and who talks to whom (stdlib only).

A unit is something that runs on its own: a service, a browser app, a mobile
app, an embedded device, a worker, a database or broker. Links point from the
initiator to the target and carry a protocol and a confidence:

  declared    written down in config (compose depends_on, env URLs)
  referenced  a URL or host:port to another unit found in source or config
  inferred    implied by libraries in use (client uses HTTP, service uses redis)
  curated     added by hand in the overrides file

Devices, radios, serial buses and anything not visible as an import or URL
must be curated by hand; the scanner never invents them.
"""

from __future__ import annotations

import functools
import posixpath
import re

from runtime_catalog import DATA_TIERS, build_runtime, detect, is_test_path

MANIFESTS = {
    "package.json": "node", "pyproject.toml": "python", "setup.py": "python",
    "requirements.txt": "python", "go.mod": "go", "Cargo.toml": "rust",
    "pom.xml": "jvm", "build.gradle": "jvm", "build.gradle.kts": "jvm",
    "Gemfile": "ruby", "composer.json": "php", "pubspec.yaml": "dart",
    "Package.swift": "swift", "platformio.ini": "embedded",
    "AndroidManifest.xml": "android", "Dockerfile": "container",
}
MAX_UNIT_DEPTH = 3
CONF_RANK = {"declared": 3, "curated": 3, "referenced": 2, "inferred": 1}

IMAGE_KINDS = [
    ("database", ("postgres", "mysql", "mariadb", "mongo", "cockroach", "cassandra",
                  "clickhouse", "timescale", "influxdb", "neo4j", "mssql")),
    ("cache", ("redis", "valkey", "memcached", "dragonfly")),
    ("queue", ("rabbitmq", "kafka", "redpanda", "nats", "mosquitto", "emqx", "hivemq", "activemq")),
    ("search", ("elasticsearch", "opensearch", "meilisearch", "typesense", "solr")),
    ("storage", ("minio", "localstack", "azurite")),
    ("gateway", ("nginx", "traefik", "caddy", "haproxy", "envoy", "kong")),
]
TECH_IMAGE_WORDS = {
    "redis": ("redis", "valkey", "dragonfly"), "memcached": ("memcached",),
    "kafka": ("kafka", "redpanda"), "rabbitmq": ("rabbitmq",),
    "nats": ("nats",), "mqtt": ("mosquitto", "emqx", "hivemq"),
    "search": ("elasticsearch", "opensearch", "meilisearch", "typesense", "solr"),
    "object-storage": ("minio", "localstack", "azurite"),
}
SCHEME_PROTO = {
    "http": "HTTP", "https": "HTTP", "ws": "WebSocket", "wss": "WebSocket",
    "grpc": "gRPC", "redis": "Redis", "rediss": "Redis", "postgres": "SQL",
    "postgresql": "SQL", "mysql": "SQL", "mongodb": "MongoDB", "amqp": "AMQP",
    "amqps": "AMQP", "mqtt": "MQTT", "mqtts": "MQTT", "kafka": "Kafka",
    "nats": "NATS", "tcp": "TCP", "udp": "UDP",
}
DEVICE_RE = re.compile(
    r"#include\s*<(?:Arduino|esp_\w+|freertos/\w+|zephyr/\w+)\.h>"
    r"|^\s*(?:import|from)\s+(?:machine|micropython|RPi|board)\b", re.M)
GENERIC_NAMES = frozenset({"app", "src", "lib", "main", "test", "tests", "root", "docs", "web"})


# --------------------------------------------------------------------------
# docker compose (tiny indentation parser; no YAML dependency)
# --------------------------------------------------------------------------

def _indent(line):
    return len(line) - len(line.lstrip(" "))


def _unquote(v):
    v = v.strip()
    if len(v) >= 2 and v[0] == v[-1] and v[0] in "'\"":
        return v[1:-1]
    return v


def parse_compose(text):
    """Return {service: {image, build, ports, depends_on, env, line}}."""
    lines = text.replace("\r\n", "\n").split("\n")
    services = {}
    i = 0
    while i < len(lines) and not re.match(r"^services\s*:\s*$", lines[i]):
        i += 1
    i += 1
    svc_indent = None
    cur = None
    key = None
    key_indent = None
    base = None
    child = None
    while i < len(lines):
        raw = lines[i]
        body = raw.split(" #")[0].rstrip()
        stripped = body.strip()
        i += 1
        if not stripped or stripped.startswith("#"):
            continue
        ind = _indent(body)
        if ind == 0:
            break
        if svc_indent is None:
            svc_indent = ind
        if ind == svc_indent:
            m = re.match(r"([\w.\-]+)\s*:\s*$", stripped)
            if not m:
                continue
            cur = {"image": "", "build": "", "ports": [], "depends_on": [],
                   "env": [], "line": i}
            services[m.group(1)] = cur
            key = None
            base = None
            continue
        if cur is None:
            continue
        item = re.match(r"-\s+(.*)$", stripped)
        kv = re.match(r"([\w.\-]+)\s*:\s*(.*)$", stripped)
        if base is None:
            base = ind
        if ind == base and not item and kv:
            key, key_indent, child = kv.group(1), ind, None
            val = _unquote(kv.group(2))
            if key == "image":
                cur["image"] = val
            elif key == "build" and val:
                cur["build"] = val
            elif key in ("depends_on", "ports", "links") and val.startswith("["):
                items = [_unquote(x) for x in val.strip("[]").split(",") if x.strip()]
                if key == "depends_on":
                    cur["depends_on"].extend(items)
                elif key == "ports":
                    cur["ports"].extend(items)
                else:
                    cur["env"].extend(items)
            continue
        if child is None:
            child = ind
        if key == "build" and kv and kv.group(1) == "context":
            cur["build"] = _unquote(kv.group(2))
        elif key == "ports" and item:
            cur["ports"].append(_unquote(item.group(1)))
        elif key == "depends_on":
            if item:
                cur["depends_on"].append(_unquote(item.group(1)))
            elif kv and ind == child:
                cur["depends_on"].append(kv.group(1))
        elif key in ("environment", "links", "external_links", "extra_hosts"):
            if item:
                cur["env"].append(_unquote(item.group(1)))
            elif kv:
                cur["env"].append(f"{kv.group(1)}={_unquote(kv.group(2))}")
    return services


def image_kind(image):
    low = image.lower()
    for kind, words in IMAGE_KINDS:
        if any(w in low for w in words):
            return kind
    return None


# --------------------------------------------------------------------------
# units
# --------------------------------------------------------------------------

def discover_manifests(root, excludes, is_excluded):
    """Repo-relative paths of unit manifests, up to MAX_UNIT_DEPTH deep."""
    import os
    found = []
    for dirpath, dirnames, filenames in os.walk(root):
        rel_dir = os.path.relpath(dirpath, root).replace("\\", "/")
        rel_dir = "" if rel_dir == "." else rel_dir
        dirnames[:] = sorted(d for d in dirnames if not is_excluded(d, rel_dir, excludes)
                             and (rel_dir.count("/") + (1 if rel_dir else 0)) < MAX_UNIT_DEPTH)
        for fn in sorted(filenames):
            if fn in MANIFESTS or fn.endswith(".ino"):
                found.append((rel_dir + "/" + fn) if rel_dir else fn)
    return found


def _unit_roots(paths):
    roots = {}
    for path in paths:
        base = posixpath.basename(path)
        kind = MANIFESTS.get(base)
        if kind is None and base.endswith(".ino"):
            kind = "embedded"
        if kind is None:
            continue
        d = posixpath.dirname(path)
        if d.count("/") + (1 if d else 0) > MAX_UNIT_DEPTH:
            continue
        roots.setdefault(d, set()).add(kind)
    return roots


def _owner(path, unit_paths):
    best = ""
    for p in unit_paths:
        if p and (path == p or path.startswith(p + "/")) and len(p) > len(best):
            best = p
    return best


def _label_for(path, repo):
    return posixpath.basename(path) if path else repo


def _kind_for(path_kinds, tier_ids, files):
    if "embedded" in path_kinds or "android" in path_kinds:
        return "device" if "embedded" in path_kinds else "mobile"
    if "dart" in path_kinds and any("flutter" in t for t in tier_ids):
        return "mobile"
    for f in files:
        if f.path.endswith((".ino", ".c", ".cpp", ".h", ".py")) and DEVICE_RE.search(f.text):
            return "device"
    if {"worker"} & tier_ids and not {"backend"} & tier_ids:
        return "worker"
    if "backend" in tier_ids:
        return "service"
    if "client" in tier_ids:
        return "client"
    return "service" if path_kinds - {"container"} else "component"


@functools.lru_cache(maxsize=None)
def _ref_regex(name):
    n = re.escape(name)
    return re.compile(rf"""(?i)(?:[a-z][a-z0-9+.-]*://(?:[^/\s'"@]*@)?{n}\b)|(?:['"=\s]{n}:\d{{2,5}}\b)""")


def _find_ref(text, name):
    """First line (1-based) mentioning `name` as a network peer, else 0."""
    if name.lower() not in text.lower():
        return 0, ""
    m = _ref_regex(name).search(text)
    if not m:
        return 0, ""
    scheme = re.match(r"([a-z][a-z0-9+.-]*)://", m.group(0).lstrip("'\"= \t"), re.I)
    return text.count("\n", 0, m.start()) + 1, (scheme.group(1).lower() if scheme else "")


def build_system(files, techs, repo_name, compose_files=(), overrides=None, manifests=None):
    """Return {"units": [...], "links": [...], "runtime": {unit_id: {...}}}."""
    overrides = overrides or {}
    path_kinds = _unit_roots(manifests if manifests is not None else [f.path for f in files])
    compose = {}
    for cf in compose_files:
        compose.update({n: dict(s, source=cf["path"]) for n, s in parse_compose(cf["text"]).items()})

    units = {}
    for d, kinds in sorted(path_kinds.items()):
        uid = d or repo_name
        units[uid] = {"id": uid, "label": _label_for(d, repo_name), "path": d,
                      "kinds": sorted(kinds), "implicit": False, "kind": "component",
                      "image": "", "ports": [], "note": ""}
    if not units:
        units[repo_name] = {"id": repo_name, "label": repo_name, "path": "",
                            "kinds": [], "implicit": False, "kind": "component",
                            "image": "", "ports": [], "note": ""}
    paths = [u["path"] for u in units.values()]

    # compose services: bind to a unit by build context, else a declared unit.
    compose_unit = {}
    for name, svc in compose.items():
        kind = image_kind(svc["image"]) if svc["image"] and not svc["build"] else None
        ctx = posixpath.normpath(posixpath.join(
            posixpath.dirname(svc["source"]), svc["build"])) if svc["build"] else ""
        ctx = "" if ctx == "." else ctx
        if svc["build"] and ctx in paths:
            uid = next(u["id"] for u in units.values() if u["path"] == ctx)
            units[uid].update(label=name, image=svc["image"])
            units[uid]["ports"] = svc["ports"]
        else:
            uid = name
            units[uid] = {"id": uid, "label": name, "path": "", "kinds": ["container"],
                          "implicit": False, "kind": kind or "component",
                          "image": svc["image"], "ports": svc["ports"], "note": ""}
        compose_unit[name] = uid

    # files per unit
    unit_files = {uid: [] for uid in units}
    path_to_uid = {}
    for u in units.values():
        if u["path"] or u["id"] not in compose_unit.values():
            path_to_uid.setdefault(u["path"], u["id"])
    for f in files:
        owner = _owner(f.path, [p for p in path_to_uid if p])
        uid = path_to_uid.get(owner)
        if uid is None:
            uid = path_to_uid.get("")
        if uid:
            unit_files[uid].append(f)

    # per-unit runtime + kind
    runtime, hits_by_unit = {}, {}
    for uid, u in units.items():
        fl = unit_files[uid]
        hits = detect(fl, techs) if fl else {}
        hits_by_unit[uid] = hits
        runtime[uid] = build_runtime(fl, techs, hits) if fl else {"tiers": [], "edges": [], "models": []}
        if u["kind"] == "component" and fl:
            tier_ids = {t["id"] for t in runtime[uid]["tiers"]}
            tier_ids |= {tc["id"] for t in runtime[uid]["tiers"] for tc in t["techs"]}
            u["kind"] = _kind_for(set(u["kinds"]), tier_ids, fl)
        u["files"] = len(fl)
        u["loc"] = sum(f.loc for f in fl)
        u["techs"] = sorted(hits)

    links = {}

    def add_link(a, b, proto, conf, why, file="", line=0):
        if a == b or a not in units or b not in units:
            return
        lk = links.setdefault((a, b), {"from": a, "to": b, "protocols": [],
                                       "confidence": conf, "evidence": []})
        if proto and proto not in lk["protocols"]:
            lk["protocols"].append(proto)
        if CONF_RANK[conf] > CONF_RANK[lk["confidence"]]:
            lk["confidence"] = conf
        ev = {"why": why, "file": file, "line": line}
        if ev not in lk["evidence"] and len(lk["evidence"]) < 6:
            lk["evidence"].append(ev)

    def proto_to(uid):
        k = units[uid]["kind"]
        return {"database": "SQL", "cache": "Redis", "queue": "messages",
                "search": "HTTP", "storage": "S3 API", "service": "",
                "worker": "", "gateway": "", "client": ""}.get(k, "TCP")

    # (a) compose declarations
    for name, svc in compose.items():
        a = compose_unit[name]
        for dep in svc["depends_on"]:
            if dep in compose_unit:
                add_link(a, compose_unit[dep], proto_to(compose_unit[dep]), "declared",
                         f"depends_on in {svc['source']}", svc["source"], svc["line"])
        for entry in svc["env"]:
            for other, ouid in compose_unit.items():
                if ouid == a:
                    continue
                ln, scheme = _find_ref(entry, other)
                if ln:
                    add_link(a, ouid, SCHEME_PROTO.get(scheme) or proto_to(ouid), "declared",
                             f"{entry.split('=')[0]} points at {other}", svc["source"], svc["line"])

    # (b) references in source/config text
    peers = {uid: {u["label"], posixpath.basename(u["path"]) if u["path"] else "",
                   u["id"]} for uid, u in units.items()}
    peers = {uid: {n for n in names if n and len(n) >= 3 and n.lower() not in GENERIC_NAMES}
             for uid, names in peers.items()}
    for uid, fl in unit_files.items():
        for f in fl:
            if is_test_path(f.path) or len(f.text) > 400_000:
                continue
            for other, names in peers.items():
                if other == uid:
                    continue
                for n in sorted(names):
                    ln, scheme = _find_ref(f.text, n)
                    if ln:
                        add_link(uid, other, SCHEME_PROTO.get(scheme) or proto_to(other),
                                 "referenced", f"URL/host '{n}' in source", f.path, ln)
                        break

    # (c) implied by libraries
    declared_by_tier = {}
    for uid, u in units.items():
        if u["kind"] in DATA_TIERS or u["kind"] == "gateway":
            declared_by_tier.setdefault(u["kind"], []).append(uid)
    by_tech = {t["id"]: t for t in techs}
    for uid, hits in hits_by_unit.items():
        if units[uid]["kind"] in DATA_TIERS:
            continue
        for tid, per_file in hits.items():
            tech = by_tech[tid]
            tier = tech["tier"]
            first = sorted(per_file)[0]
            if tier in DATA_TIERS:
                words = TECH_IMAGE_WORDS.get(tid)
                targets = [x for x in declared_by_tier.get(tier, [])
                           if not words or any(w in units[x]["image"].lower() for w in words)]
                if not targets:
                    sid = f"{tid}"
                    units.setdefault(sid, {"id": sid, "label": tech["label"], "path": "",
                                           "kinds": [], "implicit": True, "kind": tier,
                                           "image": "", "ports": [], "note": "detected from imports",
                                           "files": 0, "loc": 0, "techs": []})
                    unit_files.setdefault(sid, [])
                    runtime.setdefault(sid, {"tiers": [], "edges": [], "models": []})
                    targets = [sid]
                for t in targets:
                    add_link(uid, t, {"cache": "Redis" if tid == "redis" else "cache",
                                      "database": "SQL", "queue": tech["label"],
                                      "search": "HTTP", "storage": "S3 API"}[tier],
                             "inferred", f"{tech['label']} imported", first)
            elif tier == "external" and tid != "http-client":
                sid = tid
                units.setdefault(sid, {"id": sid, "label": tech["label"], "path": "", "kinds": [],
                                       "implicit": True, "kind": "external", "image": "",
                                       "ports": [], "note": "outside our control",
                                       "files": 0, "loc": 0, "techs": []})
                unit_files.setdefault(sid, [])
                runtime.setdefault(sid, {"tiers": [], "edges": [], "models": []})
                add_link(uid, sid, "HTTP", "inferred", f"{tech['label']} imported", first)

    curated_from = {l["from"] for l in overrides.get("links", [])}
    clients = [u for u in units if units[u]["kind"] in ("client", "mobile")
               and u not in curated_from]
    servers = [u for u in units if units[u]["kind"] == "service"]
    gateways = declared_by_tier.get("gateway", [])
    for c in clients:
        if any(k[0] == c and units[k[1]]["kind"] in ("service", "gateway") for k in links):
            continue
        for s in (gateways or servers):
            add_link(c, s, "HTTP", "inferred", "client assumed to call the backend")
    for u in [x for x in units if units[x]["kind"] == "device"]:
        if u in curated_from or any(k[0] == u for k in links):
            continue
        for s in servers:
            add_link(u, s, "HTTP", "inferred", "device assumed to report to a service")
    for g in gateways:
        if not any(k[0] == g for k in links):
            for s in servers:
                add_link(g, s, "HTTP", "inferred", "gateway assumed to route to services")

    # overrides
    for u in overrides.get("units", []):
        base = units.get(u["id"], {"id": u["id"], "path": u.get("path", ""), "kinds": [],
                                   "implicit": False, "image": "", "ports": [],
                                   "files": 0, "loc": 0, "techs": []})
        base.update({"label": u.get("label", base.get("label", u["id"])),
                     "kind": u.get("kind", base.get("kind", "component")),
                     "note": u.get("note", base.get("note", "")), "curated": True})
        units[u["id"]] = base
        runtime.setdefault(u["id"], {"tiers": [], "edges": [], "models": []})
    for l in overrides.get("links", []):
        add_link(l["from"], l["to"], l.get("protocol", ""), "curated",
                 l.get("note", "curated by hand"))
    for hid in overrides.get("hide_units", []):
        units.pop(hid, None)
    for k in [k for k in links if k[0] not in units or k[1] not in units]:
        del links[k]

    warnings = []
    for l in overrides.get("links", []):
        for end in (l["from"], l["to"]):
            if end not in units:
                warnings.append(f"curated link references unknown unit '{end}'")
    return {
        "units": sorted(units.values(), key=lambda u: u["id"]),
        "links": sorted(links.values(), key=lambda l: (l["from"], l["to"])),
        "runtime": runtime,
        "warnings": warnings,
        "unit_files": {uid: sorted(f.path for f in fl) for uid, fl in unit_files.items()},
    }
