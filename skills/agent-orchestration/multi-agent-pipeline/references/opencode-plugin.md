# OpenCode plugin mapping

The `opencode-multi-agent` plugin turns this skill's hierarchy into native
OpenCode agents, tools, and commands. The skill body stays tool-neutral; this
file is the OpenCode-specific adapter.

Plugin source: [`plugins/opencode-multi-agent/`](../../../../plugins/opencode-multi-agent/).

## Role mapping

| Skill role | OpenCode agent | Mode | Default tier | Writes? |
|---|---|---|---|---|
| Architect / Orchestrator | `pipeline-architect` | primary | strong | yes (verification and plan) |
| Planner | `pipeline-planner` | subagent | strong | no |
| Researcher | `pipeline-researcher` | subagent | small | no |
| Plan Reviewer | `pipeline-plan-reviewer` | subagent | strong | no |
| Coder | `pipeline-coder` | subagent | mid | yes |
| Coder Reviewer | `pipeline-coder-reviewer` | subagent | mid | no |
| Test Agent | `pipeline-test-agent` | subagent | mid | yes |
| Integration / Verification | `pipeline-integrator` | subagent | mid | no |

The architect is the only primary agent. It has `subagent` denied, so it must
use the `pipeline_*` tools, which enforce model resolution and independence.
Every worker is a subagent with `subagent: *` denied, so workers cannot spawn
their own workers except the planner, which may spawn `pipeline-researcher`.
Workers also have the `pipeline_*` tools denied, so only the architect can
dispatch.

## Tool mapping

| Skill action | OpenCode tool |
|---|---|
| Brief and dispatch one worker | `pipeline_dispatch` |
| Run a research or build wave | `pipeline_parallel` |
| Collect a worker started with `wait: false` | `pipeline_collect` |
| Inspect workers | `pipeline_status` |
| Plan or code review with independence | `pipeline_review` |
| Inspect the role → model mapping | `pipeline_models` |

Pipeline tools live in the `pipeline` namespace and are available inside Code
Mode as `pipeline_dispatch`, `pipeline_parallel`, and so on. Autonomy tools use
the `goal` and `loop` namespaces (`goal_set`, `loop_create`, and so on).

## Session autonomy

The plugin also maps the harness-level autonomy features that Claude Code,
Codex, Hermes, and Pi expose:

| Feature | OpenCode command | OpenCode tools | Mechanism |
|---|---|---|---|
| Keep working until a condition is met | `/goal <condition>` | `goal_set`, `goal_status`, `goal_clear` | Session-scoped goal plus an `experimental.idle` hook that evaluates the transcript with a separate model. |
| Run a prompt on an interval | `/loop <interval> <prompt>` | `loop_create`, `loop_list`, `loop_cancel`, `loop_clear` | OpenCode automation with a `prompt` action targeting the current session. |

`/goal` is not a pipeline role. It is a session wrapper: the architect (or any
other agent) keeps working, and the evaluator decides when the condition is
met. The evaluator returns `met`, `not_met`, or `impossible`; `not_met` is fed
back as the next instruction. A goal pauses on the turn/time/no-progress
limits and resumes on the next message or `/goal resume`.

`/loop` is also session-scoped. It creates an automation, so it survives
restarts and expires after the configured number of days. It does not catch up
missed runs. Use `/loop list` and `/loop stop <id>` to manage it.

Workers have the `goal_*` and `loop_*` tools denied; autonomy belongs to the
human-facing agent, not to a worker.

## Independence enforcement

The skill requires a different model for review. The plugin enforces it:

- `pipeline_review` requires `counterpartSessionID` or `counterpartModel`.
- `pipeline_dispatch` with role `plan-reviewer` or `coder-reviewer` also
  requires a counterpart.
- If the resolved reviewer model equals the counterpart, the plugin picks a
  different model and reports the change in the result warnings.
- `test-agent` is best-effort: it is moved when an alternative exists, but a
  missing alternative is a warning.

The planner's `subagent` path to a researcher does not enforce model
independence; researchers have no independence requirement. Use the
`pipeline` tools for any role that must be independent.

Within OpenCode every role runs on the same harness, so independence is
enforced at the model level. The skill's "different model + harness" rule for
the coder reviewer is satisfied by a different model here; use the
`multi-harness-agents` skill when the review must also cross harnesses.

## Model tiers

The skill's tier rule is encoded as role defaults:

- strong: architect, planner, plan-reviewer
- mid: coder, coder-reviewer, test-agent, integrator
- small: researcher

Configure real models per role or per tier in `opencode.jsonc`:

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
        }
      }
    }
  ]
}
```

Without explicit models, the architect inherits the session model and every
other role gets a different model from the parent when one is available.

## Briefing discipline

The plugin does not rewrite briefs. The architect must still follow the
skill's briefing rules: self-contained context, verified `file:line` anchors,
prescriptive steps, allowed files, acceptance criteria, and the command that
proves the result. The worker system prompts require a verifiable handle in
the response.

## Worktrees

Set `worktrees: true` in the plugin options or `worktree: true` on a dispatch
to run a writer in its own git worktree. The result includes the worktree path.
This maps the skill's "isolate writers" guidance to OpenCode's worktree API.

## Commands

| Command | Purpose |
|---|---|
| `/pipeline <objective>` | Switch to `pipeline-architect` and start a run. |
| `/pipeline-status` | Show the workers for the current session. |
| `/goal <condition>` | Keep working until a separate evaluator confirms the condition. |
| `/goal` | Show the current goal. |
| `/goal resume` | Reactivate a paused goal. |
| `/goal clear` | Clear the goal. |
| `/loop <interval> <prompt>` | Run a prompt on a recurring interval. |
| `/loop list` | List the loops for this session. |
| `/loop stop <id>` | Cancel one loop. |
| `/loop clear` | Cancel every loop for this session. |
