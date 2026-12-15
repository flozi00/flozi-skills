import { test } from "node:test";
import assert from "node:assert/strict";
import {
  addFindings, applyDecisions, checkAnchor, decide, extractJson, newLedger,
  parseFindings, parseVerdict, planHunters, planShards, LENSES,
  type Finding, type RawFinding, type Verdict,
} from "../swarm.js";

const FILES: Record<string, string> = {
  "src/a.py": "def withdraw(acct, n):\n    bal = acct.balance\n    acct.balance = bal - n\n    return acct\n",
  "src/b.py": "def guard(x):\n    if x is None:\n        raise ValueError('x')\n",
};
const read = (f: string) => FILES[f];

const raw = (over: Partial<RawFinding> = {}): RawFinding => ({
  title: "lost update", bugClass: "state", severity: "high",
  anchor: { file: "src/a.py", startLine: 2, quote: "bal = acct.balance" },
  trace: ["two withdrawals start", "both read same balance", "last write wins"],
  trigger: "concurrent withdraw", impact: "money created", ...over,
});

const verdict = (over: Partial<Verdict>): Verdict => ({
  role: "reproducer", sessionID: "s", outcome: "reproduced", evidence: "", ...over,
});

function finding(verdicts: Verdict[]): Finding {
  const l = newLedger("r", "o", 0);
  addFindings(l, [raw()], "s1/state", read, 0);
  l.findings[0].verdicts = verdicts;
  return l.findings[0];
}

test("shards are deterministic and keep directories together", () => {
  const files = ["b/x.py", "a/1.py", "a/2.py", "b/y.py", "a/1.py"];
  const a = planShards(files, 3);
  assert.deepEqual(a, planShards([...files].reverse(), 3));
  assert.equal(a.flatMap((s) => s.files).length, 4);
});

test("hunter plan rotates lenses and reports what the cap skipped", () => {
  const shards = planShards(Array.from({ length: 40 }, (_, i) => `d${i}/f.py`), 1);
  const { tasks, skippedShards } = planHunters(shards, LENSES, 3, 30);
  assert.equal(tasks.length, 30);
  assert.equal(skippedShards.length, shards.length - 10);
  assert.notEqual(tasks[0].lens.id, tasks[3].lens.id);
});

test("extractJson takes the last fenced block, else the last object", () => {
  assert.deepEqual(extractJson('x\n```json\n{"a":1}\n```\ny\n```json\n{"a":2}\n```'), { a: 2 });
  assert.deepEqual(extractJson('done {"findings":[]}'), { findings: [] });
  assert.equal(extractJson("nothing"), undefined);
});

test("parseFindings drops findings without anchor, trace or trigger", () => {
  const good = raw();
  const bad = [{ title: "t" }, { ...good, trace: ["one"] }, { ...good, trigger: "" }];
  const out = parseFindings("```json\n" + JSON.stringify({ findings: [good, ...bad] }) + "\n```");
  assert.equal(out.findings.length, 1);
  assert.equal(out.invalid.length, 3);
});

test("anchor: real quote passes and a wrong line is corrected", () => {
  const c = checkAnchor({ file: "src/a.py", startLine: 40, quote: "bal  =  acct.balance" }, read);
  assert.ok(c.ok);
  assert.equal(c.anchor?.startLine, 2);
});

test("anchor: invented quote, missing file and path escape are rejected", () => {
  assert.equal(checkAnchor({ file: "src/a.py", startLine: 2, quote: "lock.acquire()" }, read).ok, false);
  assert.equal(checkAnchor({ file: "src/nope.py", startLine: 1, quote: "def nope" }, read).ok, false);
  assert.equal(checkAnchor({ file: "../etc/passwd", startLine: 1, quote: "root:x" }, () => "root:x").ok, false);
  assert.equal(checkAnchor({ file: "/etc/passwd", startLine: 1, quote: "root:x" }, () => "root:x").ok, false);
});

test("hallucinated findings never reach the ledger", () => {
  const l = newLedger("r", "o", 0);
  const r = addFindings(l, [raw({ anchor: { file: "src/a.py", startLine: 2, quote: "mutex.lock()" } })], "h", read, 0);
  assert.equal(r.rejected, 1);
  assert.equal(l.findings.length, 0);
  assert.equal(l.rejected.length, 1);
});

test("independent rediscovery merges into one finding with corroboration", () => {
  const l = newLedger("r", "o", 0);
  addFindings(l, [raw()], "s1/state", read, 0);
  const again = raw({ title: "other words", anchor: { file: "src/a.py", startLine: 3, quote: "acct.balance = bal - n" } });
  const r = addFindings(l, [again], "s1/concurrency", read, 0);
  assert.equal(l.findings.length, 1);
  assert.equal(r.merged.length, 1);
  assert.deepEqual(l.findings[0].reportedBy, ["s1/state", "s1/concurrency"]);
});

test("reproduction with command and output confirms", () => {
  const d = decide(finding([verdict({ command: "pytest t.py", output: "1 failed" })]));
  assert.equal(d.status, "confirmed");
  assert.equal(d.proof, "executed");
});

test("a claimed reproduction without captured output proves nothing", () => {
  assert.equal(decide(finding([verdict({ command: "pytest" })])).status, "unverified");
});

test("a refutation without verified counter-evidence is ignored", () => {
  const d = decide(finding([
    verdict({ command: "c", output: "fail" }),
    verdict({ role: "refuter", outcome: "refuted", counterAnchor: { file: "src/b.py", startLine: 2, quote: "if x is None" }, counterAnchorVerified: false }),
  ]));
  assert.equal(d.status, "confirmed");
});

test("verified refutation alone refutes; with a reproduction it is disputed", () => {
  const ref = verdict({ role: "refuter", outcome: "refuted", counterAnchor: { file: "src/b.py", startLine: 2, quote: "if x is None" }, counterAnchorVerified: true });
  assert.equal(decide(finding([ref])).status, "refuted");
  assert.equal(decide(finding([ref, verdict({ command: "c", output: "o" })])).status, "disputed");
});

test("static confirmation needs not-executable plus enough failed refutations", () => {
  const up = (): Verdict => verdict({ role: "refuter", outcome: "upheld" });
  const ne = verdict({ outcome: "not-executable" });
  assert.equal(decide(finding([ne, up()])).status, "unverified");
  const d = decide(finding([ne, up(), up()]));
  assert.equal(d.status, "confirmed");
  assert.equal(d.proof, "static");
});

test("no verdicts means the finding stays a candidate", () => {
  const l = newLedger("r", "o", 0);
  addFindings(l, [raw()], "h", read, 0);
  applyDecisions(l);
  assert.equal(l.findings[0].status, "candidate");
});

test("unparseable verdict is treated as no evidence", () => {
  const v = parseVerdict("I think it is a bug", "reproducer", { sessionID: "s" });
  assert.equal(v.outcome, "not-reproduced");
  assert.equal(parseVerdict("???", "refuter", { sessionID: "s" }).outcome, "inconclusive");
});
