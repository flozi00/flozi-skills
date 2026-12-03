/**
 * Session-file helpers.
 *
 * Ported from pi-autoresearch (MIT, David Cortes / Tobi Lutke), adapted for
 * OpenCode: the durable log is `.auto/log.jsonl` (there is no Pi session tree),
 * and `.auto/` is kept out of `git status` via `.git/info/exclude`.
 */

import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Idempotently add `.auto/` to the repository's `.git/info/exclude` so
 * local session scripts/mirrors never dirty `git status` or pollute code commits.
 */
export function ensureAutoGitExcluded(
  workDir: string,
  autoDir: string = ".auto",
): boolean {
  try {
    const dotGit = path.join(workDir, ".git");
    if (!fs.existsSync(dotGit)) return false;

    let gitDir = dotGit;
    const stat = fs.statSync(dotGit);
    if (stat.isFile()) {
      // Git worktree: .git is a file containing "gitdir: /path/to/..."
      const raw = fs.readFileSync(dotGit, "utf-8").trim();
      const match = /^gitdir:\s*(.+)$/.exec(raw);
      if (!match) return false;
      gitDir = path.resolve(workDir, match[1].trim());
    }

    // For worktrees, info/exclude lives in the common git dir if commondir exists
    const commonDirFile = path.join(gitDir, "commondir");
    const targetGitDir = fs.existsSync(commonDirFile)
      ? path.resolve(gitDir, fs.readFileSync(commonDirFile, "utf-8").trim())
      : gitDir;

    const infoDir = path.join(targetGitDir, "info");
    const excludePath = path.join(infoDir, "exclude");
    fs.mkdirSync(infoDir, { recursive: true });

    const pattern = `${autoDir}/`;
    const existing = fs.existsSync(excludePath)
      ? fs.readFileSync(excludePath, "utf-8")
      : "";
    const existingLines = existing.split(/\r?\n/).map((l) => l.trim());
    if (existingLines.includes(pattern) || existingLines.includes(autoDir)) {
      return true;
    }

    const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
    fs.appendFileSync(
      excludePath,
      `${prefix}# opencode-autoresearch local session files\n${pattern}\n`,
    );
    return true;
  } catch {
    return false;
  }
}
