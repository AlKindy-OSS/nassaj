/**
 * ADR-249 §2, §7–8: the chokepoint step. Decides, before the ingress claim,
 * whether this send carries session excerpts and returns the exact delivered
 * text; a retry reuses the stored delivered text and never re-expands (M3).
 */
import type { DeliveredIngress } from '@/modules/database/index.js';
import type { SessionExcerptRef } from '@/shared/types.js';

import { EXCERPT_MAX_SOURCES } from '../../../shared/session-excerpt.contract.js';

import { isSessionIdShape } from './session-excerpt.detect.js';
import type { SessionExcerptCore } from './session-excerpt.service.js';

export type ExcerptGateInput = {
  command: string;
  options: unknown;
  /** True when the dispatching principal is an interactive human (mentionOriginForPrincipal). */
  interactive: boolean;
  principal: unknown;
  senderUserId: number | null;
  requesterSessionId: string | null;
  requesterProjectPath: string;
  clientMsgId: string | null;
  findDelivered: (clientMsgId: string, userId: number) => DeliveredIngress | null;
};

export type ExcerptGateResult =
  | { kind: 'plain' }
  | { kind: 'refused'; code: string }
  | { kind: 'delivered'; delivered: string; refs: SessionExcerptRef[] };

const MAX_INCLUDE_ENTRIES = 16;
const SCHEDULED_CREDENTIAL = 'scheduled-message:';

/** `options.excerptInclude`: absent → [], a bounded array of id-shaped strings → it, else null (invalid). */
export function readExcerptInclude(options: unknown): string[] | null {
  const value = (options as { excerptInclude?: unknown } | null)?.excerptInclude;
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_INCLUDE_ENTRIES || !value.every(isSessionIdShape)) return null;
  return [...new Set(value)];
}

/**
 * M2: an interactive human send, or a scheduled message firing under its
 * author (internal_service + `scheduled-message:` credential). Peer relay and
 * every other service principal are refused.
 */
export function isExcerptSenderAllowed(interactive: boolean, principal: unknown): boolean {
  if (interactive) return true;
  const p = principal as { authenticationKind?: unknown; authenticationCredentialId?: unknown } | null;
  return p?.authenticationKind === 'internal_service'
    && typeof p.authenticationCredentialId === 'string'
    && p.authenticationCredentialId.startsWith(SCHEDULED_CREDENTIAL);
}

/** The delivered string for every provider: wrappers, a blank line, then the typed text. */
export function joinDelivered(wrappers: readonly string[], typed: string): string {
  return `${wrappers.join('\n\n')}\n\n${typed}`;
}

/** M3: a stored attempt is reused byte-for-byte; only a `not_started` one re-checks read access. */
function reuseStored(core: SessionExcerptCore, input: ExcerptGateInput, stored: DeliveredIngress,
  senderUserId: number): ExcerptGateResult {
  if (!stored.deliveredContent) return { kind: 'plain' };
  if (stored.lifecycleStatus === 'not_started') {
    const code = core.recheck({
      requesterSessionId: input.requesterSessionId, requesterProjectPath: input.requesterProjectPath,
      senderUserId, clientMsgId: input.clientMsgId, refs: stored.excerptRefs,
    });
    if (code) return { kind: 'refused', code };
  }
  return { kind: 'delivered', delivered: stored.deliveredContent, refs: stored.excerptRefs };
}

/**
 * Runs the excerpt step. Never throws: an internal failure is the
 * `excerpt_unavailable` refusal. A retry whose stored attempt carries delivered
 * text reuses it even when this send omits `excerptInclude` (M3).
 */
export async function prepareExcerptDelivery(core: SessionExcerptCore, input: ExcerptGateInput): Promise<ExcerptGateResult> {
  const include = readExcerptInclude(input.options);
  if (include === null) return { kind: 'refused', code: 'invalid_excerpt_include' };
  const allowed = isExcerptSenderAllowed(input.interactive, input.principal) && input.senderUserId !== null;
  if (include.length > 0 && !allowed) return { kind: 'refused', code: 'excerpt_sender_not_allowed' };
  if (include.length > EXCERPT_MAX_SOURCES) return { kind: 'refused', code: 'excerpt_too_large' };
  if (!allowed || input.senderUserId === null) return { kind: 'plain' };
  const senderUserId = input.senderUserId;
  try {
    const stored = input.clientMsgId ? input.findDelivered(input.clientMsgId, senderUserId) : null;
    if (stored) return reuseStored(core, input, stored, senderUserId);
    if (include.length === 0) return { kind: 'plain' };
    const resolution = await core.resolve({
      requesterSessionId: input.requesterSessionId, requesterProjectPath: input.requesterProjectPath,
      senderUserId, clientMsgId: input.clientMsgId, command: input.command, include,
    });
    if (resolution.kind === 'none') return { kind: 'plain' };
    if (resolution.kind === 'refused') return resolution;
    return { kind: 'delivered', delivered: joinDelivered(resolution.wrappers, input.command), refs: resolution.refs };
  } catch (error) {
    console.error('session_excerpt_failed', { error: error instanceof Error ? error.name : 'unknown' });
    return { kind: 'refused', code: 'excerpt_unavailable' };
  }
}
