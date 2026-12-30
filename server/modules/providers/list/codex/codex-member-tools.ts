import { z } from 'zod';

import type { PeerRunState, RelayRunInput } from '@/modules/peer-relay/index.js';
import {
  createControlSessionsHandler, CREATION_DEFINITIONS, getSessionControlDependencies, handleCreation,
  isCreationPrincipal, parseSessionControlInput, SESSION_CONTROL_DEFINITION,
} from '@/modules/session-control/index.js';

import {
  createVendorDelegateHandler, VENDOR_DESCRIPTION, VENDOR_INPUT,
} from '../../shared/vendor/vendor-delegate-mcp.js';

const VENDOR_TOOL = 'delegate_to_vendor';

/** What Codex says about the turn behind a tool call, in the request's `_meta`. */
const TURN_METADATA = z.object({ 'x-codex-turn-metadata': z.looseObject({ thread_id: z.string().min(1), turn_id: z.string().min(1) }) });

type RunOrigin = {
  principal: unknown;
  signal: AbortSignal;
  /** The live App Server turn is checked again after every asynchronous admission. */
  currentTurnId?: (threadId: string) => string | null;
  /** Whether Claude's rules allowed exactly this call; each allowed call answers true once. */
  consumeApproval: ((tool: string, turnId: string, input: unknown) => boolean) | undefined;
  consumePeerClose?: (run: PeerRunState, turnId: string, input: unknown) => boolean;
};

export type CodexMemberOrigin = Pick<RunOrigin, 'principal' | 'signal'> & {
  peerRun: () => PeerRunState | null;
  currentTurnId: (threadId: string) => string | null;
};

export type MemberHook = {
  tool_name: string; session_id?: unknown; turn_id?: unknown; agent_id?: unknown; turn_trigger?: unknown; tool_input?: unknown; thread_source?: unknown;
};

function humanPrincipal(principal: unknown) {
  const user = principal as { userId?: unknown; id?: unknown } | null;
  return isCreationPrincipal(principal, Number(user?.userId ?? user?.id));
}

/** Creation must come from the current interactive main turn, even in bypass. */
export function creationAllowed(origin: CodexMemberOrigin, payload: Partial<MemberHook>, userId: unknown) {
  const run = origin.peerRun();
  return Boolean(run?.sessionId && run.hookArmed && run.userId === userId && isCreationPrincipal(origin.principal, run.userId)
    && !origin.signal.aborted && !run.peerWoken && run.peerHop === 0 && run.foreignSenders?.().length === 0
    && payload.agent_id == null && payload.thread_source !== 'subagent' && payload.turn_trigger === undefined
    && payload.session_id === run.sessionId && typeof payload.turn_id === 'string' && payload.turn_id
    && origin.currentTurnId(run.sessionId) === payload.turn_id);
}

/** B-2268: the only candidate for an explicit exception is the starter's own
 * App Server turn, joined by a report from that same member. Recheck the very
 * same live grant and report before asking, after approval and at the relay.
 * A clean run keeps the ordinary policy, even if a report arrives later. */
export function classifyPeerClose(origin: CodexMemberOrigin, payload: MemberHook, sessionId: string | null, userId: unknown) {
  const run = origin.peerRun();
  if (!run || run.peerWoken) return 'deny';
  if (run.peerHop === 0) return undefined;
  const principal = origin.principal as { id?: unknown; userId?: unknown; authenticationKind?: unknown } | null;
  const { peerHop, parentId, chainId } = run;
  if (!sessionId || payload.session_id !== sessionId || typeof payload.turn_id !== 'string' || !payload.turn_id
    || payload.agent_id != null || payload.turn_trigger !== undefined || !parentId || !chainId || !(peerHop > 0)
    || !principal || (principal.authenticationKind !== 'session' && principal.authenticationKind !== 'device_session')
    || userId !== run.userId || Number(principal.userId ?? principal.id) !== userId
    || parseSessionControlInput(payload.tool_input)?.action !== 'close'
    || Object.keys(payload.tool_input as object).some(key => !['action', 'session_ids', 'reason'].includes(key))) return 'deny';
  return (expectedRun: PeerRunState = run) => expectedRun === run && origin.peerRun() === run
    && !origin.signal.aborted && run.hookArmed && !run.peerWoken && run.foreignSenders?.().length === 0
    && run.peerHop === peerHop && run.parentId === parentId && run.chainId === chainId && run.sessionId === sessionId
    && origin.currentTurnId(sessionId) === payload.turn_id;
}

