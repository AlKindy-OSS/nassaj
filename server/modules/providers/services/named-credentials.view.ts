/**
 * named-credentials.view — what `/api/credentials` shows a member (ADR-273 §5): their own
 * credentials with whom each is shared, what is shared with them, and their default per unit.
 *
 * Read-only and self-scoped: every row belongs to the caller or is shared with them. It never
 * carries a key, and an account email only to the credential's own owner (owner answer Q2).
 */
import fs from 'node:fs';
import path from 'node:path';

import { credentialExtrasDb, credentialRegistryDb, userDb } from '@/modules/database/index.js';
import type { NamedCredentialRow, SharedCredentialRow } from '@/modules/database/index.js';
import { parsePrimaryCredentialId, primaryCredentialId, resolveCredentialChoice } from '@/services/isolation/credential-choice.js';
import { EXTRA_KEY_UNITS, checkedCodexLoginHome, codexSubscriptionTokens, extraCredentialLinked, requirementUnitOf } from '@/services/isolation/credential-extras.js';
import { primaryCredentialLinked } from '@/services/isolation/credential-gate.js';
import { registerCredentialDescriber, type CredentialRef } from '@/services/isolation/credential-ref.js';
import { GRANTABLE_UNITS } from '@/services/isolation/credential-principal.js';
import { multiCredentialsEnabled } from '@/services/isolation/multi-credentials-flag.js';
import { userConfigDir } from '@/services/isolation/provision-user-dirs.js';
import { readObjectRecord, readOptionalString } from '@/shared/utils.js';

import { usesCodexDeviceAuth } from '../../../../shared/harness-capabilities.contract.js';

import { extraKeyDeliverable } from './credential-secret.writer.js';
import { harnessLinkModeService } from './harness-link-mode.runtime.js';

type Kind = 'subscription' | 'api_key' | null;

/** What every listed credential carries. */
export type CredentialItem = {
  id: string;
  /** Storage unit: `claude`, `vendor:anthropic`, `codex`, `glm`, … */
  unit: string;
  /** The unit it runs under, the key of `defaults` (`vendor:anthropic` runs under `claude`). */
  requirementUnit: string;
  kind: Kind;
  isPrimary: boolean;
  seq: number;
  label: string;
  labelSource: 'name' | 'email' | 'fallback';
  displayName: string | null;
  linked: boolean;
  inUse: boolean;
  createdAt: string | null;
};

export type OwnCredentialItem = CredentialItem & {
  grantees: Array<{ userId: number; username: string; declined: boolean; createdAt: string }>;
};

export type SharedCredentialItem = CredentialItem & {
  owner: { userId: number; username: string };
  declined: boolean;
};

export type CredentialDefaultItem = {
  /** The stored choice, or null when the member never chose. */
  credentialId: string | null;
  /** What a new session runs on now. */
  effectiveCredentialId: string;
  /** True when the stored choice can no longer be used: the member must choose again. */
  lost: boolean;
  reason: string | null;
};

export type CredentialsOverview = {
  enabled: boolean;
  own: OwnCredentialItem[];
  shared: SharedCredentialItem[];
  members: Array<{ id: number; username: string }>;
  defaults: Record<string, CredentialDefaultItem>;
  /** Supported kinds. available is the API key ledger gate only; subscriptions require no ledger. */
  creatable: Array<{ unit: string; requirementUnit: string; kinds: Array<'api_key' | 'subscription'>; available: boolean; remaining: number }>;
  /** Only while the feature is off and the caller still stores extra keys: what they can delete. */
  removable?: Array<{ id: string; unit: string; label: string; kind?: 'subscription' }>;
};

/** Extra keys one member can hold per unit. */
export const MAX_EXTRAS_PER_UNIT = 10;

const VENDOR_NAMES: Record<string, string> = {
  claude: 'Claude', 'vendor:anthropic': 'Claude', codex: 'Codex', gemini: 'Antigravity',
  opencode: 'OpenCode', kimi: 'Kimi', deepseek: 'DeepSeek', glm: 'GLM', qwen: 'Qwen',
};

/** Primaries whose kind is fixed; Claude and Codex follow their owner's link mode (L3). */
const FIXED_KINDS: Record<string, Kind> = {
  gemini: 'subscription', opencode: 'api_key', kimi: 'api_key', deepseek: 'api_key', glm: 'api_key', qwen: 'api_key',
};

