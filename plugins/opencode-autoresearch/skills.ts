/**
 * Register the three autoresearch skills from the plugin's `skills/` directory.
 *
 * The skills are real files next to the plugin so `finalize.sh` and the hook
 * examples resolve against a stable directory. OpenCode reads the content we
 * pass here; the path is metadata the agent can use to find sibling files.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import type { Plugin } from "@opencode/plugin";
import type { Skill } from "@opencode/plugin";

const SKILL_DIRS = [
  "autoresearch-create",
  "autoresearch-finalize",
  "autoresearch-hooks",
] as const;

function extractDescription(content: string): string | undefined {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
  if (!match) return undefined;
  const line = match[1]
    .split(/\r?\n/)
    .find((value) => value.trimStart().startsWith("description:"));
  if (!line) return undefined;
  return line.slice(line.indexOf(":") + 1).trim().replace(/^["']|["']$/g, "");
}

export function pluginSkillsDirectory(): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), "skills");
}

export async function registerSkills(ctx: Plugin.Context): Promise<void> {
  const skillsDir = pluginSkillsDirectory();
  await ctx.skill.transform((editor) => {
    for (const dir of SKILL_DIRS) {
      const skillPath = path.join(skillsDir, dir, "SKILL.md");
      if (!fs.existsSync(skillPath)) continue;
      const content = fs.readFileSync(skillPath, "utf-8");
      editor.add({
        id: dir,
        name: dir,
        description: extractDescription(content),
        path: skillPath,
        content,
      } as unknown as Skill.Info);
    }
  });
}
