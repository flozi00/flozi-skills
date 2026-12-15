"""Technology catalog for the runtime-principles view (stdlib only).

Maps import evidence to a runtime tier (client, backend, queue, worker,
cache, database, search, storage, external) and to one-sentence principles.
The goal is understanding, not inventory: each technology carries the idea a
reader needs, never configuration detail.

Detection is a text heuristic over import statements. It sees what code
imports, not what runs in production. Extend or override entries with the
`techs` list of an overrides JSON (see references/interactive-site.md).
"""

from __future__ import annotations

import posixpath
import re

TIERS = {
    "client": {
        "label": "Client", "col": 0, "row": 0,
        "principle": "Runs on the user's device. Renders state and sends "
                     "requests; never trusted, everything it sends is validated.",
    },
    "backend": {
        "label": "Backend / API", "col": 1, "row": 0,
        "principle": "Owns the rules: validates input, enforces auth, "
                     "coordinates data stores and other services.",
    },
    "queue": {
        "label": "Queue / Broker", "col": 2, "row": 0,
        "principle": "Decouples producers from consumers in time: work is "
                     "handed over now and done later, at the consumer's pace.",
    },
    "worker": {
        "label": "Workers", "col": 2, "row": 1,
        "principle": "Background processors that take jobs off a queue so "
                     "requests stay fast; failures are retried, not shown to users.",
    },
    "cache": {
        "label": "Cache", "col": 3, "row": 0,
        "principle": "Fast, volatile copy of data that is expensive to "
                     "compute; safe to lose, never the source of truth.",
    },
    "database": {
        "label": "Database", "col": 3, "row": 1,
        "principle": "Durable source of truth. Everything else is derived "
                     "from it or can be rebuilt from it.",
    },
    "search": {
        "label": "Search index", "col": 3, "row": 2,
        "principle": "A read-optimised copy built for text and filter "
                     "queries; rebuilt from the database when it drifts.",
    },
    "storage": {
        "label": "Object storage", "col": 3, "row": 3,
        "principle": "Large blobs (files, media, exports) addressed by key; "
                     "the database stores the key, not the bytes.",
    },
    "external": {
        "label": "External services", "col": 4, "row": 0,
        "principle": "Systems we do not run. Calls can be slow or fail, so "
                     "each needs a timeout and a fallback.",
    },
}

# Concurrency is not a tier: it is a property of the tier whose modules use it.
CONCURRENCY = "concurrency"

