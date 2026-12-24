/**
 * T-2159 m3 — shape and pure readers for GET /api/providers/claude/usage/options:
 * every Claude credential a member may run on (their own, then one per grantor),
 * each with its quota, plus which one is active and whether the chosen grant was
 * lost. No React here, so the parsing edge cases are tested with plain values.
 */
import type { ClaudeUsage } from '../quick-settings-panel/claudeUsageTypes';

export type ClaudeCredentialSource =
  | { kind: 'own' }
  | { kind: 'grant'; ownerUserId: number; ownerUsername: string | null };

export type ClaudeCredentialAvailability = 'fresh' | 'stale' | 'unknown';

export type ClaudeCredentialCode =
  | 'CLAUDE_NOT_LINKED'
  | 'CLAUDE_TOKEN_EXPIRED'
  | 'CLAUDE_TOKEN_REJECTED'
  | 'CLAUDE_USAGE_UNAVAILABLE';

export type ClaudeCredentialOption = {
  source: ClaudeCredentialSource;
  active: boolean;
  availability: ClaudeCredentialAvailability;
  usage: ClaudeUsage | null;
  code: ClaudeCredentialCode | null;
};

/** `own_settings_credential` (ADR-248 Decision 8): the member's own Claude settings hold a key the CLI prefers. */
export type ClaudeSelectionLostReason = 'grant_unavailable' | 'grantor_not_linked' | 'own_settings_credential';

export type ClaudeCredentialOptions = {
  options: ClaudeCredentialOption[];
  /** Previous owner for the guarded legacy confirmation, never an ADR-273 credential. */
  confirmableOwnerId?: number;
  selectionLost: { ownerUserId: number; reason: ClaudeSelectionLostReason } | null;
};

type Bag = Record<string, unknown>;
const asBag = (value: unknown): Bag | null => (
  value && typeof value === 'object' && !Array.isArray(value) ? value as Bag : null
);
const asUserId = (value: unknown): number | null => (
  typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null
);
const CODES: ReadonlySet<string> = new Set([
  'CLAUDE_NOT_LINKED', 'CLAUDE_TOKEN_EXPIRED', 'CLAUDE_TOKEN_REJECTED', 'CLAUDE_USAGE_UNAVAILABLE',
]);

function readSource(value: unknown): ClaudeCredentialSource | null {
  const bag = asBag(value);
  if (!bag) return null;
  if (bag.kind === 'own') return { kind: 'own' };
  const ownerUserId = asUserId(bag.ownerUserId);
  if (bag.kind !== 'grant' || ownerUserId === null) return null;
  const name = typeof bag.ownerUsername === 'string' && bag.ownerUsername.trim() ? bag.ownerUsername.trim() : null;
  return { kind: 'grant', ownerUserId, ownerUsername: name };
}

function readOption(value: unknown): ClaudeCredentialOption | null {
  const bag = asBag(value);
  const source = bag ? readSource(bag.source) : null;
  if (!bag || !source) return null;
  const availability = bag.availability === 'fresh' || bag.availability === 'stale' ? bag.availability : 'unknown';
  return {
    source,
    active: bag.active === true,
    availability,
    usage: asBag(bag.usage) ? bag.usage as ClaudeUsage : null,
    code: typeof bag.code === 'string' && CODES.has(bag.code) ? bag.code as ClaudeCredentialCode : null,
  };
}

/** A known lost reason, else the generic one. */
function readLostReason(value: unknown): ClaudeSelectionLostReason {
  return value === 'grantor_not_linked' || value === 'own_settings_credential' ? value : 'grant_unavailable';
}

/** A temporary quota outage says nothing about whether the subscription is linked. */
export function ownIsLinked(options: ClaudeCredentialOption[]): boolean {
  const own = options.find((option) => option.source.kind === 'own');
  return own?.code === null || own?.code === 'CLAUDE_USAGE_UNAVAILABLE';
}

/** The options payload in a safe form; malformed rows are dropped, never guessed. */
export function parseClaudeCredentialOptions(payload: unknown): ClaudeCredentialOptions {
  const bag = asBag(payload) ?? {};
  const options = Array.isArray(bag.options)
    ? bag.options.map(readOption).filter((o): o is ClaudeCredentialOption => o !== null)
    : [];
  const lostBag = asBag(bag.selectionLost);
  const lostOwner = lostBag ? asUserId(lostBag.ownerUserId) : null;
  // Inspect the original row count and id before parsing can hide extra keys or named credentials.
  const only = Array.isArray(bag.options) && bag.options.length === 1 ? asBag(bag.options[0]) : null;
  const canConfirm = only && !('credentialId' in only) && asBag(bag.selected)?.kind === 'own'
    && options[0]?.active && options[0].code === only.code && ownIsLinked(options)
    && lostBag?.reason === 'grant_unavailable';
  return {
    options,
    ...(canConfirm && lostOwner !== null ? { confirmableOwnerId: lostOwner } : {}),
    selectionLost: lostBag && lostOwner !== null
      ? {
          ownerUserId: lostOwner,
          reason: readLostReason(lostBag.reason),
        }
      : null,
  };
}

/** Stable key per option: `own` or `grant:<id>`. */
export function optionKey(source: ClaudeCredentialSource): string {
  return source.kind === 'own' ? 'own' : `grant:${source.ownerUserId}`;
}

/** The grantor's display name; `#<id>` when the server could not name them. */
export function grantorName(source: Extract<ClaudeCredentialSource, { kind: 'grant' }>): string {
  return source.ownerUsername ?? `#${source.ownerUserId}`;
}

/** The PUT /use body value for an option: `null` = my own subscription. */
export function optionOwnerId(source: ClaudeCredentialSource): number | null {
  return source.kind === 'own' ? null : source.ownerUserId;
}

/** Locale with Western digits forced (STYLE_LOCK: one numeral system, Western). */
export function westernDigitsLocale(language: string | undefined): string {
  const base = language || 'en';
  return base.includes('-u-') ? base : `${base}-u-nu-latn`;
}

type Translate = (key: string, options?: Record<string, unknown>) => string;

/**
 * Whose quota a Claude usage figure describes (GET /api/providers/claude/usage
 * `source`). `null` when the server sent no source (older server): say nothing
 * rather than guess.
 */
export function usageSourceLabel(source: unknown, t: Translate): string | null {
  const parsed = readSource(source);
  if (!parsed) return null;
  return parsed.kind === 'own'
    ? t('credentialGrants.usageSource.own')
    : t('credentialGrants.usageSource.grant', { owner: grantorName(parsed) });
}
