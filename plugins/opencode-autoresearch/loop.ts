/**
 * The autoresearch loop's lifecycle, as one pure state machine.
 *
 * Ported from pi-autoresearch (MIT, David Cortes / Tobi Lutke), adapted for
 * OpenCode. OpenCode has no `agent_before_settle` boundary, so the loop
 * continues from the `experimental.idle` hook: an experiment that was logged
 * during the turn is the only thing that earns another iteration.
 *
 *   event ──▶ step(state, event) ──▶ new state
 *     ▲              │
 *     │              ▼ effects
 *     └───────── perform(effect)      (index.ts: the only place I/O happens)
 *
 * `step` decides everything and does nothing: no clock, no file system, no
 * OpenCode. What it needs arrives in the `Event`; what it wants done leaves as
 * an `Effect`. The same state and event always give the same answer.
 */

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

export type Phase = "off" | "paused" | "on";

export interface State {
  readonly phase: Phase;
  /** A session log or playbook has been seen on disk. */
  readonly filesSeen: boolean;
  /** Experiments logged since the last compaction. */
  readonly sinceCompaction: number;
  /** Continuations requested since the user last started the loop. */
  readonly resumes: number;
  /** An experiment was logged since the last continuation. */
  readonly logged: boolean;
}

export function init(): State {
  return {
    phase: "off",
    filesSeen: false,
    sinceCompaction: 0,
    resumes: 0,
    logged: false,
  };
}

export function isOn(state: State): boolean {
  return state.phase === "on";
}

// ---------------------------------------------------------------------------
// Event
// ---------------------------------------------------------------------------

export type Mode = "on" | "paused" | "off";

export type Event =
  | { readonly type: "session_restored"; readonly mode: Mode; readonly files: boolean }
  | { readonly type: "files_observed"; readonly present: boolean; readonly mode: Mode }
  | { readonly type: "experiment_initialized"; readonly reinit: boolean }
  | {
      readonly type: "experiment_logged";
      readonly limitReached: boolean;
      readonly playbook: boolean;
    }
  | {
      readonly type: "idle";
      readonly failureStreak: number;
      readonly compactEvery: number | null;
      readonly contextOverLimit: boolean;
      readonly playbook: boolean;
    }
  | {
      readonly type: "start_requested";
      readonly resume: boolean;
      readonly resumable: boolean;
      readonly playbook: boolean;
      readonly goal: string;
    }
  | { readonly type: "pause_requested"; readonly busy: boolean }
  | { readonly type: "off_requested"; readonly busy: boolean; readonly playbook: boolean }
  | { readonly type: "clear_requested"; readonly busy: boolean; readonly playbook: boolean }
  | {
      readonly type: "finalize_requested";
      readonly busy: boolean;
      readonly logged: boolean;
      readonly playbook: boolean;
    };

// ---------------------------------------------------------------------------
// Effect
// ---------------------------------------------------------------------------

export type Notice =
  | "paused"
  | "off"
  | "finalized"
  | "loading_finalize"
  | "nothing_to_finalize"
  | "nothing_to_resume"
  | "already_active"
  | "started_with_playbook"
  | "started_with_create_skill"
  | "create_skill_started"
  | "recovered";

export type Effect =
  | { readonly type: "abort" }
  | { readonly type: "record"; readonly mode: Mode }
  | { readonly type: "notify"; readonly message: Notice }
  | {
      readonly type: "notify_stopped";
      readonly limit: "resumes" | "failures";
      readonly count: number;
    }
  | { readonly type: "continue"; readonly turn: number; readonly compact: boolean }
  | { readonly type: "kickoff"; readonly playbook: boolean; readonly goal: string }
  | { readonly type: "announce_iteration" }
  | { readonly type: "clear_log"; readonly paused: boolean }
  | { readonly type: "load_finalize_skill" };

export type Transition = readonly [State, readonly Effect[]];

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

