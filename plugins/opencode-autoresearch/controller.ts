/**
 * The one place the autoresearch lifecycle touches the world.
 *
 * `dispatch` feeds an event to the pure state machine in `loop.ts` and performs
 * the effects it returns. The idle hook, the `/autoresearch` command, and the
 * experiment tools all go through here, so the loop has a single source of
 * truth.
 */

import * as fs from "node:fs";

import type { Plugin } from "@opencode/plugin";

import {
  buildAutoresearchCompactionSummary,
  autoresearchSummaryPathsFor,
} from "./compaction";
import {
  formatAutoresearchConfig,
  formatAutoresearchExport,
  formatAutoresearchStatus,
  isHelpRequest,
  renderAutoresearchHelp,
} from "./commands";
import {
  appendHookLogEntryIfConfigured,
  runHook,
  steerMessageFor,
  type HookPayload,
  type SessionSnapshot,
} from "./hooks";
import { isAutoresearchRunEntry, parseJsonlEntry } from "./jsonl";
import {
  LIMITS,
  stepWithin,
  stopCauseText,
  type Effect,
  type Event,
  type Notice,
} from "./loop";
import { sessionFileCandidates, sessionFilePath } from "./paths";
import {
  failureStreakOf,
  getRuntime,
  reloadState,
  resetState,
  saveLoop,
  type Runtime,
} from "./runtime";
import {
  findBestMetric,
  readCompactEvery,
  readMaxContinuations,
  resolveWorkDir,
  type ExperimentState,
} from "./state";

const BENCHMARK_GUARDRAIL =
  "Be careful not to overfit to the benchmarks and do not cheat on the benchmarks.";

const TOOL_REQUIREMENT =
  "You MUST call `experiment_init` (`tools.experiment.init` in `execute`) once, then call `experiment_run` (`tools.experiment.run` in `execute`) for EVERY attempt. " +
  "Do NOT benchmark by hand in `shell`, and do NOT write `.auto/log.jsonl` yourself; " +
  "only an experiment logged by `experiment_run` continues the loop.";

const NOTICES: Record<Notice, string> = {
  paused:
    "Autoresearch paused — resume with '/autoresearch resume'; stop with finalize or delete .auto",
  off: "Autoresearch mode OFF",
  finalized: "Autoresearch finalized — loop stopped",
  loading_finalize: "Loading autoresearch-finalize skill",
  nothing_to_finalize:
    "No logged experiments to finalize — use '/autoresearch <goal>' to start a session",
  nothing_to_resume:
    "No autoresearch session to resume — start with '/autoresearch <goal>'",
  already_active:
    "Autoresearch already active — use '/autoresearch pause' to pause or finalize to stop",
  started_with_playbook: "Autoresearch mode ON — rules loaded from .auto/prompt.md",
  started_with_create_skill:
    "Autoresearch mode ON — no .auto/prompt.md found, loading autoresearch-create skill",
  create_skill_started:
    "Autoresearch mode ON — create skill activated experiment tools",
  recovered: "Autoresearch mode ON — recovered from session files",
};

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

function hasPlaybook(workDir: string): boolean {
  return fs.existsSync(sessionFilePath(workDir, "prompt"));
}

function hasLog(workDir: string): boolean {
  return fs.existsSync(sessionFilePath(workDir, "log"));
}

function hasLoggedExperiment(workDir: string): boolean {
  try {
    const jsonlPath = sessionFilePath(workDir, "log");
    if (!fs.existsSync(jsonlPath)) return false;
    return fs
      .readFileSync(jsonlPath, "utf-8")
      .split("\n")
      .filter(Boolean)
      .some((line) => isAutoresearchRunEntry(parseJsonlEntry(line)));
  } catch {
    return false;
  }
}

function readLastRun(workDir: string): Record<string, unknown> | null {
  try {
    const jsonlPath = sessionFilePath(workDir, "log");
    if (!fs.existsSync(jsonlPath)) return null;
    const lines = fs.readFileSync(jsonlPath, "utf-8").split("\n").filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      const entry = parseJsonlEntry(lines[i]);
      if (isAutoresearchRunEntry(entry)) return entry;
    }
  } catch {
    // A missing or corrupt log means there is no last run.
  }
  return null;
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

