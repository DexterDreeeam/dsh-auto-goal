/**
 * dsh-auto-goal — auto-goal behaviour for the "auto goal" (目标模式) agent preset.
 *
 * Mounted only inside the `auto-goal` preset (see cordis.patch.yml), so it is
 * active only for sessions using that run mode. It also verifies the session's
 * preset through ctx.agentPresets, so it can never drive another preset.
 *
 * Every human message becomes an objective; on idle the plugin queues one
 * continuation turn (up to 16). `finish_auto_goal` ends the loop with the
 * official-style completion authority: only during an automatic turn, only when
 * this session is armed, and only with a non-empty summary.
 *
 * No @deepseek-ai/* runtime dependency; createUserMessage is vendored.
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
    '继续推进上面的目标。基于当前工作区和已有结果继续做，不要问「是否要继续」。',
    '如果目标已经真正完成，调用 finish_auto_goal（必须带 summary）结束自动续跑。',
    '如果确实需要用户决定某个问题，调用 ask_user_question 停下来。',
  ].join('\n');
}

const SYSTEM_PROMPT_TEXT = [
  'Automatic goal mode (dsh-auto-goal) is active for this session.',
  'Every human message is an objective to drive to completion across up to ' + MAX_ROUNDS + ' automatic continuation rounds.',
  'Keep making concrete progress each round; do not ask "shall I continue?".',
  'Call the finish_auto_goal tool (with a summary) once the objective is fully achieved.',
  'Stop only for a genuine user decision (ask_user_question) or a real blocker.',
].join(' ');

export const inject = ['agents'];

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

  /** agent.id -> { objective, rounds, armed, driving, inContinuation, ownIds } */
  const states = new Map();

  function stateFor(agent) {
    let state = states.get(agent.id);
    if (state === undefined) {
      state = { objective: '', rounds: 0, armed: false, driving: false, inContinuation: false, ownIds: new Set() };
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

  // ── model tool: finish_auto_goal (official-style completion authority) ──
  ctx.inject(['tools'], (toolsCtx) => {
    const tools = toolsCtx.get('tools');
    if (!tools) return;
    const dispose = tools.register({
      name: 'finish_auto_goal',
      description: 'End automatic goal continuation for this session. Allowed only during an automatic turn of this session, and only with a non-empty summary. The session then stays silent until the next human message.',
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

  // ── every human message in an auto-goal session starts a fresh objective ──
  ctx.on('session/event', (session, event) => {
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
  });

  // ── continue at whole-agent idle, auto-goal sessions only ──
  ctx.on('agent/status', ({ agent, status }) => {
    if (status !== 'idle') return;
    const state = stateFor(agent);
    state.inContinuation = false;
    if (!isRootAgent(agent) || !isAutoGoal(agent)) return;
    if (!state.armed || state.driving) return;
    if (state.rounds >= MAX_ROUNDS) { state.armed = false; return; }
    void drive(agent, state);
  });

  async function drive(agent, state) {
    state.driving = true;
    try {
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (!state.armed) return;
      if (ctx.agents.get(agent.id) !== agent) return;
      if (agent.status !== 'idle') return;
      if (!isRootAgent(agent) || !isAutoGoal(agent)) return;
      if (state.rounds >= MAX_ROUNDS) { state.armed = false; return; }
      state.rounds += 1;
      state.inContinuation = true;
      const message = createUserMessage({
        content: [{ type: 'text', text: continuationPrompt(state.objective, state.rounds) }],
        source: { kind: 'user' },
      });
      state.ownIds.add(message.id);
      try {
        const queue = () => { agent.followup(message); };
        if (typeof ctx.agents.withoutInitiator === 'function') ctx.agents.withoutInitiator(queue);
        else queue();
      } catch (error) {
        state.ownIds.delete(message.id);
        state.inContinuation = false;
        state.rounds -= 1;
        console.error('[dsh-auto-goal] could not queue continuation round: ' + String(error));
      }
    } finally {
      state.driving = false;
    }
  }
}