export interface Limits {
  readonly resumes: number;
  readonly failureStreak: number;
}

export const LIMITS: Limits = { resumes: 200, failureStreak: 20 };

export type StopCause = {
  readonly limit: "resumes" | "failures";
  readonly count: number;
};

export function stopCause(
  limits: Limits,
  resumes: number,
  failureStreak: number,
): StopCause | null {
  if (limits.resumes > 0 && resumes >= limits.resumes)
    return { limit: "resumes", count: limits.resumes };
  if (limits.failureStreak > 0 && failureStreak > limits.failureStreak)
    return { limit: "failures", count: failureStreak };
  return null;
}

export function stopCauseText(cause: StopCause): string {
  return cause.limit === "resumes"
    ? `Autoresearch stopped after ${cause.count} continuations. Run /autoresearch resume to continue.`
    : `Autoresearch stopped after ${cause.count} consecutive failed experiments. Inspect .auto/log.jsonl, then run /autoresearch resume.`;
}

// ---------------------------------------------------------------------------
// step
// ---------------------------------------------------------------------------

const NONE: readonly Effect[] = [];
const ABORT: Effect = { type: "abort" };

const off = (state: State): State => ({
  ...state,
  phase: "off",
  logged: false,
});

const paused = (state: State, sinceCompaction: number): State => ({
  ...state,
  phase: "paused",
  sinceCompaction,
  logged: false,
});

const turnedOn = (state: State): State => ({
  phase: "on",
  filesSeen: state.filesSeen,
  sinceCompaction: state.phase === "off" ? 0 : state.sinceCompaction,
  resumes: 0,
  logged: false,
});

const record = (mode: Mode): Effect => ({ type: "record", mode });
const notify = (message: Notice): Effect => ({ type: "notify", message });
const stopped = (cause: StopCause): Effect => ({ type: "notify_stopped", ...cause });
const stay = (state: State): Transition => [state, NONE];

export const step = stepWithin(LIMITS);

