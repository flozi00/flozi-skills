/**
 * Per-session runtime for the autoresearch loop.
 *
 * OpenCode has no Pi session tree, so the durable experiment history lives in
 * `.auto/log.jsonl` and the loop mode lives in plugin storage. The in-memory
 * runtime is a cache that is rebuilt from both on first use.
 */

import type { Plugin } from "@opencode/plugin";

import {
  countConsecutiveDiscardOrCrashResults,
  createExperimentState,
  reconstructStateFromLog,
  refreshConfigLimits,
  resolveWorkDir,
  type ExperimentState,
} from "./state";
import { init as initLoop, type State as LoopState } from "./loop";

export interface Runtime {
  sessionID: string;
  directory: string;
  loop: LoopState;
  state: ExperimentState;
  iterationStartedAt?: number;
  benchmark?: { startedAt: number; command: string };
  abortRequested: boolean;
}

interface PersistedLoop {
  phase: LoopState["phase"];
  resumes: number;
  sinceCompaction: number;
  logged: boolean;
}

const STORAGE_PREFIX = "autoresearch:";
const runtimes = new Map<string, Runtime>();

function storageKey(sessionID: string): string {
  return `${STORAGE_PREFIX}${sessionID}`;
}

async function sessionDirectory(
  ctx: Plugin.Context,
  sessionID: string,
): Promise<string> {
  try {
    const session = await ctx.session.get({ sessionID });
    return session.location.directory;
  } catch {
    return ctx.location.directory;
  }
}

export async function getRuntime(
  ctx: Plugin.Context,
  sessionID: string,
): Promise<Runtime> {
  const existing = runtimes.get(sessionID);
  if (existing) return existing;

  const directory = await sessionDirectory(ctx, sessionID);
  const workDir = resolveWorkDir(directory);
  const state = reconstructStateFromLog(workDir);
  refreshConfigLimits(directory, state);

  let persisted: PersistedLoop | undefined;
  try {
    persisted = (await ctx.storage.get(storageKey(sessionID))) as
      | PersistedLoop
      | undefined;
  } catch {
    persisted = undefined;
  }

  const loop: LoopState = {
    ...initLoop(),
    ...(persisted && typeof persisted === "object" ? persisted : {}),
  };

  const runtime: Runtime = {
    sessionID,
    directory,
    loop,
    state,
    abortRequested: false,
  };
  runtimes.set(sessionID, runtime);
  return runtime;
}

export async function saveLoop(
  ctx: Plugin.Context,
  runtime: Runtime,
): Promise<void> {
  const value: PersistedLoop = {
    phase: runtime.loop.phase,
    resumes: runtime.loop.resumes,
    sinceCompaction: runtime.loop.sinceCompaction,
    logged: runtime.loop.logged,
  };
  try {
    await ctx.storage.set(
      storageKey(runtime.sessionID),
      value as unknown as Parameters<Plugin.Context["storage"]["set"]>[1],
    );
  } catch {
    // Storage is best-effort; the in-memory loop still works for this process.
  }
}

/** Re-read `.auto/log.jsonl` and config, keeping the loop mode. */
export function reloadState(runtime: Runtime): void {
  const workDir = resolveWorkDir(runtime.directory);
  runtime.state = reconstructStateFromLog(workDir);
  refreshConfigLimits(runtime.directory, runtime.state);
}

export function failureStreakOf(runtime: Runtime): number {
  return countConsecutiveDiscardOrCrashResults(runtime.state);
}

export function resetState(runtime: Runtime): void {
  runtime.state = createExperimentState();
  runtime.iterationStartedAt = undefined;
  runtime.benchmark = undefined;
}

export function clearRuntime(sessionID: string): void {
  runtimes.delete(sessionID);
}
