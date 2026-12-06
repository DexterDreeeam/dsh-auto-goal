# dsh-auto-goal

Adds a fifth run mode — **auto goal** (中文：目标模式) — to DeepSeek Harness,
based on the shipped `standard` preset.

When a session uses this mode, every human message becomes an objective the agent
drives to completion across up to **16** automatic continuation rounds instead of
stopping to ask "shall I continue?".

## How to use

Select **目标模式 (auto goal)** in a session's mode picker. Only sessions on that
mode are affected: the plugin is a top-level row that checks the session's
recorded preset (`ctx.agentPresets.presetForSession`) and stays inert for
`standard` / `ptc` / `minimal` / `cordis`.

## How a round works

1. A human message in a top-level session becomes the objective.
2. When the agent goes idle, one continuation turn is queued with
   `agent.followup(...)`, carrying the objective and `round / max` (max 16).
3. The loop stops on `finish_auto_goal`, an `agent/error`, or the round cap.

## `finish_auto_goal` — completion authority

Mirrors `@deepseek-ai/dsh-tool-goal`'s completion authority: the tool is
**refused** unless the call is made inside an automatic turn of an auto-goal
session **and** a non-empty `summary` is supplied. A refused call returns an
error and never stops the loop.

## What is borrowed, and from where

Self-contained; **no runtime dependency** on the goal packages. Upstream is MIT.

| Piece | Origin |
|---|---|
| `createUserMessage` (~15 lines) | Vendored from `@deepseek-ai/dsh-llm`. |
| Idle → `agent.followup` continuation | Simplified from `@deepseek-ai/dsh-goal-round-driver`. |
| `finish_auto_goal` authority check | Modelled on `@deepseek-ai/dsh-tool-goal`. |
| Tool registration | Public `ctx.tools` API. |
| Goal state | Own in-memory state, not the official `goal/change` log. |

## Install

```bash
dsh plugin --profile <profile> add <this-directory>
```

Restart DSH, then pick **目标模式** in a session's mode picker.

## Notes

- `MAX_ROUNDS` is defined at the top of `index.js` (currently `16`).
- A `link:` (local directory) install cannot be hot-replaced by DSH's HMR; editing
  the plugin's code still needs a DSH restart. That limitation belongs to the
  linked-package setup, not to this plugin.
