---
name: project-architecture-map
description: "Clickable architecture map: system to file, both ways."
license: MIT
compatibility: >-
  Any repo with a source tree. The bundled script needs Python 3.9+ and
  nothing else; ecosystem tools are optional.
metadata:
  author: Florian Zimmermeister (flozi00)
  version: "0.1.0"
---

# Project Architecture Map

One map per project that answers three questions: **who talks to whom**
(devices, services, clients, brokers), **what does this feature touch**, and
**what can we remove or decouple**? It pairs a generated machine block —
module inventory, dependency graph, cycles, hotspots, candidates — with a
hand-maintained feature inventory and a module decision table that carries
evidence, an owner, and a review date. A generated interactive site lets a
reader click from the whole system down to a file and back up, seeing the
principle at each runtime stage (client, backend, queue, cache, database,
concurrency model) instead of the detail.

It does not plan a rewrite, audit security, or hunt bugs; it produces the
evidence those activities need. It depends on a source tree and, for the
generated block, on `scripts/repo_map.py` (Python 3.9+, stdlib only).

## When to Use

- Onboarding: a developer needs to know where a feature lives before touching it.
- Before a refactor or migration: know the blast radius and the cycles first.
- After a feature lands: record what it touched while the knowledge is fresh.
- Quarterly architecture review: re-verify verdicts, owners, and dates.
- "What can we delete?" and "why is this module so big?" — answer from the
  map, not from memory.
- **When NOT to use:** behavior is broken (hunt the bug); the question is
  security (security review); the task is removing known slop in a bounded
  campaign (`slop-cleanup`); you need prose docs for three audiences
  (`layered-documentation`).

## Prerequisites

- A source tree under version control, with a way to run commands at the repo root.
- Python 3.9+ for `scripts/repo_map.py` — stdlib only, no install. Use
  `python` where `python3` is not on PATH.
- The bundled scripts copied into the project (for example
  `scripts/repo_map.py`) so CI can run them. The interactive site needs
  `runtime_catalog.py`, `system_map.py`, `site_gen.py` and `map_site.html`
  beside it. Without it, use the native tools in
  `references/tooling.md` and keep the same block format by hand.
- An agreed map path, for example `docs/architecture-map.md`, and one named owner.
- Optional: the ecosystem tools in `references/tooling.md` for precise verdicts.

The scanner is language-agnostic by design: Python, TypeScript/JavaScript,
Svelte, Vue, Astro, React (`.tsx`/`.jsx`), Go, Rust, Java, Kotlin, Scala, C#,
C/C++, Ruby, PHP, Shell, Swift, Dart, Elixir, Lua, R, and Perl all produce
module edges. `references/tooling.md` lists the exact import forms per
language; adding a language is a registry entry, not a new code path.

## Workflow

Each step ends with a check. Do not start the next step until it passes.

1. **Inventory the repo.** List languages, production entry points (routes,
   CLI commands, jobs, event handlers, UI screens), generated and vendored
   trees, and test roots. `git ls-files` plus the build manifest is enough to
   start.
   *Done when:* the entry-point list, the excluded trees, and the test roots
   are written down, and every language in the tree has a share in the snapshot.

2. **Generate the machine block.** Run from the project root.

   ```
   python3 scripts/repo_map.py . --out docs/architecture-map.md --dupes
   ```

   *Done when:* the block sits between the markers and `--check` exits 0
   immediately after generation.

3. **Fill the feature inventory.** One row per feature: modules, entry
   points, LOC, depends on, used by, status. LOC is the physical LOC of the
   files the feature owns; shared modules are counted once, in the module
   inventory.
   *Done when:* every production entry point from step 1 appears in exactly
   one row, and every row has a status.

4. **Draw or refresh the dependency graph.** The generated Mermaid graph is
   the baseline; for a large repo add a curated feature-level graph beside it.
   *Done when:* the graph renders, every module in the inventory is a node,
   and every edge reads consumer -> provider.

5. **Classify every module.** Apply the decision rules below and write one
   row per module with its evidence.
   *Done when:* the module decisions table has exactly one row per module in
   the generated inventory — no module missing, no extra module.

6. **Record decisions, owners, and the next review date.** Every row gets an
   owner and a date; every open question gets an owner and a due date.
   *Done when:* no row in the map has an empty owner or an empty date.

7. **Wire the ratchet.** Run `--check` in CI and update the map in the same
   commit as the structural change.

   ```
   python3 scripts/repo_map.py . --check docs/architecture-map.md
   ```

   `--check` reads the existing block and keeps the duplicate report if the
   file already has one, so the CI command does not need to repeat `--dupes`.

   *Done when:* a deliberate structural change makes CI fail, and reverting
   it makes CI pass again.

