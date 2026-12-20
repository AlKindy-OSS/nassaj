import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

import express from 'express';
import multer from 'multer';

import { AccountWalletService } from '../modules/account-wallet/index.js';
import {
  SsoReauthRequiredError,
  SsoRequiredError,
} from '../modules/account-wallet/account-wallet.service.js';
import {
  ACCOUNT_DELETED_REVOCATION,
  revocationForRoleChange,
  revocationForStatusChange,
  revokeUserRealtimeAccess,
  SIGN_OUT_EVERYWHERE_REVOCATION,
} from '../modules/account-wallet/user-realtime-revocation.js';
import { revokeTokenSession } from '../modules/account-wallet/token-session.js';
import {
  canonicalMutationPath,
  mintMutationCsrfToken,
  mutationIdentityBinding,
} from '../modules/account-wallet/request-csrf.js';
import {
  clearDeviceCookie,
  clearPasswordChangeCookie,
  csrfFor as signWalletCsrf,
  deviceCookieOptions,
  issueDeviceSession,
  renewDeviceCookie,
} from '../modules/account-wallet/issue-device-session.js';
import * as databaseModule from '../modules/database/index.js';
import * as authMiddleware from '../middleware/auth.js';
import { parseAuthenticatedBody, parsePublicBody } from '../middleware/global-body-limits.js';
import { createRateLimiter } from '../middleware/rate-limit.js';
import { verifyPassword, needsRehash, hashPassword } from '../services/password.service.js';
import { createInvite, acceptInvite, InviteError } from '../services/invite.service.js';
import {
  admitPasswordCheck,
  configureLoginThrottle,
  lockedPasswordRefusal,
  sharedLoginThrottle,
  unlockAccountLogin,
} from '../services/login-throttle.service.js';
import { clientIp } from '../utils/client-ip.js';
import { isTrustedOrigin, multiAccountSwitchingEnabled } from '../utils/trusted-origin.js';
import { userConfigDir } from '../services/isolation/provision-user-dirs.js';
import {
  clearConnectorOwnerAuthentication,
  recordConnectorOwnerAuthentication,
} from '../modules/connectors/connector-owner-auth-session.js';
import { ssoLoginAvailable, ssoState } from '../services/sso-config.service.js';
import { activeSsoClient } from '../services/sso-oidc-runtime.service.js';
import { forgetSsoDeviceSession, ssoDeviceSessionOf } from '../services/sso-device-session.service.js';
import { endSessionUrlFor, readSsoLinkedSettings } from '../services/sso-linked-settings.service.js';
import { isUsernameAvailable } from '../services/username-policy.js';
import {
  localAccountCreationClosed,
  refuseLocalCredential,
  requiresSsoLogin,
  SSO_REQUIRED_FOR_NEW_ACCOUNTS_CODE,
} from '../services/sso-only-policy.js';
import {
  refuseStaleAttestation,
  SSO_REAUTH_REQUIRED_CODE,
  ssoAttestationFresh,
  userSsoAttestationFresh,
} from '../services/sso-attestation.js';

import webauthnRouter from './webauthn.js';
import oidcRouter from './oidc.js';

const MIN_PASSWORD_LENGTH = 8;
const USERNAME_PATTERN = /^[a-zA-Z0-9_]{3,32}$/;
const { userDb, auditLogDb, invitesDb } = databaseModule;
const deviceAccountSessionsDb = databaseModule.deviceAccountSessionsDb;
const DEVICE_COOKIE = databaseModule.DEVICE_COOKIE ?? '__Host-nassaj_device';
const DEVICE_IDLE_TTL_MS = databaseModule.DEVICE_IDLE_TTL_MS ?? 7 * 24 * 60 * 60 * 1000;
const WalletConflictError = databaseModule.WalletConflictError;
const {
  generateToken,
  authenticateToken,
  requireRole,
  invalidateRefreshCache,
  verifyTokenAllowingRecentExpiry,
  REFRESH_GRACE_MS,
} = authMiddleware;
const generatePasswordChangeToken = authMiddleware.generatePasswordChangeToken ?? generateToken;
const authenticatePasswordChange = authMiddleware.authenticatePasswordChange ?? authenticateToken;
const JWT_SECRET = authMiddleware.JWT_SECRET ?? 'test-only-wallet-csrf-secret';
const PASSWORD_CHANGE_COOKIE = authMiddleware.PASSWORD_CHANGE_COOKIE
  ?? '__Host-nassaj_password_change';
const SESSION_COOKIE_OPTIONS = Object.freeze({
  secure: true, httpOnly: true, sameSite: 'lax', path: '/',
});

const readCookie = (req, name) => {
  const match = String(req.headers.cookie || '')
    .match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
  if (!match) return null;
  try { return decodeURIComponent(match[1]); } catch { return null; }
};

// Constant-time login decoy (B-142). A fixed, valid argon2id hash of an
// unreachable random secret, produced once (at authoring time) with the SAME
// parameters real passwords use (services/password.service.js: m=19456, t=2,
// p=1). The login handler verifies the submitted password against this on the
// unknown-user branch so that branch performs the same memory-hard work — and
// therefore takes the same time — as a real password check. Without it the
// no-user early return is measurably faster, letting an attacker enumerate valid
// usernames from response timing. The verification result is always discarded;
// no submitted password can ever be "correct" against this hash.
const DECOY_PASSWORD_HASH =
  '$argon2id$v=19$m=19456,t=2,p=1$EDCm/UT8BUkf/841sKsVBA$ovQxBwQSaiVR9mJzTVt6kcaWVmZzT1PslPE4FjMPxRk';

// Avatar upload (PATCH /me/avatar). Files live under ~/.nassaj-users/<userId>/.
const AVATARS_ROOT = path.join(os.homedir(), '.nassaj-users');
const AVATAR_MAX_BYTES = 2 * 1024 * 1024; // 2 MB

// Allowed image MIME types → canonical file extension used on disk and in URL.
const AVATAR_MIME_TO_EXT = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

// Allowed colour-choice ids for the lettered avatar (kept in sync with the
// client palette in src/components/participants/avatarChoice.ts). The stored
// value is the sentinel `color:<id>`, interpreted by the avatar renderer.
const AVATAR_COLOR_IDS = new Set([
  'rose',
  'orange',
  'amber',
  'emerald',
  'teal',
  'cyan',
  'sky',
  'blue',
  'indigo',
  'violet',
  'fuchsia',
  'pink',
]);

// Curated gallery avatars are static SVGs generated by
// scripts/generate-avatars.mjs into public/avatars-gallery/ and stored as the
// path `/avatars-gallery/<file>`. Strict whitelist of known filenames — never
// a free-form path — so no traversal or arbitrary-URL storage is possible.
// KEEP IN SYNC with src/components/participants/avatarChoice.ts and the
// generator script (which prints this list).
const AVATAR_GALLERY_PATH_PREFIX = '/avatars-gallery/';
const AVATAR_GALLERY_FILES = new Set([
  'lorelei-faris.svg',
  'lorelei-sami.svg',
  'lorelei-yusuf.svg',
  'lorelei-ziyad.svg',
  'notionists-lina.svg',
  'notionists-zaid.svg',
  'notionists-dana.svg',
  'notionists-rami.svg',
  'openpeeps-maya.svg',
  'openpeeps-rami.svg',
  'thumbs-aisha.svg',
  'thumbs-hamza.svg',
]);

// Legacy gallery form (first iteration): self-contained SVG data URIs. No
// longer offered by the picker but still accepted so stale clients keep
// working; svg+xml flavour only, length-capped against blob stuffing.
const AVATAR_GALLERY_LEGACY_PREFIX = 'data:image/svg+xml,';
const AVATAR_GALLERY_MAX_LENGTH = 4096;

// In-memory storage so the buffer is validated before any disk write; the
// filename is derived from the (trusted, numeric) userId, never from client
// input, which removes path-traversal risk on the upload side.
const avatarUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: AVATAR_MAX_BYTES, files: 1 },
  fileFilter: (req, file, cb) => {
    if (AVATAR_MIME_TO_EXT[file.mimetype]) {
      return cb(null, true);
    }
    cb(null, false);
  },
}).single('avatar');

const router = express.Router();
const SLOT_ID_PATTERN = /^slot_[A-Za-z0-9_-]{16,64}$/;
const LOGIN_IDENTIFIER_MAX_LENGTH = 320;
const CONTROL_CHARACTER = /\p{Cc}/u;
const validGeneration = (value) => Number.isSafeInteger(value) && value > 0;
const csrfFor = (sessionId, generation, action, expiry) => signWalletCsrf(JWT_SECRET, sessionId, generation, action, expiry);
const csrfAction = (action, slotId) => {
  if (action === 'remove') {
    return typeof slotId === 'string' && SLOT_ID_PATTERN.test(slotId)
      ? `remove:${slotId}`
      : null;
  }
  return new Set(['switch', 'add', 'logout', 'logout_all']).has(action) ? action : null;
};
const walletCsrf = (action) => (req, res, next) => {
  const canonicalAction = csrfAction(action, req.params?.slotId);
  const token = req.get('x-csrf-token');
  const [expiry, signature] = String(token || '').split('.');
  const numericExpiry = Number(expiry);
  const expected = canonicalAction && Number.isSafeInteger(numericExpiry)
    ? csrfFor(req.devicePrincipal.deviceSessionId, req.devicePrincipal.generation, canonicalAction, numericExpiry).split('.')[1]
    : '';
  const supplied = Buffer.from(signature || '');
  const wanted = Buffer.from(expected);
  if (!isTrustedOrigin(req) || numericExpiry < Date.now() || !signature
      || supplied.length !== wanted.length || !crypto.timingSafeEqual(supplied, wanted)) {
    return res.status(403).json({ error: 'Request rejected', code: 'csrf_or_origin_rejected' });
  }
  next();
};
const walletMutationGuard = (req, res, next) => req.devicePrincipal
  ? walletCsrf('logout')(req, res, next)
  : next();
