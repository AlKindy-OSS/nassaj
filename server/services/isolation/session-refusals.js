/**
 * session-refusals — the last turn of a chat, per member, whose provider refused its account
 * (T-2260), so that a page loaded later can say so again. Kept in memory: the next turn or a change
 * of the chat's account ends it, and so does a restart of the server. Never a key: the reason is
 * masked before it gets here (credential-rejection.js).
 *
 * @typedef {Readonly<{ credentialId: string, reason?: string }>} SessionRefusal
 */

/** Beyond this the oldest refusal is forgotten; a page then shows the chat without its notice. */
const MAX_REFUSALS = 1000;

/** @type {Map<string, SessionRefusal>} */
const refusals = new Map();

const keyOf = (sessionId, userId) => `${Number(userId)}:${sessionId}`;

/** @param {string} sessionId @param {unknown} userId @param {SessionRefusal} refusal */
export function noteSessionRefusal(sessionId, userId, { credentialId, reason }) {
  const key = keyOf(sessionId, userId);
  refusals.delete(key);
  refusals.set(key, Object.freeze({ credentialId, ...(reason ? { reason } : {}) }));
  if (refusals.size > MAX_REFUSALS) refusals.delete(refusals.keys().next().value);
}

/** @param {string} sessionId @param {unknown} userId */
export function clearSessionRefusal(sessionId, userId) {
  refusals.delete(keyOf(sessionId, userId));
}

/** Follows a chat that gets its lasting id after the turn (agy). */
export function moveSessionRefusal(fromSessionId, toSessionId, userId) {
  const refusal = sessionRefusal(fromSessionId, userId);
  if (!refusal) return;
  clearSessionRefusal(fromSessionId, userId);
  noteSessionRefusal(toSessionId, userId, refusal);
}

/** @param {string} sessionId @param {unknown} userId @returns {SessionRefusal|null} */
export function sessionRefusal(sessionId, userId) {
  return refusals.get(keyOf(sessionId, userId)) ?? null;
}
