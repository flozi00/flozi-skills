# Migration and Backfill Test Hardening

Recipes for hunting bugs in schema migrations and data backfills, and for
closing their coverage gaps. Written against Alembic-style chains (Python +
SQLAlchemy); the mechanisms generalize to any ORM migration chain.

## Find the untested data migration

- A data-transformation revision (backfill, reshape, re-encode) can ship
  with zero data-path coverage while the suite stays green: the chain/lock
  test runs every revision on an EMPTY database, so it proves the DDL
  applies and never the transformation.
- Grep the aged-upgrade fixture's seed list for the new table's name. An
  aged-upgrade test proves row survival only for the tables it seeds; a
  backfill whose source rows are absent from the seed is untested end to
  end. Extend the seed when the backfill matters, or write the dedicated
  test.
- Before writing a new test, survey the test tree for a dedicated migration
  test that already covers the revision (see the survey rule in SKILL.md).

## Seed only reachable states

- Walk the revision's ancestors BEFORE seeding a hostile legacy shape: an
  ancestor may already normalize it — a JSON-normalizing revision nulls
  broken text before a later backfill reads it, and a typed column rejects
  invalid values at write time. A seed of an unreachable shape fails in the
  test harness, not in the code, and burns a debugging cycle on a non-bug.
- Establish chain order programmatically, not by reading files in `ls`
  order: parse `revision` and `down_revision` from every `versions/*.py`,
  extract the quoted ids from the whole right-hand side of `=` (the
  annotation is often `str | Sequence[str] | None`, so a narrow regex that
  matches only one annotation form silently drops most revisions), build
  the DAG, topologically sort, and answer "did X run before Y" by position.
- Document in the test docstring why each excluded hostile shape cannot
  occur. The exclusion is part of the contract the test pins.

## ORM shims change what the migration sees

- A `sa.table()`/`sa.column(..., sa.JSON())` shim applies the JSON
  deserializer on FETCH: a broken-TEXT value raises in the result
  processor, OUTSIDE the migration's own try/except. Check where an
  exception was raised before root-causing it as a migration bug — it may
  be a seed bug.
- Column types can guarantee on the production dialect what a shim only
  declares (Postgres JSON rejects invalid JSON at write time; SQLite TEXT
  accepts anything). Seed per dialect only what that dialect can hold.

## Audit trigger-bearing machinery against batch rebuilds

- `drop_table` + `rename_table` (the batch-rebuild pattern) silently
  destroys triggers, indexes and functions bound to the dropped table; the
  renamed-in replacement has none. When auditing trigger-based machinery
  (capture, audit, watermark triggers), compute the revision window between
  the revision that installs the triggers and the one that removes them,
  and check every revision inside the window for drop/rename/batch_alter
  of a trigger-bearing table.
- A `drop_table` grep hit is not automatically a retirement: batch rebuilds
  drop and rename back within one `upgrade()`. Read the surrounding body
  and the downgrade before calling a table gone.
- `DROP TRIGGER IF EXISTS name ON "table"` fails when the TABLE is missing
  — IF EXISTS guards the trigger, not the table. Verify every
  trigger-bearing table still exists at the revision that drops the
  triggers.

## Run one migration test without the project environment

- A project conftest often pulls the full backend dependency set, while a
  single migration test needs only sqlalchemy + alembic + pytest. Create a
  throwaway venv in the scratch directory, install those three, and run
  `pytest --noconftest <file>`; keep the venv out of the repo.
- Run the repo's Python formatter (ruff/black) on the new test file before
  committing — format drift is cheap to fix locally and annoying to defer
  to CI.
