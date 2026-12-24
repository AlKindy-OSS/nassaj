import type { IncomingMessage } from 'node:http';

import jwt from 'jsonwebtoken';
import type { VerifyClientCallbackSync } from 'ws';

import type { AuthenticatedWebSocketRequest } from '@/shared/types.js';

// eslint-disable-next-line boundaries/no-unknown -- root-verified bootstrap context is a builtins-only authority leaf outside feature modules.
import { requireStartupAdmission } from '../../../bootstrap-startup-context.js';

/**
 * Cross-boundary collaborators are INJECTED, never imported across the module
 * boundary (eslint-plugin-boundaries). The composition root (server/index.js)
 * wires the concrete middleware/util implementations here:
 *
 *  - `jwtSecret`     — the same secret the REST verifier uses, supplied so the
 *                      LOCAL rejection classifier can verify the token's
 *                      signature/expiry. Never used to mint or trust a token;
 *                      authentication itself stays in `authenticateWebSocket`.
 *  - `recordRejection` — the shared auth_rejected recorder (noise policy lives
 *                      in middleware/auth-rejection-audit).
 *  - `clientIp`      — the loopback-guarded client IP resolver (ADR-040).
 *  - `ssoAttestationFresh` — T-1939 slice 3 freshness predicate, used only to
 *                      label a rejection `sso_attestation_stale` in the audit.
 */
type AuthRejectionRecord = {
  reason: string;
  transport: 'rest' | 'ws';
  userId?: number | null;
  ipAddress?: string | null;
  userAgent?: string | null;
  unverified?: boolean;
};

type WebSocketAuthDependencies = {
  isPlatform: boolean;
  /** ADR-276: exact Host check of the desktop profile; every other profile accepts. */
  isHostAccepted?: (req: IncomingMessage) => boolean;
  canAcceptApplications?: () => boolean;
  authenticateWebSocket: (token: string | null) => {
    id?: string | number;
    userId?: string | number;
    username?: string;
    [key: string]: unknown;
  } | null;
  authenticateDeviceWebSocket?: (secret: string) => {
    id?: string | number;
    userId?: string | number;
    username?: string;
    [key: string]: unknown;
  } | null;
  deviceSessionsEnabled?: () => boolean;
  /** Whether a device secret names a live session (ADR-194 A3 ambiguity rule). */
  deviceSessionLive?: (secret: string) => boolean;
  jwtSecret: string;
  recordRejection: (record: AuthRejectionRecord) => void;
  clientIp: (req: IncomingMessage | null | undefined) => string | null;
  ssoAttestationFresh?: (userId: number) => boolean;
  isTrustedOrigin?: (req: IncomingMessage) => boolean;
};

/**
 * Classifies why a websocket token failed, mirroring the REST authenticateToken
 * policy (T-182). LOCAL to this verifier so authenticateWebSocket's exported
 * signature is unchanged (architect decision). Returns the normalized reason and
 * the claimed userId from an UNVERIFIED decode (diagnostic only — never trusted).
 *
 * SECURITY: only the numeric userId is taken from the unverified decode; the
 * token is never logged and no username/role is read from it.
 */
function classifyWsRejection(
  token: string | null,
  jwtSecret: string,
  ssoAttestationFresh?: (userId: number) => boolean,
): {
  reason: string;
  userId: number | null;
} {
  if (!token) {
    return { reason: 'no_token', userId: null };
  }

  // Recover the claimed userId without trusting it (diagnostic correlation only).
  let unverifiedUserId: number | null = null;
  try {
    const decoded = jwt.decode(token);
    if (decoded && typeof decoded === 'object' && typeof decoded.userId === 'number') {
      unverifiedUserId = decoded.userId;
    }
  } catch {
    unverifiedUserId = null;
  }

  try {
    // SEC-JWT-ALG: pin HS256, mirroring middleware/auth.js. Without it, verify
    // trusts the algorithm declared in the token header. This classifier only
    // labels a rejection, but an unpinned verify here could label a forged token
    // 'user_missing' instead of 'bad_signature' and mislead the audit trail.
    const verified = jwt.verify(token, jwtSecret, { algorithms: ['HS256'] });
    // Signature/expiry valid but authenticateWebSocket still returned null. A
    // linked member past the SSO attestation window is labelled as such (REST
    // sso_attestation_stale); otherwise the user no longer exists / is disabled
    // (matches REST user_missing).
    const verifiedUserId = typeof verified === 'object' ? verified.userId : undefined;
    if (Number.isSafeInteger(verifiedUserId) && ssoAttestationFresh?.(verifiedUserId) === false) {
      return { reason: 'sso_attestation_stale', userId: unverifiedUserId };
    }
    return { reason: 'user_missing', userId: unverifiedUserId };
  } catch (err) {
    const name = (err as { name?: string } | null)?.name;
    if (name === 'TokenExpiredError') {
      return { reason: 'expired', userId: unverifiedUserId };
    }
    if (name === 'JsonWebTokenError') {
      return { reason: 'bad_signature', userId: unverifiedUserId };
    }
    return { reason: 'verify_error', userId: unverifiedUserId };
  }
}

