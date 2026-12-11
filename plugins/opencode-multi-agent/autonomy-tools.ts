/**
 * Tools for session-scoped autonomy.
 *
 * The `goal` namespace lets the model set, inspect, and clear a completion
 * condition. The `loop` namespace lets it create, list, and cancel recurring
 * prompts. The slash commands in `commands.ts` are the human-facing surface.
 */

import type { Plugin } from "@opencode/plugin";
import {
  cancelLoop,
  clearGoal,
  clearLoops,
  createLoop,
  DEFAULT_LOOP_PROMPT,
  formatGoal,
  formatLoops,
  getGoal,
  listLoops,
  normalizeInterval,
  setGoal,
} from "./autonomy";
import type { PipelineOptions } from "./models";

const GOAL_SET_SCHEMA = {
  type: "object",
  properties: {
    condition: {
      type: "string",
      description:
        "A measurable completion condition, including how to prove it. Example: 'npm test exits 0 and git status is clean'.",
    },
  },
  required: ["condition"],
  additionalProperties: false,
} as const;

const EMPTY_SCHEMA = {
  type: "object",
  properties: {},
  additionalProperties: false,
} as const;

const LOOP_CREATE_SCHEMA = {
  type: "object",
  properties: {
    interval: {
      type: "string",
      description:
        'How often to run, such as "5 minutes", "2 hours", or "1 day". Defaults to the plugin default.',
    },
    prompt: {
      type: "string",
      description:
        "The prompt to send on each run. Defaults to the built-in maintenance prompt.",
    },
  },
  additionalProperties: false,
} as const;

const LOOP_CANCEL_SCHEMA = {
  type: "object",
  properties: {
    target: {
      type: "string",
      description:
        "Automation ID, list number, or a substring of the loop name or prompt.",
    },
  },
  required: ["target"],
  additionalProperties: false,
} as const;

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

export async function registerAutonomyTools(
  ctx: Plugin.Context,
  options: PipelineOptions,
): Promise<void> {
  await ctx.tool.transform((editor) => {
    editor.namespace({
      name: "goal",
      description:
        "Session-scoped completion condition: keep working until a separate evaluator confirms it.",
    });

    editor.add({
      name: "set",
      description:
        "Set or replace the completion condition for this session. The idle evaluator checks it after each turn and continues the session until it is met or impossible.",
      input: GOAL_SET_SCHEMA,
      options: { namespace: "goal", codemode: true },
      execute: async (input, context) => {
        if (options.goalEnabled === false) {
          return { content: "Goals are disabled by the plugin options." };
        }
        const value = input as { condition: string };
        const goal = await setGoal(ctx, context.sessionID, value.condition);
        return {
          content: `Goal set: ${goal.condition}`,
          metadata: { goal },
        };
      },
    });

    editor.add({
      name: "status",
      description: "Show the goal for this session.",
      input: EMPTY_SCHEMA,
      options: { namespace: "goal", codemode: true },
      execute: async (_input, context) => {
        const goal = await getGoal(ctx, context.sessionID);
        return {
          content: formatGoal(goal),
          metadata: { goal },
        };
      },
    });

    editor.add({
      name: "clear",
      description: "Clear the goal for this session.",
      input: EMPTY_SCHEMA,
      options: { namespace: "goal", codemode: true },
      execute: async (_input, context) => {
        const goal = await clearGoal(ctx, context.sessionID);
        return {
          content: goal
            ? `Goal cleared: ${goal.condition}`
            : "No goal set for this session.",
          metadata: { goal },
        };
      },
    });

    editor.namespace({
      name: "loop",
      description:
        "Session-scoped recurring prompts backed by OpenCode automations.",
    });

    editor.add({
      name: "create",
      description:
        "Create a recurring prompt for this session. The automation survives restarts and expires after the configured number of days.",
      input: LOOP_CREATE_SCHEMA,
      options: { namespace: "loop", codemode: true },
      execute: async (input, context) => {
        if (options.loopEnabled === false) {
          return { content: "Loops are disabled by the plugin options." };
        }
        const value = input as { interval?: string; prompt?: string };
        const interval = value.interval
          ? normalizeInterval(value.interval)
          : (options.defaultLoopInterval ?? "10 minutes");
        const prompt = value.prompt?.trim() || DEFAULT_LOOP_PROMPT;
        try {
          const loop = await createLoop(ctx, options, context.sessionID, {
            interval,
            prompt,
          });
          return {
            content: [
              `Loop started: ${loop.id}`,
              `Interval: ${interval}`,
              `Next: ${loop.nextDueAt ? new Date(loop.nextDueAt).toLocaleString() : "pending"}`,
              `Prompt: ${prompt}`,
            ].join("\n"),
            metadata: { loop },
          };
        } catch (error) {
          return {
            content: `Could not start loop: ${errorMessage(error)}`,
          };
        }
      },
    });

    editor.add({
      name: "list",
      description: "List the loops for this session.",
      input: EMPTY_SCHEMA,
      options: { namespace: "loop", codemode: true },
      execute: async (_input, context) => {
        try {
          const loops = await listLoops(ctx, context.sessionID);
          return {
            content: formatLoops(loops),
            metadata: { loops },
          };
        } catch (error) {
          return { content: `Could not list loops: ${errorMessage(error)}` };
        }
      },
    });

    editor.add({
      name: "cancel",
      description:
        "Cancel one loop by automation ID, list number, or name/prompt substring.",
      input: LOOP_CANCEL_SCHEMA,
      options: { namespace: "loop", codemode: true },
      execute: async (input, context) => {
        const value = input as { target: string };
        try {
          const loop = await cancelLoop(
            ctx,
            context.sessionID,
            value.target,
          );
          return {
            content: `Loop cancelled: ${loop.id}`,
            metadata: { loop },
          };
        } catch (error) {
          return { content: errorMessage(error) };
        }
      },
    });

    editor.add({
      name: "clear",
      description: "Cancel every loop for this session.",
      input: EMPTY_SCHEMA,
      options: { namespace: "loop", codemode: true },
      execute: async (_input, context) => {
        try {
          const count = await clearLoops(ctx, context.sessionID);
          return {
            content:
              count === 0
                ? "No loops for this session."
                : `Cleared ${count} loop${count === 1 ? "" : "s"}.`,
            metadata: { count },
          };
        } catch (error) {
          return { content: `Could not clear loops: ${errorMessage(error)}` };
        }
      },
    });
  });
}