/**
 * Why a call is not the member's own, or null. Checked at each call, because one process also runs
 * turns nobody typed: Codex sets `turn_trigger` on a goal's turn (a message sent meanwhile joins that
 * turn), and a sub-agent, possibly born in a peer-woken run, calls from a thread of its own.
 */
function originDenial(run: PeerRunState, origin: RunOrigin, call: { tool: string; input: unknown; meta: unknown }) {
  if (run.peerWoken) return 'hop_denied';
  const turn = TURN_METADATA.safeParse(call.meta).data?.['x-codex-turn-metadata'];
  if (origin.signal.aborted || run.foreignSenders?.().length || !turn
    || turn.turn_trigger !== undefined || turn.thread_id !== run.sessionId) return run.peerHop ? 'hop_denied' : 'origin_denied';
  if (run.peerHop !== 0) {
    // No fallback to a clean-run approval, including one issued just before this report.
    const approved = call.tool === SESSION_CONTROL_DEFINITION.name && parseSessionControlInput(call.input)?.action === 'close'
      && turn.thread_source !== 'subagent' && turn.agent_id == null && (turn.session_id === undefined || turn.session_id === run.sessionId)
      && origin.consumePeerClose?.(run, turn.turn_id, call.input);
    return approved ? null : 'hop_denied';
  }
  return origin.consumeApproval?.(call.tool, turn.turn_id, call.input) ? null : 'origin_denied';
}

// Consume once on entry, then recheck the live origin on every subsequent
// authorization (including the last check before a child's provider launch).
function creationTools(origin: RunOrigin): NonNullable<RelayRunInput['memberTools']> {
  if (!origin.currentTurnId || !humanPrincipal(origin.principal)) return [];
  return CREATION_DEFINITIONS.map(({ name, description, inputSchema }) => ({
    definition: { name, description, inputSchema },
    call: (run, input, meta) => {
      const turn = TURN_METADATA.safeParse(meta).data?.['x-codex-turn-metadata'];
      const denied = !turn || turn.thread_source === 'subagent' || turn.agent_id != null
        || (turn.session_id !== undefined && turn.session_id !== run.sessionId)
        ? 'origin_denied' : originDenial(run, origin, { tool: name, input, meta });
      return handleCreation(name, input, {
        userId: run.userId, principal: origin.principal, liveSessionId: () => run.sessionId, permissionMode: run.permissionMode,
        originDenial: () => {
          if (denied) return denied;
          if (!turn || !run.sessionId || origin.currentTurnId?.(run.sessionId) !== turn.turn_id) return 'origin_denied';
          if (run.peerHop !== 0 || run.peerWoken) return 'hop_denied';
          return origin.signal.aborted || !run.hookArmed || run.foreignSenders?.().length !== 0 ? 'origin_denied' : null;
        },
      });
    },
  }));
}

/**
 * The privileged tools of the member who started this interactive turn. None without
 * `consumeApproval`: then no hook of Nassaj decides this run's tool calls.
 */
export function codexMemberTools(origin: RunOrigin, allowVendor: boolean): RelayRunInput['memberTools'] {
  const { principal } = origin;
  if (!principal || !origin.consumeApproval) return undefined;
  const tools: NonNullable<RelayRunInput['memberTools']>[number][] = [{
    definition: SESSION_CONTROL_DEFINITION,
    call: (run, input, meta) => createControlSessionsHandler({
      userId: run.userId, principal, liveSessionId: () => run.sessionId,
      originDenial: () => originDenial(run, origin, { tool: SESSION_CONTROL_DEFINITION.name, input, meta }),
    })(input),
  }];
  if (allowVendor) tools.push({
    definition: { name: VENDOR_TOOL, description: VENDOR_DESCRIPTION, inputSchema: z.toJSONSchema(VENDOR_INPUT) },
    call: async (run, input, meta) => {
      const parsed = VENDOR_INPUT.safeParse(input);
      if (!parsed.success || !run.userId || originDenial(run, origin, { tool: VENDOR_TOOL, input, meta })
        || !getSessionControlDependencies().isPrincipalCurrent(principal, run.userId)) {
        return { content: [{ type: 'text', text: 'refused: vendor delegation unavailable' }], isError: true };
      }
      const { provider, prompt, model, max_tokens } = parsed.data;
      return createVendorDelegateHandler(run.userId)({ provider, prompt, model, max_tokens });
    },
  });
  return [...tools, ...creationTools(origin)];
}
