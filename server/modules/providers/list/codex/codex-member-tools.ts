import { z } from 'zod';

import type { PeerRunState, RelayRunInput } from '@/modules/peer-relay/index.js';
import {
  createControlSessionsHandler, getSessionControlDependencies, SESSION_CONTROL_DEFINITION,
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
  /** Whether Claude's rules allowed exactly this call; each allowed call answers true once. */
  consumeApproval: ((tool: string, turnId: string, input: unknown) => boolean) | undefined;
};

/**
 * Why a call is not the member's own, or null. Checked at each call, because one process also runs
 * turns nobody typed: Codex sets `turn_trigger` on a goal's turn (a message sent meanwhile joins that
 * turn), and a sub-agent, possibly born in a peer-woken run, calls from a thread of its own.
 */
function originDenial(run: PeerRunState, { signal, consumeApproval }: RunOrigin, call: { tool: string; input: unknown; meta: unknown }) {
  if (run.peerWoken || run.peerHop !== 0) return 'hop_denied';
  if (signal.aborted || run.foreignSenders?.().length) return 'origin_denied';
  const turn = TURN_METADATA.safeParse(call.meta).data?.['x-codex-turn-metadata'];
  if (!turn || turn.turn_trigger !== undefined || turn.thread_id !== run.sessionId) return 'origin_denied';
  return consumeApproval?.(call.tool, turn.turn_id, call.input) ? null : 'origin_denied';
}

/**
 * The privileged tools of the member who started this interactive turn. None without
 * `consumeApproval`: then no hook of Nassaj decides this run's tool calls.
 */
export function codexMemberTools(origin: RunOrigin, allowVendor: boolean): RelayRunInput['memberTools'] {
  const { principal } = origin;
  if (!principal || !origin.consumeApproval) return undefined;
  const tools: NonNullable<RelayRunInput['memberTools']> = [{
    definition: SESSION_CONTROL_DEFINITION,
    call: (run, input, meta) => createControlSessionsHandler({
      userId: run.userId, principal, liveSessionId: () => run.sessionId,
      originDenial: () => originDenial(run, origin, { tool: SESSION_CONTROL_DEFINITION.name, input, meta }),
    })(input),
  }];
  if (!allowVendor) return tools;
  return [...tools, {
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
  }];
}
