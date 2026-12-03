---
name: bug-hunting-loop
description: "Hunt bugs adversarially: chains, edge cases, E2E flows."
license: MIT
compatibility: Any language and stack; works best with a test runner, CI, and a way to observe state at boundaries.
metadata:
  author: Florian Zimmermeister (flozi00)
  version: "0.1.0"
---

# Bug Hunting Loop

Tests prove what you thought of. Bug hunting finds what you didn't. This is
the standing loop for adversarial bug discovery: enumerate the bug classes
that escape normal tests, trace chained scenarios across boundaries, walk
whole end-to-end flows, and turn every found bug into a permanent guard.
Probability is not a filter — reachability is. If a state is reachable, it
is a bug candidate, however unlikely.

Examples are illustrative; the discipline is language- and stack-neutral —
apply it to any runtime, framework, or datastore.

## When to Use

- After a feature is implemented, before release.
- When asked to harden, audit, or "find all the bugs".
- After a bug escaped to production (find its siblings).
- Before a risky migration or refactor.
- **When NOT to use:** reproducing one known bug (use systematic-debugging);
  pure code-style review (use anti-slop).

## The Loop (repeat until the budget is spent)

1. **Map the surface.** Entry points, actors, owned state, irreversible
   effects, invariants. Read callers and consumers, not just the changed
   file. Read the user-facing documentation the change ships with too:
   every behavioral claim in a welcome guide or help text is a testable
   assertion — trace it to the code path that enforces it (follow the
   permission/gating chain symbol by symbol, not just the nearest check);
   a claim with no enforcing code is a bug no test suite catches.
2. **Enumerate bug classes** with the checklist below — do not sample. Let
   the project's own escape history aim the hunt: tally the escape codes in
   its bug ledger or incident log and start with the dominant class —
   historical escapes repeat until their class gets a guard.
3. **Form hypotheses as causal traces:**
   `precondition → operation A → changed state → operation B → violated
   invariant → consequence`. Name the symbol at each link and the ordering
   that makes it reachable.
4. **Prove with the smallest behavioral test** that goes red on unchanged
   code first. Mock external systems, never the link under test. Run the
   new test file with the narrowest local runner that works on this host
   before committing; if the host forbids local runs, name the CI job that
   must prove the change instead of implying it passed.
5. **Fix at the earliest sound enforcement point**, then check siblings for
   the same class.
6. **Record the escape:** which bug class, why the existing tests missed
   it, and the guard that now fails without the fix.

## The Bug-Class Checklist (enumerate, don't sample)

**Input boundaries**
- absent vs. null vs. empty vs. false vs. zero — when their meaning differs
- an optional-with-default request field splits three ways and all three
  need pinning: absent takes the default, an explicit null is refused with
  the field's own guidance (a mistake worth reporting, not a shorthand for
  the default), and an out-of-range or wrongly-typed value is refused with
  the same field path — the gate that catches the collapsed absent-null
  pattern does not catch the field silently becoming required or the
  default drifting
- boundary values: 0, 1, -1, max, max+1, empty string, whitespace-only
- unicode: combining characters, RTL, emoji, zero-width, normalization
- oversized input, deeply nested structures, duplicate keys
- encoding: UTF-8 vs. latin-1, BOM, invalid byte sequences
- numbers: integer overflow, float precision, rounding, currency units

**State and ordering**
- concurrent writes to the same object; lost updates
- read-modify-write without a lock or compare-and-swap
- stale snapshots; cache invalidation; TTL edges
- partial failure: half-written state, orphaned rows, leaked files
- retry/idempotency: double-submit, replay, at-least-once delivery
- cancellation: work continues after the caller gave up
- child process liveness: detect death by wait(), never by pipe EOF —
  descendants keep the pipe open after the direct child dies; a supervisor
  owning wait() (TERM → grace → kill → reap) independent of the transport
  wakes every waiter, and its handle stays in its slot until joined so a
  cancelled close cannot detach the cleanup
