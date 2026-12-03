# Existing-State Scenario Patterns

Scenarios against a deployment holding pre-existing, older, or corrupted
data (the `existing.*` class) pin contracts fresh-install suites never
exercise. Use this list when writing or reviewing one: check the scenario
against every pattern its object touches before calling it complete.

## A read must not be a write

- Two identical reads of the same stored row return identical bodies,
  compared field by field on the stored object — not whole-body: routes
  that echo the presented token or session make a whole-body comparison
  assert about things the case is not about.
- A handler that stamps `updated_at`, rewrites a settings blob, or
  defaults a new field on read turns every browser reload into a write.

## Older rows normalize stably

- A row written by an older build (only the keys it knew) reads with all
  declared keys present at their defaults; the read adds them instead of
  failing on the missing ones, and stamps documented defaults (e.g. a
  default profile image).
- Normalization is idempotent: a no-op save of the normalized read must
  not rewrite the row. A save that re-normalizes differently oscillates
  and rewrites on every round-trip.
- Retired keys stay retired: a write must not resurrect a key an older
  build retired.

## Feature-gated scenarios pin both worlds

- A scenario for a permission-gated feature reads the caller's own
  permissions first. When the feature is off, pin the refusal contract
  (create/add answers 403 and stores nothing) and return — the suite
  must pass on deployments with the feature off, not only on.
- A permission-gated destructive operation pins BOTH branches: the
  refusing branch (the refusal deleted nothing — verify with a read)
  and the destructive branch (the contents are actually gone). Which
  branch runs depends on the deployment's permission state; pinning only
  one leaves half the deployments unpinned.

## Bulk operations preserve flags they do not own

- A bulk archive/move/update must not clobber flags it was not asked to
  change: pinning survives a bulk archive. A clobbering UPDATE silently
  rearranges the sidebar on the next load.

## Revocation ends every read path

- Revoking a grant ends EVERY read path — the shared-with-you list, the
  snapshot-by-share-id route, and the direct open — not only the list.
  Each path is a separate route with its own check; pin each refusal.

## Uniqueness is scoped and released

- Pin the scope of a unique key explicitly: deployment-wide uniqueness
  means another account's duplicate is refused too — a per-account check
  passes while the deployment-wide contract breaks.
- Deleting the holder releases the key: recreating with the same key
  succeeds after the delete. Uniqueness that survives delete blocks the
  second creator forever.
- Charset validation is part of the contract: a key containing
  characters the format forbids is a 400, never a stored row.

## Corrupted stored state reads calmly

- Deleted messages leave stored graphs with a dangling `currentId` or
  cyclic `childrenIds`. The read answers calmly (no 500, no hang),
  preserves the surviving messages, and the list still shows the row —
  the page walks the graph defensively.
- A row with `history: null` but a `messages` list keeps both: `history`
  stays null (not coerced to an empty object) and the message list
  survives. A server that drops `messages` when `history` is absent
  leaves the page with nothing to show.
