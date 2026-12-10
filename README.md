# dsh-auto-goal

Adds a fifth run mode — **auto goal** (中文：目标模式) — to DeepSeek Harness,
based on the shipped `standard` preset.

When a session uses this mode, every human message becomes an objective the agent
drives to completion. Between attempts it asks the model to **confirm** whether the
objective is already done, continues for up to **16** rounds, and then sends the
user exactly one final answer.

## How to use

Select **目标模式 (auto goal)** in a session's mode picker. Only sessions on that
mode are affected: the plugin is a top-level row that reads the session's recorded
preset through `ctx.agentPresets.presetForSession` and stays inert for
`standard` / `ptc` / `minimal` / `cordis`.

## Round flow

```
round 1 (human turn)   normal work -> answer A1
        |
round 2..              confirmation round:
                         done    -> call finish_auto_goal (this round's answer is discarded)
                         not done-> keep working
        |
finish_auto_goal       plugin queues one FINAL answer round:
                         one work round  -> replay round: A1 is inlined in the prompt and
                                            echoed verbatim, so the user gets A1 exactly
                         several rounds  -> summary round: one consolidated summary
        |
                       the last assistant text is what chat clients deliver
```

Calling `finish_auto_goal` means the objective was already complete **before** that
reply, so that round's own output is discarded.

### Questions are answered, not executed

The continuation prompt asks **the model** to judge what the user asked for; the plugin does no
keyword matching, so a message that both asks something and requests work is still handled by the
model:

- a question is answered, never turned into edits — the model calls `finish_auto_goal` as soon as
  the answer is complete, and the final round delivers the answer itself;
- an action request keeps the loop going;
- a mixed message finishes the work first, then answers the question.

The round cap (`MAX_ROUNDS = 16`) also ends the loop through the same summary round.

### Files and images

The final round (replay or summary) also tells the model: when this goal produced images or files
the user should see, push them with `send_wechat` when that tool is available — a local path or a
`127.0.0.1` URL is useless to a chat client. The instruction is conditional, so the plugin stays
usable without any chat bridge installed.

## `finish_auto_goal` — confirmation marker

The tool is **refused** unless called inside an auto-goal turn of an auto-goal
session. It takes no required arguments: the previous content is already the
answer, so the confirmation round only reports that the goal is met (an optional
`summary` note is accepted). A refused call never stops the loop.

## Why it never touches the official goal

The plugin uses its own in-memory state and its own message source kind,
`{ kind: 'dsh-auto-goal' }`, for continuation rounds. That matters:

- the shipped `goal-round-driver` has an `agent/pre-step` fence that only inspects
  `source.kind === 'goal'`, so it never rejects these rounds;
- chat bridges such as `dsh-wechat` treat a non-`user` source as automatic and keep
  **holding** their 极简模式 (minimal) buffer instead of flushing one message per
  round — the user receives a single final answer.

No `dsh-goal`, `goal-round-driver`, `tool-goal` or `command-goal` package is needed,
so the mode still works if they are removed.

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

## Related

- [dsh-sound-on-complete](https://github.com/DexterDreeeam/dsh-sound-on-complete) —
  plays a sound when a session (including every automatic auto-goal round) fully
  settles, and nothing is waiting for you.

## Notes

- `MAX_ROUNDS` is defined at the top of `index.js` (currently `16`).
- A blocked continuation (for example a stale prompt) disarms the loop instead of
  retrying, so a failure cannot spin into a message flood.
- A `link:` (local directory) install is not hot-replaced by DSH's HMR; editing the
  plugin's code still needs a DSH restart. That limitation belongs to the
  linked-package setup, not to this plugin.
