/**
 * credential-picker.view — which credential serves a harness's models, and what else the member
 * may choose there (ADR-273 §4, `GET /api/providers/:provider/models`).
 *
 * Read-only and self-scoped: own credentials and usable shared ones, a pin only of the caller's own
 * turns, never a key, never the account email of someone else's credential (owner answer Q2).
 */
import { credentialExtrasDb, credentialRegistryDb, userDb } from '@/modules/database/index.js';
import type { NamedCredentialRow } from '@/modules/database/index.js';
import { primaryCredentialId, resolveCredentialChoice, type CredentialHandle } from '@/services/isolation/credential-choice.js';
import { requirementUnitOf } from '@/services/isolation/credential-extras.js';
import { credentialRequirementOf, primaryCredentialLinked } from '@/services/isolation/credential-gate.js';
import { isGrantableKey } from '@/services/isolation/credential-principal.js';
import { credentialRefField, type CredentialRef } from '@/services/isolation/credential-ref.js';
import { CREDENTIAL_REJECTED } from '@/services/isolation/credential-rejection.js';
import { sessionRefusal } from '@/services/isolation/session-refusals.js';
import { AppError } from '@/shared/utils.js';

import { extraKeyDeliverable } from './credential-secret.writer.js';
import { formerShareLabel, implicitPrimary, isLinked, kindOf, labelOf, ownRows, type CredentialItem } from './named-credentials.view.js';
import { credentialSwitchingOf, type CredentialSwitching } from './session-credential.service.js';

type PickerRow = NamedCredentialRow & { sharedBy: { userId: number; username: string } | null };

export type PickerCredential = Pick<CredentialItem, 'id' | 'unit' | 'kind' | 'label' | 'labelSource' | 'isPrimary'> & {
  isOwn: boolean;
  owner: { userId: number; username: string } | null;
  /** `lost`: it can no longer be used (`reason`); `delivery_off`: this node cannot deliver it now. */
  state: 'usable' | 'not_linked' | 'lost' | 'delivery_off';
  reason?: string;
};

export type PickerCredentials = {
  credentials: PickerCredential[];
  /** The credential the models belong to and a turn would run on, or would have run on when it is lost. */
  activeCredentialId: string;
  activeSource: 'request' | 'session' | 'default' | 'own_primary';
  /** Only when the active one is lost: what a turn runs on instead, or null when it is refused. */
  fallbackCredentialId?: string | null;
  switching: CredentialSwitching;
  /** Models another credential serves, or none at all (null). Absent when the active one serves every model. */
  modelCredentialIds?: Record<string, string | null>;
  /** The caller's last turn in this chat was refused by the provider: the fields of its error frame. */
  rejected?: { code: string; reason?: string; credential?: CredentialRef };
};

export type PickerQuery = { userId: number; provider: string; body?: string | null; sessionId?: string | null; credentialId?: string | null };

/** The unit a picker group spends, whether only own credentials may serve it, and the choice in force. */
export type PickerSelection = { unit: string; ownOnly: boolean; switching: CredentialSwitching; query: PickerQuery; handle: CredentialHandle };

/** What a model of the member's own local server spends: no credential at all. */
const LOCAL_UNIT = 'local';

const refuse = (statusCode: number, code: string, message: string): AppError => new AppError(message, { code, statusCode });

/** Every credential of `unit` the member may choose: own first, then shared ones grouped by who shares them. */
export function selectableRows(userId: number, unit: string, ownOnly: boolean): PickerRow[] {
  const mine = ownRows(userId).filter((row) => requirementUnitOf(row.unit) === unit).map((row) => ({ ...row, sharedBy: null }));
  if (ownOnly) return mine;
  const shared = credentialExtrasDb.listShared(userId)
    .filter((row) => requirementUnitOf(row.unit) === unit && row.declinedAt === null)
    .map((row) => ({ ...row, sharedBy: { userId: row.ownerUserId, username: userDb.getUserById(row.ownerUserId)?.username ?? `#${row.ownerUserId}` } }));
  return [...mine, ...shared.sort((a, b) => a.sharedBy.username.localeCompare(b.sharedBy.username) || a.seq - b.seq)];
}

function stateOf(userId: number, row: PickerRow, unit: string, ownOnly: boolean): Pick<PickerCredential, 'state' | 'reason'> {
  if (!row.isPrimary && row.kind === 'api_key' && !extraKeyDeliverable(row.unit)) return { state: 'delivery_off', reason: 'delivery_unavailable' };
  if (!isLinked(row)) return { state: 'not_linked', reason: row.sharedBy ? 'grantor_not_linked' : 'own_not_linked' };
  const lost = resolveCredentialChoice({ user: userId, unit, requestedCredentialId: row.id, ownOnly })?.selectionLost;
  return lost ? { state: 'lost', reason: lost.reason } : { state: 'usable' };
}

const toPickerItem = (row: PickerRow, state: Pick<PickerCredential, 'state' | 'reason'>): PickerCredential => {
  const kind = kindOf(row);
  return {
    id: row.id, unit: row.unit, kind, ...labelOf(row, kind, row.sharedBy === null), isPrimary: row.isPrimary,
    isOwn: row.sharedBy === null, owner: row.sharedBy, ...state,
  };
};

/** A credential a chat still names after it was deleted or its sharing ended (then without its name). */
function lostItem(userId: number, unit: string, id: string, ownerId: number | null, reason: string): PickerCredential {
  const row = credentialExtrasDb.describeFor(id, userId)
    ?? { ...implicitPrimary(ownerId ?? userId, unit), id, isPrimary: id.startsWith('p'), formerShare: ownerId !== null && ownerId !== userId };
  const owner = row.ownerUserId === userId ? null : { userId: row.ownerUserId, username: userDb.getUserById(row.ownerUserId)?.username ?? `#${row.ownerUserId}` };
  return { ...toPickerItem({ ...row, sharedBy: owner }, { state: 'lost', reason }), ...(row.formerShare ? formerShareLabel(row.unit) : {}) };
}

