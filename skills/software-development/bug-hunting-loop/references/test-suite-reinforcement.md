# Test Suite Reinforcement Patterns

The deep catalog behind SKILL.md's "Test Suite Reinforcement" section:
every pattern for hardening a suite while hunting bugs. Each bullet is a
rule, not a suggestion; read it before authoring or reviewing a scenario.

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
