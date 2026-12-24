/**
 * codex-turn-policy — Claude's decision for every tool call of one Codex run (ADR-275 S6b/S6c,
 * T-2261). The shared parity broker decides each hook payload; an "ask" becomes the same member
 * card every other harness uses.
 *
 * Nothing is allowed before `confirm()` (this run's own process listed the hook as trusted) and
 * nothing after `end()`. `endTurn(id)` closes one turn: its open cards are cancelled and its later
 * calls denied, while a follow-up turn of the same run (a steer) goes on. Codex runs a tool whose
 * card is allowed after the turn completed, so this is what keeps a late answer from running it.
 */
import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { codexAgent } from './codex-claude-tools.js';
import { opencodePermissionCard } from './opencode-claude-tools.js';
import { createParityBroker } from './parity-broker.js';
import { cancelParityPermissionsForRun, requestParityPermission } from './parity-permissions.js';

const TURN_OVER = 'Nassaj: this turn has ended; the call was denied.';
const REFUSALS = Object.freeze({
  timeout: 'Nassaj: nobody answered the permission card in time; the call was denied.',
  offline: 'Nassaj: this call needs the member\'s approval and nobody is connected; the call was denied.',
  cancel: TURN_OVER,
  reject: 'The member denied this call.',
});

/**
 * @param {{ engine: { decideTool: Function, setSession?: Function }, provider?: string, ownerUserId: unknown,
 *   writer?: unknown, cardMs: number, onTurnStop?: (reason: string, callId: string) => void, stopsAgents?: boolean }} input
 *   no `writer` means nobody can be asked: an ask is a denial; `onTurnStop` ends the turn where a
 *   PreToolUse hook says so (`toolDone` tells when its call is over), and without it that call is denied;
 *   `stopsAgents`: it is called for a sub-agent's call too, and ends only that sub-agent
 */
export function createCodexTurnPolicy({ engine, provider = 'codex', ownerUserId, writer, cardMs, onTurnStop, stopsAgents = false }) {
  const runId = crypto.randomUUID();
  const endedTurns = new Set();
  /** Card run id → its turn, while a card is open. */
  const open = new Map();
  const calls = new Map();
  /** Codex's id of an allowed call → its key here and its call, until `toolDone`. */
  const running = new Map();
  const state = { ended: false, sessionId: null, sequence: 0 };
  const over = (call) => state.ended || (!call.agentId && endedTurns.has(call.turnId)) || call.signal.aborted;

  /** One card, on what is left of the time limit. */
  async function askMember(card) {
    const call = calls.get(card.sessionID);
    const left = call.deadline - Date.now();
    if (over(call)) { call.refusal = 'cancel'; return 'reject'; }
    if (!writer || left <= 0) { call.refusal = writer ? 'timeout' : 'offline'; return 'reject'; }
    const cardRun = `${runId}:${card.sessionID}`;
    const cancel = () => cancelParityPermissionsForRun(cardRun);
    open.set(cardRun, call);
    call.signal.addEventListener('abort', cancel, { once: true });
    const how = await requestParityPermission({ provider, runId: cardRun, ownerUserId, sessionId: state.sessionId, writer,
      timeoutMs: left, ...opencodePermissionCard({ ...card, args: { patchText: card.args.input?.command } }) });
    call.signal.removeEventListener('abort', cancel);
    open.delete(cardRun);
    call.refusal = how;
    return how === 'allow' ? 'approve' : 'reject';
  }

  const broker = createParityBroker({
    engine, askMember, onTurnStop, mainHasAgentId: stopsAgents, kill: () => end(), helloPolicy: { check: () => ({ ok: true }) },
    onIncident: (incident) => console.warn('[policy] incident', { provider, userId: ownerUserId, ...incident }),
  });

  /**
   * The decision for one PreToolUse payload; `signal` aborts when Codex stopped waiting for it.
   * @param {any} payload @param {AbortSignal} signal
   * @returns {Promise<{ decision: 'allow'|'deny', reason?: string }>}
   */
  async function decide(payload, signal) {
    // One key per hook process: Codex may reuse a call id, and each process is one decision.
    const key = String(state.sequence += 1);
    const call = { turnId: payload.turn_id, agentId: payload.agent_id, deadline: Date.now() + cardMs, signal, refusal: null };
    if (payload.hook_event_name !== 'PreToolUse' || typeof payload.tool_name !== 'string') {
      return { decision: 'deny', reason: 'Nassaj: the permission check got a request it does not know.' };
    }
    if (over(call)) return { decision: 'deny', reason: TURN_OVER };
    calls.set(key, call);
    try {
      const { decision, reason } = await broker.receive({
        type: 'pre', sessionID: key, callID: payload.tool_use_id, tool: payload.tool_name,
        args: { input: payload.tool_input ?? {}, cwd: payload.cwd },
        agent: codexAgent(payload),
      });
      if (over(call)) return { decision: 'deny', reason: TURN_OVER };
      if (decision === 'allow') {
        running.set(payload.tool_use_id, { key, call, tool: payload.tool_name, input: payload.tool_name.startsWith('mcp__') ? payload.tool_input : undefined });
        return { decision };
      }
      return { decision: 'deny', reason: (call.refusal && REFUSALS[call.refusal]) || reason };
    } finally {
      calls.delete(key);
    }
  }

  /** The turn is over: its cards close first, then nothing of it is allowed. */
  function endTurn(turnId) {
    if (!turnId) return;
    endedTurns.add(turnId);
    for (const [cardRun, call] of [...open]) if (call.turnId === turnId && !call.agentId) cancelParityPermissionsForRun(cardRun);
  }

  /** The run is over: every card closes and every later call is denied, sub-agents included. */
  function end() {
    state.ended = true;
    for (const cardRun of [...open.keys()]) cancelParityPermissionsForRun(cardRun);
    engine.hooks?.abort?.();
  }

  /** A call Codex reported as over, by its id. @returns {boolean} whether it was an allowed one */
  function toolDone(callId) {
    const done = running.get(callId);
    if (!done) return false;
    running.delete(callId);
    broker.toolResult({ sessionID: done.key, callID: callId, status: 'completed' });
    return true;
  }

  return {
    decide, endTurn, end, toolDone,
    // An MCP request has no hook call id: matched by tool, turn and arguments, once per allowed call.
    consumeApproval(name, turnId, input) {
      for (const entry of running.values()) {
        if (entry.tool !== name || entry.call.turnId !== turnId || state.ended || endedTurns.has(turnId)) continue;
        if (entry.consumed || !isDeepStrictEqual(entry.input, input)) continue;
        entry.consumed = true;
        return true;
      }
      return false;
    },
    /** The ids of this turn's allowed calls that are not over; a sub-agent's are its own. */
    unfinished: (turnId) => [...running].filter(([, { call }]) => !call.agentId && call.turnId === turnId).map(([callId]) => callId),
    /** One of the member's hooks ended the turn, or this sub-agent. */
    markStopped: broker.markStopped,
    /** The run's own process listed the hook as trusted. */
    confirm: () => { void broker.receive({ type: 'hello' }); },
    /** Hooks and cards name the Codex thread from now on. */
    setSession(sessionId) {
      state.sessionId = sessionId;
      engine.setSession?.({ sessionId, transcriptPath: '/dev/null' });
    },
  };
}
