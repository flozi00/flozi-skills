# Tooling

Two kinds of tools produce the map: the bundled script, which is
language-agnostic and deterministic, and the ecosystem's native tools, which
understand entry points, visibility, and dynamic dispatch. Use both, for
different jobs.

## Bundled script

`scripts/repo_map.py` — stdlib only, Python 3.9+, no install, no network.

```
python3 scripts/repo_map.py [ROOT] [--out PATH] [--check PATH] [--json]
                            [--module-depth N] [--exclude GLOB]...
                            [--max-file-lines N] [--dupes] [--no-graph]
                            [--version]
```

| Flag | Effect |
|---|---|
| `ROOT` | Tree to scan; defaults to the current directory |
| `--out PATH` | Write or update the block in `PATH`, preserving everything outside the markers; creates parent directories |
| `--check PATH` | Compare the generated block with `PATH`; exit 1 on drift, 2 on a missing file or markers |
| `--json` | Machine-readable output instead of Markdown |
| `--module-depth N` | Directory depth for module grouping; default 2 |
| `--exclude GLOB` | Skip a path; repeatable, case-sensitive |
| `--max-file-lines N` | Hotspot threshold; default 400 |
| `--dupes` | Add the duplicate-line-window report |
| `--no-graph` | Omit the Mermaid graph (large repos, or when a curated graph replaces it) |
| `--version` | Print the script version and exit |

Exit codes: `0` ok, `1` drift, `2` usage or I/O error. `--check` reads the
existing block and keeps the duplicate report if the file already has one, so
the CI command does not need to repeat `--dupes`.

Typical runs:

```
# first map
python3 scripts/repo_map.py . --out docs/architecture-map.md --dupes

# CI ratchet
python3 scripts/repo_map.py . --check docs/architecture-map.md

# monorepo package
python3 scripts/repo_map.py packages/api --module-depth 3 \
  --exclude generated --out docs/api-map.md
```

The output is deterministic: same tree, same block, no timestamps. That is
what makes `--check` usable as a gate.

What it cannot see: reflection, string imports, route conventions, plugin
directories, DI containers, templates, migrations, and names stored in a
database. Its removal list is a lead, never a verdict.

### Supported languages

The scanner is data-driven: one registry maps extensions to a language, its
comment syntax, and an import parser. Adding a language is a registry entry,
not a code path.

| Language | Extensions | Import forms resolved |
|---|---|---|
| Python | `.py`, `.pyi` | `import a.b`, `from a.b import c`, relative `from . import x`, parenthesised multi-line imports |
| TypeScript / JavaScript | `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs` | `import ... from`, `export ... from`, `require()`, `require.resolve()`, dynamic `import()`, side-effect `import 'x'`, `tsconfig`/`jsconfig` `baseUrl` + `paths`, `$lib/`, `@/`, `~/` |
| Svelte / Vue / Astro / MDX | `.svelte`, `.vue`, `.astro`, `.mdx` | The same JS/TS forms inside `<script>` |
| Go | `.go` | single and block `import`, aliased/blank/dot imports |
| Rust | `.rs` | `use crate::`, `super::`, `self::`, brace groups, `as` aliases, external crates |
| Java / Kotlin / Scala | `.java`, `.kt`, `.kts`, `.scala` | `import a.b.C` |
| C# | `.cs` | `using A.B;`, `global using`, `using static` |
| C / C++ | `.c`, `.h`, `.cc`, `.cpp`, `.cxx`, `.hpp`, `.hh` | `#include "x"` and `#include <x>` |
| Ruby | `.rb` | `require`, `require_relative`, `load` |
| PHP | `.php` | `require`/`include`, `use A\B`, `use function`/`use const` |
| Shell | `.sh`, `.bash`, `.zsh`, `.ksh`, `.ps1` | `source`, `.` |
| Swift | `.swift` | `import Module`, `@testable import`, `import struct/class/enum ...` |
| Dart | `.dart` | `import`/`export 'package:...'`, relative imports |
| Elixir | `.ex`, `.exs` | `import`/`alias`/`use`/`require` with CamelCase→snake_case |
| Lua | `.lua` | `require('a.b')` |
| R | `.r` | `source("x.R")` |
| Perl | `.pl`, `.pm` | `use A::B`, `require A::B` |

Markdown, JSON, YAML, TOML, SQL, HTML, XML, CSS, Proto, Gradle, TeX, Erlang,
INI, GraphQL, and Terraform are counted for LOC and the language mix but have
no import parser. A module edge is only created when the specifier resolves to
a scanned file or module; unresolved imports are ignored, never guessed.

## Choosing the tool

| Job | Use |
|---|---|
| Snapshot, module inventory, fan-in/fan-out, CI ratchet | Bundled script |
| Confirming a removal candidate | Native dead-code tool + runtime check |
| Precise cycle path in one language | Native cycle tool |
| Layering rules (domain must not import infrastructure) | Native rule tool (`import-linter`, `dependency-cruiser`, ArchUnit, `deptrac`) |
| Duplicate detection across renamed variables | `jscpd` or PMD CPD |
| Comparing two repos or two languages | Bundled script (same metric definitions) |

Rule of thumb: the bundled block is the map's skeleton and its ratchet; native
tools supply the evidence behind each verdict.

## Matrix

