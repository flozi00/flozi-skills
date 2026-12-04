/**
 * OpenCode autoresearch plugin.
 *
 * A faithful port of pi-autoresearch (MIT, David Cortes / Tobi Lutke) to
 * OpenCode: an autonomous experiment loop with a durable `.auto/log.jsonl`,
 * `experiment_init` / `experiment_run`, keep/discard/crash/checks_failed,
 * git commit/revert, Pareto and geomean objectives, hooks, deterministic
 * compaction, and the `/autoresearch` subcommands.
 *
 * Install by copying this directory to `~/.config/opencode/plugins/` or by
 * adding it to `plugins` in `opencode.json(c)`.
 */

import { Plugin } from "@opencode/plugin";

import { registerAutoresearch, type AutoresearchOptions } from "./controller";
import { registerSkills } from "./skills";
import { registerExperimentTools } from "./tools";

function normalizeOptions(value: unknown): AutoresearchOptions {
  if (!value || typeof value !== "object") return {};
  const options = value as Record<string, unknown>;
  return {
    enabled: options.enabled !== false,
  };
}

export default Plugin.define({
  id: "flozi.autoresearch",
  async setup(ctx) {
    const options = normalizeOptions(ctx.options);
    const cleanups: Array<() => Promise<void> | void> = [];

    // Register each concern independently. A failure in one (for example, a
    // skills API that an older OpenCode does not expose) must never prevent
    // the tools and commands from registering, or vice versa.
    try {
      await registerSkills(ctx);
    } catch (error) {
      console.error("[autoresearch] failed to register skills:", error);
    }

    try {
      await registerExperimentTools(ctx);
    } catch (error) {
      console.error("[autoresearch] failed to register tools:", error);
    }

    try {
      const controller = await registerAutoresearch(ctx, options);
      cleanups.push(() => controller.dispose());
    } catch (error) {
      console.error("[autoresearch] failed to register command/hooks:", error);
    }

    return async () => {
      for (const cleanup of cleanups) {
        try {
          await cleanup();
        } catch (error) {
          console.error("[autoresearch] cleanup failed:", error);
        }
      }
    };
  },
});
