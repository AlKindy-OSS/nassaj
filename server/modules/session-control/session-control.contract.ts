/**
 * ADR-254 (T-2209) — names and bounds of the agent session-control tool.
 *
 * The full tool name is what the CLI, `disallowedTools` and the relay's
 * PreToolUse matcher see: `mcp__<server>__<tool>`.
 */

export const SESSION_CONTROL_SERVER_NAME = 'nassaj-sessions';
export const SESSION_CONTROL_TOOL_NAME = 'control_sessions';
export const SESSION_CONTROL_TOOL = `mcp__${SESSION_CONTROL_SERVER_NAME}__${SESSION_CONTROL_TOOL_NAME}`;

/**
 * Server-only mark on the options of a Claude or Codex turn the chat dispatch started for a
 * member (qa I1). Only such a turn gets the tool; git commit messages, /api/agent and
 * every other runner do not. A Symbol key cannot arrive over JSON.
 */
export const SESSION_CONTROL_TURN = Symbol.for('nassaj.session-control.turn');

export const SESSION_CONTROL_ACTIONS = ['stop', 'close', 'stop_and_close', 'reopen'] as const;
export type SessionControlAction = typeof SESSION_CONTROL_ACTIONS[number];

export const SESSION_CONTROL_MAX_IDS = 20;
export const SESSION_CONTROL_REASON_MAX = 300;

/** Why a stop did not stop anything (null when it did). */
export type StopCode = 'not_running' | 'stop_forbidden' | 'turn_changed' | 'provider_runtime_unavailable' | 'stop_failed';

/** Result of one server-side stop, as the composition root reports it. */
export type StopOutcome = { stopped: true; code: null } | { stopped: false; code: StopCode };

/** A batch the tool refuses before touching any target. */
export type BatchRefusalCode = 'invalid_input' | 'unauthenticated' | 'identity_changed' | 'hop_denied' | 'origin_denied';

/** Per-target outcome codes (absent when the action simply succeeded). */
export type TargetCode = StopCode | 'not_found' | 'self_target' | 'already_closed' | 'already_open' | 'internal_error';

export type TargetResult = {
  id: string;
  ok: boolean;
  stopped?: boolean;
  closed?: boolean;
  code?: TargetCode;
  /** stop_and_close only: why the stop failed. */
  detail?: StopCode;
};

export type SessionControlResult =
  | { ok: true; action: SessionControlAction; results: TargetResult[] }
  | { ok: false; code: BatchRefusalCode; message: string };
