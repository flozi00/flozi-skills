/**
 * Pipeline tools exposed to the orchestrator.
 *
 * The namespace is `pipeline`, so the model sees `pipeline_dispatch`,
 * `pipeline_parallel`, `pipeline_collect`, `pipeline_status`,
 * `pipeline_review`, and `pipeline_models`.
 */

import type { Plugin } from "@opencode/plugin";
import type { PipelineOptions } from "./models";
import {
  dispatchParallel,
  finishWorker,
  formatResult,
  formatStatus,
  modelReport,
  refreshStatus,
  startWorker,
  type DispatchInput,
} from "./pipeline";
import { ROLE_IDS, type RoleId } from "./roles";
import { getWorker } from "./state";

const ROLE_ENUM = [...ROLE_IDS];

const DISPATCH_SCHEMA = {
  type: "object",
  properties: {
    role: {
      type: "string",
      enum: ROLE_ENUM,
      description: "Pipeline role to run.",
    },
    brief: {
      type: "string",
      description:
        "Self-contained brief: context, verified file:line anchors, prescriptive steps, allowed files, acceptance criteria, and the command that proves the result.",
    },
    title: { type: "string", description: "Short worker title." },
    wait: {
      type: "boolean",
      description:
        "Wait for the worker and return its verdict. Default true. Use false for a parallel wave, then pipeline_collect.",
    },
    model: {
      type: "string",
      description:
        'Optional model override as "provider/model" or "provider/model#variant".',
    },
    counterpartSessionID: {
      type: "string",
      description:
        "Session of the agent being reviewed. Used to enforce model independence for reviewer/test roles.",
    },
    counterpartModel: {
      type: "string",
      description:
        'Model of the agent being reviewed, as "provider/model". Alternative to counterpartSessionID.',
    },
    worktree: {
      type: "boolean",
      description:
        "Create a git worktree for this worker. Use for writers that must not touch the main checkout.",
    },
    timeoutMs: {
      type: "number",
      description: "Worker timeout in milliseconds. Default 10 minutes.",
    },
    runID: {
      type: "string",
      description: "Optional run ID to group workers.",
    },
    objective: {
      type: "string",
      description:
        "Overall run objective. Defaults to the first brief; later workers in the same run keep it.",
    },
  },
  required: ["role", "brief"],
  additionalProperties: false,
} as const;

const PARALLEL_SCHEMA = {
  type: "object",
  properties: {
    tasks: {
      type: "array",
      description: "Workers to start as one wave.",
      items: {
        type: "object",
        properties: {
          role: { type: "string", enum: ROLE_ENUM },
          brief: { type: "string" },
          title: { type: "string" },
          model: { type: "string" },
          counterpartSessionID: { type: "string" },
          counterpartModel: { type: "string" },
          worktree: { type: "boolean" },
        },
        required: ["role", "brief"],
        additionalProperties: false,
      },
    },
    timeoutMs: { type: "number" },
    runID: { type: "string" },
    objective: {
      type: "string",
      description: "Overall run objective shared by the wave.",
    },
  },
  required: ["tasks"],
  additionalProperties: false,
} as const;

const COLLECT_SCHEMA = {
  type: "object",
  properties: {
    sessionID: {
      type: "string",
      description: "Child session ID returned by pipeline_dispatch with wait=false.",
    },
    timeoutMs: { type: "number" },
  },
  required: ["sessionID"],
  additionalProperties: false,
} as const;

const STATUS_SCHEMA = {
  type: "object",
  properties: {
    runID: { type: "string" },
    parentSessionID: {
      type: "string",
      description: "Defaults to the calling session.",
    },
  },
  additionalProperties: false,
} as const;

const REVIEW_SCHEMA = {
  type: "object",
  properties: {
    target: {
      type: "string",
      enum: ["plan", "code"],
      description: "Review a plan or a code diff.",
    },
    brief: {
      type: "string",
      description:
        "The plan section or diff plus acceptance criteria. Do not include the author's rationale.",
    },
    counterpartSessionID: {
      type: "string",
      description: "Session of the planner or coder being reviewed.",
    },
    counterpartModel: {
      type: "string",
      description: "Model of the planner or coder being reviewed.",
    },
    title: { type: "string" },
    wait: { type: "boolean" },
    timeoutMs: { type: "number" },
  },
  required: ["target", "brief"],
  additionalProperties: false,
} as const;

const MODELS_SCHEMA = {
  type: "object",
  properties: {},
  additionalProperties: false,
} as const;

