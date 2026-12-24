/**
 * ADR-172 seed plan, shared by scripts/project-membership-seed.mjs (the CLI
 * dry run / apply) and the ADR-233 runtime switch (project-visibility.service),
 * so the plan the owner reviews and the plan the server applies are one
 * computation (T-2123, condition m2). Pure: reads through the passed
 * better-sqlite3 handle, never opens or writes a database.
 *
 * Seed = project creator (projects.created_by) + every user who LAUNCHED a
 * session in the project (session_participants attribution = 'spawn' joined to
 * sessions.project_path). That table records SUCCESSFUL launches only.
 * Owner/admin are never seeded: they see every project in both modes.
 */

import { createHash } from 'node:crypto';
import path from 'node:path';

const ALL_PROJECTS_ROLES = new Set(['owner', 'admin']);
const SEED_SOURCE = "session_participants (attribution='spawn') JOIN sessions ON project_path";

/** Active users, projects, existing memberships and launchers (path-normalized). */
export function readSeedState(db) {
  const users = db.prepare(
    "SELECT id, username, role FROM users WHERE is_active = 1 AND status = 'active' ORDER BY id",
  ).all();
  const projects = db.prepare(
    'SELECT project_id, project_path, created_by, isArchived FROM projects ORDER BY project_path',
  ).all();
  const members = db.prepare('SELECT project_id, user_id FROM project_members').all();
  // Joined in JS on the NORMALIZED path (qa #9c): a trailing slash or `.`
  // segment in either column must not silently drop a launcher.
  const idByPath = new Map(projects.map((p) => [normalizeProjectPath(p.project_path), p.project_id]));
  const launchRows = db.prepare(`
    SELECT DISTINCT s.project_path AS project_path, sp.user_id AS user_id
    FROM session_participants sp
    JOIN sessions s ON s.session_id = sp.session_id
    WHERE sp.attribution = 'spawn' AND s.project_path IS NOT NULL
  `).all();
  const launchers = launchRows
    .map((row) => ({ project_id: idByPath.get(normalizeProjectPath(row.project_path)), user_id: row.user_id }))
    .filter((row) => row.project_id !== undefined);
  return { users, projects, members, launchers };
}

/** Same rules as server/shared/utils.ts normalizeProjectPath (POSIX hosts). */
export function normalizeProjectPath(input) {
  const trimmed = typeof input === 'string' ? input.trim() : '';
  if (!trimmed) return '';
  const normalized = path.posix.normalize(trimmed);
  return normalized === '/' ? normalized : normalized.replace(/\/+$/, '');
}

/** Stable hash of everything the plan decides (generatedAt excluded). */
export function hashSeedPlan(plan) {
  const { generatedAt: _ignored, planHash: _self, ...decided } = plan;
  return createHash('sha256').update(JSON.stringify(decided)).digest('hex');
}

function groupByProject(rows) {
  const map = new Map();
  for (const row of rows) {
    if (!map.has(row.project_id)) map.set(row.project_id, new Set());
    map.get(row.project_id).add(row.user_id);
  }
  return map;
}

function describeUsers(ids, usersById) {
  return [...ids].sort((a, b) => a - b).map((id) => ({ id, username: usersById.get(id)?.username ?? null }));
}

/**
 * Pure plan: for every project, who is seeded and how access changes when
 * PROJECT_MEMBERSHIP_ENFORCE is turned on after seeding.
 *  - today (ADR-089): every active user can READ every project; WRITE =
 *    creator | member | spawn participant.
 *  - enforced: owner/admin | creator | member (existing + seeded).
 */
export function computeSeedPlan(db) {
  const { users, projects, members, launchers } = readSeedState(db);
  const usersById = new Map(users.map((u) => [u.id, u]));
  const activeIds = new Set(usersById.keys());
  const membersByProject = groupByProject(members);
  const launchersByProject = groupByProject(launchers);

  const perProject = projects.map((project) => {
    const existing = membersByProject.get(project.project_id) ?? new Set();
    const launched = launchersByProject.get(project.project_id) ?? new Set();
    // ADR-233 (T-2123): owner/admin see every project already; seeding them adds nothing.
    const seedable = (id) => activeIds.has(id) && !ALL_PROJECTS_ROLES.has(usersById.get(id)?.role);
    const seed = new Set([...launched].filter(seedable));
    if (Number.isInteger(project.created_by) && seedable(project.created_by)) seed.add(project.created_by);
    const toInsert = [...seed].filter((id) => !existing.has(id));

    const enforced = new Set();
    const currentWrite = new Set();
    for (const user of users) {
      const isCreator = project.created_by === user.id;
      const isMember = existing.has(user.id) || seed.has(user.id);
      if (ALL_PROJECTS_ROLES.has(user.role) || isCreator || isMember) enforced.add(user.id);
      // ADR-282: having started a chat grants no write.
      if (isCreator || existing.has(user.id)) currentWrite.add(user.id);
    }
    const loseRead = [...activeIds].filter((id) => !enforced.has(id));
    const gainWrite = [...enforced].filter((id) => !currentWrite.has(id));
    const loseWrite = [...currentWrite].filter((id) => !enforced.has(id));

    return {
      projectId: project.project_id,
      projectPath: project.project_path,
      archived: project.isArchived === 1,
      createdBy: project.created_by ?? null,
      seedInserts: describeUsers(toInsert, usersById),
      accessAfterEnforce: describeUsers(enforced, usersById),
      loseReadAccess: describeUsers(loseRead, usersById),
      gainWriteAccess: describeUsers(gainWrite, usersById),
      loseWriteAccess: describeUsers(loseWrite, usersById),
    };
  });

  const count = (key) => perProject.reduce((sum, p) => sum + p[key].length, 0);
  const plan = {
    generatedAt: new Date().toISOString(),
    seedSource: SEED_SOURCE,
    seedSourceCaveat: 'session_participants records SUCCESSFUL launches only; failed launches and '
      + 'sessions predating participant tracking are not seeded.',
    activeUsers: users.length,
    projects: perProject.length,
    totals: {
      seedInserts: count('seedInserts'),
      loseReadAccess: count('loseReadAccess'),
      gainWriteAccess: count('gainWriteAccess'),
      loseWriteAccess: count('loseWriteAccess'),
      projectsWithoutCreator: perProject.filter((p) => p.createdBy === null).length,
    },
    perProject,
  };
  return { ...plan, planHash: hashSeedPlan(plan) };
}

/**
 * The (project, user) pairs the ADR-233 runtime switch seeds: plan seeds that
 * are not the project's creator (a creator already has access through
 * created_by). Owner/admin are already excluded by computeSeedPlan.
 * @returns {Array<{ projectId: string, userId: number }>}
 */
export function launcherSeedPairs(plan) {
  return plan.perProject.flatMap((project) => project.seedInserts
    .filter((user) => user.id !== project.createdBy)
    .map((user) => ({ projectId: project.projectId, userId: user.id })));
}
