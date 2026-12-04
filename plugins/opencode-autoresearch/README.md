# opencode-autoresearch

An autonomous experiment loop for OpenCode, ported from
[pi-autoresearch](https://github.com/davebcn87/pi-autoresearch) (MIT, David
Cortes / Tobi Lutke).

Try ideas, keep what improves your metric(s) (or advances the Pareto frontier),
learn from what doesn't, and never stop. Every attempt is measured, logged,
committed on a win, and reverted on a loss so the next run starts clean.

## Install

Copy this directory to `~/.config/opencode/plugins/opencode-autoresearch/`, or
add it to `plugins` in `opencode.json(c)`:

```jsonc
{
  "plugins": ["./plugins/opencode-autoresearch"]
}
```

The plugin requires `@opencode/plugin >= 2.4.0`.

## Usage

```
/autoresearch <goal>          start a session and enter the loop
/autoresearch create <goal>   start with the autoresearch-create skill
/autoresearch pause           pause the loop
/autoresearch resume          resume a paused loop
/autoresearch status          show the session, metric, and run counts
/autoresearch config          show .auto/config.json and its fields
/autoresearch export          explain where the durable log lives
/autoresearch finalize        stop and turn kept experiments into branches
/autoresearch clear           delete the session log
/autoresearch help            show help
```

The agent gets two tools:

- **`experiment_init`** — configure a single metric (`name`, `metric_name`,
  `metric_unit`, `direction`) or 2+ co-equal Pareto `objectives`. Writes
  `.auto/log.jsonl`, excludes `.auto/` from git, and starts the loop.
- **`experiment_run`** — run `.auto/measure.sh` (or a command) plus
  `.auto/checks.sh`, parse `METRIC`/`TIMING`, log the result, commit on `keep`,
  and revert to the last kept code on `discard`/`crash`/`checks_failed`.

## Session files

Everything lives under `.auto/`, which is added to `.git/info/exclude` so code
branches stay pure:

| File | Purpose |
|------|---------|
| `.auto/prompt.md` | Experiment prompt / playbook |
| `.auto/measure.sh` | Benchmark script — emits `METRIC name=value` |
| `.auto/log.jsonl` | Durable experiment log |
| `.auto/ideas.md` | Ideas backlog and dead-end notes (optional) |
| `.auto/checks.sh` | Correctness checks (optional) |
| `.auto/config.json` | Session config (optional) |
| `.auto/hooks/{before,after}.sh` | Lifecycle hooks (optional) |

Legacy flat `autoresearch.*` files are still read when no `.auto/` layout
exists.

## How the loop continues

OpenCode has no `agent_before_settle` boundary, so the loop continues from the
`experimental.idle` hook. An experiment that was logged during the turn is the
only thing that earns another iteration: a turn that only chats never continues
itself. The loop pauses on Esc, on a failed run, or when the resume/failure
limits are reached, and resumes when the user sends a message or runs
`/autoresearch resume`.

Compaction is deterministic: while the loop is active, the `compaction` hook
replaces the default LLM summary with a synthesized view of `.auto/log.jsonl`,
`.auto/prompt.md`, and `.auto/ideas.md`.

## Config

`.auto/config.json` supports:

- `maxIterations` — maximum experiments before auto-stopping.
- `maxContinuations` — maximum idle continuations (default 200; `0` or `null` = unlimited).
- `experimentTimeGoalSeconds` — target wall time per experiment (default 300).
- `compactEvery` — deterministic compaction every N runs.
- `compactAtPercent` / `compactAtTokens` — context ceilings (read, but
  OpenCode does not expose live context usage to plugins, so only
  `compactEvery` triggers automatic compaction).
- `workingDir` — override the working directory for session files.
- `selectionStrategy` — `geomean` or `pareto`.
- `objectiveWeights` / `objectiveDirections` — per-objective overrides.
- `maxRegressionPercent` — reject keeps that regress an objective past this %.

## Skills

The plugin registers three skills from `skills/`:

- `autoresearch-create` — set up and run a session.
- `autoresearch-finalize` — turn kept experiments into reviewable branches.
- `autoresearch-hooks` — author pre/post-iteration hooks.

## Attribution

Ported from [pi-autoresearch](https://github.com/davebcn87/pi-autoresearch),
MIT licensed. The pure modules (`loop.ts`, `attempts.ts`, `pareto.ts`,
`jsonl.ts`, `projection.ts`, `compaction.ts`, `timing.ts`, `hooks.ts`,
`paths.ts`, `tips.ts`, `commands.ts`) are adapted from that project; the
OpenCode wiring, tools, and command lifecycle are new.
