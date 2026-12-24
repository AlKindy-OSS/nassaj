/**
 * credential-grants.routes — user-to-user credential delegation (T-1675).
 * Mounted at `/api/credential-grants` behind authenticateToken (server/index.js).
 *
 *   GET    /                                  → the caller's full picture
 *   PUT    /:provider/grantees  {userIds:[]}  → the caller's grantee set for a provider
 *   DELETE /:provider/grantees/:userId        → revoke one grant the caller owns
 *   PUT    /:provider/use  {ownerUserId|null} → which received grant the caller runs on
 *   PUT    /claude/confirm-lost                → confirm own after losing the last Claude grant
 *   GET    /:provider/usage-log?limit&offset   → who used the caller's grant, and when
 *
 * SELF-SCOPED BY CONSTRUCTION, like governance-preferences: the subject of every
 * write is `req.user`. An owner can only add or remove grantees on their OWN
 * credential, and a grantee can only accept or decline grants offered to THEM.
 * There is no request field that aims a change at a third party, and no role is
 * ever consulted — a member sharing their own subscription is not an admin act.
 */

import express, { type Request, type Response } from 'express';

import { createRateLimiter } from '@/middleware/rate-limit.js';
import { auditLogDb, credentialGrantsDb, getConnection, userDb } from '@/modules/database/index.js';
import { harnessLinkModeService, memberAccountChanged } from '@/modules/providers/index.js';
import { claudeGrantOwnDirEnabled } from '@/services/isolation/claude-grant-own-dir.js';
import { confirmLostClaude } from '@/services/isolation/confirm-lost-claude.js';
import { credentialChoiceOf } from '@/services/isolation/credential-choice.js';
import {
  isGrantableKey,
  GRANTABLE_UNITS,
  credentialUnit,
} from '@/services/isolation/credential-principal.js';
import { terminateStaleWarmProcesses } from '@/services/isolation/warm-credential-processes.js';
import { AppError, asyncHandler, createApiSuccessResponse } from '@/shared/utils.js';

const router = express.Router();

// Writes hand a subscription to another account: a member has no reason to do
// that more than a handful of times a minute, and a runaway client must not be
// able to churn the audit log. Reads stay unlimited (the settings page polls).
const writeLimiter = createRateLimiter({
  windowMs: 60_000,
  max: 30,
  message: 'Too many credential-sharing changes; try again in a minute.',
  code: 'CREDENTIAL_GRANT_RATE_LIMITED',
});

type Member = { id: number; username: string };

const readCallerId = (req: Request): number => {
  const raw = (req as Request & { user?: { id?: string | number } }).user?.id;
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) {
    throw new AppError('Authentication required.', { code: 'UNAUTHENTICATED', statusCode: 401 });
  }
  return id;
};

const parseProvider = (value: unknown): string => {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!isGrantableKey(normalized)) {
    throw new AppError('This provider cannot be delegated.', {
      code: 'CREDENTIAL_GRANT_PROVIDER_UNKNOWN',
      statusCode: 400,
      details: { provider: normalized },
    });
  }
  // agy → gemini: one credential, one grant (credential-principal.js).
  return credentialUnit(normalized);
};

const parseUserId = (value: unknown): number => {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) {
    throw new AppError('Invalid user id.', { code: 'CREDENTIAL_GRANT_USER_INVALID', statusCode: 400 });
  }
  return id;
};

/** Active accounts other than the caller — the only valid grantees. */
const listActiveMembers = (callerId: number): Member[] =>
  userDb
    .listUsers()
    .filter((user) => Number(user.id) !== callerId && user.status === 'active')
    .map((user) => ({ id: Number(user.id), username: user.username }));

const usernameIndex = (): Map<number, string> => {
  const index = new Map<number, string>();
  for (const user of userDb.listUsers()) index.set(Number(user.id), user.username);
  return index;
};

/**
 * The caller's picture, in the shape the settings page renders:
 *   given:     grants the caller owns, per provider, with each grantee's answer;
 *   received:  grants offered to the caller, per provider, with the one in use;
 *   members:   whom the caller may add as a grantee.
 */
