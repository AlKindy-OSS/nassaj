/**
 * Step-up gate for granting API-key authority (ADR-240 D6, T-2144).
 *
 * Creating an API key and re-enabling a disabled one each need fresh step-up
 * evidence for the `api_key_mint` audience, so a stolen bearer token alone can
 * never mint a durable credential. Disable and delete never pass through here.
 *
 * Request: the evidence travels in the JSON body as `stepUp`, exactly as for
 * passkey enrolment (routes/webauthn.js) and SSO configuration:
 *   { "stepUp": { "method": "password", "password": "…" } }
 *   { "stepUp": { "method": "passkey", "response": <assertion for a
 *       POST /api/webauthn/step-up/options { audience: 'api_key_mint' } challenge> } }
 *   { "stepUp": { "method": "oidc_grant", "grant": "<one-time grant from
 *       POST /api/auth/oidc/step-up/start { audience: 'api_key_mint' }>" } }
 *
 * Refusal: `{ error, code, methods }`, `Cache-Control: no-store`, `Retry-After`
 * on 429. `methods` lists what this user can present for api_key_mint right
 * now (['password'], ['password', 'passkey'], ['passkey'] or ['oidc_grant']).
 * An account with nothing to present (an SSO-only account while SSO is not
 * enforced) gets 403 step_up_unavailable_for_account with methods [] before
 * any evidence is read.
 *
 * Audit: real failures only. The first request without evidence
 * (step_up_required / sso_step_up_required) is the normal way the client
 * learns which dialog to show and is not recorded.
 */

import { auditLogDb } from '../modules/database/index.js';
import { clientIp } from '../utils/client-ip.js';
import {
  StepUpError, acceptedStepUpMethods, stepUpUnavailableForAccount, verifyStepUpEvidence,
} from '../services/step-up.service.js';

export const API_KEY_MINT_AUDIENCE = 'api_key_mint';

/** Refusal code for an account that has no step-up evidence it could present. */
export const STEP_UP_UNAVAILABLE_FOR_ACCOUNT = 'step_up_unavailable_for_account';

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
    return acceptedStepUpMethods(user, API_KEY_MINT_AUDIENCE);
  } catch {
    return [];
  }
}

/** Records a failed create or re-enable (bounded upstream by the grant limiter). */
function recordDenied(req, action, error) {
  if (EVIDENCE_REQUEST_CODES.has(error.code)) return;
  auditLogDb.record('api_key_step_up_denied', {
    userId: req.user.id,
    metadata: { action, method: evidenceMethod(req.body?.stepUp), code: error.code },
    ipAddress: clientIp(req),
    userAgent: req.headers['user-agent'] ?? null,
  });
}

/** Answers a step-up refusal: coded, no-store, Retry-After on 429, with methods. */
function sendStepUpRefusal(req, res, error) {
  if (error.retryAfterSeconds) res.setHeader('Retry-After', String(error.retryAfterSeconds));
  return res.status(error.status).set('Cache-Control', 'no-store')
    .json({ error: error.message, code: error.code, methods: methodsFor(req.user) });
}

/**
 * Express middleware factory: verifies `req.body.stepUp` for api_key_mint and
 * calls next() on success. Evidence is consumed here (a passkey challenge and
 * an oidc_grant are single use), so callers validate cheap input first.
 *
 * @param {'create' | 're_enable'} action audit label
 * @returns {import('express').RequestHandler}
 */
export function requireApiKeyMintStepUp(action) {
  return async (req, res, next) => {
    try {
      if (stepUpUnavailableForAccount(req.user, API_KEY_MINT_AUDIENCE)) {
        return res.status(403).set('Cache-Control', 'no-store').json({
          error: 'This account cannot confirm its identity here',
          code: STEP_UP_UNAVAILABLE_FOR_ACCOUNT,
          methods: [],
        });
      }
      await verifyStepUpEvidence(req, req.user, API_KEY_MINT_AUDIENCE, req.body?.stepUp);
    } catch (error) {
      if (!(error instanceof StepUpError)) {
        console.error('API key step-up error:', error?.message);
        return res.status(500).json({ error: 'Verification failed', code: 'step_up_unavailable' });
      }
      recordDenied(req, action, error);
      return sendStepUpRefusal(req, res, error);
    }
    return next();
  };
}