- abandoned await: a select whose cancel/timeout branch wins skips the
  operation's reply, so the operation may only be queued, never run;
  cleanup that then clears the operation's state entry on the assumption
  it settled drops the effect — delegate it to the path that awaits the
  reply (bounded) before tearing down the transport that would flush it
- restart mid-flow: what survives, what is lost, what is duplicated

**Time**
- timezone conversion, DST transitions, leap seconds, clock skew
- "now" captured once vs. re-read; expiry boundaries (exactly at TTL)
- scheduled jobs overlapping; long-running work crossing midnight/month-end

**Authority and visibility**
- every route reaching the same capability (sibling paths)
- ownership checks on read AND write; admin vs. owner vs. anonymous
- revoked/inactive accounts in an already-open session
- fields leaking through errors, logs, exports, or list endpoints
- existence hiding: a write or delete on an object outside the caller's
  own list answers 404, not 403 — the status itself must not confirm the
  object exists to a non-owner; and the refusal must be indistinguishable
  from the missing-object refusal (same status, same detail body) — pin
  the equality with a same-refusal assertion, because a foreign read that
  answers a richer error than an unknown id confirms the id exists. The
  credential variant is the same class: a wrong password and an unknown
  address must answer identically, or sign-in enumerates accounts

**Contracts and versions**
- old data read by new code; new data read by old code (rollback)
- stored formats, wire contracts, enum additions, renamed keys; when a
  feature adds a status/reason enum, diff the frontend's union against
  the backend's serialization variant by variant, and give older peers
  a fallback (classify by stable text when the field is absent) — a
  missing variant renders as undefined, a missing fallback breaks
  against the previous deploy
- config drift: stored value vs. default vs. missing; a policy-
  constrained value (zone tier, allowlist, quota) needs enforcement at
  BOTH write time (the setter refuses an invalid value) and read time
  (the consumer re-checks, catching drift between save and use) —
  write-time alone lets a later environment change silently break the
  feature, read-time alone lets an admin save a value that silently
  disables it
- import/restore paths: rows from another account or deployment import
  instead of refusing (foreign references drop to their unfiled/default
  form) and zero/epoch-0 timestamps heal to "now" — both are what makes
  a backup restorable instead of dead on arrival

**Resources**
- unbounded growth: caches, queues, listeners, subscriptions, maps
- exhaustion: file descriptors, connections, memory, disk
- rate limits and quotas at the boundary, not after the work

## Chained Scenarios (multi-hop)

Individually correct operations can compose into a violation. For each
candidate chain:

- Follow the real path: trigger → validation/authorization → dispatch →
  background work/stream → persistence/cache → user-visible result.
- Include async callbacks, replay/reconnect, alternate entry points, and
  sibling consumers of shared helpers.
- **Challenge the chain before calling it a bug:** is a guard, transaction,
  cancellation check, or reconciliation step already breaking it? Search
  for counterevidence. Never manufacture a chain by joining unreachable
  states. A UI-only guard is not a missing server invariant when the
  server deliberately supports the path end to end (persistence skips,
  billing, event handling) — then the guard is a product choice, not an
  unenforced rule; say so instead of filing a governance gap.
- Test the linked operations through their final consequence — helper
  tests that each pass prove nothing about the chain.

## End-to-End Flows

Walk whole user journeys, not just units:

- success path with real persistence across every step
- refusal path: the operation is denied AND no side effect happened
- recovery path: failure mid-flow, retry, resume, rollback
- restart mid-flow: state survives or fails cleanly, never half-applied
- second actor interleaving: another user/session changes state between steps

## Test Suite Reinforcement

- Build an explicit matrix: operation × actor/state × boundary × expected
  result and side effects. Name deliberate exclusions.
- Cover **desired AND undesired behavior**: not only "it works" but "it
  refuses, and nothing forbidden happened".
- Red-to-green evidence: the new test must fail on the pre-fix code for
  the intended reason — a compile error or missing fixture is not a
  reproduction.
