import { useCallback, useEffect, useRef, useState } from 'react';

import { filterDisabledProviders } from '../../../../shared/disabledProviders';
import { api } from '../../../utils/api';
import { announceProviderAccountChanged } from '../../provider-auth/providerAccountEvents';

/**
 * Providers a member may delegate their credential for (T-1675). Mirrors the
 * backend `GRANTABLE_PROVIDERS` (every known provider). Note the
 * policy key is `agy`, not `antigravity` — the one place the two spaces differ.
 */
export type GrantProvider =
  | 'claude'
  | 'gemini'
  | 'codex'
  | 'agy'
  | 'opencode'
  | 'kimi'
  | 'deepseek'
  | 'glm';

/**
 * `qwen` is deliberately ABSENT (T-1906, owner decision 2026-09-28): its
 * Coding Plan key is now a personal, single-key credential consumed through
 * OpenCode's own model routing, not a delegable per-provider grant — the
 * server drops it from `GRANTABLE_PROVIDERS` for the same reason.
 */
const GRANT_PROVIDERS: GrantProvider[] = filterDisabledProviders([
  'claude',
  'gemini',
  'codex',
  'agy',
  'opencode',
  'kimi',
  'deepseek',
  'glm',
]);

/**
 * Agents-settings agent id → grant unit. `antigravity` is keyed `agy` in the
 * policy, and agy's grant is stored under the key `gemini` — only the name of
 * its `~/.gemini` credential home, not a provider (mirrors `credentialUnit` on
 * the server). Agents with no
 * credential to delegate (sakana) map to `null`, so the Account tab renders
 * no sharing section for them.
 */
export function agentToGrantProvider(agent: string): GrantProvider | null {
  const key = agent === 'antigravity' ? 'agy' : agent;
  if (!GRANT_PROVIDERS.includes(key as GrantProvider)) {
    return null;
  }
  return key === 'agy' ? 'gemini' : (key as GrantProvider);
}

/** A grant the caller OWNS: who they shared with and that member's answer. */
export type GivenGrant = {
  provider: string;
  userId: number;
  username: string;
  /** The grantee parked it and runs on their own credential. */
  declined: boolean;
  createdAt: string;
};

/** A grant OFFERED to the caller. */
export type ReceivedGrant = {
  provider: string;
  ownerUserId: number;
  ownerUsername: string;
  declined: boolean;
  createdAt: string;
  /** The one this member's spawns actually run on right now. */
  inUse: boolean;
  /**
   * ADR-200 S9: the grantor's link mode. A grant runs on the grantor's account
   * AND in the grantor's mode, so `api_key` here means the grantee is billed by
   * usage. `null` or absent (flag OFF, unreadable record): no badge.
   */
  grantorLinkMode?: 'subscription' | 'api_key' | null;
};

export type GrantMember = { id: number; username: string };

export type CredentialGrantsOverview = {
  selections?: Record<string, { ownerUserId: number | null; lost: boolean }>;
  providers: string[];
  given: GivenGrant[];
  received: ReceivedGrant[];
  members: GrantMember[];
  /** ADR-248: Claude grants keep the member's own settings, rules and hooks (server switch). */
  claudeGrantOwnDir: boolean;
};

const EMPTY: CredentialGrantsOverview = { providers: [], given: [], received: [], members: [], claudeGrantOwnDir: false };

async function readError(response: Response, fallback: string): Promise<string> {
  try {
    const payload = (await response.json()) as { error?: string; message?: string };
    return payload?.error ?? payload?.message ?? fallback;
  } catch {
    return fallback;
  }
}

async function readOverview(response: Response): Promise<CredentialGrantsOverview> {
  const payload = (await response.json()) as { data?: Partial<CredentialGrantsOverview> };
  const data = payload?.data ?? {};
  return {
    selections: data.selections,
    providers: Array.isArray(data.providers) ? data.providers : [],
    given: Array.isArray(data.given) ? data.given : [],
    received: Array.isArray(data.received) ? data.received : [],
    members: Array.isArray(data.members) ? data.members : [],
    claudeGrantOwnDir: data.claudeGrantOwnDir === true,
  };
}

/**
 * The caller's credential-grant picture and the two self-scoped writes:
 * `setGrantees` (as owner: whom my credential is shared with, per provider) and
 * `selectGrant` (as grantee: which offered grant I run on, `null` = my own).
 * Every write returns the server's fresh overview, so the UI never guesses.
 */
export function useCredentialGrants(enabled: boolean) {
  const [overview, setOverview] = useState<CredentialGrantsOverview>(EMPTY);
  const request = useRef(0);
  const [loading, setLoading] = useState(enabled);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const id = ++request.current;
    setLoading(true);
    setError(null);
    try {
      const res = await api.credentialGrants.overview();
      if (!res.ok) {
        const message = await readError(res, 'Failed to load credential sharing');
        if (id === request.current) setError(message);
        return;
      }
      const next = await readOverview(res);
      if (id === request.current) setOverview(next);
    } catch {
      if (id === request.current) setError('Network error');
    } finally {
      if (id === request.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (enabled) {
      void refresh();
      return () => { request.current += 1; };
    }
  }, [enabled, refresh]);

  const applyWrite = useCallback(async (request: () => Promise<Response>, fallback: string) => {
    setSaving(true);
    setError(null);
    try {
      const res = await request();
      if (!res.ok) {
        setError(await readError(res, fallback));
        return false;
      }
      setOverview(await readOverview(res));
      return true;
    } catch {
      setError('Network error');
      return false;
    } finally {
      setSaving(false);
    }
  }, []);

  const setGrantees = useCallback(
    (provider: GrantProvider, userIds: number[]) =>
      applyWrite(() => api.credentialGrants.setGrantees(provider, userIds), 'Failed to update sharing'),
    [applyWrite],
  );

  const selectGrant = useCallback(
    async (provider: GrantProvider, ownerUserId: number | null) => {
      const isSwitched = await applyWrite(() => api.credentialGrants.use(provider, ownerUserId), 'Failed to switch credential');
      if (isSwitched) announceProviderAccountChanged(provider);
      return isSwitched;
    },
    [applyWrite],
  );

  return { overview, receivedOverview: overview !== EMPTY, loading, saving, error, refresh, setGrantees, selectGrant };
}
