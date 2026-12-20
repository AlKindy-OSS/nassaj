import express from 'express';

export const GLOBAL_BODY_LIMIT = '1mb';

export function isPayloadTooLargeError(error) {
  return error?.status === 413 || error?.type === 'entity.too.large';
}

/** True for body-parser's own client-safe failures (malformed JSON, bad charset, ...). */
export function isBodyParseClientError(error) {
  return error?.expose === true && typeof error.type === 'string'
    && Number.isInteger(error.status) && error.status >= 400 && error.status < 500;
}

/**
 * The public answer for a body-parser failure, or null for any other error:
 * 413 PAYLOAD_TOO_LARGE for an oversized body; otherwise body-parser's own
 * status (400 malformed, 415 unsupported charset/encoding) with
 * INVALID_REQUEST_BODY (previously a 500 INTERNAL_ERROR).
 */
export function bodyParserErrorResponse(error) {
  const answer = (status, code, message) => ({
    status, body: { success: false, error: { code, message } },
  });
  if (isPayloadTooLargeError(error)) {
    return answer(413, 'PAYLOAD_TOO_LARGE', 'Request body is too large');
  }
  if (isBodyParseClientError(error)) {
    return answer(error.status, 'INVALID_REQUEST_BODY', 'Request body could not be parsed');
  }
  return null;
}

/** Returns parser instances for direct security testing without booting the server. */
export function createGlobalBodyParsers() {
  return [
    express.json({
      limit: GLOBAL_BODY_LIMIT,
      type: (req) => {
        const contentType = req.headers['content-type'] || '';
        if (contentType.includes('multipart/form-data')) {
          return false;
        }
        return contentType.includes('json');
      },
    }),
    express.urlencoded({ limit: GLOBAL_BODY_LIMIT, extended: true }),
  ];
}

const [jsonParser, urlencodedParser] = createGlobalBodyParsers();

function runBodyParsers(req, res, next) {
  jsonParser(req, res, (error) => (error ? next(error) : urlencodedParser(req, res, next)));
}

/**
 * T-2200: the bounded JSON/urlencoded parsers, run only once a credential has
 * been verified. Called by authenticateToken, authenticatePasswordChange, the
 * device-wallet check and the /api/agent API-key check on success, so an
 * unauthenticated request is refused before its body is read. Idempotent: a
 * second call on the same request is a no-op.
 */
export function parseAuthenticatedBody(req, res, next) {
  runBodyParsers(req, res, next);
}

/**
 * Wraps a credential check so the body is parsed only after it passed. An
 * error the check hands to `next` is forwarded untouched: no parse, no route.
 */
export function parseBodyAfterCredential(verify) {
  return (req, res, next) => verify(req, res, (error) => (
    error ? next(error) : parseAuthenticatedBody(req, res, next)));
}

/**
 * T-2200: the same parsers for the reviewed routes that need a body before
 * any credential exists (password login, invite accept, passkey login verify,
 * OIDC code exchange). Every use is pinned by body-after-auth.acceptance.test.ts;
 * adding one is a security review item, not a convenience.
 */
export function parsePublicBody(req, res, next) {
  runBodyParsers(req, res, next);
}
