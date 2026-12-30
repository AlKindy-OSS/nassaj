/**
 * Shape and pure readers for `GET /api/credentials` (ADR-273 §5): the member's own
 * credentials, the ones shared with them, and their default per unit. No React here.
 */
import type { GrantMember } from './useCredentialGrants';

export type CredentialKind = 'subscription' | 'api_key' | null;

type CredentialItem = {
  id: string;
  /** Storage unit: `claude`, `vendor:anthropic`, `codex`, … */
  unit: string;
  /** The agent unit it runs under, the key of `defaults`. */
  requirementUnit: string;
  kind: CredentialKind;
  isPrimary: boolean;
  label: string;
  labelSource: 'name' | 'email' | 'fallback';
  displayName: string | null;
  linked: boolean;
  inUse: boolean;
  createdAt: string | null;
};

export type CredentialGrantee = { userId: number; username: string; declined: boolean };
export type OwnCredential = CredentialItem & { grantees: CredentialGrantee[] };
export type SharedCredential = CredentialItem & {
  owner: { userId: number; username: string };
  declined: boolean;
};

/** An extra credential stored before the feature was turned off. */
export type LeftoverKey = { id: string; kind?: CredentialKind; requirementUnit: string; label: string };

export type NamedCredentialsOverview = {
  enabled: boolean;
  own: OwnCredential[];
  shared: SharedCredential[];
  members: GrantMember[];
  defaults: Record<string, { lost: boolean; reason: string | null }>;
  /** `remaining`: how many more credentials this unit takes; absent from an older server. */
  creatable: Array<{ unit: string; requirementUnit: string; kinds?: Array<'api_key' | 'subscription'>; available: boolean; remaining?: number }>;
  /** Only while the feature is off: what the member can still delete. */
  removable: LeftoverKey[];
};

const listOf = <T>(value: unknown): T[] => (Array.isArray(value) ? value as T[] : []);

/** The owner's email is theirs alone (ADR-273 Q2): were one ever sent, it is dropped here. */
const withoutOwnerEmail = (item: SharedCredential): SharedCredential =>
  (item.labelSource === 'email' ? { ...item, label: '' } : item);

/** The leftovers name their storage unit alone; Anthropic keys serve the Claude agent. */
const toLeftover = ({ id, unit, label, kind }: { id: string; unit: string; label: string; kind?: CredentialKind }): LeftoverKey =>
  ({ id, label, kind, requirementUnit: unit === 'vendor:anthropic' ? 'claude' : unit });

export function parseNamedCredentials(value: unknown): NamedCredentialsOverview {
  const data = (value ?? {}) as Partial<NamedCredentialsOverview>;
  return {
    enabled: data.enabled === true,
    own: listOf<OwnCredential>(data.own),
    shared: listOf<SharedCredential>(data.shared).map(withoutOwnerEmail),
    members: listOf<GrantMember>(data.members),
    defaults: data.defaults ?? {},
    creatable: listOf<NamedCredentialsOverview['creatable'][number]>(data.creatable),
    removable: listOf<Parameters<typeof toLeftover>[0]>(data.removable).map(toLeftover),
  };
}

/** Replaces the caller's credential in the picture, or adds it at the end. */
export function withOwnCredential(overview: NamedCredentialsOverview, item: OwnCredential): NamedCredentialsOverview {
  const known = overview.own.some((row) => row.id === item.id);
  return { ...overview, own: known ? overview.own.map((row) => (row.id === item.id ? item : row)) : [...overview.own, item] };
}

/** The extra key a new conversation of this unit runs on; null on a first credential. */
export function extraKeyInUse({ own, shared }: NamedCredentialsOverview, unit: string): { label: string } | null {
  return [...own, ...shared].find((row) => row.requirementUnit === unit && row.inUse && !row.isPrimary) ?? null;
}

const NAME_HIDDEN_CHARACTERS = 'NAME_HIDDEN_CHARACTERS';
export const NAME_MAX = 64;

/**
 * One code covers every unusable name. The forms never send an empty one, so a name of a
 * lawful length can only have been refused for characters its owner cannot see.
 */
export function nameRefusal(code: string, name: string | null): string {
  if (code !== 'CREDENTIAL_NAME_INVALID' || !name) return code;
  const length = [...name.trim().normalize('NFC')].length;
  return length >= 1 && length <= NAME_MAX ? NAME_HIDDEN_CHARACTERS : code;
}

/** The refusals the screen explains; anything else reads as a plain failure. */
const EXPLAINED = new Set([
  'NETWORK', 'CREDENTIAL_RATE_LIMITED', 'CREDENTIAL_NOT_FOUND', 'CREDENTIAL_NAME_INVALID', 'CREDENTIAL_NAME_TAKEN',
  'CREDENTIAL_DELIVERY_OFF', 'CREDENTIAL_GRANTEE_INVALID', 'CREDENTIAL_HAS_NO_KEY', 'CREDENTIAL_KEY_CHANGED_OUTSIDE',
  'CREDENTIAL_LIMIT_REACHED', NAME_HIDDEN_CHARACTERS,
  'INVALID_API_KEY', 'SUBSCRIPTION_TOKEN_FORBIDDEN_TARGET', 'PROVIDER_SECRETS_STORE_UNREADABLE',
]);

/** i18n key of a refusal code; server text is never shown. */
export const credentialErrorKey = (code: string): string =>
  `credentialGrants.named.error.${EXPLAINED.has(code) ? code : 'GENERIC'}`;

/** `confirmable`: the server did nothing, and will do it once the owner confirms. */
export type Refusal = { code: string; confirmable: boolean };

type RefusalBody = { code?: unknown; error?: { code?: unknown; details?: { confirmable?: unknown } } | string };

/** The refusal: `{error: {code, details}}` from the routes, flat `{error, code}` from the rate limiter. */
export async function readRefusal(response: Response): Promise<Refusal> {
  try {
    const body = (await response.json()) as RefusalBody;
    const error = typeof body.error === 'object' ? body.error : { code: body.code };
    if (typeof error.code === 'string') {
      return { code: error.code, confirmable: 'details' in error && error.details?.confirmable === true };
    }
  } catch { /* no JSON body: judged by its status below */ }
  return { code: response.status === 429 ? 'CREDENTIAL_RATE_LIMITED' : 'GENERIC', confirmable: false };
}
