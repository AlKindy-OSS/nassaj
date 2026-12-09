/**
 * Read-only unlock of a protected project root (ADR-244, T-2161).
 *
 *   POST   /api/projects/:projectId/protected-root/unlock   { stepUp }
 *   DELETE /api/projects/:projectId/protected-root/unlock   (lock now)
 *
 * POST order: project visible (404) → interactive auth with a device-session
 * binding, not platform mode (403 protected_root_unlock_unavailable) →
 * owner/admin (403 protected_root_admin_only) → root unlockable (409
 * protected_root_not_unlockable, with `reason`) → step-up evidence for the
 * `protected_root_browse` audience, carried as for API keys (routes/
 * api-key-step-up.js): { method: 'password' | 'passkey' | 'oidc_grant', … } →
 * strict audit row → grant. Success: 200 { expiresAt } (ISO 8601, ten minutes
 * after the step-up, never extended). No audit row, no grant.
 *
 * Step-up refusals answer { error, code, methods } with Cache-Control:
 * no-store (Retry-After on 429). Audit: protected_root_unlocked (strict),
 * protected_root_unlock_denied for real failures only (not the first
 * evidence-less call; admin/eligibility refusals at most once a minute per
 * user, project and code), protected_root_locked when DELETE ended a live grant.
 */

import express from 'express';

import { clientIp } from '../utils/client-ip.js';
import { isUnlockableProtectedRoot, findForbiddenProjectRootReason } from '../shared/secret-path-guard.js';
import { shouldAuditSecretFileDenial } from '../utils/secret-file-access.js';
import {
  StepUpError, acceptedStepUpMethods, stepUpUnavailableForAccount, verifyStepUpEvidence,
} from '../services/step-up.service.js';
import { PROTECTED_ROOT_BROWSE_AUDIENCE } from '../services/protected-root-access.js';

/** Codes that only ask for evidence; they are not failures and are not audited. */
const EVIDENCE_REQUEST_CODES = new Set(['step_up_required', 'sso_step_up_required']);

/** Evidence method for audit metadata only — never the evidence itself. */
function evidenceMethod(evidence) {
  const method = evidence && typeof evidence === 'object' ? evidence.method : undefined;
  return ['password', 'passkey', 'oidc_grant'].includes(method) ? method : 'none';
}

/** The methods list for a refusal; a lookup failure degrades to an empty list. */
function methodsFor(user) {
  try {
    return acceptedStepUpMethods(user, PROTECTED_ROOT_BROWSE_AUDIENCE);
  } catch {
    return [];
  }
}

/** Sends a coded, uncached refusal. */
function refuse(res, status, code, error, extra = {}) {
  return res.status(status).set('Cache-Control', 'no-store').json({ error, code, ...extra });
}

/**
 * Builds the router (mounted at /api/projects behind authenticateToken).
 *
 * @param {{
 *   access: ReturnType<typeof import('../services/protected-root-access.js').createProtectedRootAccess>,
 *   isProjectVisible: (projectId: string, userId: number|null) => boolean,
 *   coerceUserId: (id: unknown) => number|null,
 *   getProjectPathById: (projectId: string) => Promise<string|null>,
 *   audit: { record: Function, recordStrict: Function },
 * }} deps
 * @returns {import('express').Router}
 */
