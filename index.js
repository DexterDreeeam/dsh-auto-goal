/**
 * dsh-auto-goal — auto-goal behaviour for the "auto goal" (目标模式) agent preset.
 *
 * Fully self-contained: it uses no official goal package and its continuation
 * messages carry the plugin's own source kind (`dsh-auto-goal`), so
 *   - the shipped goal-round-driver's pre-step fence (which only inspects
 *     `kind === 'goal'`) never rejects them, and
 *   - dsh-wechat's 极简模式 (workSteps: 'minimal') treats them as automatic and
 *     keeps holding instead of flushing one message per round.
 *
 * Flow:
 *   1. A human message in an auto-goal session becomes the objective.
 *   2. If the model calls `finish_auto_goal` in that first (human) turn, the
 *      plugin stops immediately: that turn's reply is the answer, no extra round.
 *   3. Otherwise, at whole-agent idle one continuation round is queued, up to
 *      MAX_ROUNDS. A finish after any continuation round, or the round cap being
 *      reached, queues ONE final summary round so the last reply is a coherent
 *      summary rather than a fragment of the last tool step.
 */

import crypto from 'node:crypto';

const MAX_ROUNDS = 16;
const PRESET_ID = 'auto-goal';

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

/** Vendored `createUserMessage` from @deepseek-ai/dsh-llm. */
function createUserMessage(input) {
  return deepFreeze(structuredClone({
    ...input,
    id: crypto.randomUUID(),
    role: 'user',
  }));
}

function textOf(blocks) {
  if (!Array.isArray(blocks)) return '';
  const parts = [];
  for (const block of blocks) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n').trim();
}

function continuationPrompt(objective, round) {
  return [
    `<auto_goal_round round="${round}" max="${MAX_ROUNDS}">`,
    objective,
    '</auto_goal_round>',
    '',
    '先判断目标是否已经真正完成：',
    '- 如果已经完成：只调用 finish_auto_goal（必须带 summary），**不要输出任何文字**，'
      + '这样用户收到的仍然是上一轮的完整答案，不会变成一句「已完成」。',
    '- 如果还没完成：继续推进，不要问「是否要继续」。',
    '只有确实需要用户决定某个问题时，才调用 ask_user_question 停下来。',
  ].join('\n');
}

function summaryPrompt(objective, rounds) {
  return [
    `<auto_goal_summary rounds="${rounds}">`,
    objective,
    '</auto_goal_summary>',
    '',
    '这是本次目标的最后一轮。请把前面几轮的全部工作汇总成一份面向用户的最终总结：',
    '1) 做了什么；2) 结果与产出（关键文件、命令、结论）；3) 后续建议或待办。',
    '不要再调用任何工具，不要再问问题，也不要再调用 finish_auto_goal，直接输出总结。',
  ].join('\n');
}

function replayPrompt(answer) {
  return [
    '这是本次目标的最后一轮。',
    '下面标记之间是已经完成的最终答案。请**只**输出标记之间的内容，原样输出：'
      + '不要增删、不要改写，不要加任何前言、说明或标题。',
    '',
    '<<<FINAL_ANSWER',
    answer,
    'FINAL_ANSWER>>>',
  ].join('\n');
}

export const inject = ['agents', 'agentPresets'];