async function fireBeforeHook(runtime: Runtime): Promise<string | null> {
  const workDir = resolveWorkDir(runtime.directory);
  const payload: HookPayload = {
    event: "before",
    cwd: workDir,
    next_run: runtime.state.results.length + 1,
    last_run: readLastRun(workDir),
    session: buildSessionSnapshot(runtime.state),
  };
  const result = await runHook(payload);
  appendHookLogEntryIfConfigured(
    sessionFilePath(workDir, "log"),
    payload.event,
    result,
  );
  return steerMessageFor(payload.event, result);
}

async function sendSynthetic(
  ctx: Plugin.Context,
  sessionID: string,
  text: string,
): Promise<void> {
  try {
    await ctx.session.synthetic({ sessionID, resume: false, text });
  } catch {
    // The session may have been removed; the stored state still stands.
  }
}

async function continueIteration(
  ctx: Plugin.Context,
  sessionID: string,
  effect: Extract<Effect, { type: "continue" }>,
): Promise<void> {
  const runtime = await getRuntime(ctx, sessionID);
  const steer = await fireBeforeHook(runtime);

  if (effect.compact) {
    try {
      await ctx.session.compact({ sessionID });
    } catch {
      // Compaction is best-effort; the continuation still runs.
    }
  }

  const text = [
    steer,
    effect.compact
      ? "Continue the next autoresearch iteration from the compaction summary."
      : "Continue the next autoresearch iteration.",
    "Call experiment_run for the next attempt. Do not stop until interrupted.",
  ]
    .filter(Boolean)
    .join("\n\n");

  await ctx.session.prompt({ sessionID, text });
}

type CommandPrompt = Parameters<
  Parameters<Plugin.Context["command"]["transform"]>[0]
>[0] extends { add(def: { execute: (input: infer I) => Promise<void> }): void }
  ? I extends { prompt: infer P; delivery: infer D }
    ? { prompt?: P; delivery?: D }
    : never
  : never;

async function kickoff(
  ctx: Plugin.Context,
  sessionID: string,
  effect: Extract<Effect, { type: "kickoff" }>,
  invocation?: CommandPrompt,
): Promise<void> {
  const runtime = await getRuntime(ctx, sessionID);
  const workDir = resolveWorkDir(runtime.directory);
  const steer = await fireBeforeHook(runtime);
  const playbook = effect.playbook && hasPlaybook(workDir);
  const basePrompt = invocation?.prompt;
  const delivery = invocation?.delivery;

  if (playbook) {
    const text = [
      steer,
      "Autoresearch mode active.",
      effect.goal,
      BENCHMARK_GUARDRAIL,
      TOOL_REQUIREMENT,
    ]
      .filter(Boolean)
      .join(" ");
    await ctx.session.prompt({
      ...basePrompt,
      sessionID,
      text,
      ...(delivery ? { delivery } : {}),
    });
    return;
  }

  const text = [
    steer,
    "Autoresearch mode active. Use the autoresearch-create skill to set up the session.",
    effect.goal,
    BENCHMARK_GUARDRAIL,
    TOOL_REQUIREMENT,
  ]
    .filter(Boolean)
    .join(" ");
  const existingSkills = basePrompt?.skills ?? [];
  const skills = existingSkills.some((s) => s.id === "autoresearch-create")
    ? existingSkills
    : [...existingSkills, { id: "autoresearch-create" }];
  await ctx.session.prompt({
    ...basePrompt,
    sessionID,
    text,
    skills,
    ...(delivery ? { delivery } : {}),
  });
}

