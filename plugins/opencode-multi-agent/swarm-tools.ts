/**
 * Swarm tools exposed to the architect: swarm_hunt, swarm_verify,
 * swarm_status. Hunting and verification waves are driven by code, and every
 * claim is checked by code before it can move a finding forward.
 */

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Plugin } from "@opencode/plugin";
import type { ModelRef, PipelineOptions } from "./models";
import { modelKey, parseModelRef } from "./models";
import { dispatchParallel, type DispatchInput, type DispatchResult } from "./pipeline";
import { newRunID } from "./state";
import {
  addFindings,
  applyDecisions,
  checkAnchor,
  DEFAULT_POLICY,
  fixBrief,
  formatLedger,
  hunterBrief,
  isSafeRelativePath,
  newLedger,
  parseFindings,
  parseVerdict,
  planHunters,
  planShards,
  reproducerBrief,
  refuterBrief,
  type Finding,
  type Ledger,
  type Policy,
} from "./swarm";

type JsonValue = Parameters<Plugin.Context["storage"]["set"]>[1];

const LEDGER_PREFIX = "swarm/";

const CODE_EXT = new Set([
  ".py", ".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".go", ".rs", ".java",
  ".kt", ".rb", ".php", ".cs", ".c", ".cc", ".cpp", ".h", ".hpp", ".swift",
  ".scala", ".sh", ".sql", ".vue", ".svelte", ".dart", ".ex", ".exs",
]);
const SKIP_DIR = /(^|\/)(node_modules|vendor|dist|build|target|\.venv|venv|__pycache__|\.git|migrations?|generated|third_party)(\/|$)/;
const TEST_FILE = /(^|\/)(tests?|__tests__|spec|e2e)(\/|$)|(\.|_)(test|spec)\.[a-z]+$|(^|\/)test_[^/]+$/i;

async function saveLedger(ctx: Plugin.Context, ledger: Ledger): Promise<void> {
  await ctx.storage.set(`${LEDGER_PREFIX}${ledger.runID}`, ledger as unknown as JsonValue);
}

async function loadLedger(ctx: Plugin.Context, runID?: string): Promise<Ledger> {
  if (runID) {
    const ledger = (await ctx.storage.get(`${LEDGER_PREFIX}${runID}`)) as unknown as Ledger | undefined;
    if (!ledger) throw new Error(`No swarm run ${runID}.`);
    return ledger;
  }
  const page = await ctx.storage.scan({ prefix: LEDGER_PREFIX, limit: 1000 });
  const all = page.entries.map((e) => e.value as unknown as Ledger);
  const latest = all.sort((a, b) => b.updatedAt - a.updatedAt)[0];
  if (!latest) throw new Error("No swarm runs yet. Start one with swarm_hunt.");
  return latest;
}

