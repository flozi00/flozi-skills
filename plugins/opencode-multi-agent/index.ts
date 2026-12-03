/**
 * OpenCode native multi-agent pipeline plugin.
 *
 * Registers the fixed role hierarchy from the `multi-agent-pipeline` skill
 * as OpenCode agents, plus `pipeline`, `goal`, and `loop` tool namespaces and
 * slash commands.
 *
 * Install by copying this directory to `~/.config/opencode/plugins/` or by
 * adding it to `plugins` in `opencode.json(c)`.
 */

import { Plugin } from "@opencode/plugin";
import { registerAgents } from "./agents";
import { registerGoalHook } from "./autonomy";
import { registerAutonomyTools } from "./autonomy-tools";
import { registerCommands } from "./commands";
import { normalizeOptions } from "./models";
import { registerTools } from "./tools";

export default Plugin.define({
  id: "flozi.multi-agent",
  async setup(ctx) {
    const options = normalizeOptions(ctx.options);
    const cleanups: Array<() => Promise<void> | void> = [];

    if (options.registerAgents !== false) {
      await registerAgents(ctx, options);
    }

    if (options.goalEnabled !== false) {
      const goalHook = await registerGoalHook(ctx, options);
      cleanups.push(() => goalHook.dispose());
    }

    await registerTools(ctx, options);
    await registerAutonomyTools(ctx, options);

    if (options.registerCommands !== false) {
      await registerCommands(ctx, options);
    }

    return async () => {
      for (const cleanup of cleanups) {
        await cleanup();
      }
    };
  },
});
