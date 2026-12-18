import { useCallback, useEffect, useState } from 'react';

import { api } from '../../../utils/api';
import {
  parseMemberRemovalRefusal, parseRemovalPreview, readContractRefusal,
} from '../../../utils/retentionContract';

export type ManagedUserRole = 'owner' | 'admin' | 'user';
export type ManagedUserStatus = 'active' | 'disabled';

export type ManagedUser = {
  id: number;
  username: string;
  role: ManagedUserRole;
  status: ManagedUserStatus;
  created_at?: string;
  last_login?: string | null;
  avatar_url?: string | null;
};

export type ManagedInvite = {
  id: number;
  role: ManagedUserRole;
  email: string | null;
  status: 'pending' | 'accepted' | 'revoked';
  expires_at: string;
  created_at: string;
};

export type CreatedInvite = {
  token: string;
  role: ManagedUserRole;
  expiresAt: string;
};

type MutationResult = { success: true } | { success: false; error: string };
/**
 * `code`: the server's refusal code, e.g. `MEMBER_STARS_WOULD_EXPIRE` (ADR-259 D8), whose
 * `keptOnlyByStar` is the count to show before asking again (null for other refusals).
 */
export type DeleteUserResult =
  | { success: true }
  | { success: false; error: string; code: string | null; keptOnlyByStar: number | null };

export type SsoLinkFailure = 'wrong_password' | 'rate_limited' | 'forbidden' | 'not_found' | 'failed' | 'network';
export type SsoLinkResult = { success: true } | { success: false; reason: SsoLinkFailure };

/** Classifies a failed /api/auth/oidc/link DELETE (server text is English-only). */
function ssoUnlinkFailure(status: number): SsoLinkFailure {
  switch (status) {
    case 401:
      return 'wrong_password';
    case 403:
      return 'forbidden';
    case 404:
      return 'not_found';
    case 429:
      return 'rate_limited';
    default:
      return 'failed';
  }
}

async function readError(response: Response, fallback: string): Promise<string> {
  try {
    const payload = (await response.json()) as { error?: string; message?: string };
    return payload?.error ?? payload?.message ?? fallback;
  } catch {
    return fallback;
  }
}

/** A refused delete in either error shape, with the 409's star count when it sent one. */
async function readRefusal(response: Response, fallback: string): Promise<DeleteUserResult> {
  const body: unknown = await Promise.resolve().then(() => response.json()).catch(() => null);
  const { code, message } = readContractRefusal(response.status, body);
  return {
    success: false,
    error: message || fallback,
    code,
    keptOnlyByStar: parseMemberRemovalRefusal(response.status, body),
  };
}

/**
 * Data + mutations for the Users admin tab (C-UI-2 / C-UI-3).
 *
 * Reads the user and pending-invite lists, and exposes owner-only mutations
 * (role change, suspend/activate), invite creation and revocation. Role/status
 * authorization is enforced server-side; this hook surfaces server errors.
 */