/** Refuses a credential that is not one of the group's choices; a foreign or hidden one is a plain 404. */
export function assertSelectable(userId: number, unit: string, ownOnly: boolean, credentialId: string): void {
  if (selectableRows(userId, unit, ownOnly).some((row) => row.id === credentialId)) return;
  const elsewhere = ownRows(userId).some((row) => row.id === credentialId);
  if (elsewhere) throw refuse(400, 'CREDENTIAL_UNIT_MISMATCH', 'This credential belongs to another provider.');
  throw refuse(404, 'CREDENTIAL_NOT_FOUND', 'No such credential.');
}

/**
 * The credential a picker group shows: the one asked for, else the chat's pin, else the member's
 * default, else their own first. Null when the group spends no credential of the registry.
 */
export function selectPickerCredential(query: PickerQuery): PickerSelection | null {
  const { userId, provider, body = null, credentialId = null } = query;
  const requirement = body && body !== provider
    ? credentialRequirementOf({ actor: userId, provider: body, clientEngine: provider })
    : credentialRequirementOf({ actor: userId, provider });
  if (!requirement?.choosable) return null;
  const { unit, ownOnly } = requirement;
  if (credentialId !== null) assertSelectable(userId, unit, ownOnly, credentialId);
  const handle = resolveCredentialChoice({
    user: userId, unit, ownOnly, requestedCredentialId: credentialId, sessionId: credentialId === null ? query.sessionId : null,
  });
  return handle && { unit, ownOnly, switching: credentialSwitchingOf(body ?? provider), query, handle };
}

/** The credential the choice NAMES: a lost one keeps its id, the handle then being the member's own. */
function namedCredentialId({ query, unit, handle }: PickerSelection): string {
  if (!handle.selectionLost) return handle.credentialId;
  const named = handle.source === 'session'
    ? credentialRegistryDb.getPin(String(query.sessionId), query.userId, unit)
    : query.credentialId ?? credentialRegistryDb.getDefault(query.userId, unit);
  return named ?? handle.credentialId;
}

/** What a turn runs on when the named credential is lost: own primary, unless the loss refuses it. */
function fallbackOf({ query, unit, handle }: PickerSelection): string | null {
  const refused = handle.selectionLost?.reason === 'selected_credential_unavailable' || !primaryCredentialLinked(unit, query.userId);
  return refused ? null : handle.credentialId;
}

/** The models the group's credential does not serve, with the member's own key that does, or null for none. */
function modelCredentials(userId: number, provider: string, groupUnit: string, models: string[]): Record<string, string | null> {
  return Object.fromEntries(models.flatMap((model) => {
    const requirement = credentialRequirementOf({ actor: userId, provider, model });
    if (!requirement || requirement.choosable) return [];
    const spendsNone = requirement.unit === groupUnit || requirement.unit === LOCAL_UNIT;
    return [[model, spendsNone ? null : primaryCredentialId(userId, requirement.unit)]];
  }));
}

/** The refusal of the caller's last turn in the chat, when it is about a credential of this group. */
function rejectedOf({ query: { userId, sessionId } }: PickerSelection, credentials: PickerCredential[]): Pick<PickerCredentials, 'rejected'> {
  const refusal = sessionId ? sessionRefusal(sessionId, userId) : null;
  if (!refusal || !credentials.some((row) => row.id === refusal.credentialId)) return {};
  return {
    rejected: {
      code: CREDENTIAL_REJECTED, ...(refusal.reason ? { reason: refusal.reason } : {}),
      ...credentialRefField('credential', refusal.credentialId, userId),
    },
  };
}

/** The picker data of one group, beside its `models` (option values). */
export function buildPickerCredentials(selection: PickerSelection, models: string[]): PickerCredentials {
  const { unit, ownOnly, switching, query: { userId, provider }, handle } = selection;
  const activeCredentialId = namedCredentialId(selection);
  const rows = selectableRows(userId, unit, ownOnly).filter((row) => switching !== 'none' || row.id === activeCredentialId);
  const credentials = rows.map((row) => toPickerItem(row, stateOf(userId, row, unit, ownOnly)));
  const lost = handle.selectionLost;
  if (lost && !rows.some((row) => row.id === activeCredentialId)) {
    credentials.push(lostItem(userId, unit, activeCredentialId, lost.ownerUserId, lost.reason));
  }
  const elsewhere = modelCredentials(userId, provider, unit, models);
  for (const id of new Set(Object.values(elsewhere))) {
    const servedBy = id?.slice(id.indexOf('-') + 1);
    if (servedBy) credentials.push(toPickerItem({ ...ownPrimaryRow(userId, servedBy), sharedBy: null }, { state: 'usable' }));
  }
  return {
    credentials, activeCredentialId, activeSource: handle.source ?? 'own_primary', switching,
    ...(lost ? { fallbackCredentialId: fallbackOf(selection) } : {}),
    ...(Object.keys(elsewhere).length > 0 ? { modelCredentialIds: elsewhere } : {}),
    ...rejectedOf(selection, credentials),
  };
}

/** The member's own first credential of a unit, with the name they gave it (the Qwen plan has none). */
const ownPrimaryRow = (userId: number, unit: string): NamedCredentialRow =>
  (isGrantableKey(unit) ? ownRows(userId).find((row) => row.isPrimary && row.unit === unit) : undefined) ?? implicitPrimary(userId, unit);
