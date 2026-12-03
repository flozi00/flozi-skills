/**
 * Worker dispatch and collection.
 *
 * The orchestrator never talks to a worker directly. It calls a pipeline
 * tool with a self-contained brief; the tool creates a child session with
 * the role agent and the resolved model, waits for it, and returns a
 * structured verdict.
 */

import type { Plugin } from "@opencode/plugin";
import type { ModelInfo, ModelRef, PipelineOptions } from "./models";
import {
  ensureIndependent,
  listUsableModels,
  modelKey,
  parseModelRef,
  resolveRoleModel,
  roleTier,
} from "./models";
import type { RoleId } from "./roles";
import { agentId, INDEPENDENT_ROLES, isRoleId, ROLE_IDS } from "./roles";
import type { WorkerRecord, WorkerStatus } from "./state";
import {
  ensureRun,
  listWorkers,
  newRunID,
  saveWorker,
} from "./state";

export interface DispatchInput {
  role: RoleId;
  brief: string;
  title?: string;
  wait?: boolean;
  model?: string | ModelRef;
  counterpartSessionID?: string;
  counterpartModel?: string | ModelRef;
  worktree?: boolean;
  timeoutMs?: number;
  runID?: string;
  /** Overall run objective; defaults to the first brief. */
  objective?: string;
}

export interface DispatchResult {
  sessionID: string;
  parentSessionID: string;
  runID: string;
  role: RoleId;
  agent: string;
  model?: ModelRef;
  title: string;
  status: WorkerStatus;
  text: string;
  error?: string;
  cost?: number;
  tokens?: unknown;
  worktree?: string;
  warnings: string[];
}

export interface ToolContextLike {
  sessionID: string;
}