function buildOverview(callerId: number) {
  const names = usernameIndex();
  const nameOf = (id: number) => names.get(id) ?? `#${id}`;

  // T-1906: rows for a unit that is no longer grantable (qwen) are not shown
  // and never used — the store keeps them only so a revoke can still find them.
  const given = credentialGrantsDb.listByOwner(callerId).filter((row) => isGrantableKey(row.provider)).map((row) => ({
    provider: row.provider,
    userId: row.granteeUserId,
    username: nameOf(row.granteeUserId),
    declined: row.declinedAt !== null,
    createdAt: row.createdAt,
  }));

  const received = credentialGrantsDb.listByGrantee(callerId).filter((row) => isGrantableKey(row.provider)).map((row) => ({
    provider: row.provider,
    ownerUserId: row.ownerUserId,
    ownerUsername: nameOf(row.ownerUserId),
    declined: row.declinedAt !== null,
    createdAt: row.createdAt,
    inUse: false,
    // ADR-200 S9: the grantor's link mode — nothing else about the grantor.
    grantorLinkMode: grantorLinkMode(row.ownerUserId, row.provider),
  }));
  for (const provider of GRANTABLE_UNITS) {
    const { grantedBy } = credentialChoiceOf(callerId, provider);
    if (grantedBy === null) continue;
    const row = received.find((r) => r.provider === provider && r.ownerUserId === grantedBy);
    if (row) row.inUse = true;
  }

  return {
    providers: [...GRANTABLE_UNITS],
    given,
    received,
    selections: selectionOverview(callerId),
    members: listActiveMembers(callerId),
    ...linkModeOverview(callerId, received),
    // ADR-248 Decision 10: the consent text the settings page shows follows the switch.
    claudeGrantOwnDir: claudeGrantOwnDirEnabled(),
  };
}

/** Test seam: the overview exactly as GET / returns it. */
export const buildCredentialGrantsOverviewForTests = buildOverview;

type SelectionView = { ownerUserId: number | null; lost: boolean; reason: string | null };

/**
 * T-2159: the caller's explicit choice per unit — a grantor id or null (own) —
 * and whether it is LOST (the chosen grant was revoked/declined, its owner
 * disabled or unlinked), in which case the caller runs on their own credential
 * and the UI should ask them to choose again. Units never chosen are absent.
 */
function selectionOverview(callerId: number): Record<string, SelectionView> {
  const out: Record<string, SelectionView> = {};
  for (const unit of GRANTABLE_UNITS) {
    const selection = credentialGrantsDb.getSelection(callerId, unit);
    if (!selection) continue;
    const { selectionLost } = credentialChoiceOf(callerId, unit) as { selectionLost?: { reason: string } };
    out[unit] = { ownerUserId: selection.ownerUserId, lost: Boolean(selectionLost), reason: selectionLost?.reason ?? null };
  }
  return out;
}

/** The link-mode harnesses a grant can carry (ADR-200 H6). */
const LINK_MODE_UNITS = ['claude', 'codex'] as const;

const isLinkModeUnit = (provider: string): provider is typeof LINK_MODE_UNITS[number] =>
  (LINK_MODE_UNITS as readonly string[]).includes(provider);

/**
 * ADR-200 S4 / H6 (in-flag): grantees run on the grantor's tree, so the
 * grantor's mode applies to them. `linkModes` is the caller's own mode and
 * accepted-grantee count per harness — the N in the switch notice — and each
 * received grant carries its grantor's mode. Absent while the flag is off.
 */
function linkModeOverview(callerId: number, received: Array<{ provider: string; grantorLinkMode: string | null }>) {
  if (!harnessLinkModeService.isEnabled()) return {};
  const linkModes: Record<string, { mode: string | null; granteeCount: number }> = {};
  for (const unit of LINK_MODE_UNITS) {
    linkModes[unit] = { mode: safePeekMode(callerId, unit), granteeCount: harnessLinkModeService.granteeCount(callerId, unit) };
  }
  // `ownerLinkMode` (S4) is kept for older clients; it is the same read as `grantorLinkMode`.
  for (const row of received as Array<{ provider: string; grantorLinkMode: string | null; ownerLinkMode?: string | null }>) {
    if (isLinkModeUnit(row.provider)) row.ownerLinkMode = row.grantorLinkMode;
  }
  return { linkModes };
}

/**
 * ADR-200 S9: the mode a grant runs in, for the badge beside the grantor's
 * name. Claude/Codex in-flag only; null for any other unit, with the flag off,
 * or when the grantor's tree cannot be read.
 */
