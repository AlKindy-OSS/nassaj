/**
 * named-credentials.service — the changes behind `/api/credentials` (ADR-273 §5).
 *
 * SELF-SCOPED: the subject of every change is the caller. An owner changes, shares and removes
 * their OWN credentials; a grantee answers and chooses only what was shared with THEM. An id the
 * caller has no business with answers the same 404 as one that does not exist (S1). Every change
 * leaves an audit row with ids only (S9), and a change that moves a member onto another
 * credential ends their warm processes on the old one.
 */
import {
  auditLogDb,
  credentialExtrasDb,
  credentialGrantsDb,
  credentialRegistryDb,
  getConnection,
  userDb,
  type NamedCredentialRow,
} from '@/modules/database/index.js';
import { parsePrimaryCredentialId } from '@/services/isolation/credential-choice.js';
import { EXTRA_KEY_UNITS, extraCredentialLinked, isExtraCredentialId, requirementUnitOf } from '@/services/isolation/credential-extras.js';
import { neverHadCredential } from '@/services/isolation/credential-first-choice.js';
import { GRANTABLE_UNITS, credentialUnit } from '@/services/isolation/credential-principal.js';
import { multiCredentialsEnabled } from '@/services/isolation/multi-credentials-flag.js';
import { expireWarmProcessesOfCredential, terminateStaleWarmProcesses } from '@/services/isolation/warm-credential-processes.js';
import { AppError } from '@/shared/utils.js';

import { usesCodexDeviceAuth } from '../../../../shared/harness-capabilities.contract.js';

import { extraKeyDeliverable, removeCodexSubscription, removeExtraCredentialKey, setExtraCredentialKey, stageCodexSubscription } from './credential-secret.writer.js';
import { MAX_EXTRAS_PER_UNIT, buildCredentialsOverview, implicitPrimary, type CredentialsOverview, type OwnCredentialItem } from './named-credentials.view.js';
import { memberAccountChanged } from './provider-account-switch.service.js';
import { providerQuotaService } from './usage/provider-quota.service.js';

/** Who asks, and from where (for the audit row). */
export type CredentialCaller = { userId: number; ipAddress: string | null };

type AuditAction = Parameters<typeof auditLogDb.record>[0];

const MAX_NAME_LENGTH = 64;
/** Control, format (bidi and invisible) characters, lone surrogates and line separators. */
const UNSAFE_NAME = /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u;
/** The two joiners Persian, Urdu and Indic words are written with: allowed between letters only. */
const WORD_JOINER = /(?<=[\p{L}\p{M}])[\u200C\u200D](?=\p{L})/gu;

const refuse = (statusCode: number, code: string, message: string): AppError => new AppError(message, { code, statusCode });
const notFound = (): AppError => refuse(404, 'CREDENTIAL_NOT_FOUND', 'No such credential.');

const audit = (caller: CredentialCaller, action: AuditAction, metadata: Record<string, unknown>): void =>
  auditLogDb.record(action, { userId: caller.userId, metadata, ipAddress: caller.ipAddress });

/** Audit facts of one credential: ids and units, never its name. */
const facts = (row: NamedCredentialRow) => ({ credentialId: row.id, provider: requirementUnitOf(row.unit), ownerUserId: row.ownerUserId });

function assertEnabled(): void {
  if (!multiCredentialsEnabled()) {
    throw refuse(409, 'MULTI_CREDENTIALS_OFF', 'Named credentials are not turned on for this installation.');
  }
}

/** A credential by id, a primary with no stored row included; null for anything else. */
function findCredential(id: unknown): NamedCredentialRow | null {
  if (isExtraCredentialId(id)) return credentialExtrasDb.find(id as string);
  const primary = parsePrimaryCredentialId(id);
  if (!primary || !GRANTABLE_UNITS.includes(primary.unit)) return null;
  return credentialExtrasDb.find(id as string) ?? implicitPrimary(primary.ownerId, primary.unit);
}

