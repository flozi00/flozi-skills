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
- A pattern gate (lint or compile check) guards the pattern, not the
  behavior: when one flags a defect, the fix commit also pins the behavior
  contract with a test — the gate catches re-introducing the pattern, not
  the sibling contracts the fix presupposes (the default path still
  working, the field not silently becoming required).
- Use barriers, channels, or injected clocks for ordering — never sleeps.
- Assert forbidden side effects stay absent (no outbound call, no write,
  no audit gap), not just the happy result.
- An erasure or tombstone announcement may name the object but must not
  carry its content into a persisted shared surface (the message row a
  chat copy would carry, an export, a log line): the announcement can
  reference the id while the text stays only where it was already
  readable — otherwise the erasure itself becomes the leak, because the
  erased object may have been readable only in another scope.
- Prove a refusal changed nothing with a canary, not a status code alone:
  seed a marker field inside the object's stored payload before the
  refused call and compare the full before/after read — name, flags, and
  exact timestamp values (assert epochs as real values > 1e9, not truthy;
  a stale-but-truthy stamp passes a truthy check). A handler that answers
  the refusal status but rewrites the row passes every status assertion.
  Seed the canary as a key no build defines, beside keys the server does
  normalize — a save path that replaces the payload instead of editing it
  drops the unknown key together with the normalized ones, which is what
  makes replace-instead-of-edit visible.
- Pin absent-row idempotency: a repeated delete or update on an
  already-absent row answers a plain refusal, never a 500 and never a
  resurrection — the second caller is the one an operator never thinks
  about.
- Separate projection from stored state: when a read endpoint merges,
  strips, or derives fields, assert the projected difference on its own —
  an echo-mismatch of a projected field is not a save defect. Pin the
  no-op contract too: writing a read response back unchanged must change
  nothing, because a handler that persists only what the client sent
  drops every key the caller did not repeat.
- Assert a lifecycle refusal on EVERY route that serves the capability,
  not just the primary one: a deleted-file scenario that proves the read
  route refuses (404) but skips the download route cannot catch a stale
  copy that stays downloadable through the sibling route. The refusal
  contract spans the routes; a shared helper that returns null exactly
  on the accepted refusal status keeps each added assertion one line.
- Prove the actor CAN before asserting others CANNOT: a negative probe
  against a grant-gated capability is vacuum while a default or wildcard
  grant already opens it — read the grant list, remove the wildcard and
  the actor's own grants, re-check the refusal, then grant, exercise,
  revoke, and restore the original grant list in a finally. Keep the
  strip and the re-grant as separate helpers (the strip returns the
  original list for the finally) so a refusal-only scenario can strip
  without granting. The same
  positive control opens every isolation scenario: the owner must read
  back its own object, find it in its own list and search, and download
  its own bytes before the peer's refusals prove anything — without it
  the negative assertions may pass against a fixture that never existed.
  The owner-only contract usually includes admins: probe the admin token
  against another person's object for the same plain refusal, and when
  the assertion is that a list is owner-scoped, seed one object for the
  probing actor first — an empty list is also what a broken route
  returns, so only a seeded-and-listed own object proves the list both
  works and excludes the foreign one.
- A live scenario adapts to the deployment's shape or skips honestly:
  branch on the flags that change the contract (admin bypass, enforced
  temporary chats, default grants, trusted-header auth, feature switches,
  audit on/off) and assert the branch the deployment actually runs.
  Asserting the other branch false-fails every run on a correct build;
  silently skipping a provable branch false-passes the contract. Name
  the skipped branch in the skip reason so the report shows what was
  not proven.
- Read which request field arms a background pipeline before writing a
  live scenario for its effect: the field the browser sends for one
  visible task (a generated title) often arms the whole background join,
  and the effect under test (memory extraction, follow-ups) rides the
  same flag — a scenario that omits the arming field never reaches the
  effect and false-fails or silently skips, and the effect's own model
  call belongs in the scenario's declared budget. Assert the effect
  through the event-log replay (the reconnecting reader's view of the
  whole stream), not by racing the live connection — a background effect
  that lands after the turn settles is deterministic in the replay.
- Pin gate ORDER with input the later stage cannot process: send bytes
  that pass the transport but fail the converter (a RIFF header around
  garbage, a text file named .wav) — anything but the gate's refusal
  then proves the gate ran after the expensive or provider-bound stage.
  A status code alone does not order two gates; the unusable input does.