export function createProtectedRootUnlockRouter({ access, isProjectVisible, coerceUserId, getProjectPathById, audit }) {
  const router = express.Router();

  const auditContext = (req) => ({
    userId: req.user?.id ?? null, ipAddress: clientIp(req), userAgent: req.headers['user-agent'] ?? null,
  });

  /** One denied row; non-step-up refusals at most once a minute per user, project and code. */
  function recordDenied(req, projectId, code, { throttle = false } = {}) {
    if (throttle && !shouldAuditSecretFileDenial(['protected_root', req.user?.id, projectId, code].join('\0'))) return;
    audit.record('protected_root_unlock_denied', {
      ...auditContext(req),
      metadata: { projectId, code, method: evidenceMethod(req.body?.stepUp) },
    });
  }

  /** The visible project root for `req`, or null after answering 404. */
  async function visibleRootOrRespond(req, res) {
    const { projectId } = req.params;
    if (!isProjectVisible(projectId, coerceUserId(req.user?.id))) {
      res.status(404).json({ error: 'Project not found' });
      return null;
    }
    const projectRoot = await getProjectPathById(projectId);
    if (!projectRoot) {
      res.status(404).json({ error: 'Project not found' });
      return null;
    }
    return projectRoot;
  }

  /** Answers an eligibility refusal and returns true, or returns false when `req` may unlock `projectRoot`. */
  function refuseIneligible(req, res, projectId, projectRoot) {
    if (!access.grantKey(req, projectId)) {
      recordDenied(req, projectId, 'protected_root_unlock_unavailable', { throttle: true });
      refuse(res, 403, 'protected_root_unlock_unavailable', 'Unlock is not available for this sign-in');
      return true;
    }
    if (!access.isAdmin(req)) {
      recordDenied(req, projectId, 'protected_root_admin_only', { throttle: true });
      refuse(res, 403, 'protected_root_admin_only', 'Only an administrator can unlock this folder');
      return true;
    }
    if (!isUnlockableProtectedRoot(projectRoot)) {
      refuse(res, 409, 'protected_root_not_unlockable', 'This folder cannot be unlocked',
        { reason: findForbiddenProjectRootReason(projectRoot) });
      return true;
    }
    return false;
  }

  /** Verifies step-up evidence; answers the refusal and returns false when it fails. */
  async function stepUpOrRespond(req, res, projectId) {
    if (stepUpUnavailableForAccount(req.user, PROTECTED_ROOT_BROWSE_AUDIENCE)) {
      refuse(res, 403, 'step_up_unavailable_for_account', 'This account cannot confirm its identity here',
        { methods: [] });
      return false;
    }
    try {
      await verifyStepUpEvidence(req, req.user, PROTECTED_ROOT_BROWSE_AUDIENCE, req.body?.stepUp);
      return true;
    } catch (error) {
      if (!(error instanceof StepUpError)) throw error;
      if (!EVIDENCE_REQUEST_CODES.has(error.code)) recordDenied(req, projectId, error.code);
      if (error.retryAfterSeconds) res.setHeader('Retry-After', String(error.retryAfterSeconds));
      refuse(res, error.status, error.code, error.message, { methods: methodsFor(req.user) });
      return false;
    }
  }

  router.post('/:projectId/protected-root/unlock', async (req, res) => {
    const { projectId } = req.params;
    try {
      const projectRoot = await visibleRootOrRespond(req, res);
      if (!projectRoot || refuseIneligible(req, res, projectId, projectRoot)) return undefined;
      if (!(await stepUpOrRespond(req, res, projectId))) return undefined;
      const expiresAtMs = access.store.expiryFromNow();
      const expiresAt = new Date(expiresAtMs).toISOString();
      // Strict: no audit row, no grant.
      audit.recordStrict('protected_root_unlocked', {
        ...auditContext(req),
        metadata: { projectId, method: evidenceMethod(req.body?.stepUp), expiresAt },
      });
      access.store.set(access.grantKey(req, projectId), expiresAtMs);
      return res.status(200).set('Cache-Control', 'no-store').json({ expiresAt });
    } catch (error) {
      console.error('[protected-root-unlock] unlock failed', { projectId, error: error?.message });
      return refuse(res, 500, 'protected_root_unlock_failed', 'Unlock failed');
    }
  });

  router.delete('/:projectId/protected-root/unlock', async (req, res) => {
    const { projectId } = req.params;
    try {
      if (!(await visibleRootOrRespond(req, res))) return undefined;
      const key = access.grantKey(req, projectId);
      if (key && access.store.revoke(key)) {
        audit.record('protected_root_locked', { ...auditContext(req), metadata: { projectId } });
      }
      return res.status(204).set('Cache-Control', 'no-store').end();
    } catch (error) {
      console.error('[protected-root-unlock] lock failed', { projectId, error: error?.message });
      return refuse(res, 500, 'protected_root_lock_failed', 'Lock failed');
    }
  });

  return router;
}