8. **Generate the interactive site.** Optional but recommended for anything
   with more than one deployable or more than a handful of modules.

   ```
   python3 scripts/site_gen.py . --out docs/map --map docs/architecture-map.md \
       --overrides docs/map-overrides.json
   ```

   Open `docs/map/index.html`. Add what a scanner cannot see (devices, radios,
   shared topics) to the overrides file, then fix every warning.
   *Done when:* the System view shows every unit that runs on its own, every
   link is `declared`, `referenced`, or `curated` (or consciously accepted as
   `inferred`), each Runtime tier states the right principle, `--strict`
   exits 0, and `--check` exits 0 right after generation.

## The Interactive Site

Zoom levels, each clickable both ways: **System** (units and who talks to
whom, with protocol and confidence) → **Runtime** (tiers inside one unit with
a one-line principle each) → **Modules** (directory tree, edges aggregated per
level) → **Files**. Features link to modules and back. "Used by" walks the
edges in reverse; breadcrumb, Backspace and "Zoom out" go up. Details,
detection rules, confidence levels, the overrides schema, and what static
analysis cannot see are in `references/interactive-site.md`.

Show principles, not details: a tier card is a name, one sentence, at most
four technology labels. Extend the catalog with a principle sentence instead
of adding configuration to the view.

## The Map

One file, two kinds of content: a generated block that nobody edits by hand,
and manual sections that carry judgement.

### Generated block

Written by `scripts/repo_map.py` between `<!-- repo-map:start -->` and
`<!-- repo-map:end -->`. Deterministic, no timestamps, safe to diff.

````markdown
<!-- repo-map:start -->
## Snapshot

- Modules: 12
- Files: 345
- LOC: 28,431 (code 21,002 / comment 3,120 / blank 4,309)
- Languages: Python 60.0%, TypeScript 30.0%, Markdown 10.0%
- Duplicate lines (8-line windows): 2.1%

## Module inventory

| Module | Files | LOC | Code | Fan-in | Fan-out | Entry points |
|---|---:|---:|---:|---:|---:|---|
| src/api | 42 | 5,120 | 4,010 | 3 | 5 | src/api/main.py |

## Dependency graph

```mermaid
graph LR
  src_api["src/api"]
  src_core["src/core"]
  src_api --> src_core
```

## Cycles

- src/a -> src/b -> src/a

## Hotspots

| File | LOC | Module |
|---|---:|---|
| src/api/handlers.py | 1,240 | src/api |

## Removal candidates

> Heuristic only. Verify dynamic imports, reflection, route conventions, and stored entry points before deleting.

| File | Module | Reason |
|---|---|---|
| src/legacy/old.py | src/legacy | basename not referenced elsewhere |

## Decoupling candidates

| Module | Signal | Evidence |
|---|---|---|
| src/api | cycle | src/api -> src/core -> src/api |
| src/shared | high fan-in | 14 modules import it |

## Duplicate report

- Duplicate lines: 2.1% (8-line windows, min 2 files)
- Top pairs:
  - src/a.py <-> src/b.py (120 lines)
<!-- repo-map:end -->
````

Section by section:

- **Snapshot** — module, file, and LOC counts, language mix, duplicate ratio.
  One screen, no interpretation.
- **Module inventory** — one row per module at `--module-depth`. Fan-in and
  fan-out are the decoupling signals.
- **Dependency graph** — Mermaid, `consumer --> provider`.
- **Cycles** — one real cycle path per strongly connected component with two
  or more modules. "None" means none found by static imports, not none exist.
- **Hotspots** — files above `--max-file-lines` (default 400), capped at the
  20 largest.
- **Removal candidates** — heuristic leads. Verify before deleting.
- **Decoupling candidates** — cycle, high fan-in, high fan-out, large module.
- **Duplicate report** — only with `--dupes`; the top 10 pairs are listed.

### Manual sections

| Section | Content | Columns |
|---|---|---|
| Header | Owner, last verified, scope, review cadence | Field, Value |
| Feature inventory | What a user or operator can do, and what it touches | Feature, Modules, Entry points, LOC, Depends on, Used by, Status |
| Module decisions | One verdict per module, with evidence | Module, Verdict, Evidence, Owner, Next review |
| Open questions / risks | What the map cannot answer yet | #, Question or risk, Owner, Due |
| Change log | What changed in the map and why | Date, Change, By |

Column semantics, status vocabulary, and metric definitions live in
`references/map-schema.md`. Start from `templates/architecture-map.md`.

## Decision Rules

Every verdict needs evidence — a command with its result, an entry-point
trace, or a metric from the generated block. A verdict without evidence is a
guess.

**Remove** — all four must hold:

