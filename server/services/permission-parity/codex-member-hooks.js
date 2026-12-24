/**
 * codex-member-hooks — the member's Claude hooks around a Codex turn (ADR-275 S13c, T-2261).
 * Codex has hooks of its own at the same moments, so Nassaj installs one there (`-c`, trusted like
 * the policy hook) and answers it with what the member's Claude hooks say: Codex itself keeps the
 * order, tells the model, and sends it back to work after a Stop hook. Its hook text is not a user
 * message, so history, titles and receipts stay as they are. Measured on codex-cli 0.179.0.
 *
 * StopFailure and SessionEnd run here: Codex has no StopFailure and clamps SessionEnd to 3 s.
 * Every payload already carries the thread's own id, so no hook ever sees a temporary one.
 */
import { createNormalizedMessage } from '../../shared/utils.js';

import { matcherMatches } from './claude-hook-runner.js';
import { createClaudeTurnHooks, sayHookLine } from './claude-turn-hooks.js';
import { codexAgent } from './codex-claude-tools.js';
import { commandErrorText, toolEndUnseenText } from './member-hook-events.js';

/** The Codex events a member's Claude hooks are run from. */
export const CODEX_MEMBER_EVENTS = Object.freeze(['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'Stop', 'SubagentStop']);
const BLOCKED = 'One of Claude\'s hooks blocked this message; nothing was sent to the model.';

const context = (event, parts) => (parts.length === 0 ? {}
  : { hookSpecificOutput: { hookEventName: event, additionalContext: parts.join('\n\n') } });

/**
 * The SessionStart commands Codex really runs for `source`, from its `hooks/list`, Nassaj's own aside.
 * Only these are left to Codex: such a hook blocks nothing in Claude, and Codex passes on what it says.
 * Every other hook runs here even when Codex has the same command. Measured on 0.179.0: Codex shows the
 * model a PostToolUse `continue: false` instead of ending the turn, drops a Stop hook's context and knows
 * no limit of 8, and cuts SessionEnd short; a message hook that fails there without Claude's environment
 * would let the message through. Running such a command twice is harmless, a lost refusal is not.
 */
function startHooksOfCodex(list, source) {
  const hooks = (list?.data ?? []).flatMap((entry) => entry?.hooks ?? []);
  return new Set(hooks.filter((hook) => hook.eventName === 'sessionStart' && hook.source !== 'sessionFlags' && hook.trustStatus === 'trusted'
    && hook.enabled !== false && hook.async !== true && typeof hook.command === 'string' && matcherMatches(hook.matcher, source))
    .map((hook) => `SessionStart\0${hook.command}`));
}

/**
 * @param {{ engine: any, writer?: { send?: Function }, cwd: string,
 *   stopTurn?: (reason: string, agentId?: string) => Promise<void>|void }} input
 *   `stopTurn` ends the turn (or only that sub-agent) after a PostToolUse `continue: false`; Codex gets its
 *   answer once that is done, so no further request leaves
 *   `engine` is the run's Claude parity engine (claude-parity-engine.js)
 */
export function createCodexMemberHooks({ engine, writer, cwd, stopTurn = () => {} }) {
  const { hooks } = engine;
  const state = { sessionId: null, prompted: false, failure: null, halted: false, list: null, toldUnseen: false };
  /** Sub-agents a tool hook ended. */
  const halted = new Set();
  const say = (text) => sayHookLine(writer, { provider: 'codex', sessionId: state.sessionId }, text);
  const log = (event, notice) => console.warn(`[Codex] ${event} hook error`, { notice: String(notice).slice(0, 200) });
  const turn = createClaudeTurnHooks({ hooks, resumed: false, say, log });

  const answers = {
    async SessionStart(payload) {
      const source = payload.source ?? 'startup';
      hooks.skip(startHooksOfCodex(state.list, source));
      return context('SessionStart', await turn.start(source));
    },
    async UserPromptSubmit(payload) {
      const gate = await turn.submit(String(payload.prompt ?? ''));
      if (!gate.blocked) {
        state.prompted = true;
        return context('UserPromptSubmit', gate.additionalContext);
      }
      const reason = gate.reason || BLOCKED;
      // Codex ends the turn without a word. A steer that is blocked leaves its turn running.
      if (state.prompted) say(reason);
      else writer?.send?.(createNormalizedMessage({ kind: 'error', code: 'codex_prompt_blocked', content: reason, sessionId: state.sessionId ?? '', provider: 'codex' }));
      return { decision: 'block', reason };
    },
    async PostToolUse(payload, failure) {
      const output = payload.tool_response;
      const [event, runHooks, outcome] = failure
        ? ['PostToolUseFailure', hooks.postToolUseFailure, { error: commandErrorText(typeof output === 'string' ? output : JSON.stringify(output ?? ''), failure.exitCode), is_interrupt: false }]
        : ['PostToolUse', hooks.postToolUse, { tool_response: { output } }];
      const results = await Promise.all(claudeCalls(payload).map(({ tool_name, tool_input }) => runHooks({ tool_name, tool_input,
        tool_use_id: payload.tool_use_id, agent: codexAgent(payload), ...outcome })));
      for (const { notices } of results) for (const notice of notices) log(event, notice);
      const stopping = results.find((result) => typeof result.stopTurn === 'string');
      if (stopping) {
        await stopTurn(stopping.stopTurn, payload.agent_id);
        return {};
      }
      // As context, not as Codex's own `block`: that one would replace what the tool returned.
      return context('PostToolUse', results.flatMap((result) => [...(result.block ? [`${event} hook feedback:\n${result.reason}`] : []), ...result.additionalContext]));
    },
    async Stop(payload) {
      if (state.halted) return {};
      const next = await turn.stop(String(payload.last_assistant_message ?? ''));
      return next === null ? {} : { decision: 'block', reason: next };
    },
    async SubagentStop(payload) {
      if (state.halted || halted.has(payload.agent_id)) return {};
      const next = await turn.stopAgent(codexAgent(payload), String(payload.last_assistant_message ?? ''), `${payload.agent_id} ${payload.turn_id}`);
      return next === null ? {} : { decision: 'block', reason: next };
    },
  };

  /** What Claude calls this tool; a tool Nassaj does not know was denied before it ran. */
  function claudeCalls(payload) {
    try {
      return engine.adapter.toClaudeCalls({ tool: payload.tool_name, args: { input: payload.tool_input ?? {}, cwd: payload.cwd } }, { cwd, home: cwd });
    } catch { return []; }
  }

  /** In Claude only the tool hooks and SubagentStop run for a helper; a chat's own hooks belong to the chat. */
  const ofHelper = (payload) => !['PostToolUse', 'SubagentStop'].includes(payload.hook_event_name)
    && (Boolean(payload.agent_id) || payload.session_id !== state.sessionId);

  return {
    /** The events to install in Codex: only those the member has a hook for. Codex runs PostToolUse for a failed call too. */
    events: CODEX_MEMBER_EVENTS.filter((event) => hooks.watches(event) || (event === 'PostToolUse' && hooks.watches('PostToolUseFailure'))),
    /** What Codex itself says it runs (its `hooks/list`). */
    setNative(list) { state.list = list; },
    setSession(sessionId) { state.sessionId = sessionId; turn.begin(); },
    /**
     * @param {any} payload @param {{ exitCode?: number }} [failure] Codex reported this call as failed
     * @returns {Promise<{ output: object }>} what the hook process prints for Codex
     */
    answer: async (payload, failure) => ({ output: ofHelper(payload) ? {} : await answers[payload.hook_event_name](payload, failure) }),
    say,
    /** The reply ended with a call Codex never reported as over: said once. */
    failureUnseen() {
      if (state.toldUnseen || state.halted || !hooks.watches('PostToolUseFailure')) return;
      state.toldUnseen = true;
      say(toolEndUnseenText('Codex'));
    },
    /** A hook ended the turn, or only that sub-agent: its Stop hooks do not run, as in Claude. */
    halt(agentId) { if (agentId) halted.add(agentId); else state.halted = true; },
    fail(message) { state.failure ??= message; },
    /** Not awaited by the run: SessionEnd must not hold back the next message. */
    end: () => turn.finish(state.failure),
  };
}