export function useUsersAdmin(enabled: boolean) {
  const [users, setUsers] = useState<ManagedUser[]>([]);
  const [invites, setInvites] = useState<ManagedInvite[]>([]);
  const [isLoading, setIsLoading] = useState(enabled);
  const [loadError, setLoadError] = useState(false);
  const [invitesError, setInvitesError] = useState(false);

  const refresh = useCallback(async () => {
    setIsLoading(true);
    const [usersResult, invitesResult] = await Promise.allSettled([
      readList<ManagedUser>(() => api.auth.listUsers(), 'users'),
      readList<ManagedInvite>(() => api.auth.listInvites(), 'invites'),
    ]);
    if (usersResult.status === 'fulfilled') setUsers(usersResult.value);
    if (invitesResult.status === 'fulfilled') setInvites(invitesResult.value);
    setLoadError(usersResult.status === 'rejected');
    setInvitesError(invitesResult.status === 'rejected');
    setIsLoading(false);
  }, []);

  useEffect(() => {
    if (enabled) {
      void refresh();
    }
  }, [enabled, refresh]);

  const updateRole = useCallback(
    async (id: number, role: ManagedUserRole): Promise<MutationResult> => {
      try {
        const res = await api.auth.updateUserRole(id, role);
        if (!res.ok) {
          return { success: false, error: await readError(res, 'Failed to update role') };
        }
        await refresh();
        return { success: true };
      } catch {
        return { success: false, error: 'Network error' };
      }
    },
    [refresh],
  );

  const updateStatus = useCallback(
    async (id: number, status: ManagedUserStatus): Promise<MutationResult> => {
      try {
        const res = await api.auth.updateUserStatus(id, status);
        if (!res.ok) {
          return { success: false, error: await readError(res, 'Failed to update status') };
        }
        await refresh();
        return { success: true };
      } catch {
        return { success: false, error: 'Network error' };
      }
    },
    [refresh],
  );

  const createInvite = useCallback(
    async (
      role: ManagedUserRole,
      ttlHours?: number,
    ): Promise<{ success: true; invite: CreatedInvite } | { success: false; error: string }> => {
      try {
        const res = await api.auth.createInvite({ role, ttlHours });
        if (!res.ok) {
          return { success: false, error: await readError(res, 'Failed to create invite') };
        }
        const payload = (await res.json()) as { invite?: CreatedInvite };
        if (!payload.invite) {
          return { success: false, error: 'Failed to create invite' };
        }
        await refresh();
        return { success: true, invite: payload.invite };
      } catch {
        return { success: false, error: 'Network error' };
      }
    },
    [refresh],
  );

  const resetPassword = useCallback(
    async (
      id: number,
    ): Promise<{ success: true; tempPassword: string } | { success: false; error: string }> => {
      try {
        const res = await api.auth.resetUserPassword(id);
        if (!res.ok) {
          return { success: false, error: await readError(res, 'Failed to reset password') };
        }
        const payload = (await res.json()) as { tempPassword?: string };
        if (!payload.tempPassword) {
          return { success: false, error: 'Failed to reset password' };
        }
        return { success: true, tempPassword: payload.tempPassword };
      } catch {
        return { success: false, error: 'Network error' };
      }
    },
    [],
  );

  const revokeInvite = useCallback(
    async (id: number): Promise<MutationResult> => {
      try {
        const res = await api.auth.revokeInvite(id);
        if (!res.ok) {
          return { success: false, error: await readError(res, 'Failed to revoke invite') };
        }
        await refresh();
        return { success: true };
      } catch {
        return { success: false, error: 'Network error' };
      }
    },
    [refresh],
  );

  // ADR-259 D8: `acknowledgeStarExpiry` says the owner saw `removalPreview`'s count;
  // without it the server refuses with 409 MEMBER_STARS_WOULD_EXPIRE.
  const deleteUser = useCallback(
    async (id: number, options: { acknowledgeStarExpiry: boolean } = { acknowledgeStarExpiry: false }):
      Promise<DeleteUserResult> => {
      try {
        const res = await api.auth.deleteUser(id, options);
        if (!res.ok) {
          return readRefusal(res, 'Failed to delete user');
        }
        await refresh();
        return { success: true };
      } catch {
        return { success: false, error: 'Network error', code: null, keptOnlyByStar: null };
      }
    },
    [refresh],
  );

  // ADR-259 D8: conversations only this member's stars keep that are already past
  // the retention period. Null when the count cannot be read.
  const removalPreview = useCallback(async (id: number): Promise<number | null> => {
    try {
      const res = await api.auth.userRemovalPreview(id);
      if (!res.ok) return null;
      return parseRemovalPreview(await res.json());
    } catch {
      return null;
    }
  }, []);

  // SSO identity links (B-728, B-1410). No list endpoint exists, so the tab
  // cannot show who is linked. Only removal is offered: linking an account is
  // done by its member themself, never by an administrator.
  const unlinkSsoIdentity = useCallback(async (id: number): Promise<SsoLinkResult> => {
    try {
      const res = await api.auth.oidc.unlink(id);
      return res.ok ? { success: true } : { success: false, reason: ssoUnlinkFailure(res.status) };
    } catch {
      return { success: false, reason: 'network' };
    }
  }, []);

  const unlinkOwnSsoIdentity = useCallback(async (currentPassword: string): Promise<SsoLinkResult> => {
    try {
      const res = await api.auth.oidc.unlinkSelf(currentPassword);
      return res.ok ? { success: true } : { success: false, reason: ssoUnlinkFailure(res.status) };
    } catch {
      return { success: false, reason: 'network' };
    }
  }, []);

  return {
    users,
    invites,
    isLoading,
    loadError,
    invitesError,
    refresh,
    updateRole,
    updateStatus,
    createInvite,
    revokeInvite,
    resetPassword,
    deleteUser,
    removalPreview,
    unlinkSsoIdentity,
    unlinkOwnSsoIdentity,
  };
}

/** Reject malformed replies so a failed read cannot replace the prior list. */
async function readList<T>(request: () => Promise<Response>, key: string): Promise<T[]> {
  const response = await request();
  if (!response.ok) throw new Error('List request failed');
  const payload = await response.json();
  if (!Array.isArray(payload?.[key])) throw new Error('Invalid list');
  return payload[key];
}
