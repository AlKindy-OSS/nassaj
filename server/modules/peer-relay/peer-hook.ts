/**
 * ADR-219 م-6 — the relay's in-process SDK PreToolUse callback.
 *
 * Armed on every Claude spawn (never a shell hook), it fires for subagent calls
 * too (`agent_id` present) and reads the run state at call time; in `native`
 * mode it is a no-op. In `relay` mode:
 *   - SendMessage: grammar-first classification; a session address becomes a
 *     relay row and the deny reason states success; subagent recipients pass.
 *   - ListAgents/ListPeers: replaced by the sessions the caller can see.
 *   - CronCreate/ScheduleWakeup/RemoteTrigger/Workflow: denied while the
 *     effective hop is > 0 (ح-2 a), subagents included.
 *   - control_sessions (ADR-254): denied while the effective hop is > 0, in
 *     either mode; the hook is only its guard (the tool itself is in-process).
 * `refuse` is the security boundary; this hook is routing (threat model).
 */

import { SESSION_CONTROL_TOOL } from '@/modules/session-control/index.js';

import { effectiveHop, nextHop, PEER_SCHEDULING_TOOLS, schedulingDenied } from './peer-policy.js';
import { classifyRecipient, readRecipient, type ListedSession, type RecipientClass, type SessionMatcher } from './peer-recipient.js';
import type { PeerRunState } from './peer-run.js';
import type { PeerListRequest } from './peer-session-list.js';
import type { PeerSendOutcome, PeerSendRequest } from './peer-relay.service.js';

export const PEER_HOOK_MATCHER = 'SendMessage|ListAgents|ListPeers|CronCreate|ScheduleWakeup|RemoteTrigger|Workflow|'
  + SESSION_CONTROL_TOOL;

const SCHEDULING = new Set<string>(PEER_SCHEDULING_TOOLS);
const LIST_TOOLS = new Set(['ListAgents', 'ListPeers']);

export type PeerHookDependencies = {
  /** ADR-218 registry: is `value` an agent id of this session. */
  isKnownAgent: (sessionId: string, value: string) => boolean;
  agentOriginHop: (sessionId: string, agentId: string) => number;
  /** The sessions `run` can see that pass `matches`, except the calling one (recipient resolution). */
  findSessions: (run: PeerRunState, excludeSessionId: string | null, matches: SessionMatcher) => ListedSession[];
  /** The ListAgents answer: one page of those sessions, described. */
  describeSessions: (request: PeerListRequest) => string;
  enqueue: (request: PeerSendRequest) => PeerSendOutcome;
  audit: (action: 'peer_relay_unregistered_agent_send', userId: number | null, metadata: Record<string, unknown>) => void;
};

type HookInput = {
  hook_event_name?: unknown; tool_name?: unknown; tool_input?: unknown; session_id?: unknown; agent_id?: unknown;
  cwd?: unknown;
};

export type PreToolUseDecision = Record<string, never> | {
  hookSpecificOutput: { hookEventName: 'PreToolUse'; permissionDecision: 'deny'; permissionDecisionReason: string };
};

const ALLOW: PreToolUseDecision = {};

const SESSION_CONTROL_HOP_DENIAL = 'hop_denied: session control is not available if a message from another session'
  + ' started the turn or arrived during it. This also applies to subagents created in such a turn.'
  + ' Do not retry automatically. Ask the user to repeat the request after this turn ends'
  + ' in a normal message in the same chat. No new chat is required. The user can also close sessions from the sidebar.';

/** A PreToolUse deny carrying `reason` as the text the model reads. */
export function denyWith(reason: string): PreToolUseDecision {
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
}

type CallContext = { run: PeerRunState; sessionId: string | null; agentId: string | null; effective: number };

function readContext(run: PeerRunState, input: HookInput, deps: PeerHookDependencies): CallContext {
  const sessionId = typeof input.session_id === 'string' && input.session_id ? input.session_id : run.sessionId;
  if (sessionId && !run.sessionId) run.sessionId = sessionId;
  const agentId = typeof input.agent_id === 'string' && input.agent_id ? input.agent_id : null;
  const originHop = agentId && sessionId ? deps.agentOriginHop(sessionId, agentId) : 0;
  return { run, sessionId, agentId, effective: effectiveHop(run.peerHop, originHop) };
}

function readMessage(toolInput: unknown): { text: string | null; structured: boolean } {
  const input = toolInput && typeof toolInput === 'object' ? toolInput as Record<string, unknown> : {};
  const value = input.message !== undefined ? input.message : input.content;
  if (typeof value === 'string') return { text: value, structured: false };
  return { text: null, structured: value !== undefined && value !== null };
}

const notSent = (text: string): PeerSendOutcome => ({ status: 'refused', id: null, text });

/** The relayed send of any harness: identity from the run entry, hop from the run (never the input). */
export function sendToSession(ctx: CallContext, targetSessionId: string,
  input: { message: string; summary: unknown; notifyWhenIdle: boolean }, enqueue: PeerHookDependencies['enqueue']): PeerSendOutcome {
  if (!input.message.trim()) return notSent('refused: an empty message cannot be relayed');
  const hop = nextHop(ctx.effective);
  if (hop === null) return notSent('refused: hop limit reached (4); this message would extend a relay chain too far');
  if (!ctx.sessionId) return notSent('relay unavailable: the sending session has no id yet');
  return enqueue({
    run: ctx.run, senderSessionId: ctx.sessionId, senderAgentId: ctx.agentId, targetSessionId,
    message: input.message, summary: typeof input.summary === 'string' ? input.summary : null, hop,
    notifyWhenIdle: input.notifyWhenIdle,
  });
}