function ownedBy(caller: CredentialCaller, id: unknown): NamedCredentialRow {
  const row = findCredential(id);
  if (!row || row.ownerUserId !== caller.userId) throw notFound();
  return row;
}

function ownCredential(caller: CredentialCaller, id: unknown): NamedCredentialRow {
  assertEnabled();
  return ownedBy(caller, id);
}

/** Deleting a stored extra stays possible while the feature is off, as an ADR-200 key does. */
const ownExtraToRemove = (caller: CredentialCaller, id: unknown): NamedCredentialRow =>
  (isExtraCredentialId(id) ? ownedBy(caller, id) : ownExtra(caller, id));

function ownExtra(caller: CredentialCaller, id: unknown): NamedCredentialRow {
  const row = ownCredential(caller, id);
  if (row.isPrimary) {
    throw refuse(409, 'CREDENTIAL_IS_PRIMARY', 'Your first credential is linked and unlinked in the provider settings.');
  }
  return row;
}

/** A credential shared with the caller by an active owner (declined ones included). */
function sharedCredential(caller: CredentialCaller, id: unknown) {
  assertEnabled();
  const row = credentialExtrasDb.listShared(caller.userId).find((candidate) => candidate.id === id);
  if (!row) throw notFound();
  return row;
}

/**
 * A credential the caller owns, or that is shared with them; the same 404 for anything else (S1).
 */
export function credentialOpenTo(caller: CredentialCaller, id: unknown): NamedCredentialRow & { declinedAt?: string | null } {
  const own = findCredential(id);
  return own?.ownerUserId === caller.userId ? own : sharedCredential(caller, id);
}

/** Trimmed name, or null to clear it. Invisible and control characters are refused (S10). */
function readDisplayName(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const name = typeof value === 'string' ? value.trim().normalize('NFC') : '';
  if (name === '' || [...name].length > MAX_NAME_LENGTH || UNSAFE_NAME.test(name.replace(WORD_JOINER, ''))) {
    throw refuse(400, 'CREDENTIAL_NAME_INVALID', 'A name has 1 to 64 characters and no invisible or control characters.');
  }
  return name;
}

function assertNameFree(ownerUserId: number, unit: string, name: string | null, exceptId: string | null): void {
  if (name !== null && credentialExtrasDb.nameTaken(ownerUserId, unit, name, exceptId)) {
    throw refuse(409, 'CREDENTIAL_NAME_TAKEN', 'You already have a credential with this name.');
  }
}

function readUserId(value: unknown): number {
  const id = typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value)) ? Number(value) : NaN;
  if (!Number.isSafeInteger(id) || id <= 0) throw refuse(400, 'CREDENTIAL_GRANTEE_INVALID', 'Invalid user id.');
  return id;
}

/** The wanted grantee set; one invalid member refuses the whole request. */
function readGranteeSet(caller: CredentialCaller, value: unknown): Set<number> {
  if (!Array.isArray(value)) throw refuse(400, 'CREDENTIAL_BODY_INVALID', 'userIds must be an array.');
  const wanted = new Set(value.map(readUserId));
  for (const id of wanted) {
    if (id === caller.userId || !userDb.getUserById(id)) {
      throw refuse(400, 'CREDENTIAL_GRANTEE_INVALID', 'Only other active members can receive a credential.');
    }
  }
  return wanted;
}

const grant = (row: NamedCredentialRow, granteeId: number): boolean => (row.isPrimary
  ? credentialGrantsDb.grant(row.ownerUserId, granteeId, row.unit)
  : credentialExtrasDb.grantExtra(row.id, granteeId, requirementUnitOf(row.unit)));

const revoke = (row: NamedCredentialRow, granteeId: number): boolean => (row.isPrimary
  ? credentialGrantsDb.revoke(row.ownerUserId, granteeId, row.unit)
  : credentialExtrasDb.revokeExtra(row.id, granteeId));