export function kindOf(row: NamedCredentialRow): Kind {
  if (!row.isPrimary) return row.kind;
  if (row.unit in FIXED_KINDS) return FIXED_KINDS[row.unit];
  try {
    return harnessLinkModeService.peekMode(row.ownerUserId, row.unit as Parameters<typeof harnessLinkModeService.peekMode>[1]);
  } catch {
    return null;
  }
}

function readJsonRecord(file: string): Record<string, unknown> | null {
  try {
    return readObjectRecord(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    return null;
  }
}

/** The `email` claim of an unverified id token: a display label only, never an identity. */
function idTokenEmail(idToken: string | undefined): string | null {
  try {
    const claims = readObjectRecord(JSON.parse(Buffer.from((idToken ?? '').split('.')[1] ?? '', 'base64url').toString('utf8')));
    return readOptionalString(claims?.email) ?? null;
  } catch {
    return null;
  }
}

/** Where each subscription records its account email, read live and never stored. */
const ACCOUNT_EMAILS: Record<string, (ownerUserId: number) => string | null> = {
  claude: (ownerUserId) => {
    const account = readObjectRecord(readJsonRecord(userConfigDir(ownerUserId, path.join('.claude', '.claude.json')))?.oauthAccount);
    return readOptionalString(account?.emailAddress) ?? null;
  },
  codex: (ownerUserId) => {
    const tokens = readObjectRecord(readJsonRecord(userConfigDir(ownerUserId, path.join('.codex', 'auth.json')))?.tokens);
    return idTokenEmail(readOptionalString(tokens?.id_token));
  },
};

/** The account email of a member's own Claude or Codex subscription. */
function ownAccountEmail(row: NamedCredentialRow, kind: Kind): string | null {
  if (kind === 'api_key') return null;
  if (row.isPrimary) return ACCOUNT_EMAILS[row.unit]?.(row.ownerUserId) ?? null;
  if (!usesCodexDeviceAuth(row.unit) || kind !== 'subscription') return null;
  try {
    const tokens = codexSubscriptionTokens(checkedCodexLoginHome(row.ownerUserId, row.id));
    return idTokenEmail(readOptionalString(tokens?.id_token));
  } catch {
    return null;
  }
}

/** Name → account email (owner only, Q2) → `<vendor> N`. */
export function labelOf(row: NamedCredentialRow, kind: Kind, forOwner: boolean): Pick<CredentialItem, 'label' | 'labelSource'> {
  if (row.displayName) return { label: row.displayName, labelSource: 'name' };
  const email = forOwner ? ownAccountEmail(row, kind) : null;
  if (email) return { label: email, labelSource: 'email' };
  return { label: `${VENDOR_NAMES[row.unit] ?? row.unit} ${row.seq}`, labelSource: 'fallback' };
}

/** The name of a credential whose sharing with the viewer ended: the provider alone. */
export const formerShareLabel = (unit: string): Pick<CredentialItem, 'label' | 'labelSource'> =>
  ({ label: VENDOR_NAMES[unit] ?? unit, labelSource: 'fallback' });

/**
 * How a notice names one credential to `viewerId`: never a key, nor someone else's account email,
 * nor the name of one no longer shared with them.
 */
export function describeCredential(id: string, viewerId: number): CredentialRef | null {
  const primary = parsePrimaryCredentialId(id);
  const row = credentialExtrasDb.describeFor(id, viewerId)
    ?? (primary?.ownerId === viewerId ? { ...implicitPrimary(viewerId, primary.unit), formerShare: false } : null);
  if (!row) return null;
  const mine = row.ownerUserId === viewerId;
  const kind = kindOf(row);
  return {
    id, label: (row.formerShare ? formerShareLabel(row.unit) : labelOf(row, kind, mine)).label, kind,
    ownerUsername: mine ? null : userDb.getUserById(row.ownerUserId)?.username ?? null,
    ...(row.formerShare ? { formerShare: true as const } : {}),
  };
}

registerCredentialDescriber(describeCredential);

export const isLinked = (row: NamedCredentialRow): boolean =>
  (row.isPrimary ? primaryCredentialLinked(row.unit, row.ownerUserId) : extraCredentialLinked(row));

function toItem(row: NamedCredentialRow, defaults: CredentialsOverview['defaults'], forOwner: boolean): CredentialItem {
  const requirementUnit = requirementUnitOf(row.unit);
  const kind = kindOf(row);
  return {
    id: row.id, unit: row.unit, requirementUnit, kind, isPrimary: row.isPrimary, seq: row.seq,
    ...labelOf(row, kind, forOwner), displayName: row.displayName, linked: isLinked(row),
    inUse: defaults[requirementUnit]?.effectiveCredentialId === row.id && !defaults[requirementUnit].lost,
    createdAt: row.createdAt,
  };
}

/** Units a member already has a stored row for keep it; the rest show their implicit primary (H3). */
export function ownRows(userId: number): NamedCredentialRow[] {
  const stored = credentialExtrasDb.listOwned(userId);
  return GRANTABLE_UNITS.flatMap((unit: string) => {
    const primary = stored.find((row) => row.isPrimary && row.unit === unit) ?? implicitPrimary(userId, unit);
    return [primary, ...stored.filter((row) => !row.isPrimary && requirementUnitOf(row.unit) === unit)];
  });
}

/** The member's primary of a unit before anything wrote a row for it. */
export function implicitPrimary(ownerUserId: number, unit: string): NamedCredentialRow {
  return {
    id: primaryCredentialId(ownerUserId, unit), ownerUserId, unit, kind: null, seq: 1, isPrimary: true, displayName: null, createdAt: '',
  };
}

function readDefaults(userId: number): CredentialsOverview['defaults'] {
  return Object.fromEntries(GRANTABLE_UNITS.map((unit: string) => {
    const choice = resolveCredentialChoice({ user: userId, unit });
    return [unit, {
      credentialId: credentialRegistryDb.getDefault(userId, unit),
      effectiveCredentialId: choice?.credentialId ?? primaryCredentialId(userId, unit),
      lost: Boolean(choice?.selectionLost),
      reason: choice?.selectionLost?.reason ?? null,
    }];
  }));
}

/** The feature is off: nothing to use, but extra keys stored earlier can still be deleted. */
function overviewWhileOff(userId: number): CredentialsOverview {
  const removable = credentialExtrasDb.listOwned(userId).filter((row) => !row.isPrimary)
    .map((row) => ({
      id: row.id, unit: row.unit, label: labelOf(row, row.kind, true).label,
      ...(row.kind === 'subscription' ? { kind: row.kind } : {}),
    }));
  return {
    enabled: false, own: [], shared: [], members: [], defaults: {}, creatable: [], ...(removable.length > 0 ? { removable } : {}),
  };
}

/** The caller's whole picture; every list is empty while the feature is off. */
export function buildCredentialsOverview(userId: number): CredentialsOverview {
  if (!multiCredentialsEnabled()) return overviewWhileOff(userId);
  const users = userDb.listUsers();
  const names = new Map(users.map((user) => [Number(user.id), user.username]));
  const nameOf = (id: number) => names.get(id) ?? `#${id}`;
  const defaults = readDefaults(userId);
  const grantees = credentialExtrasDb.listGrantees(userId);
  return {
    enabled: true,
    own: ownRows(userId).map((row) => ({
      ...toItem(row, defaults, true),
      grantees: grantees.filter((grant) => grant.credentialId === row.id)
        .map((grant) => ({ userId: grant.userId, username: nameOf(grant.userId), declined: grant.declinedAt !== null, createdAt: grant.createdAt })),
    })),
    shared: credentialExtrasDb.listShared(userId).map((row: SharedCredentialRow) => ({
      ...toItem(row, defaults, false), createdAt: row.sharedAt,
      owner: { userId: row.ownerUserId, username: nameOf(row.ownerUserId) }, declined: row.declinedAt !== null,
    })),
    members: users.filter((user) => Number(user.id) !== userId && user.status === 'active')
      .map((user) => ({ id: Number(user.id), username: user.username })),
    defaults,
    creatable: EXTRA_KEY_UNITS.map((unit) => ({
      unit, requirementUnit: requirementUnitOf(unit), kinds: usesCodexDeviceAuth(unit) ? ['api_key', 'subscription'] : ['api_key'],
      available: extraKeyDeliverable(unit),
      remaining: Math.max(0, MAX_EXTRAS_PER_UNIT - credentialExtrasDb.countExtras(userId, unit)),
    })),
  };
}