/** SendMessage as Claude calls it; the deny reason carries the outcome. */
function relaySend(ctx: CallContext, target: { sessionId: string }, toolInput: unknown, deps: PeerHookDependencies): PreToolUseDecision {
  const message = readMessage(toolInput);
  if (message.structured) return denyWith('refused: structured messages (shutdown or plan approval) cannot be relayed to a session');
  const input = toolInput as Record<string, unknown>;
  return denyWith(sendToSession(ctx, target.sessionId, { message: message.text ?? '', summary: input.summary,
    notifyWhenIdle: input.notify_when_idle === true }, deps.enqueue).text);
}

const AMBIGUOUS_SHOWN = 10;

/** Several listed sessions share the title: name them, never pick one. */
export function ambiguousText(candidates: readonly string[], listTool: string): string {
  const more = candidates.length - AMBIGUOUS_SHOWN;
  return `refused: ${candidates.length} sessions have that title; send again to the one you mean by id: `
    + candidates.slice(0, AMBIGUOUS_SHOWN).map((id) => `nassaj:${id}`).join(', ')
    + (more > 0 ? ` and ${more} more (use ${listTool})` : '');
}

function onSendMessage(ctx: CallContext, toolInput: unknown, deps: PeerHookDependencies): PreToolUseDecision {
  const recipient = readRecipient(toolInput);
  if (!recipient) return ALLOW;
  const sessionId = ctx.sessionId;
  const verdict: RecipientClass = classifyRecipient(recipient, {
    isKnownAgent: (value) => Boolean(sessionId) && deps.isKnownAgent(sessionId as string, value),
    findSessions: (matches) => deps.findSessions(ctx.run, sessionId, matches),
  });
  if (verdict.kind === 'allow') return ALLOW;
  if (verdict.kind === 'allow-audit') {
    deps.audit('peer_relay_unregistered_agent_send', ctx.run.userId, { sessionId, recipient, agentId: ctx.agentId });
    return ALLOW;
  }
  if (verdict.kind === 'deny') {
    return denyWith(verdict.reason === 'ambiguous_title' ? ambiguousText(verdict.candidates, ctx.run.tools.list)
      : 'refused: that recipient is not a known agent of this session or a nassaj session you can see; '
        + `use ${ctx.run.tools.list} to see the sessions you can message`);
  }
  if ('unresolved' in verdict.target) {
    return denyWith(`refused: that address does not resolve to a nassaj session you can see; use ${ctx.run.tools.list}`);
  }
  return relaySend(ctx, verdict.target, toolInput, deps);
}

/** Routes one PreToolUse call. Pure over `deps`; the caller wraps it so it never throws. */
export function decidePeerToolUse(run: PeerRunState, input: HookInput, deps: PeerHookDependencies): PreToolUseDecision {
  const tool = typeof input.tool_name === 'string' ? input.tool_name : '';
  if (tool === SESSION_CONTROL_TOOL) {
    return readContext(run, input, deps).effective > 0 ? denyWith(SESSION_CONTROL_HOP_DENIAL) : ALLOW;
  }
  if (run.relayMode !== 'relay') return ALLOW;
  const ctx = readContext(run, input, deps);
  if (SCHEDULING.has(tool)) {
    return schedulingDenied(ctx.effective)
      ? denyWith(`${tool} is not available in a turn woken by another session (no scheduling from relayed work)`)
      : ALLOW;
  }
  if (LIST_TOOLS.has(tool)) {
    return denyWith(deps.describeSessions({ run, sessionId: ctx.sessionId,
      cwd: typeof input.cwd === 'string' ? input.cwd : null,
      cursor: (input.tool_input as { cursor?: unknown } | null | undefined)?.cursor }));
  }
  if (tool === 'SendMessage') return onSendMessage(ctx, input.tool_input, deps);
  return ALLOW;
}

/**
 * The fail-closed answer when routing itself failed: a session-shaped send or a
 * list is refused, scheduling in a peer-woken run is refused, anything else passes.
 */
function failClosed(run: PeerRunState, input: HookInput): PreToolUseDecision {
  const tool = typeof input.tool_name === 'string' ? input.tool_name : '';
  if (tool === SESSION_CONTROL_TOOL) return denyWith(`${tool} is not available in this turn`);
  if (run.relayMode !== 'relay') return ALLOW;
  if (SCHEDULING.has(tool)) return run.peerHop > 0 ? denyWith(`${tool} is not available in this turn`) : ALLOW;
  if (LIST_TOOLS.has(tool)) return denyWith('relay unavailable: the session list could not be read; try again later');
  if (tool === 'SendMessage') return denyWith('relay unavailable: the message was not sent; try again later');
  return ALLOW;
}

/** The SDK `hooks.PreToolUse` entry for one run. */
export function buildPeerRelayHookMatcher(run: PeerRunState, deps: PeerHookDependencies) {
  return {
    matcher: PEER_HOOK_MATCHER,
    hooks: [async (input: HookInput): Promise<PreToolUseDecision> => {
      try {
        return decidePeerToolUse(run, input ?? {}, deps);
      } catch {
        return failClosed(run, input ?? {});
      }
    }],
  };
}