const walletAuth = (req, res, next) => {
  if (!multiAccountSwitchingEnabled()) return res.status(404).json({ error: 'Not found' });
  const secret = readCookie(req, DEVICE_COOKIE);
  if (!secret || req.get('authorization')) return res.status(req.get('authorization') ? 400 : 401).json({ error: 'Authentication rejected', code: req.get('authorization') ? 'ambiguous_authentication' : 'device_session_invalid' });
  const resolved = deviceAccountSessionsDb.resolve(secret);
  if (!resolved) return res.status(401).json({ error: 'Device session invalid', code: 'device_session_invalid' });
  req.wallet = resolved.wallet;
  req.devicePrincipal = resolved.principal;
  renewDeviceCookie(res, secret, resolved.principal.deviceSessionId);
  // T-2200: the device session is the credential; the body is read after it.
  return parseAuthenticatedBody(req, res, next);
};
const walletError = (res, error, principal) => {
  if (WalletConflictError && error instanceof WalletConflictError) {
    const status = error.code === 'device_session_invalid' ? 401 : error.code === 'slot_not_found' ? 404 : 409;
    const wallet = error.code === 'wallet_generation_conflict' && principal
      ? deviceAccountSessionsDb.snapshot(principal.deviceSessionId)
      : undefined;
    return res.status(status).json({
      error: 'Account operation failed',
      code: error.code,
      ...(wallet ? { wallet } : {}),
    });
  }
  return res.status(500).json({ error: 'Internal server error' });
};

const accountWalletService = new AccountWalletService({
  findLocalCredential: (identifier) => {
    const user = userDb.getUserByLoginIdentifier(identifier);
    return user && Number.isSafeInteger(user.password_changed_at)
      ? {
          id: user.id,
          passwordHash: user.password_hash,
          passwordStamp: user.password_changed_at,
        }
      : null;
  },
  verifyPassword,
  decoyPasswordHash: DECOY_PASSWORD_HASH,
  requiresSso: (userId) => requiresSsoLogin(userDb.getUserById(userId)),
  attestationFresh: (userId) => ssoAttestationFresh(userId),
});

/**
 * Parses a local login identifier (username or invite email; ADR-163 amendment
 * 1, D2). `invalid_request` (400) is reserved for a wrong type or size; an
 * unusable shape is `invalid_shape`, which callers answer with the decoy
 * verification and the same 401 as an unknown account.
 * @returns {{ normalized: string } | { error: 'invalid_request' | 'invalid_shape' }}
 */
const parseLoginIdentifier = (value) => {
  if (typeof value !== 'string' || value.length > LOGIN_IDENTIFIER_MAX_LENGTH) {
    return { error: 'invalid_request' };
  }
  const normalized = value.trim().toLowerCase();
  return !normalized || CONTROL_CHARACTER.test(value) ? { error: 'invalid_shape' } : { normalized };
};
/**
 * The add-account identifier: `identifier`, or the one-release `email` alias.
 * Both present and different is a conflict (400); identical values are accepted.
 */
const addAccountIdentifier = (body) => {
  const { identifier, email } = body ?? {};
  const conflict = identifier !== undefined && email !== undefined && identifier !== email;
  return { conflict, value: identifier ?? email };
};
/** Rate-limit bucket for the candidate: the normalized identifier, before shape checks. */
const addCandidateKey = (req) => {
  const { value } = addAccountIdentifier(req.body);
  const candidate = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return crypto.createHmac('sha256', JWT_SECRET).update(candidate).digest('hex');
};
const addLimit = (max, key) => createRateLimiter({
  windowMs: 15 * 60_000,
  max,
  message: 'Account could not be added',
  code: 'add_account_failed',
  ...(key ? { key } : {}),
});
const addAccountLimiters = [
  addLimit(8, (req) => `device:${req.devicePrincipal?.deviceSessionId ?? 'none'}`),
  // IP is intentionally broader than device/candidate limits: offices and the
  // local tunnel legitimately multiplex many trusted devices behind one IP.
  addLimit(100),
  addLimit(8, (req) => `candidate:${addCandidateKey(req)}`),
  addLimit(5, (req) => `compound:${req.devicePrincipal?.deviceSessionId ?? 'none'}:${clientIp(req) ?? 'unknown'}:${addCandidateKey(req)}`),
];

router.get('/accounts', walletAuth, (req, res) => res.set('Cache-Control', 'no-store').json(req.wallet));
router.get('/accounts/csrf', walletAuth, (req,res) => {
  const action = csrfAction(String(req.query.action || ''), req.query.slotId);
  if (!action) return res.status(400).json({ error: 'Invalid request' });
  const expiry = Date.now() + 900000;
  res.set('Cache-Control','no-store').json({
    csrfToken: csrfFor(req.devicePrincipal.deviceSessionId, req.devicePrincipal.generation, action, expiry),
    expiresAt: expiry,
  });
});
router.get('/mutation-csrf', authenticatePasswordChange, (req, res) => {
  const method = String(req.query.method || '').toUpperCase();
  const requestPath = canonicalMutationPath(String(req.query.path || ''));
  const binding = mutationIdentityBinding(req);
  const token = mintMutationCsrfToken(JWT_SECRET, binding, method, requestPath);
  if (!token) return res.status(400).json({ error: 'Invalid request' });
  return res.set('Cache-Control', 'no-store').json(token);
});
// The caller can omit pushBinding. Invalid or stale bindings cannot block sign-out.
// curl -X POST -H 'Content-Type: application/json' -d @logout.json "$BASE/api/auth/logout"
function detachDepartingPush(req, userId) {
  const binding = req.body?.pushBinding;
  if (typeof binding !== 'string' || !/^[a-f0-9]{64}$/.test(binding)) return;
  try {
    databaseModule.pushSubscriptionsDb.detachDevice(userId, binding);
  } catch {
    console.warn('Push device detachment failed after identity change');
  }
}

router.post('/accounts/switch', walletAuth, walletCsrf('switch'), (req, res) => {
  const { slotId, expectedGeneration } = req.body ?? {};
  if (typeof slotId !== 'string' || !SLOT_ID_PATTERN.test(slotId)
      || !validGeneration(expectedGeneration)) return res.status(400).json({ error: 'Invalid request' });
  try {
    const wallet = accountWalletService.switch(req.devicePrincipal, slotId, expectedGeneration);
    if (wallet.activeSlotId !== req.devicePrincipal.slotId) detachDepartingPush(req, req.devicePrincipal.userId);
    const account = wallet.accounts.find((item) => item.slotId === slotId);
    res.set('Cache-Control', 'no-store').json({ generation: wallet.generation, activeSlotId: wallet.activeSlotId, account });
  } catch (error) {
    // 403, not 401: the device's CURRENT identity is still valid; only the
    // target slot must re-attest at the IdP before it can become active.
    if (error instanceof SsoReauthRequiredError) {
      return res.status(403).set('Cache-Control', 'no-store').json({
        error: 'This account must sign in again through SSO', code: SSO_REAUTH_REQUIRED_CODE,
      });
    }
    return walletError(res, error, req.devicePrincipal);
  }
});
// ---------------------------------------------------------------------------
// Per-identifier login throttle (ADR-212, T-2035)
// ---------------------------------------------------------------------------

// The process-wide throttle (shared with OIDC self-link/unlink and step-up);
// configured here too so this router works when the middleware is a double.
const loginThrottle = () => {
  configureLoginThrottle(JWT_SECRET);
  return sharedLoginThrottle();
};

/** 429 for a locked identifier: same status and body for known and unknown ones. */
const refuseLockedLogin = (res, retryAfterSeconds) => {
  const refusal = lockedPasswordRefusal(retryAfterSeconds);
  return res.status(refusal.status)
    .set('Retry-After', String(retryAfterSeconds))
    .set('Cache-Control', 'no-store')
    .json(refusal.body);
};

/**
 * Charges one password attempt against `keyHash` BEFORE the password is
 * verified. Answers 429 and returns false while the key is locked. A lock this
 * attempt starts is audited; `resolveUserId` names the account only when it
 * exists (never the identifier).
 */
function admitPasswordAttempt(req, res, keyHash, resolveUserId, context) {
  const admission = admitPasswordCheck(loginThrottle(), keyHash, {
    userId: resolveUserId,
    ipAddress: clientIp(req),
    userAgent: req.headers['user-agent'] ?? null,
    context,
  });
  if (!admission.allowed) {
    refuseLockedLogin(res, admission.retryAfterSeconds);
    return false;
  }
  return true;
}

