# opencode-multi-agent

Native OpenCode plugin for the fixed multi-agent hierarchy in
[`multi-agent-pipeline`](../../skills/agent-orchestration/multi-agent-pipeline/SKILL.md).

It registers the pipeline roles as OpenCode agents, adds `pipeline`, `goal`,
and `loop` tool namespaces, and adds `/pipeline`, `/goal`, and `/loop`
commands. The orchestrator stays the only agent the human talks to; workers
run in child sessions with their own model.

## Hierarchy

```
Human
  └── pipeline-architect          strong model, primary agent
        ├── pipeline-planner      strong model, read-only
        │     └── pipeline-researcher
        ├── pipeline-plan-reviewer      different model than the planner
        ├── pipeline-coder              mid model, writes code
        ├── pipeline-coder-reviewer     different model than the coder
        ├── pipeline-test-agent         different model than the coder where available
        └── pipeline-integrator         read-only verification
```

The role definitions live in [`roles.ts`](./roles.ts). Model resolution lives
in [`models.ts`](./models.ts). Worker dispatch and collection live in
[`pipeline.ts`](./pipeline.ts).

Only the architect can call the `pipeline_*` tools. The architect has
`subagent` denied so it cannot bypass model resolution, workers have the
`pipeline_*` tools denied, and every worker except the planner has `subagent`
denied too, so the hierarchy cannot be bypassed from inside a worker.

## Install

### Local plugin directory

Copy this directory into the OpenCode plugin directory:

```bash
mkdir -p ~/.config/opencode/plugins/opencode-multi-agent
cp -R plugins/opencode-multi-agent/. ~/.config/opencode/plugins/opencode-multi-agent/
```

OpenCode discovers immediate plugin package directories under
`~/.config/opencode/plugins/` automatically. Restart OpenCode or run
`opencode service restart` after copying.

### Configured path

Alternatively, add the directory to `opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["./plugins/opencode-multi-agent"]
}
```

Relative paths resolve from the config file that contains the entry.

### Project-local

For one repository only, put it under `.opencode/plugins/`:

```bash
mkdir -p .opencode/plugins/opencode-multi-agent
cp -R /path/to/flozi-skills/plugins/opencode-multi-agent/. .opencode/plugins/opencode-multi-agent/
```

## Configure

Pass options with the object form:

```jsonc
{
  "plugins": [
    {
      "package": "./plugins/opencode-multi-agent",
      "options": {
        "models": {
          "architect": "plai/glm-selfhosted",
          "planner": "plai/glm-selfhosted",
          "plan-reviewer": "plai/deepseek-selfhosted",
          "coder": "plai/qwen-flash-next-fp4-selfhosted",
          "coder-reviewer": "plai/deepseek-selfhosted",
          "test-agent": "plai/gemma4-31b-selfhosted",
          "researcher": "plai/gemma4-e4b-selfhosted",
          "integrator": "plai/deepseek-selfhosted"
        },
        "tierModels": {
          "strong": "plai/glm-selfhosted",
          "mid": "plai/qwen-flash-next-fp4-selfhosted",
          "small": "plai/gemma4-e4b-selfhosted"
        },
        "enforceIndependence": true,
        "defaultTimeoutMs": 600000,
        "maxParallel": 4,
        "worktrees": false
      }
    }
  ]
}
```

| Option | Default | Meaning |
|---|---|---|
| `models` | `{}` | Explicit role → model mapping. Highest priority. |
| `tierModels` | `{}` | Tier → model mapping, used when a role has no explicit model. |
| `tiers` | role defaults | Override a role's tier (`strong`, `mid`, `small`). |
| `enforceIndependence` | `true` | Force reviewers onto a different model than their counterpart. |
| `defaultTimeoutMs` | `600000` | Worker timeout in milliseconds. |
| `maxParallel` | `4` | Maximum workers started at once by `pipeline_parallel`. |
| `registerAgents` | `true` | Register the `pipeline-*` agents. |
| `registerCommands` | `true` | Register `/pipeline`, `/pipeline-status`, `/goal`, and `/loop`. |
| `agentPrefix` | `"pipeline-"` | Prefix for the registered agent IDs. |
| `worktrees` | `false` | Create a git worktree per writer worker. |
| `goalEnabled` | `true` | Register `/goal` and the idle evaluator. |
| `goalModel` | auto | Model for the goal evaluator. Defaults to a small/fast model, then the session model. |
| `goalMaxTurns` | `200` | Evaluated turns before a goal pauses (`0` = unlimited). |
| `goalTimeoutMs` | `86400000` | Wall-clock limit before a goal pauses (24 hours; `0` = unlimited). |
| `goalNoProgressTurns` | `3` | Consecutive turns without tool use before a goal pauses (`0` = disabled). |
| `loopEnabled` | `true` | Register `/loop`. |
| `defaultLoopInterval` | `"10 minutes"` | Interval used when `/loop` gets no interval. |
| `loopExpiresDays` | `30` | Days before a loop automation expires. |

