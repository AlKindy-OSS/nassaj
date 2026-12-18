/**
 * "Native" session predicate (B-29): a session is shown in the conversations
 * list only when it was actually started through this server — i.e. the server
 * run path recorded a participant row (`recordSpawn`) or a message-author row
 * (`recordUserMessage`) for it. Both are written exclusively on the spawn path
 * and never by an external `claude -p` invocation, so any transcript dropped
 * into the project folder by an out-of-band CLI/agent run (an "orphan" session)
 * is excluded from the list instead of being silently adopted.
 *
 * Applied as a correlated EXISTS so it never duplicates session rows and stays a
 * pure visibility filter — it does not touch ownership, deletion, or archival
 * paths, which must still see every row. The retention sweep (B-2051) uses the
 * same text to count the eligible rows the list hides, so the two cannot drift.
 */

/**
 * Returns the native-session EXISTS predicate for `sessionIdColumn`.
 *
 * @param sessionIdColumn qualified column, e.g. `sessions.session_id` or `s.session_id`
 *   — a fixed identifier written in the repository, never caller input.
 */
export function nativeSessionPredicateSql(sessionIdColumn: string): string {
  return `(
  EXISTS (SELECT 1 FROM session_participants sp WHERE sp.session_id = ${sessionIdColumn})
  OR EXISTS (SELECT 1 FROM message_authors ma WHERE ma.session_id = ${sessionIdColumn})
)`;
}
