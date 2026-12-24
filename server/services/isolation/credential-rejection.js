/**
 * credential-rejection — a provider that refuses the account a turn runs on (a wrong, revoked or
 * expired key) is told the same way for every harness: the code `credential_rejected`, the
 * provider's own words as `reason` and, from the turn's writer, the name of the account (T-2260).
 *
 * The harness decides, where it still has the provider's status or typed error. Only the harnesses
 * that report plain text are read by words, and then a message must BE the provider's refusal, from
 * its first word: an MCP server, a tool or the model saying "401 Unauthorized" is something else.
 * With NASSAJ_MULTI_CREDENTIALS off nothing is recognised and every error stays as it was.
 */
// eslint-disable-next-line boundaries/no-unknown -- a leaf of pure patterns under server/services.
import { redactForDisplay } from '../secret-patterns.js';

import { credentialRef, credentialRefField } from './credential-ref.js';
import { multiCredentialsEnabled } from './multi-credentials-flag.js';
import { noteSessionRefusal } from './session-refusals.js';

export const CREDENTIAL_REJECTED = 'credential_rejected';

const REJECTED_TEXT = 'The provider refused this account. Check its key or link it again.';
const MAX_REASON_LENGTH = 1000;
/**
 * Any long run of letters and digits, a request id aside. A refusal may repeat the key it refused,
 * and a vendor's key shape (GLM's `<hex>.<secret>`) is not always one the shared patterns know.
 */
const KEY_LIKE = /(?<![\w.-])(?!req_)(?=[\w.-]*\d)(?=[\w.-]*[a-z])[\w.-]{20,}/gi;

/** How the refusal of a harness that reports text alone begins. */
const REFUSAL_WORDS = Object.freeze({
  codex: /^unexpected status 401\b|^exceeded retry limit, last status: 401\b|^Your access token could not be refreshed\b/,
  agy: /^(?:Error: |agy )?authentication required(?:\. Run '| for this account\.)/i,
  dsh: /^(?:Internal error: )?(?:(?:HTTP )?401:? )?Authentication Fails\b/,
});

/**
 * The fields of the error frame of a turn whose provider refused its account, or null while the
 * feature is off.
 * @param {string|null|undefined} words the provider's sentence; none when the harness gave only a code
 * @returns {{ code: string, content: string, reason?: string }|null}
 */
export function providerRefusal(words) {
  if (!multiCredentialsEnabled()) return null;
  const reason = words ? { reason: redactForDisplay(String(words)).replace(KEY_LIKE, '[masked:key]').slice(0, MAX_REASON_LENGTH) } : {};
  return { code: CREDENTIAL_REJECTED, content: REJECTED_TEXT, ...reason };
}

/**
 * The same for a harness that reports text alone, or null when the text is not its provider's refusal.
 * @param {'codex'|'agy'|'dsh'} harness
 * @param {unknown} words
 */
export function refusedByWords(harness, words) {
  return typeof words === 'string' && REFUSAL_WORDS[harness].test(words) ? providerRefusal(words) : null;
}

/**
 * True when Codex says it tries again after its account was refused. Not the end of the turn: a
 * login may be renewed between two tries, and the last try reports the refusal itself.
 * @param {unknown} words
 */
export function isRefusedCodexRetry(words) {
  return multiCredentialsEnabled() && typeof words === 'string'
    && /^Reconnecting\.\.\. \d+\/\d+ \(unexpected status 401\b/.test(words);
}

/**
 * The refusal in an OpenCode error event: the status or the typed error of its model provider.
 * Generation 1 nests both under `data`; generation 2 says `provider.auth`.
 * @param {unknown} event one event of `opencode run --format json`
 */
export function refusedByOpenCodeEvent(event) {
  const error = /** @type {any} */ (event)?.error;
  if (!error || typeof error !== 'object') return null;
  const data = error.data && typeof error.data === 'object' ? error.data : error;
  const refused = (data.statusCode ?? data.status) === 401 || error.type === 'provider.auth' || error.name === 'ProviderAuthError';
  return refused ? providerRefusal(data.message) : null;
}

/**
 * `{ credential }` for a refused account's error frame: which one it was; null for any other frame.
 * The refusal is remembered for the member's next page load.
 * @param {unknown} frame
 * @param {{ credentialId: string|undefined, viewerId: number, sessionId: string|null }} turn
 */
export function rejectedCredentialField(frame, { credentialId, viewerId, sessionId }) {
  const { kind, code, reason } = /** @type {any} */ (frame ?? {});
  if (kind !== 'error' || code !== CREDENTIAL_REJECTED || !credentialId) return null;
  if (sessionId) noteSessionRefusal(sessionId, viewerId, { credentialId, reason });
  return credentialRefField('credential', credentialId, viewerId);
}

/** The error a run ends with when its key was refused, with the provider's sentence if there is one. */
export function credentialRejectedError(words) {
  return Object.assign(new Error(words ?? ''), { code: CREDENTIAL_REJECTED });
}

/**
 * True when Claude Code says it will retry a request whose API key was refused (measured on 2.1.355:
 * ten retries, about three minutes). A key does not get better by waiting; a login may, since the
 * CLI renews its token between two tries, so a subscription turn is left alone.
 * @param {unknown} message one streamed SDK message
 * @param {import('./credential-choice.js').CredentialHandle|null} credential the turn's credential
 */
export function isRefusedKeyRetry(message, credential) {
  const { type, subtype, error } = /** @type {any} */ (message ?? {});
  if (type !== 'system' || subtype !== 'api_retry' || error !== 'authentication_failed' || !credential) return false;
  return credentialRef(credential.credentialId, credential.actorId)?.kind === 'api_key';
}

/** Anthropic's sentence in a message that reports a refused account; a retry notice has none. */
export function claudeRefusalWords(message) {
  const { message: body, result } = /** @type {any} */ (message ?? {});
  const text = Array.isArray(body?.content) ? body.content.find((block) => block?.type === 'text')?.text : result;
  return typeof text === 'string' && text ? text : null;
}