function grantorLinkMode(ownerUserId: number, provider: string): 'subscription' | 'api_key' | null {
  if (!isLinkModeUnit(provider) || !harnessLinkModeService.isEnabled()) return null;
  return safePeekMode(ownerUserId, provider);
}

/** A grantor tree that cannot be read reports no mode rather than failing the page. */
function safePeekMode(userId: number, unit: typeof LINK_MODE_UNITS[number]): 'subscription' | 'api_key' | null {
  try {
    return harnessLinkModeService.peekMode(userId, unit);
  } catch {
    return null;
  }
}

const audit = (req: Request, action: 'credential_default_set' | 'credential_grant_created' | 'credential_grant_revoked' | 'credential_grant_declined' | 'credential_grant_accepted', metadata: Record<string, unknown>) => {
  auditLogDb.record(action, {
    userId: readCallerId(req),
    metadata,
    ipAddress: req.ip ?? null,
  });
};

router.get('/', asyncHandler(async (req: Request, res: Response) => {
  res.json(createApiSuccessResponse(buildOverview(readCallerId(req))));
}));

/**
 * Replaces the caller's grantee set for one provider. Ids not in the new set are
 * revoked; new ones are granted. An id that is not an active member, or the
 * caller's own, is refused as a whole — no partial application.
 */
router.put('/:provider/grantees', writeLimiter, asyncHandler(async (req: Request, res: Response) => {
  const callerId = readCallerId(req);
  const provider = parseProvider(req.params.provider);
  const body = (req.body ?? {}) as { userIds?: unknown };
  if (!Array.isArray(body.userIds)) {
    throw new AppError('userIds must be an array.', { code: 'CREDENTIAL_GRANT_BODY_INVALID', statusCode: 400 });
  }
  const wanted = new Set(body.userIds.map(parseUserId));
  for (const id of wanted) {
    // getUserById applies BOTH activity guards (is_active AND status).
    if (id === callerId || !userDb.getUserById(id)) {
      throw new AppError('Only other active members can receive a credential grant.', {
        code: 'CREDENTIAL_GRANT_GRANTEE_INVALID',
        statusCode: 400,
        details: { userId: id },
      });
    }
  }

  // One transaction: the set is replaced whole or not at all, so a failure
  // midway cannot leave a half-applied grantee list. Audit rows are written
  // after the commit, for what actually changed.
  const changes: Array<['credential_grant_revoked' | 'credential_grant_created', number]> = [];
  getConnection().transaction(() => {
    const current = new Set(
      credentialGrantsDb.listByOwner(callerId).filter((r) => r.provider === provider).map((r) => r.granteeUserId),
    );
    for (const id of current) {
      if (!wanted.has(id) && credentialGrantsDb.revoke(callerId, id, provider)) {
        changes.push(['credential_grant_revoked', id]);
      }
    }
    for (const id of wanted) {
      if (!current.has(id) && credentialGrantsDb.grant(callerId, id, provider)) {
        changes.push(['credential_grant_created', id]);
      }
    }
  })();
  for (const [action, id] of changes) {
    audit(req, action, { provider, granteeUserId: id });
    // ADR-152 A1 §3.5: a revoked grantee's warm process ends now, not at its next turn.
    if (action === 'credential_grant_revoked') terminateStaleWarmProcesses({ userId: id });
  }
  // B-2133: a revoke, and a first grant (it becomes the choice at once), both move the grantee.
  await Promise.all(changes.map(([, id]) => memberAccountChanged(id, provider)));

  res.json(createApiSuccessResponse(buildOverview(callerId)));
}));

router.delete('/:provider/grantees/:userId', writeLimiter, asyncHandler(async (req: Request, res: Response) => {
  const callerId = readCallerId(req);
  const provider = parseProvider(req.params.provider);
  const granteeId = parseUserId(req.params.userId);
  if (credentialGrantsDb.revoke(callerId, granteeId, provider)) {
    audit(req, 'credential_grant_revoked', { provider, granteeUserId: granteeId });
    terminateStaleWarmProcesses({ userId: granteeId });
    await memberAccountChanged(granteeId, provider);
  }
  res.json(createApiSuccessResponse(buildOverview(callerId)));
}));

