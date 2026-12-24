import {
  canAccessProject,
  findOwningProject,
  isProjectMembershipEnforced,
  messageAuthorsDb,
  participantsDb,
  projectMembersDb,
  projectsDb,
  sessionsDb,
  userDb,
} from '@/modules/database/index.js';
// eslint-disable-next-line boundaries/dependencies -- a leaf; the projects barrel would import this file back.
import { canWriteChat } from '@/modules/projects/services/project-path-write.service.js';

/**
 * Session authorization predicate (B-IDOR-SESSION), split out of
 * sessions.service so the transcript reader (ADR-201) can authorise without
 * importing the history service. Behaviour is unchanged; sessions.service
 * re-exports both names.
 */

/**
 * Session authorization mode (B-IDOR-SESSION).
 *
 *   'read'  — may LOOK at the session (history, participants, archive listing).
 *   'write' — may MUTATE or DESTROY it (delete, archive, restore, rename, pin a
 *             model onto it).
 *
 * The two are deliberately NOT the same predicate: every project defaults to
 * `visibility = 'public'`, and a public project is READABLE by any authenticated
 * user by design (B-PRIV). Gating a mutation on the read predicate therefore let
 * ANY authenticated user delete another user's conversation (and its transcript
 * file on disk) by sessionId alone. This mirrors the project-level split already
 * made in B-138: isProjectVisibleToUser (read) vs isProjectWritableByUser (write).
 */
export type SessionAccessMode = 'read' | 'write' | 'restamp';

/**
 * `'restamp'` is a THIRD, strictly narrower mandate — participants only, with no
 * project-level arm at all (ADR-099, qa-critic حرج 3).
 *
 * Re-stamping a session's engine is not a bigger write; it is a different kind of
 * act. `'write'` grants project writers the right to change how a conversation
 * runs. Re-stamping changes WHERE ITS TEXT GOES: flipping a vendor-pinned session
 * to official Anthropic replays the entire history — every word the other member
 * wrote — to a different company, on a different account. Three concrete abuses a
 * project-writer arm would have permitted:
 *
 *   • export another member's conversation without their consent (the export
 *     acknowledgement would be shown to the switcher, not to the data's owner);
 *   • disable a colleague's session remotely by pinning an engine they hold no
 *     key for (every later turn throws ENGINE_PROVIDER_UNAVAILABLE);
 *   • spend the ORG key on their turns (apply-claude-engine-provider-env falls
 *     back to the operator-wide slot when the member has no key of their own).
 *
 * ADR-173 (H1, qa-critic condition 3): under shared writing every author is a
 * participant, so participation can no longer stand for that consent. The mode
 * is now independent of attribution: the session's strict spawn owner (its
 * creator) or the owner of its project, each also holding 'write'. No other
 * project arm, and no author, provenance or shared_write row, ever qualifies.
 */

/**
 * The single session authorization predicate every session route flows through.
 *
 * READ is granted to a participant of THAT session or to whoever can see its
 * project. WRITE follows the project's write rule alone (ADR-282): having
 * started or joined the chat grants reading only, except for a chat outside
 * every registered project, which only the person who started it may write.
 * Both resolve through the SAME predicates the sidebar list and the file-write
 * layer use, so the content, list and mutation gates cannot silently diverge.
 *
 * Fail-closed by construction: a null / non-integer requester (anonymous or
 * unresolved identity) is refused before any branch and never widens access.
 */
export function isSessionAccessibleByUser(
  sessionId: string,
  projectPath: string | null | undefined,
  requesterUserId: number | null,
  mode: SessionAccessMode,
): boolean {
  if (requesterUserId === null || !Number.isInteger(requesterUserId)) {
    return false;
  }
  // Decided before every other branch so no participation arm can reach it.
  if (mode === 'restamp') {
    return canRestampSession(sessionId, projectPath, requesterUserId);
  }
  if (mode === 'write' && !isProjectMembershipEnforced()) {
    return canWriteChat(sessionId, projectPath, requesterUserId, 'write');
  }

  let participant = false;
  try {
    participant = participantsDb.isParticipant(sessionId, requesterUserId);
  } catch {
    return false;
  }
  if (participant) {
    // ADR-172 (qa م3): under enforcement a participant who lost access to the
    // session's (registered) project no longer reads or restamps through it.
    if (!isProjectMembershipEnforced()) {
      return true;
    }
    const owner = findOwningProject(projectPath ?? '');
    if (owner === null) {
      return mode === 'read' || participantsDb.hasSpawnConsent(sessionId, requesterUserId);
    }
    return canAccessProject(owner.project_id, requesterUserId);
  }

  const enforcedOwner = isProjectMembershipEnforced() ? findOwningProject(projectPath ?? '') : null;
  if (isProjectMembershipEnforced() && enforcedOwner === null) {
    try {
      return mode === 'read' && messageAuthorsDb.isAuthor(sessionId, requesterUserId);
    } catch {
      return false;
    }
  }

  return mode === 'read'
    ? projectsDb.isProjectPathVisibleToUser(projectPath ?? null, requesterUserId)
    : enforcedOwner !== null && projectsDb.isProjectWritableByUser(enforcedOwner.project_id, requesterUserId);
}

