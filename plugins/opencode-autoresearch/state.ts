/**
 * Experiment state, config, reconstruction, and small shared helpers.
 *
 * Ported from pi-autoresearch (MIT, David Cortes / Tobi Lutke), adapted for
 * OpenCode: the durable source of truth is `.auto/log.jsonl`.
 */

import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";

import { reconstructJsonlState } from "./jsonl";
import type { ObjectiveDef, SelectionStrategy } from "./pareto";
import { resolveSecondaryDirection } from "./projection";
import { sessionFilePath, ensureParentDir } from "./paths";
import type { ExperimentTiming } from "./timing";

export const DEFAULT_COMPACT_AT_PERCENT = 70;

export interface ASI {
  [key: string]: unknown;
}

export interface ExperimentResult {
  commit: string;
  metric: number;
  metrics: Record<string, number>;
  status: "keep" | "discard" | "crash" | "checks_failed";
  description: string;
  timestamp: number;
  segment: number;
  confidence: number | null;
  asi?: ASI;
  timing?: ExperimentTiming;
  metricName?: string;
  metricUnit?: string;
  direction?: "lower" | "higher";
}

export interface MetricDef {
  name: string;
  unit: string;
  direction?: "lower" | "higher";
}

export interface ExperimentState {
  results: ExperimentResult[];
  bestMetric: number | null;
  bestDirection: "lower" | "higher";
  metricName: string;
  metricUnit: string;
  objectives: ObjectiveDef[];
  selectionStrategy: SelectionStrategy;
  maxRegressionPercent: number | null;
  secondaryMetrics: MetricDef[];
  name: string | null;
  currentSegment: number;
  maxExperiments: number | null;
  compactEvery: number | null;
  compactAtPercent: number | null;
  compactAtTokens: number | null;
  confidence: number | null;
}

export interface AutoresearchConfig {
  maxIterations?: number;
  maxContinuations?: number | null;
  compactEvery?: number;
  compactAtPercent?: number | false;
  compactAtTokens?: number | false;
  workingDir?: string;
  experimentTimeGoalSeconds?: number;
  selectionStrategy?: SelectionStrategy;
  objectiveWeights?: Record<string, number>;
  objectiveDirections?: Record<string, "lower" | "higher">;
  maxRegressionPercent?: number | null;
}

export function createExperimentState(): ExperimentState {
  return {
    results: [],
    bestMetric: null,
    bestDirection: "lower",
    metricName: "metric",
    metricUnit: "",
    objectives: [],
    selectionStrategy: "geomean",
    maxRegressionPercent: null,
    secondaryMetrics: [],
    name: null,
    currentSegment: 0,
    maxExperiments: null,
    compactEvery: null,
    compactAtPercent: DEFAULT_COMPACT_AT_PERCENT,
    compactAtTokens: null,
    confidence: null,
  };
}

