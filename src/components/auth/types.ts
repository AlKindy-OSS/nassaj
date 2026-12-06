import type { AuthenticationResponseJSON } from '@simplewebauthn/browser';
import type { ReactNode } from 'react';

import type { OidcFailureReason } from './oidc';

export type UserRole = 'owner' | 'admin' | 'user';
export type UserStatus = 'active' | 'disabled';

export type AuthUser = {
  id?: number | string;
  username: string;
  role?: UserRole;
  status?: UserStatus;
  // Set by the server after an admin password reset; cleared once the user
  // rotates their own password. Surfaced to gate the app behind a forced change.
  mustChangePassword?: boolean;
  // Optional profile picture URL, returned by /api/auth/me and /api/auth/user.
  avatarUrl?: string;
  [key: string]: unknown;
};

// `code` carries the server's machine-readable refusal (e.g. T-1939
// `sso_required`) so a view can show a specific, translated message.
export type AuthActionResult = {
  success: true;
  /** T-2146: API keys the server revoked during a self-service password change. */
  revokedApiKeys?: number;
} | {
  success: false;
  error: string;
  code?: string;
  /** T-2035: set with code `login_temporarily_locked`; seconds until the lock ends. */
  retryAfterSeconds?: number;
};

// SSO results carry a reason code, not server text: the return page owns the
// translated message for each failure.
export type OidcLoginResult = { success: true } | { success: false; reason: OidcFailureReason };

export type AuthSessionPayload = {
  success?: boolean;
  token?: string;
  user?: AuthUser;
  wallet?: { generation: number; activeSlotId: string | null };
  passwordChangeRequired?: boolean;
  /** T-2146: PATCH /api/auth/me/password — number of API keys revoked. */
  revokedApiKeys?: number;
  error?: string;
  message?: string;
  code?: string;
};

export type AuthStatusPayload = {
  needsSetup?: boolean;
  deviceAccountSessionsEnabled?: boolean;
  ssoLoginAvailable?: boolean;
  /** ADR-H20 N1: the node sends unauthenticated visits straight to the IdP. */
  ssoAutoSignIn?: boolean;
};

export type AuthUserPayload = {
  user?: AuthUser;
  // True when the deployment has more than one active account. Absent on older
  // servers — read as `false` (single user), which hides per-conversation
  // attribution rather than showing avatars nobody needs.
  isMultiUser?: boolean;
  // True when the server answered through the single-purpose forced-rotation
  // cookie: the client must re-enter password-change-only mode (B-1533).
  passwordChangeSession?: boolean;
};

export type OnboardingStatusPayload = {
  hasCompletedOnboarding?: boolean;
};

export type ApiErrorPayload = {
  error?: string;
  message?: string;
  code?: string;
};

// Passkey summary as returned by /api/auth/webauthn (register/verify and
// GET /credentials). Mirrors WebAuthnCredentialSummary on the server —
// snake_case row fields, never the public key bytes.
export type PasskeyCredentialSummary = {
  id: string;
  user_id: number;
  counter: number;
  transports: string | null;
  // 'singleDevice' (device-bound) or 'multiDevice' (synced) per WebAuthn.
  device_type: string | null;
  // SQLite boolean (0/1) — true when the passkey is backed up/synced.
  backed_up: number | boolean;
  aaguid: string | null;
  name: string | null;
  created_at: string;
  last_used_at: string | null;
  // 1 when enrolled under the hardened ceremony (B-1407) — only these may
  // confirm sensitive actions; 0 for passkeys added before it.
  step_up_eligible?: number;
};

export type AuthContextValue = {
  user: AuthUser | null;
  token: string | null;
  isLoading: boolean;
  needsSetup: boolean;
  hasCompletedOnboarding: boolean;
  // True when the server flagged the account for a forced password change
  // (after an admin reset). The app must block normal use until it is cleared.
  mustChangePassword: boolean;
  // True when the deployment has more than one active account (server-counted).
  // Gates every "who did this" affordance: on a single-account install there is
  // nothing to attribute, so the UI shows no participant avatars at all.
  isMultiUser: boolean;
  /** Server-authoritative gate for the cookie-backed device account wallet. */
  deviceAccountSessionsEnabled: boolean;
  error: string | null;
  login: (username: string, password: string) => Promise<AuthActionResult>;
  // Completes a passkey sign-in: verifies the WebAuthn assertion on the server
  // and then runs the exact same session steps as `login` (skipNextAuthCheck,
  // setSession, identity hydration, onboarding check) so the forced
  // password-change and onboarding gates behave identically.
  loginWithPasskey: (assertionResponse: AuthenticationResponseJSON) => Promise<AuthActionResult>;
  // Completes an SSO sign-in from /auth/oidc/return: redeems the one-time code,
  // then runs the same session steps as `login` so every gate engages alike.
  loginWithOidcCode: (code: string) => Promise<OidcLoginResult>;
  register: (username: string, password: string) => Promise<AuthActionResult>;
  acceptInvite: (token: string, username: string, password: string) => Promise<AuthActionResult>;
  // Self-service mutations. On password change the fresh token is persisted so
  // the current device stays signed in and the forced-change gate is cleared.
  // `revokeApiKeys` (T-2146): the self-service form's explicit choice; omitted
  // by the forced-change flow, where the server always revokes.
  changePassword: (
    currentPassword: string,
    newPassword: string,
    revokeApiKeys?: boolean,
  ) => Promise<AuthActionResult>;
  changeUsername: (username: string) => Promise<AuthActionResult>;
  // Updates the avatar URL on the in-context user after a successful upload.
  updateAvatar: (avatarUrl: string) => void;
  logout: () => void;
  refreshOnboardingStatus: () => Promise<void>;
};

export type AuthProviderProps = {
  children: ReactNode;
};