const answer = (row: NamedCredentialRow, granteeId: number, declined: boolean): boolean => (row.isPrimary
  ? credentialGrantsDb.setDeclined(row.ownerUserId, granteeId, row.unit, declined)
  : credentialExtrasDb.setExtraDeclined(row.id, granteeId, declined));

/** Audits one ended grant and stops what the member still runs on it. */
function afterRevoke(caller: CredentialCaller, row: NamedCredentialRow, granteeId: number): void {
  audit(caller, 'credential_grant_revoked', { ...facts(row), granteeUserId: granteeId });
  terminateStaleWarmProcesses({ userId: granteeId });
  void memberAccountChanged(granteeId, requirementUnitOf(row.unit));
}

/**
 * T-2260: a key just added becomes the default only of a member who never had an account or a choice
 * for its unit. Anyone else is asked: a key is paid per use, and what they had may come back.
 */
function adoptFirstAccount(caller: CredentialCaller, row: NamedCredentialRow): void {
  const unit = requirementUnitOf(row.unit);
  if (!neverHadCredential(caller.userId, unit, row.id)) return;
  credentialExtrasDb.setExtraDefault(caller.userId, unit, row.id);
  audit(caller, 'credential_default_set', { ...facts(row), automatic: true });
}

function ownItem(userId: number, id: string): OwnCredentialItem {
  return buildCredentialsOverview(userId).own.find((item) => item.id === id) as OwnCredentialItem;
}