async function clearLog(
  ctx: Plugin.Context,
  sessionID: string,
  paused: boolean,
): Promise<void> {
  const runtime = await getRuntime(ctx, sessionID);
  const workDir = resolveWorkDir(runtime.directory);
  resetState(runtime);

  const deleted: string[] = [];
  for (const candidate of Object.values(sessionFileCandidates(workDir, "log"))) {
    if (!fs.existsSync(candidate)) continue;
    try {
      fs.unlinkSync(candidate);
      deleted.push(candidate);
    } catch (error) {
      await sendSynthetic(
        ctx,
        sessionID,
        `Failed to delete ${candidate}: ${errorMessage(error)}`,
      );
      return;
    }
  }

  await sendSynthetic(
    ctx,
    sessionID,
    deleted.length > 0
      ? `Deleted ${deleted.join(", ")}. Autoresearch ${paused ? "paused" : "OFF"}.`
      : `No session log found. Autoresearch ${paused ? "paused" : "OFF"}.`,
  );
}

async function loadFinalizeSkill(
  ctx: Plugin.Context,
  sessionID: string,
): Promise<void> {
  await ctx.session.prompt({
    sessionID,
    text: "Finalize the autoresearch session into clean, reviewable branches.",
    skills: [{ id: "autoresearch-finalize" }],
  });
}

async function perform(
  ctx: Plugin.Context,
  sessionID: string,
  effect: Effect,
  invocation?: CommandPrompt,
): Promise<void> {
  switch (effect.type) {
    case "abort":
      try {
        await ctx.session.interrupt({ sessionID });
      } catch {
        // An idle session has nothing to interrupt.
      }
      return;
    case "record":
      await saveLoop(ctx, await getRuntime(ctx, sessionID));
      return;
    case "notify":
      await sendSynthetic(ctx, sessionID, NOTICES[effect.message]);
      return;
    case "notify_stopped":
      await sendSynthetic(ctx, sessionID, stopCauseText(effect));
      return;
    case "continue":
      await continueIteration(ctx, sessionID, effect);
      return;
    case "kickoff":
      await kickoff(ctx, sessionID, effect, invocation);
      return;
    case "announce_iteration":
      // The before hook fires in `continueIteration`, where its output can be
      // prepended to the continuation prompt.
      return;
    case "clear_log":
      await clearLog(ctx, sessionID, effect.paused);
      return;
    case "load_finalize_skill":
      await loadFinalizeSkill(ctx, sessionID);
      return;
  }
}

export async function dispatch(
  ctx: Plugin.Context,
  sessionID: string,
  event: Event,
  invocation?: CommandPrompt,
): Promise<readonly Effect[]> {
  const runtime = await getRuntime(ctx, sessionID);
  reloadState(runtime);
  const configuredResumes = readMaxContinuations(runtime.directory);
  const stepper = stepWithin({
    ...LIMITS,
    ...(configuredResumes !== undefined ? { resumes: configuredResumes } : {}),
  });
  const [next, effects] = stepper(runtime.loop, event);
  runtime.loop = next;
  await saveLoop(ctx, runtime);
  for (const effect of effects) {
    await perform(ctx, sessionID, effect, invocation);
  }
  return effects;
}

// ---------------------------------------------------------------------------
// Hooks and command
// ---------------------------------------------------------------------------

export interface AutoresearchOptions {
  enabled?: boolean;
}