| Ecosystem | LOC | Dependency graph | Cycles | Duplicates | Dead code |
|---|---|---|---|---|---|
| Generic | `tokei`, `cloc`, `scc` | `git ls-files` + script | script | `jscpd` | — |
| Python | `tokei` | `pydeps` | `pydeps --show-cycles`, `pylint`, `import-linter` | `jscpd` | `vulture`, `ruff` |
| JS/TS | `tokei` | `madge`, `dependency-cruiser` | `madge --circular` | `jscpd` | `knip`, `ts-prune` |
| Go | `tokei` | `go list`, `go mod graph` | compiler (build error) | `dupl` | `staticcheck`, `deadcode` |
| Rust | `tokei` | `cargo modules`, `cargo tree` | Cargo (crate level), `cargo modules` (module level) | `jscpd` | `cargo udeps`, `cargo machete` |
| JVM | `tokei` | `jdeps`, `mvn dependency:tree` | ArchUnit, `jdeps` + graph tool | PMD CPD | PMD, SpotBugs, detekt |
| .NET | `tokei` | `dotnet list reference` | MSBuild (build error) | `jscpd` | Roslyn analyzers |
| Ruby | `tokei` | `bundle viz` | `bundle viz` + review | `flay` | `debride` |
| PHP | `tokei` | `composer show --tree` | `deptrac` | `phpcpd` | PHPStan, Psalm |

## Exact commands

### Generic

```
tokei .
cloc . --exclude-dir=node_modules,vendor,dist,build,.venv,__pycache__
scc .
jscpd .
git ls-files
```

### Python

```
tokei .
pydeps src --max-bacon 2 --cluster
pydeps src --show-cycles
pylint --disable=all --enable=cyclic-import src
lint-imports
vulture src --min-confidence 80
ruff check --select F401,F841 src
jscpd src
```

`import-linter` reads contracts from `.importlinter`; a layers contract is the
cheapest way to make a layering rule checkable. `pydeps --max-bacon 2` keeps
the graph readable; raise it only when a path is missing.

### JavaScript / TypeScript

```
tokei .
npx madge --extensions ts,tsx --ts-config tsconfig.json src
npx madge --circular --extensions ts,tsx src
npx depcruise --validate .dependency-cruiser.cjs src
npx depcruise --output-type dot src | dot -T svg > deps.svg
npx knip
npx jscpd src
```

`madge` is the quick look; `dependency-cruiser` is the rule engine. Keep the
rules file in the repo so the layering check runs in CI.

### Go

```
tokei .
go list -f '{{.ImportPath}}: {{range .Imports}}{{.}} {{end}}' ./...
go list -deps ./...
go mod graph
staticcheck -checks U1000 ./...
deadcode ./...
gocyclo -over 15 .
dupl -t 100 .
```

Go rejects import cycles at package level, so a cycle is a build error, not a
finding. `go list` failing is the cycle report.

### Rust

```
tokei .
cargo modules dependencies --lib
cargo modules structure --lib
cargo tree
cargo udeps
cargo machete
cargo clippy -- -W clippy::too_many_lines
jscpd .
```

Cargo rejects cycles between crates. Cycles between modules inside one crate
are legal and `cargo modules` shows them. `cargo udeps` needs a nightly
toolchain; `cargo machete` finds unused dependencies on stable.

### JVM

```
tokei .
jdeps -summary -recursive build/classes/java/main
jdeps --dot-output build/jdeps build/classes/java/main
mvn dependency:tree
gradle dependencies
pmd cpd --minimum-tokens 100 --dir src/main/java --language java
```

`jdeps` sees bytecode, so it catches reflective wiring that source scans miss.
For layering and cycles, an ArchUnit test is more precise than a graph dump.

### .NET

```
tokei .
dotnet list reference
dotnet list package --include-transitive
dotnet format analyzers --verify-no-changes
jscpd .
```

Project reference cycles are an MSBuild error. Roslyn analyzers (IDE0051,
IDE0052, CA1823) cover unused members; `dotnet format analyzers` runs them
without an IDE.

### Ruby

```
tokei .
bundle viz --file=deps.png
rubocop --only Lint/UselessAssignment,Lint/UselessMethodDefinition
debride lib
flay lib
```

`bundle viz` graphs gems, not files. For file-level cycles, generate the graph
from `require` statements or use a runtime trace.

### PHP

```
tokei .
composer show --tree
composer depends acme/billing
deptrac analyse
phpstan analyse
phpcpd src
```

`deptrac` is the layering and cycle tool; `composer depends` answers "who
needs this package" in one command.

## Caveats

- **Exclusions must match.** If the script excludes `dist/` and `tokei` does
  not, the two LOC numbers differ and the map loses credibility. Keep one
  exclusion list and pass it to both.
- **Static dead-code results are weaker in dynamic languages.** Python,
  Ruby, and PHP resolve names at runtime; a "no references" result is a lead.
  Check the route table, the plugin registry, and the logs before deleting.
- **Generated code distorts every metric.** Generated clients, protobuf
  output, ORM migrations, and minified assets belong in `--exclude`, not in
  the hotspot list.
- **Monorepos need a scope decision.** Either one map per package or one map
  with `--module-depth 3`; mixing both produces modules that are not
  comparable.
- **Native tools change their output format.** Pin versions in CI when the
  output feeds a gate; the bundled block is stable by design, the native
  reports are not.