/**
 * Authenticates websocket upgrade requests before the `connection` handler runs.
 */
export function verifyWebSocketClient(
  info: Parameters<VerifyClientCallbackSync<AuthenticatedWebSocketRequest>>[0],
  dependencies: WebSocketAuthDependencies
): boolean {
  if (dependencies.isHostAccepted?.(info.req) === false) return false;
  try {
    const admission = requireStartupAdmission();
    if (process.env.NASSAJ_UPDATE_MODE === 'local-main' && dependencies.canAcceptApplications?.() !== true) return false;
    if (admission && (admission.phase !== 'serving' || dependencies.canAcceptApplications?.() !== true)) return false;
  } catch { return false; }
  const request = info.req as AuthenticatedWebSocketRequest;
  const upgradeUrl = new URL(request.url ?? '/', 'http://localhost');
  const loggedUrl = new URL(upgradeUrl);
  if (loggedUrl.searchParams.has('token')) {
    loggedUrl.searchParams.set('token', 'REDACTED');
  }

  console.log('WebSocket connection attempt to:', `${loggedUrl.pathname}${loggedUrl.search}`);

  // Platform mode: use the first DB user and skip token checks.
  if (dependencies.isPlatform) {
    const user = dependencies.authenticateWebSocket(null);
    if (!user) {
      console.log('[WARN] Platform mode: No user found in database');
      return false;
    }

    request.user = user;
    console.log('[OK] Platform mode WebSocket authenticated for user:', user.username);
    return true;
  }

  // OSS mode: read JWT from query string first, then Authorization header.
  const token =
    upgradeUrl.searchParams.get('token') ??
    request.headers.authorization?.split(' ')[1] ??
    null;

  const cookieMatch = String(request.headers.cookie || '')
    .match(/(?:^|;\s*)__Host-nassaj_device=([^;]+)/);
  const deviceCookieActive = Boolean(cookieMatch)
    && (dependencies.deviceSessionsEnabled?.() ?? Boolean(dependencies.authenticateDeviceWebSocket));
  // ADR-194 A3: a stale (revoked or undecodable) device cookie beside a bearer
  // is ignored and the bearer decides; only a live session is ambiguous.
  if (deviceCookieActive && token && cookieMatch && !liveDeviceCookie(cookieMatch[1], dependencies)) {
    return authenticateBearer(request, token, dependencies);
  }
  if (deviceCookieActive && token) {
    dependencies.recordRejection({
      reason: 'ambiguous_authentication',
      transport: 'ws',
      ipAddress: dependencies.clientIp(request),
      userAgent: request.headers['user-agent'] ?? null,
    });
    return false;
  }

  if (deviceCookieActive && cookieMatch) {
    if (dependencies.isTrustedOrigin?.(request) !== true) {
      dependencies.recordRejection({
        reason: 'origin_rejected',
        transport: 'ws',
        ipAddress: dependencies.clientIp(request),
        userAgent: request.headers['user-agent'] ?? null,
      });
      return false;
    }
    let secret = '';
    try {
      secret = decodeURIComponent(cookieMatch[1]);
    } catch {
      return false;
    }
    const deviceUser = dependencies.authenticateDeviceWebSocket?.(secret) ?? null;
    if (!deviceUser) return false;
    request.user = deviceUser;
    return true;
  }

  return authenticateBearer(request, token, dependencies);
}

/** Whether the raw device cookie value names a live device session. */
function liveDeviceCookie(raw: string, dependencies: WebSocketAuthDependencies): boolean {
  let secret = '';
  try {
    secret = decodeURIComponent(raw);
  } catch {
    return false;
  }
  if (dependencies.deviceSessionLive) return dependencies.deviceSessionLive(secret);
  return (dependencies.authenticateDeviceWebSocket?.(secret) ?? null) !== null;
}

/** The bearer (JWT or query token) half of the upgrade verifier, with its rejection audit. */
function authenticateBearer(
  request: AuthenticatedWebSocketRequest,
  token: string | null,
  dependencies: WebSocketAuthDependencies,
): boolean {
  const user = dependencies.authenticateWebSocket(token);
  if (!user) {
    console.log('[WARN] WebSocket authentication failed');
    // Audit the rejection on the WS upgrade path with the same noise policy as
    // REST (no_token/expired aggregated; rare reasons recorded immediately).
    // IP from clientIp on the upgrade request (loopback guard on remoteAddress).
    const { reason, userId } = classifyWsRejection(
      token, dependencies.jwtSecret, dependencies.ssoAttestationFresh,
    );
    dependencies.recordRejection({
      reason,
      transport: 'ws',
      userId,
      ipAddress: dependencies.clientIp(request),
      userAgent: request.headers['user-agent'] ?? null,
      unverified: true,
    });
    return false;
  }

  request.user = user;
  console.log('[OK] WebSocket authenticated for user:', user.username);
  return true;
}
