/**
 * ADR-273 §4 — shape and pure readers for the credentials `GET /api/providers/:provider/models`
 * lists beside its models. Those keys are absent while the feature is off. No React here.
 */
import { isProviderGloballyDisabled } from '../../../shared/disabledProviders';
import { accountTraitsOf } from '../../../shared/harness-capabilities.contract';
import { LOCAL_ENGINE } from '../../../shared/localEngine';
import { SESSION_BUCKET_PROVIDERS } from '../../../shared/sessionBuckets';
import { isolateBidi } from '../quick-settings-panel/subscriptionHelpers';
import type { AgentProvider, SettingsDeepLink } from '../settings/types/types';

import type { CredentialRef } from './credentialRef';

export type PickerCredential = {
  id: string;
  unit: string;
  kind: 'subscription' | 'api_key' | null;
  label: string;
  labelSource: 'name' | 'email' | 'fallback';
  isOwn: boolean;
  owner: { userId: number; username: string } | null;
  state: 'usable' | 'not_linked' | 'lost' | 'delivery_off';
  reason?: string;
};

export type CredentialChoiceView = {
  credentials: PickerCredential[];
  activeCredentialId: string;
  activeSource: 'request' | 'session' | 'default' | 'own_primary';
  switching: 'free' | 'new_chat_only' | 'none';
  /** Present only while the active one is lost: what a turn runs on instead, or null when it is refused. */
  fallbackCredentialId?: string | null;
  /** Models another credential serves, or none at all (null). */
  modelCredentialIds: Record<string, string | null>;
};

type Translate = (key: string, options?: Record<string, unknown>) => string;

/** The owner's email is theirs alone (ADR-273 Q2): were one ever sent, it is dropped here. */
const withoutOwnerEmail = (item: PickerCredential): PickerCredential =>
  (!item.isOwn && item.labelSource === 'email' ? { ...item, label: '' } : item);

/** The credential part of the models payload, or null when the feature is off or the group spends none. */
export function parseCredentialChoice(data: unknown): CredentialChoiceView | null {
  const view = (data ?? {}) as Partial<CredentialChoiceView>;
  if (!Array.isArray(view.credentials) || typeof view.activeCredentialId !== 'string') return null;
  // One named with the message is spent or refused, never replaced (review I2): a lost pick has no fallback.
  const fallback = view.activeSource === 'request' && view.fallbackCredentialId ? null : view.fallbackCredentialId;
  return {
    credentials: view.credentials.map(withoutOwnerEmail),
    activeCredentialId: view.activeCredentialId,
    activeSource: view.activeSource ?? 'own_primary',
    switching: view.switching ?? 'none',
    ...(fallback === undefined ? {} : { fallbackCredentialId: fallback }),
    modelCredentialIds: view.modelCredentialIds ?? {},
  };
}

export const credentialById = (view: CredentialChoiceView, id: string | null | undefined): PickerCredential | null =>
  view.credentials.find((item) => item.id === id) ?? null;

export const credentialName = (item: PickerCredential): string => item.label || item.owner?.username || '';

/** «the key sara shared with you»: a share its owner took back keeps no name but the provider's. */
const formerShareName = (owner: string, kind: PickerCredential['kind'], t: Translate): string =>
  t(`credentialChoice.formerShare.${kind ?? 'other'}`, { owner: isolateBidi(owner) });

/** The picker marks it by its state alone; `CredentialRef` says it outright. */
const formerOwnerOf = (item: PickerCredential): string | null =>
  (!item.isOwn && item.state === 'lost' && item.reason === 'grant_unavailable' ? item.owner?.username ?? null : null);

/** An account's name in a sentence, or where it stands alone. */
export function accountName(item: PickerCredential, t: Translate): string {
  const owner = formerOwnerOf(item);
  return owner ? formerShareName(owner, item.kind, t) : credentialName(item);
}

/** A sentence, or a name alone, may start with such a phrase. */
export const sentenceCase = (text: string): string => text.charAt(0).toLocaleUpperCase() + text.slice(1);

export const isLost = (view: CredentialChoiceView): boolean => view.fallbackCredentialId !== undefined;

/** The group's own choices: a credential listed only because it serves some models is not one. */
export function choicesOf(view: CredentialChoiceView): PickerCredential[] {
  const elsewhere = new Set(Object.values(view.modelCredentialIds));
  return view.credentials.filter((item) => item.id === view.activeCredentialId || !elsewhere.has(item.id));
}

