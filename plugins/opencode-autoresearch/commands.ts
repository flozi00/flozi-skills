/**
 * The one list of `/autoresearch` subcommands.
 *
 * Ported from pi-autoresearch (MIT, David Cortes / Tobi Lutke), adapted for
 * OpenCode: completions are gone, but the usage line and help text still come
 * from this single list so a new subcommand cannot be left out of one of them.
 */

export interface Subcommand {
  name: string;
  description: string;
}

export const SUBCOMMANDS: readonly Subcommand[] = [
  {
    name: "create",
    description:
      "Start a new autoresearch session using the autoresearch-create skill.",
  },
  {
    name: "off",
    description:
      "Pause when a playbook exists (legacy alias); use finalize to stop.",
  },
  {
    name: "pause",
    description:
      "Pause the loop, keeping its state and a visible paused indicator.",
  },
  {
    name: "resume",
    description: "Resume the paused experiment loop.",
  },
  {
    name: "finalize",
    description:
      "Stop the loop and turn kept experiments into reviewable branches.",
  },
  {
    name: "clear",
    description:
      "Delete the session log; remain paused if a playbook exists.",
  },
  {
    name: "status",
    description: "Show the current session, metric, and run counts.",
  },
  {
    name: "config",
    description:
      "Show the session config; edit .auto/config.json to change strategy, weights, or time goal.",
  },
  {
    name: "export",
    description:
      "Explain where the durable log lives (OpenCode has no built-in dashboard).",
  },
  {
    name: "help",
    description: "Show this help.",
  },
];

const FREE_TEXT: Subcommand = {
  name: "<text>",
  description: "Enter autoresearch mode and start or resume the loop.",
};

// Accepted but not offered as completions: `help` already covers them.
const HELP_ALIASES: ReadonlySet<string> = new Set(["help", "--help", "-h"]);

const EXAMPLES = [
  "/autoresearch optimize unit test runtime, monitor correctness",
  "/autoresearch model training, run 5 minutes of train.py and note the loss ratio as optimization target",
  "/autoresearch pause",
  "/autoresearch resume",
  "/autoresearch status",
];

const NAME_GUTTER = 2;

export function isHelpRequest(command: string): boolean {
  return command.length === 0 || HELP_ALIASES.has(command);
}

export function renderAutoresearchHelp(): string {
  return [
    usageLine(),
    "",
    ...describedLines([FREE_TEXT, ...SUBCOMMANDS]),
    "",
    "Examples:",
    ...EXAMPLES.map((example) => `  ${example}`),
  ].join("\n");
}

function usageLine(): string {
  const names = [...SUBCOMMANDS, FREE_TEXT].map((entry) => entry.name);
  return `Usage: /autoresearch [${names.join("|")}]`;
}

function describedLines(entries: readonly Subcommand[]): string[] {
  const nameColumnWidth =
    Math.max(...entries.map((entry) => entry.name.length)) + NAME_GUTTER;
  return entries.map(
    (entry) => `${entry.name.padEnd(nameColumnWidth)}${entry.description}`,
  );
}

// ---------------------------------------------------------------------------
// Status, config, export
// ---------------------------------------------------------------------------

import * as fs from "node:fs";

import { projectLog } from "./projection";
import { sessionFilePath } from "./paths";
import { readConfig, resolveWorkDir, type ExperimentState } from "./state";
import type { Runtime } from "./runtime";

function formatMetric(value: number | null, unit: string): string {
  if (value === null) return "—";
  const rounded = Number.isInteger(value) ? String(value) : value.toFixed(2);
  return `${rounded}${unit}`;
}

function formatDelta(value: number | null): string {
  if (value === null) return "";
  const sign = value > 0 ? "+" : "";
  return ` (${sign}${value.toFixed(1)}%)`;
}

export function formatAutoresearchStatus(runtime: Runtime): string {
  const workDir = resolveWorkDir(runtime.directory);
  const jsonlPath = sessionFilePath(workDir, "log");
  const state: ExperimentState = runtime.state;
  const phase = runtime.loop.phase;

  const lines = [
    `Autoresearch: ${phase === "on" ? "ON" : phase === "paused" ? "PAUSED" : "OFF"}`,
  ];

  if (!fs.existsSync(jsonlPath)) {
    lines.push("No session log yet. Start with /autoresearch <goal>.");
    return lines.join("\n");
  }

  let view;
  try {
    view = projectLog(fs.readFileSync(jsonlPath, "utf-8"));
  } catch {
    lines.push(`Could not read ${jsonlPath}.`);
    return lines.join("\n");
  }

  lines.push(`Goal: ${view.name ?? state.name ?? "—"}`);
  lines.push(
    `Metric: ${view.primary.name} (${view.primary.unit || "unitless"}, ${view.primary.direction} is better)`,
  );
  lines.push(
    `Runs: ${view.counts.total} (${view.counts.keep} keep · ${view.counts.discard} discard · ${view.counts.crash} crash · ${view.counts.checks_failed} checks_failed)`,
  );
  if (view.baseline) {
    lines.push(
      `Baseline (#${view.baseline.run}): ${formatMetric(view.baseline.metric, view.primary.unit)}`,
    );
  }
  if (view.best) {
    lines.push(
      `Best (#${view.best.run}): ${formatMetric(view.best.metric, view.primary.unit)}${formatDelta(view.best.deltaPct)}`,
    );
  }
  if (view.secondary.length > 0) {
    lines.push(
      `Secondary: ${view.secondary
        .map(
          (metric) =>
            `${metric.name} ${formatMetric(metric.best, metric.unit)}${formatDelta(metric.deltaPct)}`,
        )
        .join(" · ")}`,
    );
  }
  if (runtime.loop.resumes > 0) {
    lines.push(`Continuations: ${runtime.loop.resumes}`);
  }
  lines.push(`Log: ${jsonlPath}`);
  return lines.join("\n");
}

export function formatAutoresearchConfig(runtime: Runtime): string {
  const workDir = resolveWorkDir(runtime.directory);
  const configPath = sessionFilePath(workDir, "config");
  const config = readConfig(runtime.directory);
  const lines = [
    `Config: ${configPath}`,
    fs.existsSync(configPath)
      ? JSON.stringify(config, null, 2)
      : "(no .auto/config.json yet)",
    "",
    "Fields:",
    "  maxIterations            maximum experiments before auto-stopping",
    "  maxContinuations         maximum idle continuations (default 200; 0 or null = unlimited)",
    "  experimentTimeGoalSeconds target wall time per experiment (default 300)",
    "  compactEvery             deterministic compaction every N runs",
    "  compactAtPercent         context-window % ceiling (default 70, or false)",
    "  compactAtTokens          absolute token ceiling instead of a percentage",
    "  workingDir               override working directory for session files",
    "  selectionStrategy        geomean | pareto",
    "  objectiveWeights         per-objective weights for geomean mode",
    "  objectiveDirections      per-objective lower | higher overrides",
    "  maxRegressionPercent     reject keeps that regress an objective past this %",
  ];
  return lines.join("\n");
}

export function formatAutoresearchExport(runtime: Runtime): string {
  const workDir = resolveWorkDir(runtime.directory);
  const jsonlPath = sessionFilePath(workDir, "log");
  return [
    "OpenCode has no built-in autoresearch dashboard.",
    `The durable log is ${jsonlPath}.`,
    "It is a JSONL file: one config line, then one line per run.",
    "Read it directly, or use `jq` to summarize it.",
    "Session scripts live under .auto/ and are excluded from git.",
  ].join("\n");
}