_PY = (".py",)
_JS = (".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".svelte", ".vue", ".astro")
_GO = (".go",)
_RS = (".rs",)
_JVM = (".java", ".kt", ".scala")

# (id, tier, label, principle, {lang: [names]}, flags)
# flags: "http" = outbound HTTP client; "mqtt" etc. are protocol hints.
_RAW = [
    # --- clients -----------------------------------------------------------
    ("react", "client", "React", "UI is a function of state: change state, the view re-renders.",
     {"js": ["react", "react-dom"]}, ()),
    ("vue", "client", "Vue", "Reactive state drives templates; the framework tracks what to redraw.",
     {"js": ["vue"]}, ()),
    ("svelte", "client", "Svelte", "A compiler turns components into direct DOM updates.",
     {"js": ["svelte"]}, ()),
    ("angular", "client", "Angular", "Components plus dependency injection; services hold shared state.",
     {"js": ["@angular/core"]}, ()),
    ("solid", "client", "Solid / Preact", "Fine-grained reactive UI in the browser.",
     {"js": ["solid-js", "preact"]}, ()),
    ("nextjs", "client", "Next.js", "UI framework that also runs server code per route (rendering and API routes).",
     {"js": ["next"]}, ()),
    ("desktop-ui", "client", "Desktop UI toolkit", "Event loop owns the window; user input arrives as events.",
     {"py": ["tkinter", "PyQt5", "PyQt6", "PySide6", "wx"]}, ()),
    ("flutter", "client", "Flutter", "Widget tree rebuilt from state; one codebase for several devices.",
     {"dart": ["package:flutter"]}, ()),
    # --- backends ----------------------------------------------------------
    ("fastapi", "backend", "FastAPI", "Typed request handlers; the framework validates input and documents the API.",
     {"py": ["fastapi", "starlette"]}, ()),
    ("flask", "backend", "Flask", "Small WSGI app: routes map URLs to functions.",
     {"py": ["flask", "quart"]}, ()),
    ("django", "backend", "Django", "Batteries-included MVC: ORM, admin, auth and routing in one framework.",
     {"py": ["django"]}, ()),
    ("py-async-web", "backend", "aiohttp / Sanic / Tornado / Litestar", "Async web server on an event loop.",
     {"py": ["sanic", "tornado", "litestar", "aiohttp.web"]}, ()),
    ("express", "backend", "Express / Koa / Fastify / Hono", "Middleware chain: each handler may answer or pass the request on.",
     {"js": ["express", "koa", "fastify", "hono", "@hapi/hapi"]}, ()),
    ("nest", "backend", "NestJS / tRPC", "Modules, controllers and injected providers; or typed RPC over HTTP.",
     {"js": ["@nestjs/core", "@trpc/server"]}, ()),
    ("go-web", "backend", "Go HTTP server", "One goroutine per request; handlers are plain functions.",
     {"go": ["net/http", "gin-gonic/gin", "labstack/echo", "gofiber/fiber", "go-chi/chi"]}, ()),
    ("rust-web", "backend", "Rust web (axum / actix / rocket)", "Async handlers with compile-time checked extractors.",
     {"rs": ["axum", "actix_web", "rocket", "warp"]}, ()),
    ("spring", "backend", "Spring", "Dependency-injected beans; annotations declare endpoints.",
     {"jvm": ["org.springframework", "io.micronaut", "io.quarkus", "io.ktor"]}, ()),
    ("grpc", "backend", "gRPC", "Typed contracts (.proto) with generated stubs; binary RPC over HTTP/2.",
     {"py": ["grpc"], "js": ["@grpc/grpc-js"], "go": ["google.golang.org/grpc"], "rs": ["tonic"],
      "jvm": ["io.grpc"]}, ("grpc",)),
    ("websocket", "backend", "WebSockets", "One long-lived connection; either side may push messages at any time.",
     {"py": ["websockets", "socketio"], "js": ["ws", "socket.io", "socket.io-client"],
      "go": ["gorilla/websocket"]}, ("websocket",)),
    # --- queues / workers --------------------------------------------------
    ("celery", "worker", "Celery / RQ / Dramatiq / Arq", "Tasks are serialised onto a broker and executed by separate worker processes.",
     {"py": ["celery", "rq", "dramatiq", "arq", "huey"]}, ()),
    ("bullmq", "worker", "BullMQ / Bull / Agenda", "Redis-backed job queues with retries and delayed jobs.",
     {"js": ["bullmq", "bull", "agenda"]}, ()),
    ("sidekiq", "worker", "Sidekiq / Resque", "Background job processors fed from Redis.",
     {"rb": ["sidekiq", "resque"]}, ()),
    ("kafka", "queue", "Kafka", "Append-only log: consumers track their own position and can replay history.",
     {"py": ["kafka", "confluent_kafka", "aiokafka"], "js": ["kafkajs"], "go": ["segmentio/kafka-go", "Shopify/sarama"],
      "jvm": ["org.apache.kafka"]}, ("kafka",)),
    ("rabbitmq", "queue", "RabbitMQ / AMQP", "Broker routes each message to queues; consumers acknowledge when done.",
     {"py": ["pika", "aio_pika", "kombu"], "js": ["amqplib"], "go": ["streadway/amqp", "rabbitmq/amqp091-go"]},
     ("amqp",)),
    ("nats", "queue", "NATS", "Lightweight publish/subscribe messaging between services.",
     {"py": ["nats"], "js": ["nats"], "go": ["nats-io/nats.go"]}, ("nats",)),
    ("mqtt", "queue", "MQTT", "Publish/subscribe for small devices: topics, tiny payloads, flaky links.",
     {"py": ["paho.mqtt", "asyncio_mqtt", "aiomqtt"], "js": ["mqtt"], "go": ["eclipse/paho.mqtt.golang"]},
     ("mqtt",)),
    ("sqs", "queue", "Cloud queues (SQS / Pub/Sub / Service Bus)", "Managed queue: at-least-once delivery, consumers must be idempotent.",
     {"js": ["@aws-sdk/client-sqs", "@google-cloud/pubsub"], "py": ["google.cloud.pubsub"]}, ()),
    # --- cache -------------------------------------------------------------
    ("redis", "cache", "Redis", "In-memory key/value store: cache, counters, locks, pub/sub. Fast, volatile.",
     {"py": ["redis", "aioredis", "valkey"], "js": ["redis", "ioredis"], "go": ["redis/go-redis", "redigo"],
      "rs": ["redis"], "jvm": ["redis.clients", "io.lettuce"]}, ("redis",)),
    ("memcached", "cache", "Memcached", "Plain in-memory cache; entries vanish on restart or eviction.",
     {"py": ["pymemcache", "pylibmc"], "js": ["memcached"]}, ()),
    # --- databases ---------------------------------------------------------
    ("sqlalchemy", "database", "SQLAlchemy", "Python objects mapped to tables; sessions track changes and flush them in a transaction.",
     {"py": ["sqlalchemy", "sqlmodel"]}, ()),
    ("django-orm", "database", "Django ORM", "Models define tables; migrations track schema over time.",
     {"py": ["django.db"]}, ()),
    ("sql-driver", "database", "SQL driver", "Direct SQL over a connection pool; transactions are explicit.",
     {"py": ["psycopg", "psycopg2", "asyncpg", "pymysql", "aiomysql", "sqlite3", "aiosqlite", "peewee"],
      "js": ["pg", "mysql", "mysql2", "better-sqlite3", "sqlite3", "knex"],
      "go": ["database/sql", "jackc/pgx", "lib/pq", "go-sql-driver/mysql"],
      "rs": ["sqlx", "diesel", "rusqlite"], "jvm": ["java.sql", "org.jooq"]}, ()),
    ("orm-js", "database", "Prisma / TypeORM / Drizzle / Sequelize", "Schema-first ORM: typed queries compiled to SQL.",
     {"js": ["@prisma/client", "typeorm", "drizzle-orm", "sequelize", "mikro-orm", "@mikro-orm/core"],
      "go": ["gorm.io/gorm"], "jvm": ["javax.persistence", "jakarta.persistence", "org.hibernate"]}, ()),
    ("mongo", "database", "MongoDB", "Document store: whole objects stored and queried as JSON-like documents.",
     {"py": ["pymongo", "motor", "mongoengine"], "js": ["mongodb", "mongoose"], "go": ["go.mongodb.org"]}, ()),
    ("other-db", "database", "Other stores (DynamoDB / Cassandra / Neo4j / Influx)", "Specialised store chosen for one access pattern.",
     {"py": ["cassandra", "neo4j", "influxdb_client", "boto3.dynamodb"], "js": ["@aws-sdk/client-dynamodb", "neo4j-driver"]}, ()),
    # --- search ------------------------------------------------------------
    ("search", "search", "Elasticsearch / OpenSearch / Meilisearch", "Inverted index built for ranking and filtering text.",
     {"py": ["elasticsearch", "opensearchpy", "meilisearch", "typesense"],
      "js": ["@elastic/elasticsearch", "@opensearch-project/opensearch", "meilisearch", "typesense"]}, ()),
    # --- storage -----------------------------------------------------------
    ("object-storage", "storage", "S3 / GCS / Azure Blob / MinIO", "Blobs addressed by bucket and key; cheap, durable, high latency.",
     {"py": ["boto3", "botocore", "minio", "google.cloud.storage", "azure.storage"],
      "js": ["@aws-sdk/client-s3", "minio", "@google-cloud/storage", "@azure/storage-blob"]}, ()),
    # --- external ----------------------------------------------------------
    ("http-client", "external", "HTTP client", "Outbound calls to other HTTP services over the network.",
     {"py": ["requests", "httpx", "aiohttp", "urllib3", "urllib.request"],
      "js": ["axios", "node-fetch", "got", "ky", "undici", "superagent"], "rs": ["reqwest", "hyper"]}, ("http",)),
    ("llm-api", "external", "LLM / AI APIs", "Remote model calls: slow, metered and non-deterministic.",
     {"py": ["openai", "anthropic", "google.generativeai", "cohere", "mistralai"],
      "js": ["openai", "@anthropic-ai/sdk", "@google/generative-ai"]}, ()),
    ("saas-sdk", "external", "SaaS SDKs (payments / mail / SMS)", "Vendor SDKs: their outages become ours unless isolated.",
     {"py": ["stripe", "twilio", "sendgrid", "boto3.ses", "slack_sdk", "smtplib"],
      "js": ["stripe", "twilio", "@sendgrid/mail", "nodemailer", "@slack/web-api"]}, ()),
    # --- concurrency models (cross-cutting) --------------------------------
    ("trio", CONCURRENCY, "trio", "Structured concurrency: every task lives in a nursery scope; errors and cancellation propagate to the parent, no orphan tasks.",
     {"py": ["trio", "trio_asyncio"]}, ()),
    ("anyio", CONCURRENCY, "anyio", "Task groups on top of asyncio or trio; structured concurrency with a neutral API.",
     {"py": ["anyio"]}, ()),
    ("asyncio", CONCURRENCY, "asyncio", "One event loop; tasks cooperate at await points, so one blocking call stalls everything.",
     {"py": ["asyncio", "uvloop"]}, ()),
    ("gevent", CONCURRENCY, "gevent / eventlet", "Green threads with patched blocking I/O: sync-looking code, cooperative scheduling.",
     {"py": ["gevent", "eventlet"]}, ()),
    ("threads", CONCURRENCY, "Threads", "OS threads sharing memory: safe only with locks or thread-safe hand-off.",
     {"py": ["threading", "concurrent.futures"], "js": ["worker_threads"], "jvm": ["java.util.concurrent"]}, ()),
    ("processes", CONCURRENCY, "Processes", "Separate processes, no shared memory: work moves as serialised messages.",
     {"py": ["multiprocessing", "joblib"], "js": ["cluster", "child_process"]}, ()),
    ("tokio", CONCURRENCY, "tokio / async-std", "Async runtime: futures polled by a work-stealing thread pool.",
     {"rs": ["tokio", "async_std"]}, ()),
    ("rayon", CONCURRENCY, "rayon", "Data parallelism: split a collection across all cores.",
     {"rs": ["rayon"]}, ()),
    ("coroutines", CONCURRENCY, "Kotlin coroutines", "Structured concurrency via scopes and suspend functions.",
     {"jvm": ["kotlinx.coroutines"]}, ()),
]

# Go has no import needed for goroutines; match the keyword form instead.
_EXTRA_PATTERNS = {
    "goroutines": (
        CONCURRENCY, "Goroutines + channels",
        "Cheap goroutines talk over channels: share memory by communicating.",
        {".go": [re.compile(r"(?m)^\s*go\s+(?:func\b|\w[\w.]*\()")]}, (),
    ),
}


def _compile(lang, name):
    n = re.escape(name)
    if lang == "py":
        return re.compile(rf"(?m)^\s*(?:import|from)\s+{n}\b")
    if lang == "js":
        return re.compile(
            rf"""(?:from\s*|require\(\s*|import\(\s*|import\s+)['"]{n}(?:/[^'"]*)?['"]""")
    if lang == "go":
        return re.compile(rf'"[\w./-]*{n}[\w./-]*"')
    if lang == "rs":
        return re.compile(rf"(?m)^\s*(?:pub\s+)?(?:use|extern\s+crate)\s+{n}\b")
    if lang == "jvm":
        return re.compile(rf"(?m)^\s*import\s+(?:static\s+)?{n}\b")
    if lang == "dart":
        return re.compile(rf"""(?m)^\s*import\s+['"]{n}""")
    if lang == "rb":
        return re.compile(rf"""(?m)^\s*require\s+['"]{n}""")
    return None


_LANG_EXTS = {"py": _PY, "js": _JS, "go": _GO, "rs": _RS, "jvm": _JVM,
              "dart": (".dart",), "rb": (".rb",)}


def build_catalog(extra=None):
    """Return a list of tech dicts with compiled patterns keyed by extension."""
    techs = []
    for tid, tier, label, principle, names, flags in _RAW:
        pats = {}
        for lang, lst in names.items():
            for ext in _LANG_EXTS.get(lang, ()):
                pats.setdefault(ext, []).extend(
                    p for p in (_compile(lang, n) for n in lst) if p)
        techs.append({"id": tid, "tier": tier, "label": label,
                      "principle": principle, "patterns": pats,
                      "flags": tuple(flags)})
    for tid, (tier, label, principle, pats, flags) in _EXTRA_PATTERNS.items():
        techs.append({"id": tid, "tier": tier, "label": label,
                      "principle": principle, "patterns": dict(pats),
                      "flags": tuple(flags)})
    for e in extra or []:
        rx = [re.compile(p) for p in e.get("patterns", [])]
        exts = e.get("extensions") or sorted(
            {x for v in _LANG_EXTS.values() for x in v})
        techs.append({
            "id": e["id"], "tier": e["tier"],
            "label": e.get("label", e["id"]),
            "principle": e.get("principle", ""),
            "patterns": {x: rx for x in exts},
            "flags": tuple(e.get("flags", ())),
        })
    return techs


_TEST_RE = re.compile(
    r"(^|/)(tests?|__tests__|spec|e2e|fixtures?|mocks?)(/|$)"
    r"|(^|/)test_[^/]*$|_test\.\w+$|\.(test|spec)\.\w+$|(^|/)conftest\.py$")


def is_test_path(path):
    return bool(_TEST_RE.search(path))


def detect(files, techs):
    """Return {tech_id: {file_path: hit_count}} over non-test files."""
    hits = {}
    for f in files:
        if is_test_path(f.path):
            continue
        ext = posixpath.splitext(f.path)[1].lower()
        for t in techs:
            pats = t["patterns"].get(ext)
            if not pats:
                continue
            n = sum(len(p.findall(f.text)) for p in pats)
            if n:
                hits.setdefault(t["id"], {})[f.path] = n
    return hits


DATA_TIERS = ("cache", "database", "queue", "search", "storage")


def _tech_detail(tech, per_file, module_of, limit=6):
    mods = {}
    for path, n in per_file.items():
        m = module_of.get(path)
        if m:
            mods[m] = mods.get(m, 0) + n
    top_mods = sorted(mods, key=lambda k: (-mods[k], k))[:limit]
    top_files = sorted(per_file, key=lambda k: (-per_file[k], k))[:5]
    return {
        "id": tech["id"], "label": tech["label"],
        "principle": tech["principle"], "files": len(per_file),
        "modules": top_mods, "evidence": top_files,
    }


def build_runtime(files, techs, hits=None):
    """Summarise one unit's runtime shape: tiers, models, tier-to-tier edges."""
    if hits is None:
        hits = detect(files, techs)
    by_id = {t["id"]: t for t in techs}
    module_of = {f.path: f.module for f in files}
    mod_techs = {}
    for tid, per_file in hits.items():
        for path in per_file:
            m = module_of.get(path)
            if m:
                mod_techs.setdefault(m, set()).add(tid)

    def tier_of(tid):
        return by_id[tid]["tier"]

    has_defining = any(tier_of(t) != CONCURRENCY for t in hits)
    unit_tiers = {tier_of(t) for t in hits}
    default_role = ("client" if "client" in unit_tiers
                    and not unit_tiers & {"backend", "worker"} else "backend")
    role = {}
    for m, tids in mod_techs.items():
        tiers = {tier_of(t) for t in tids}
        if "worker" in tiers:
            role[m] = "worker"
        elif "backend" in tiers:
            role[m] = "backend"
        elif "client" in tiers:
            role[m] = "client"
        else:
            role[m] = default_role

    tier_techs = {}
    models = []
    for tid, per_file in sorted(hits.items()):
        tech = by_id[tid]
        if "http" in tech["flags"]:  # a client's HTTP calls go to its backend
            per_file = {p: n for p, n in per_file.items()
                        if role.get(module_of.get(p)) != "client"}
            if not per_file:
                continue
        detail = _tech_detail(tech, per_file, module_of)
        if tech["tier"] == CONCURRENCY:
            detail["tiers"] = sorted({role[m] for m in detail["modules"] if m in role})
            models.append(detail)
        else:
            tier_techs.setdefault(tech["tier"], []).append(detail)

    tiers = []
    if has_defining:
        modules_of_tier = {}
        for m, r in role.items():
            modules_of_tier.setdefault(r, set()).add(m)
        for tid, per_file in hits.items():
            t = tier_of(tid)
            if t in DATA_TIERS or t == "external":
                for path in per_file:
                    if module_of.get(path):
                        modules_of_tier.setdefault(t, set()).add(module_of[path])
        present = set(tier_techs) | {r for r in role.values()
                                     if r in ("client", "backend", "worker")}
        if not present & {"backend", "worker", "client"} and present:
            present.add("backend")
        for t in sorted(present, key=lambda k: (TIERS[k]["col"], TIERS[k]["row"])):
            tiers.append({
                "id": t, "label": TIERS[t]["label"], "col": TIERS[t]["col"],
                "row": TIERS[t]["row"], "principle": TIERS[t]["principle"],
                "techs": tier_techs.get(t, []),
                "models": [m for m in models if t in m["tiers"]],
                "modules": sorted(modules_of_tier.get(t, ())),
            })

    edges = {}

    def add_edge(a, b, label, modules):
        if a == b:
            return
        e = edges.setdefault((a, b), {"from": a, "to": b, "labels": [],
                                      "modules": set(), "kind": "detected"})
        if label and label not in e["labels"]:
            e["labels"].append(label)
        e["modules"].update(modules)

    present_ids = {t["id"] for t in tiers}
    for m, tids in mod_techs.items():
        r = role[m]
        for tid in tids:
            tech = by_id[tid]
            t = tech["tier"]
            if t == CONCURRENCY or t not in present_ids:
                continue
            flags = tech["flags"]
            if t in DATA_TIERS or t == "external":
                if t == "external" and "http" in flags and r == "client":
                    add_edge("client", "backend", "HTTP", [m])
                elif r != "client":
                    src = r if r in present_ids else "backend"
                    add_edge(src, t, tech["label"], [m])
                    if t == "queue" and "worker" in present_ids:
                        add_edge("queue", "worker", "jobs", [m])
            elif t == "backend" and r == "client":
                pass
    if "client" in present_ids and "backend" in present_ids \
            and ("client", "backend") not in edges:
        add_edge("client", "backend", "HTTP / WebSocket (assumed)", [])
        edges[("client", "backend")]["kind"] = "inferred"
    if "queue" in present_ids and "worker" in present_ids:
        add_edge("queue", "worker", "jobs", [])
    out_edges = []
    for (_, _), e in sorted(edges.items()):
        e["modules"] = sorted(e["modules"])
        out_edges.append(e)
    return {"tiers": tiers, "edges": out_edges, "models": models}
