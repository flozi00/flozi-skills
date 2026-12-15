/**
 * Model resolution for the pipeline.
 *
 * A role never names a harness. It names a model tier; the dispatcher
 * resolves role -> tier -> configured model -> available model. Reviewer
 * roles are additionally checked against their counterpart so the
 * independence rule from the skill cannot be silently violated.
 */

import type { RoleId, Tier } from "./roles";
import { INDEPENDENT_ROLES, requiresCounterpart, ROLES } from "./roles";

export interface ModelRef {
  id: string;
  providerID: string;
  variant?: string;
}

/** Minimal structural view of OpenCode's Model.Info. */
export interface ModelInfo {
  id: string;
  providerID: string;
  name?: string;
  enabled?: boolean;
  type?: string;
  capabilities?: { tools?: boolean };
}

export interface ModelResolution {
  model?: ModelRef;
  source: "role" | "tier" | "parent" | "different" | "none";
  warning?: string;
}

export interface PipelineOptions {
  /** Explicit role -> model mapping. Highest priority. */
  models?: Partial<Record<RoleId, string | ModelRef>>;
  /** Optional tier -> model mapping, used when a role has no explicit model. */
  tierModels?: Partial<Record<Tier, string | ModelRef>>;
  /** Override the default tier of a role. */
  tiers?: Partial<Record<RoleId, Tier>>;
  /** Enforce different models for reviewer/test roles. Default true. */
  enforceIndependence?: boolean;
  /** Default worker timeout in milliseconds. Default 10 minutes. */
  defaultTimeoutMs?: number;
  /** Maximum parallel workers for pipeline_parallel. Default 4. */
  maxParallel?: number;
  /** Register the role agents. Default true. */
  registerAgents?: boolean;
  /** Register the /pipeline commands. Default true. */
  registerCommands?: boolean;
  /** Agent ID prefix. Default "pipeline-". */
  agentPrefix?: string;
  /** Create a git worktree per writer worker. Default false. */
  worktrees?: boolean;
  /** Enable the `/goal` command and its idle evaluator. Default true. */
  goalEnabled?: boolean;
  /** Model for the goal evaluator. Defaults to a small/fast model, then the session model. */
  goalModel?: string | ModelRef;
  /** Maximum evaluated turns before a goal pauses. Default 200 (0 = unlimited). */
  goalMaxTurns?: number;
  /** Maximum wall-clock time before a goal pauses. Default 24 hours (0 = unlimited). */
  goalTimeoutMs?: number;
  /** Consecutive turns without tool use before a goal pauses. Default 3 (0 = disabled). */
  goalNoProgressTurns?: number;
  /** Enable the `/loop` command. Default true. */
  loopEnabled?: boolean;
  /** Hunter models, rotated across hunters for diversity. Default: the hunter role model. */
  swarmHunterModels?: Array<string | ModelRef>;
  /** Hunters per wave of `swarm_hunt`. Default 40. */
  swarmMaxHunters?: number;
  /** Files per shard. Default 8. */
  swarmFilesPerShard?: number;
  /** Concurrent hunters/verifiers in a swarm wave. Default 12. */
  swarmConcurrency?: number;
  /** Default interval for `/loop` when none is given. Default "10 minutes". */
  defaultLoopInterval?: string;
  /** Days before a loop automation expires. Default 30. */
  loopExpiresDays?: number;
}

export function normalizeOptions(raw: unknown): PipelineOptions {
  const value = (raw ?? {}) as Record<string, unknown>;
  return {
    models: value.models as PipelineOptions["models"],
    tierModels: value.tierModels as PipelineOptions["tierModels"],
    tiers: value.tiers as PipelineOptions["tiers"],
    enforceIndependence:
      typeof value.enforceIndependence === "boolean"
        ? value.enforceIndependence
        : true,
    defaultTimeoutMs:
      typeof value.defaultTimeoutMs === "number"
        ? value.defaultTimeoutMs
        : 600_000,
    maxParallel:
      typeof value.maxParallel === "number" ? value.maxParallel : 4,
    registerAgents:
      typeof value.registerAgents === "boolean" ? value.registerAgents : true,
    registerCommands:
      typeof value.registerCommands === "boolean"
        ? value.registerCommands
        : true,
    agentPrefix:
      typeof value.agentPrefix === "string" && value.agentPrefix.length > 0
        ? value.agentPrefix
        : "pipeline-",
    worktrees: value.worktrees === true,
    goalEnabled: value.goalEnabled !== false,
    goalModel: value.goalModel as PipelineOptions["goalModel"],
    goalMaxTurns:
      typeof value.goalMaxTurns === "number" ? value.goalMaxTurns : 200,
    goalTimeoutMs:
      typeof value.goalTimeoutMs === "number"
        ? value.goalTimeoutMs
        : 24 * 60 * 60 * 1000,
    goalNoProgressTurns:
      typeof value.goalNoProgressTurns === "number"
        ? value.goalNoProgressTurns
        : 3,
    swarmHunterModels: Array.isArray(value.swarmHunterModels)
      ? (value.swarmHunterModels as PipelineOptions["swarmHunterModels"])
      : undefined,
    swarmMaxHunters:
      typeof value.swarmMaxHunters === "number" ? value.swarmMaxHunters : 40,
    swarmFilesPerShard:
      typeof value.swarmFilesPerShard === "number" ? value.swarmFilesPerShard : 8,
    swarmConcurrency:
      typeof value.swarmConcurrency === "number" ? value.swarmConcurrency : 12,
    loopEnabled: value.loopEnabled !== false,
    defaultLoopInterval:
      typeof value.defaultLoopInterval === "string" &&
      value.defaultLoopInterval.length > 0
        ? value.defaultLoopInterval
        : "10 minutes",
    loopExpiresDays:
      typeof value.loopExpiresDays === "number"
        ? value.loopExpiresDays
        : 30,
  };
}

