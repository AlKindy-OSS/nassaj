/**
 * ADR-239 §1 (M7, N3): the `@` suggestion list of the main composer. Drawn only
 * from the session's participants and its project's creator and members (the
 * caller excluded, active accounts only), whatever the visibility mode; each
 * suggestion must still pass the read gate. Nobody beyond that set is listed:
 * a name typed by hand is resolved on the server at send time instead.
 */
import { getConnection, projectsDb } from '@/modules/database/index.js';

import { canUseSession } from './access.js';

export type MentionablePerson = { userId: number; username: string };

export const MAX_MENTIONABLE = 8;
/** Candidates read before the per-account read gate trims them to MAX_MENTIONABLE. */
const CANDIDATE_SCAN = 50;
const ACTIVE = `u.is_active = 1 AND u.status = 'active'`;
const NAME_MATCH = `instr(lower(u.username), lower(?)) > 0`;

/** Project members and creator of the project with `projectId` (SQL fragment; binds: project id twice). */
const PROJECT_PEOPLE = `SELECT pm.user_id FROM project_members pm WHERE pm.project_id = ?
  UNION SELECT p.created_by FROM projects p WHERE p.project_id = ? AND p.created_by IS NOT NULL`;

function candidates(sql: string, params: unknown[]): MentionablePerson[] {
  return getConnection().prepare(`SELECT u.id userId, u.username FROM users u
    WHERE ${ACTIVE} AND u.id <> ? AND u.id IN (${sql}) AND ${NAME_MATCH}
    ORDER BY lower(u.username), u.id LIMIT ${CANDIDATE_SCAN}`).all(...params) as MentionablePerson[];
}

const projectIdOfSession = (sessionId: string): string | null => (getConnection().prepare(`SELECT p.project_id id
  FROM sessions s JOIN projects p ON p.project_path = s.project_path WHERE s.session_id = ?`)
  .get(sessionId) as { id: string } | undefined)?.id ?? null;

/** People of a session matching `query`, or null when the caller cannot read the session. */
export function mentionableForSession(sessionId: string, caller: number, query: string): MentionablePerson[] | null {
  if (!canUseSession(sessionId, caller, 'read')) return null;
  const projectId = projectIdOfSession(sessionId) ?? '';
  const people = candidates(`SELECT sp.user_id FROM session_participants sp WHERE sp.session_id = ? UNION ${PROJECT_PEOPLE}`,
    [caller, sessionId, projectId, projectId, query]);
  return people.filter(person => canUseSession(sessionId, person.userId, 'read')).slice(0, MAX_MENTIONABLE);
}

/** People of a project (a conversation not created yet), or null when the caller cannot read it. */
export function mentionableForProject(projectId: string, caller: number, query: string): MentionablePerson[] | null {
  if (!projectsDb.isProjectVisibleToUser(projectId, caller)) return null;
  const people = candidates(PROJECT_PEOPLE, [caller, projectId, projectId, query]);
  return people.filter(person => projectsDb.isProjectVisibleToUser(projectId, person.userId)).slice(0, MAX_MENTIONABLE);
}
