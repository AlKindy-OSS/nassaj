/**
 * ADR-273 §4 — the one controller behind the credential choice: the section inside the composer's
 * model picker, the "no longer available" notice above the composer, and the check before a send.
 *
 * `free` bodies are switched by their own route and the change applies from the next turn; a
 * `new_chat_only` body (Codex) keeps its chat as it is, so a pick only offers a new chat; a chat
 * not started yet keeps the pick for its first turn.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { LLMProvider, ProviderModelsDefinition } from '../../types/app';
import { authenticatedFetch } from '../../utils/api';
import { embeddedModels } from '../chat/hooks/providerModelOffers';
import type { SettingsDeepLink } from '../settings/types/types';

import {
  forgetRejection, lastReplyElsewhere, noteStoredRejection, onTurnEnded, pickedCredentialId, rejectionOf, setPickedCredential, setShownCredential,
  type Rejection, type ReplyElsewhere,
} from './credentialTurns';
import {
  accountName, credentialById, credentialName, credentialSettingsOf, hasUsable, isLost, modelsUrl, mustChoose, offersChoice, parseCredentialChoice, pickerGroup,
  type CredentialChoiceView, type PickerCredential,
} from './pickerCredentials';

/** Why a pick changed nothing, as an i18n leaf of the picker's `error` group, or a `reason` leaf. */
export type CredentialChoiceError = { kind: 'error'; key: 'generic' | 'notFound' } | { kind: 'reason'; key: string };

type Loaded = { key: string; view: CredentialChoiceView | null; models: ProviderModelsDefinition | null };

export type CredentialChoiceController = {
  /** The server's answer: undefined before it, null when the feature is off here. */
  view: CredentialChoiceView | null | undefined;
  /** The models the active credential serves, in place of the default credential's list. */
  models: ProviderModelsDefinition | null;
  /** The catalog entry `models` replaces. */
  modelsProvider: string | null;
  /** Reads those models again, past the server's cache. */
  retryModels: () => Promise<void>;
  offered: boolean;
  /** Some account of the list works; without one the way forward is Settings. */
  anyUsable: boolean;
  /** Something to say about the account: a choice, or whose it is when the only one is someone else's. */
  shown: boolean;
  mustChoose: boolean;
  /** The account in use, when it works: what a refused message can be sent on. */
  readyId: string | null;
  /** The credential the next turn runs on, once a lost one is replaced. */
  usableId: string | null;
  /** The credential whose usage this chat spends, or null while it follows the member's default. */
  pinnedForUsage: string | null;
  /** The last reply ran on another credential than this chat's; null once one runs on its own. */
  replyElsewhere: ReplyElsewhere | null;
  /** The account this chat's provider refused in the last turn. */
  rejected: Rejection | null;
  switchingId: string | null;
  /** The credential the member's pick applied to, until the picker closes. */
  applied: string | null;
  error: CredentialChoiceError | null;
  /** A pick that needs a new chat, waiting for the member's yes. */
  newChatOffer: PickerCredential | null;
  select: (item: PickerCredential) => Promise<void>;
  startNewChat: () => void;
  dismiss: () => void;
  /** Counts requests to open the picker on its credentials (from a notice or a refused message). */
  openRequest: number;
  requestOpen: () => void;
  nameOf: (credentialId: string | null) => string | null;
  /** Where these accounts are managed. */
  settings: SettingsDeepLink;
};

type Options = {
  /** The chat's own harness. */
  provider: string;
  engine: string | null;
  sessionId: string | null;
  enabled: boolean;
  /** When each provider's default list was last read: a newer one means these models are due too. */
  modelsReadAt?: Partial<Record<string, { updatedAt: string }>>;
  /** Opens an empty chat on the same harness; the pick is already kept for it. */
  onStartNewChat: () => void;
};

/** By then the server has replaced the expired list it served, or a read joins that work. */
const REVALIDATED_AFTER_MS = 3000;

const NO_MODELS: ProviderModelsDefinition = { OPTIONS: [], DEFAULT: '' };

const NOTHING_LOADED: Loaded = { key: '', view: null, models: null };

/**
 * The credential the turns of a chat should name: the usable one on screen. A started Codex chat
 * with no pin stays where its history is, and a body that takes no choice names none.
 */
function shownChoice(view: CredentialChoiceView, started: boolean): string | null {
  const isPinned = view.activeSource === 'session';
  if (view.switching === 'none' || isLost(view) || (started && !isPinned && view.switching !== 'free')) return null;
  return credentialById(view, view.activeCredentialId)?.state === 'usable' ? view.activeCredentialId : null;
}

