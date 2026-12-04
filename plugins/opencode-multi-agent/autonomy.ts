/**
 * Session-scoped autonomy: `/goal` and `/loop`.
 *
 * `/goal` keeps the current session working until a separate evaluator model
 * confirms the completion condition. `/loop` creates an OpenCode automation
 * that re-prompts the session on an interval.
 *
 * Both features are deliberately session-scoped. A goal lives in plugin
 * storage keyed by session ID; a loop is an automation whose prompt targets
 * the session that created it.
 */

import type { Plugin } from "@opencode/plugin";
import type { ModelInfo, ModelRef, PipelineOptions } from "./models";
import { listUsableModels, modelKey, parseModelRef } from "./models";

export type GoalStatus =
  | "active"
  | "paused"
  | "achieved"
  | "failed"
  | "cleared";

export type GoalVerdict = "met" | "not_met" | "impossible";

export interface GoalRecord {
  sessionID: string;
  condition: string;
  status: GoalStatus;
  createdAt: number;
  updatedAt: number;
  startedAt: number;
  turns: number;
  evaluatorErrors: number;
  noProgressTurns: number;
  lastVerdict?: GoalVerdict;
  lastReason?: string;
  model?: ModelRef;
  pausedReason?: string;
  finishedAt?: number;
}

export interface GoalEvaluation {
  verdict: GoalVerdict;
  reason: string;
  valid: boolean;
  model?: ModelRef;
}

export interface LoopSpec {
  interval: string;
  prompt: string;
}

type AutomationInfo = Awaited<
  ReturnType<Plugin.Context["experimental"]["automation"]["list"]>
>[number];

type SessionMessageInfo = Awaited<
  ReturnType<Plugin.Context["session"]["context"]>
>[number];

type JsonValue = Parameters<Plugin.Context["storage"]["set"]>[1];

const GOAL_PREFIX = "goals/";
const LOOP_PREFIX = "loop: ";
const EVALUATOR_TIMEOUT_MS = 60_000;

export const DEFAULT_LOOP_PROMPT = `Continue any unfinished work from the conversation. Tend to the current branch's pull request: review comments, failed CI runs, merge conflicts. Run cleanup passes such as bug hunts or simplification when nothing else is pending. If everything is done, say so in one line.`;

/** Guards against the idle hook re-entering while an evaluation is running. */
const evaluating = new Set<string>();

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

function truncate(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit - 3)}...`;
}

function firstLine(text: string): string {
  const line =
    text
      .split(/\r?\n/)
      .map((value) => value.trim())
      .find((value) => value.length > 0) ?? "";
  return line.length > 80 ? `${line.slice(0, 77)}...` : line;
}

function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours}h` : `${hours}h ${rest}m`;
}

function formatDate(value: number | undefined): string {
  if (!value) return "not scheduled";
  return new Date(value).toLocaleString();
}

export async function getGoal(
  ctx: Plugin.Context,
  sessionID: string,
): Promise<GoalRecord | undefined> {
  return (await ctx.storage.get(
    `${GOAL_PREFIX}${sessionID}`,
  )) as unknown as GoalRecord | undefined;
}

export async function saveGoal(
  ctx: Plugin.Context,
  goal: GoalRecord,
): Promise<void> {
  await ctx.storage.set(
    `${GOAL_PREFIX}${goal.sessionID}`,
    goal as unknown as JsonValue,
  );
}

export async function setGoal(
  ctx: Plugin.Context,
  sessionID: string,
  condition: string,
): Promise<GoalRecord> {
  const now = Date.now();
  const goal: GoalRecord = {
    sessionID,
    condition,
    status: "active",
    createdAt: now,
    updatedAt: now,
    startedAt: now,
    turns: 0,
    evaluatorErrors: 0,
    noProgressTurns: 0,
  };
  await saveGoal(ctx, goal);
  return goal;
}

export async function clearGoal(
  ctx: Plugin.Context,
  sessionID: string,
): Promise<GoalRecord | undefined> {
  const goal = await getGoal(ctx, sessionID);
  if (!goal) return undefined;
  goal.status = "cleared";
  goal.updatedAt = Date.now();
  goal.finishedAt = Date.now();
  await saveGoal(ctx, goal);
  return goal;
}

