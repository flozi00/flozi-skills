# Module audit lenses (recurring security sweep)

The recurring loop audits one security-relevant module per wakeup and records
a CLEAN/defect verdict. These are the lenses a verdict must have covered; a
CLEAN claim without them is an impression, not an audit.

## The lenses

1. **Auth/refusal ladder first.** Token/session extraction → lookup →
   expiry/liveness re-check → capability compare. Every refusal path must be
   fail-closed: an unexpected error refuses, it never proceeds. Read this
   ladder before anything else — it is where exploitable ordering bugs live.
2. **Refusal shapes.** Content-free messages (never echo input); identical
   answers for look-alike failures (a wrong token and an unknown id answer
   alike — no account or resource oracle); typed codes only where the client
   branches on them.
3. **Crypto.** Constant-time compares for every token/digest; double-hash
   compare when operand lengths could leak; domain-separated digests
   (`purpose:v1\0…`); a shared capability value is derived from the server
   key rather than minted per-run when one process cannot verify another's
   random value — and the rationale belongs in a comment.
4. **Logs.** Identifiers redacted (sha256 prefixes); closed classes of log
   lines only — never error text that could carry person-derived data.
5. **State changes.** Redis scripts atomic (check+write in one Lua);
   cleanup/withdraw armed on every path (Drop guards, finally blocks);
   TTLs on everything queued; drain-tracked teardown so a client disconnect
   cannot drop a teardown halfway. A resource created before a claim or
   decision point needs a guard disarmed only on the claim path: the
   unclaimed exits — init error, stale revalidation, the caller's timeout
   dropping the future — must each release it, and only a Drop guard
   covers the dropped-future case.
6. **Filesystem.** `O_NOFOLLOW` on every open in a trust-relevant walk;
   per-component ownership/mode checks; exact file sets (no extras, none
   missing); `nlink == 1` against hardlink swaps; TOCTOU guards (re-check
   size after read); atomic `renameat(NOREPLACE)` publish with a
   stage-mode-then-fchmod sequence; `sync_all` before the rename.
7. **Both ends of a bridge.** A policy enforced across a trust boundary
   (a server-side allowlist plus an in-VM client matcher) must be verified
   on BOTH sides AND for agreement — the client half usually lives in a
   sibling native crate (`backend/native/<feature>`), not in the server
   tree. A server-only audit misses the half that actually runs inside the
   VM; grep the whole `backend/native/` tree for the feature's crate before
calling a boundary audited.
8. **Test-count honesty.** Note test gaps (one test in 900 lines) as
   candidates; a CLEAN verdict lists the examined surfaces so the next
   wakeup knows what a full read still owes.
9. **The gate's own escape hatches.** A fail-closed gate over third-party
   or generated code (compatibility probe, static call-site analyzer,
   allowlist) must refuse what it cannot fully understand — opaque macros
   hiding call sites, dynamic keys, unpinned variables — never skip it;
   a silent skip is the open door. Derive legal combinations from the real
   parser or producer, not a hand-maintained list that rots, and share
   constants between gate and runtime from one source so they cannot
   drift apart.

## Verdict discipline

- A 500 that has been 500 since file origin is deliberate, not a defect —
  check `git log -L` for origin age before proposing a behavior change;
  pin the ladder with a test instead.
- Oversized files (3k+ lines): targeted greps plus the module's own test
  assertions are the verification; report "choke points only" so a full
  read stays on the frontier.
- An audit that finds nothing still ships the verdict plus the examined
  surface list; do not manufacture a finding to justify the wakeup.