const addAccountFailed = (res) => res.status(401).json({
  error: 'Account could not be added', code: 'add_account_failed',
});
router.post('/accounts/add', walletAuth, ...addAccountLimiters, walletCsrf('add'), async (req, res) => {
  const { password, expectedGeneration } = req.body ?? {};
  const field = addAccountIdentifier(req.body);
  const identifier = field.conflict ? { error: 'invalid_request' } : parseLoginIdentifier(field.value);
  if (identifier.error === 'invalid_request'
      || typeof password !== 'string' || password.length < 1 || password.length > 1024
      || !validGeneration(expectedGeneration)) {
    return res.status(400).json({ error: 'Invalid request', code: 'invalid_request' });
  }
  try {
    const throttleKey = loginThrottle().keyForIdentifier(field.value);
    const knownUserId = () => (identifier.normalized
      ? userDb.getUserByLoginIdentifier(identifier.normalized)?.id : undefined);
    if (!admitPasswordAttempt(req, res, throttleKey, knownUserId, 'wallet_add')) return undefined;
    if (identifier.error) {
      // Same verification cost and answer as an unknown account (I-ENUM).
      await verifyPassword(DECOY_PASSWORD_HASH, password);
      return addAccountFailed(res);
    }
    // T-2035: a correct password clears the counter even when the add itself
    // is then refused (SSO-only account, conflict, wallet full).
    const wallet = await accountWalletService.addLocal(
      req.devicePrincipal, identifier.normalized, password, expectedGeneration,
      () => loginThrottle().clear(throttleKey),
    );
    if (!wallet) return addAccountFailed(res);
    return res.status(201).set('Cache-Control', 'no-store').json(wallet);
  } catch (error) {
    if (error instanceof SsoRequiredError) {
      return refuseLocalCredential(res, {
        userId: error.userId,
        entry: 'wallet_add',
        ipAddress: clientIp(req),
        userAgent: req.headers['user-agent'] ?? null,
      });
    }
    return walletError(res, error, req.devicePrincipal);
  }
});
router.delete('/accounts/:slotId', walletAuth, walletCsrf('remove'), (req, res) => {
  const expectedGeneration = req.body?.expectedGeneration;
  if (!validGeneration(expectedGeneration)) return res.status(400).json({ error:'Invalid request' });
  try {
    return res.set('Cache-Control','no-store').json(accountWalletService.remove(
      req.devicePrincipal, req.params.slotId, expectedGeneration,
    ));
  } catch(error) { return walletError(res, error, req.devicePrincipal); }
});

// Passkey (WebAuthn) registration, credential management, and login (B-PK).
router.use('/webauthn', webauthnRouter);

// OIDC Relying Party flow (P-IDP-3, ADR-046) — login/callback/exchange,
// back-channel logout, and identity unlink. Self-gates on the SSO state (ADR-194 D1).
router.use('/oidc', oidcRouter);

// Brute-force protection on credential-checking endpoints (m-RATELIMIT):
// 10 attempts / 15 min / IP on login and invite acceptance.
const authLimiter = createRateLimiter({
  windowMs: 15 * 60_000,
  max: 10,
  message: 'Too many attempts, please try again later',
});

// ---------------------------------------------------------------------------
// Public status
// ---------------------------------------------------------------------------

