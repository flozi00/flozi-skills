/**
 * `experiment_init` and `experiment_run`.
 *
 * Ported from pi-autoresearch (MIT, David Cortes / Tobi Lutke), adapted for
 * OpenCode: the durable log is `.auto/log.jsonl`, and the loop continues from
 * the `experimental.idle` hook instead of Pi's `agent_before_settle`.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

import { restoreLastKeptCode, SESSION_FILE_EXCLUDES } from "./attempts";
import {
  appendHookLogEntryIfConfigured,
  runHook,
  steerMessageFor,
  type HookPayload,
  type SessionSnapshot,
} from "./hooks";
import {
  firstComparableBaseline,
  parseJsonlEntry,
} from "./jsonl";
import {
  classifyCandidate,
  classifyGeoMeanCandidate,
  computeParetoFrontier,
  findCrossoverPair,
  frontierBranchName,
  type CandidatePoint,
  type ObjectiveDef,
} from "./pareto";
import { resolveSecondaryDirection } from "./projection";
import { ensureAutoGitExcluded } from "./session-log";
import {
  computeConfidence,
  currentResults,
  exec,
  findBaselineMetric,
  findBaselineSecondary,
  findBestMetric,
  formatElapsed,
  formatNum,
  isAutoresearchShCommand,
  isBetter,
  killTree,
  parseMetricLines,
  readExperimentTimeGoalSeconds,
  refreshConfigLimits,
  resolveBashExecutable,
  resolveWorkDir,
  tempLogPath,
  toBashScriptArg,
  truncateTail,
  writeConfigPatch,
  type ASI,
  type ExperimentResult,
  type ExperimentState,
} from "./state";
import {
  formatDuration,
  summarizeTiming,
  timingSummary,
  TimingCollector,
  type ExperimentTiming,
} from "./timing";
import {
  DEFAULT_TIME_GOAL_SECONDS,
  selectExperimentTips,
  type SecondaryRegression,
} from "./tips";
import { sessionFilePath, ensureParentDir } from "./paths";
import {
  getRuntime,
  reloadState,
  saveLoop,
} from "./runtime";

const EXPERIMENT_MAX_LINES = 10;
const EXPERIMENT_MAX_BYTES = 4 * 1024;

export interface InitParams {
  name: string;
  metric_name: string;
  metric_unit?: string;
  direction?: "lower" | "higher";
  objectives?: Array<{
    name: string;
    unit?: string;
    direction: "lower" | "higher";
    weight?: number;
    min_delta_percent?: number;
  }>;
  strategy?: "geomean" | "pareto";
}

export interface RunParams {
  description: string;
  hypothesis?: string;
  command?: string;
  timeout_seconds?: number;
  checks_timeout_seconds?: number;
  keep_on_tie?: boolean;
  revisits_run?: number;
  prev_learning?: string;
  asi?: Record<string, unknown>;
}

export interface ToolResult {
  content: string;
  metadata?: Record<string, unknown>;
}

export interface RunContext {
  signal?: AbortSignal;
  progress?: (update: Record<string, unknown>) => Promise<void>;
}

function errorMessage(error: unknown): string {
  if (!error) return "unknown error";
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

function validateWorkDir(workDir: string): string | null {
  try {
    if (!fs.existsSync(workDir)) return `Working directory does not exist: ${workDir}`;
    if (!fs.statSync(workDir).isDirectory())
      return `Working directory is not a directory: ${workDir}`;
    return null;
  } catch (error) {
    return `Cannot access working directory ${workDir}: ${errorMessage(error)}`;
  }
}

function jsonlPath(workDir: string): string {
  return sessionFilePath(workDir, "log");
}

function appendJsonl(workDir: string, entry: Record<string, unknown>): void {
  const file = jsonlPath(workDir);
  ensureParentDir(file);
  fs.appendFileSync(file, JSON.stringify(entry) + "\n");
}

function buildSessionSnapshot(state: ExperimentState): SessionSnapshot {
  return {
    metric_name: state.metricName,
    metric_unit: state.metricUnit,
    direction: state.bestDirection,
    baseline_metric: state.bestMetric,
    best_metric: findBestMetric(
      state.results,
      state.currentSegment,
      state.bestDirection,
    ),
    run_count: state.results.length,
    goal: state.name ?? "",
  };
}

function readLastRun(workDir: string): Record<string, unknown> | null {
  const file = jsonlPath(workDir);
  if (!fs.existsSync(file)) return null;
  const lines = fs.readFileSync(file, "utf-8").split("\n").filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const entry = parseJsonlEntry(lines[i]);
    if (entry && typeof entry.run === "number") return entry;
  }
  return null;
}

async function fireHook(payload: HookPayload): Promise<string | null> {
  const result = await runHook(payload);
  appendHookLogEntryIfConfigured(jsonlPath(payload.cwd), payload.event, result);
  return steerMessageFor(payload.event, result);
}

// ---------------------------------------------------------------------------
// experiment_init
// ---------------------------------------------------------------------------

export async function experimentInit(
  ctx: import("@opencode/plugin").Plugin.Context,
  sessionID: string,
  params: InitParams,
): Promise<ToolResult> {
  const runtime = await getRuntime(ctx, sessionID);
  const state = runtime.state;
  const workDir = resolveWorkDir(runtime.directory);

  const workDirError = validateWorkDir(workDir);
  if (workDirError) return { content: `❌ ${workDirError}` };

  const isReinit = state.results.length > 0;

  state.name = params.name;
  const normalizedObjectives: ObjectiveDef[] =
    Array.isArray(params.objectives) && params.objectives.length >= 2
      ? params.objectives.map((o) => ({
          name: o.name.trim(),
          unit: o.unit ?? "",
          direction: o.direction === "higher" ? "higher" : "lower",
          ...(typeof o.weight === "number" &&
          Number.isFinite(o.weight) &&
          o.weight > 0
            ? { weight: o.weight }
            : {}),
          ...(typeof o.min_delta_percent === "number" &&
          o.min_delta_percent > 0
            ? { minDeltaPercent: o.min_delta_percent }
            : {}),
        }))
      : [];
  state.objectives = normalizedObjectives;
  state.selectionStrategy = params.strategy === "pareto" ? "pareto" : "geomean";
  if (params.strategy === "pareto" || params.strategy === "geomean") {
    try {
      writeConfigPatch(runtime.directory, {
        selectionStrategy: state.selectionStrategy,
      });
    } catch {
      // best-effort persist
    }
  }
  state.metricName = normalizedObjectives[0]?.name ?? params.metric_name;
  state.metricUnit =
    normalizedObjectives[0]?.unit ?? (params.metric_unit ?? "");
  if (normalizedObjectives[0]) {
    state.bestDirection = normalizedObjectives[0].direction;
  } else if (params.direction === "lower" || params.direction === "higher") {
    state.bestDirection = params.direction;
  }
  if (isReinit) state.currentSegment++;
  state.bestMetric = null;
  state.secondaryMetrics = normalizedObjectives.slice(1).map((o) => ({
    name: o.name,
    unit: o.unit ?? "",
    direction: o.direction,
  }));
  state.confidence = null;

  refreshConfigLimits(runtime.directory, state);

  ensureAutoGitExcluded(workDir, ".auto");
  const configPayload: Record<string, unknown> = {
    name: state.name,
    metricName: state.metricName,
    metricUnit: state.metricUnit,
    bestDirection: state.bestDirection,
  };
  if (state.objectives.length >= 2) {
    configPayload.objectives = state.objectives;
  }

  try {
    appendJsonl(workDir, { type: "config", ...configPayload });
  } catch (error) {
    return {
      content: `⚠️ Failed to write .auto/log.jsonl: ${errorMessage(error)}`,
    };
  }

  runtime.loop = {
    ...runtime.loop,
    phase: "on",
    resumes: 0,
    sinceCompaction: 0,
    // Arm the idle hook so a setup turn that calls `experiment_init` without
    // running the baseline yet automatically continues into the baseline run.
    logged: true,
  };
  runtime.iterationStartedAt = Date.now();
  await saveLoop(ctx, runtime);

  const reinitNote = isReinit
    ? " (re-initialized — previous results archived, new baseline needed)"
    : "";
  const limitNote =
    state.maxExperiments !== null
      ? `\nMax iterations: ${state.maxExperiments} (from .auto/config.json)`
      : "";
  const workDirNote =
    workDir !== runtime.directory ? `\nWorking directory: ${workDir}` : "";
  const objectivesSummary =
    state.objectives.length >= 2
      ? `\nMulti-objective (${state.selectionStrategy === "geomean" ? "weighted geo-mean Pareto knee" : "full Pareto frontier"}): ${state.objectives
          .map(
            (o) =>
              `${o.name} (${o.unit || "unitless"}, ${o.direction}${(o.weight ?? 1) !== 1 ? `, ${o.weight}×` : ""})`,
          )
          .join(", ")} — edit weights/strategy anytime in .auto/config.json`
      : `\nMetric: ${state.metricName} (${state.metricUnit || "unitless"}, ${state.bestDirection} is better)`;

  return {
    content: `✅ Experiment initialized: "${state.name}"${reinitNote}${objectivesSummary}${limitNote}${workDirNote}\nConfig written to .auto/log.jsonl. Now run the baseline with experiment_run.`,
    metadata: { state },
  };
}

// ---------------------------------------------------------------------------
// Process runner
// ---------------------------------------------------------------------------

interface ProcessResult {
  exitCode: number | null;
  killed: boolean;
  output: string;
  totalBytes: number;
}

function runProcess(options: {
  command: string;
  args: string[];
  cwd: string;
  timeoutMs: number;
  signal?: AbortSignal;
  detached?: boolean;
  onData?: (chunk: Buffer) => void;
  onTick?: () => void;
}): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    let timedOut = false;
    const child = spawn(options.command, options.args, {
      cwd: options.cwd,
      detached: options.detached === true,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const handle = (data: Buffer) => {
      totalBytes += data.length;
      chunks.push(data);
      options.onData?.(data);
    };
    child.stdout?.on("data", handle);
    child.stderr?.on("data", handle);

    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    if (options.timeoutMs > 0) {
      timeoutHandle = setTimeout(() => {
        timedOut = true;
        if (child.pid) killTree(child.pid);
      }, options.timeoutMs);
    }

    const onAbort = () => {
      if (child.pid) killTree(child.pid);
      else child.kill();
    };
    if (options.signal) {
      if (options.signal.aborted) onAbort();
      else options.signal.addEventListener("abort", onAbort, { once: true });
    }

    const tick = options.onTick
      ? setInterval(() => options.onTick?.(), 1000)
      : undefined;

    const cleanup = () => {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      if (tick) clearInterval(tick);
      if (options.signal) options.signal.removeEventListener("abort", onAbort);
    };

    child.on("error", (error) => {
      cleanup();
      reject(error);
    });
    child.on("close", (code) => {
      cleanup();
      if (options.signal?.aborted) {
        reject(new Error("aborted"));
        return;
      }
      resolve({
        exitCode: code,
        killed: timedOut,
        output: Buffer.concat(chunks).toString("utf-8"),
        totalBytes,
      });
    });
  });
}

// ---------------------------------------------------------------------------
// experiment_run
// ---------------------------------------------------------------------------

export async function experimentRun(
  ctx: import("@opencode/plugin").Plugin.Context,
  sessionID: string,
  params: RunParams,
  runCtx: RunContext = {},
): Promise<ToolResult> {
  const runtime = await getRuntime(ctx, sessionID);
  const state = runtime.state;
  refreshConfigLimits(runtime.directory, state);

  const workDir = resolveWorkDir(runtime.directory);
  const workDirError = validateWorkDir(workDir);
  if (workDirError) return { content: `❌ ${workDirError}` };

  if (state.maxExperiments !== null) {
    const segCount = currentResults(state.results, state.currentSegment).length;
    if (segCount >= state.maxExperiments) {
      return {
        content: `🛑 Maximum experiments reached (${state.maxExperiments}). The experiment loop is done. To continue, call experiment_init to start a new segment.`,
      };
    }
  }

  const timeout = (params.timeout_seconds ?? 600) * 1000;
  const measurePath = sessionFilePath(workDir, "measure");
  const hasMeasureScript = fs.existsSync(measurePath);
  const benchmarkScriptRel = (
    path.relative(workDir, measurePath) || path.basename(measurePath)
  ).replace(/\\/g, "/");
  const command =
    typeof params.command === "string" && params.command.trim()
      ? params.command.trim()
      : hasMeasureScript
        ? `./${benchmarkScriptRel}`
        : "";

  if (!command) {
    return {
      content: `❌ No command provided and no ${benchmarkScriptRel} found. Pass command or create .auto/measure.sh.`,
    };
  }

  const description =
    typeof params.description === "string" && params.description.trim()
      ? params.description.trim()
      : command;

  if (hasMeasureScript && !isAutoresearchShCommand(command)) {
    return {
      content: `❌ ${benchmarkScriptRel} exists — you must run it instead of a custom command.\n\nFound: ${measurePath}\nYour command: ${command}\n\nOmit command (defaults to ./${benchmarkScriptRel}) or pass command: "./${benchmarkScriptRel}".`,
    };
  }

  const hadPriorRun = state.results.length > 0;
  const prevLearning =
    typeof params.prev_learning === "string" ? params.prev_learning.trim() : "";
  if (prevLearning && hadPriorRun) {
    const prevRun = state.results[state.results.length - 1]!;
    prevRun.asi = { ...(prevRun.asi ?? {}), learning: prevLearning };
    appendPrevLearningToLog(workDir, state.results.length, prevLearning);
  }

  runtime.benchmark = { startedAt: Date.now(), command };
  const t0 = Date.now();
  const collector = new TimingCollector(t0);
  let runTiming: ExperimentTiming;
  let runEndedAt = t0;
  const automaticStart = `TIMING start experiment_run ${t0}`;

  const fullOutputPath = tempLogPath(workDir, "last-run");
  let outputStream: fs.WriteStream | undefined;
  try {
    outputStream = fs.createWriteStream(fullOutputPath);
    outputStream.on("error", () => {
      outputStream = undefined;
    });
  } catch {
    outputStream = undefined;
  }

  let lastTail = "";
  const progress = runCtx.progress;
  const onTick = progress
    ? () => {
        const elapsed = formatElapsed(Date.now() - t0);
        const tail = truncateTail(lastTail, 20, 2048).content;
        void progress({ phase: "running", elapsed, tail });
      }
    : undefined;

  const bashExe = resolveBashExecutable();

  let processResult: ProcessResult;
  try {
    processResult = await runProcess({
      command: bashExe,
      args: ["-c", command],
      cwd: workDir,
      timeoutMs: timeout,
      signal: runCtx.signal,
      detached: process.platform !== "win32",
      onData: (chunk) => {
        collector.feed(chunk, "stdout");
        outputStream?.write(chunk);
        lastTail += chunk.toString("utf8");
        if (lastTail.length > 64 * 1024) lastTail = lastTail.slice(-32 * 1024);
      },
      onTick,
    });
  } catch (error) {
    outputStream?.end();
    runtime.benchmark = undefined;
    return { content: `❌ Benchmark failed to start: ${errorMessage(error)}` };
  } finally {
    runEndedAt = Date.now();
    const spans = collector.finish(runEndedAt);
    spans.push({
      name: "experiment_run",
      startedAt: t0,
      endedAt: runEndedAt,
      source: "automatic",
    });
    runTiming = { ...summarizeTiming(spans), warnings: [...collector.warnings] };
    runtime.benchmark = undefined;
  }
  outputStream?.end();

  const { exitCode, killed: timedOut, output } = processResult;
  const durationSeconds = (runEndedAt - t0) / 1000;
  const benchmarkPassed = exitCode === 0 && !timedOut;

  // Checks
  let checksPass: boolean | null = null;
  let checksTimedOut = false;
  let checksOutput = "";
  let checksDuration = 0;
  const checksPath = sessionFilePath(workDir, "checks");
  if (benchmarkPassed && fs.existsSync(checksPath)) {
    const checksTimeout = (params.checks_timeout_seconds ?? 300) * 1000;
    const ct0 = Date.now();
    try {
      const checksResult = await runProcess({
        command: bashExe,
        args: [toBashScriptArg(checksPath, workDir)],
        cwd: workDir,
        timeoutMs: checksTimeout,
        signal: runCtx.signal,
        detached: process.platform !== "win32",
      });
      checksDuration = (Date.now() - ct0) / 1000;
      checksTimedOut = checksResult.killed;
      checksPass = checksResult.exitCode === 0 && !checksResult.killed;
      checksOutput = checksResult.output.trim();
    } catch (error) {
      checksDuration = (Date.now() - ct0) / 1000;
      checksPass = false;
      checksOutput = errorMessage(error);
    }
    runTiming!.spans.push({
      name: "checks",
      startedAt: ct0,
      endedAt: Date.now(),
      source: "automatic",
    });
  }
  if (runCtx.signal?.aborted) throw new Error("aborted");
  runTiming = {
    ...summarizeTiming(runTiming!.spans),
    warnings: [...collector.warnings],
  };

  const passed = benchmarkPassed && (checksPass === null || checksPass);

  let checksLogPath: string | undefined;
  if (checksPass !== null) {
    checksLogPath = tempLogPath(workDir, "last-checks");
    try {
      fs.writeFileSync(checksLogPath, checksOutput);
    } catch {
      // best-effort temp log
    }
  }

  const llmTruncation = truncateTail(
    output,
    EXPERIMENT_MAX_LINES,
    EXPERIMENT_MAX_BYTES,
  );

  const parsedMetricMap = parseMetricLines(output);
  const parsedMetrics =
    parsedMetricMap.size > 0 ? Object.fromEntries(parsedMetricMap) : null;
  const parsedPrimary = parsedMetricMap.get(state.metricName) ?? null;
  const parsedSecondary: Record<string, number> = {};
  if (parsedMetrics) {
    for (const [k, v] of Object.entries(parsedMetrics)) {
      if (k !== state.metricName) parsedSecondary[k] = v;
    }
  }

  const isMultiObjMode = state.objectives.length >= 2;
  const isParetoMode =
    isMultiObjMode && state.selectionStrategy === "pareto";
  const missingObjectives = isMultiObjMode
    ? state.objectives
        .filter((o) => !parsedMetricMap.has(o.name))
        .map((o) => o.name)
    : parsedPrimary === null
      ? [state.metricName]
      : [];
  const invalidHigherObjectives =
    isMultiObjMode && missingObjectives.length === 0
      ? state.objectives
          .filter(
            (o) =>
              o.direction === "higher" &&
              (parsedMetricMap.get(o.name) ?? 0) <= 0,
          )
          .map((o) => `${o.name}=${parsedMetricMap.get(o.name)}`)
      : [];
  if (
    benchmarkPassed &&
    checksPass !== false &&
    (missingObjectives.length > 0 || invalidHigherObjectives.length > 0)
  ) {
    const foundKeys = parsedMetrics ? Object.keys(parsedMetrics) : [];
    let errText =
      missingObjectives.length > 0
        ? `❌ Incompatible benchmark output — command exited 0 in ${formatDuration(durationSeconds)} but did not emit required METRIC line(s): ${missingObjectives.map((k) => `"METRIC ${k}=<number>"`).join(", ")}.\n`
        : `❌ Invalid benchmark output — higher-is-better objective(s) must be > 0 (got ${invalidHigherObjectives.join(", ")}); fix .auto/measure.sh so a broken zero never anchors the baseline/frontier.\n`;
    if (foundKeys.length > 0) {
      errText += `Found METRIC keys: ${foundKeys.join(", ")}.\n`;
    }
    errText += `Not logged yet; working tree was NOT committed or reverted. Fix the benchmark output format and re-run experiment_run.\n`;
    errText += `${automaticStart}\nTIMING end experiment_run ${runEndedAt}\n`;
    errText += `⏱ ${timingSummary(runTiming)}\n`;
    errText += `\n${llmTruncation.content}`;
    if (llmTruncation.truncated) {
      errText += `\n\n[Truncated. Full output: ${fullOutputPath}]`;
    }
    return { content: errText, metadata: { logged: false } };
  }

  const prevBest = findBestMetric(
    state.results,
    state.currentSegment,
    state.bestDirection,
  );
  let status: ExperimentResult["status"];
  let metric: number;
  let paretoDominatedRuns: number[] = [];
  let paretoDominatedBy: number[] = [];
  let geoMeanSummaryNote = "";
  let geoMeanDiscardReason = "";

  if (!benchmarkPassed) {
    status = "crash";
    metric = 0;
  } else if (checksPass === false) {
    status = "checks_failed";
    metric = parsedPrimary ?? 0;
  } else if (isMultiObjMode && state.selectionStrategy === "geomean") {
    metric = parsedPrimary!;
    const existingKept = buildParetoCandidates(
      state.results,
      state.currentSegment,
      state.metricName,
    );
    const candidateValues: Record<string, number> = {
      [state.metricName]: metric,
      ...parsedSecondary,
    };
    const verdict = classifyGeoMeanCandidate(
      candidateValues,
      existingKept,
      state.objectives,
      state.maxRegressionPercent,
      params.keep_on_tie === true,
    );
    status = verdict.status;
    if (verdict.score) {
      const perObj = state.objectives
        .map((o) => {
          const p = verdict.score!.perObjectiveRawPct[o.name];
          return `${o.name} ${p >= 0 ? "+" : ""}${p.toFixed(1)}%`;
        })
        .join(", ");
      geoMeanSummaryNote = `Knee (geomean): ${verdict.score.deltaPct >= 0 ? "+" : ""}${verdict.score.deltaPct.toFixed(1)}% vs baseline (${perObj})`;
    }
    if (verdict.status === "discard") geoMeanDiscardReason = verdict.reason;
  } else if (isParetoMode) {
    metric = parsedPrimary!;
    const prevFrontier = computeParetoFrontier(
      buildParetoCandidates(state.results, state.currentSegment, state.metricName),
      state.objectives,
    ).frontier;
    const candidateValues: Record<string, number> = {
      [state.metricName]: metric,
      ...parsedSecondary,
    };
    const verdict = classifyCandidate(
      candidateValues,
      prevFrontier,
      state.objectives,
      params.keep_on_tie === true,
    );
    if (verdict.status === "keep") {
      status = "keep";
      paretoDominatedRuns = verdict.dominatedRuns;
    } else {
      status = "discard";
      paretoDominatedBy = verdict.dominatedBy;
    }
  } else {
    metric = parsedPrimary!;
    const improved =
      prevBest === null || isBetter(metric, prevBest, state.bestDirection);
    const keepTie =
      params.keep_on_tie === true && prevBest !== null && metric === prevBest;
    status = improved || keepTie ? "keep" : "discard";
  }

  const rawAsi: Record<string, unknown> =
    params.asi && typeof params.asi === "object" && !Array.isArray(params.asi)
      ? { ...(params.asi as Record<string, unknown>) }
      : {};
  if (
    typeof params.hypothesis === "string" &&
    params.hypothesis.trim() &&
    !rawAsi.hypothesis
  ) {
    rawAsi.hypothesis = params.hypothesis.trim();
  }
  if (
    typeof params.revisits_run === "number" &&
    Number.isInteger(params.revisits_run) &&
    params.revisits_run > 0
  ) {
    rawAsi.revisits_run = params.revisits_run;
  }
  if (status === "crash" && !rawAsi.rollback_reason) {
    rawAsi.rollback_reason = timedOut
      ? `benchmark timeout (${formatDuration(durationSeconds)})`
      : `benchmark failed (exit ${exitCode})`;
  } else if (status === "checks_failed" && !rawAsi.rollback_reason) {
    rawAsi.rollback_reason = checksTimedOut
      ? `checks timeout (${formatDuration(checksDuration)})`
      : "checks.sh failed";
  }
  if (isParetoMode && status === "keep") {
    rawAsi.frontier_branch = frontierBranchName(state.results.length + 1);
    if (paretoDominatedRuns.length > 0)
      rawAsi.dominated_runs = paretoDominatedRuns;
  } else if (
    isParetoMode &&
    status === "discard" &&
    paretoDominatedBy.length > 0
  ) {
    rawAsi.dominated_by = paretoDominatedBy;
  }
  const mergedASI =
    Object.keys(rawAsi).length > 0 ? (rawAsi as ASI) : undefined;

  const loopEndedAt = Date.now();
  const fullTiming: ExperimentTiming = {
    ...summarizeTiming(
      runTiming.spans,
      runtime.iterationStartedAt,
      loopEndedAt,
    ),
    warnings: runTiming.warnings,
  };
  runtime.iterationStartedAt = loopEndedAt;

  const secondaryMetrics: Record<string, number> =
    status === "crash" ? {} : parsedSecondary;

  let commitSha = "";
  try {
    const headResult = await exec("git", ["rev-parse", "--short=7", "HEAD"], {
      cwd: workDir,
      timeout: 5000,
    });
    if (headResult.code === 0)
      commitSha = (headResult.stdout || "").trim().slice(0, 7);
  } catch {
    // Non-git workdir
  }

  const experiment: ExperimentResult = {
    commit: commitSha,
    metric,
    metrics: secondaryMetrics,
    status,
    description,
    timestamp: loopEndedAt,
    segment: state.currentSegment,
    confidence: null,
    asi: mergedASI,
    timing: fullTiming,
    metricName: state.metricName,
    metricUnit: state.metricUnit,
    direction: state.bestDirection,
  };

  state.results.push(experiment);

  for (const name of Object.keys(secondaryMetrics)) {
    if (!state.secondaryMetrics.find((m) => m.name === name)) {
      let unit = "";
      if (name.endsWith("µs")) unit = "µs";
      else if (name.endsWith("_ms")) unit = "ms";
      else if (name.endsWith("_s") || name.endsWith("_sec")) unit = "s";
      else if (name.endsWith("_kb")) unit = "kb";
      else if (name.endsWith("_mb")) unit = "mb";
      state.secondaryMetrics.push({ name, unit });
    }
  }

  state.bestMetric = findBaselineMetric(state.results, state.currentSegment);
  state.confidence = computeConfidence(
    state.results,
    state.currentSegment,
    state.bestDirection,
  );
  experiment.confidence = state.confidence;

  const segmentCount = currentResults(
    state.results,
    state.currentSegment,
  ).length;

  let gitSummary = "";
  if (status === "keep") {
    try {
      const resultData: Record<string, unknown> = {
        status,
        [state.metricName || "metric"]: metric,
        ...secondaryMetrics,
      };
      const commitMsg = `${description}\n\nResult: ${JSON.stringify(resultData)}`;
      const execOpts = { cwd: workDir, timeout: 10000 };
      const addResult = await exec(
        "git",
        ["add", "-A", "--", ".", ...SESSION_FILE_EXCLUDES],
        execOpts,
      );
      if (addResult.code !== 0) {
        const addErr = (addResult.stdout + addResult.stderr).trim();
        throw new Error(
          `git add failed (exit ${addResult.code}): ${addErr.slice(0, 200)}`,
        );
      }
      const diffResult = await exec(
        "git",
        ["diff", "--cached", "--quiet"],
        execOpts,
      );
      if (diffResult.code === 0) {
        gitSummary += `\n📝 Git: nothing to commit (code tree clean)`;
      } else {
        const gitResult = await exec(
          "git",
          ["commit", "-m", commitMsg],
          execOpts,
        );
        const gitOutput = (gitResult.stdout + gitResult.stderr).trim();
        if (gitResult.code === 0) {
          const firstLine = gitOutput.split("\n")[0] || "";
          gitSummary += `\n📝 Git: committed — ${firstLine}`;
          try {
            const shaResult = await exec(
              "git",
              ["rev-parse", "--short=7", "HEAD"],
              { cwd: workDir, timeout: 5000 },
            );
            const newSha = (shaResult.stdout || "").trim();
            if (newSha && newSha.length >= 7) experiment.commit = newSha;
          } catch {
            // keep prior sha
          }
        } else {
          gitSummary += `\n⚠️ Git commit failed (exit ${gitResult.code}): ${gitOutput.slice(0, 200)}`;
        }
      }

      if (isParetoMode) {
        const branch = frontierBranchName(state.results.length);
        const brRes = await exec(
          "git",
          ["branch", "-f", branch, "HEAD"],
          execOpts,
        );
        if (brRes.code === 0) gitSummary += `\n🌿 Frontier branch: ${branch}`;
        for (const domRun of paretoDominatedRuns) {
          const oldBranch = frontierBranchName(domRun);
          await exec("git", ["branch", "-D", oldBranch], execOpts).catch(
            () => {},
          );
        }
        if (paretoDominatedRuns.length > 0) {
          gitSummary += ` (pruned dominated: ${paretoDominatedRuns.map((n) => `#${n}`).join(", ")})`;
        }
      }
    } catch (error) {
      gitSummary += `\n⚠️ Git commit error: ${errorMessage(error)}`;
    }
  }

  ensureAutoGitExcluded(workDir, ".auto");
  const jsonlEntry: Record<string, unknown> = {
    run: state.results.length,
    ...experiment,
  };
  if (!mergedASI) delete jsonlEntry.asi;

  try {
    appendJsonl(workDir, jsonlEntry);
  } catch (error) {
    gitSummary += `\n⚠️ Failed to write .auto/log.jsonl: ${errorMessage(error)}`;
  }

  const segRuns = currentResults(state.results, state.currentSegment);

  if (status !== "keep") {
    gitSummary += await restoreLastKeptCode(
      exec,
      workDir,
      state.results.length,
      status,
    );
  }

  const statusBadge =
    status === "keep"
      ? "✅ KEEP"
      : status === "discard"
        ? "– DISCARD"
        : status === "checks_failed"
          ? "⚠️ CHECKS FAILED"
          : "💥 CRASH";
  let text = `${statusBadge} #${state.results.length}: ${description}\n`;

  if (timedOut) {
    text += `⏰ TIMEOUT after ${formatDuration(durationSeconds)}\n`;
  } else if (!benchmarkPassed) {
    text += `💥 Benchmark failed (exit code ${exitCode}) in ${formatDuration(durationSeconds)}\n`;
  } else if (checksTimedOut) {
    text += `⏰ Checks timeout (.auto/checks.sh) after ${formatDuration(checksDuration)}\n`;
  } else if (checksPass === false) {
    text += `💥 Checks failed (.auto/checks.sh) in ${formatDuration(checksDuration)}\n`;
  }

  if (state.bestMetric !== null) {
    text += `Baseline ${state.metricName}: ${formatNum(state.bestMetric, state.metricUnit)}`;
    if (
      segmentCount > 1 &&
      metric > 0 &&
      (status === "keep" || status === "discard")
    ) {
      const deltas: string[] = [];
      if (prevBest !== null && prevBest !== 0 && metric !== prevBest) {
        const db = metric - prevBest;
        const pb = ((db / Math.abs(prevBest)) * 100).toFixed(1);
        deltas.push(`${db > 0 ? "+" : ""}${pb}% vs best`);
      }
      if (state.bestMetric !== 0 && metric !== state.bestMetric) {
        const d0 = metric - state.bestMetric;
        const p0 = ((d0 / Math.abs(state.bestMetric)) * 100).toFixed(1);
        deltas.push(`${d0 > 0 ? "+" : ""}${p0}% vs baseline`);
      }
      text += ` | this: ${formatNum(metric, state.metricUnit)}${deltas.length ? ` (${deltas.join(", ")})` : ""}`;
    } else if (status === "keep" && metric > 0) {
      text += ` (new baseline)`;
    }
    text += "\n";
  }

  const original = firstComparableBaseline(
    state.results,
    state.metricName,
    state.metricUnit,
    state.bestDirection,
  );
  if (
    original &&
    original.segment !== state.currentSegment &&
    original.metric !== 0 &&
    status === "keep"
  ) {
    const pct = ((metric - original.metric) / Math.abs(original.metric)) * 100;
    text += `Overall: ${pct >= 0 ? "+" : ""}${pct.toFixed(1)}% from first baseline\n`;
  }

  text += `${automaticStart}\nTIMING end experiment_run ${runEndedAt}\n`;
  text += `⏱ ${timingSummary(fullTiming)}\n`;
  if (collector.warnings.length)
    text += `Timing notes: ${collector.warnings.join("; ")}\n`;

  if (Object.keys(secondaryMetrics).length > 0) {
    const baselines = findBaselineSecondary(
      state.results,
      state.currentSegment,
      state.secondaryMetrics,
    );
    const parts: string[] = [];
    for (const [name, value] of Object.entries(secondaryMetrics)) {
      const def = state.secondaryMetrics.find((m) => m.name === name);
      const unit = def?.unit ?? "";
      let part = `${name}: ${formatNum(value, unit)}`;
      const bv = baselines[name];
      if (bv !== undefined && state.results.length > 1 && bv !== 0) {
        const d = value - bv;
        const p = ((d / bv) * 100).toFixed(1);
        const s = d > 0 ? "+" : "";
        part += ` (${s}${p}%)`;
      }
      parts.push(part);
    }
    text += `Secondary: ${parts.join("  ")}\n`;
  }

  if (status === "keep" && state.confidence !== null) {
    const confStr = state.confidence.toFixed(1);
    if (state.confidence >= 2.0) {
      text += `📊 Marginal confidence: ${confStr}× noise floor — gain over previous best is likely real\n`;
    } else if (state.confidence >= 1.0) {
      text += `📊 Marginal confidence: ${confStr}× noise floor — gain over previous best is marginal\n`;
    } else {
      text += `⚠️ Marginal confidence: ${confStr}× noise floor — gain over previous best is within noise. Consider a verification rerun.\n`;
    }
  }

  text += `(${segmentCount} experiments${state.maxExperiments !== null ? ` / ${state.maxExperiments} max` : ""})${gitSummary}`;
  text += `\n📄 Full run log: ${fullOutputPath}`;
  if (checksLogPath) text += `\n📄 Full checks log: ${checksLogPath}`;

  let consecutiveNonKeep = 0;
  for (let i = segRuns.length - 1; i >= 0; i--) {
    if (segRuns[i].status === "keep") break;
    consecutiveNonKeep++;
  }
  let consecutiveCrashes = 0;
  for (let i = segRuns.length - 1; i >= 0; i--) {
    if (segRuns[i].status !== "crash" && segRuns[i].status !== "checks_failed")
      break;
    consecutiveCrashes++;
  }
  const timeGoalSecs = readExperimentTimeGoalSeconds(runtime.directory);
  const slowRunCount =
    segRuns.filter((r) => (r.timing?.runSeconds ?? 0) > timeGoalSecs).length +
    (durationSeconds > timeGoalSecs &&
    (experiment.timing?.runSeconds ?? 0) <= timeGoalSecs
      ? 1
      : 0);

  const secondaryRegressions: SecondaryRegression[] = [];
  if (
    status === "keep" &&
    Object.keys(secondaryMetrics).length > 0 &&
    segRuns.length > 1
  ) {
    const baselines = findBaselineSecondary(
      state.results,
      state.currentSegment,
      state.secondaryMetrics,
    );
    for (const [name, value] of Object.entries(secondaryMetrics)) {
      const bv = baselines[name];
      if (bv === undefined || bv === 0 || value === bv) continue;
      const def = state.secondaryMetrics.find((m) => m.name === name) ?? {
        name,
        unit: "",
      };
      const dir = resolveSecondaryDirection(def, state.bestDirection);
      if (!isBetter(value, bv, dir)) {
        const pct = ((value - bv) / Math.abs(bv)) * 100;
        if (Math.abs(pct) >= 5.0)
          secondaryRegressions.push({ name, deltaPct: pct });
      }
    }
  }

  const hasCustomTimingSpans = fullTiming.spans.some(
    (s) => s.source !== "automatic",
  );
  const longestPole = fullTiming.longest
    ? `${fullTiming.longest.name} (${formatDuration(fullTiming.longest.seconds)})`
    : undefined;
  const ideasPath = sessionFilePath(workDir, "ideas");
  let hasIdeas = false;
  try {
    hasIdeas =
      fs.existsSync(ideasPath) &&
      fs.readFileSync(ideasPath, "utf-8").trim().length > 0;
  } catch {
    // ignore
  }
  const hasPriorDiscards = segRuns
    .slice(0, -1)
    .some((r) => r.status === "discard");
  const limitReached =
    state.maxExperiments !== null && segmentCount >= state.maxExperiments;
  const missingParams: string[] = [];
  if (!rawAsi.hypothesis) missingParams.push("hypothesis");
  if (hadPriorRun && !prevLearning) missingParams.push("prev_learning");

  const updatedPareto = isParetoMode
    ? computeParetoFrontier(
        buildParetoCandidates(
          state.results,
          state.currentSegment,
          state.metricName,
        ),
        state.objectives,
      )
    : null;
  const crossover = updatedPareto ? findCrossoverPair(updatedPareto) : null;

  if (geoMeanSummaryNote) text += `\n🎯 ${geoMeanSummaryNote}`;
  if (geoMeanDiscardReason) text += `\n🎯 ${geoMeanDiscardReason}`;
  if (updatedPareto && updatedPareto.frontier.length > 0) {
    const pts = updatedPareto.frontier
      .map((p) => `#${p.run} (${frontierBranchName(p.run)})`)
      .join(", ");
    text += `\n🧬 Pareto frontier (${updatedPareto.frontier.length}): ${pts}`;
  }

  const coachingTips = selectExperimentTips({
    status,
    segmentCount,
    durationSeconds,
    timeGoalSeconds: timeGoalSecs,
    slowRunCount,
    consecutiveNonKeep,
    consecutiveCrashes,
    hasCustomTimingSpans,
    hasIdeas,
    hasPriorDiscards,
    limitReached,
    longestPole,
    fullOutputPath,
    checksLogPath,
    secondaryRegressions,
    crossover,
    missingParams,
  });
  for (const tip of coachingTips) text += `\n${tip}`;

  const afterSteer = await fireHook({
    event: "after",
    cwd: workDir,
    run_entry: jsonlEntry,
    session: buildSessionSnapshot(state),
  });
  if (afterSteer) text += `\n\n${afterSteer}`;

  if (limitReached) {
    text += `\n\n🛑 Maximum experiments reached (${state.maxExperiments}). STOP the experiment loop now.`;
  }

  // Loop bookkeeping: the idle hook continues only after a logged experiment.
  if (limitReached) {
    const hasPlaybook = fs.existsSync(sessionFilePath(workDir, "prompt"));
    runtime.loop = {
      ...runtime.loop,
      phase: hasPlaybook ? "paused" : "off",
      logged: false,
    };
  } else {
    runtime.loop = {
      ...runtime.loop,
      logged: true,
      sinceCompaction: runtime.loop.sinceCompaction + 1,
    };
  }
  await saveLoop(ctx, runtime);

  text += `\n\n${llmTruncation.content}`;
  if (llmTruncation.truncated) {
    if (llmTruncation.truncatedBy === "lines") {
      text += `\n\n[Showing last ${llmTruncation.outputLines} of ${llmTruncation.totalLines} lines.]`;
    } else {
      text += `\n\n[Showing last ${llmTruncation.outputLines} lines (${EXPERIMENT_MAX_BYTES / 1024}KB limit).]`;
    }
  }
  if (checksPass === false) {
    text += `\n\n── Checks output (last 80 lines) ──\n${checksOutput.split("\n").slice(-80).join("\n")}`;
  }

  return {
    content: text,
    metadata: {
      logged: true,
      status,
      metric,
      run: state.results.length,
      experiment,
      state,
      fullOutputPath,
      checksLogPath,
    },
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function buildParetoCandidates(
  results: readonly ExperimentResult[],
  segment: number,
  primaryName: string,
): CandidatePoint[] {
  const out: CandidatePoint[] = [];
  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    if (r.segment !== segment || r.status !== "keep") continue;
    out.push({
      run: i + 1,
      commit: r.commit,
      description: r.description,
      values: { [primaryName]: r.metric, ...(r.metrics ?? {}) },
    });
  }
  return out;
}

function appendPrevLearningToLog(
  workDir: string,
  runNumber: number,
  learning: string,
): void {
  try {
    const file = jsonlPath(workDir);
    if (!fs.existsSync(file)) return;
    const raw = fs.readFileSync(file, "utf-8");
    const lines = raw.split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      const parsed = parseJsonlEntry(line);
      if (parsed && parsed.run === runNumber) {
        const existingAsi =
          parsed.asi &&
          typeof parsed.asi === "object" &&
          !Array.isArray(parsed.asi)
            ? (parsed.asi as Record<string, unknown>)
            : {};
        parsed.asi = { ...existingAsi, learning };
        lines[i] = JSON.stringify(parsed);
        fs.writeFileSync(file, lines.join("\n"));
        return;
      }
    }
  } catch {
    // Best-effort annotation update
  }
}

export { reloadState, DEFAULT_TIME_GOAL_SECONDS };
