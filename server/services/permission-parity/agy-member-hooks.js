/**
 * agy-member-hooks — the member's Claude hooks around an agy turn over ACP (ADR-275 S13, T-2261).
 * SessionStart and UserPromptSubmit run here before the prompt is sent, so a blocked message never
 * reaches agy. The rest run from agy's own hooks, which wait for Nassaj's answer. Measured on agy 1.6.1:
 *   PreInvocation   before every model request; its `injectSteps` is the only way to the model for what
 *                   a tool hook says (a PostToolUse hook can only replace the result);
 *   PostToolUse     after a call, with its result or its error, also in a sub-agent;
 *   PostInvocation  after a request's calls; "terminate" ends that agent there, without another request;
 *   Stop            after a reply, a failure or a "terminate"; "block" sends that agent back to work.
 * A command that is also in agy's own hook files runs here all the same: agy reads neither Claude's exit 2
 * nor its JSON answers, so there the hook decides nothing.
 * agy keeps hook texts as system messages, so they are never taken for the member's words.
 */
import { hookContextBlock } from '../../../shared/hookContext.js';

import { createClaudeTurnHooks, sayHookLine } from './claude-turn-hooks.js';

const TOOL_EVENTS = ['PreToolUse', 'PostToolUse', 'PostToolUseFailure'];
/** agy event → the Claude hooks that need it. */
const NEEDED_FOR = Object.freeze({
  PreInvocation: ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'PostToolUseFailure'],
  PostToolUse: TOOL_EVENTS,
  PostInvocation: TOOL_EVENTS,
  Stop: ['Stop', 'SubagentStop', 'StopFailure'],
});
/** How agy starts the result of a command that ended with an error; Claude calls that a failed tool. */
const COMMAND_FAILED = /^Command exited with code [1-9]/u;

/**
 * @param {{ engine: any, writer?: { send?: Function }, cwd: string, home: string, resumed: boolean,
 *   readReply: (home: string, runConversation: string | null, payload: any) => Promise<string> }} input
 *   `engine` is the run's Claude parity engine (claude-parity-engine.js); `readReply` is the last reply of
 *   the conversation a payload names, '' when that is none of this run's (agy-hook-transcript.ts)
 */
