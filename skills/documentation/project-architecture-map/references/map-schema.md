# Map Schema

One schema so that two maps are comparable and a reviewer can check a verdict
instead of trusting it. The generated block follows this schema by
construction; the manual sections must follow it by discipline.

## Feature vs module

| | Feature | Module |
|---|---|---|
| What it is | A capability a user or operator can name | A directory or package that holds code |
| Boundary | Entry point + owner + reason to exist | File system + import graph |
| Count | Few (10–40 in a mid-size product) | Many (tens to hundreds) |
| Changes when | The product changes | The code is refactored |
| Lives in | Feature inventory (manual) | Module inventory (generated) + decisions (manual) |

A feature is not a directory and a module is not a feature. `billing/export`
is a module; "export an invoice as PDF" is a feature that may own
`billing/export` and `shared/pdf`. One module can serve five features; one
feature can span eight modules. When the two are conflated, the map either
lists directories as if they were products or hides the code behind a
product name.

## What counts as a feature

A row belongs in the feature inventory only if all three hold:

1. **A user or operator would recognize the name.** "Invoice export", not
   "billing utils".
2. **At least one production entry point starts it.** A route, CLI command,
   scheduled job, event handler, or UI screen. A library function with no
   caller is a module, not a feature.
3. **It has a reason to exist independent of its implementation.** If the
   only description is "the code in `src/foo`", it is a module.

Not features: layers (`api`, `core`), utilities (`shared`, `utils`),
libraries, build tooling, config flags, refactors, and test suites. A feature
behind a permanently disabled flag is still a feature — with status
`deprecated` or `dead`.

## Feature inventory

| Column | Semantics | Rule |
|---|---|---|
| Feature | Stable name a user or operator recognizes | Unique in the table; rename only with a change-log entry |
| Modules | Module paths this feature owns | Comma-separated; every path must exist in the module inventory |
| Entry points | Production entry points that start the feature | Exact route, command, job name, or file path; at least one |
| LOC | Physical LOC of the files the feature owns | Tests excluded; shared modules counted once, in the module inventory |
| Depends on | Modules outside `Modules` that this feature imports | The upward blast radius; empty means self-contained |
| Used by | Features that call this feature | `—` when nothing calls it; a feature used by nothing is a removal lead |
| Status | Lifecycle state | One value from the vocabulary below |

Rules:

- One row per feature. Every production entry point appears in exactly one
  row; an entry point in two rows means the feature boundary is wrong.
- A feature that owns more than five modules is either over-grouped or
  missing an internal boundary. Split it or record why it stays whole.
- `LOC` is a size signal, not a score. It answers "how big is this feature",
  never "how good".
- A feature with status `dead` must have a matching `remove` verdict on at
  least one of its modules, or an open question explaining why not.

## Module decisions

| Column | Semantics | Rule |
|---|---|---|
| Module | Module path from the generated inventory | Exactly one row per module; no extras, no omissions |
| Verdict | `keep`, `decouple`, `remove`, or `rewrite` | One value; no combined verdicts |
| Evidence | What proves the verdict | Reproducible: command + result, entry-point trace, or a metric from the block |
| Owner | One accountable person or team | Not a distribution list, not "everyone" |
| Next review | Date the verdict is re-checked | A date, not "quarterly" |

Rules:

- A module that appears in the inventory but not in the decisions table is
  unclassified; the map is incomplete.
- A module that appears in the decisions table but not in the inventory was
  deleted or renamed; remove the row in the same commit.
- Evidence must let a reviewer repeat the check without asking the author.
  "Looks unused" is not evidence; "`grep -rn legacy.import src/` → 0 hits,
  entry-point trace in `docs/architecture-map.md#trace-legacy`" is.
- Insufficient evidence is not a fifth verdict. Use `keep` with evidence
  `unproven: name the missing check` and open a question with an owner and a
  due date.

## Dependency edges

An edge is written `consumer -> provider` and means **the consumer imports
the provider**. `src/api -> src/core` means `src/api` imports `src/core`.
Reversing the arrow silently inverts every fan-in and fan-out reading, so the
direction is part of the schema, not a style choice.

- Granularity: module level at `--module-depth` for the generated graph;
  feature level for a curated graph.
- Mermaid ids replace every character outside `[A-Za-z0-9_]` with `_`; the
  label keeps the real path. The generator emits one node line per module and
  then the edge, so the block reads:
  `src_api["src/api"]`, `src_core["src/core"]`, `src_api --> src_core`.
- External systems are nodes prefixed `ext_` with a dashed edge:
  `src_api -.-> ext_stripe["Stripe API"]`.
- One edge per module pair, regardless of how many symbols cross it.
- A cycle is written as a real path that closes it: `src/a -> src/b -> src/a`.
  For a strongly connected component with more than two modules, the block
  shows one representative cycle through the component, not every cycle.

## Metrics

| Metric | Definition |
|---|---|
| Module | Directory prefix at `--module-depth` (default 2) that contains at least one scanned file. A leading source root (`src`, `lib`, `app`, `packages`, …) is kept as a prefix and depth applies to the remaining components, so `src/api/v1/x.py` at depth 2 is `src/api/v1`; files at the repo root belong to `(root)` |
| Files | Scanned files in the module, after exclusions. Every file with a recognised extension counts, including Markdown, JSON, YAML and TOML |
| LOC (physical) | Every line in the file, including blank and comment lines |
| Code LOC | Lines with at least one non-whitespace character outside a comment |
| Comment LOC | Lines whose first non-whitespace content starts a comment and that contain no code, plus lines inside a block comment. A line with code before or after a comment counts as code. Python docstrings count as code: they are string literals, not comments |
| Blank LOC | Lines containing only whitespace |
| Fan-in | Number of distinct modules that import this module |
| Fan-out | Number of distinct modules this module imports |
| Cycle | Strongly connected component with two or more modules. Intra-module imports are not edges, so self-loops are not reported |
| Duplicate ratio | Code lines covered by a shared N-line window (default 8) ÷ total code lines. A window is shared when it appears in at least two files after normalization |
| Hotspot | File whose physical LOC exceeds `--max-file-lines` (default 400) |

