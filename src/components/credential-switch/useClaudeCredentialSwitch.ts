/**
 * T-2159 m3 — the one controller behind the composer's subscription switcher and
 * the "your chosen subscription stopped" notice. Both read the same snapshot of
 * GET /api/providers/claude/usage/options, so they can never disagree.
 *
 * A switch (PUT /api/credential-grants/claude/use) takes effect on the NEXT
 * spawn: the running turn finishes on the old credential. The hook therefore
 * reports `note: 'applied'` after a successful switch instead of pretending the
 * change is already live, and refreshes both the options and the shared usage
 * widget so they describe the new active credential.
 *
 * A lost selection: the server falls back to the member's own credential when
 * it is linked (credential-principal.js `decideUnitPrincipal`) yet keeps
 * reporting `selectionLost` until the member chooses again. So the notice says
 * "you're back on your own" in that case, and choosing the already-active
 * "My subscription" row still sends PUT null — that is how the member clears it.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { api } from '../../utils/api';
import type { CredentialNotLinkedInfo } from '../credential-link/credentialNotLinked';
import { notifyClaudeUsageTurnEnd } from '../quick-settings-panel/hooks/useClaudeUsageShared';

import {
  optionOwnerId,
  parseClaudeCredentialOptions,
  type ClaudeCredentialOption,
  type ClaudeCredentialOptions,
} from './claudeCredentialOptions';

/** Why a switch failed, as an i18n leaf under `credentialGrants.switcher.error`. */
export type SwitchErrorKey = 'notFound' | 'rateLimited' | 'generic';

export type ClaudeCredentialSwitchController = {
  options: ClaudeCredentialOption[];
  /** At least one grantor option besides the member's own subscription. */
  hasGrants: boolean;
  /** An options read is in flight (drives `aria-busy`). */
  loading: boolean;
  /** Key of the option a PUT is in flight for, or null. */
  switchingKey: number | 'own' | null;
  note: 'applied' | null;
  error: SwitchErrorKey | null;
  /** The chosen grant stopped working: the notice to show, or null. */
  lostNotice: CredentialNotLinkedInfo | null;
  /** Hides the current lost-grant notice until the selection changes. */
  dismissLost: () => void;
  open: boolean;
  setOpen: (open: boolean) => void;
  refresh: () => Promise<void>;
  select: (option: ClaudeCredentialOption) => Promise<boolean>;
};

const NOTE_MS = 4000;
const EMPTY: ClaudeCredentialOptions = { options: [], selectionLost: null };

function errorKeyFor(status: number): SwitchErrorKey {
  if (status === 404) return 'notFound';
  if (status === 429) return 'rateLimited';
  return 'generic';
}

/** A member's name by id from the grants overview; used to name a lost grantor. */
async function readMemberName(ownerUserId: number): Promise<string | null> {
  try {
    const res = await api.credentialGrants.overview();
    if (!res.ok) return null;
    const payload = (await res.json()) as { data?: { members?: Array<{ id: number; username: string }> } };
    return payload?.data?.members?.find((member) => member.id === ownerUserId)?.username ?? null;
  } catch {
    return null;
  }
}

/** The own option can run a turn: anything but "unreadable because not linked". */
function ownIsLinked(options: ClaudeCredentialOption[]): boolean {
  const own = options.find((option) => option.source.kind === 'own');
  return Boolean(own) && !(own!.availability === 'unknown' && own!.code === 'CLAUDE_NOT_LINKED');
}

function buildLostNotice(state: ClaudeCredentialOptions, name: string | null): CredentialNotLinkedInfo | null {
  const lost = state.selectionLost;
  if (!lost) return null;
  return {
    provider: 'claude',
    reason: lost.reason === 'grant_unavailable' ? 'selected_grant_unavailable' : lost.reason,
    grantorUsername: name ?? `#${lost.ownerUserId}`,
    settingsAgent: 'claude',
    selectionLost: true,
    ...(ownIsLinked(state.options) ? { ownFallback: true } : {}),
  };
}

const lostKey = (state: ClaudeCredentialOptions) =>
  (state.selectionLost ? `${state.selectionLost.ownerUserId}:${state.selectionLost.reason}` : null);

