/**
 * Slash commands for starting and inspecting a pipeline run, plus the
 * session-scoped `/goal` and `/loop` commands.
 */

import type { Plugin } from "@opencode/plugin";
import {
  cancelLoop,
  clearGoal,
  clearLoops,
  createLoop,
  formatGoal,
  formatLoops,
  getGoal,
  listLoops,
  parseLoopArgs,
  resumeGoal,
  setGoal,
} from "./autonomy";
import type { PipelineOptions } from "./models";
import { formatStatus, refreshStatus } from "./pipeline";
import { agentId } from "./roles";

const CLEAR_ALIASES = new Set([
  "clear",
  "stop",
  "off",
  "reset",
  "none",
  "cancel",
]);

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

function firstLine(text: string): string {
  const line =
    text
      .split(/\r?\n/)
      .map((value) => value.trim())
      .find((value) => value.length > 0) ?? "";
  return line.length > 100 ? `${line.slice(0, 97)}...` : line;
}

export async function registerCommands(
  ctx: Plugin.Context,
  options: PipelineOptions,
): Promise<void> {
  await ctx.command.transform((editor) => {
    editor.add({
      name: "pipeline",
      description:
        "Start a native multi-agent pipeline run with the architect as the single interface.",
      execute: async ({ sessionID, prompt, delivery }) => {
        await ctx.session.switchAgent({
          sessionID,
          agent: agentId("architect", options.agentPrefix),
        });
        await ctx.session.prompt({
          ...prompt,
          sessionID,
          text: `Run the following objective through the multi-agent pipeline.\n\n${prompt.text}`,
          delivery,
        });
      },
    });

    editor.add({
      name: "bughunt",
      description:
        "Run a bug-hunt swarm: sharded hunters, independent reproduction and refutation, quorum verdicts, then verified fixes. /bughunt [paths or objective]",
      execute: async ({ sessionID, prompt, delivery }) => {
        await ctx.session.switchAgent({
          sessionID,
          agent: agentId("architect", options.agentPrefix),
        });
        const scope = prompt.text.trim() || "the whole repository";
        await ctx.session.prompt({
          ...prompt,
          sessionID,
          text: [
            `Run the bug-hunt swarm protocol on: ${scope}`,
            "",
            "1. swarm_hunt (scope it with `paths` if the request names directories).",
            "2. swarm_verify on every candidate. Candidates are not bugs.",
            "3. For each DISPUTED finding run swarm_verify once more with refuters=3; if still disputed, report it as disputed, do not fix it.",
            "4. For each CONFIRMED finding: swarm_status briefs=true, then dispatch a coder (worktree) with the fix brief, then pipeline_review with the coder's model as counterpart, then the test-agent. A fix counts only when its regression test fails before and passes after, with output.",
            "5. swarm_status markFixed with the evidence for each fix that passed review.",
            "6. Report: confirmed+fixed, confirmed+unfixed, disputed, unverified, plus NOT COVERED shards. Never report an unverified or refuted finding as a bug.",
          ].join("\n"),
          delivery,
        });
      },
    });

    editor.add({
      name: "bughunt-status",
      description: "Show the ledger of the latest bug-hunt swarm run.",
      execute: async ({ sessionID }) => {
        await ctx.session.prompt({
          sessionID,
          text: "Call swarm_status and show the ledger as returned.",
        });
      },
    });

    editor.add({
      name: "pipeline-status",
      description: "Show the pipeline workers for this session.",
      execute: async ({ sessionID }) => {
        const workers = await refreshStatus(ctx, {
          parentSessionID: sessionID,
        });
        await ctx.session.synthetic({
          sessionID,
          resume: false,
          text: formatStatus(workers),
        });
      },
    });

    editor.add({
      name: "goal",
      description:
        "Set a completion condition and keep working until a separate evaluator confirms it. Use /goal to inspect, /goal clear to stop, /goal resume to continue a paused goal.",
      execute: async ({ sessionID, prompt, delivery }) => {
        if (options.goalEnabled === false) {
          await ctx.session.synthetic({
            sessionID,
            resume: false,
            text: "Goals are disabled by the plugin options.",
          });
          return;
        }

        const text = prompt.text.trim();
        const action = text.toLowerCase();

        if (!text || action === "status" || action === "show") {
          await ctx.session.synthetic({
            sessionID,
            resume: false,
            text: formatGoal(await getGoal(ctx, sessionID)),
          });
          return;
        }

        if (CLEAR_ALIASES.has(action)) {
          const goal = await clearGoal(ctx, sessionID);
          await ctx.session.synthetic({
            sessionID,
            resume: false,
            text: goal
              ? `Goal cleared: ${goal.condition}`
              : "No goal set for this session.",
          });
          return;
        }

        if (action === "resume" || action === "continue") {
          const goal = await resumeGoal(ctx, sessionID);
          if (!goal) {
            await ctx.session.synthetic({
              sessionID,
              resume: false,
              text: "No paused goal to resume.",
            });
            return;
          }
          await ctx.session.prompt({
            ...prompt,
            sessionID,
            text: `Goal resumed. Continue working toward this condition:\n\n${goal.condition}\n\nUse tools to make verifiable progress. Do not stop until the condition is met or you can prove it is impossible.`,
            delivery,
          });
          return;
        }

        const goal = await setGoal(ctx, sessionID, text);
        await ctx.session.prompt({
          ...prompt,
          sessionID,
          text: `Work toward this goal until it is met. The condition is:\n\n${goal.condition}\n\nUse tools to make verifiable progress. After each turn a separate evaluator checks the condition. Do not stop until it is met or you can prove it is impossible.`,
          delivery,
        });
      },
    });

    editor.add({
      name: "loop",
      description:
        "Run a prompt on a recurring interval in this session. Use /loop <interval> <prompt>, /loop list, /loop stop <id>, or /loop clear.",
      execute: async ({ sessionID, prompt }) => {
        if (options.loopEnabled === false) {
          await ctx.session.synthetic({
            sessionID,
            resume: false,
            text: "Loops are disabled by the plugin options.",
          });
          return;
        }

        const text = prompt.text.trim();
        const action = text.toLowerCase();

        if (action === "list" || action === "status") {
          try {
            await ctx.session.synthetic({
              sessionID,
              resume: false,
              text: formatLoops(await listLoops(ctx, sessionID)),
            });
          } catch (error) {
            await ctx.session.synthetic({
              sessionID,
              resume: false,
              text: `Could not list loops: ${errorMessage(error)}`,
            });
          }
          return;
        }

        if (CLEAR_ALIASES.has(action)) {
          try {
            const count = await clearLoops(ctx, sessionID);
            await ctx.session.synthetic({
              sessionID,
              resume: false,
              text:
                count === 0
                  ? "No loops for this session."
                  : `Cleared ${count} loop${count === 1 ? "" : "s"}.`,
            });
          } catch (error) {
            await ctx.session.synthetic({
              sessionID,
              resume: false,
              text: `Could not clear loops: ${errorMessage(error)}`,
            });
          }
          return;
        }

        const stop = text.match(/^(?:stop|cancel)\s+(.+)$/i);
        if (stop) {
          try {
            const loop = await cancelLoop(ctx, sessionID, stop[1]);
            await ctx.session.synthetic({
              sessionID,
              resume: false,
              text: `Loop cancelled: ${loop.id}`,
            });
          } catch (error) {
            await ctx.session.synthetic({
              sessionID,
              resume: false,
              text: errorMessage(error),
            });
          }
          return;
        }

        const spec = parseLoopArgs(text, options);
        try {
          const loop = await createLoop(ctx, options, sessionID, spec);
          await ctx.session.synthetic({
            sessionID,
            resume: false,
            text: [
              `Loop started: ${loop.id}`,
              `Interval: ${spec.interval}`,
              `Next: ${loop.nextDueAt ? new Date(loop.nextDueAt).toLocaleString() : "pending"}`,
              `Prompt: ${firstLine(spec.prompt)}`,
              "",
              `Use /loop list to inspect or /loop stop ${loop.id} to cancel.`,
            ].join("\n"),
          });
        } catch (error) {
          await ctx.session.synthetic({
            sessionID,
            resume: false,
            text: `Could not start loop: ${errorMessage(error)}`,
          });
        }
      },
    });
  });
}