// A separate endpoint keeps older servers from treating this as an unconditional /use.
router.put('/claude/confirm-lost', writeLimiter, asyncHandler(async (req: Request, res: Response) => {
  const callerId = readCallerId(req);
  const expected: unknown = req.body?.confirmLostOwnerUserId;
  if (req.body?.ownerUserId !== null || typeof expected !== 'number'
    || !Number.isSafeInteger(expected) || expected <= 0 || expected === callerId) {
    throw new AppError('Invalid Claude fallback confirmation.', {
      code: 'CREDENTIAL_SELECTION_INVALID', statusCode: 400,
    });
  }
  confirmLostClaude(callerId, expected);
  audit(req, 'credential_default_set', { unit: 'claude', confirmedOwn: true });
  res.json(createApiSuccessResponse(buildOverview(callerId)));
}));

/**
 * Grantee-side choice for one provider: `ownerUserId` names the grant to run
 * on (every other grant for that provider is declined so exactly one is
 * usable), `null` declines them all and returns the caller to their own
 * credential. Naming an owner who has not offered a grant is a 404 — a grantee
 * cannot conjure access.
 */
router.put('/:provider/use', writeLimiter, asyncHandler(async (req: Request, res: Response) => {
  const callerId = readCallerId(req);
  const provider = parseProvider(req.params.provider);
  const body = (req.body ?? {}) as { ownerUserId?: unknown };
  const chosen = body.ownerUserId === null || body.ownerUserId === undefined
    ? null
    : parseUserId(body.ownerUserId);

  // One transaction: the offered set is read, and the explicit choice (T-2159)
  // and the declined flags written, at one instant (a concurrent revoke cannot
  // land between the check and the write — qa T5).
  const changes: Array<['credential_grant_declined' | 'credential_grant_accepted', number]> = [];
  getConnection().transaction(() => {
    const offered = credentialGrantsDb.listByGrantee(callerId).filter((r) => r.provider === provider);
    if (chosen !== null && !offered.some((r) => r.ownerUserId === chosen)) {
      throw new AppError('No credential grant from that member exists for this provider.', {
        code: 'CREDENTIAL_GRANT_NOT_FOUND',
        statusCode: 404,
      });
    }
    credentialGrantsDb.select(callerId, provider, chosen);
    for (const row of offered) {
      const shouldDecline = chosen === null || row.ownerUserId !== chosen;
      const wasDeclined = row.declinedAt !== null;
      if (shouldDecline !== wasDeclined
        && credentialGrantsDb.setDeclined(row.ownerUserId, callerId, provider, shouldDecline)) {
        changes.push([shouldDecline ? 'credential_grant_declined' : 'credential_grant_accepted', row.ownerUserId]);
      }
    }
  })();
  for (const [action, ownerUserId] of changes) audit(req, action, { provider, ownerUserId });
  // A changed choice moves the caller's principal: end warm processes on the old one.
  terminateStaleWarmProcesses({ userId: callerId });
  await memberAccountChanged(callerId, provider);

  res.json(createApiSuccessResponse(buildOverview(callerId)));
}));

const PAGE_MAX = 100;

const parsePageParam = (value: unknown, fallback: number, min: number, max: number): number => {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new AppError('Invalid pagination parameter.', { code: 'CREDENTIAL_GRANT_PAGE_INVALID', statusCode: 400 });
  }
  return parsed;
};

/**
 * T-2159: who used the caller's grant of one provider, and when — from the
 * `credential_grant_used` audit. Self-scoped: only the caller's own grants. One
 * row per grantee (sessions recorded, last use); never any turn content.
 * Grantees whose grant was since revoked stay listed: it is history.
 */
router.get('/:provider/usage-log', asyncHandler(async (req: Request, res: Response) => {
  const callerId = readCallerId(req);
  const provider = parseProvider(req.params.provider);
  const limit = parsePageParam(req.query.limit, 50, 1, PAGE_MAX);
  const offset = parsePageParam(req.query.offset, 0, 0, Number.MAX_SAFE_INTEGER);
  const { items, total } = credentialGrantsDb.listGrantUseByOwner(callerId, provider, { limit, offset });
  const names = usernameIndex();
  res.json(createApiSuccessResponse({
    provider,
    items: items.map((row) => ({
      granteeUserId: row.granteeUserId,
      granteeUsername: names.get(row.granteeUserId) ?? `#${row.granteeUserId}`,
      sessions: row.sessions,
      lastUsedAt: row.lastUsedAt,
    })),
    total,
    limit,
    offset,
  }));
}));

export default router;
