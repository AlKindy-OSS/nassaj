/**
 * One-time upgrade record of ADR-282 (T-2278).
 *
 * Before it, starting one chat in a project let its author keep writing there. Now only the
 * creator and added people write. Nobody is added automatically: that would make members of the
 * very people the rule is meant to stop, and could bring back someone who was removed. This step
 * writes down, once, who had started chats in a project without being added, and a platform owner
 * sees them where the project's members are managed and adds whoever should stay.
 *
 * The record, its marker (one app_config row) and the strict audit entry commit together or not at
 * all, so a failed boot repeats the step and a finished one never runs again. A rollback needs
 * nothing: the older version ignores the row.
 */

import {
  getConnection,
  isAddedToProject,
  recordStrictAuditOnConnection,
  userDb,
} from '@/modules/database/index.js';

import { computeSeedPlan, launcherSeedPairs } from '../../../../shared/project-membership-seed-plan.js';

/** app_config key of the record; the prefix is reserved (app-config-reserved.ts). */
export const LAUNCHER_RECORD_KEY = 'project_visibility.launcher_record_v1';

type Pair = { projectId: string; userId: number };
/** `removedEarlier`: the audit log shows this person was once removed from the project. */
type RecordedPair = Pair & { removedEarlier: boolean };

/** Someone who had started chats in the project before ADR-282 and is still not added. */
export type UnaddedLauncher = {
  userId: number;
  displayName: string;
  avatar: string | null;
  removedEarlier: boolean;
};

const pairKey = (pair: Pair): string => `${pair.projectId}\u0000${pair.userId}`;

/** Every (project, person) pair with a recorded removal. */
function readRemovedPairs(db: ReturnType<typeof getConnection>): Set<string> {
  const rows = db.prepare(`
    SELECT DISTINCT json_extract(metadata, '$.projectId') AS projectId,
      json_extract(metadata, '$.targetUserId') AS userId
    FROM audit_log WHERE action = 'project.member.remove' AND json_valid(metadata)
  `).all() as Pair[];
  return new Set(rows.map(pairKey));
}

function readRecord(): RecordedPair[] | null {
  const row = getConnection().prepare('SELECT value FROM app_config WHERE key = ?')
    .get(LAUNCHER_RECORD_KEY) as { value: string } | undefined;
  return row ? (JSON.parse(row.value) as { people: RecordedPair[] }).people : null;
}

/** Writes the record if this database has none. Throws on failure with nothing written. */
export function recordUnaddedLaunchers(): { ran: boolean; people: RecordedPair[] } {
  const db = getConnection();
  return db.transaction(() => {
    const existing = readRecord();
    if (existing) return { ran: false, people: existing };
    const removed = readRemovedPairs(db);
    // The seed plan already leaves out creators, members, platform owners/admins and disabled accounts.
    const people = (launcherSeedPairs(computeSeedPlan(db)) as Pair[])
      .filter((pair) => !isAddedToProject(pair.projectId, pair.userId))
      .map((pair) => ({ ...pair, removedEarlier: removed.has(pairKey(pair)) }));
    db.prepare('INSERT INTO app_config (key, value) VALUES (?, ?)')
      .run(LAUNCHER_RECORD_KEY, JSON.stringify({ people }));
    recordStrictAuditOnConnection(db, 'project_unadded_launchers_recorded', { userId: null, metadata: { people } });
    return { ran: true, people };
  }).immediate();
}

/** The recorded people of one project who are active and still not added to it. */
export function listUnaddedLaunchers(projectId: string): UnaddedLauncher[] {
  return (readRecord() ?? [])
    .filter((pair) => pair.projectId === projectId && !isAddedToProject(projectId, pair.userId))
    .flatMap((pair) => {
      const user = userDb.getUserById(pair.userId);
      return user
        ? [{ userId: pair.userId, displayName: user.username, avatar: user.avatar_url ?? null, removedEarlier: pair.removedEarlier }]
        : [];
    });
}