export function apply(ctx) {
  const isAutoGoal = (agent) => {
    try {
      const presets = ctx.agentPresets;
      if (!presets || typeof presets.presetForSession !== 'function') return false;
      return presets.presetForSession(agent.session) === PRESET_ID;
    } catch {
      return false;
    }
  };

  /** agent.id -> state */
  const states = new Map();

  function stateFor(agent) {
    let state = states.get(agent.id);
    if (state === undefined) {
      state = {
        objective: '',
        rounds: 0,
        armed: false,
        driving: false,
        inContinuation: false,
        summaryPending: false,
        lastAnswer: '',
        prevAnswer: '',
        finalAnswer: '',
        ownIds: new Set(),
      };
      states.set(agent.id, state);
    }
    return state;
  }

  function disarm(agent) {
    const state = states.get(agent.id);
    if (state !== undefined) state.armed = false;
  }

  function isRootAgent(agent) {
    return agent?.session?.header?.origin !== 'subagent';
  }

  // ── model tool: finish_auto_goal (the "done" marker) ──
  ctx.inject(['tools'], (toolsCtx) => {
    const tools = toolsCtx.get('tools');
    if (!tools) return;
    const dispose = tools.register({
      name: 'finish_auto_goal',
      description:
        'Confirm that this session\'s objective is complete and stop automatic continuation. Call it in the '
        + 'confirmation round with a non-empty summary; this round\'s own output is discarded because the '
        + 'objective was already complete before it. If the objective is not complete, do NOT call it — keep '
        + 'working in this round. Afterwards the plugin adds one final answer round: a verbatim replay of the '
        + 'previous round\'s answer when only one round did work, or a summary of them when several did.',
      parameters: {
        type: 'object',
        properties: {
          summary: { type: 'string', description: 'One-line summary of what was completed; required.' },
        },
        required: ['summary'],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { ok: { type: 'boolean' }, error: { type: 'string' } },
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute(args, exec) {
        const agent = exec.agent;
        if (!agent) return { ok: false, error: 'no calling agent' };
        if (!isAutoGoal(agent)) return { ok: false, error: 'auto-goal mode is off for this session' };
        const state = stateFor(agent);
        if (!state.armed) return { ok: false, error: 'no active auto-goal' };
        const summary = typeof args?.summary === 'string' ? args.summary.trim() : '';
        if (summary === '') return { ok: false, error: 'summary is required to finish' };
        if (!(state.rounds === 0 || state.inContinuation)) {
          return { ok: false, error: 'finish_auto_goal is only allowed during an auto-goal turn' };
        }
        state.armed = false;
        // Calling the completion tool means the objective was already achieved
        // BEFORE this reply, so this round's own output is discarded. The final
        // answer is the previous work round's answer: replayed verbatim when only
        // one round did work, summarized when several did.
        state.finalAnswer = state.prevAnswer || state.lastAnswer;
        state.summaryPending = true;
        return { ok: true };
      },
    });
    return () => { if (typeof dispose === 'function') dispose(); };
  });

  // ── track live agents ──
  for (const agent of ctx.agents.list()) stateFor(agent);
  ctx.on('agent/created', ({ agent }) => { stateFor(agent); });
  ctx.on('agent/disposed', ({ agent }) => { states.delete(agent.id); });
  ctx.on('agent/error', ({ agent }) => { disarm(agent); });

  // ── session events: objective capture + anti-loop guard ──
  ctx.on('session/event', (session, event) => {
    // A blocked continuation must not be retried forever.
    if (event.type === 'turn/end' && event.data && event.data.reason && event.data.reason.kind === 'blocked') {
      const blockedAgent = ctx.agents.get(session.id);
      const blockedState = blockedAgent === undefined ? undefined : states.get(blockedAgent.id);
      if (blockedState !== undefined) { blockedState.armed = false; blockedState.summaryPending = false; }
      return;
    }
    if (event.type === 'assistant/message') {
      const agent = ctx.agents.get(session.id);
      if (agent && agent.session === session) {
        const text = textOf(event.data && event.data.message && event.data.message.content);
        if (text !== '') stateFor(agent).lastAnswer = text;
      }
      return;
    }
    if (event.type !== 'user/message') return;
    const agent = ctx.agents.get(session.id);
    if (!agent || agent.session !== session) return;
    if (!isRootAgent(agent) || !isAutoGoal(agent)) return;
    const state = stateFor(agent);
    const data = event.data;
    if (state.ownIds.has(data.id)) { state.ownIds.delete(data.id); return; }
    if (!data.source || data.source.kind !== 'user') return;
    const text = textOf(data.content);
    if (text === '') return;
    state.objective = text;
    state.rounds = 0;
    state.armed = true;
    state.inContinuation = false;
    state.summaryPending = false;
  });

  // ── whole-agent idle: summary round first, then normal continuation ──
  ctx.on('agent/status', ({ agent, status }) => {
    if (status !== 'idle') return;
    const state = stateFor(agent);
    state.inContinuation = false;
    if (!isRootAgent(agent) || !isAutoGoal(agent)) return;
    if (state.driving) return;
    if (state.summaryPending) {
      state.summaryPending = false;
      void drive(agent, state, true);
      return;
    }
    if (!state.armed) return;
    if (state.rounds >= MAX_ROUNDS) {
      state.armed = false;
      state.summaryPending = true;
      void drive(agent, state, true);
      return;
    }
    void drive(agent, state, false);
  });

  async function drive(agent, state, summary) {
    state.driving = true;
    try {
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (ctx.agents.get(agent.id) !== agent) return;
      if (agent.status !== 'idle') return;
      if (!isRootAgent(agent) || !isAutoGoal(agent)) return;
      if (!summary) {
        if (!state.armed) return;
        if (state.rounds >= MAX_ROUNDS) { state.armed = false; return; }
        // Snapshot the answer of the round that just finished, so a later
        // confirmation discards its own round and keeps this answer.
        if (state.lastAnswer !== '') state.prevAnswer = state.lastAnswer;
        state.rounds += 1;
        state.inContinuation = true;
      }
      const text = summary
        ? (state.rounds <= 1 ? replayPrompt(state.finalAnswer) : summaryPrompt(state.objective, state.rounds))
        : continuationPrompt(state.objective, state.rounds);
      // Own namespace: NOT `user` (dsh-wechat keeps holding) and NOT `goal`
      // (the shipped driver's fence never inspects it).
      const message = createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: 'dsh-auto-goal' },
      });
      state.ownIds.add(message.id);
      try {
        const queue = () => { agent.followup(message); };
        if (typeof ctx.agents.withoutInitiator === 'function') ctx.agents.withoutInitiator(queue);
        else queue();
      } catch (error) {
        state.ownIds.delete(message.id);
        state.inContinuation = false;
        state.rounds -= summary ? 0 : 1;
        state.armed = false;
        state.summaryPending = false;
        console.error('[dsh-auto-goal] could not queue round: ' + String(error));
      }
    } finally {
      state.driving = false;
    }
  }
}