/** The other accounts, own ones first, each group ending with those that cannot be used. */
export function otherChoices(view: CredentialChoiceView): { own: PickerCredential[]; shared: PickerCredential[] } {
  const others = choicesOf(view).filter((item) => item.id !== view.activeCredentialId);
  const sorted = [...others].sort((a, b) => Number(a.state !== 'usable') - Number(b.state !== 'usable'));
  return { own: sorted.filter((item) => item.isOwn), shared: sorted.filter((item) => !item.isOwn) };
}

export const hasUsable = (view: CredentialChoiceView): boolean => choicesOf(view).some((item) => item.state === 'usable');

/** The account in use never worked (a member's own that is not linked), while another one would. */
const isStuck = (view: CredentialChoiceView): boolean =>
  !isLost(view) && credentialById(view, view.activeCredentialId)?.state !== 'usable' && hasUsable(view);

/** The account the next turn runs on, or null when it would be refused although another would work. */
export function runningCredential(view: CredentialChoiceView): PickerCredential | null {
  if (isLost(view)) return credentialById(view, view.fallbackCredentialId);
  return isStuck(view) ? null : credentialById(view, view.activeCredentialId);
}

/** Shown when there is something to choose, or an account that does not work to explain. */
export function offersChoice(view: CredentialChoiceView): boolean {
  if (view.switching === 'none') return false;
  return isLost(view) || isStuck(view) || choicesOf(view).filter((item) => item.state === 'usable').length > 1;
}

/** The next turn would be refused: the member chooses before sending. */
export const mustChoose = (view: CredentialChoiceView): boolean =>
  view.switching !== 'none' && (view.fallbackCredentialId === null || isStuck(view));

/** The account of a frame or a row, with its kind said either way. */
export function describedAccount(account: PickerCredential | CredentialRef, t: Translate): string {
  const isRow = 'isOwn' in account;
  const owner = isRow ? formerOwnerOf(account) : account.formerShare ? account.ownerUsername : null;
  if (owner) return formerShareName(owner, account.kind, t);
  return describedName({ name: isRow ? credentialName(account) : account.label, kind: account.kind }, t);
}

/** An account with its kind beside it, so a key is never read as a subscription: «Office key (API key)». */
export function describedName(account: { name: string; kind: PickerCredential['kind'] }, t: Translate): string {
  const name = isolateBidi(account.name);
  return account.kind ? `${name} (${t(`credentialChoice.kind.${account.kind}`)})` : name;
}

export type PickerGroup = { provider: string; body: string | null };

/** Which models list, and so which credentials, a chat of `provider` on `engine` spends; null for none. */
export function pickerGroup(provider: string, engine: string | null): PickerGroup | null {
  const accounts = accountTraitsOf(provider);
  if (engine === LOCAL_ENGINE || !accounts) return null;
  if (accounts.provider) return { provider: accounts.provider, body: provider };
  if (accounts.followsEngine && engine) return { provider: engine, body: provider };
  return { provider, body: null };
}

export function modelsUrl(group: PickerGroup, sessionId: string | null, credentialId: string | null, bypassCache = false): string {
  const params = new URLSearchParams();
  if (credentialId) params.set('credential', credentialId);
  else if (sessionId) params.set('session', sessionId);
  if (group.body) params.set('body', group.body);
  if (bypassCache) params.set('bypassCache', 'true');
  const query = params.toString();
  return `/api/providers/${encodeURIComponent(group.provider)}/models${query ? `?${query}` : ''}`;
}

const REASONS = new Set([
  'delivery_unavailable', 'grantor_not_linked', 'own_not_linked', 'grant_unavailable',
  'selected_credential_unavailable', 'own_settings_credential',
]);

/** Why a credential cannot be used, as a sentence in the interface language. */
export function credentialReasonText(reason: string | undefined, t: (key: string) => string): string {
  // A refused turn names a withdrawn share its own way.
  const key = reason === 'selected_grant_unavailable' ? 'grant_unavailable' : reason;
  return t(`credentialChoice.reason.${key && REASONS.has(key) ? key : 'other'}`);
}

/** Where a group's credentials are managed: the agent's Account tab, or the Vendors tab for a vendor key. */
export function credentialSettingsOf(provider: string, groupProvider: string | null): SettingsDeepLink {
  const isAgent = provider === groupProvider && (SESSION_BUCKET_PROVIDERS as readonly string[]).includes(provider)
    && !isProviderGloballyDisabled(provider);
  return isAgent ? { tab: 'agents', agent: provider as AgentProvider, category: 'account' } : { tab: 'vendors' };
}
