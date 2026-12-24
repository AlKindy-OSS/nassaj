/**
 * session-credential.service — moves an existing chat to another credential of its writer
 * (ADR-273 §3.3, `PUT /api/providers/:provider/sessions/:sessionId/credential`): the only way a pin
 * changes. The route already proved the session write mandate; this checks the credential.
 */
import { resolveCredentialChoice } from '@/services/isolation/credential-choice.js';
import { requirementUnitOf } from '@/services/isolation/credential-extras.js';
import { credentialRequirementOf, credentialToStore, primaryCredentialLinked } from '@/services/isolation/credential-gate.js';
import { multiCredentialsEnabled } from '@/services/isolation/multi-credentials-flag.js';
import { moveSessionPin } from '@/services/isolation/session-credential-pin.js';
import { AppError } from '@/shared/utils.js';

import { codexCredentialIdForSessionFile } from '../list/codex/codex-home.js';

import { credentialOpenTo, type CredentialCaller } from './named-credentials.service.js';

/** The session row fields this needs. */
type SwitchSession = { session_id: string; provider: string; jsonl_path: string | null };

/**
 * What a member may do with the credential of a harness's chat. `free`: choose it, and move a chat
 * to another one; `new_chat_only`: choose it for a new chat (a Codex rollout stays in the home it
 * started in, L5); `none`: one credential, no choice (§3.6). A harness is listed only once its pin
 * point is proven by a test (condition P3).
 */
export type CredentialSwitching = 'free' | 'new_chat_only' | 'none';

const SWITCHING: Readonly<Record<string, CredentialSwitching>> = Object.freeze({
  claude: 'free', glm: 'free', deepseek: 'free', dsh: 'free', codex: 'new_chat_only',
});

export const credentialSwitchingOf = (provider: string): CredentialSwitching => SWITCHING[provider] ?? 'none';

const refuse = (statusCode: number, code: string, message: string, details?: Record<string, unknown>): AppError =>
  new AppError(message, { code, statusCode, ...(details ? { details } : {}) });

/** The storage unit a chat's turns spend, and whether only the member's own credentials may serve it. */
function requirementOf(userId: number, session: SwitchSession): { unit: string; ownOnly: boolean } {
  const requirement = credentialSwitchingOf(session.provider) === 'none'
    ? null
    : credentialRequirementOf({ actor: userId, provider: session.provider, sessionId: session.session_id });
  if (!requirement?.choosable) {
    throw refuse(409, 'CREDENTIAL_CHOICE_UNSUPPORTED', 'This provider runs on one credential; there is nothing to choose.');
  }
  return requirement;
}

/** Refuses a credential the member may not use, or that cannot run now. */
function assertUsable(caller: CredentialCaller, credentialId: string, { unit, ownOnly }: { unit: string; ownOnly: boolean }): void {
  const row = credentialOpenTo(caller, credentialId);
  if (requirementUnitOf(row.unit) !== unit) {
    throw refuse(400, 'CREDENTIAL_UNIT_MISMATCH', 'This credential belongs to another provider.');
  }
  const choice = resolveCredentialChoice({ user: caller.userId, unit, requestedCredentialId: credentialId, ownOnly });
  const linked = !row.isPrimary || primaryCredentialLinked(unit, row.ownerUserId);
  if (choice?.credentialId !== credentialId || choice.selectionLost || !linked) {
    throw refuse(409, 'CREDENTIAL_NOT_USABLE', 'This credential cannot be used right now. Link it or choose another one.', {
      reason: choice?.selectionLost?.reason ?? 'not_linked',
    });
  }
}

/** A Codex chat may only be pinned to the credential it already lives on. */
function assertNotCodexSwitch(caller: CredentialCaller, session: SwitchSession, credentialId: string): void {
  if (credentialSwitchingOf(session.provider) !== 'new_chat_only') return;
  const recorded = session.jsonl_path ? codexCredentialIdForSessionFile(session.jsonl_path) : null;
  const current = recorded
    ?? resolveCredentialChoice({ user: caller.userId, unit: session.provider, sessionId: session.session_id })?.credentialId;
  if (current === credentialId) return;
  throw refuse(409, 'CREDENTIAL_SWITCH_NEEDS_NEW_CHAT', 'This chat stays on the credential it started on. Start a new chat on the other one.', {
    action: 'start_new_chat', credentialId,
  });
}

/** Pins one chat of the caller to `credentialId`; it takes effect at the chat's next turn. */
export function switchSessionCredential(caller: CredentialCaller, session: SwitchSession, credentialId: unknown) {
  if (!multiCredentialsEnabled()) {
    throw refuse(409, 'MULTI_CREDENTIALS_OFF', 'Named credentials are not turned on for this installation.');
  }
  if (typeof credentialId !== 'string' || credentialId === '') {
    throw refuse(400, 'CREDENTIAL_BODY_INVALID', 'credentialId is required.');
  }
  const requirement = requirementOf(caller.userId, session);
  assertUsable(caller, credentialId, requirement);
  assertNotCodexSwitch(caller, session, credentialId);
  moveSessionPin({ sessionId: session.session_id, userId: caller.userId, unit: requirement.unit, credentialId });
  return { sessionId: session.session_id, provider: session.provider, unit: requirement.unit, credentialId };
}

/**
 * The credential a scheduled message stores (§3.5, M5): the one the member picked for the new chat,
 * checked as a switch is, else the one their turn would run on now.
 * @param sessionId the chat it is sent in, or null when it opens a new one
 * @throws {AppError} for a picked credential they may not use, or that cannot run now
 */
export function scheduledCredentialOf(
  userId: number, provider: string, sessionId: string | null, { model = null, requested }: { model?: string | null; requested?: unknown } = {},
): string | null {
  if (requested === undefined) return credentialToStore({ actor: userId, provider, sessionId, model });
  const requirement = credentialSwitchingOf(provider) === 'none' ? null : credentialRequirementOf({ actor: userId, provider, sessionId, model });
  if (!requirement?.choosable) {
    throw refuse(409, 'CREDENTIAL_CHOICE_UNSUPPORTED', 'This provider runs on one credential; there is nothing to choose.');
  }
  assertUsable({ userId, ipAddress: null }, requested as string, requirement);
  return requested as string;
}