Model strings use `provider/model` or `provider/model#variant`.

### Model resolution order

1. `models[role]`
2. `tierModels[tier]`
3. The parent session model for the architect
4. A different model from the parent for every other role

When `enforceIndependence` is on, `plan-reviewer` and `coder-reviewer` must be
given a `counterpartSessionID` or `counterpartModel`. If the resolved model
matches the counterpart, the plugin moves the reviewer to another model and
reports the change in the result warnings. `test-agent` is best-effort: it is
moved when possible, but a missing alternative is a warning, not an error.

The automatic pick only knows the models the provider lists. If a provider
lists a model but rejects it at request time, the worker fails with the
provider error and a hint; pass an explicit `model` or configure `models` to
pin a working model.

Use `pipeline_models` to see the resolved mapping before dispatching.

## Usage

Start a run with the architect:

```
/pipeline Add rate limiting to the public API and prove it with tests.
```

The command switches the session to `pipeline-architect` and sends the
objective. The architect plans, dispatches workers, and reports back.

Inspect workers:

```
/pipeline-status
```

Or ask the architect to use the tools directly.

## Bug-hunt swarm

`/bughunt [paths]` runs the protocol in
[`bug-hunt-swarm`](../../skills/agent-orchestration/bug-hunt-swarm/SKILL.md):
sharded read-only hunters, then independent verification, then fixes for
confirmed findings only.

| Tool | Does |
|---|---|
| `swarm_hunt` | Shards the repo, runs hunters (shard x lens) in waves, checks every code quote against the real file, merges duplicates, stores the ledger. |
| `swarm_verify` | One reproducer (own worktree, must return command and output) plus N refuters (must cite verifiable counter-evidence) per finding, on a different model than the hunter. |
| `swarm_status` | Shows the ledger; `briefs` returns fix briefs; `markFixed` records a fix with evidence. |

What keeps it honest is code, not prompting: hallucinated anchors are discarded
before any verifier runs, a reproduction without output counts for nothing, a
refutation without a verifiable quote counts for nothing, and the final status
comes from a fixed quorum rule (`swarm.ts`, unit-tested with `npm test`).
Skipped shards and failed hunters are listed in the report.

Options: `swarmHunterModels` (rotated across hunters), `swarmMaxHunters`
(40), `swarmFilesPerShard` (8), `swarmConcurrency` (12). Give `hunter`,
`reproducer` and `refuter` different models in `models`; with a single model
the plugin warns that independence could not be enforced. Reproducers run in
git worktrees, which start at HEAD, so commit what you want hunted.

## Goals

`/goal` sets a completion condition and keeps the current session working
until a separate evaluator model confirms it. The evaluator runs after each
turn, sees the transcript, and returns `met`, `not_met`, or `impossible`. On
`not_met` the plugin sends the reason back as the next instruction; on `met`
or `impossible` it clears the goal and posts the verdict.

```text
/goal all tests in test/auth pass and the lint step is clean
/goal
/goal resume
/goal clear
```

Write the condition so the transcript can prove it: name the command, the
expected result, and any constraint that must not change. The evaluator does
not run tools itself.

A goal pauses when it reaches `goalMaxTurns`, `goalTimeoutMs`, or
`goalNoProgressTurns` consecutive turns without tool use. Sending the next
message or running `/goal resume` reactivates it. The goal is stored per
session, so it survives context compaction and a restart.

## Loops

`/loop` re-prompts the current session on an interval. On OpenCode 2.4+ it
creates an OpenCode automation, which is durable and expires after
`loopExpiresDays`. On OpenCode 2.3.x, whose plugin context does not expose the
automation service, it falls back to an in-process timer persisted in plugin
storage and re-armed when the plugin loads.

```text
/loop 5m check the deploy and report the status
/loop 2h /pipeline re-run the failing integration suite
/loop list
/loop stop 1
/loop clear
```

