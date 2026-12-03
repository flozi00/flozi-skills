/**
 * Slash commands for starting and inspecting a pipeline run.
 */

import type { Plugin } from "@opencode/plugin";
import type { PipelineOptions } from "./models";
import { formatStatus, refreshStatus } from "./pipeline";
import { agentId } from "./roles";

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
      name: "pipeline-status",
      description: "Show the pipeline workers for this session.",
      execute: async ({ sessionID }) => {
        const workers = await refreshStatus(ctx, {
          parentSessionID: sessionID,
        });
        await ctx.session.synthetic({
          sessionID,
          text: formatStatus(workers),
        });
      },
    });
  });
}