// Check auth status. needsSetup is true only until the bootstrap owner exists.
// Public capability booleans mirror the exact predicates their routes gate on,
// so the SPA does not need to probe protected endpoints or infer auth state.
router.get('/status', async (req, res) => {
  try {
    const hasUsers = await userDb.hasUsers();
    // ADR-194 D1: one evaluation feeds both fields so they never disagree.
    const state = ssoState();
    res.json({
      needsSetup: !hasUsers,
      isAuthenticated: false,
      ssoState: state,
      ssoLoginAvailable: state === 'active',
      // ADR-H20 N1: send an unauthenticated visit straight to the IdP.
      ssoAutoSignIn: state === 'active' && readSsoLinkedSettings().autoSignIn === true,
      deviceAccountSessionsEnabled: multiAccountSwitchingEnabled(),
    });
  } catch (error) {
    console.error('Auth status error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ---------------------------------------------------------------------------
// Login (public, rate-limited)
// ---------------------------------------------------------------------------

/**
 * Wallet-mode password login (ADR-163 amendment 1, D3/C1): the device session
 * is issued FIRST; only a successful issuance records the connector owner
 * session (B-1407), the last login and the login_success audit.
 */
function finishWalletPasswordLogin(req, res, user) {
  const ipAddress = clientIp(req);
  const userAgent = req.headers['user-agent'] ?? null;
  const issued = issueDeviceSession(req, res, user, JWT_SECRET);
  if (!issued.ok) {
    auditLogDb.record('login_failure', {
      userId: user.id, metadata: { reason: issued.code }, ipAddress, userAgent,
    });
    return res.status(401).json({ error: 'Invalid username or password' });
  }
  recordConnectorOwnerAuthentication(res, user.id, 'password');
  userDb.updateLastLogin(user.id);
  auditLogDb.record('login_success', { userId: user.id, ipAddress, userAgent });
  return res.set('Cache-Control', 'no-store').json({
    success: true,
    user: { id: user.id, username: user.username, role: user.role },
    wallet: issued.wallet,
    csrfToken: issued.csrfToken,
  });
}

/**
 * Transparently upgrades a legacy (bcrypt) hash to argon2id after a correct
 * password, and returns the account row every credential must be minted from.
 *
 * B-1879: the users trigger trg_users_authorization_generation advances
 * authorization_generation on ANY password_hash write, so the row read before
 * the upgrade is stale; a token minted from it carries the old auth_gen and is
 * refused on the very next request ("Token invalidated"). The row is therefore
 * re-read after the write (or after losing the race to a concurrent login's
 * write). A failed upgrade leaves the row untouched and the pre-upgrade row is
 * still current.
 * @param {object} user full users row (with password_hash) from the login lookup
 * @param {string} password the plaintext that was just verified against it
 * @returns {Promise<object>} the users row as it stands after the upgrade
 */
async function upgradeLegacyPasswordHash(user, password) {
  if (!needsRehash(user.password_hash)) return user;
  try {
    // Compare-and-set: a concurrent login that already upgraded wins, and this
    // one only re-reads, so the generation moves once for both tokens. The
    // boolean result is ignored on purpose: either way the re-read row is current.
    userDb.upgradePasswordHashIfUnchanged(user.id, user.password_hash, await hashPassword(password));
  } catch (err) {
    console.error('Password rehash failed', { userId: user.id, error: err?.message });
    return user;
  }
  return userDb.getRawById(user.id) ?? user;
}

router.post('/login', authLimiter, parsePublicBody, async (req, res) => {
  try {
    if (multiAccountSwitchingEnabled() && !isTrustedOrigin(req)) {
      return res.status(403).set('Cache-Control', 'no-store').json({
        error: 'Request rejected', code: 'origin_rejected',
      });
    }
    const { username, password } = req.body ?? {};

    if (!username || !password || typeof username !== 'string' || typeof password !== 'string') {
      return res.status(400).json({ error: 'Username and password are required' });
    }

    const ip = clientIp(req);
    const userAgent = req.headers['user-agent'] ?? null;

    // Username or invite email, case-insensitive (ADR-163 amendment 1, D2). An
    // unusable shape takes the unknown-account decoy path below.
    const identifier = parseLoginIdentifier(username);
    if (identifier.error === 'invalid_request') {
      return res.status(400).json({ error: 'Username and password are required' });
    }
    const user = identifier.normalized ? userDb.getUserByLoginIdentifier(identifier.normalized) : undefined;
    // T-2035: charged before any verification, for known and unknown identifiers alike.
    const throttleKey = loginThrottle().keyForIdentifier(username);
    if (!admitPasswordAttempt(req, res, throttleKey, () => user?.id, 'login')) return undefined;
    // Always run a verification path; generic error to avoid user enumeration.
    if (!user) {
      // Constant-time defence (B-142): perform a real argon2id verification
      // against the fixed decoy hash so this branch costs the same as the
      // bad-password branch below. Result intentionally discarded.
      await verifyPassword(DECOY_PASSWORD_HASH, password);
      auditLogDb.record('login_failure', {
        metadata: { reason: 'unknown_user' },
        ipAddress: ip,
        userAgent,
      });
      return res.status(401).json({ error: 'Invalid username or password' });
    }

    const isValid = await verifyPassword(user.password_hash, password);
    if (!isValid) {
      auditLogDb.record('login_failure', {
        userId: user.id,
        metadata: { reason: 'bad_password' },
        ipAddress: ip,
        userAgent,
      });
      return res.status(401).json({ error: 'Invalid username or password' });
    }
    loginThrottle().clear(throttleKey);

    // T-1939: checked only after a correct password, so the answer never
    // reveals whether an account exists or is SSO-linked.
    if (requiresSsoLogin(user)) {
      return refuseLocalCredential(res, {
        userId: user.id, entry: 'password_login', ipAddress: ip, userAgent,
      });
    }

    if (user.must_change_password === 1) {
      const limitedToken = generatePasswordChangeToken(user);
      userDb.updateLastLogin(user.id);
      auditLogDb.record('login_success', {
        userId: user.id, ipAddress: ip, userAgent,
        metadata: { purpose: 'password_change' },
      });
      res.cookie(PASSWORD_CHANGE_COOKIE, limitedToken, SESSION_COOKIE_OPTIONS);
      return res.set('Cache-Control', 'no-store').json({
        success: true,
        passwordChangeRequired: true,
        user: { id: user.id, username: user.username, role: user.role },
      });
    }

    const current = await upgradeLegacyPasswordHash(user, password);

    if (multiAccountSwitchingEnabled()) return finishWalletPasswordLogin(req, res, current);

    const token = generateToken(current);
    res.clearCookie(PASSWORD_CHANGE_COOKIE, SESSION_COOKIE_OPTIONS);
    // ADR-194 A3: a stale device cookie must not sit beside the new bearer.
    clearDeviceCookie(res);
    recordConnectorOwnerAuthentication(res, user.id, 'password');
    userDb.updateLastLogin(user.id);
    auditLogDb.record('login_success', { userId: user.id, ipAddress: ip, userAgent });

    res.json({
      success: true,
      user: { id: user.id, username: user.username, role: user.role },
      token,
    });
  } catch (error) {
    console.error('Login error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ---------------------------------------------------------------------------
// Token refresh (issues a fresh JWT for an authenticated user)
// ---------------------------------------------------------------------------

// SEC-REFRESH-GRACE (B-154): the grace path is separately rate-limited, far
// tighter than the login limiter — it is an exceptional path (a returning user
// after a long absence), never a hot one. Applied ONLY when a request actually
// takes the grace branch, so ordinary refreshes are never throttled.
const graceRefreshLimiter = createRateLimiter({
  windowMs: 15 * 60_000,
  max: 5,
  message: 'Too many renewal attempts, please sign in again',
});

/**
 * SEC-REFRESH-GRACE (B-154) — narrow renewal of a JUST-expired token.
 *
 * Runs before authenticateToken on POST /refresh only. A user offline longer
 * than the 7-day TTL returns to a hard logout even though nothing is wrong with
 * their account; this window covers exactly that case and nothing else.
 *
 * Fail-closed at every step: a token that is not merely recently-expired
 * (bad signature, missing exp, expired beyond the window, or still valid) is
 * handed to the normal path untouched — which either authenticates it or
 * produces the standard 401. Inside the branch, every check the normal path
 * performs still runs: the account must exist and be active, the token's
 * pwd_iat must not predate a password change, and a forced rotation still
 * blocks (the client must sign in and rotate). The renewal is audited with
 * `via: 'grace'` and how long the token had been dead.
 */
const graceRefresh = (req, res, next) => {
  if (REFRESH_GRACE_MS <= 0) {
    return next();
  }

  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];
  if (!token) {
    return next();
  }

  const result = verifyTokenAllowingRecentExpiry(token);
  // Not expired, or not renewable at all → the normal path owns this request.
  if (!result.ok || !result.expired) {
    return next();
  }

  graceRefreshLimiter(req, res, () => {
    const ip = clientIp(req);
    const userAgent = req.headers['user-agent'] ?? null;
    const user = userDb.getUserById(result.decoded.userId);
    if (!user) {
      return res.status(401).json({ error: 'Invalid or expired token' });
    }
    if (user.password_changed_at && result.decoded.pwd_iat < user.password_changed_at) {
      return res.status(401).json({ error: 'Token invalidated' });
    }
    if (!Number.isSafeInteger(result.decoded.auth_gen)
        || result.decoded.auth_gen !== user.authorization_generation) {
      return res.status(401).json({ error: 'Token invalidated' });
    }
    // T-2035: a token from before a sign-out (this device or everywhere) is
    // never renewed.
    if (!authMiddleware.tokenSessionCurrent(result.decoded, user, token)) {
      return res.status(401).json({ error: 'Token invalidated' });
    }
    // T-1939 slice 3: a linked member past the SSO attestation window is never
    // renewed; they re-attest at the IdP instead.
    if (!userSsoAttestationFresh(user)) {
      return refuseStaleAttestation(res);
    }
    if (user.must_change_password === 1) {
      return res.status(403).json({
        error: 'Password change required',
        code: 'password_change_required',
      });
    }

    // The device keeps its session id across the renewal (T-2035 round 3).
    const renewed = generateToken(user, { sid: authMiddleware.refreshSidOf(result.decoded, token) });
    auditLogDb.record('token_refresh', {
      userId: user.id,
      ipAddress: ip,
      userAgent,
      metadata: { via: 'grace', expiredForMs: result.expiredForMs },
    });
    res.json({ success: true, token: renewed });
  });
};

router.post('/refresh', graceRefresh, authenticateToken, (req, res) => {
  if (req.user.authenticationKind === 'device_session') {
    return res.status(400).json({
      error: 'Device sessions do not use bearer refresh',
      code: 'device_session_no_refresh',
    });
  }
  const token = generateToken(req.user, { sid: req.tokenSession?.refreshSid });
  auditLogDb.record('token_refresh', {
    userId: req.user.id,
    ipAddress: clientIp(req),
    userAgent: req.headers['user-agent'] ?? null,
    metadata: { via: 'endpoint' },
  });
  res.json({ success: true, token });
});

// ---------------------------------------------------------------------------
// Current user / logout
// ---------------------------------------------------------------------------

// B-1533: also answers the single-purpose forced-rotation cookie, so a reload
// mid-change restores the change screen instead of the login screen. That
// identity is flagged; every other route still refuses the cookie.
router.get('/user', authenticatePasswordChange, (req, res) => {
  // Map the DB row to the client contract: the row stores snake_case
  // (avatar_url, must_change_password) but the frontend AuthUser type expects
  // camelCase. Returning the raw row left user.avatarUrl undefined, so the
  // sidebar/header avatar fell back to the initial after an upload.
  const { id, username, role, status, avatar_url, mustChangePassword } = req.user;
  res.json({
    user: {
      id,
      username,
      role,
      status,
      avatarUrl: avatar_url ?? null,
      mustChangePassword: Boolean(mustChangePassword),
    },
    // Does this deployment have more than one active account? Any authenticated
    // user may know this (it says nothing about WHO the others are), and the UI
    // needs it to decide whether attribution is meaningful at all: on a
    // single-account install every conversation belongs to the only human, so
    // the sidebar draws no participant avatars. Counted per request — accounts
    // are added rarely and this is one indexed COUNT.
    isMultiUser: userDb.getActiveUserCount() > 1,
    ...(req.passwordChangeSession ? { passwordChangeSession: true } : {}),
  });
});

// Current user (C-AUTH-4) — minimal identity for the client. req.user is the
// public row (id, username, role, status, avatar_url) loaded by authenticateToken.
router.get('/me', authenticateToken, (req, res) => {
  const { id, username, role, status, avatar_url } = req.user;
  res.json({ id, username, role, status, avatarUrl: avatar_url ?? null });
});

/**
 * T-2035 (ADR-212): advances the user's token epoch (every JWT they hold dies,
 * on REST, WebSocket upgrade and refresh), drops the coalesced refresh token,
 * and closes the user's realtime sockets with 4401. Running turns continue
 * (B-1327); API keys are untouched. A realtime failure is logged, never thrown:
 * the epoch already ended every token.
 */
function signOutEverywhere(userId) {
  if (userDb.bumpTokenEpoch(userId) === null) throw new Error('sign_out_user_missing');
  invalidateRefreshCache(userId);
  try {
    revokeUserRealtimeAccess(userId, SIGN_OUT_EVERYWHERE_REVOCATION);
  } catch (error) {
    console.error('[ERROR] Sign-out socket revocation failed', {
      userId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

const SESSION_TOKEN_TTL_MS = Number.isFinite(authMiddleware.TOKEN_TTL_MS)
  ? authMiddleware.TOKEN_TTL_MS : 7 * 24 * 60 * 60 * 1000;
const GRACE_MS = Number.isFinite(REFRESH_GRACE_MS) ? REFRESH_GRACE_MS : 0;

/**
 * T-2035: how long a signed-out device session stays revoked. Any token of
 * that session minted before the sign-out — even one refreshed later than the
 * presented token — expires within one TTL from now, and no new token can be
 * minted for a revoked sid, so the row outlives every possible token (+grace).
 */
function deviceRevocationExpiry(presentedExpiresAtMs, nowMs = Date.now()) {
  return Math.max(presentedExpiresAtMs, nowMs + SESSION_TOKEN_TTL_MS) + GRACE_MS;
}

/**
 * T-2035 round 3: ends one bearer's device session — its sid (own, or derived
 * from a pre-release token) is recorded until no token of the session can
 * exist, its coalesced refresh token is dropped, and its realtime sockets
 * close with 4401. Other devices, running turns and API keys are untouched.
 */
function signOutDeviceSession(userId, sid, presentedExpiresAtMs) {
  revokeTokenSession({ sid, userId, expiresAt: deviceRevocationExpiry(presentedExpiresAtMs) });
  authMiddleware.invalidateRefreshCacheForSession?.(userId, sid);
  // ADR-H20: the SSO binding (and any owner privileged grant) ends with it.
  forgetSsoDeviceSession(sid);
}

/** Records the sign-out in the auth timeline (T-182). Best-effort. */
function auditLogout(req, userId, scope) {
  auditLogDb.record('logout', {
    userId,
    metadata: { scope },
    ipAddress: clientIp(req),
    userAgent: req.headers['user-agent'] ?? null,
  });
}

/**
 * T-2035 H2: a bearer that expired only recently can still be grace-renewed,
 * so it must also be able to sign its device out. Runs before
 * authenticateToken on POST /logout and handles ONLY such a token: it is
 * verified like the grace refresh (signature, account, pwd_iat, auth_gen,
 * epoch and session) and used for nothing but its own revocation. Every other
 * request passes to the normal path untouched.
 */
const logoutRecentlyExpiredBearer = async (req, res, next) => {
  const authHeader = req.headers.authorization;
  const token = typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
    ? authHeader.slice(7) : null;
  // A device cookie beside a bearer is the normal path's ambiguity refusal.
  if (!token || readCookie(req, DEVICE_COOKIE)) return next();
  const result = verifyTokenAllowingRecentExpiry(token);
  if (!result.ok || !result.expired) return next();
  const { decoded } = result;
  const user = userDb.getUserById(decoded.userId);
  if (!user
      || (user.password_changed_at && decoded.pwd_iat < user.password_changed_at)
      || !Number.isSafeInteger(decoded.auth_gen) || decoded.auth_gen !== user.authorization_generation
      || !authMiddleware.tokenSessionCurrent(decoded, user, token)) {
    return res.status(401).json({ error: 'Token invalidated' });
  }
  const refreshSid = authMiddleware.refreshSidOf(decoded, token);
  const endSessionUrl = await endSessionUrlForSignOut(refreshSid);
  try {
    signOutDeviceSession(user.id, refreshSid, decoded.exp * 1000);
  } catch (error) {
    console.error('[ERROR] Sign-out revocation failed', {
      userId: user.id,
      error: error instanceof Error ? error.message : String(error),
    });
    return res.status(500).json({ error: 'Internal server error' });
  }
  detachDepartingPush(req, user.id);
  auditLogout(req, user.id, 'device');
  return res.json({
    success: true, message: 'Logged out successfully', scope: 'device', ...(endSessionUrl ? { endSessionUrl } : {}),
  });
};

/**
 * ADR-H20 N4: for an SSO device session, the IdP end_session URL the SPA
 * navigates to after this sign-out (null for a password session or when SSO
 * is unavailable). Read before the binding is forgotten.
 */
async function endSessionUrlForSignOut(refreshSid) {
  let bound = false;
  try {
    bound = Boolean(ssoDeviceSessionOf(refreshSid));
  } catch {
    bound = false;
  }
  if (!bound) return null;
  return endSessionUrlFor(ssoLoginAvailable() ? activeSsoClient() : null);
}

router.post('/logout', logoutRecentlyExpiredBearer, authenticateToken, walletMutationGuard, async (req, res) => {
  if (req.devicePrincipal) {
    const expectedGeneration = req.body?.expectedGeneration;
    if (!validGeneration(expectedGeneration)) return res.status(400).json({ error: 'Invalid request' });
    try {
      const result = accountWalletService.logout(req.devicePrincipal, expectedGeneration);
      detachDepartingPush(req, req.devicePrincipal.userId);
      req.allowIdentityTransitionResponse?.();
      return res.set('Cache-Control','no-store').json({
        signedOutSlotId: result.signedOutSlotId,
        activeSlotId: result.wallet.activeSlotId,
        generation: result.wallet.generation,
      });
    } catch(error) { return walletError(res, error, req.devicePrincipal); }
  }
  // Behind authenticateToken, so req.user is guaranteed. T-2035 round 3
  // (owner decision 2026-10-16): sign-out ends THIS device's session only.
  // If the revocation cannot be stored the sign-out did not happen, so it is
  // never reported.
  // Platform mode authenticates no bearer, so there is no session to end.
  const session = req.tokenSession;
  const endSessionUrl = session ? await endSessionUrlForSignOut(session.refreshSid) : null;
  if (session) {
    try {
      signOutDeviceSession(req.user.id, session.refreshSid, session.expiresAtMs);
    } catch (error) {
      console.error('[ERROR] Sign-out revocation failed', {
        userId: req.user.id,
        error: error instanceof Error ? error.message : String(error),
      });
      return res.status(500).json({ error: 'Internal server error' });
    }
  }
  if (session) detachDepartingPush(req, req.user.id);
  const scope = session ? 'device' : 'none';
  // A refreshed token minted by authenticateToken belongs to the ended session.
  res.removeHeader('X-Refreshed-Token');
  auditLogout(req, req.user.id, scope);
  clearConnectorOwnerAuthentication(req, res, req.user.id);
  res.json({ success: true, message: 'Logged out successfully', scope, ...(endSessionUrl ? { endSessionUrl } : {}) });
});

router.post('/logout-all', walletAuth, walletCsrf('logout_all'), (req,res) => {
  const expectedGeneration = req.body?.expectedGeneration;
  if (!validGeneration(expectedGeneration)) return res.status(400).json({error:'Invalid request'});
  try {
    accountWalletService.logoutAll(req.devicePrincipal, expectedGeneration);
    detachDepartingPush(req, req.devicePrincipal.userId);
  } catch(error) { return walletError(res, error, req.devicePrincipal); }
  // The device session is already revoked, so its cookie is cleared whatever
  // happens next. T-2035: the active account's bearer tokens end with it; if
  // that fails the caller learns the sign-out did not reach other devices.
  res.clearCookie(DEVICE_COOKIE,{secure:true,httpOnly:true,sameSite:'lax',path:'/'});
  try {
    signOutEverywhere(req.devicePrincipal.userId);
  } catch (error) {
    console.error('[ERROR] Sign-out revocation failed', {
      userId: req.devicePrincipal.userId,
      error: error instanceof Error ? error.message : String(error),
    });
    return res.status(500).json({ error: 'Internal server error', code: 'sign_out_incomplete' });
  }
  return res.status(204).end();
});

// ---------------------------------------------------------------------------
// Invite flow (C-AUTH-4)
// ---------------------------------------------------------------------------

// Accept an invite → creates a `user` account (public, rate-limited).
router.post('/invite/accept', authLimiter, parsePublicBody, async (req, res) => {
  // T-1939: with SSO live, team accounts come from the IdP; an invite may not
  // mint a local-password account. Refused before the token is touched.
  if (localAccountCreationClosed()) {
    return refuseLocalCredential(res, {
      entry: 'invite_accept',
      code: SSO_REQUIRED_FOR_NEW_ACCOUNTS_CODE,
      ipAddress: clientIp(req),
      userAgent: req.headers['user-agent'] ?? null,
    });
  }
  // B-1534: with switching on, the join answer is a device session like a
  // password sign-in; refuse an untrusted origin before the invite is consumed.
  const walletMode = multiAccountSwitchingEnabled();
  if (walletMode && !isTrustedOrigin(req)) {
    return res.status(403).set('Cache-Control', 'no-store').json({
      error: 'Request rejected', code: 'origin_rejected',
    });
  }
  try {
    const { token, username, password } = req.body ?? {};
    const user = await acceptInvite({ token, username, password }, clientIp(req));
    if (walletMode) {
      const issued = issueDeviceSession(req, res, user, JWT_SECRET);
      if (!issued.ok) {
        return res.status(403).set('Cache-Control', 'no-store').json({
          error: 'Request rejected', code: issued.code,
        });
      }
      return res.set('Cache-Control', 'no-store').json({
        success: true,
        user: { id: user.id, username: user.username, role: user.role },
        wallet: issued.wallet,
        csrfToken: issued.csrfToken,
      });
    }
    const jwtToken = generateToken(user);
    // W1: a leftover forced-change cookie must not outrank the new Bearer.
    clearPasswordChangeCookie(res);
    res.json({
      success: true,
      user: { id: user.id, username: user.username, role: user.role },
      token: jwtToken,
    });
  } catch (error) {
    if (error instanceof InviteError) {
      return res.status(error.status).json({ error: error.message });
    }
    console.error('Invite accept error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Create an invite (owner/admin only). Returns the plaintext token ONCE.
router.post('/invites', authenticateToken, requireRole('owner', 'admin'), async (req, res) => {
  if (localAccountCreationClosed()) {
    return refuseLocalCredential(res, {
      userId: req.user.id,
      entry: 'invite_create',
      code: SSO_REQUIRED_FOR_NEW_ACCOUNTS_CODE,
    });
  }
  try {
    const { role, email, ttlHours } = req.body ?? {};
    const result = await createInvite(req.user, { role, email, ttlHours });
    res.status(201).json({ success: true, invite: result });
  } catch (error) {
    if (error instanceof InviteError) {
      return res.status(error.status).json({ error: error.message });
    }
    console.error('Invite create error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// List invites (owner/admin only). Token hashes are never exposed.
router.get('/invites', authenticateToken, requireRole('owner', 'admin'), (req, res) => {
  res.json({ invites: invitesDb.list() });
});

// Revoke a pending invite (owner/admin only).
router.delete('/invites/:id', authenticateToken, requireRole('owner', 'admin'), (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'Invalid invite id' });
  }
  const revoked = invitesDb.revoke(id);
  if (!revoked) {
    return res.status(404).json({ error: 'Invite not found or not pending' });
  }
  auditLogDb.record('invite_revoked', { userId: req.user.id, metadata: { inviteId: id } });
  res.json({ success: true });
});

// ---------------------------------------------------------------------------
// User management (owner/admin only) — minimal listing for RBAC UI later
// ---------------------------------------------------------------------------

router.get('/users', authenticateToken, requireRole('owner', 'admin'), (req, res) => {
  res.json({ users: userDb.listUsers() });
});

const ASSIGNABLE_ROLES = new Set(['owner', 'admin', 'user']);
const VALID_STATUSES = new Set(['active', 'disabled']);

// SEC-RESET-PEER: which target roles each caller role may force-reset. An
// explicit, fail-closed allowlist (unknown caller role ⇒ no entry ⇒ refused),
// deliberately WITHOUT same-rank pairs: owner→owner and admin→admin are both
// account takeover of a peer, since the endpoint returns the new plaintext
// password to the caller. `user` never appears — requireRole already stops it.
const RESETTABLE_TARGET_ROLES = Object.freeze({
  owner: new Set(['admin', 'user']),
  admin: new Set(['user']),
});

/**
 * B-1327: applies an administrative identity change to the user's live work.
 * The database change already committed, so a failure here is logged and must
 * never skip the caller's audit record or turn the response into an error.
 */
function revokeLiveAccess(userId, deviceSessionIds, revocation) {
  try {
    accountWalletService.revokeUser(userId, deviceSessionIds, revocation);
  } catch (error) {
    console.error('[ERROR] Live access revocation failed', {
      targetUserId: userId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Owner break-glass for the login throttle (T-2035, ADR-212). A third party
 * can keep re-locking an account's password sign-in every time a lock ends;
 * the owner (signed in by passkey or SSO when the own password path is the
 * one held locked) clears every throttle row of the target account. Audited.
 * The offline equivalent is `server/scripts/unlock-login.ts`.
 */
router.post('/users/:id/login-unlock', authenticateToken, requireRole('owner'), (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid user id' });
  const identifiers = userDb.listLoginIdentifiers(id);
  if (identifiers.length === 0) return res.status(404).json({ error: 'User not found' });
  try {
    const cleared = unlockAccountLogin(loginThrottle(), { userId: id, identifiers });
    auditLogDb.record('login_unlocked', {
      userId: req.user.id,
      metadata: { targetUserId: id, cleared, via: 'api' },
      ipAddress: clientIp(req),
      userAgent: req.headers['user-agent'] ?? null,
    });
    return res.set('Cache-Control', 'no-store').json({ success: true, cleared });
  } catch (error) {
    console.error('[ERROR] Login unlock failed', {
      targetUserId: id,
      error: error instanceof Error ? error.message : String(error),
    });
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// Change a user's role (owner only). An owner may not demote themselves, and the
// last remaining owner may not be demoted (avoids locking out administration).
router.patch('/users/:id/role', authenticateToken, requireRole('owner'), (req, res) => {
  const id = Number(req.params.id);
  const { role } = req.body ?? {};

  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'Invalid user id' });
  }
  if (!role || !ASSIGNABLE_ROLES.has(role)) {
    return res.status(400).json({ error: 'Invalid role' });
  }
  if (id === req.user.id) {
    return res.status(400).json({ error: 'You cannot change your own role' });
  }

  const target = userDb.getRawById(id);
  if (!target) {
    return res.status(404).json({ error: 'User not found' });
  }
  // Guard the last owner: demoting the only remaining owner is forbidden.
  if (target.role === 'owner' && role !== 'owner' && userDb.getOwnerCount() <= 1) {
    return res.status(400).json({ error: 'Cannot demote the last owner' });
  }
  if (target.role === role) {
    return res.json({ success: true });
  }

  const affectedDeviceSessions = deviceAccountSessionsDb.deviceSessionIdsForUser(id);
  userDb.setRole(id, role);
  // B-1327: turns launched under a higher role stop on a downgrade; a promotion
  // or same-rank change only refreshes the user's connections.
  revokeLiveAccess(id, affectedDeviceSessions, revocationForRoleChange(target.role, role));
  auditLogDb.record('role_changed', {
    userId: req.user.id,
    metadata: { targetUserId: id, from: target.role, to: role },
    ipAddress: clientIp(req),
  });
  res.json({ success: true });
});

// Suspend / re-activate a user (owner only). Owners may not disable themselves,
// and the last active owner cannot be disabled.
router.patch('/users/:id/status', authenticateToken, requireRole('owner'), (req, res) => {
  const id = Number(req.params.id);
  const { status } = req.body ?? {};

  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'Invalid user id' });
  }
  if (!status || !VALID_STATUSES.has(status)) {
    return res.status(400).json({ error: 'Invalid status' });
  }
  if (id === req.user.id) {
    return res.status(400).json({ error: 'You cannot change your own status' });
  }

  const target = userDb.getRawById(id);
  if (!target) {
    return res.status(404).json({ error: 'User not found' });
  }
  if (target.role === 'owner' && status === 'disabled' && userDb.getOwnerCount() <= 1) {
    return res.status(400).json({ error: 'Cannot disable the last owner' });
  }
  if (target.status === status) {
    return res.json({ success: true });
  }

  const affectedDeviceSessions = deviceAccountSessionsDb.deviceSessionIdsForUser(id);
  // T-1946: disabling deletes the member's API keys (audited in the same transaction).
  const apiKeysDeleted = userDb.setStatus(id, status);
  // B-1327: disabling stops every running turn, shell and terminal of the user.
  revokeLiveAccess(id, affectedDeviceSessions, revocationForStatusChange(status));
  auditLogDb.record(status === 'disabled' ? 'user_disabled' : 'user_enabled', {
    userId: req.user.id,
    metadata: status === 'disabled' ? { targetUserId: id, apiKeysDeleted } : { targetUserId: id },
    ipAddress: clientIp(req),
  });
  res.json({ success: true });
});

/**
 * ADR-259 D8 (F6): conversations only this member stars that are already past the
 * retention period. Their stars cascade away with the account, so the sweep could
 * then delete them. Loaded on demand like the connector check below.
 */
async function countStarsThatWouldExpire(userId) {
  const { countStarsThatWouldExpire: count } = await import('../modules/providers/services/retention-sweep.service.js');
  return count(userId);
}

// What removing a member exposes to retention (owner only, same gate as the delete).
//
//   curl -H "Authorization: Bearer <owner-jwt>" http://localhost:3004/api/auth/users/7/removal-preview
router.get('/users/:id/removal-preview', authenticateToken, requireRole('owner'), async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid user id' });
    }
    if (!userDb.getRawById(id)) {
      return res.status(404).json({ error: 'User not found' });
    }
    res.json({ keptOnlyByStar: await countStarsThatWouldExpire(id) });
  } catch (error) {
    console.error('User removal preview error:', error?.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Permanently delete a user (owner only) [T-116]. Owners may not delete
// themselves, and the last remaining owner cannot be deleted. Removes the DB
// row plus all referencing rows (transactional, see userDb.deleteUser) and the
// per-user sidecar directory (~/.nassaj-users/<id>: avatar + isolated provider
// credentials). Existing JWTs die naturally: authenticateToken can no longer
// resolve the deleted id.
//
//   curl -X DELETE -H "Authorization: Bearer <owner-jwt>" \
//        -H 'Content-Type: application/json' -d '{"acknowledgeStarExpiry":true}' \
//        http://localhost:3004/api/auth/users/7
//
// ADR-259 D8 (F6): when the member alone stars conversations already past retention,
// 409 MEMBER_STARS_WOULD_EXPIRE { keptOnlyByStar } unless `acknowledgeStarExpiry: true`.
router.delete('/users/:id', authenticateToken, requireRole('owner'), async (req, res) => {
  try {
    const id = Number(req.params.id);

    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid user id' });
    }
    if (id === req.user.id) {
      return res.status(400).json({ error: 'You cannot delete your own account' });
    }

    const target = userDb.getRawById(id);
    if (!target) {
      return res.status(404).json({ error: 'User not found' });
    }
    if (target.role === 'owner' && userDb.getOwnerCount() <= 1) {
      return res.status(400).json({ error: 'Cannot delete the last owner' });
    }

    // A personal connector cascades with its owner at the database layer. Stop
    // before that irreversible delete: lifecycle cleanup/revocation must retain
    // both the account and connector row as retry handles until it completes.
    try {
      // Loaded only on this destructive route so auth bootstrap/login does not
      // initialize the connector subsystem merely by importing the router.
      const { connectorsService } = await import('../modules/connectors/index.js');
      connectorsService.assertUserDeletionAllowed(id);
    } catch (error) {
      if (error?.code === 'CONNECTOR_LIFECYCLE_REQUIRED') {
        return res.status(409).json({ error: error.message, code: error.code });
      }
      throw error;
    }

    if (req.body?.acknowledgeStarExpiry !== true) {
      const keptOnlyByStar = await countStarsThatWouldExpire(id);
      if (keptOnlyByStar > 0) {
        return res.status(409).json({
          error: 'Conversations kept only by this member\'s star are past retention and will be deleted.',
          code: 'MEMBER_STARS_WOULD_EXPIRE', keptOnlyByStar,
        });
      }
    }

    if (req.assertCurrentIdentity?.() === false) {
      return res.status(409).json({ error: 'Identity changed during request', code: 'identity_changed' });
    }

    const affectedDeviceSessions = deviceAccountSessionsDb?.deviceSessionIdsForUser?.(id) ?? [];
    const deleted = userDb.deleteUser(id);
    if (!deleted) {
      return res.status(404).json({ error: 'User not found' });
    }
    // B-1327: a deleted account keeps no running turn, shell or terminal.
    revokeLiveAccess(id, affectedDeviceSessions, ACCOUNT_DELETED_REVOCATION);

    // Sidecar cleanup (best-effort, non-fatal): the per-user directory holds
    // the uploaded avatar and the isolated provider credential dirs. `id` is a
    // validated positive integer, never raw client input.
    try {
      await fs.promises.rm(path.join(AVATARS_ROOT, String(id)), {
        recursive: true,
        force: true,
      });
    } catch (cleanupError) {
      console.error('User sidecar cleanup failed:', cleanupError?.message);
    }

    // T-1229 / ADR-098 — the isolated provider tree, which the comment above has
    // always claimed and the code never removed. It holds the member's encrypted
    // vendor keys AND, since connectors, engine configs carrying a connector's
    // API key. Leaving it behind means a deleted account's credential material
    // stays readable on disk under the shared `nassaj` uid.
    //
    // This does NOT revoke anything the member already copied: a connector key
    // they read is theirs until it is rotated at the platform. Deleting the tree
    // removes our copy, which is the part we control.
    //
    // Best-effort and non-fatal, like the avatar sweep: the account is already
    // gone from the database, and failing the response would report a deletion
    // that did happen as one that did not. `id` is a validated positive integer.
    try {
      await fs.promises.rm(userConfigDir(id, ''), { recursive: true, force: true });
    } catch (cleanupError) {
      console.error('User isolated tree cleanup failed:', cleanupError?.message);
    }

    auditLogDb.record('user_deleted', {
      userId: req.user.id,
      metadata: { targetUserId: id, targetUsername: target.username, targetRole: target.role },
      ipAddress: clientIp(req),
    });

    res.json({ success: true });
  } catch (error) {
    console.error('User delete error:', error?.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ---------------------------------------------------------------------------
// Self-service account management (C-3)
// ---------------------------------------------------------------------------

/**
 * T-2146: the optional `revokeApiKeys` of PATCH /me/password. Omitted means
 * true (B-1883 default: every key is deleted). Only a real JSON boolean is
 * accepted; a string such as "false" is never coerced. Returns null when invalid.
 */
function parseRevokeApiKeys(body) {
  if (!Object.prototype.hasOwnProperty.call(body, 'revokeApiKeys')) return true;
  return typeof body.revokeApiKeys === 'boolean' ? body.revokeApiKeys : null;
}

/**
 * Writes the caller's new password through the path that matches the session
 * mode, deleting the API keys in the same transaction unless `revokeApiKeys` is
 * false. A forced change (limited cookie or must_change_password) always
 * deletes them. Returns the device session issued by a forced rotation (or
 * null) and how many keys were deleted.
 */
function writeOwnPassword(req, fullUser, newHash, changedAt, revokeApiKeys) {
  const forced = req.passwordChangeSession === true || fullUser.must_change_password === 1;
  const revoke = forced || revokeApiKeys;
  if (multiAccountSwitchingEnabled() && req.passwordChangeSession) {
    // B-1529: always a new device; the presented one is revoked, never merged into.
    const established = accountWalletService.completeForcedPasswordRotation(
      req.user.id, newHash, changedAt, readCookie(req, DEVICE_COOKIE), DEVICE_IDLE_TTL_MS,
    );
    return { established, revokedApiKeys: established.revokedApiKeys };
  }
  if (multiAccountSwitchingEnabled()) {
    const revokedApiKeys = accountWalletService.rotatePassword(
      req.user.id, newHash, changedAt, req.devicePrincipal?.slotId ?? null, false, revoke,
    );
    return { established: null, revokedApiKeys };
  }
  const revokedApiKeys = userDb.changePassword(req.user.id, newHash, changedAt, { revokeApiKeys: revoke });
  return { established: null, revokedApiKeys };
}

// Change own password. Rate-limited (verifies a credential). On success the
// current device's token is rotated and returned so it keeps working; all other
// tokens are invalidated via the advanced password_changed_at. T-2146: the
// optional boolean `revokeApiKeys` (default true) lets the user keep their API
// keys; the response reports `revokedApiKeys` (count deleted).
router.patch('/me/password', authenticatePasswordChange, authLimiter, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body ?? {};
    const revokeApiKeys = parseRevokeApiKeys(req.body ?? {});

    if (
      typeof currentPassword !== 'string' ||
      typeof newPassword !== 'string' ||
      !currentPassword ||
      !newPassword
    ) {
      return res.status(400).json({ error: 'Current and new password are required' });
    }
    if (revokeApiKeys === null) {
      return res.status(400).json({ error: 'revokeApiKeys must be a boolean' });
    }
    if (newPassword.length < MIN_PASSWORD_LENGTH) {
      return res
        .status(400)
        .json({ error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters` });
    }

    // req.user is the public row (no hash); load the full row to verify.
    const fullUser = userDb.getRawById(req.user.id);
    if (!fullUser) {
      return res.status(404).json({ error: 'User not found' });
    }

    // T-2035: the current-password check is throttled per account.
    const throttleKey = loginThrottle().keyForUser(req.user.id);
    if (!admitPasswordAttempt(req, res, throttleKey, () => req.user.id, 'password_change')) return undefined;
    const isValid = await verifyPassword(fullUser.password_hash, currentPassword);
    if (!isValid) {
      auditLogDb.record('login_failure', {
        userId: req.user.id,
        metadata: { reason: 'bad_current_password', context: 'password_change' },
        ipAddress: clientIp(req),
        userAgent: req.headers['user-agent'] ?? null,
      });
      // A coded 401: a wrong current password is not a session rejection (B-1533).
      return res.status(401).json({
        error: 'Current password is incorrect', code: 'current_password_incorrect',
      });
    }
    loginThrottle().clear(throttleKey);

    const changedAt = Date.now();
    const newHash = await hashPassword(newPassword);
    if (req.assertCurrentIdentity?.() === false) {
      return res.status(409).json({ error: 'Identity changed during request', code: 'identity_changed' });
    }
    const { established, revokedApiKeys } = writeOwnPassword(req, fullUser, newHash, changedAt, revokeApiKeys);

    // B-165: authenticateToken may already have attached an `X-Refreshed-Token`
    // (auto-refresh past half-life) minted with the OLD pwd_iat. That token died
    // the instant password_changed_at advanced, and the client's refresh-header
    // handler adopts it unconditionally — so leaving it on this response makes
    // the client replace its brand-new working token with a dead one and bounce
    // (401 + WebSocket redial) mid password change. Strip the header and drop
    // the coalescing cache entry so the next refresh mints against the new stamp;
    // the fresh token is delivered in the response body below, which is what
    // AuthContext persists.
    res.removeHeader('X-Refreshed-Token');
    invalidateRefreshCache(req.user.id);

    // Issue a fresh token carrying the new pwd_iat so this device stays signed in.
    const refreshedUser = userDb.getUserById(req.user.id);
    const token = req.devicePrincipal || established ? null : generateToken(refreshedUser);

    if (req.passwordChangeSession) {
      res.clearCookie(PASSWORD_CHANGE_COOKIE, SESSION_COOKIE_OPTIONS);
    }
    if (established) {
      res.cookie(DEVICE_COOKIE, established.secret, deviceCookieOptions(established.expiresAt));
    }
    req.allowIdentityTransitionResponse?.();

    auditLogDb.record('password_changed', {
      userId: req.user.id,
      ipAddress: clientIp(req),
    });

    res.set('Cache-Control', 'no-store').json({
      success: true,
      revokedApiKeys,
      ...(token ? { token } : {}),
      ...(established ? { wallet: established.wallet } : {}),
    });
  } catch (error) {
    console.error('Password change error:', error?.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Change own username.
router.patch('/me/username', authenticateToken, (req, res) => {
  try {
    const { username } = req.body ?? {};

    if (typeof username !== 'string' || !USERNAME_PATTERN.test(username)) {
      return res.status(400).json({
        error: 'Username must be 3-32 characters: letters, numbers, or underscore',
      });
    }

    if (username === req.user.username) {
      return res.json({ success: true });
    }

    // Case-insensitive over every account (any status) plus the reserved
    // names; the caller's own row is excluded so a case-only rename works.
    if (!isUsernameAvailable(username, { excludeUserId: req.user.id })) {
      return res.status(409).json({ error: 'Username already taken' });
    }

    userDb.setUsername(req.user.id, username);
    auditLogDb.record('username_changed', {
      userId: req.user.id,
      metadata: { from: req.user.username, to: username },
      ipAddress: clientIp(req),
    });

    res.json({ success: true, username });
  } catch (error) {
    console.error('Username change error:', error?.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Upload / replace own avatar. Accepts multipart/form-data with field `avatar`
// (jpeg/png/webp/gif, max 2 MB). The image is written to
// ~/.nassaj-users/<userId>/avatar.<ext> (overwriting any prior avatar) and the
// server-relative URL /avatars/<userId>.<ext> is persisted on the user row.
router.patch('/me/avatar', authenticateToken, (req, res) => {
  return new Promise((resolve, reject) => { avatarUpload(req, res, (uploadError) => { void (async () => {
    try {
      if (uploadError) {
        if (uploadError instanceof multer.MulterError && uploadError.code === 'LIMIT_FILE_SIZE') {
          return res.status(413).json({ error: 'Image exceeds the 2MB size limit' });
        }
        console.error('Avatar upload error:', uploadError?.message);
        return res.status(400).json({ error: 'Invalid upload' });
      }

      const file = req.file;
      if (!file) {
        // Missing field or rejected by fileFilter (unsupported type).
        return res
          .status(400)
          .json({ error: 'A valid image file (jpeg, png, webp, gif) is required' });
      }

      const ext = AVATAR_MIME_TO_EXT[file.mimetype];
      if (!ext) {
        return res.status(400).json({ error: 'Unsupported image type' });
      }

      // userId comes from the verified JWT (numeric), never from client input.
      const userId = req.user.id;
      if (req.assertCurrentIdentity?.() === false) {
        return res.status(409).json({ error: 'Identity changed during request', code: 'identity_changed' });
      }

      // Remove any avatar in a different extension so a stale file is not left
      // shadowing the new one (and not served by the static handler).
      const userDir = path.join(AVATARS_ROOT, String(userId));
      await fs.promises.mkdir(userDir, { recursive: true });
      for (const otherExt of Object.values(AVATAR_MIME_TO_EXT)) {
        if (otherExt === ext) {
          continue;
        }
        if (req.assertCurrentIdentity?.() === false) {
          return res.status(409).json({ error: 'Identity changed during request', code: 'identity_changed' });
        }
        await fs.promises.rm(path.join(userDir, `avatar.${otherExt}`), { force: true });
      }

      const targetPath = path.join(userDir, `avatar.${ext}`);
      if (req.assertCurrentIdentity?.() === false) {
        return res.status(409).json({ error: 'Identity changed during request', code: 'identity_changed' });
      }
      await fs.promises.writeFile(targetPath, file.buffer);

      const avatarUrl = `/avatars/${userId}.${ext}`;
      if (req.assertCurrentIdentity?.() === false) {
        return res.status(409).json({ error: 'Identity changed during request', code: 'identity_changed' });
      }
      userDb.setAvatarUrl(userId, avatarUrl);

      auditLogDb.record('avatar_updated', {
        userId,
        metadata: { ext, size: file.size },
        ipAddress: clientIp(req),
      });

      res.json({ success: true, avatarUrl });
    } catch (error) {
      console.error('Avatar update error:', error?.message);
      res.status(500).json({ error: 'Internal server error' });
    }
  })().then(resolve, reject); }); });
});

// Pick a curated gallery avatar or a palette colour for the lettered avatar
// (C-MU-UX-AVATAR-PICK / C-MU-UX-AVATAR-PRO). Accepts JSON with exactly one of:
//   { color: "<paletteId>" }                  -> persists `color:<id>`
//   { avatar: "/avatars-gallery/<file>.svg" } -> persists the whitelisted path
//   { avatar: "data:image/svg+xml,…" }        -> legacy first-iteration form
// Unlike /me/avatar this writes no file to disk; both forms live entirely in
// the avatar_url string, so they propagate to every avatar surface unchanged.
router.patch('/me/avatar-choice', authenticateToken, (req, res) => {
  try {
    const body = req.body ?? {};
    const { color, avatar } = body;
    const userId = req.user.id;

    let avatarUrl;
    if (typeof color === 'string') {
      if (!AVATAR_COLOR_IDS.has(color)) {
        return res.status(400).json({ error: 'Unknown avatar colour' });
      }
      avatarUrl = `color:${color}`;
    } else if (typeof avatar === 'string') {
      if (avatar.startsWith(AVATAR_GALLERY_PATH_PREFIX)) {
        // Whitelist match on the exact remaining filename — rejects nested
        // paths, query strings, traversal, and unknown files in one check.
        const file = avatar.slice(AVATAR_GALLERY_PATH_PREFIX.length);
        if (!AVATAR_GALLERY_FILES.has(file)) {
          return res.status(400).json({ error: 'Invalid gallery avatar' });
        }
      } else if (
        !avatar.startsWith(AVATAR_GALLERY_LEGACY_PREFIX) ||
        avatar.length > AVATAR_GALLERY_MAX_LENGTH
      ) {
        return res.status(400).json({ error: 'Invalid gallery avatar' });
      }
      avatarUrl = avatar;
    } else {
      return res.status(400).json({ error: 'A colour or gallery avatar is required' });
    }

    // Any prior uploaded image file is now orphaned; remove it so it does not
    // linger on disk (best-effort, non-fatal).
    void removeAvatarFiles(userId);

    userDb.setAvatarUrl(userId, avatarUrl);

    auditLogDb.record('avatar_updated', {
      userId,
      metadata: { kind: typeof color === 'string' ? 'color' : 'gallery' },
      ipAddress: clientIp(req),
    });

    res.json({ success: true, avatarUrl });
  } catch (error) {
    console.error('Avatar choice error:', error?.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Removes any uploaded avatar files for a user (all extensions). Best-effort.
async function removeAvatarFiles(userId) {
  const userDir = path.join(AVATARS_ROOT, String(userId));
  await Promise.all(
    Object.values(AVATAR_MIME_TO_EXT).map((ext) =>
      fs.promises.rm(path.join(userDir, `avatar.${ext}`), { force: true }).catch(() => {}),
    ),
  );
}

// ---------------------------------------------------------------------------
// Admin password reset (C-4) — owner/admin only
// ---------------------------------------------------------------------------

// Reset another user's password to a generated temporary one, returned ONCE in
// plaintext. The target must change it on next use (must_change_password = 1),
// and all of the target's existing tokens are invalidated.
router.post(
  '/users/:id/reset-password',
  authenticateToken,
  requireRole('owner', 'admin'),
  async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ error: 'Invalid user id' });
      }

      // Self-reset must go through /me/password (preserves current-session token).
      if (id === req.user.id) {
        return res.status(400).json({ error: 'Use /me/password to change your own password' });
      }

      const target = userDb.getRawById(id);
      if (!target) {
        return res.status(404).json({ error: 'User not found' });
      }

      // SEC-RESET-PEER: a reset is only permitted DOWNWARD in the hierarchy —
      // the caller must STRICTLY outrank the target.
      //
      // The previous guard only protected owners (`target.role === 'owner' &&
      // req.user.role !== 'owner'`), which left PEERS wide open: any admin could
      // reset ANOTHER admin's password and read the new plaintext straight out
      // of this endpoint's response body — full takeover of a peer
      // administrator's account, and (because resetPassword stamps
      // password_changed_at) it evicts the victim from every live session at the
      // same time. owner→owner had the identical hole.
      //
      // Now: owner→admin/user and admin→user only. admin→admin, admin→owner and
      // owner→owner are refused. Self-reset is already rejected above and must
      // go through /me/password.
      const callerOutranksTarget =
        RESETTABLE_TARGET_ROLES[req.user.role]?.has(target.role) === true;
      if (!callerOutranksTarget) {
        auditLogDb.record('insufficient_role', {
          userId: req.user.id,
          metadata: {
            required: 'strictly_higher_than_target',
            actual: req.user.role ?? null,
            targetUserId: id,
            targetRole: target.role ?? null,
            context: 'password_reset',
          },
          ipAddress: clientIp(req),
          userAgent: req.headers['user-agent'] ?? null,
        });
        return res.status(403).json({ error: 'Insufficient permissions' });
      }

      // 12 random bytes → 16-char base64url temporary password (CSPRNG).
      const tempPassword = crypto.randomBytes(12).toString('base64url');
      const tempHash = await hashPassword(tempPassword);
      if (req.assertCurrentIdentity?.() === false) {
        return res.status(409).json({ error: 'Identity changed during request', code: 'identity_changed' });
      }
      const changedAt = Date.now();
      if (multiAccountSwitchingEnabled()) {
        accountWalletService.rotatePassword(id, tempHash, changedAt, null, true);
      } else {
        userDb.resetPassword(id, tempHash, changedAt);
      }

      // B-165 (same class): purge any coalesced refresh token cached for the
      // TARGET, so a token minted with their pre-reset pwd_iat can never be
      // handed back to them inside the 10s coalescing window.
      invalidateRefreshCache(id);

      // Never log the temporary password.
      auditLogDb.record('password_reset', {
        userId: req.user.id,
        metadata: { targetUserId: id },
        ipAddress: clientIp(req),
      });

      res.json({ tempPassword });
    } catch (error) {
      console.error('Password reset error:', error?.message);
      res.status(500).json({ error: 'Internal server error' });
    }
  }
);

// Exported for the constant-time-login test (auth.login-timing.test.ts).
export { DECOY_PASSWORD_HASH };

export default router;
