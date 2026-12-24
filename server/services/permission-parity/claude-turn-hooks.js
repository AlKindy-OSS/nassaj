/**
 * claude-turn-hooks — the member's Claude hooks around one turn of another harness, as Claude Code
 * 2.1.355 runs them (ADR-275 S13; measured: __tests__/fixtures/claude-live/member-hooks-2.1.355.json).
 * One object per turn: `open` before anything reaches the model, `stop` after each finished reply,
 * `finish` once at the end. Every Nassaj turn is its own harness process, as `claude -p` is, so
 * SessionStart (`startup`, then `resume`) and SessionEnd run on every turn.
 * Not mirrored: `CLAUDE_ENV_FILE` and SessionStart's `initialUserMessage`.
 */
import { hookContinuation } from '../../../shared/hookContext.js';
import { createNormalizedMessage } from '../../shared/utils.js';

/** How often in a row Claude lets a hook keep a turn going. */
const STOP_CONTINUATIONS = 8;
const CAP_TEXT = 'منع خطّاف Stop انتهاء الجولة 9 مرات متتالية، فأُنهيت.'
  + ' / A Stop hook kept the turn from ending 9 times in a row, so it was ended.';

/**
 * Shows one hook line in the member's chat; the reply so far is closed first.
 * @param {{ send?: Function }|null|undefined} writer
 * @param {{ provider: string, sessionId: string|null }} chat
 * @param {string} text
 */
export function sayHookLine(writer, { provider, sessionId }, text) {
  for (const frame of [{ kind: 'stream_end' }, { kind: 'status', text, canInterrupt: true }]) {
    writer?.send?.(createNormalizedMessage({ ...frame, provider, sessionId: sessionId ?? '' }));
  }
}

/**
 * @param {{ hooks: ReturnType<typeof import('./claude-hook-runner.js').createClaudeHookRunner>,
 *   resumed: boolean, say: (text: string) => void, log: (event: string, notice: string) => void }} input
 *   `say` shows one line to the member; `log` records a hook's own failure
 */
export function createClaudeTurnHooks({ hooks, resumed, say, log }) {
  /** Who was sent back to work ('' is the chat itself) → how often in a row. */
  const continuations = new Map();
  let opened = false;
  const report = (event, { notices }) => { for (const notice of notices) log(event, notice); };

  /** The session exists: `finish` owes it a SessionEnd. */
  const begin = () => { opened = true; };

  /** SessionStart hooks; returns what they tell the model. */
  async function start(source) {
    begin();
    const result = await hooks.sessionStart({ source });
    report('SessionStart', result);
    return result.additionalContext;
  }

  /** UserPromptSubmit hooks for the member's own text. */
  const submit = (prompt) => hooks.userPromptSubmit({ prompt });

  /**
   * SessionStart, then UserPromptSubmit.
   * @param {string} prompt the member's own text
   * @returns {Promise<{ blocked: boolean, reason?: string, additionalContext: string[], notices: string[] }>}
   */
  async function open(prompt) {
    const context = await start(resumed ? 'resume' : 'startup');
    const gate = await submit(prompt);
    return { ...gate, additionalContext: [...context, ...gate.additionalContext] };
  }

  /**
   * Stop hooks after a reply.
   * @param {string} lastText the reply's last assistant message
   * @returns {Promise<string|null>} what the model must be sent to go on, or null: the turn is over
   */
  async function stop(lastText) {
    const result = await hooks.stop({ stop_hook_active: continuations.has(''), last_assistant_message: lastText,
      background_tasks: [], session_crons: [] });
    report('Stop', result);
    return goOn('', result, say);
  }

  /**
   * SubagentStop hooks after a sub-agent's reply, for a harness that can send one back to work.
   * What they say is between the hook and the sub-agent: the member's chat does not show it.
   * @param {{ id: string, type?: string }} agent @param {string} lastText
   * @param {string} [task] what it works on now, for a harness that can give the same sub-agent a new task
   * @returns {Promise<string|null>} as `stop`
   */
  async function stopAgent(agent, lastText, task = agent.id) {
    const result = await hooks.subagentStop({ agent, stop_hook_active: continuations.has(task), last_assistant_message: lastText });
    report('SubagentStop', result);
    return goOn(task, result, () => {});
  }

  /** What a stop answer means for `who`; `tell` shows one line. */
  function goOn(who, result, tell) {
    for (const text of result.messages) tell(`Stop says: ${text}`);
    if (result.stopped) {
      if (result.stopReason) tell(result.stopReason);
      return null;
    }
    const parts = [...result.reasons.map((reason) => `Stop hook feedback:\n${reason}`),
      ...result.additionalContext.map((text) => `Stop hook additional context: ${text}`)];
    if (parts.length === 0) return null;
    const count = continuations.get(who) ?? 0;
    if (count === STOP_CONTINUATIONS) {
      tell(CAP_TEXT);
      return null;
    }
    continuations.set(who, count + 1);
    for (const part of parts) tell(part);
    return hookContinuation(parts);
  }

  /** The turn is over or was stopped: hooks still running are killed and none but StopFailure and SessionEnd start. */
  const abort = () => hooks.abort?.();

  /**
   * The end of an opened turn, once: StopFailure when it failed, then SessionEnd. Neither can block.
   * @param {string|null} failure the error text the member saw, or null
   */
  async function finish(failure) {
    abort();
    if (!opened) return;
    opened = false;
    if (failure !== null) report('StopFailure', await hooks.stopFailure({ error: 'unknown', last_assistant_message: failure }));
    report('SessionEnd', await hooks.sessionEnd({ reason: 'other' }));
  }

  return { begin, start, submit, open, stop, stopAgent, abort, finish };
}