export async function resumeGoal(
  ctx: Plugin.Context,
  sessionID: string,
): Promise<GoalRecord | undefined> {
  const goal = await getGoal(ctx, sessionID);
  if (!goal || goal.status !== "paused") return undefined;
  goal.status = "active";
  goal.pausedReason = undefined;
  goal.noProgressTurns = 0;
  goal.startedAt = Date.now();
  goal.updatedAt = Date.now();
  await saveGoal(ctx, goal);
  return goal;
}

export function formatGoal(goal: GoalRecord | undefined): string {
  if (!goal) return "No goal set for this session.";

  const lines = [`Goal: ${goal.status}`, `Condition: ${goal.condition}`];
  if (goal.status === "active" || goal.status === "paused") {
    lines.push(`Running: ${formatDuration(Date.now() - goal.startedAt)}`);
    lines.push(`Turns: ${goal.turns}`);
  }
  if (goal.model) lines.push(`Evaluator: ${modelKey(goal.model)}`);
  if (goal.lastVerdict) {
    lines.push(
      `Last verdict: ${goal.lastVerdict}${goal.lastReason ? ` - ${goal.lastReason}` : ""}`,
    );
  }
  if (goal.pausedReason) lines.push(`Paused: ${goal.pausedReason}`);
  if (goal.finishedAt) lines.push(`Finished: ${formatDate(goal.finishedAt)}`);
  return lines.join("\n");
}

async function resolveGoalModel(
  ctx: Plugin.Context,
  options: PipelineOptions,
  parentModel: ModelRef | undefined,
): Promise<ModelRef | undefined> {
  if (options.goalModel) return parseModelRef(options.goalModel);

  const available = (await ctx.model.list()).data as ModelInfo[];
  const usable = listUsableModels(available);
  const sameProvider = parentModel
    ? usable.filter((model) => model.providerID === parentModel.providerID)
    : [];
  const candidates = sameProvider.length > 0 ? sameProvider : usable;
  const fast = candidates.find((model) =>
    /(flash|mini|small|haiku|fast|e4b|lfm|gemma)/i.test(
      `${model.id} ${model.name ?? ""}`,
    ),
  );
  if (fast) return { providerID: fast.providerID, id: fast.id };
  return parentModel;
}

function toolOutput(
  state: Extract<
    Extract<
      SessionMessageInfo,
      { type: "assistant" }
    >["content"][number],
    { type: "tool" }
  >["state"],
): string {
  if (state.status === "completed") {
    return state.content
      .map((content) =>
        content.type === "text"
          ? content.text
          : `[file ${content.name ?? content.uri}]`,
      )
      .join("\n");
  }
  if (state.status === "error") return state.error.message;
  return "";
}

function buildTranscript(messages: SessionMessageInfo[]): string {
  const lines: string[] = [];

  for (const message of messages.slice(-40)) {
    if (message.type === "user") {
      lines.push(`USER: ${truncate(message.text, 2_000)}`);
      continue;
    }
    if (message.type === "assistant") {
      const parts: string[] = [];
      for (const content of message.content) {
        if (content.type === "text") {
          parts.push(content.text);
        } else if (content.type === "tool") {
          const input =
            "input" in content.state
              ? JSON.stringify(content.state.input)
              : "";
          parts.push(
            `[tool ${content.name}] ${truncate(input, 500)} -> ${truncate(toolOutput(content.state), 800)}`,
          );
        }
      }
      if (parts.length > 0) {
        lines.push(`ASSISTANT: ${parts.join("\n")}`);
      }
      continue;
    }
    if (message.type === "synthetic") {
      lines.push(`SYSTEM: ${truncate(message.text, 1_000)}`);
      continue;
    }
    if (message.type === "idle") {
      lines.push(`TURN END: ${message.outcome}`);
      continue;
    }
    if (message.type === "compaction") {
      lines.push("COMPACTION");
    }
  }

  const transcript = lines.join("\n\n");
  return transcript.length > 16_000
    ? transcript.slice(transcript.length - 16_000)
    : transcript;
}

