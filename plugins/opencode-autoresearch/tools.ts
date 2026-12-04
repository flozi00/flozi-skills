/**
 * `experiment_init` and `experiment_run` tools.
 *
 * The namespace is `experiment`, so the model sees `experiment_init` and
 * `experiment_run`, matching the pi-autoresearch tool names.
 */

import type { Plugin } from "@opencode/plugin";

import {
  experimentInit,
  experimentRun,
  type InitParams,
  type RunParams,
} from "./experiment";

const INIT_SCHEMA = {
  type: "object",
  properties: {
    name: {
      type: "string",
      description: "Short name for the optimization session.",
    },
    metric_name: {
      type: "string",
      description:
        "Primary metric name as emitted by `METRIC <name>=<number>` in the benchmark output.",
    },
    metric_unit: {
      type: "string",
      description: "Unit shown next to the metric, such as `ms`, `s`, or `MB`.",
    },
    direction: {
      type: "string",
      enum: ["lower", "higher"],
      description: "Whether a lower or higher primary metric is better.",
    },
    objectives: {
      type: "array",
      description:
        "Two or more co-equal objectives for multi-objective mode. When set, metric_name/direction are ignored.",
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          unit: { type: "string" },
          direction: { type: "string", enum: ["lower", "higher"] },
          weight: {
            type: "number",
            description: "Relative weight in geomean mode. Default 1.",
          },
          min_delta_percent: {
            type: "number",
            description:
              "Minimum relative improvement (%) required to keep a run.",
          },
        },
        required: ["name", "direction"],
        additionalProperties: false,
      },
    },
    strategy: {
      type: "string",
      enum: ["geomean", "pareto"],
      description:
        "Multi-objective selection strategy. `geomean` keeps the weighted Pareto knee; `pareto` keeps the full frontier.",
    },
  },
  required: ["name", "metric_name"],
  additionalProperties: false,
} as const;

const RUN_SCHEMA = {
  type: "object",
  properties: {
    description: {
      type: "string",
      description: "What this experiment changed, in one line.",
    },
    hypothesis: {
      type: "string",
      description: "The hypothesis this run tests.",
    },
    command: {
      type: "string",
      description:
        "Benchmark command. Defaults to `.auto/measure.sh` when present; when it is present, this must run it.",
    },
    timeout_seconds: {
      type: "number",
      description: "Benchmark timeout in seconds. Default 600.",
    },
    checks_timeout_seconds: {
      type: "number",
      description: "Checks timeout in seconds. Default 300.",
    },
    keep_on_tie: {
      type: "boolean",
      description: "Keep a run whose metric exactly ties the current best.",
    },
    revisits_run: {
      type: "number",
      description: "Run number this experiment revisits.",
    },
    prev_learning: {
      type: "string",
      description:
        "What the previous run taught you. Stored on the previous log entry.",
    },
    asi: {
      type: "object",
      description:
        "Structured additional info to persist with the run (finding, next_action_hint, rollback_reason, ...).",
      additionalProperties: true,
    },
  },
  required: ["description"],
  additionalProperties: false,
} as const;

export async function registerExperimentTools(
  ctx: Plugin.Context,
): Promise<void> {
  await ctx.tool.transform((editor) => {
    editor.namespace({
      name: "experiment",
      description:
        "Autonomous experiment loop: initialize a metric or Pareto objectives, then run and log each attempt.",
    });

    editor.add({
      name: "init",
      description:
        "Configure the autoresearch session with a single metric or 2+ co-equal Pareto objectives. Writes `.auto/log.jsonl`, excludes `.auto/` from git, and starts the loop.",
      input: INIT_SCHEMA,
      options: { namespace: "experiment", codemode: { pinned: true } },
      execute: async (input, context) => {
        const result = await experimentInit(
          ctx,
          context.sessionID,
          input as unknown as InitParams,
        );
        return {
          content: result.content,
          metadata: result.metadata,
        };
      },
    });

    editor.add({
      name: "run",
      description:
        "Run `.auto/measure.sh` (or a command) plus `.auto/checks.sh`, parse `METRIC`/`TIMING`, log the result, commit on keep, and revert to the last kept code on discard/crash/checks_failed.",
      input: RUN_SCHEMA,
      options: { namespace: "experiment", codemode: { pinned: true } },
      execute: async (input, context) => {
        const result = await experimentRun(
          ctx,
          context.sessionID,
          input as unknown as RunParams,
          {
            signal: context.signal,
            progress: context.progress,
          },
        );
        return {
          content: result.content,
          metadata: result.metadata,
        };
      },
    });
  });
}