export async function registerAutoresearch(
  ctx: Plugin.Context,
  options: AutoresearchOptions,
): Promise<{ dispose: () => Promise<void> }> {
  const registrations: Array<{ dispose: () => Promise<void> }> = [];

  // Continue the loop when a turn that logged an experiment goes idle.
  try {
    registrations.push(
      await ctx.session.hook("experimental.idle", async ({ sessionID, background }) => {
        if (options.enabled === false) return;
        if (background.length > 0) return;

        const runtime = await getRuntime(ctx, sessionID);
        if (runtime.loop.phase !== "on") return;
        if (!runtime.loop.logged) return;

        reloadState(runtime);
        const workDir = resolveWorkDir(runtime.directory);
        await dispatch(ctx, sessionID, {
          type: "idle",
          failureStreak: failureStreakOf(runtime),
          compactEvery: readCompactEvery(runtime.directory),
          contextOverLimit: false,
          playbook: hasPlaybook(workDir),
        });
      }),
    );
  } catch (error) {
    console.error("[autoresearch] failed to register idle hook:", error);
  }

  // Replace the default LLM summary with the deterministic autoresearch view.
  try {
    registrations.push(
      await ctx.session.hook("compaction", async (input) => {
        if (options.enabled === false) return;
        const runtime = await getRuntime(ctx, input.sessionID);
        if (runtime.loop.phase === "off") return;
        const workDir = resolveWorkDir(runtime.directory);
        input.result = {
          summary: buildAutoresearchCompactionSummary(
            autoresearchSummaryPathsFor(workDir),
          ),
        };
      }),
    );
  } catch (error) {
    console.error("[autoresearch] failed to register compaction hook:", error);
  }

  // A human message resumes a paused loop.
  try {
    registrations.push(
      await ctx.session.hook("prompt", async ({ sessionID }) => {
        if (options.enabled === false) return;
        const runtime = await getRuntime(ctx, sessionID);
        if (runtime.loop.phase !== "paused") return;
        runtime.loop = { ...runtime.loop, phase: "on", logged: false };
        await saveLoop(ctx, runtime);
      }),
    );
  } catch (error) {
    console.error("[autoresearch] failed to register prompt hook:", error);
  }

  try {
    await ctx.command.transform((editor) => {
    editor.add({
      name: "autoresearch",
      description:
        "Start, pause, resume, finalize, clear, or inspect an autonomous experiment loop.",
      execute: async ({ sessionID, prompt, delivery }) => {
        if (options.enabled === false) {
          await sendSynthetic(
            ctx,
            sessionID,
            "Autoresearch is disabled by the plugin options.",
          );
          return;
        }

        const text = prompt.text.trim();
        const command = text.toLowerCase();
        const runtime = await getRuntime(ctx, sessionID);
        const workDir = resolveWorkDir(runtime.directory);

        if (isHelpRequest(command)) {
          await sendSynthetic(ctx, sessionID, renderAutoresearchHelp());
          return;
        }

        if (command === "status") {
          await sendSynthetic(
            ctx,
            sessionID,
            formatAutoresearchStatus(runtime),
          );
          return;
        }

        if (command === "config") {
          await sendSynthetic(
            ctx,
            sessionID,
            formatAutoresearchConfig(runtime),
          );
          return;
        }

        if (command === "export") {
          await sendSynthetic(
            ctx,
            sessionID,
            formatAutoresearchExport(runtime),
          );
          return;
        }

        if (command === "pause") {
          await dispatch(ctx, sessionID, {
            type: "pause_requested",
            busy: true,
          });
          return;
        }

        if (command === "off") {
          await dispatch(ctx, sessionID, {
            type: "off_requested",
            busy: true,
            playbook: hasPlaybook(workDir),
          });
          return;
        }

        if (command === "clear") {
          await dispatch(ctx, sessionID, {
            type: "clear_requested",
            busy: true,
            playbook: hasPlaybook(workDir),
          });
          return;
        }

        if (command === "finalize") {
          await dispatch(ctx, sessionID, {
            type: "finalize_requested",
            busy: true,
            logged: hasLoggedExperiment(workDir),
            playbook: hasPlaybook(workDir),
          });
          return;
        }

        if (command === "create" || command.startsWith("create ")) {
          const goal =
            command === "create" ? "" : text.slice("create".length).trim();
          await dispatch(
            ctx,
            sessionID,
            {
              type: "start_requested",
              resume: false,
              resumable: true,
              playbook: false,
              goal,
            },
            { prompt, delivery },
          );
          return;
        }

        const resume = command === "resume";
        await dispatch(
          ctx,
          sessionID,
          {
            type: "start_requested",
            resume,
            resumable: hasPlaybook(workDir) || hasLog(workDir),
            playbook: resume ? true : hasPlaybook(workDir),
            goal: resume ? "" : text,
          },
          { prompt, delivery },
        );
      },
    });
    });
  } catch (error) {
    console.error("[autoresearch] failed to register command:", error);
  }

  return {
    dispose: async () => {
      for (const registration of registrations) {
        try {
          await registration.dispose();
        } catch (error) {
          console.error("[autoresearch] hook dispose failed:", error);
        }
      }
    },
  };
}