The interval can lead the prompt (`5m`, `30m`, `2h`, `1d`) or use
`every 2 hours`. With no interval, `defaultLoopInterval` is used. With no
prompt, the built-in maintenance prompt continues unfinished work, tends the
current branch's PR, and runs cleanup passes when nothing else is pending.

Loops are session-scoped: they fire while the session exists and the OpenCode
server is running. They do not catch up missed runs.

## Tools

Pipeline tools are in the `pipeline` namespace and are also exposed as
`pipeline_*` inside Code Mode. Autonomy tools use the `goal` and `loop`
namespaces (`goal_set`, `loop_create`, and so on).

### `pipeline_dispatch`

Dispatch one role with a self-contained brief.

```json
{
  "role": "researcher",
  "brief": "Find every place the API rate limit is configured. Return file:line anchors and the current values.",
  "wait": true
}
```

Returns the worker's status, session ID, model, warnings, and final text.
With `wait: false`, returns immediately and leaves the worker running; use
`pipeline_collect` to wait for it. Pass `runID` and `objective` to group
several dispatches into one run; the first objective wins.

### `pipeline_parallel`

Start a wave of workers with bounded concurrency and wait for all of them.

```json
{
  "tasks": [
    { "role": "researcher", "brief": "Map the auth middleware." },
    { "role": "researcher", "brief": "Map the rate-limit storage layer." }
  ]
}
```

### `pipeline_collect`

Wait for a worker started with `wait: false`.

```json
{ "sessionID": "ses_..." }
```

### `pipeline_status`

List workers for the current session or a run.

```json
{ "runID": "optional-run-id" }
```

### `pipeline_review`

Review a plan or a code diff with the matching reviewer. Requires the
counterpart session or model so independence can be enforced.

```json
{
  "target": "code",
  "brief": "Diff and acceptance criteria...",
  "counterpartSessionID": "ses_..."
}
```

### `pipeline_models`

Show the resolved role → model mapping and the usable models available to the
session.

### `goal_set`, `goal_status`, `goal_clear`

Set, inspect, or clear the session goal. `goal_set` takes a `condition`; the
idle evaluator takes over after the current turn.

### `loop_create`, `loop_list`, `loop_cancel`, `loop_clear`

Create, list, cancel, or clear recurring prompts. `loop_create` takes an
optional `interval` and `prompt`; `loop_cancel` takes an automation ID, list
number, or name/prompt substring.

## Commands

| Command | Purpose |
|---|---|
| `/pipeline <objective>` | Switch to the architect and start a run. |
| `/pipeline-status` | Show the workers for the current session. |
| `/goal <condition>` | Set a completion condition and keep working until it is met. |
| `/goal` | Show the current goal. |
| `/goal resume` | Reactivate a paused goal. |
| `/goal clear` | Clear the goal. |
| `/loop <interval> <prompt>` | Run a prompt on a recurring interval. |
| `/loop list` | List the loops for this session. |
| `/loop stop <id>` | Cancel one loop. |
| `/loop clear` | Cancel every loop for this session. |

## Worktrees

Set `worktrees: true` globally or pass `worktree: true` on a dispatch to run a
writer in its own git worktree. The worker's result includes the worktree path.
If worktree creation fails, the worker runs in the parent directory and the
result carries a warning.

## Development

```bash
cd plugins/opencode-multi-agent
npm install
npx tsc --noEmit -p tsconfig.json
```

The plugin imports `@opencode/plugin` from the host at runtime. `node_modules`
is only needed for type checking and is ignored by git.

## Limitations

- The planner may spawn researchers with the built-in `subagent` tool. That
  path does not go through `pipeline_dispatch`, so it has no structured
  verdict; researchers have no independence requirement, so this is safe.
- The architect's "never implement code yourself" rule is a system-prompt
  rule, not a hard permission. The architect keeps `edit` and `shell` so it
  can verify work and maintain the plan.
- Model tiers are labels, not capability measurements. Configure `models` or
  `tierModels` for your provider; the defaults only guarantee "different from
  the parent" where an alternative exists.
- The goal evaluator judges only what the transcript shows. It does not run
  commands or read files, so a condition that cannot be demonstrated in the
  conversation will not be judged met.
- Goal evaluation uses `ctx.experimental.generate.text`; if the configured
  evaluator model rejects the request, the plugin falls back to the session
  model once, then pauses the goal with the error.
- Loops need the OpenCode server to be running; they do not fire while
  OpenCode is closed. On 2.4+ they use OpenCode automations. On 2.3.x they use
  an in-process timer that is re-armed when the plugin loads, so a loop
  survives a restart but does not catch up missed runs.