export function stepWithin(
  limits: Limits,
): (state: State, event: Event) => Transition {
  const causeToStop = (resumes: number, failureStreak: number) =>
    stopCause(limits, resumes, failureStreak);

  return function step(state, event) {
    switch (event.type) {
      case "session_restored":
        return restored(event.mode, event.files);
      case "files_observed":
        return filesObserved(state, event.present, event.mode);
      case "experiment_initialized":
        return initialized(state, event.reinit);
      case "experiment_logged":
        return isOn(state)
          ? logged(state, event.limitReached, event.playbook)
          : stay(state);
      case "idle":
        return isOn(state) ? idled(state, event) : stay(state);
      case "start_requested":
        return startRequested(state, event);
      case "pause_requested":
        return pauseRequested(state, event.busy, [notify("paused")]);
      case "off_requested":
        return event.playbook
          ? pauseRequested(state, event.busy, [notify("paused")])
          : stopRequested(state, event.busy, [notify("off")]);
      case "clear_requested":
        return event.playbook
          ? pauseRequested(state, event.busy, [{ type: "clear_log", paused: true }])
          : stopRequested(state, event.busy, [{ type: "clear_log", paused: false }]);
      case "finalize_requested":
        return finalizeRequested(state, event.busy, event.logged, event.playbook);
    }
  };

  function abortIf(busy: boolean): readonly Effect[] {
    return busy ? [ABORT] : NONE;
  }

  // --- the session -------------------------------------------------------

  function restored(mode: Mode, files: boolean): Transition {
    const seen: State = { ...init(), filesSeen: files };
    if (mode === "on") return stay(turnedOn(seen));
    if (mode === "paused") return stay(paused(seen, 0));
    return stay(off(seen));
  }

  function filesObserved(state: State, present: boolean, mode: Mode): Transition {
    if (!present) {
      if (!state.filesSeen) return stay(state);
      return [off({ ...state, filesSeen: false }), NONE];
    }
    const seen: State = { ...state, filesSeen: true };
    if (state.phase !== "off" || mode === "off") return stay(seen);
    if (mode === "paused") return stay(paused(seen, 0));
    return [turnedOn(seen), [record("on"), notify("recovered")]];
  }

  // --- the tools ---------------------------------------------------------

  function initialized(state: State, reinit: boolean): Transition {
    const on = isOn(state) ? state : turnedOn(state);
    return [
      reinit ? { ...on, sinceCompaction: 0 } : on,
      isOn(state) ? [record("on")] : [record("on"), { type: "announce_iteration" }],
    ];
  }

  function logged(state: State, limitReached: boolean, playbook: boolean): Transition {
    if (limitReached) {
      return playbook
        ? [paused(state, 0), [record("paused"), ABORT]]
        : [off(state), [record("off"), ABORT]];
    }
    return [
      {
        ...state,
        logged: true,
        sinceCompaction: state.sinceCompaction + 1,
      },
      [{ type: "announce_iteration" }],
    ];
  }

  // --- the idle boundary -------------------------------------------------

  function idled(
    state: State,
    event: Extract<Event, { type: "idle" }>,
  ): Transition {
    // A turn that only chatted never continues itself.
    if (!state.logged) return stay(state);

    const cause = causeToStop(state.resumes, event.failureStreak);
    if (cause) {
      return event.playbook
        ? [paused(state, state.sinceCompaction), [record("paused"), stopped(cause)]]
        : [off(state), [record("off"), stopped(cause)]];
    }

    const dueByCount =
      event.compactEvery !== null && state.sinceCompaction >= event.compactEvery;
    const dueByTokens = event.contextOverLimit && state.sinceCompaction > 0;
    const compact = dueByCount || dueByTokens;
    const turn = state.resumes + 1;
    return [
      {
        ...state,
        resumes: turn,
        logged: false,
        sinceCompaction: compact ? 0 : state.sinceCompaction,
      },
      [{ type: "continue", turn, compact }],
    ];
  }

  // --- the user ----------------------------------------------------------

  function startRequested(
    state: State,
    event: Extract<Event, { type: "start_requested" }>,
  ): Transition {
    if (event.resume && !event.resumable)
      return [state, [notify("nothing_to_resume")]];
    if (isOn(state)) {
      if (event.resume || event.goal.trim().length === 0) {
        return [state, [notify("already_active")]];
      }
      return [
        turnedOn(state),
        [
          record("on"),
          notify(
            event.playbook ? "started_with_playbook" : "started_with_create_skill",
          ),
          { type: "kickoff", playbook: event.playbook, goal: event.goal },
        ],
      ];
    }
    return [
      turnedOn(state),
      [
        record("on"),
        notify(
          event.playbook ? "started_with_playbook" : "started_with_create_skill",
        ),
        { type: "kickoff", playbook: event.playbook, goal: event.goal },
      ],
    ];
  }

  function pauseRequested(
    state: State,
    busy: boolean,
    then: readonly Effect[],
  ): Transition {
    return [paused(state, 0), [record("paused"), ...abortIf(busy), ...then]];
  }

  function stopRequested(
    state: State,
    busy: boolean,
    then: readonly Effect[],
  ): Transition {
    return [off(state), [record("off"), ...abortIf(busy), ...then]];
  }

  function finalizeRequested(
    state: State,
    busy: boolean,
    hasLoggedRun: boolean,
    playbook: boolean,
  ): Transition {
    const stopAndSettle = (): Transition =>
      stopRequested(state, busy, [notify("finalized")]);
    if (!hasLoggedRun)
      return playbook ? stopAndSettle() : [state, [notify("nothing_to_finalize")]];
    const [next, effects] =
      isOn(state) || state.phase === "paused" ? stopAndSettle() : stay(state);
    return [
      next,
      [...effects, notify("loading_finalize"), { type: "load_finalize_skill" }],
    ];
  }
}