- A filtered answer must count what it filtered: when a query hides rows
  by default (ended relations, out-of-scope sources), the response
  carries a counter of the omitted rows and an explicit include flag
  surfaces them marked as ended or excluded — silent omission is
  indistinguishable from an empty world and trains the user to overtrust
  the answer. The same honesty class covers unknown relation or type
  names: answer with a coded unknown plus the catalogue of valid names,
  never with a guess.
- No test theater: no source-text checks, no implementation mirroring, no
  duplicate tests to hit a count.
- Survey the whole test tree before claiming a coverage gap: a module with
  zero inline tests often has a full integration suite in the project's
  `tests/` directory (state fences, prune gates, symlink and mtime cases).
  Duplicate assertions drift apart and double the maintenance for no extra
  catch — extend the existing suite instead. Before flagging a suite file
  as unregistered, check the runner for mode-based dynamic imports and
  exclusion assertions: expensive suites are often split into separate run
  modes with a contract test pinning the split, so a missing static import
  is not automatically a test that never runs.
- Adding a case to a suite whose registration is contract-pinned touches
  more than the new file: grep an existing sibling's id across the test
  tree and the docs to find every pin (the suite's import and case list,
  a documentation-coverage regex, the docs page itself) and update each in
  the same commit — a contract test that enforces "every case documented
  and no documented id without a case" fails in CI on the missing side,
  and a case-only commit wastes a pipeline proving it. A brand-new family
  needs its name added to the coverage regex's alternation itself, not
  just a documented bullet — an id under a family the regex does not list
  is invisible to the check, which then reports the scenario as
  undocumented.
- Audit hand-written test fixtures and stubs against the real producer:
  locate the server's actual serializer or frame writer and pin the
  consumer's parser to the real shape, including fields the parser
  currently ignores. A stub that omits a field keeps every test green
  through exactly the refactor that breaks production. Same for test
  EXPECTATIONS written against an earlier shape of a feature: before a
  merge's first full CI run, statically pre-verify each expectation
  against the route/domain behavior as it stands now, and verify the
  ACTUAL behavior against the docs before editing the test — the stale
  side is not always the test. The same producer read governs a
  scenario's own derivations: when an address or assertion rides on a
  wire event NOT carrying a field, read the producer's event builder
  first — the omission may be deliberate (a run-command event carries
  only the cwd, no path or command), and the scenario then cannot
  distinguish provider disobedience from a product bug; note that
  attribution limit instead of inventing a check the shape cannot
  support.
- Review a never-run multi-turn scenario against EACH turn's own
  contract, not just the first: a marker filter written for turn one's
  shape (the attachment lists an absolute path) over-constrains turn two
  when turn two's own prompt invites a different legitimate form (a
  relative read through the persisted cwd) — the pre-filter then drops
  the call and the scenario fails against correct behavior. A scenario
  that seeds state outside the database (a VM file or directory) reads
  the runner's teardown BEFORE claiming a leak: a suite that erases
  disposable members and their VM scope in its finally already cleans
  VM state at run end, so a per-scenario delete is within-run hygiene
  for later cases, not leak prevention — and a skipped erasure is
  normally reported as a cleanup failure on its own. Removing the chat
  is not VM cleanup, but "every run leaves the fixture behind" is a
  teardown-path claim, not a finally-shaped one.
- Verify the helper contracts a scenario's assertions depend on before
  declaring the scenario sound: a negative check comparing against
  `null` is dead if the helper throws on 404 instead of returning null;
  a request helper that defaults its accepted-status set to 200 throws on
  a 201 create, so the scenario dies with a transport-shaped error on the
  success path it was written to assert — pass the created status
  explicitly;
  a retry wrapper must retry only transient failures so assertion
  failures propagate on the first attempt; and know the budget's
  enforcement model — a reservation-based budget spends each case's
  declared cost once before the case starts, so a bounded transient
  retry consumes no budget and cannot misattribute a budget error to a
  later case. When a chain rides on query encoding, verify both ends'
  semantics: a client `URLSearchParams` serializes a space as `+`
  (form-urlencoded), so the server's query parser must decode `+` and
  `%20` alike — a strict percent-decoder false-fails the scenario
  against correct behavior.