- Use barriers, channels, or injected clocks for ordering — never sleeps.
- Assert forbidden side effects stay absent (no outbound call, no write,
  no audit gap), not just the happy result.
- A pattern gate (lint or compile check) guards the pattern, not the
  behavior: pin the behavior contracts a fix presupposes with a test in
  the same commit.
- No test theater: no source-text checks, no implementation mirroring, no
  duplicate tests to hit a count.
- Survey the whole test tree before claiming a coverage gap — a module
  with zero inline tests often has a full integration suite in `tests/`;
  extend the existing suite instead of duplicating assertions.
- Verify the helper contracts and producer shapes a scenario depends on,
  derive every expected value from the handler's actual branch order, and
  static-check a fresh draft (imports, route-template labels, compound
  comparisons) before committing it.
- The full catalog of reinforcement patterns — refusal canaries,
  route-wide lifecycle assertions, positive controls, gate-order probes,
  fixture fidelity to the real producer, provider-boundary and budget
  rules, registration-contract pins — lives in
  `references/test-suite-reinforcement.md`.
- Migration and backfill hardening has its own recipe — chain-order checks,
  reachable-shape seeding, trigger-vs-rebuild audits:
  `references/migration-tests.md`.
- Backward-compatibility ("existing-state") scenarios have their own
  pattern list — read-not-write, older-row normalization, feature-gated
  both-worlds, bulk flag preservation, revocation paths, uniqueness scope
  and release, corrupt-state calm reads:
  `references/existing-state-scenarios.md`.

## Recurring review loop

When the hunt runs as a scheduled loop over an existing suite, each wakeup
is one bounded unit, not a fresh hunt: check the watched pipeline for new
failures first, then take the next unreviewed file or scenario and review
it against the checklist and reinforcement rules above — reviewing existing
tests against the contract classes finds the gaps the suite's own author
left. Pick each new surface by uncovered routes rather than file size,
and grep the candidate for its route registrations before committing to
it — an in-process bridge with no HTTP routes is only exercisable
through real agent turns and cannot carry a pure-API scenario. Report
per iteration in the user's language: pipeline status, the
file reviewed with line ranges and quoted code-anchor comments as evidence,
findings or a clean bill, then the commit stack state (what is local and
unpushed) and what remains unreviewed, so the next wakeup resumes without
re-reading. A module too large for one wakeup's full read still gets a
targeted choke-point pass — the entry gate that resolves scope or
ownership, the allowlist that keeps a capability from being re-exported,
the options validation, and the determinism points a digest or sort
depends on — and is then reported as partially reviewed (choke points
only) so the next wakeup knows a full read remains. When a sweep of a
file set completes, say so explicitly and
name the next phase — the loop needs a visible frontier.

Triage a CI test failure before writing any fix: pull the job log tail
first (from the end) for the failure summary and pass counts, then window
backwards through the log grepping for the failing test's name to locate
its panic message — the summary alone rarely carries it — and strip ANSI
escapes while processing. Read the failing test at the pushed commit
(`git show origin/<branch>:<path>` around the panic line), never at the
working tree: a panic line number refers to the CI's file version, which
local unpushed commits may have already shifted. Before diagnosing
deeper, check whether the local tree already contains the fix
(`git log origin/<branch>..<branch> -- <file>`, then diff the failing
assertion): a lane working locally ahead of the push routinely carries
it, and the task becomes verifying that fix's premise against the fixture
instead of authoring a second one. An assertion that contradicts the
test's own fixture — expecting a field to be absent when the fixture's
default table always populates it — is a test-premise bug, not a product
bug; verify the premise against the fixture and its sibling tests before
treating the failure as a regression. Parse a checks job's own summary
line first when it prints one (per-checker pass/fail flags) to learn
WHICH checker failed before grepping the log. A push carrying several
lanes' commits can fail both checks jobs at once with findings from
different lanes — triage each finding to its owning file before acting:
a mechanical fix in a file with no other-lane uncommitted edits whose
lane's last commit predates the finding is yours to apply (verify every
caller first), but a finding inside a lane's actively-repaired file is
pinned for that lane — verify their fix landed in the tree (grep the
fixed shape at the reported line) instead of authoring a competing one,
and commit only your own files.