1. No entry point reaches it: trace every route, command, job, handler, and screen.
2. No dynamic consumer: search the module name and its public symbols as
   strings; check plugin and route conventions, DI registration, config keys,
   templates, and names stored in the database.
3. No owner and no open work item references it.
4. Its tests, if any, test only itself.

*Evidence:* the trace, the search commands with their results, and the owner
check.

**Decouple** — any one signal:

- It sits in a cycle; the cycle path is the evidence.
- Fan-in ≥ 5 and it has no single stated responsibility; list its importers.
- Fan-out ≥ 10; list its imports.
- Module LOC ≥ 5,000; split by responsibility.
- It breaks a declared layering rule (domain importing infrastructure, one
  feature importing another's internals).
- A change to it forces edits in ≥ 3 unrelated features.

*Evidence:* the cycle path, the importer or import list, or the violated rule.

**Keep** — all four:

- Reachable from a production entry point.
- Has an owner.
- No cycle and no layering violation.
- At least one test fails when its contract breaks.

*Evidence:* the entry-point trace and the test path.

**Rewrite** — all three:

- A hotspot file above the threshold, or a module that cannot be tested
  without a live external system.
- Fan-in ≥ 3, so its shape matters to others.
- It mixes at least two concerns that change for different reasons (I/O,
  domain rules, persistence, formatting).

*Evidence:* file, LOC, fan-in, and the concern list. A rewrite is a project
with a budget and an owner, not a cleanup batch.

**Insufficient evidence** — verdict `keep`, evidence `unproven: name the
missing check`, plus an open question with an owner and a due date. Never
leave a module unclassified.

Thresholds are defaults. Record any change to them in the change log so the
next reviewer reads the same rules.

## Pitfalls

- **Stale map** — worse than no map, because people trust it. A map older
  than the last structural change is a lie.
- **Map as a screenshot** — a diagram without tables, evidence, or dates
  cannot be diffed, checked, or reviewed.
- **LOC as a target** — LOC is a signal, never a goal. Deleting lines is not
  the objective; a smaller file that hides the same complexity is not progress.
- **Deleting dynamic consumers** — reflection, string imports, route
  conventions, plugin directories, DI containers, templates, migrations, and
  stored entry points are invisible to a text search. No match is a lead, not
  proof.
- **Confusing feature and module** — a feature is what a user can do; a module
  is a directory. One feature spans many modules, one module serves many
  features.
- **Over-grouping** — too shallow a `--module-depth` merges sibling packages
  into one module and hides the graph; too deep produces noise. Two levels is
  the default for a reason.
- **Generated and vendored noise** — `node_modules`, `dist`, `build`,
  `vendor`, `.venv`, generated clients, lockfiles, and minified assets inflate
  every metric. Exclude them.
- **Map without owners** — a row without an owner is nobody's job and will be
  stale by the next review.
- **Treating the removal list as a delete list** — the script is a text-level
  heuristic; it cannot see runtime reachability.
- **Trusting inferred links** — a dashed link comes from libraries in use,
  not from observed traffic. Verify it, then declare or curate it.
- **A distributed map without the devices** — radios, serial buses, and
  cloud resources outside the repo are invisible to the scanner. Curate them
  or the System view lies by omission.
- **Detail creep in the runtime view** — config values and schemas turn a
  principles view into the code it was meant to replace.
- **Counting test LOC as product LOC** — tests are evidence, not surface
  area. Exclude test roots from the feature inventory, or report their LOC
  separately; the generated module inventory includes them unless excluded.

## Verification

- [ ] The map exists at the agreed path and is under version control
- [ ] The generated block sits between the markers and `--check` exits 0
- [ ] Every module in the generated inventory has exactly one row in module decisions
- [ ] Every `remove`, `decouple`, and `rewrite` row carries evidence (command + result, or trace)
- [ ] Every feature row has at least one entry point and a status; no production entry point is unassigned
- [ ] The dependency graph was regenerated after the last structural change and renders
- [ ] Every row has an owner and a next review date
- [ ] `Last verified` is within the review cadence
- [ ] CI fails on a deliberate drift and passes again after reverting it
- [ ] `site_gen.py --check --strict` exits 0; the System view lists every deployable unit, with curated entries for anything not visible in code
- [ ] Every Runtime tier shown matches what is actually deployed (imports are evidence, not proof)

## Related Skills

- `layered-documentation` — the map is part of the L3 working reference;
  layered docs explain it to other audiences.
- `anti-slop` — the rules that keep the code the map describes from rotting
  while you work.
- `slop-cleanup` — the bounded campaign that executes the removal candidates
  this map proves.
- `bug-hunting-loop` — lock behavior with tests before a decoupling or
  rewrite touches it.
- `commit-discipline` — map changes land in the same green commit as the
  structural change.