export function parseModelRef(value: string | ModelRef): ModelRef {
  if (typeof value !== "string") {
    if (!value.providerID || !value.id) {
      throw new Error(
        "Invalid model object: expected { providerID, id, variant? }",
      );
    }
    return value;
  }

  const hash = value.indexOf("#");
  const ref = hash >= 0 ? value.slice(0, hash) : value;
  const variant = hash >= 0 ? value.slice(hash + 1) : undefined;
  const slash = ref.indexOf("/");

  if (slash <= 0 || slash === ref.length - 1) {
    throw new Error(
      `Invalid model "${value}": expected "provider/model" or "provider/model#variant"`,
    );
  }

  return {
    providerID: ref.slice(0, slash),
    id: ref.slice(slash + 1),
    ...(variant ? { variant } : {}),
  };
}

export function modelKey(model: ModelRef | undefined): string {
  if (!model) return "";
  return `${model.providerID}/${model.id}${model.variant ? `#${model.variant}` : ""}`;
}

export function sameModel(
  a: ModelRef | undefined,
  b: ModelRef | undefined,
): boolean {
  return modelKey(a) === modelKey(b);
}

export function listUsableModels(available: readonly ModelInfo[]): ModelInfo[] {
  return available
    .filter((model) => model.enabled !== false)
    .filter((model) => model.capabilities?.tools !== false)
    .filter((model) => !model.type || model.type === "chat")
    .sort((a, b) => {
      const provider = a.providerID.localeCompare(b.providerID);
      if (provider !== 0) return provider;
      return (a.name ?? a.id).localeCompare(b.name ?? b.id);
    });
}

/**
 * Pick a model that differs from `current`. Prefer another model from the
 * same provider (keeps a self-hosted setup local), then a different provider.
 */
export function pickDifferentModel(
  current: ModelRef | undefined,
  available: readonly ModelInfo[],
): ModelRef | undefined {
  const usable = listUsableModels(available);
  if (usable.length === 0) return undefined;

  const sameProvider = usable.find(
    (model) =>
      model.providerID === current?.providerID && model.id !== current?.id,
  );
  if (sameProvider) {
    return { providerID: sameProvider.providerID, id: sameProvider.id };
  }

  const differentProvider = usable.find(
    (model) => model.providerID !== current?.providerID,
  );
  if (differentProvider) {
    return {
      providerID: differentProvider.providerID,
      id: differentProvider.id,
    };
  }

  return undefined;
}

export function roleTier(role: RoleId, options: PipelineOptions): Tier {
  return options.tiers?.[role] ?? ROLES[role].tier;
}

export function resolveRoleModel(
  role: RoleId,
  options: PipelineOptions,
  parentModel: ModelRef | undefined,
  available: readonly ModelInfo[],
): ModelResolution {
  const explicit = options.models?.[role];
  if (explicit) {
    return { model: parseModelRef(explicit), source: "role" };
  }

  const tier = roleTier(role, options);
  const tierModel = options.tierModels?.[tier];
  if (tierModel) {
    return { model: parseModelRef(tierModel), source: "tier" };
  }

  if (role === "architect") {
    return { model: parentModel, source: parentModel ? "parent" : "none" };
  }

  const different = pickDifferentModel(parentModel, available);
  if (different) {
    return { model: different, source: "different" };
  }

  return {
    model: parentModel,
    source: parentModel ? "parent" : "none",
    warning: parentModel
      ? `No alternative model available for ${role}; it inherits the parent model.`
      : `No model resolved for ${role}.`,
  };
}

/**
 * Enforce the independence rule for reviewer/test roles.
 *
 * `counterpart` is the model of the agent being reviewed (planner or coder).
 * When it is unknown, the caller gets a warning instead of a silent pass.
 */
export function ensureIndependent(
  role: RoleId,
  resolved: ModelRef | undefined,
  counterpart: ModelRef | undefined,
  available: readonly ModelInfo[],
  options: PipelineOptions,
): ModelResolution {
  if (options.enforceIndependence === false) {
    return { model: resolved, source: "role" };
  }

  const requiredAgainst = INDEPENDENT_ROLES[role];
  if (!requiredAgainst) {
    return { model: resolved, source: "role" };
  }

  if (!counterpart) {
    if (requiresCounterpart(role)) {
      throw new Error(
        `Independence for ${role} is required: pass counterpartSessionID or counterpartModel (the ${requiredAgainst} being reviewed).`,
      );
    }
    return {
      model: resolved,
      source: "role",
      warning: `Independence for ${role} could not be checked: no counterpart model was supplied. Pass counterpartSessionID or counterpartModel.`,
    };
  }

  if (!resolved) {
    const different = pickDifferentModel(counterpart, available);
    if (different) {
      return {
        model: different,
        source: "different",
        warning: `${role} had no resolved model; it was assigned ${modelKey(different)} to stay independent of ${requiredAgainst}.`,
      };
    }
  }

  if (!sameModel(resolved, counterpart)) {
    return { model: resolved, source: "role" };
  }

  const different = pickDifferentModel(counterpart, available);
  if (!different) {
    return {
      model: resolved,
      source: "role",
      warning: `${role} resolved to the same model as ${requiredAgainst} (${modelKey(counterpart)}) and no alternative model is available.`,
    };
  }

  return {
    model: different,
    source: "different",
    warning: `${role} was moved from ${modelKey(counterpart)} to ${modelKey(different)} to keep review independent.`,
  };
}
