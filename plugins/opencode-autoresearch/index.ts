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

    await registerSkills(ctx);
    await registerExperimentTools(ctx);

    const controller = await registerAutoresearch(ctx, options);
    cleanups.push(() => controller.dispose());

    return async () => {
      for (const cleanup of cleanups) {
        await cleanup();
      }
    };
  },
});
