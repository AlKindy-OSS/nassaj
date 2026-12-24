/**
 * ADR-273 P3 — the typed refusals of a turn about WHICH credential it runs on. Nothing was
 * started, so the message stays in its outbox card with one way forward.
 */
import { CREDENTIAL_NOT_LINKED, type CredentialNotLinkedInfo } from '../credential-link/credentialNotLinked';

import { readCredentialRef, type CredentialRef } from './credentialRef';
import { CREDENTIAL_REJECTED, sentCredentialId } from './credentialTurns';

export type CredentialRefusalKind = 'pinMismatch' | 'needsNewChat' | 'unavailable' | 'undeliverable' | 'mustChoose' | 'rejected';

export type CredentialChoiceRefusal = {
  kind: CredentialRefusalKind;
  /** The chat's own credential (`pinMismatch`), or the one a new chat would run on (`needsNewChat`). */
  credentialId: string | null;
  /** The one the message was meant for, when known; for the last two kinds, the one that failed. */
  sentCredentialId?: string | null;
  /** Why the chosen credential cannot be used (`unavailable`), as the picker names it, or why the pin differs. */
  reason?: string;
  /** The account that stopped working or was refused, named by the server. */
  account?: CredentialRef | null;
  /** `rejected`: the provider's own words. */
  detail?: string | null;
};

export const CREDENTIAL_SWITCH_NEEDS_NEW_CHAT = 'CREDENTIAL_SWITCH_NEEDS_NEW_CHAT';

const textOf = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);

/** Nothing was chosen before; any other reason speaks of a choice that failed. */
const MUST_CHOOSE = new Set<unknown>(['must_choose_credential', 'not_linked']);

const asksToChoose = (credential: Record<string, unknown> | undefined): boolean =>
  credential?.reason === 'selected_credential_unavailable'
  || Boolean(credential?.lostCredential)
  || (Array.isArray(credential?.actions) && credential.actions.includes('choose_credential'));

/** The refusal in renderable form, or null when the frame carries another code. */
export function readCredentialChoiceRefusal(frame: unknown): CredentialChoiceRefusal | null {
  const { code, credential, clientMsgId, pinnedCredentialId, reason } = (frame ?? {}) as {
    code?: unknown; credential?: Record<string, unknown>; clientMsgId?: unknown; pinnedCredentialId?: unknown; reason?: unknown;
  };
  const sent = textOf(credential?.requestedCredentialId) ?? sentCredentialId(clientMsgId);
  const failed = sent ?? textOf(pinnedCredentialId);
  switch (code) {
    case 'CREDENTIAL_PIN_MISMATCH':
      return { kind: 'pinMismatch', credentialId: textOf(credential?.pinnedCredentialId), sentCredentialId: sent, reason: textOf(credential?.reason) ?? undefined };
    case CREDENTIAL_SWITCH_NEEDS_NEW_CHAT:
      return { kind: 'needsNewChat', credentialId: textOf(credential?.credentialId) };
    case 'CREDENTIAL_DELIVERY_UNSUPPORTED':
      return { kind: 'undeliverable', credentialId: null, sentCredentialId: failed };
    case CREDENTIAL_NOT_LINKED:
      // Only when the member's own choice is what failed; "nothing is linked" has its own notice.
      if (!asksToChoose(credential)) return null;
      return {
        kind: MUST_CHOOSE.has(credential?.reason) ? 'mustChoose' : 'unavailable',
        credentialId: null, sentCredentialId: failed, reason: textOf(credential?.reason) ?? undefined,
        account: readCredentialRef(credential?.lostCredential),
      };
    case CREDENTIAL_REJECTED: {
      const account = readCredentialRef(credential);
      return { kind: 'rejected', credentialId: null, sentCredentialId: account?.id ?? null, account, detail: textOf(reason) };
    }
    default:
      return null;
  }
}

/** The older "not linked" refusal, for a member who has accounts to choose from. */
export const asChoiceRefusal = ({ reason }: Pick<CredentialNotLinkedInfo, 'reason'>): CredentialChoiceRefusal => ({
  kind: reason === 'not_linked' ? 'mustChoose' : 'unavailable', credentialId: null, sentCredentialId: null, reason,
});