/** The picker payload of one chat; a newer read always wins, and a failed one keeps the last answer. */
function usePickerPayload({ provider, engine, sessionId, enabled, modelsReadAt }: Omit<Options, 'onStartNewChat'>) {
  const group = useMemo(() => (enabled ? pickerGroup(provider, engine) : null), [enabled, provider, engine]);
  const key = group ? `${group.provider}|${group.body ?? ''}|${sessionId ?? ''}` : '';
  const [loaded, setLoaded] = useState<Loaded>(NOTHING_LOADED);
  const requestRef = useRef(0);

  const [expired, setExpired] = useState<Loaded | null>(null);

  const read = useCallback(async (credentialId: string | null, bypassCache = false): Promise<boolean> => {
    const id = ++requestRef.current;
    if (!group) return true;
    const response = await authenticatedFetch(modelsUrl(group, sessionId, credentialId, bypassCache));
    if (!response.ok) return false;
    const { data } = (await response.json()) as {
      data?: { models?: ProviderModelsDefinition; rejected?: unknown; revalidating?: boolean };
    };
    if (id !== requestRef.current) return true;
    noteStoredRejection(sessionId, data?.rejected);
    const next: Loaded = { key, view: parseCredentialChoice(data), models: data?.models ?? null };
    setLoaded(next);
    setExpired(data?.revalidating === true && next.view ? next : null);
    return true;
  }, [group, key, sessionId]);

  const refresh = useCallback(async ({ bypassCache = false, isNewAccount = false } = {}) => {
    const target = { sessionId, provider, engine };
    const picked = pickedCredentialId(target);
    let requestId = 0;
    const attempt = (credentialId: string | null, bypass = false) => {
      const answer = read(credentialId, bypass);
      requestId = requestRef.current;
      return answer;
    };
    try {
      if (await attempt(picked, bypassCache)) return;
      if (picked) {
        // The pick itself was refused (deleted, or its share ended): forget it and show what is left.
        setPickedCredential(target, null);
        if (await attempt(null)) return;
      }
    } catch {
      // Offline: the last answer stays; the next turn or opening the chat reads again.
    }
    if (!group || !isNewAccount || requestId !== requestRef.current) return;
    // B-2133: the list on screen is the previous account's, so it is not kept as this one's.
    const models = { ...(embeddedModels(group.provider as LLMProvider) ?? NO_MODELS), degraded: true };
    setLoaded((last) => (last.key === key ? { ...last, models } : last));
  }, [group, key, read, sessionId, provider, engine]);

  useEffect(() => { void refresh(); }, [refresh]);
  const current = loaded.key === key && key !== '' ? loaded : null;
  const view = current?.view ?? null;
  // A turn may have pinned the chat, or found its credential gone. Nothing to follow while the feature is off.
  const follows = view !== null;
  useEffect(() => (follows
    ? onTurnEnded((end) => {
      if (end.sessionId !== null && end.sessionId !== sessionId) return false;
      // Without a chat it is the member's accounts that changed.
      void refresh({ isNewAccount: end.sessionId === null });
      return end.sessionId === sessionId;
    })
    : undefined), [follows, refresh, sessionId]);
  // Another tab may have moved the chat while this one was in the background.
  useEffect(() => (follows ? onPageReturn(() => { void refresh(); }) : undefined), [follows, refresh]);
  // B-2133: an expired list is replaced by the server after its answer, and the same list may
  // have been read anew for the new-chat picker: both leave this one behind until it is read again.
  useEffect(() => {
    if (!expired) return undefined;
    const timer = setTimeout(() => { setExpired(null); void refresh(); }, REVALIDATED_AFTER_MS);
    return () => clearTimeout(timer);
  }, [expired, refresh]);
  const readAt = group ? modelsReadAt?.[group.provider]?.updatedAt : undefined;
  const seenReadAt = useRef<{ key: string; readAt: string } | null>(null);
  useEffect(() => {
    if (!readAt) return;
    const seen = seenReadAt.current;
    seenReadAt.current = { key, readAt };
    if (follows && seen?.key === key && seen.readAt !== readAt) void refresh();
  }, [follows, key, readAt, refresh]);
  useEffect(() => {
    setShownCredential({ sessionId, provider, engine }, view && shownChoice(view, sessionId !== null));
  }, [view, sessionId, provider, engine]);

  return { group, refresh, current };
}

const RETURN_GAP_MS = 1000;