function errorMessage(error: unknown): string {
  if (!error) return "unknown error";
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

function firstLine(text: string): string {
  const line =
    text
      .split(/\r?\n/)
      .map((value) => value.trim())
      .find((value) => value.length > 0) ?? "";
  return line.length > 80 ? `${line.slice(0, 77)}...` : line;
}

async function getAvailableModels(
  ctx: Plugin.Context,
): Promise<ModelInfo[]> {
  const result = await ctx.model.list();
  return result.data as ModelInfo[];
}

async function getSessionModel(
  ctx: Plugin.Context,
  sessionID: string,
): Promise<ModelRef | undefined> {
  const info = await ctx.session.get({ sessionID });
  return info.model;
}

async function resolveCounterpartModel(
  ctx: Plugin.Context,
  input: DispatchInput,
): Promise<ModelRef | undefined> {
  if (input.counterpartModel) {
    return parseModelRef(input.counterpartModel);
  }
  if (input.counterpartSessionID) {
    return getSessionModel(ctx, input.counterpartSessionID);
  }
  return undefined;
}

/**
 * Create the child session and send the brief. Returns immediately unless
 * `wait` is true (the default).
 */
export async function startWorker(
  ctx: Plugin.Context,
  options: PipelineOptions,
  input: DispatchInput,
  context: ToolContextLike,
): Promise<{ worker: WorkerRecord; result?: DispatchResult }> {
  if (!isRoleId(input.role)) {
    throw new Error(
      `Unknown role "${input.role}". Expected one of: ${ROLE_IDS.join(", ")}`,
    );
  }
  if (!input.brief || input.brief.trim().length === 0) {
    throw new Error("A worker brief is required.");
  }

  const parent = await ctx.session.get({ sessionID: context.sessionID });
  const available = await getAvailableModels(ctx);
  const runID = input.runID ?? newRunID();

  let resolution = input.model
    ? { model: parseModelRef(input.model), source: "role" as const }
    : resolveRoleModel(input.role, options, parent.model, available);

  const counterpart = await resolveCounterpartModel(ctx, input);
  resolution = ensureIndependent(
    input.role,
    resolution.model,
    counterpart,
    available,
    options,
  );

  const warnings: string[] = [];
  if (resolution.warning) warnings.push(resolution.warning);

  let worktree: string | undefined;
  let location: { directory: string } | undefined;
  const wantsWorktree = input.worktree ?? options.worktrees ?? false;
  if (wantsWorktree) {
    try {
      const created = await ctx.worktree.create({
        projectID: parent.projectID,
        name: `${input.role}-${Date.now()}`,
      });
      worktree = created.directory;
      location = { directory: created.directory };
    } catch (error) {
      warnings.push(
        `Worktree creation failed; the worker runs in the parent directory: ${errorMessage(error)}`,
      );
    }
  }

  const title = input.title ?? `${input.role}: ${firstLine(input.brief)}`;
  const agent = agentId(input.role, options.agentPrefix);
  const child = await ctx.session.create({
    parentID: context.sessionID,
    title,
    agent,
    model: resolution.model,
    location: location ?? { directory: parent.location.directory },
    metadata: {
      pipeline: {
        runID,
        role: input.role,
        parentSessionID: context.sessionID,
      },
    },
  });

  const now = Date.now();
  const worker: WorkerRecord = {
    sessionID: child.id,
    parentSessionID: context.sessionID,
    runID,
    role: input.role,
    agent,
    model: resolution.model,
    title,
    status: "running",
    createdAt: now,
    updatedAt: now,
    worktree,
    warnings,
  };

  await saveWorker(ctx, worker);
  await ensureRun(ctx, {
    id: runID,
    objective: input.objective ?? input.brief,
    parentSessionID: context.sessionID,
    createdAt: now,
    updatedAt: now,
  });

  await ctx.session.prompt({ sessionID: child.id, text: input.brief });

  if (input.wait === false) {
    return { worker };
  }

  const result = await finishWorker(ctx, options, worker, input.timeoutMs);
  return { worker, result };
}

/**
 * Wait for a started worker, read its transcript, and persist the verdict.
 */
export async function finishWorker(
  ctx: Plugin.Context,
  options: PipelineOptions,
  worker: WorkerRecord,
  timeoutMs?: number,
): Promise<DispatchResult> {
  const timeout = timeoutMs ?? options.defaultTimeoutMs ?? 600_000;
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    void ctx.session
      .interrupt({ sessionID: worker.sessionID })
      .catch(() => undefined);
  }, timeout);

  try {
    await ctx.session.wait({ sessionID: worker.sessionID });
  } catch {
    // The session may have been removed while waiting; collect what exists.
  } finally {
    clearTimeout(timer);
  }

  const info = await ctx.session.get({ sessionID: worker.sessionID });
  const messages = await ctx.session.context({ sessionID: worker.sessionID });

  const assistant = messages.filter((message) => message.type === "assistant");
  const lastText =
    assistant
      .map((message) =>
        message.content
          .filter((content) => content.type === "text")
          .map((content) => content.text)
          .join("\n"),
      )
      .filter((text) => text.trim().length > 0)
      .at(-1) ?? "";
  const idle = messages.filter((message) => message.type === "idle").at(-1);
  const lastAssistantError = assistant
    .map((message) => message.error)
    .filter(Boolean)
    .at(-1);

  const status: WorkerStatus = timedOut
    ? "interrupted"
    : (idle?.outcome ?? info.outcome ?? "unknown");
  const error = idle?.error ?? lastAssistantError;

  const updated: WorkerRecord = {
    ...worker,
    status,
    updatedAt: Date.now(),
    text: lastText,
    error: error ? errorMessage(error) : undefined,
    cost: info.cost,
    tokens: info.tokens,
  };
  await saveWorker(ctx, updated);

  return {
    sessionID: updated.sessionID,
    parentSessionID: updated.parentSessionID,
    runID: updated.runID,
    role: updated.role,
    agent: updated.agent,
    model: updated.model,
    title: updated.title,
    status: updated.status,
    text: updated.text ?? "",
    error: updated.error,
    cost: updated.cost,
    tokens: updated.tokens,
    worktree: updated.worktree,
    warnings: updated.warnings,
  };
}

/**
 * Start a wave of workers with bounded concurrency, then wait for all.
 */