/** The options snapshot and its refresher; a newer read always wins. */
function useOptionsSnapshot(enabled: boolean) {
  const [state, setState] = useState<ClaudeCredentialOptions>(EMPTY);
  const [lostName, setLostName] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const requestRef = useRef(0);

  const refresh = useCallback(async () => {
    const id = ++requestRef.current;
    setLoading(true);
    try {
      const res = await api.providers.claudeUsageOptions();
      if (id !== requestRef.current || !res.ok) return;
      const next = parseClaudeCredentialOptions(await res.json());
      if (id !== requestRef.current) return;
      setState(next);
      const name = next.selectionLost ? await readMemberName(next.selectionLost.ownerUserId) : null;
      if (id === requestRef.current) setLostName(name);
    } catch {
      // Keep the last good snapshot: a network blip must not hide the switcher.
    } finally {
      if (id === requestRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (enabled) { void refresh(); return; }
    requestRef.current += 1;
    setState(EMPTY);
  }, [enabled, refresh]);

  return { state, lostName, loading, refresh };
}

/** "Applies from the next message", shown for a few seconds after a switch. */
function useAppliedNote() {
  const [note, setNote] = useState<'applied' | null>(null);
  const timer = useRef<number | null>(null);
  const clear = useCallback(() => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
  }, []);
  useEffect(() => clear, [clear]);
  const show = useCallback(() => {
    clear();
    setNote('applied');
    timer.current = window.setTimeout(() => setNote(null), NOTE_MS);
  }, [clear]);
  const hide = useCallback(() => { clear(); setNote(null); }, [clear]);
  return { note, show, hide };
}

/** PUT /use for one option, then re-read the options whatever the outcome. */
function useSelect(refresh: () => Promise<void>, selectionLost: boolean, appliedNote: ReturnType<typeof useAppliedNote>) {
  const [switchingKey, setSwitchingKey] = useState<number | 'own' | null>(null);
  const [error, setError] = useState<SwitchErrorKey | null>(null);
  const { show, hide } = appliedNote;

  const select = useCallback(async (option: ClaudeCredentialOption) => {
    const ownerUserId = optionOwnerId(option.source);
    // The active row is a no-op, except "My subscription" while a lost choice
    // is still recorded: choosing it is what clears that choice.
    const clearsLost = selectionLost && ownerUserId === null;
    if ((option.active && !clearsLost) || switchingKey !== null) return option.active;
    setSwitchingKey(ownerUserId ?? 'own');
    setError(null);
    hide();
    let ok = false;
    try {
      const res = await api.credentialGrants.use('claude', ownerUserId);
      ok = res.ok;
      if (!ok) setError(errorKeyFor(res.status));
    } catch {
      setError('generic');
    }
    // Re-read either way: a 404 means the list itself has changed.
    await refresh();
    if (ok) { show(); notifyClaudeUsageTurnEnd(); }
    setSwitchingKey(null);
    return ok;
  }, [refresh, selectionLost, switchingKey, show, hide]);

  return { select, switchingKey, error };
}

/**
 * @param enabled  false for a non-Claude session or a signed-out user: no
 *                 request is made and the controller reports nothing.
 */
export function useClaudeCredentialSwitch(enabled: boolean): ClaudeCredentialSwitchController {
  const { state, lostName, loading, refresh } = useOptionsSnapshot(enabled);
  const appliedNote = useAppliedNote();
  const { select, switchingKey, error } = useSelect(refresh, state.selectionLost !== null, appliedNote);
  const [open, setOpen] = useState(false);
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);

  useEffect(() => { if (!enabled) setOpen(false); }, [enabled]);

  const currentLostKey = lostKey(state);
  const lostNotice = useMemo(() => buildLostNotice(state, lostName), [state, lostName]);
  const dismissLost = useCallback(() => setDismissedKey(currentLostKey), [currentLostKey]);
  const visibleLost = enabled && currentLostKey !== dismissedKey ? lostNotice : null;

  return {
    options: state.options,
    hasGrants: state.options.some((option) => option.source.kind === 'grant'),
    loading,
    switchingKey,
    note: appliedNote.note,
    error,
    lostNotice: visibleLost,
    dismissLost,
    open,
    setOpen,
    refresh,
    select,
  };
}