Invariants and caveats:

- `physical = code + comment + blank`. If the numbers do not add up, the
  counter is wrong, not the file.
- A line with code before or after a comment counts as code, not comment.
- Fan-in and fan-out count modules, not import statements. Importing the same
  module twice counts once.
- Normalization for duplicates: trim, collapse internal whitespace runs to one
  space, drop blank and comment-only lines. Exact copy-paste only — renamed
  variables are invisible to a line-window scanner.
- Tools disagree about docstrings, generated headers, and minified files.
  Compare one tool against itself over time; never compare two tools' numbers
  as if they were the same metric.
- LOC is a size signal. A high LOC with low fan-in is a big leaf; a moderate
  LOC with high fan-in is a load-bearing wall. The second is the risk.

## Candidates

**Removal candidate** — a file whose basename is not referenced elsewhere in
the tree. It is a lead, not a verdict: the script cannot see reflection,
string imports, route conventions, plugin directories, DI containers,
templates, migrations, or names stored in a database. Every candidate needs
the four-part removal proof before deletion: an entry-point trace, a
dynamic-consumer search, an owner check, and tests that cover only the
candidate itself.

**Decoupling signals** — the generated block reports four:

| Signal | Meaning | Typical fix |
|---|---|---|
| `cycle` | The module is the first module of a strongly connected component; one row per cycle | Extract the shared contract into a third module, or invert one edge |
| `high fan-in` | Many modules import it | Split by responsibility, or make the contract explicit and stable |
| `high fan-out` | It imports many modules | It is an orchestrator doing too much; split the orchestration from the work |
| `large module` | The module reaches 5,000 LOC | Split by responsibility; a large module is a rewrite candidate when one file is also a hotspot |

A layering violation is a fifth signal that no generic scanner sees: declare
the allowed direction (for example `api -> core -> data`) and check it with an
ecosystem tool or a review.

## Status and verdict vocabulary

Feature status:

| Status | Meaning |
|---|---|
| `active` | Reachable, used, owned |
| `experimental` | Behind a flag or not yet announced |
| `internal` | Used by other features or operators, not end users |
| `deprecated` | Still reachable, scheduled for removal, has a removal issue |
| `dead` | No production entry point reaches it; removal candidate |
| `unknown` | Nobody has verified; requires an open question with owner and due date |

Module verdict:

| Verdict | Meaning | Requires |
|---|---|---|
| `keep` | Stays as it is | Reachable, owned, tested, no cycle, no layering violation |
| `decouple` | Stays, but its coupling must shrink | A named signal and its evidence |
| `remove` | Should be deleted | The four-part removal proof |
| `rewrite` | Shape is wrong, not lines | Hotspot or untestable, fan-in ≥ 3, mixed concerns, budget, owner |

## Example rows

Feature inventory:

| Feature | Modules | Entry points | LOC | Depends on | Used by | Status |
|---|---|---|---|---|---|---|
| Invoice export | billing/export, shared/pdf | `POST /invoices/{id}/export`, `cli billing export` | 1,840 | billing/core, shared/storage | reporting/monthly | active |
| Legacy CSV import | legacy/import | `cli legacy-import` | 620 | legacy/parser | — | dead |
| Admin audit log | admin/audit | `GET /admin/audit` | 410 | shared/db | — | internal |

Module decisions:

| Module | Verdict | Evidence | Owner | Next review |
|---|---|---|---|---|
| billing/export | keep | reachable from `POST /invoices/{id}/export`; `tests/billing/test_export.py` fails on contract change; no cycle | Payments | 2027-01-15 |
| legacy/import | remove | no entry point; `grep -rn "legacy.import" src/` → 0 hits outside its own tests; no owner since 2025-06 | Platform | 2027-01-15 |
| shared/pdf | decouple | fan-in 9; imports `billing/core`, which violates `shared -> feature`; importers listed in the change log | Platform | 2027-01-15 |
| admin/audit | rewrite | `admin/audit/handler.py` 1,240 LOC, fan-in 4, mixes HTTP parsing, SQL, and CSV formatting; budget in issue 412 | Security | 2027-04-15 |

## Keeping the map honest

- The block between the markers is generated. Never hand-edit it; a manual
  edit is drift that the next `--check` will flag.
- `--check` runs in CI and fails the build on drift. A ratchet that nobody
  runs is a suggestion.
- A structural change and its map change land in the same commit. A map
  update in a later commit is already stale.
- `Last verified` moves only when someone re-ran the checks, not when the file
  was touched.
- Review cadence: quarterly full pass; trigger-based after a feature lands, a
  module is removed, or an owner leaves.
- A verdict without evidence is a guess: mark it `keep` with
  `unproven: name the missing check` and open a question with an owner and a
  due date. Do not leave the module unclassified.
- Delete rows for deleted modules in the same commit. A map that lists ghosts
  teaches reviewers to distrust it.