function parseVerdict(text: string): GoalEvaluation {
  const cleaned = text.replace(/```(?:json)?/gi, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      const value = JSON.parse(cleaned.slice(start, end + 1)) as {
        verdict?: unknown;
        reason?: unknown;
      };
      const raw = String(value.verdict ?? "")
        .toLowerCase()
        .replace(/[\s-]+/g, "_");
      const verdict: GoalVerdict | undefined =
        raw === "met" || raw === "done" || raw === "achieved"
          ? "met"
          : raw === "impossible" || raw === "failed"
            ? "impossible"
            : raw === "not_met" || raw === "not_yet_met" || raw === "continue"
              ? "not_met"
              : undefined;
      if (verdict) {
        return {
          verdict,
          reason:
            typeof value.reason === "string"
              ? value.reason
              : "No reason supplied.",
          valid: true,
        };
      }
    } catch {
      // Fall through to the invalid-response result.
    }
  }

  return {
    verdict: "not_met",
    reason: `Evaluator returned an unparseable response: ${truncate(text, 200)}`,
    valid: false,
  };
}

async function evaluateGoal(
  ctx: Plugin.Context,
  options: PipelineOptions,
  goal: GoalRecord,
): Promise<GoalEvaluation> {
  const session = await ctx.session.get({ sessionID: goal.sessionID });
  const messages = await ctx.session.context({ sessionID: goal.sessionID });
  const transcript = buildTranscript(messages);
  const prompt = `You are a strict goal evaluator. Decide whether the completion condition is met, based only on the transcript below. Do not assume work that is not shown. Do not run tools.

Return JSON only, with no prose:
{"verdict":"met"|"not_met"|"impossible","reason":"one short sentence"}

Use "met" only when the transcript proves the condition. Use "impossible" only when the transcript proves the condition can never be satisfied. Otherwise use "not_met".

Condition:
${goal.condition}

Transcript:
${transcript}`;

  let model = await resolveGoalModel(ctx, options, session.model);
  if (!model) {
    throw new Error("No model is available for the goal evaluator.");
  }

  let text: string;
  try {
    const result = await withTimeout(
      ctx.experimental.generate.text({ prompt, model }),
      EVALUATOR_TIMEOUT_MS,
      "Goal evaluator timed out.",
    );
    text = result.text;
  } catch (error) {
    if (session.model && modelKey(model) !== modelKey(session.model)) {
      const fallback = await withTimeout(
        ctx.experimental.generate.text({ prompt, model: session.model }),
        EVALUATOR_TIMEOUT_MS,
        "Goal evaluator timed out.",
      );
      text = fallback.text;
      model = session.model;
    } else {
      throw error;
    }
  }

  return { ...parseVerdict(text), model };
}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

async function lastTurnUsedTool(
  ctx: Plugin.Context,
  sessionID: string,
): Promise<boolean> {
  const messages = await ctx.session.context({ sessionID });
  let sawAssistant = false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.type === "assistant") {
      sawAssistant = true;
      if (message.content.some((content) => content.type === "tool")) {
        return true;
      }
      continue;
    }
    if (message.type === "user" || (sawAssistant && message.type === "idle")) {
      break;
    }
  }
  return false;
}

async function pauseGoal(
  ctx: Plugin.Context,
  goal: GoalRecord,
  reason: string,
): Promise<void> {
  goal.status = "paused";
  goal.pausedReason = reason;
  goal.updatedAt = Date.now();
  await saveGoal(ctx, goal);
  try {
    await ctx.session.synthetic({
      sessionID: goal.sessionID,
      resume: false,
      text: `Goal paused: ${goal.condition}\n\n${reason}\n\nSend a message or run /goal resume to continue, or /goal clear to stop.`,
    });
  } catch {
    // The session may have been removed; the stored goal is still paused.
  }
}

/**
 * Register the idle evaluator and the prompt hook that resumes a paused goal
 * when the human sends the next message.
 */
export async function registerGoalHook(
  ctx: Plugin.Context,
  options: PipelineOptions,
): Promise<{ dispose: () => Promise<void> }> {
  const registrations: Array<{ dispose: () => Promise<void> }> = [];

  try {
    registrations.push(
      await ctx.session.hook(
        "experimental.idle",
        async ({ sessionID, background }) => {
          if (options.goalEnabled === false) return;
          if (background.length > 0) return;
          if (evaluating.has(sessionID)) return;

          const goal = await getGoal(ctx, sessionID);
          if (!goal || goal.status !== "active") return;

          const maxTurns = options.goalMaxTurns ?? 200;
          const timeoutMs = options.goalTimeoutMs ?? 24 * 60 * 60 * 1000;
          if (maxTurns > 0 && goal.turns >= maxTurns) {
            await pauseGoal(
              ctx,
              goal,
              `Reached the ${maxTurns}-turn limit.`,
            );
            return;
          }
          if (timeoutMs > 0 && Date.now() - goal.startedAt >= timeoutMs) {
            await pauseGoal(
              ctx,
              goal,
              `Reached the ${formatDuration(timeoutMs)} time limit.`,
            );
            return;
          }

          evaluating.add(sessionID);
          try {
            const result = await evaluateGoal(ctx, options, goal);
            goal.turns += 1;
            goal.updatedAt = Date.now();
            goal.lastVerdict = result.verdict;
            goal.lastReason = result.reason;
            goal.model = result.model;

            if (!result.valid) {
              goal.evaluatorErrors += 1;
              if (goal.evaluatorErrors >= 3) {
                await pauseGoal(
                  ctx,
                  goal,
                  "The evaluator returned invalid responses three times.",
                );
                return;
              }
            } else {
              goal.evaluatorErrors = 0;
            }

            if (result.verdict === "met") {
              goal.status = "achieved";
              goal.finishedAt = Date.now();
              await saveGoal(ctx, goal);
              await ctx.session.synthetic({
                sessionID,
                resume: false,
                text: `Goal achieved: ${goal.condition}\n\n${result.reason}`,
              });
              return;
            }

            if (result.verdict === "impossible") {
              goal.status = "failed";
              goal.finishedAt = Date.now();
              await saveGoal(ctx, goal);
              await ctx.session.synthetic({
                sessionID,
                resume: false,
                text: `Goal impossible: ${goal.condition}\n\n${result.reason}`,
              });
              return;
            }

            const usedTool = await lastTurnUsedTool(ctx, sessionID);
            goal.noProgressTurns = usedTool ? 0 : goal.noProgressTurns + 1;
            const noProgressLimit = options.goalNoProgressTurns ?? 3;
            if (noProgressLimit > 0 && goal.noProgressTurns >= noProgressLimit) {
              await pauseGoal(
                ctx,
                goal,
                `No tool use for ${goal.noProgressTurns} turns; the goal may be stuck.`,
              );
              return;
            }

            await saveGoal(ctx, goal);
            await ctx.session.prompt({
              sessionID,
              text: `Goal still active. Continue working toward this condition:\n\n${goal.condition}\n\nEvaluator: ${result.reason || "not met yet"}\n\nUse tools to make verifiable progress. Do not stop until the condition is met or you can prove it is impossible.`,
            });
          } catch (error) {
            await pauseGoal(
              ctx,
              goal,
              `Evaluator failed: ${errorMessage(error)}`,
            );
          } finally {
            evaluating.delete(sessionID);
          }
        },
      ),
    );
  } catch (error) {
    console.error("[multi-agent] failed to register goal idle hook:", error);
  }

  try {
    registrations.push(
      await ctx.session.hook("prompt", async ({ sessionID }) => {
        if (options.goalEnabled === false) return;
        const goal = await getGoal(ctx, sessionID);
        if (!goal || goal.status !== "paused") return;
        goal.status = "active";
        goal.pausedReason = undefined;
        goal.noProgressTurns = 0;
        goal.startedAt = Date.now();
        goal.updatedAt = Date.now();
        await saveGoal(ctx, goal);
      }),
    );
  } catch (error) {
    console.error("[multi-agent] failed to register goal prompt hook:", error);
  }

  return {
    dispose: async () => {
      for (const registration of registrations) {
        try {
          await registration.dispose();
        } catch (error) {
          console.error("[multi-agent] goal hook dispose failed:", error);
        }
      }
    },
  };
}

export function normalizeInterval(value: string): string {
  const match = value
    .trim()
    .match(
      /^(\d+)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)$/i,
    );
  if (!match) return value.trim();

  const amount = Number(match[1]);
  const unit = match[2].toLowerCase();
  const label = unit.startsWith("s")
    ? "second"
    : unit.startsWith("m")
      ? "minute"
      : unit.startsWith("h")
        ? "hour"
        : "day";
  return `${amount} ${label}${amount === 1 ? "" : "s"}`;
}

export function parseLoopArgs(
  text: string,
  options: PipelineOptions,
): LoopSpec {
  const trimmed = text.trim();
  const defaultInterval = options.defaultLoopInterval ?? "10 minutes";
  if (!trimmed) {
    return { interval: defaultInterval, prompt: DEFAULT_LOOP_PROMPT };
  }

  const every = trimmed.match(
    /^every\s+(\d+)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)\b\s*(.*)$/i,
  );
  if (every) {
    return {
      interval: normalizeInterval(`${every[1]}${every[2]}`),
      prompt: every[3].trim() || DEFAULT_LOOP_PROMPT,
    };
  }

  const leading = trimmed.match(
    /^(\d+)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)\b\s*(.*)$/i,
  );
  if (leading) {
    return {
      interval: normalizeInterval(`${leading[1]}${leading[2]}`),
      prompt: leading[3].trim() || DEFAULT_LOOP_PROMPT,
    };
  }

  return { interval: defaultInterval, prompt: trimmed };
}

export async function createLoop(
  ctx: Plugin.Context,
  options: PipelineOptions,
  sessionID: string,
  spec: LoopSpec,
): Promise<AutomationInfo> {
  const days = options.loopExpiresDays ?? 30;
  const expires = new Date(
    Date.now() + Math.max(1, days) * 24 * 60 * 60 * 1000,
  ).toISOString();

  const automation = await ctx.experimental.automation.create({
    name: `${LOOP_PREFIX}${firstLine(spec.prompt)}`,
    trigger: { type: "every", every: spec.interval },
    action: {
      type: "prompt",
      prompt: spec.prompt,
      to: { session: sessionID },
    },
    expires,
    sessionID,
    directory: ctx.location.directory,
  });

  return automation as unknown as AutomationInfo;
}

export async function listLoops(
  ctx: Plugin.Context,
  sessionID: string,
): Promise<AutomationInfo[]> {
  const automations = await ctx.experimental.automation.list({
    sessionID,
    directory: ctx.location.directory,
  });
  return automations
    .filter((automation) => automation.name.startsWith(LOOP_PREFIX))
    .sort((a, b) => a.time.created - b.time.created);
}

function formatTrigger(trigger: AutomationInfo["trigger"]): string {
  switch (trigger.type) {
    case "every":
      return `every ${trigger.every}`;
    case "cron":
      return `cron ${trigger.cron}`;
    case "at":
      return `at ${trigger.at}`;
    case "event":
      return `event ${trigger.server}/${trigger.event}`;
  }
}

export function formatLoops(loops: AutomationInfo[]): string {
  if (loops.length === 0) {
    return "No loops for this session. Use /loop <interval> <prompt> to start one.";
  }

  return loops
    .map((loop, index) => {
      const prompt =
        loop.action.type === "prompt"
          ? loop.action.prompt
          : `(${loop.action.type} action)`;
      return [
        `${index + 1}. ${loop.id} [${loop.status}] ${formatTrigger(loop.trigger)}`,
        `   next: ${formatDate(loop.nextDueAt)}  runs: ${loop.runCount}`,
        `   ${firstLine(prompt)}`,
      ].join("\n");
    })
    .join("\n");
}

export async function cancelLoop(
  ctx: Plugin.Context,
  sessionID: string,
  target: string,
): Promise<AutomationInfo> {
  const loops = await listLoops(ctx, sessionID);
  const value = target.trim();

  const byID = loops.find((loop) => loop.id === value);
  if (byID) {
    await ctx.experimental.automation.delete({ automationID: byID.id });
    return byID;
  }

  const index = Number(value);
  if (Number.isInteger(index) && index >= 1 && index <= loops.length) {
    const loop = loops[index - 1];
    await ctx.experimental.automation.delete({ automationID: loop.id });
    return loop;
  }

  const matches = loops.filter((loop) => {
    const prompt =
      loop.action.type === "prompt" ? loop.action.prompt : "";
    return (
      loop.name.toLowerCase().includes(value.toLowerCase()) ||
      prompt.toLowerCase().includes(value.toLowerCase())
    );
  });

  if (matches.length === 1) {
    await ctx.experimental.automation.delete({
      automationID: matches[0].id,
    });
    return matches[0];
  }
  if (matches.length === 0) {
    throw new Error(`No loop matches "${value}".`);
  }
  throw new Error(
    `Multiple loops match "${value}": ${matches.map((loop) => loop.id).join(", ")}. Use the ID or the list number.`,
  );
}

export async function clearLoops(
  ctx: Plugin.Context,
  sessionID: string,
): Promise<number> {
  const loops = await listLoops(ctx, sessionID);
  for (const loop of loops) {
    await ctx.experimental.automation.delete({ automationID: loop.id });
  }
  return loops.length;
}
