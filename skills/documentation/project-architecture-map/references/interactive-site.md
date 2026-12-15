# Interactive Architecture Site

A clickable, self-contained `index.html` that lets a reader zoom from the
whole distributed system down to a single file, and back up. It is generated
from the same scan as the architecture map, so it has the same honesty rules:
text-level evidence, deterministic output, a CI check.

```
python3 scripts/site_gen.py . --out docs/map --map docs/architecture-map.md \
    --overrides docs/map-overrides.json
```

Copy these files together: `repo_map.py`, `runtime_catalog.py`,
`system_map.py`, `site_gen.py` and `map_site.html`. The output opens from
disk (no server, no network, no build step) and publishes unchanged to any
static host.

## Zoom levels

| Level | View | Answers | Built from |
|---|---|---|---|
| 0 System | Units and links | Who talks to whom, over what? | compose files, manifests, URLs in source, imports, overrides |
| 1 Runtime | Tiers inside one unit | What happens at each stage, and why is it built that way? | import evidence mapped to a technology catalog |
| 2 Modules | Directory tree | Which parts depend on which? | `repo_map.py` module edges, aggregated per level |
| 3 Files | Files of a module | Which file does the work, and what does it import? | file-level import edges |
| - Features | Feature cards | What can a user do, and where does it live? | the hand-written Feature inventory |

Navigation works in both directions: double-click or Enter zooms in; the
breadcrumb, "Zoom out" and Backspace zoom out; every list in the side panel
is a link ("Used by" walks the dependency edges in reverse, "Runtime role"
jumps from a module or file to its tier, a tier lists its modules, a module
lists its features, a feature lists its modules). Search (`/`) jumps to any
unit, module, file or feature. The URL hash is a deep link.

## Principles, not details

Level 1 shows the idea behind each stage in one sentence and stops there.
A tier card has a name, one principle line, and at most four technology
labels. Examples of what a reader learns without reading code:

- Cache: "Fast, volatile copy of data that is expensive to compute; safe to
  lose, never the source of truth."
- trio: "Structured concurrency: every task lives in a nursery scope; errors
  and cancellation propagate to the parent, no orphan tasks."
- asyncio: "One event loop; tasks cooperate at await points, so one blocking
  call stalls everything."
- Queue: "Decouples producers from consumers in time."

Detail lives one click away (side panel: modules, evidence files) and in the
code. Do not add configuration, schemas, or parameters to Level 1; extend the
catalog with a principle sentence instead.

## Confidence on every link

| Confidence | Meaning | Drawn |
|---|---|---|
| declared | Written in configuration (compose `depends_on`, env URLs) | solid |
| referenced | A URL or `host:port` naming another unit found in source or config | solid |
| curated | Added by hand in the overrides file | solid |
| inferred | Implied by libraries in use (a client uses HTTP, a service imports redis) | dashed |

An inferred link is a lead, not a fact. Verify it, then either declare it in
config or curate it. The panel for a link lists its evidence (file and line,
or the config key).

## What the scanner cannot see

Static text analysis finds imports, manifests, compose services and URLs. It
does not see: radios and serial buses (LoRa, BLE, CAN, RS-485), service
discovery at runtime, message topics shared between publisher and subscriber,
gRPC stubs generated at build time, cloud resources defined outside the repo,
or anything configured only in the deployment environment. Add these by hand.
A distributed system whose map shows only what imports reveal is incomplete,
and the map must not pretend otherwise.

## Overrides file

Optional JSON, committed next to the map. Start from
`templates/map-overrides.json`.

```json
{
  "units": [
    {"id": "sensor", "label": "Field sensor", "kind": "device",
     "note": "battery powered, radio only"}
  ],
  "links": [
    {"from": "sensor", "to": "gateway", "protocol": "LoRa",
     "note": "uplink every 15 min"}
  ],
  "hide_units": ["saas-sdk"],
  "techs": [
    {"id": "myq", "tier": "queue", "label": "Internal queue",
     "principle": "At-least-once delivery; consumers must be idempotent.",
     "patterns": ["^\\s*import\\s+myq\\b"], "extensions": [".py"]}
  ]
}
```

- Unit `kind`: `client`, `mobile`, `device`, `service`, `worker`, `database`,
  `cache`, `queue`, `search`, `storage`, `gateway`, `external`, `component`.
- A link points from the initiator to the target. A link to an unknown unit
  is reported as a warning; `--strict` turns warnings into a failing exit.
- `techs` extends the catalog. `tier` is one of the tier ids or
  `concurrency`.

## Unit detection

A unit is a directory (up to three levels deep) containing a manifest:
`package.json`, `pyproject.toml`, `go.mod`, `Cargo.toml`, `pom.xml`,
`build.gradle`, `pubspec.yaml`, `Package.swift`, `platformio.ini`, `*.ino`,
`AndroidManifest.xml`, `Dockerfile`, and similar. Compose services become
units too: a service with `build:` binds to the unit at that path, a service
with an `image:` becomes a database, cache, broker, search or gateway unit by
image name. Data stores and external services found only in imports become
dashed "detected" units so the picture is complete. Test files never count
as evidence.

## Keeping it honest

- The output is deterministic. `site_gen.py --check` exits 1 when
  `index.html` differs from what the current tree would produce; run it in CI
  beside `repo_map.py --check`.
- `--map` reads the Feature inventory table; a feature that names a module
  that does not exist is a warning. `--strict` fails on warnings.
- Regenerate in the same commit as the structural change. A site older than
  the last structural change is a lie.
- `--module-depth` defaults to 3 here (the zoom needs the tree); the generated
  block in the map keeps its own default of 2. Only the site shows the deeper
  tree, so the two never disagree about verdicts.
- Pass `--source-url "https://host/org/repo/blob/<sha>/{path}"` to turn file
  paths into links pinned to a commit.