- Audit the suite's own foundation helpers as bug surface, not only
  product code: a shared helper that throws a raw TypeError on malformed
  server data converts a reportable server bug into an unclassified
  crash — harden it to fail legibly (a deterministic fallback, a
  classified failure) and pin the malformed-input behavior with
  assertions, so the scenario reports the server bug instead of dying
  on it.
- Re-derive every refusal expectation from the handler's branch order
  before committing a newly authored scenario: a case whose input omits
  the field under test can fall through to the success path (a create
  with a null parent id is a legal root-level create, not a
  foreign-parent refusal), a collision check that excludes the object
  itself makes rename-to-own-name legal, and a negative-space assertion
  must assert the absence, not the presence — an inverted direction
  false-fails every run against correct behavior. A fresh draft reviewed
  against the handler this way routinely catches its own bugs before CI
  pays for them. The same derivation governs a precedence ladder inside
  a comparison helper: a malformed secondary component falls back to its
  neutral value rather than taking the primary component's special path,
  so derive each expected value from the branch that actually fires for
  that exact input, not from the ladder's general principle.
- Check a refusal probe is reachable through the wire before asserting
  it: an empty path parameter never reaches the handler — the router
  matches no empty segment and answers its own 404 — so the empty case
  is covered by the sibling input the handler does refuse (overlong,
  malformed shape), not by a URL the route cannot match.
- Verify a fresh draft statically before committing, because the parse
  check validates syntax, not references: grep the new file for every
  bare helper it calls and confirm an import or definition exists (the
  parse check passes a missing crypto import and the ReferenceError
  surfaces only in CI on a dry host), and give every templated-path
  call its route-template label so a CI failure names the route instead
  of the concrete id.
- Parenthesize every compound comparison in a scenario's own assertions:
  `a === b.length > 0` parses as `(a === b.length) > 0` — the misparse is
  valid code, so the syntax check and the formatter both pass it and the
  bug surfaces only when the scenario runs. Write the intended grouping
  explicitly whenever an expectation mixes equality or nullish operators
  with comparison or arithmetic ones.
- Derive an expected server-transformed value by replaying the transform on
  the FULL input string, with the transform's source read first: a create
  that normalizes an id (lowercase, separators folded to dashes, invalid
  characters stripped, dash runs collapsed) reshapes every word the caller
  supplied, not just the unique suffix — asserting the suffix alone
  false-fails every run against correct behavior. The same source read
  locates what the assertion quotes: a shared error constant or
  response-shape helper lives in a sibling router or the domain layer, so
  a grep scoped to the router under test returns empty and the round trip
  is wasted.
- Pin an inventory that must stay in step with a component (labels, feature
  gates, event names) by extracting it from the component's source with a
  regex plus a minimum-match guard, then asserting each extracted item maps
  correctly. Hardcoded copies drift silently; the count guard catches the
  extraction itself silently matching nothing after a markup change.
- A scenario against a deployment with paid-provider integrations probes
  only refusals that fire BEFORE the provider call: read the handler's
  branch order and confirm no probe's input can reach the provider path
  even when the deployment has a connection configured — a valid body
  that passes validation would dial it. When a contract half (an absent
  field taking its default) is provable only by a real provider run, pin
  that half in the stubbed integration test instead and leave the live
  scenario the refusal half. The setup can dial the provider too: a
  success-path fixture (creating the project or site the probes run
  against) can enqueue background provider work the moment a connection
  resolves, so a refusal-only scenario is not automatically
  provider-free — read what each fixture creation triggers, and when any
  fixture would start a real provider job, gate the scenario's
  availability on the deployment's provider-connection state (a setup or
  status route usually reports it) and skip with that reason.
- Costed end-to-end suites spend against a run budget: the runner reserves
each case's declared cost before the case starts, so the budget that matters
is the sum over ALL declared cases — including ones that currently skip
(a suite can stay green with an overflowing budget purely because its
expensive cases skip on a missing fixture; the overflow fires the day the
fixture appears). Sum the costs from the runner's own imported case objects,
never by grepping the source files — declarations built via helpers,
spreads, or multi-line blocks silently escape a regex scan and the scan
undercounts. A ceiling below the declared sum is a broken guard, not a
tight one: every case after the trip point fails with a budget error
attributed to itself. Align the ceiling to the declared sum plus one call
of headroom and pin it with a contract test that sums the imported cases
and fails the commit that outgrows the budget; raising a ceiling ABOVE the
declared sum for new capability remains a deliberate cost decision.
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
