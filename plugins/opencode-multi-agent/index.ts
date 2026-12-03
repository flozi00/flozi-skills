/**
 * OpenCode native multi-agent pipeline plugin.
 *
 * Registers the fixed role hierarchy from the `multi-agent-pipeline` skill
 * as OpenCode agents, plus a `pipeline` tool namespace and slash commands.
 *
 * Install by copying this directory to `~/.config/opencode/plugins/` or by
 * adding it to `plugins` in `opencode.json(c)`.
 */

import { Plugin } from "@opencode/plugin";
import { registerAgents } from "./agents";
import { registerCommands } from "./commands";
import { normalizeOptions } from "./models";
import { registerTools } from "./tools";

export default Plugin.define({
  id: "flozi.multi-agent",
  async setup(ctx) {
    const options = normalizeOptions(ctx.options);

    if (options.registerAgents !== false) {
      await registerAgents(ctx, options);
    }

    await registerTools(ctx, options);

    if (options.registerCommands !== false) {
      await registerCommands(ctx, options);
    }
  },
});
