/** Latest observed result per member for Settings and per conversation for the badge.
 * Unknown after restart or eviction. No prompts, tool output or credentials are stored. */
const results = new Map();
const limit = 4096;

function remember(key, value) {
  results.delete(key);
  results.set(key, value);
  if (results.size > limit) results.delete(results.keys().next().value);
}

/** Record the final transport's check, including a fallback to an unprotected transport. */
export function recordCodexRedaction(userId, sessionId, protectedRun) {
  if (!/^[1-9]\d*$/.test(String(userId))) return;
  const protectedNow = protectedRun === true;
  remember(String(userId), protectedNow);
  if (sessionId) remember(`${userId}:${sessionId}`, protectedNow);
}

/** No result for another session or member can raise this run's coverage. */
export function codexRedactionChecked(userId, sessionId) {
  if (!/^[1-9]\d*$/.test(String(userId))) return false;
  return results.get(sessionId ? `${userId}:${sessionId}` : String(userId)) === true;
}
