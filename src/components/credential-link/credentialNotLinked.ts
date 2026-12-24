import { isProviderGloballyDisabled } from '../../../shared/disabledProviders';
import { SESSION_BUCKET_PROVIDERS } from '../../../shared/sessionBuckets';
import type { AgentProvider, SettingsDeepLink } from '../settings/types/types';

/**
 * CREDENTIAL_NOT_LINKED (ADR-152 A1 §3.5, T-2083): a model run was refused
 * before any process started because the member has no credential of their own
 * for that provider and no usable grant. The refusal reaches the UI on several
 * surfaces with two shapes:
 *
 *   • code + `credential` at the root — chat WS `complete`, `/btw` `btw-error`,
 *     `message-fork-error`, REST `/api/agent` 409;
 *   • the payload spread into `error` — `POST /api/workflow-supervisor/launch`.
 *
 * Any of them may arrive with the code alone (an older or degraded sender), so
 * the reader always yields a renderable value for the code.
 */
export const CREDENTIAL_NOT_LINKED = 'CREDENTIAL_NOT_LINKED';

/**
 * `selected_grant_unavailable` (T-2159): the grant the member explicitly CHOSE
 * is gone (withdrawn) and they have no own credential to fall back on.
 */
export type CredentialNotLinkedReason = 'not_linked' | 'grantor_not_linked' | 'selected_grant_unavailable'
  // ADR-248 Decision 8: never a refusal — the member runs on their own settings credential.
  | 'own_settings_credential';

export type CredentialNotLinkedInfo = {
  /** UI provider id of the credential that is missing; `null` when not named. */
  provider: string | null;
  reason: CredentialNotLinkedReason;
  /** Only for `grantor_not_linked`: the member whose shared credential is gone. */
  grantorUsername: string | null;
  /** The agent page the server points at (`settingsAnchor: 'agents/<id>'`). */
  settingsAgent: AgentProvider | null;
  /**
   * T-2159: the member's explicit choice of a grant stopped working, so the
   * notice names that grant and offers "choose another" (server action
   * `choose_grant`). Absent on an ordinary not-linked refusal.
   */
  selectionLost?: boolean;
  /**
   * T-2159: with a lost selection, the member's own credential is linked and
   * the server already runs on it — nothing is blocked, so the notice says so
   * and offers only "choose another". Never set by a 409 (a refused turn means
   * there was no own credential to fall back on).
   */
  ownFallback?: boolean;
};

const PROVIDER_ID = /^[a-z][a-z0-9-]{0,31}$/;
const MAX_USERNAME = 64;
const AGENTS: ReadonlySet<string> = new Set(SESSION_BUCKET_PROVIDERS);

type Bag = Record<string, unknown>;
const asBag = (value: unknown): Bag | null => (
  value && typeof value === 'object' && !Array.isArray(value) ? value as Bag : null
);

/** The object carrying the payload fields, or null when `source` is not this refusal. */
function payloadOf(source: unknown): Bag | null {
  const root = asBag(source);
  if (!root) return null;
  const nested = asBag(root.error);
  if (root.code === CREDENTIAL_NOT_LINKED) return asBag(root.credential) ?? {};
  if (nested?.code === CREDENTIAL_NOT_LINKED) return asBag(nested.credential) ?? nested;
  return null;
}

function readUsername(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= MAX_USERNAME ? trimmed : null;
}

function readAnchorAgent(value: unknown): AgentProvider | null {
  if (typeof value !== 'string') return null;
  const match = /^agents\/([a-z][a-z0-9-]{0,31})$/.exec(value);
  return match && AGENTS.has(match[1]) ? match[1] as AgentProvider : null;
}

/** The refusal in renderable form, or `null` when `source` carries another code. */
export function readCredentialNotLinked(source: unknown): CredentialNotLinkedInfo | null {
  const payload = payloadOf(source);
  if (!payload) return null;
  const provider = typeof payload.provider === 'string' && PROVIDER_ID.test(payload.provider)
    ? payload.provider : null;
  const unavailable = payload.reason === 'selected_grant_unavailable' || payload.reason === 'selected_credential_unavailable';
  const grantorUsername = payload.reason === 'grantor_not_linked' || unavailable
    ? readUsername(payload.grantorUsername) : null;
  const anchorAgent = readAnchorAgent(payload.settingsAnchor);
  const selectionLost = unavailable
    || (Array.isArray(payload.actions) && payload.actions.includes('choose_grant'));
  let reason: CredentialNotLinkedReason = grantorUsername ? 'grantor_not_linked' : 'not_linked';
  if (unavailable) reason = 'selected_grant_unavailable';
  return {
    provider,
    reason,
    grantorUsername,
    settingsAgent: anchorAgent ?? (provider && AGENTS.has(provider) ? provider as AgentProvider : null),
    ...(selectionLost ? { selectionLost: true } : {}),
  };
}

export type CredentialDestinations = {
  linkOwn: SettingsDeepLink;
  /** `null` when the provider has no grant section to open (no agent page). */
  requestShare: SettingsDeepLink | null;
};

/**
 * Where "link my account" and "ask a member to share" lead. The grant section
 * lives on the agent's Account tab; a provider whose agent page is hidden (a
 * hosted engine such as GLM) is linked on the vendors page and offers no share
 * path, since the UI has nowhere to show one.
 */
export function resolveCredentialDestinations(info: CredentialNotLinkedInfo): CredentialDestinations {
  const agent = info.settingsAgent;
  if (agent && isProviderGloballyDisabled(agent)) {
    return { linkOwn: { tab: 'vendors' }, requestShare: null };
  }
  const account: SettingsDeepLink = agent
    ? { tab: 'agents', agent, category: 'account' }
    : { tab: 'agents', category: 'account' };
  return { linkOwn: account, requestShare: { ...account, section: 'credential-grants' } };
}

const PROVIDER_NAMES: Readonly<Record<string, string>> = {
  claude: 'Claude',
  codex: 'Codex',
  antigravity: 'Antigravity',
  agy: 'Antigravity',
  opencode: 'OpenCode',
  qwen: 'Qwen',
  kimi: 'Kimi',
  deepseek: 'DeepSeek',
  glm: 'GLM',
  sakana: 'Sakana',
};

/** Brand name for a provider id (identical in every locale); `null` stays `null`. */
export function credentialProviderName(provider: string | null): string | null {
  if (!provider) return null;
  return PROVIDER_NAMES[provider] ?? provider;
}