export async function dispatchParallel(
  ctx: Plugin.Context,
  options: PipelineOptions,
  tasks: DispatchInput[],
  context: ToolContextLike,
  timeoutMs?: number,
): Promise<DispatchResult[]> {
  if (tasks.length === 0) return [];

  const limit = Math.max(1, options.maxParallel ?? 4);
  const runID = tasks[0]?.runID ?? newRunID();
  const started: WorkerRecord[] = [];
  let next = 0;

  const lane = async (): Promise<void> => {
    while (next < tasks.length) {
      const task = tasks[next];
      next += 1;
      const { worker } = await startWorker(
        ctx,
        options,
        { ...task, runID: task.runID ?? runID, wait: false },
        context,
      );
      started.push(worker);
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(limit, tasks.length) }, () => lane()),
  );

  return Promise.all(
    started.map((worker) => finishWorker(ctx, options, worker, timeoutMs)),
  );
}

export async function refreshStatus(
  ctx: Plugin.Context,
  filter?: { parentSessionID?: string; runID?: string },
): Promise<WorkerRecord[]> {
  const workers = await listWorkers(ctx, filter);
  return Promise.all(
    workers.map(async (worker) => {
      try {
        const info = await ctx.session.get({ sessionID: worker.sessionID });
        const status = info.outcome ?? worker.status;
        if (status !== worker.status) {
          const updated = { ...worker, status, updatedAt: Date.now() };
          await saveWorker(ctx, updated);
          return updated;
        }
      } catch {
        // Session removed; keep the last known record.
      }
      return worker;
    }),
  );
}

export interface ModelReport {
  parentModel?: ModelRef;
  roles: Record<
    string,
    {
      tier: string;
      agent: string;
      model?: ModelRef;
      source: string;
      warning?: string;
    }
  >;
  available: Array<{ model: string; name: string }>;
}

export async function modelReport(
  ctx: Plugin.Context,
  options: PipelineOptions,
  parentSessionID: string,
): Promise<ModelReport> {
  const parent = await ctx.session.get({ sessionID: parentSessionID });
  const available = await getAvailableModels(ctx);

  const resolved: Partial<Record<RoleId, ReturnType<typeof resolveRoleModel>>> =
    {};
  for (const role of ROLE_IDS) {
    resolved[role] = resolveRoleModel(role, options, parent.model, available);
  }

  for (const role of ROLE_IDS) {
    const counterpartRole = INDEPENDENT_ROLES[role];
    if (!counterpartRole) continue;
    try {
      resolved[role] = ensureIndependent(
        role,
        resolved[role]?.model,
        resolved[counterpartRole]?.model,
        available,
        options,
      );
    } catch (error) {
      resolved[role] = {
        ...resolved[role]!,
        warning: errorMessage(error),
      };
    }
  }

  const roles: ModelReport["roles"] = {};
  for (const role of ROLE_IDS) {
    const resolution = resolved[role]!;
    roles[role] = {
      tier: roleTier(role, options),
      agent: agentId(role, options.agentPrefix),
      model: resolution.model,
      source: resolution.source,
      warning: resolution.warning,
    };
  }

  return {
    parentModel: parent.model,
    roles,
    available: listUsableModels(available).map((model) => ({
      model: `${model.providerID}/${model.id}`,
      name: model.name ?? model.id,
    })),
  };
}

export function formatResult(result: DispatchResult): string {
  const lines = [
    `role: ${result.role}`,
    `status: ${result.status}`,
    `session: ${result.sessionID}`,
    `model: ${modelKey(result.model) || "(inherited)"}`,
  ];
  if (result.worktree) lines.push(`worktree: ${result.worktree}`);
  if (result.warnings.length > 0) {
    lines.push("warnings:");
    for (const warning of result.warnings) lines.push(`- ${warning}`);
  }
  if (result.error) {
    lines.push(`error: ${result.error}`);
    if (/model/i.test(result.error)) {
      lines.push(
        "hint: the provider rejected the resolved model. Retry with an explicit `model` override or set `models` in the plugin options.",
      );
    }
  }
  lines.push("", result.text || "(no assistant text)");
  return lines.join("\n");
}

export function formatStatus(workers: WorkerRecord[]): string {
  if (workers.length === 0) return "No pipeline workers for this session.";
  return workers
    .map((worker) => {
      const model = modelKey(worker.model) || "(inherited)";
      const worktree = worker.worktree ? ` worktree=${worker.worktree}` : "";
      return `${worker.role} [${worker.status}] ${worker.sessionID} model=${model}${worktree}`;
    })
    .join("\n");
}
