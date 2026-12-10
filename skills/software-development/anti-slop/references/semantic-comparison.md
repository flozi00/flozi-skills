# Semantic Comparison Before Merging Lookalikes

Similar syntax does not establish equivalent behavior. Two helpers can be
textually near-identical and still differ in ways that matter. Compare
behavior before consolidating; merge only when every dimension below is
equivalent, or when a small extension preserves the current contract for
every caller.

## Checklist

- **Authorization scope** — who may call it, and what the check protects.
  Reordering a lookup ahead of the check can disclose existence or perform
  work that was previously refused.
- **Ownership** — whose data the code acts on, and who may mutate it.
- **Tenant / region restrictions** — per-tenant isolation and data-residency
  constraints; a shared helper must not widen either.
- **Privacy and audit coverage** — what is logged, redacted, or audited.
  Merging can drop an audit trail or start logging data one caller was
  required to keep out of logs.
- **Transaction context** — whether the code runs inside a transaction, and
  what it assumes about commit and rollback.
- **Lock boundaries** — which locks are held, for how long, and in what
  order.
- **Cache invalidation** — which keys are invalidated, when, and by whom.
- **Cancellation and resource cleanup** — how in-flight work is cancelled and
  how handles, connections, and temporary files are released.
- **Error mapping** — how failures are translated (status codes, exception
  types, retryability). Same text with a different error contract is not a
  merge.
- **Null semantics** — missing vs. explicit null vs. empty vs. false vs.
  zero. These are five different states; a helper that collapses them
  changes behavior.

## Trust boundaries

Keep independent checks where distinct trust boundaries enforce them. Two
call sites that look alike may sit on opposite sides of an authorization or
process boundary; sharing the check can move enforcement to the wrong side.

## Do not build a flag-driven generic helper

Avoid a generic helper with flags that makes each caller harder to
understand. Sharing the wrong part leaves everyone configuring exceptions:
the flags encode the differences you failed to compare, and every new caller
adds another branch. If the differences are real, keep the implementations
separate — intentional duplication that is likely to diverge is cheaper than
a helper nobody can read.