function listCodeFiles(directory: string, prefixes: readonly string[] | undefined, includeTests: boolean): string[] {
  const out = execFileSync("git", ["ls-files", "-z"], { cwd: directory, maxBuffer: 64 * 1024 * 1024 });
  return out
    .toString("utf8")
    .split("\0")
    .filter(Boolean)
    .filter((f) => CODE_EXT.has(path.extname(f).toLowerCase()))
    .filter((f) => !SKIP_DIR.test(f))
    .filter((f) => includeTests || !TEST_FILE.test(f))
    .filter((f) => !prefixes?.length || prefixes.some((p) => f.startsWith(p.replace(/^\.\//, ""))));
}

/** Read a repo file; refuses paths that escape the repo, including via symlink. */
function makeReader(directory: string): (file: string) => string | undefined {
  const root = fs.realpathSync(directory);
  return (file) => {
    if (!isSafeRelativePath(file)) return undefined;
    try {
      const real = fs.realpathSync(path.join(root, file));
      if (real !== root && !real.startsWith(root + path.sep)) return undefined;
      const stat = fs.statSync(real);
      if (!stat.isFile() || stat.size > 4 * 1024 * 1024) return undefined;
      return fs.readFileSync(real, "utf8");
    } catch {
      return undefined;
    }
  };
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const n = Math.max(1, size);
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += n) out.push(items.slice(i, i + n));
  return out;
}

async function runWaves(
  ctx: Plugin.Context,
  options: PipelineOptions,
  tasks: DispatchInput[],
  sessionID: string,
  runID: string,
  objective: string,
): Promise<Map<string, DispatchResult>> {
  const results = new Map<string, DispatchResult>();
  const size = options.swarmConcurrency ?? 12;
  for (const wave of chunk(tasks, size)) {
    const done = await dispatchParallel(
      ctx,
      { ...options, maxParallel: size },
      wave.map((t) => ({ ...t, runID, objective })),
      { sessionID },
    );
    for (const result of done) results.set(result.title, result);
  }
  return results;
}

const HUNT_SCHEMA = {
  type: "object",
  properties: {
    objective: { type: "string", description: "What to hunt for. Default: any reachable bug." },
    paths: { type: "array", items: { type: "string" }, description: "Repo-relative path prefixes to limit the hunt. Default: whole repo." },
    lensesPerShard: { type: "number", description: "Independent lenses per shard. Default 3." },
    maxHunters: { type: "number", description: "Hard cap on hunters for this call. Default from options." },
    includeTests: { type: "boolean", description: "Also hunt in test files. Default false." },
    runID: { type: "string", description: "Continue an existing run; omit to start one." },
  },
  additionalProperties: false,
} as const;

const VERIFY_SCHEMA = {
  type: "object",
  properties: {
    runID: { type: "string", description: "Default: latest run." },
    ids: { type: "array", items: { type: "string" }, description: "Finding IDs. Default: every candidate and disputed finding." },
    refuters: { type: "number", description: "Independent refuters per finding. Default 2." },
    minReproducers: { type: "number", description: "Reproductions needed to confirm. Default 1." },
  },
  additionalProperties: false,
} as const;

const STATUS_SCHEMA = {
  type: "object",
  properties: {
    runID: { type: "string", description: "Default: latest run." },
    briefs: { type: "boolean", description: "Also return a fix brief for every confirmed finding." },
    markFixed: {
      type: "array",
      items: {
        type: "object",
        properties: { id: { type: "string" }, evidence: { type: "string", description: "Commit, branch or test run proving the fix." } },
        required: ["id", "evidence"],
        additionalProperties: false,
      },
    },
  },
  additionalProperties: false,
} as const;

export async function registerSwarmTools(ctx: Plugin.Context, options: PipelineOptions): Promise<void> {
  await ctx.tool.transform((editor) => {
    editor.namespace({
      name: "swarm",
      description: "Bug-hunt swarm: sharded hunters, mechanical anchor checks, independent verification, quorum verdicts.",
    });

    editor.add({
      name: "hunt",
      description:
        "Shard the repo, run a wave of read-only hunters (one shard x one lens each), mechanically check every finding's code quote against the real file, merge duplicates, and store the ledger. Findings are CANDIDATES until swarm_verify.",
      input: HUNT_SCHEMA,
      options: { namespace: "swarm", codemode: true },
      execute: async (input, context) => {
        const value = input as {
          objective?: string; paths?: string[]; lensesPerShard?: number;
          maxHunters?: number; includeTests?: boolean; runID?: string;
        };
        const directory = ctx.location.directory;
        const read = makeReader(directory);
        const objective = value.objective?.trim() || "find any reachable bug";
        const ledger = value.runID
          ? await loadLedger(ctx, value.runID)
          : newLedger(newRunID(), objective, Date.now());

        const files = listCodeFiles(directory, value.paths, value.includeTests === true);
        if (files.length === 0) throw new Error("No source files matched. Check `paths`.");
        const shards = planShards(files, options.swarmFilesPerShard ?? 8);
        const { tasks, skippedShards } = planHunters(
          shards, undefined, value.lensesPerShard ?? 3, value.maxHunters ?? options.swarmMaxHunters ?? 40,
        );
        ledger.skippedShards.push(...skippedShards.map((s) => `${s.id}(${s.files[0]}..)`));

        const models = (options.swarmHunterModels ?? []).map((m): ModelRef => parseModelRef(m));
        const byTitle = new Map<string, { tag: string; model?: ModelRef }>();
        const dispatch: DispatchInput[] = tasks.map((task, i) => {
          const tag = `${task.shard.id}/${task.lens.id}`;
          const model = models.length > 0 ? models[i % models.length] : undefined;
          const title = `hunt ${tag}`;
          byTitle.set(title, { tag, model });
          return { role: "hunter", title, brief: hunterBrief(task, ledger.objective), wait: false, model: model ? modelKey(model) : undefined };
        });

        const results = await runWaves(ctx, options, dispatch, context.sessionID, ledger.runID, ledger.objective);

        let added = 0, merged = 0, rejected = 0;
        for (const [title, meta] of byTitle) {
          const result = results.get(title);
          if (!result || result.status !== "succeeded") {
            ledger.failedHunters.push(meta.tag);
            continue;
          }
          ledger.hunterModels[meta.tag] = modelKey(result.model);
          const parsed = parseFindings(result.text);
          if (parsed.findings.length === 0 && parsed.invalid.length > 0 && /no \{"findings"/.test(parsed.invalid[0])) {
            ledger.failedHunters.push(meta.tag);
            continue;
          }
          for (const reason of parsed.invalid) ledger.rejected.push({ title: "(malformed finding)", reason, reportedBy: meta.tag });
          const r = addFindings(ledger, parsed.findings, meta.tag, read, Date.now());
          added += r.added.length; merged += r.merged.length; rejected += r.rejected + parsed.invalid.length;
        }
        await saveLedger(ctx, ledger);

        return {
          content: [
            `run: ${ledger.runID}`,
            `files: ${files.length}  shards: ${shards.length}  hunters: ${dispatch.length}`,
            `new candidates: ${added}  corroborated duplicates: ${merged}  discarded before verification: ${rejected}`,
            "",
            formatLedger(ledger),
            "",
            "Candidates are NOT bugs yet. Next: swarm_verify.",
          ].join("\n"),
          metadata: { runID: ledger.runID },
        };
      },
    });

    editor.add({
      name: "verify",
      description:
        "Verify findings blind and independently: one reproducer (runs a failing test in a worktree) plus N refuters (must cite verifiable counter-evidence), each on a different model than the hunter. The verdict is computed by a fixed quorum rule, not by any agent.",
      input: VERIFY_SCHEMA,
      options: { namespace: "swarm", codemode: true },
      execute: async (input, context) => {
        const value = input as { runID?: string; ids?: string[]; refuters?: number; minReproducers?: number };
        const ledger = await loadLedger(ctx, value.runID);
        const read = makeReader(ctx.location.directory);
        const policy: Policy = { ...DEFAULT_POLICY, minReproducers: value.minReproducers ?? 1 };
        const refuters = Math.max(1, value.refuters ?? 2);

        const targets = ledger.findings.filter((f) =>
          value.ids?.length ? value.ids.includes(f.id) : f.status === "candidate" || f.status === "disputed",
        );
        if (targets.length === 0) return { content: "Nothing to verify.\n\n" + formatLedger(ledger), metadata: { runID: ledger.runID } };

        const hunterModel = (f: Finding): string | undefined => ledger.hunterModels[f.reportedBy[0]];
        const index = new Map<string, { finding: Finding; role: "reproducer" | "refuter" }>();
        const dispatch: DispatchInput[] = [];
        for (const f of targets) {
          // A re-verification starts from clean verdicts so stale ones cannot vote.
          f.verdicts = [];
          const counterpartModel = hunterModel(f);
          const add = (role: "reproducer" | "refuter", n: number, brief: string, worktree: boolean) => {
            const title = `${role} ${f.id}#${n}`;
            index.set(title, { finding: f, role });
            dispatch.push({ role, title, brief, wait: false, worktree, counterpartModel });
          };
          add("reproducer", 1, reproducerBrief(f), true);
          for (let n = 1; n <= refuters; n++) add("refuter", n, refuterBrief(f), false);
        }

        const results = await runWaves(ctx, options, dispatch, context.sessionID, ledger.runID, ledger.objective);

        for (const [title, { finding, role }] of index) {
          const result = results.get(title);
          if (!result || result.status !== "succeeded") continue; // a failed verifier is no evidence
          const verdict = parseVerdict(result.text, role, { sessionID: result.sessionID, model: modelKey(result.model) });
          if (verdict.counterAnchor) {
            const check = checkAnchor(verdict.counterAnchor, read);
            verdict.counterAnchorVerified = check.ok;
            if (check.ok && check.anchor) verdict.counterAnchor = check.anchor;
          }
          finding.verdicts.push(verdict);
        }
        applyDecisions(ledger, policy);
        ledger.updatedAt = Date.now();
        await saveLedger(ctx, ledger);

        return {
          content: formatLedger(ledger),
          metadata: { runID: ledger.runID },
        };
      },
    });

    editor.add({
      name: "status",
      description:
        "Show the ledger of a swarm run. With briefs=true also returns a fix brief for each confirmed finding (dispatch them to coders). markFixed records a fix with its evidence.",
      input: STATUS_SCHEMA,
      options: { namespace: "swarm", codemode: true },
      execute: async (input) => {
        const value = input as { runID?: string; briefs?: boolean; markFixed?: Array<{ id: string; evidence: string }> };
        const ledger = await loadLedger(ctx, value.runID);
        for (const fix of value.markFixed ?? []) {
          const f = ledger.findings.find((x) => x.id === fix.id);
          if (!f) throw new Error(`Unknown finding ${fix.id}.`);
          if (f.status !== "confirmed") throw new Error(`${fix.id} is ${f.status}; only confirmed findings can be marked fixed.`);
          f.status = "fixed";
          f.reason = `fixed: ${fix.evidence}`;
        }
        if (value.markFixed?.length) {
          ledger.updatedAt = Date.now();
          await saveLedger(ctx, ledger);
        }
        const parts = [formatLedger(ledger)];
        if (value.briefs) {
          for (const f of ledger.findings.filter((x) => x.status === "confirmed")) {
            parts.push("", `--- fix brief ${f.id} ---`, fixBrief(f));
          }
        }
        return { content: parts.join("\n"), metadata: { runID: ledger.runID } };
      },
    });
  });
}