export function cloneExperimentState(state: ExperimentState): ExperimentState {
  return {
    ...state,
    results: state.results.map((result) => ({
      ...result,
      metrics: { ...result.metrics },
      asi: result.asi ? { ...result.asi } : undefined,
    })),
    objectives: state.objectives.map((objective) => ({ ...objective })),
    secondaryMetrics: state.secondaryMetrics.map((metric) => ({ ...metric })),
  };
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export function autoresearchConfigPath(cwd: string): string {
  return sessionFilePath(cwd, "config");
}

export function readConfig(cwd: string): AutoresearchConfig {
  try {
    const configPath = autoresearchConfigPath(cwd);
    if (!fs.existsSync(configPath)) return {};
    return JSON.parse(fs.readFileSync(configPath, "utf-8"));
  } catch {
    return {};
  }
}

export function writeConfigPatch(
  cwd: string,
  patch: Partial<AutoresearchConfig>,
): AutoresearchConfig {
  const configPath = autoresearchConfigPath(cwd);
  ensureParentDir(configPath);
  const current = readConfig(cwd);
  const next: AutoresearchConfig = { ...current, ...patch };
  fs.writeFileSync(configPath, JSON.stringify(next, null, 2) + "\n");
  return next;
}

export function readExperimentTimeGoalSeconds(cwd: string): number {
  const config = readConfig(cwd);
  return typeof config.experimentTimeGoalSeconds === "number" &&
    Number.isFinite(config.experimentTimeGoalSeconds) &&
    config.experimentTimeGoalSeconds > 0
    ? config.experimentTimeGoalSeconds
    : 300;
}

export function readMaxExperiments(cwd: string): number | null {
  const config = readConfig(cwd);
  return typeof config.maxIterations === "number" && config.maxIterations > 0
    ? Math.floor(config.maxIterations)
    : null;
}

/**
 * Maximum idle continuations before auto-pausing.
 * Returns `0` for unlimited (when `maxContinuations` is `0` or `null`),
 * or `undefined` to use the default limit.
 */
export function readMaxContinuations(cwd: string): number | undefined {
  const config = readConfig(cwd);
  if (config.maxContinuations === null || config.maxContinuations === 0) {
    return 0;
  }
  if (
    typeof config.maxContinuations === "number" &&
    Number.isFinite(config.maxContinuations) &&
    config.maxContinuations > 0
  ) {
    return Math.floor(config.maxContinuations);
  }
  return undefined;
}

export function readCompactEvery(cwd: string): number | null {
  const config = readConfig(cwd);
  return typeof config.compactEvery === "number" && config.compactEvery > 0
    ? Math.floor(config.compactEvery)
    : null;
}

export function readCompactAtPercent(cwd: string): number | null {
  const config = readConfig(cwd);
  if (config.compactAtPercent === false || config.compactAtPercent === 0)
    return null;
  if (
    typeof config.compactAtPercent === "number" &&
    config.compactAtPercent > 0
  ) {
    return Math.min(100, config.compactAtPercent);
  }
  if (config.compactAtTokens !== undefined) return null;
  return DEFAULT_COMPACT_AT_PERCENT;
}

export function readCompactAtTokens(cwd: string): number | null {
  const config = readConfig(cwd);
  if (
    typeof config.compactAtTokens === "number" &&
    config.compactAtTokens > 0
  ) {
    return Math.floor(config.compactAtTokens);
  }
  return null;
}

export function resolveWorkDir(ctxCwd: string): string {
  const config = readConfig(ctxCwd);
  if (!config.workingDir) return ctxCwd;
  return path.isAbsolute(config.workingDir)
    ? config.workingDir
    : path.resolve(ctxCwd, config.workingDir);
}

/** Refresh config-driven limits from .auto/config.json so live edits take effect immediately. */
export function refreshConfigLimits(cwd: string, state: ExperimentState): void {
  const cfg = readConfig(cwd);
  state.maxExperiments = readMaxExperiments(cwd);
  state.compactEvery = readCompactEvery(cwd);
  state.compactAtPercent = readCompactAtPercent(cwd);
  state.compactAtTokens = readCompactAtTokens(cwd);
  if (cfg.selectionStrategy === "geomean" || cfg.selectionStrategy === "pareto") {
    state.selectionStrategy = cfg.selectionStrategy;
  }
  if (cfg.maxRegressionPercent === null) {
    state.maxRegressionPercent = null;
  } else if (
    typeof cfg.maxRegressionPercent === "number" &&
    Number.isFinite(cfg.maxRegressionPercent) &&
    cfg.maxRegressionPercent > 0
  ) {
    state.maxRegressionPercent = cfg.maxRegressionPercent;
  }

  if (cfg.objectiveDirections && typeof cfg.objectiveDirections === "object") {
    const primaryDir = cfg.objectiveDirections[state.metricName];
    if (primaryDir === "lower" || primaryDir === "higher")
      state.bestDirection = primaryDir;
    for (const sm of state.secondaryMetrics) {
      const d = cfg.objectiveDirections[sm.name];
      if (d === "lower" || d === "higher") sm.direction = d;
    }
  }

  if (cfg.objectiveWeights && typeof cfg.objectiveWeights === "object") {
    const known = new Map<string, ObjectiveDef>();
    known.set(state.metricName, {
      name: state.metricName,
      unit: state.metricUnit,
      direction: state.bestDirection,
      weight: 1,
    });
    for (const obj of state.objectives) known.set(obj.name, { ...obj });
    for (const sm of state.secondaryMetrics) {
      if (!known.has(sm.name)) {
        known.set(sm.name, {
          name: sm.name,
          unit: sm.unit,
          direction: resolveSecondaryDirection(sm, state.bestDirection),
          weight: 0,
        });
      }
    }

    const nextActive: ObjectiveDef[] = [];
    for (const [name, def] of known.entries()) {
      const overrideDir = cfg.objectiveDirections?.[name];
      const dir =
        overrideDir === "lower" || overrideDir === "higher"
          ? overrideDir
          : def.direction;
      const w = cfg.objectiveWeights[name];
      const effWeight =
        typeof w === "number" && Number.isFinite(w)
          ? w
          : (state.objectives.find((o) => o.name === name)?.weight ??
            (name === state.metricName ? 1 : 0));
      if (effWeight > 0) {
        nextActive.push({ ...def, direction: dir, weight: effWeight });
      }
    }
    if (nextActive.length >= 2) {
      state.objectives = nextActive;
    } else if (nextActive.length === 1) {
      state.objectives = [];
      state.metricName = nextActive[0].name;
      state.metricUnit = nextActive[0].unit ?? "";
      state.bestDirection = nextActive[0].direction;
    }
  } else if (
    cfg.objectiveDirections &&
    typeof cfg.objectiveDirections === "object"
  ) {
    for (const obj of state.objectives) {
      const d = cfg.objectiveDirections[obj.name];
      if (d === "lower" || d === "higher") obj.direction = d;
    }
  }
}

// ---------------------------------------------------------------------------
// Reconstruction
// ---------------------------------------------------------------------------

export function reconstructStateFromLog(workDir: string): ExperimentState {
  const state = createExperimentState();
  const jsonlPath = sessionFilePath(workDir, "log");
  if (!fs.existsSync(jsonlPath)) return state;

  try {
    const reconstructed = reconstructJsonlState(
      fs.readFileSync(jsonlPath, "utf-8"),
    );
    state.name = reconstructed.name;
    state.metricName = reconstructed.metricName;
    state.metricUnit = reconstructed.metricUnit;
    state.bestDirection = reconstructed.bestDirection;
    state.objectives = reconstructed.objectives.map((o) => ({ ...o }));
    state.currentSegment = reconstructed.currentSegment;
    state.results = reconstructed.results.map((result) => ({
      ...result,
      metrics: { ...result.metrics },
    }));
    state.secondaryMetrics = reconstructed.secondaryMetrics.map((metric) => ({
      ...metric,
    }));
    if (state.results.length > 0) {
      state.bestMetric = findBaselineMetric(state.results, state.currentSegment);
      state.confidence = computeConfidence(
        state.results,
        state.currentSegment,
        state.bestDirection,
      );
    }
  } catch {
    // A corrupt log is treated as empty; the next run rewrites a valid entry.
  }
  return state;
}

// ---------------------------------------------------------------------------
// Metrics
// ---------------------------------------------------------------------------

const METRIC_LINE_PREFIX = "METRIC";
const DENIED_METRIC_NAMES = new Set(["__proto__", "constructor", "prototype"]);

export function parseMetricLines(output: string): Map<string, number> {
  const metrics = new Map<string, number>();
  const regex = new RegExp(
    `^${METRIC_LINE_PREFIX}\\s+([\\w.µ]+)=(\\S+)\\s*$`,
    "gm",
  );
  let match: RegExpExecArray | null;
  while ((match = regex.exec(output)) !== null) {
    const name = match[1];
    if (DENIED_METRIC_NAMES.has(name)) continue;
    const value = Number(match[2]);
    if (Number.isFinite(value)) metrics.set(name, value);
  }
  return metrics;
}

export function isBetter(
  current: number,
  best: number,
  direction: "lower" | "higher",
): boolean {
  return direction === "lower" ? current < best : current > best;
}

export function currentResults(
  results: ExperimentResult[],
  segment: number,
): ExperimentResult[] {
  return results.filter((r) => r.segment === segment);
}

export function findBaselineMetric(
  results: ExperimentResult[],
  segment: number,
): number | null {
  const baseline = results.find(
    (r) =>
      r.segment === segment && r.status === "keep" && Number.isFinite(r.metric),
  );
  return baseline?.metric ?? null;
}

export function findBestMetric(
  results: ExperimentResult[],
  segment: number,
  direction: "lower" | "higher",
): number | null {
  let best: number | null = null;
  for (const r of results) {
    if (r.segment !== segment || r.status !== "keep" || !Number.isFinite(r.metric))
      continue;
    if (best === null || isBetter(r.metric, best, direction)) best = r.metric;
  }
  return best;
}

export function findBaselineRunNumber(
  results: ExperimentResult[],
  segment: number,
): number | null {
  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    if (r.segment === segment && r.status === "keep" && Number.isFinite(r.metric))
      return i + 1;
  }
  return null;
}

