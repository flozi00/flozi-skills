/**
 * Durable pipeline state, scoped to the plugin.
 *
 * Workers are keyed by child session ID so a later `pipeline_collect` can
 * find them even after the orchestrator's context was compacted.
 */

import type { Plugin } from "@opencode/plugin";
import type { ModelRef } from "./models";
import type { RoleId } from "./roles";

export type WorkerStatus =
  | "running"
  | "succeeded"
  | "failed"
  | "interrupted"
  | "unknown";

export interface WorkerRecord {
  sessionID: string;
  parentSessionID: string;
  runID: string;
  role: RoleId;
  agent: string;
  model?: ModelRef;
  title: string;
  status: WorkerStatus;
  createdAt: number;
  updatedAt: number;
  worktree?: string;
  warnings: string[];
  text?: string;
  error?: string;
  cost?: number;
  tokens?: unknown;
}

export interface RunRecord {
  id: string;
  objective: string;
  parentSessionID: string;
  createdAt: number;
  updatedAt: number;
}

const WORKER_PREFIX = "workers/";
const RUN_PREFIX = "runs/";

type JsonValue = Parameters<Plugin.Context["storage"]["set"]>[1];

export function newRunID(): string {
  return crypto.randomUUID();
}

export async function saveWorker(
  ctx: Plugin.Context,
  worker: WorkerRecord,
): Promise<void> {
  await ctx.storage.set(
    `${WORKER_PREFIX}${worker.sessionID}`,
    worker as unknown as JsonValue,
  );
}

export async function getWorker(
  ctx: Plugin.Context,
  sessionID: string,
): Promise<WorkerRecord | undefined> {
  return (await ctx.storage.get(
    `${WORKER_PREFIX}${sessionID}`,
  )) as unknown as WorkerRecord | undefined;
}

export async function listWorkers(
  ctx: Plugin.Context,
  filter?: { parentSessionID?: string; runID?: string },
): Promise<WorkerRecord[]> {
  const entries: WorkerRecord[] = [];
  let after: string | undefined;

  do {
    const page = await ctx.storage.scan({
      prefix: WORKER_PREFIX,
      limit: 1000,
      ...(after ? { after } : {}),
    });
    entries.push(
      ...page.entries.map(
        (entry) => entry.value as unknown as WorkerRecord,
      ),
    );
    after = page.next;
  } while (after);

  return entries
    .filter((worker) => {
      if (
        filter?.parentSessionID &&
        worker.parentSessionID !== filter.parentSessionID
      ) {
        return false;
      }
      if (filter?.runID && worker.runID !== filter.runID) return false;
      return true;
    })
    .sort((a, b) => a.createdAt - b.createdAt);
}

export async function saveRun(
  ctx: Plugin.Context,
  run: RunRecord,
): Promise<void> {
  await ctx.storage.set(
    `${RUN_PREFIX}${run.id}`,
    run as unknown as JsonValue,
  );
}

/**
 * Create the run on first use and only bump `updatedAt` afterwards, so the
 * original objective is not overwritten by later worker briefs.
 */
export async function ensureRun(
  ctx: Plugin.Context,
  run: RunRecord,
): Promise<RunRecord> {
  const existing = await getRun(ctx, run.id);
  if (existing) {
    const updated = { ...existing, updatedAt: run.updatedAt };
    await saveRun(ctx, updated);
    return updated;
  }
  await saveRun(ctx, run);
  return run;
}

export async function getRun(
  ctx: Plugin.Context,
  runID: string,
): Promise<RunRecord | undefined> {
  return (await ctx.storage.get(`${RUN_PREFIX}${runID}`)) as unknown as
    | RunRecord
    | undefined;
}
