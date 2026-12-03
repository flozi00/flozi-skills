# Migration Data-Path Tests

How to test a data-backfill migration — the code that transforms legacy rows
at upgrade time. The schema-diff and chain-integrity tests run on empty
databases and never execute the transformation, so the backfill's defensive
branches are otherwise untested.

## Establish what is reachable before seeding

Parse the whole chain first; reading one migration's `down_revision` is not
enough.

- Build the DAG from the versions directory (`revision` + `down_revision`
  per file) and topologically sort it. Run
  `scripts/alembic_chain_order.py <versions_dir> <revision>...` instead of
  hand-parsing. The `down_revision` annotation is often
  `str | Sequence[str] | None`: capture everything after `=` and extract the
  quoted ids. An annotation-specific regex silently fragments the DAG into
  dozens of fake heads, and every order conclusion built on it is wrong.
- An ancestor migration may already normalize the hostile shape you were
  about to seed (broken JSON turned into null, legacy columns converted).
  Walk the requested revision's ancestor chain and seed only shapes that
  still exist at that revision.
- The production column type is itself a guard: a JSON column rejects
  invalid JSON at write time, so "malformed value in a JSON column" is
  unreachable there even without an ancestor cleanup. State in the test's
  docstring why each excluded shape cannot occur.

## Seed every defensive branch the transformation has

One row per outcome-changing shape, not a sample:

- absent vs. null vs. empty container for the payload column
- payload that is valid JSON but the wrong shape (list where a dict is
  expected, string where a dict is expected)
- entries missing a required field
- unit edges on numbers (milliseconds vs. seconds), out-of-range and
  non-numeric values falling back to the migration's own "now"
- the skip filters (pseudo-owners, soft-deleted rows) and NULL-owned rows

Assert both directions: skipped rows stay skipped, and good rows land with
converted values and preserved links (parent references, composed ids).

## Exercise the batch boundary cheaply

Backfills flush in batches. Monkeypatch the module's batch constant down to
a handful instead of generating thousands of fixture rows — the flush path,
the per-batch accounting, and the final partial batch all execute.

## Beware fetch-time deserialization

A typed column shim (`sa.column('x', sa.JSON())` in an Alembic data shim)
applies its deserializer when the row is READ. A malformed TEXT seed value
then crashes in the result processor — outside the migration's own
try/except — and looks like a migration bug. If a seed value cannot parse,
the crash is in the test's premise, not the code under test.

## Window analysis for installed side effects

When a revision installs side effects (triggers, functions, scheduled jobs)
and a later revision retires them, list every revision between the two
topological positions and check each `upgrade()` for `drop_table`,
`rename_table`, and `batch_alter_table` touching the affected tables:

- a table drop takes its triggers with it; a rename leaves the new table
  untriggered; a batch rebuild that drops and recreates under the same name
  silently loses the trigger
- `DROP TRIGGER IF EXISTS name ON "table"` fails when the table itself is
  gone — `IF EXISTS` guards the trigger, not the table
- verify the retire revision's name enumeration matches what the install
  revisions actually created (a shared naming helper is evidence; a copied
  name list is a drift risk)
- a drop that looks destructive is often a batch rebuild: check for the
  matching `rename_table` back or a `create_table` of the same name before
  calling a table retired

## Running the test when the project environment is incomplete

If the project's pytest conftest needs dependencies the host lacks, build a
throwaway venv under the scratch directory, install only what the test file
itself imports (plus pytest), and run with `--noconftest` so the heavy
conftest never loads. Format with the project's configured formatter before
committing.