export function createAgyMemberHooks({ engine, writer, cwd, home, resumed, readReply }) {
  const { hooks } = engine;
  const state = { conversation: null, shownId: null, failure: null, ended: false, halted: false, cancel: () => {} };
  /** Conversation → what its next request must carry. */
  const pending = new Map();
  /** Conversations a hook ended. */
  const stopping = new Set();
  /** Running call → its conversation. */
  const callers = new Map();
  const say = (text) => sayHookLine(writer, { provider: 'antigravity', sessionId: state.shownId }, text);
  const log = (event, notice) => console.warn(`[Antigravity] ${event} hook error`, { notice: String(notice).slice(0, 200) });
  const turn = createClaudeTurnHooks({ hooks, resumed, say, log });
  const tell = (conversation, parts) => { if (parts.length > 0) pending.set(conversation, [...(pending.get(conversation) ?? []), ...parts]); };
  const agentOf = ({ conversationId, rootConversationId }) => (conversationId === rootConversationId ? undefined : { id: conversationId });

  /** What Claude calls this tool; a tool Nassaj does not know was denied before it ran. */
  function claudeCalls({ toolCall, artifactDirectoryPath }) {
    try {
      return engine.adapter.toClaudeCalls({ tool: toolCall.name, args: { input: { args: toolCall.args ?? {}, artifactDir: artifactDirectoryPath }, cwd } }, { cwd, home });
    } catch { return []; }
  }

  /** The turn ends as finished; a sub-agent ends alone and its chat goes on. */
  function end(conversation, reason, isAgent) {
    if (stopping.has(conversation)) return;
    stopping.add(conversation);
    if (isAgent) return;
    state.halted = true;
    say(reason);
  }

  const answers = {
    async PreInvocation({ conversationId }) {
      const text = hookContextBlock(pending.get(conversationId));
      pending.delete(conversationId);
      return text ? { injectSteps: [{ ephemeralMessage: text }] } : {};
    },
    async PostToolUse(payload) {
      const { toolCall, conversationId } = payload;
      const agent = agentOf(payload);
      const output = String(payload.result ?? '');
      const error = payload.error || (toolCall.name === 'run_command' && COMMAND_FAILED.test(output) ? output : '');
      const outcome = error ? { error, is_interrupt: false } : { tool_response: { output } };
      const [event, runHooks] = error ? ['PostToolUseFailure', hooks.postToolUseFailure] : ['PostToolUse', hooks.postToolUse];
      const results = await Promise.all(claudeCalls(payload).map(({ tool_name, tool_input }) => runHooks({ tool_name, tool_input, tool_use_id: toolCall.id, agent, ...outcome })));
      for (const { notices } of results) for (const notice of notices) log(event, notice);
      const stop = results.find((result) => typeof result.stopTurn === 'string');
      if (stop) end(conversationId, stop.stopTurn, Boolean(agent));
      else tell(conversationId, results.flatMap((result) => [...(result.block ? [`${event} hook feedback:\n${result.reason}`] : []), ...result.additionalContext]));
      return {};
    },
    async PostInvocation(payload) {
      if (!stopping.has(payload.conversationId)) return {};
      // The turn's sub-agents would wake it again: the whole turn is over, not only this request.
      if (!agentOf(payload)) state.cancel();
      return { terminationBehavior: 'terminate' };
    },
    async Stop(payload) {
      const agent = agentOf(payload);
      if (payload.terminationReason === 'ERROR' && !agent) state.failure ??= String(payload.error || 'agy failed');
      if (payload.terminationReason !== 'NO_TOOL_CALL' || stopping.has(payload.conversationId) || state.halted) return {};
      const text = await readReply(home, state.conversation, payload);
      const next = await (agent ? turn.stopAgent(agent, text) : turn.stop(text));
      return next === null || state.ended ? {} : { decision: 'block', reason: next };
    },
  };

  return {
    /** The agy hooks this member's Claude hooks need. */
    events: Object.keys(NEEDED_FOR).filter((event) => NEEDED_FOR[event].some((name) => hooks.watches(name))),
    /** Lines for the member name the conversation as it is on his screen. */
    setShownSession(sessionId) { state.shownId = sessionId; },
    /**
     * SessionStart and UserPromptSubmit, once the conversation exists and before its prompt is sent.
     * @param {{ conversationId: string, prompt: string, cancel: () => void }} input `cancel` ends agy's turn
     * @returns {Promise<{ blocked: boolean, reason?: string }>}
     */
    async open({ conversationId, prompt, cancel }) {
      state.cancel = cancel;
      state.conversation = conversationId;
      engine.setSession({ sessionId: conversationId, transcriptPath: '/dev/null' });
      const gate = await turn.open(prompt);
      tell(conversationId, gate.additionalContext);
      return { blocked: gate.blocked, reason: gate.reason };
    },
    /** A call that is about to run. */
    started: (callId, conversation) => { callers.set(callId, conversation); },
    /** One of the member's tool hooks said `continue: false`; `callId` is the call it said it about. */
    endFor(reason, callId, root) {
      const conversation = callers.get(callId) ?? root;
      end(conversation, reason, conversation !== root);
    },
    /** @returns {Promise<{ output: object }>} what agy's hook prints */
    answer: async (payload) => ({ output: state.ended ? {} : await answers[payload.hookEventName]?.(payload) ?? {} }),
    /** Whether a hook ended the turn: it counts as finished. */
    endedTurn: () => state.halted,
    /** The turn is over: no hook answer sends agy on any more. */
    close() { state.ended = true; turn.abort(); },
    /** StopFailure when the turn failed, then SessionEnd. Not waited for: neither may hold back the next message. */
    finish: (failure) => turn.finish(state.failure ?? failure),
  };
}