export function findBaselineSecondary(
  results: ExperimentResult[],
  segment: number,
  secondaryMetrics: MetricDef[],
): Record<string, number> {
  const baseline = results.find(
    (r) =>
      r.segment === segment && r.status === "keep" && Number.isFinite(r.metric),
  );
  if (!baseline) return {};
  const out: Record<string, number> = {};
  for (const metric of secondaryMetrics) {
    const value = baseline.metrics[metric.name];
    if (typeof value === "number") out[metric.name] = value;
  }
  return out;
}

export function sortedMedian(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

export function computeConfidence(
  results: ExperimentResult[],
  segment: number,
  direction: "lower" | "higher",
): number | null {
  const cur = currentResults(results, segment).filter(
    (r) => (r.status === "keep" || r.status === "discard") && r.metric > 0,
  );
  if (cur.length < 3) return null;

  const values = cur.map((r) => r.metric);
  const median = sortedMedian(values);
  const deviations = values.map((v) => Math.abs(v - median));
  const mad = sortedMedian(deviations);

  const stepDeltas: number[] = [];
  for (let i = 1; i < values.length; i++) {
    const d = Math.abs(values[i] - values[i - 1]);
    if (d > 0) stepDeltas.push(d);
  }
  const stepMedian = stepDeltas.length > 0 ? sortedMedian(stepDeltas) : 0;
  const noiseFloor =
    mad > 0 && stepMedian > 0 ? Math.min(mad, stepMedian) : mad || stepMedian;
  if (noiseFloor === 0) return null;

  const baseline = findBaselineMetric(results, segment);
  if (baseline === null) return null;

  let bestKept: number | null = null;
  let prevBestKept: number | null = null;
  for (const r of cur) {
    if (r.status === "keep" && r.metric > 0) {
      if (bestKept === null) {
        bestKept = r.metric;
      } else if (isBetter(r.metric, bestKept, direction)) {
        prevBestKept = bestKept;
        bestKept = r.metric;
      }
    }
  }
  if (bestKept === null || bestKept === baseline) return null;

  const reference = prevBestKept ?? baseline;
  return Math.abs(bestKept - reference) / noiseFloor;
}

export function countConsecutiveDiscardOrCrashResults(
  state: Pick<ExperimentState, "results" | "currentSegment">,
): number {
  const cur = currentResults(state.results, state.currentSegment);
  let streak = 0;
  for (let i = cur.length - 1; i >= 0; i--) {
    const status = cur[i].status;
    if (status === "discard" || status === "crash" || status === "checks_failed")
      streak++;
    else break;
  }
  return streak;
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

export function commas(n: number): string {
  const s = String(Math.round(n));
  const parts: string[] = [];
  for (let i = s.length; i > 0; i -= 3) {
    parts.unshift(s.slice(Math.max(0, i - 3), i));
  }
  return parts.join(",");
}

export function fmtNum(n: number, decimals: number = 0): string {
  if (decimals > 0) {
    const int = Math.floor(Math.abs(n));
    const frac = (Math.abs(n) - int).toFixed(decimals).slice(1);
    return (n < 0 ? "-" : "") + commas(int) + frac;
  }
  return commas(n);
}

export function formatNum(value: number | null, unit: string): string {
  if (value === null) return "—";
  const u = unit || "";
  if (value === Math.round(value)) return fmtNum(value) + u;
  return fmtNum(value, 2) + u;
}

export function formatElapsed(ms: number): string {
  const totalSec = Math.floor(ms / 1000);
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  if (m > 0) return `${m}m ${String(s).padStart(2, "0")}s`;
  return `${s}s`;
}

export interface TailTruncation {
  content: string;
  truncated: boolean;
  truncatedBy?: "lines" | "bytes";
  outputLines: number;
  totalLines: number;
}

/** Keep the last `maxLines` lines and the last `maxBytes` bytes. */
export function truncateTail(
  text: string,
  maxLines: number,
  maxBytes: number,
): TailTruncation {
  const totalLines = text.split("\n").length;
  let content = text;
  let truncated = false;
  let truncatedBy: "lines" | "bytes" | undefined;

  if (Buffer.byteLength(content, "utf8") > maxBytes) {
    const buf = Buffer.from(content, "utf8");
    content = buf.subarray(buf.length - maxBytes).toString("utf8");
    truncated = true;
    truncatedBy = "bytes";
  }

  const lines = content.split("\n");
  if (lines.length > maxLines) {
    content = lines.slice(-maxLines).join("\n");
    truncated = true;
    truncatedBy = "lines";
  }

  return {
    content,
    truncated,
    truncatedBy,
    outputLines: content.split("\n").length,
    totalLines,
  };
}

// ---------------------------------------------------------------------------
// Process helpers
// ---------------------------------------------------------------------------

let cachedBashExecutable: string | undefined;

/**
 * Resolve a bash executable suitable for running `.auto/*.sh` scripts.
 *
 * On Windows, bare `"bash"` often resolves to `WindowsApps\bash.exe` (WSL),
 * which runs in Linux without Windows toolchains/GPUs and rejects `C:/...`
 * script paths. Prefer Git Bash when installed; allow overriding via
 * `OPENCODE_AUTORESEARCH_BASH` or `GIT_BASH`.
 */
export function resolveBashExecutable(): string {
  const envOverride = process.env.OPENCODE_AUTORESEARCH_BASH?.trim();
  if (envOverride) return envOverride;
  if (cachedBashExecutable) return cachedBashExecutable;

  if (process.platform !== "win32") {
    cachedBashExecutable = "bash";
    return cachedBashExecutable;
  }

  const candidates: string[] = [];
  if (process.env.GIT_BASH?.trim()) {
    candidates.push(process.env.GIT_BASH.trim());
  }

  const programFiles = [
    process.env.ProgramFiles,
    process.env["ProgramFiles(x86)"],
    process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, "Programs")
      : undefined,
  ].filter((dir): dir is string => Boolean(dir));

  for (const base of programFiles) {
    candidates.push(path.join(base, "Git", "bin", "bash.exe"));
    candidates.push(path.join(base, "Git", "usr", "bin", "bash.exe"));
  }

  const pathEntries = (process.env.PATH ?? "")
    .split(path.delimiter)
    .filter(Boolean);
  for (const entry of pathEntries) {
    const gitExe = path.join(entry, "git.exe");
    if (fs.existsSync(gitExe)) {
      const gitRoot = path.resolve(entry, "..");
      candidates.push(path.join(gitRoot, "bin", "bash.exe"));
      candidates.push(path.join(gitRoot, "usr", "bin", "bash.exe"));
    }
    const bashExe = path.join(entry, "bash.exe");
    if (
      fs.existsSync(bashExe) &&
      !/\\(?:WindowsApps|System32|SysWOW64)\\/i.test(bashExe)
    ) {
      candidates.push(bashExe);
    }
  }

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        cachedBashExecutable = candidate;
        return cachedBashExecutable;
      }
    } catch {
      // Try the next candidate.
    }
  }

  cachedBashExecutable = "bash";
  return cachedBashExecutable;
}

