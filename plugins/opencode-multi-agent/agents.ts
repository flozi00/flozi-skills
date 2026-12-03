/**
 * Register the fixed role hierarchy as OpenCode agents.
 *
 * The agents are ordinary OpenCode subagents (the architect is primary), so
 * they also work with the built-in `subagent` tool. The pipeline tools add
 * model resolution, independence checks, and structured collection on top.
 */

import type { Plugin } from "@opencode/plugin";
import type { PipelineOptions } from "./models";
import { parseModelRef, roleTier } from "./models";
import { agentId, ROLES, roleSystem } from "./roles";

export async function registerAgents(
  ctx: Plugin.Context,
  options: PipelineOptions,
): Promise<void> {
  const prefix = options.agentPrefix ?? "pipeline-";

  await ctx.agent.transform((editor) => {
    for (const role of Object.values(ROLES)) {
      const id = agentId(role.id, prefix);
      editor.update(id, (agent) => {
        agent.name = role.name as typeof agent.name;
        agent.description = role.description;
        agent.mode = role.mode;
        agent.hidden = false;
        agent.system = roleSystem(role.id, prefix);
        agent.permissions = role.permissions(prefix);
        agent.color = role.color;

        const configured =
          options.models?.[role.id] ??
          options.tierModels?.[roleTier(role.id, options)];
        agent.model = configured
          ? (parseModelRef(configured) as typeof agent.model)
          : undefined;
      });
    }
  });
}