Audit
verdicts have their own lens checklist — the auth ladder, refusal shapes,
crypto, logs, state changes, filesystem walks, the both-ends rule for
bridge policies, and verdict discipline:
`references/module-audit-lenses.md`.

## Budget and Stopping

- A hunt is a bounded pass, not an endless sweep. Define the surface and
  the budget up front.
- Record residual candidates explicitly as unproven — never claim
  whole-project correctness.
- A class with three or more escapes sharing one cause deserves a
  systematic guard (lint rule, shared test harness), not another point fix.

## Pitfalls

- **Happy-path-only testing** — the refusal and recovery paths are where
  bugs live.
- **Mocking the link under test** — you then test the mock, not the bug.
- **Sleeps instead of synchronization** — flaky tests hide real races.
- **Fixing the symptom** — a guard that hides the final error while
  leaving corrupt state is incomplete.
- **Sampling instead of enumerating** — the sibling path you skipped is
  the one that leaks. Enumerate every condition in the guard (origin,
  marking, nesting, error, no-change) and give each outcome-changing
  combination its own test; the happy path plus one refusal is not
  enumeration.
- **Trusting the comment over the code** — an ordering invariant stated in
  a comment ("this has settled by here") that the code does not implement
  is the bug itself; trace the actual await and branch order.
- **Probability as a filter** — "unlikely" is not "unreachable".
- **Trusting a fuzzy patch on prose** — a context-matched edit on markdown
  can shift its boundary and inject artifacts (a stray table pipe, a
  duplicated clause); read the returned diff before committing. The code
  variant bites harder: a large multi-line insertion into a deeply nested
  file can come back with its indentation collapsed and the syntax broken
  — read the diff, run the file's syntax check after any large insertion,
  and repair a mangled block with a scripted line-range splice
  (deterministic) instead of stacking a second fuzzy patch on top. For
  a large block into a deeply nested file, splice from the start: assert
  the anchor line's exact content in the script, splice by line range,
  then run the syntax check — the collapse is silent until that check
  runs.
- **Formatting a file the project never formatted** — before running the
  project formatter over a ledger/doc/config file, probe whether the
  pre-existing file is formatter-clean (stash the edit, run the formatter's
  check mode, restore). If it is not clean, CI does not enforce formatting
  there and a formatter write turns a 13-line edit into a 900-line reformat
  that collides with parallel lanes — revert and apply the edit surgically
  in the file's own style.
- **Staging a shared file wholesale** — when a parallel lane owns
  uncommitted edits in a file you must also edit, `git diff` the file,
  split the hunks, and `git apply --cached` only yours before committing;
  a wholesale `git add` ships the other lane's half-done work under your
  message. When the shared file is a list the foreign-check itself greps
  for (a contract regex's prefix alternation), a match inside your own
  hunk is benign — the check hunts foreign hunks, not foreign strings;
  read where each match sits before reverting.
- **Unbounded hunts** — a hunt without a budget becomes an endless sweep
  that never ships.

## Verification

- [ ] Surface mapped: entry points, actors, state, invariants
- [ ] Bug-class checklist enumerated, not sampled
- [ ] Every candidate has a causal trace with named symbols
- [ ] Chains challenged for existing guards before being called bugs
- [ ] E2E flows cover success, refusal, recovery, restart
- [ ] New tests fail first on unchanged code, for the intended reason
- [ ] Forbidden side effects asserted absent
- [ ] Every fix has a guard; siblings checked for the same class
- [ ] Residual candidates recorded as unproven

## Related Skills

- `commit-discipline` — when fixes must land as atomic, revert-friendly commits.
- `performance-optimization` — when a suspected bug is actually a latency or resource regression.
- `security-review-pentest` — when a candidate crosses a trust boundary and needs exploitation proof.