/**
 * Format a script path for bash execution. Prefer a `./`-prefixed path
 * relative to `cwd` when inside `cwd` so scripts work in both Git Bash and
 * WSL bash without drive-letter translation issues.
 */
export function toBashScriptArg(scriptPath: string, cwd: string): string {
  const rel = path.relative(cwd, scriptPath);
  if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
    return `./${rel.replace(/\\/g, "/")}`;
  }
  return scriptPath.replace(/\\/g, "/");
}

export type Exec = (
  cmd: string,
  args: string[],
  opts: { cwd: string; timeout: number },
) => Promise<{ code: number; stdout: string; stderr: string }>;

export const exec: Exec = (cmd, args, opts) =>
  new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      timeout: opts.timeout,
      windowsHide: true,
    });
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      resolve({ code, stdout, stderr });
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      stderr += error.message;
      finish(-1);
    });
    child.on("close", (code) => finish(code ?? -1));
  });

export function killTree(pid: number): void {
  if (process.platform === "win32") {
    try {
      spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
    } catch {
      // Process may have already exited.
    }
    return;
  }
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // Process may have already exited.
    }
  }
}

export function isAutoresearchShCommand(command: string): boolean {
  let cmd = command.trim();
  cmd = cmd.replace(/^(?:\w+=\S*\s+)+/, "");
  let prev: string;
  do {
    prev = cmd;
    cmd = cmd.replace(
      /^(?:env|time|nice|nohup)(?:\s+-\S+(?:\s+\d+)?)*\s+/,
      "",
    );
  } while (cmd !== prev);
  return /^(?:(?:bash|sh|source)\s+(?:-\w+\s+)*)?(?:\/|\.{1,2}\/|[\w.-]+\/)*(?:autoresearch\.sh|\.auto\/measure\.sh)(?:\s|$)/.test(
    cmd,
  );
}

export function workDirTag(workDir: string): string {
  return createHash("sha256").update(workDir).digest("hex").slice(0, 8);
}

export function tempLogPath(workDir: string, suffix: string): string {
  return path.join(
    tmpdir(),
    `opencode-autoresearch-${workDirTag(workDir)}-${suffix}.log`,
  );
}

export function randomId(): string {
  return randomBytes(8).toString("hex");
}