export async function registerTools(
  ctx: Plugin.Context,
  options: PipelineOptions,
): Promise<void> {
  await ctx.tool.transform((editor) => {
    editor.namespace({
      name: "pipeline",
      description:
        "Native multi-agent pipeline: dispatch role workers, enforce cross-model review, collect structured verdicts.",
    });

    editor.add({
      name: "dispatch",
      description:
        "Dispatch one pipeline role with a self-contained brief. Creates a child session with the role agent and resolved model, waits for it, and returns the structured verdict. Use wait=false for a parallel wave.",
      input: DISPATCH_SCHEMA,
      options: { namespace: "pipeline", codemode: true },
      execute: async (input, context) => {
        const { worker, result } = await startWorker(
          ctx,
          options,
          input as DispatchInput,
          context,
        );
        if (!result) {
          return {
            content: [
              `role: ${worker.role}`,
              `status: ${worker.status}`,
              `session: ${worker.sessionID}`,
              `model: ${worker.model ? `${worker.model.providerID}/${worker.model.id}` : "(inherited)"}`,
              "",
              "Worker started. Use pipeline_collect with this session ID to wait for the verdict.",
            ].join("\n"),
            metadata: { worker },
          };
        }
        return {
          content: formatResult(result),
          metadata: { ...result },
        };
      },
    });

    editor.add({
      name: "parallel",
      description:
        "Start a wave of pipeline workers with bounded concurrency, wait for all, and return their verdicts. Use for research waves or independent build tasks.",
      input: PARALLEL_SCHEMA,
      options: { namespace: "pipeline", codemode: true },
      execute: async (input, context) => {
        const value = input as {
          tasks: DispatchInput[];
          timeoutMs?: number;
          runID?: string;
          objective?: string;
        };
        const results = await dispatchParallel(
          ctx,
          options,
          value.tasks.map((task) => ({
            ...task,
            runID: value.runID,
            objective: task.objective ?? value.objective,
          })),
          context,
          value.timeoutMs,
        );
        return {
          content: results.map(formatResult).join("\n\n---\n\n"),
          metadata: { results },
        };
      },
    });

    editor.add({
      name: "collect",
      description:
        "Wait for a worker started with pipeline_dispatch wait=false and return its verdict.",
      input: COLLECT_SCHEMA,
      options: { namespace: "pipeline", codemode: true },
      execute: async (input, context) => {
        const value = input as { sessionID: string; timeoutMs?: number };
        const worker = await getWorker(ctx, value.sessionID);
        if (!worker) {
          throw new Error(
            `No pipeline worker found for session ${value.sessionID}.`,
          );
        }
        const result = await finishWorker(
          ctx,
          options,
          worker,
          value.timeoutMs,
        );
        return {
          content: formatResult(result),
          metadata: { ...result },
        };
      },
    });

    editor.add({
      name: "status",
      description:
        "List pipeline workers for this session or run, with their current status.",
      input: STATUS_SCHEMA,
      options: { namespace: "pipeline", codemode: true },
      execute: async (input, context) => {
        const value = input as {
          runID?: string;
          parentSessionID?: string;
        };
        const workers = await refreshStatus(ctx, {
          parentSessionID: value.parentSessionID ?? context.sessionID,
          runID: value.runID,
        });
        return {
          content: formatStatus(workers),
          metadata: { workers },
        };
      },
    });

    editor.add({
      name: "review",
      description:
        "Review a plan or code diff with the matching reviewer role. Requires counterpartSessionID or counterpartModel and enforces a different model than the planner/coder.",
      input: REVIEW_SCHEMA,
      options: { namespace: "pipeline", codemode: true },
      execute: async (input, context) => {
        const value = input as {
          target: "plan" | "code";
          brief: string;
          counterpartSessionID?: string;
          counterpartModel?: string;
          title?: string;
          wait?: boolean;
          timeoutMs?: number;
        };
        const role: RoleId =
          value.target === "plan" ? "plan-reviewer" : "coder-reviewer";
        const { worker, result } = await startWorker(
          ctx,
          options,
          {
            role,
            brief: value.brief,
            title: value.title,
            wait: value.wait,
            counterpartSessionID: value.counterpartSessionID,
            counterpartModel: value.counterpartModel,
            timeoutMs: value.timeoutMs,
          },
          context,
        );
        if (!result) {
          return {
            content: [
              `role: ${worker.role}`,
              `status: ${worker.status}`,
              `session: ${worker.sessionID}`,
              "",
              "Review started. Use pipeline_collect with this session ID to wait for the verdict.",
            ].join("\n"),
            metadata: { worker },
          };
        }
        return {
          content: formatResult(result),
          metadata: { ...result },
        };
      },
    });

    editor.add({
      name: "models",
      description:
        "Show the resolved role -> model mapping and the usable models available to this session.",
      input: MODELS_SCHEMA,
      options: { namespace: "pipeline", codemode: true },
      execute: async (_input, context) => {
        const report = await modelReport(ctx, options, context.sessionID);
        return {
          content: JSON.stringify(report, null, 2),
          metadata: { ...report },
        };
      },
    });
  });
}
