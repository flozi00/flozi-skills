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
import {
  disposeTimerLoops,
  rearmTimerLoops,
  registerGoalHook,
} from "./autonomy";
import { registerAutonomyTools } from "./autonomy-tools";
import { registerCommands } from "./commands";
import { normalizeOptions } from "./models";
import { registerSwarmTools } from "./swarm-tools";
import { registerTools } from "./tools";

export default Plugin.define({
  id: "flozi.multi-agent",
  async setup(ctx) {
    const options = normalizeOptions(ctx.options);
    const cleanups: Array<() => Promise<void> | void> = [];

    if (options.registerAgents !== false) {
      try {
        await registerAgents(ctx, options);
      } catch (error) {
        console.error("[multi-agent] failed to register agents:", error);
      }
    }

    if (options.goalEnabled !== false) {
      try {
        const goalHook = await registerGoalHook(ctx, options);
        cleanups.push(() => goalHook.dispose());
      } catch (error) {
        console.error("[multi-agent] failed to register goal hook:", error);
      }
    }

    if (options.loopEnabled !== false) {
      try {
        await rearmTimerLoops(ctx);
      } catch (error) {
        console.error("[multi-agent] failed to re-arm timer loops:", error);
      }
    }

    try {
      await registerTools(ctx, options);
    } catch (error) {
      console.error("[multi-agent] failed to register pipeline tools:", error);
    }

    try {
      await registerSwarmTools(ctx, options);
    } catch (error) {
      console.error("[multi-agent] failed to register swarm tools:", error);
    }

    try {
      await registerAutonomyTools(ctx, options);
    } catch (error) {
      console.error("[multi-agent] failed to register autonomy tools:", error);
    }

    if (options.registerCommands !== false) {
      try {
        await registerCommands(ctx, options);
      } catch (error) {
        console.error("[multi-agent] failed to register commands:", error);
      }
    }

    return async () => {
      disposeTimerLoops(ctx.location.directory);
      for (const cleanup of cleanups) {
        try {
          await cleanup();
        } catch (error) {
          console.error("[multi-agent] cleanup failed:", error);
        }
      }
    };
  },
});