/** Platform roles that may permanently delete any session they can write (B-1647). */
const DESTROY_ELEVATED_APP_ROLES: ReadonlySet<string> = new Set(['owner', 'admin']);

/** Exact project row first, then the nested-path owner (ADR-172 resolution). */
function resolveSessionProject(projectPath: string | null | undefined) {
  if (typeof projectPath !== 'string' || projectPath.trim().length === 0) return null;
  const exact = projectsDb.getProjectPath(projectPath);
  if (exact) return exact;
  const owning = findOwningProject(projectPath);
  return owning ? projectsDb.getProjectById(owning.project_id) : null;
}

/** Project creator or explicit 'owner' member — the same rule as canManageProject. */
export function isSessionProjectOwner(projectPath: string | null | undefined, userId: number): boolean {
  const project = resolveSessionProject(projectPath);
  if (!project) return false;
  if (project.created_by === userId) return true;
  return projectMembersDb.getRole(project.project_id, userId) === 'owner';
}

/**
 * ADR-173 (review, Low): whether `userId` owns the project the SESSION itself is
 * recorded in — never a client-named path. Unknown session = false. Never throws.
 */
export function isSessionOwnProjectOwner(sessionId: string, userId: number): boolean {
  try {
    const projectPath = sessionId ? sessionsDb.getSessionById(sessionId)?.project_path : null;
    return Boolean(projectPath) && isSessionProjectOwner(projectPath, userId);
  } catch {
    return false;
  }
}

/** Active user whose platform role is owner/admin; read from the DB, never the request. */
function hasElevatedAppRole(userId: number): boolean {
  const user = userDb.getUserById(userId);
  return user !== undefined && DESTROY_ELEVATED_APP_ROLES.has(user.role);
}

/**
 * ADR-173 (owner decision 2): may `userId` stop any turn of `sessionId`, stuck or not?
 * The project owner or a platform owner/admin, each holding 'write'. The turn's starter
 * is decided by the run itself; any other shared writer may stop only a stuck turn.
 */
export function isSessionTurnStopPrivileged(sessionId: string, userId: number | null): boolean {
  if (!sessionId || userId === null || !Number.isInteger(userId)) return false;
  try {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) return false;
    const projectPath = session.project_path ?? null;
    return isSessionAccessibleByUser(sessionId, projectPath, userId, 'write')
      && (isSessionProjectOwner(projectPath, userId) || hasElevatedAppRole(userId));
  } catch {
    return false;
  }
}

/** The restamp mandate (see SessionAccessMode): strict spawn owner or project owner, with 'write'. */
function canRestampSession(
  sessionId: string,
  projectPath: string | null | undefined,
  requesterUserId: number,
): boolean {
  try {
    const mandated = participantsDb.resolveStrictSpawnOwnerUserId(sessionId) === requesterUserId
      || isSessionProjectOwner(projectPath, requesterUserId);
    return mandated && isSessionAccessibleByUser(sessionId, projectPath, requesterUserId, 'write');
  } catch {
    return false;
  }
}

/**
 * Permanent-delete mandate for a session (B-1647, owner decision 2026-10-16).
 *
 * Archive stays on the ordinary 'write' mandate. Destroying the row and its
 * transcript is narrower: the caller must hold 'write' AND be one of
 *   - the session's strict spawn owner (its creator; never provenance/authorship),
 *   - the owner of the session's project (creator or 'owner' member), or
 *   - a platform owner/admin.
 * Under ADR-173 shared writing any author is a participant, so 'write' alone
 * would let one message's author erase the creator's conversation from disk.
 * The 'write' conjunct keeps project privacy absolute for the elevated arms.
 */
export function canPermanentlyDeleteSession(
  sessionId: string,
  projectPath: string | null | undefined,
  requesterUserId: number | null,
): boolean {
  if (requesterUserId === null || !Number.isInteger(requesterUserId)) return false;
  if (!isSessionAccessibleByUser(sessionId, projectPath, requesterUserId, 'write')) return false;
  try {
    return participantsDb.resolveStrictSpawnOwnerUserId(sessionId) === requesterUserId
      || isSessionProjectOwner(projectPath, requesterUserId)
      || hasElevatedAppRole(requesterUserId);
  } catch {
    return false;
  }
}