export const namedCredentialsService = {
  overview: (caller: CredentialCaller): CredentialsOverview => buildCredentialsOverview(caller.userId),

  /** Only the owner may open a Codex device login. Check again after the PTY writer lease and at publication. */
  codexLogin(caller: CredentialCaller, id: unknown) {
    const row = ownExtra(caller, id);
    if (!usesCodexDeviceAuth(row.unit) || row.kind !== 'subscription') throw notFound();
    const current = () => {
      const live = credentialExtrasDb.find(row.id);
      return multiCredentialsEnabled() && !!userDb.getUserById(caller.userId) && live?.ownerUserId === caller.userId && !live.isPrimary
        && usesCodexDeviceAuth(live.unit) && live.kind === 'subscription';
    };
    return {
      id: row.id,
      begin() {
        if (!current()) throw notFound();
        const staged = stageCodexSubscription(row, current);
        return {
          home: staged.home,
          finish(success: boolean): boolean {
            if (!staged.finish(success)) return false;
            providerQuotaService.invalidateCredential(row.id);
            expireWarmProcessesOfCredential(row.id);
            audit(caller, 'credential_linked', facts(row));
            return true;
          },
        };
      },
    };
  },

  /** Adds an unshared, unlinked credential without changing any selection. */
  create(caller: CredentialCaller, input: { unit?: unknown; kind?: unknown; displayName?: unknown }): OwnCredentialItem {
    assertEnabled();
    if (input.kind !== 'api_key' && input.kind !== 'subscription') {
      throw refuse(400, 'CREDENTIAL_KIND_INVALID', 'kind must be "api_key" or "subscription".');
    }
    const kind = input.kind;
    if (kind === 'subscription' && !usesCodexDeviceAuth(input.unit)) {
      throw refuse(409, 'CREDENTIAL_DELIVERY_OFF', 'Extra subscriptions are not available yet.');
    }
    const unit = typeof input.unit === 'string' ? input.unit : '';
    if (!EXTRA_KEY_UNITS.includes(unit)) {
      throw refuse(400, 'CREDENTIAL_UNIT_UNSUPPORTED', 'This provider does not take an extra API key.');
    }
    if (kind === 'api_key' && !extraKeyDeliverable(unit)) {
      throw refuse(409, 'CREDENTIAL_DELIVERY_OFF', 'Extra keys for this provider need unified vendor keys to be on.');
    }
    const name = readDisplayName(input.displayName);
    const row = getConnection().transaction(() => {
      assertNameFree(caller.userId, unit, name, null);
      if (credentialExtrasDb.countExtras(caller.userId, unit) >= MAX_EXTRAS_PER_UNIT) {
        throw refuse(409, 'CREDENTIAL_LIMIT_REACHED', `You can keep ${MAX_EXTRAS_PER_UNIT} extra credentials per provider. Delete one first.`);
      }
      return credentialExtrasDb.createExtra(caller.userId, unit, name, kind);
    })();
    audit(caller, 'credential_created', facts(row));
    return ownItem(caller.userId, row.id);
  },

  /** Renames one of the caller's credentials; null returns it to its automatic label. */
  rename(caller: CredentialCaller, id: unknown, displayName: unknown): OwnCredentialItem {
    const row = ownCredential(caller, id);
    if (displayName === undefined) throw refuse(400, 'CREDENTIAL_BODY_INVALID', 'displayName is required.');
    const name = readDisplayName(displayName);
    getConnection().transaction(() => {
      assertNameFree(row.ownerUserId, row.unit, name, row.id);
      if (row.isPrimary) credentialRegistryDb.ensurePrimary(row.ownerUserId, row.unit);
      credentialExtrasDb.rename(row.id, name);
    })();
    audit(caller, 'credential_renamed', facts(row));
    return ownItem(caller.userId, row.id);
  },

  /** Sets (or replaces) the key of one of the caller's extra credentials; idle processes let the old one go. */
  async setSecret(caller: CredentialCaller, id: unknown, apiKey: unknown): Promise<OwnCredentialItem> {
    const row = ownExtra(caller, id);
    if (row.kind !== 'api_key') {
      throw refuse(409, 'CREDENTIAL_KIND_INVALID', 'Use device login for a subscription.');
    }
    if (!extraKeyDeliverable(row.unit)) {
      throw refuse(409, 'CREDENTIAL_DELIVERY_OFF', 'Extra keys for this provider need unified vendor keys to be on.');
    }
    await setExtraCredentialKey(row, apiKey);
    expireWarmProcessesOfCredential(row.id);
    audit(caller, 'credential_linked', facts(row));
    adoptFirstAccount(caller, row);
    return ownItem(caller.userId, row.id);
  },

  /**
   * Deletes one of the caller's extra credentials: its key first (a failure there leaves the row
   * and its grants untouched), then the row and every grant. `confirmed`: the owner agreed to
   * delete a Codex key this app can no longer recognise as its own.
   */
  async remove(caller: CredentialCaller, id: unknown, confirmed: boolean): Promise<CredentialsOverview> {
    const row = ownExtraToRemove(caller, id);
    const unlinked = usesCodexDeviceAuth(row.unit) && row.kind === 'subscription'
      ? removeCodexSubscription(row) : await removeExtraCredentialKey(row, confirmed);
    if (row.kind === 'subscription') providerQuotaService.invalidateCredential(row.id);
    if (unlinked) audit(caller, 'credential_unlinked', facts(row));
    const grantees = credentialExtrasDb.removeExtra(row.id);
    audit(caller, 'credential_removed', facts(row));
    for (const granteeId of grantees) afterRevoke(caller, row, granteeId);
    terminateStaleWarmProcesses({ userId: caller.userId });
    return buildCredentialsOverview(caller.userId);
  },

  /** Replaces whom one credential is shared with: the set is applied whole or not at all. */
  setGrantees(caller: CredentialCaller, id: unknown, userIds: unknown): CredentialsOverview {
    const row = ownCredential(caller, id);
    const wanted = readGranteeSet(caller, userIds);
    const { added, ended } = getConnection().transaction(() => {
      const current = credentialExtrasDb.listGrantees(caller.userId).filter((item) => item.credentialId === row.id).map((item) => item.userId);
      return {
        ended: current.filter((userId) => !wanted.has(userId) && revoke(row, userId)),
        added: [...wanted].filter((userId) => !current.includes(userId) && grant(row, userId)),
      };
    })();
    for (const userId of ended) afterRevoke(caller, row, userId);
    for (const userId of added) {
      audit(caller, 'credential_grant_created', { ...facts(row), granteeUserId: userId });
      void memberAccountChanged(userId, requirementUnitOf(row.unit));
    }
    return buildCredentialsOverview(caller.userId);
  },

  /** Ends one grant of one credential; idempotent. */
  revoke(caller: CredentialCaller, id: unknown, granteeId: unknown): CredentialsOverview {
    const row = ownCredential(caller, id);
    const userId = readUserId(granteeId);
    if (revoke(row, userId)) afterRevoke(caller, row, userId);
    return buildCredentialsOverview(caller.userId);
  },

  /** The caller declines, or takes back, a credential shared with them. */
  respond(caller: CredentialCaller, id: unknown, declined: unknown): CredentialsOverview {
    const row = sharedCredential(caller, id);
    if (typeof declined !== 'boolean') throw refuse(400, 'CREDENTIAL_BODY_INVALID', 'declined must be true or false.');
    if ((row.declinedAt !== null) !== declined && answer(row, caller.userId, declined)) {
      audit(caller, declined ? 'credential_grant_declined' : 'credential_grant_accepted', facts(row));
      terminateStaleWarmProcesses({ userId: caller.userId });
      void memberAccountChanged(caller.userId, requirementUnitOf(row.unit));
    }
    return buildCredentialsOverview(caller.userId);
  },

  /** What the caller's new sessions of a unit run on. Choosing a declined credential takes it back. */
  setDefault(caller: CredentialCaller, unitParam: unknown, credentialId: unknown): CredentialsOverview {
    assertEnabled();
    const unit = credentialUnit(typeof unitParam === 'string' ? unitParam : '');
    if (!GRANTABLE_UNITS.includes(unit)) throw refuse(400, 'CREDENTIAL_UNIT_UNSUPPORTED', 'Unknown provider.');
    const row = credentialOpenTo(caller, credentialId);
    if (requirementUnitOf(row.unit) !== unit) {
      throw refuse(400, 'CREDENTIAL_UNIT_MISMATCH', 'This credential belongs to another provider.');
    }
    if (!row.isPrimary && !extraCredentialLinked(row)) {
      if (row.kind === 'subscription') throw refuse(409, 'CREDENTIAL_NOT_LINKED', 'Link this subscription first.');
      throw refuse(409, 'CREDENTIAL_HAS_NO_KEY', 'This credential has no key yet.');
    }
    const accepted = getConnection().transaction(() => {
      if (row.isPrimary) credentialGrantsDb.select(caller.userId, unit, row.ownerUserId === caller.userId ? null : row.ownerUserId);
      else credentialExtrasDb.setExtraDefault(caller.userId, unit, row.id);
      return Boolean(row.declinedAt) && answer(row, caller.userId, false);
    })();
    if (accepted) audit(caller, 'credential_grant_accepted', facts(row));
    audit(caller, 'credential_default_set', facts(row));
    terminateStaleWarmProcesses({ userId: caller.userId });
    void memberAccountChanged(caller.userId, unit);
    return buildCredentialsOverview(caller.userId);
  },

  /** Who ran on one of the caller's credentials, and when: ids and counts, never content. */
  usageLog(caller: CredentialCaller, id: unknown, page: { limit: number; offset: number }) {
    const row = ownCredential(caller, id);
    const { items, total } = row.isPrimary
      ? credentialGrantsDb.listGrantUseByOwner(caller.userId, row.unit, page)
      : credentialExtrasDb.listExtraUse(row.id, page);
    const names = new Map(userDb.listUsers().map((user) => [Number(user.id), user.username]));
    return {
      credentialId: row.id,
      items: items.map((item) => ({ ...item, granteeUsername: names.get(item.granteeUserId) ?? `#${item.granteeUserId}` })),
      total,
      ...page,
    };
  },
};