/** The tab is looked at again. Focus and visibility arrive together: one read answers both. */
function onPageReturn(callback: () => void): () => void {
  let last = 0;
  const returned = () => {
    if (document.visibilityState === 'hidden' || Date.now() - last < RETURN_GAP_MS) return;
    last = Date.now();
    callback();
  };
  window.addEventListener('focus', returned);
  document.addEventListener('visibilitychange', returned);
  return () => {
    window.removeEventListener('focus', returned);
    document.removeEventListener('visibilitychange', returned);
  };
}

async function writeSwitch(provider: string, sessionId: string, credentialId: string): Promise<CredentialChoiceError | null> {
  try {
    const response = await authenticatedFetch(
      `/api/providers/${encodeURIComponent(provider)}/sessions/${encodeURIComponent(sessionId)}/credential`,
      { method: 'PUT', body: JSON.stringify({ credentialId }) },
    );
    if (response.ok) return null;
    const { error } = (await response.json().catch(() => ({}))) as { error?: { code?: string; details?: { reason?: string } } };
    if (response.status === 404) return { kind: 'error', key: 'notFound' };
    return error?.details?.reason ? { kind: 'reason', key: error.details.reason } : { kind: 'error', key: 'generic' };
  } catch {
    return { kind: 'error', key: 'generic' };
  }
}

export function useCredentialChoice(options: Options): CredentialChoiceController {
  const { provider, engine, sessionId, onStartNewChat } = options;
  const { t } = useTranslation('chat');
  const { group, refresh, current } = usePickerPayload(options);
  const [switchingId, setSwitchingId] = useState<string | null>(null);
  const [applied, setApplied] = useState<string | null>(null);
  const [error, setError] = useState<CredentialChoiceError | null>(null);
  const [newChatOffer, setNewChatOffer] = useState<PickerCredential | null>(null);
  const [openRequest, setOpenRequest] = useState(0);
  const view = group ? current?.view : null;
  // Read at render: every finished turn reloads the payload, which renders this again.
  const replyElsewhere = lastReplyElsewhere(sessionId);

  const dismiss = useCallback(() => { setApplied(null); setError(null); setNewChatOffer(null); }, []);
  useEffect(() => { dismiss(); }, [dismiss, provider, engine, sessionId]);

  const select = useCallback(async (item: PickerCredential) => {
    if (!view || switchingId) return;
    dismiss();
    if (item.id === view.activeCredentialId && item.state === 'usable') return;
    if (sessionId && view.switching === 'new_chat_only') { setNewChatOffer(item); return; }
    setSwitchingId(item.id);
    const failure = sessionId ? await writeSwitch(provider, sessionId, item.id) : null;
    if (!failure) setPickedCredential({ sessionId, provider, engine }, sessionId ? null : item.id);
    if (!failure) forgetRejection(sessionId);
    // Read again either way: a refusal means the list itself has changed.
    await refresh({ isNewAccount: !failure });
    setError(failure);
    if (!failure) setApplied(credentialName(item));
    setSwitchingId(null);
  }, [view, switchingId, dismiss, sessionId, provider, engine, refresh]);

  const startNewChat = useCallback(() => {
    if (!newChatOffer) return;
    setPickedCredential({ sessionId: null, provider, engine }, newChatOffer.id);
    dismiss();
    onStartNewChat();
  }, [newChatOffer, provider, engine, dismiss, onStartNewChat]);

  const nameOf = useCallback((credentialId: string | null) => {
    const item = view ? credentialById(view, credentialId) : null;
    return item ? accountName(item, t) : null;
  }, [view, t]);

  const choosesFirst = Boolean(view && mustChoose(view));
  const usableId = view && !choosesFirst ? view.fallbackCredentialId ?? view.activeCredentialId : null;
  const active = view ? credentialById(view, view.activeCredentialId) : null;
  const offered = Boolean(view && offersChoice(view));
  const followsDefault = !view || view.activeSource === 'default' || view.activeSource === 'own_primary';
  return {
    view,
    models: view ? current?.models ?? null : null,
    modelsProvider: group?.provider ?? null,
    retryModels: useCallback(() => refresh({ bypassCache: true }), [refresh]),
    offered,
    shown: offered || Boolean(active?.owner),
    readyId: view && !isLost(view) && active?.state === 'usable' ? active.id : null,
    mustChoose: choosesFirst,
    anyUsable: Boolean(view && hasUsable(view)),
    rejected: view ? rejectionOf(sessionId) : null,
    usableId,
    pinnedForUsage: followsDefault ? null : usableId,
    replyElsewhere, switchingId, applied, error, newChatOffer, select, startNewChat, dismiss, openRequest, nameOf,
    settings: credentialSettingsOf(provider, group?.provider ?? null),
    requestOpen: useCallback(() => setOpenRequest((count) => count + 1), []),
  };
}
