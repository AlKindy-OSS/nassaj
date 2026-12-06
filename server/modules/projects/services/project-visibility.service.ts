/**
 * Project visibility mode (ADR-233, T-2123): the platform owner switches at
 * runtime between 'all' (ADR-089: every member sees every project) and
 * 'members' (ADR-172: members see the projects they were added to; owner/admin
 * always see all).
 *
 * Precedence: a non-empty PROJECT_MEMBERSHIP_ENFORCE governs as before and
 * locks the setting; else the persisted `project_visibility.mode`; else 'all'.
 * An unreadable or invalid stored value fails CLOSED to 'members' with source
 * 'fallback' until the owner saves the setting again.
 *
 * Change order (condition m1): ONE transaction holds the mode write, optional
 * launcher seeding and the strict audit; after commit the in-memory mode is
 * updated FIRST, then the unified project-access-lost event runs the live
 * sweep, then a non-strict audit records what the sweep actually closed.
 */

import { createHash } from 'node:crypto';

import {
  auditLogDb,
  canAccessProject,
  getConnection,
  listActiveShares,
  listLiveClientDocumentShares,
  notifySessionSharesRevoked,
  revokeDocumentSharesByIds,
  revokeSharesByIds,
  invalidateProjectFormsCache,
  isProjectVisibilityMode,
  projectVisibilityModeDb,
  readProjectMembershipEnvOverride,
  recordStrictAuditOnConnection,
  setProjectVisibilityRuntimeMode,
} from '@/modules/database/index.js';
import type { ProjectVisibilityMode } from '@/modules/database/index.js';
import { emitProjectAccessLost } from '@/modules/projects/services/project-access-events.js';
import { AppError } from '@/shared/utils.js';

import { computeSeedPlan, launcherSeedPairs } from '../../../../shared/project-membership-seed-plan.js';

export type ProjectVisibilitySource = 'env' | 'setting' | 'default' | 'fallback';

export type ProjectVisibilityState = {
  mode: ProjectVisibilityMode;
  source: ProjectVisibilitySource;
  locked: boolean;
};

/**
 * Owner preview of a switch to 'members' (FIXED CONTRACT with the client).
 *  - membersWithZeroProjects: active role-'user' accounts with no project now.
 *  - membersWithZeroProjectsAfterSeed: the same if launchers are seeded.
 *  - launchersToSeed: DISTINCT users seeding would add (people, not pairs).
 *  - projectsWithoutMembers: active projects with no creator and no members.
 *  - activeShareLinks: live share links (session links and public document
 *    links) whose creator loses that project, counted WITHOUT seeding (GET
 *    cannot know the checkbox).
 *  - membersLosingAccess: DISTINCT active non-owner/admin users who lose at
 *    least one active project WITHOUT seeding (the pairs behind the audit's
 *    expectedLossPairs).
 *  - membersLosingAccessAfterSeed: the same if launchers are seeded.
 */
export type ProjectVisibilityImpact = {
  membersWithZeroProjects: number;
  membersWithZeroProjectsAfterSeed: number;
  launchersToSeed: number;
  projectsWithoutMembers: number;
  activeShareLinks: number;
  membersLosingAccess: number;
  membersLosingAccessAfterSeed: number;
};

/** GET shape: full for owner/admin, `{mode}` only for plain members. */
export type ProjectVisibilityView =
  | { mode: ProjectVisibilityMode }
  | (ProjectVisibilityState & {
    platform: boolean;
    canChange: boolean;
    envInvalid?: true;
    impact?: ProjectVisibilityImpact;
    planHash?: string;
  });

export type ProjectVisibilityActor = {
  userId: number | null;
  role: string | null;
  platform: boolean;
  ipAddress?: string | null;
  userAgent?: string | null;
};

export type ProjectVisibilityChange = {
  mode: ProjectVisibilityMode;
  seedLaunchers: boolean;
  revokeShareLinks: boolean;
  planHash: string | null;
};

export type ProjectVisibilityDependencies = {
  /** Broadcasts `projects_updated` so sidebars re-fetch (wired in server/index.js). */
  notifyProjectsUpdated?: () => void;
};

type SeedPlan = {
  planHash: string;
  totals: { loseReadAccess: number };
  perProject: Array<{
    projectId: string;
    archived: boolean;
    loseReadAccess: Array<{ id: number }>;
    createdBy: number | null;
    seedInserts: Array<{ id: number }>;
  }>;
};

const ALL_PROJECTS_ROLES: ReadonlySet<string> = new Set(['owner', 'admin']);

let storedState: { mode: ProjectVisibilityMode; source: Exclude<ProjectVisibilitySource, 'env'> } = {
  mode: 'all',
  source: 'default',
};

/**
 * Reads the persisted mode once (server/index.js startServer, after
 * initializeDatabase) and sets the in-memory value isProjectMembershipEnforced
 * falls back to. Never throws.
 */
export function loadProjectVisibilityMode(options: {
  env?: NodeJS.ProcessEnv;
  readStoredMode?: () => string | null;
} = {}): ProjectVisibilityState {
  const env = options.env ?? process.env;
  const override = readProjectMembershipEnvOverride(env);
  if (override && !override.recognized) {
    console.warn('[ADR-233] PROJECT_MEMBERSHIP_ENFORCE has an unrecognized value; treating it as off', {
      accepted: '1|true|on|yes|0|false|off|no',
    });
  }
  let raw: string | null = null;
  try {
    raw = (options.readStoredMode ?? projectVisibilityModeDb.readStoredMode)();
  } catch (error) {
    console.error('[ADR-233] project visibility setting unreadable; failing closed to members', {
      error: error instanceof Error ? error.message : String(error),
    });
    storedState = { mode: 'members', source: 'fallback' };
    setProjectVisibilityRuntimeMode('members');
    return getProjectVisibilityState(env);
  }
  if (raw === null) {
    storedState = { mode: 'all', source: 'default' };
  } else if (isProjectVisibilityMode(raw)) {
    storedState = { mode: raw, source: 'setting' };
  } else {
    console.error('[ADR-233] project visibility setting invalid; failing closed to members');
    storedState = { mode: 'members', source: 'fallback' };
  }
  setProjectVisibilityRuntimeMode(storedState.mode);
  return getProjectVisibilityState(env);
}

/** The effective mode and where it comes from (env is re-read per call). */
export function getProjectVisibilityState(env: NodeJS.ProcessEnv = process.env): ProjectVisibilityState {
  const override = readProjectMembershipEnvOverride(env);
  if (override) return { mode: override.enforced ? 'members' : 'all', source: 'env', locked: true };
  return { ...storedState, locked: false };
}

type SeedPair = { projectId: string; userId: number };
type AtRiskShare = { id: string; sessionId: string; projectId: string; createdBy: number };
type AtRiskDocumentShare = { id: string; projectId: string; createdBy: number };
/** Both kinds of at-risk link, each in id order. */
type AtRiskLinks = { sessionShares: AtRiskShare[]; documentShares: AtRiskDocumentShare[] };

/** Everything a switch to 'members' decides, computed on one connection. */
type VisibilityPlan = {
  seedPlan: SeedPlan;
  seeds: SeedPair[];
  atRisk: AtRiskLinks;
  planHash: string;
};

type LinkRow = { id: string; project_id: string; created_by: number };

/**
 * Live share links whose creator cannot reach the link's project under
 * 'members': session links and public (token) document links (B-1827a).
 * Members-audience document links are not listed: every read of them
 * re-checks the reader's access already.
 */
function readAtRiskLinks(db: ReturnType<typeof getConnection>): AtRiskLinks {
  const seesAll = new Set((db.prepare(
    "SELECT id FROM users WHERE role IN ('owner', 'admin') AND is_active = 1 AND status = 'active'",
  ).all() as Array<{ id: number }>).map((row) => row.id));
  const atRisk = <T extends LinkRow>(rows: T[]) => rows
    .filter((row) => !seesAll.has(row.created_by) && !canAccessProject(row.project_id, row.created_by));
  return {
    sessionShares: atRisk(listActiveShares(db) as Array<LinkRow & { session_id: string }>).map((share) => ({
      id: share.id, sessionId: share.session_id, projectId: share.project_id, createdBy: share.created_by,
    })),
    documentShares: atRisk(listLiveClientDocumentShares(db) as LinkRow[]).map((share) => ({
      id: share.id, projectId: share.project_id, createdBy: share.created_by,
    })),
  };
}

/**
 * The reviewed plan: the shared seed plan (same computation as the CLI) plus
 * the at-risk share-link set, both covered by planHash so a stale review 409s.
 */
function computeVisibilityPlan(db: ReturnType<typeof getConnection>): VisibilityPlan {
  const seedPlan = computeSeedPlan(db) as SeedPlan;
  const atRisk = readAtRiskLinks(db);
  const planHash = createHash('sha256').update(JSON.stringify({
    seed: seedPlan.planHash,
    shares: atRisk.sessionShares.map((share) => share.id),
    documentShares: atRisk.documentShares.map((share) => share.id),
  })).digest('hex');
  return { seedPlan, seeds: launcherSeedPairs(seedPlan) as SeedPair[], atRisk, planHash };
}

/** Active role-'user' accounts with no accessible active project, optionally counting seeds. */
function usersWithZeroProjects(db: ReturnType<typeof getConnection>, seeds: SeedPair[]): number {
  const seededUsers = new Set(seeds.map((seed) => seed.userId));
  const rows = db.prepare(`
    SELECT u.id AS id FROM users u
    WHERE u.role = 'user' AND u.is_active = 1 AND u.status = 'active'
      AND NOT EXISTS (
        SELECT 1 FROM projects p WHERE p.isArchived = 0 AND (p.created_by = u.id
          OR EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id = p.project_id AND pm.user_id = u.id)))
  `).all() as Array<{ id: number }>;
  return rows.filter((row) => !seededUsers.has(row.id)).length;
}

/**
 * DISTINCT users losing an active project: the plan's post-seed losers plus,
 * without seeding, the launcher pairs (same sources as expectedLossPairs).
 */
function usersLosingAccess(plan: VisibilityPlan, seeds: SeedPair[], seeded: boolean): number {
  const losers = new Set(plan.seedPlan.perProject
    .filter((project) => !project.archived)
    .flatMap((project) => project.loseReadAccess.map((user) => user.id)));
  if (!seeded) seeds.forEach((seed) => losers.add(seed.userId));
  return losers.size;
}

function readImpact(db: ReturnType<typeof getConnection>, plan: VisibilityPlan): ProjectVisibilityImpact {
  const activeProjects = new Set(projectsActive(db));
  const activeSeeds = plan.seeds.filter((seed) => activeProjects.has(seed.projectId));
  const { orphans } = db.prepare(`
    SELECT count(*) AS orphans FROM projects p
    WHERE p.isArchived = 0 AND p.created_by IS NULL
      AND NOT EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id = p.project_id)
  `).get() as { orphans: number };
  return {
    membersWithZeroProjects: usersWithZeroProjects(db, []),
    membersWithZeroProjectsAfterSeed: usersWithZeroProjects(db, activeSeeds),
    launchersToSeed: new Set(plan.seeds.map((seed) => seed.userId)).size,
    projectsWithoutMembers: orphans,
    activeShareLinks: plan.atRisk.sessionShares.length + plan.atRisk.documentShares.length,
    membersLosingAccess: usersLosingAccess(plan, activeSeeds, false),
    membersLosingAccessAfterSeed: usersLosingAccess(plan, activeSeeds, true),
  };
}

function projectsActive(db: ReturnType<typeof getConnection>): string[] {
  return (db.prepare('SELECT project_id FROM projects WHERE isArchived = 0').all() as Array<{ project_id: string }>)
    .map((row) => row.project_id);
}

/** Owner-facing gain/loss numbers of a switch to 'members', and the plan hash PUT must echo. */
export function computeProjectVisibilityImpact(): { impact: ProjectVisibilityImpact; planHash: string } {
  const db = getConnection();
  const plan = computeVisibilityPlan(db);
  return { impact: readImpact(db, plan), planHash: plan.planHash };
}

/** Test-only: restores the boot state of BOTH the in-memory flag and this service's stored state. */
export function __resetProjectVisibilityServiceForTests(): void {
  storedState = { mode: 'all', source: 'default' };
  setProjectVisibilityRuntimeMode('all');
}

/** GET /api/project-visibility for the authenticated caller. */
export function describeProjectVisibility(actor: ProjectVisibilityActor): ProjectVisibilityView {
  const state = getProjectVisibilityState();
  if (!ALL_PROJECTS_ROLES.has(actor.role ?? '')) return { mode: state.mode };
  const isOwner = actor.role === 'owner';
  const view: ProjectVisibilityView = {
    ...state,
    platform: actor.platform,
    canChange: isOwner && !state.locked && !actor.platform,
  };
  const override = readProjectMembershipEnvOverride();
  if (override && !override.recognized) view.envInvalid = true;
  // Fallback is included so the owner's "save to repair" can echo a fresh hash.
  if (isOwner && !state.locked && (state.mode === 'all' || state.source === 'fallback')) {
    Object.assign(view, computeProjectVisibilityImpact());
  }
  return view;
}

const refusal = (message: string, code: string, statusCode: number) => new AppError(message, { code, statusCode });

function assertMayChange(actor: ProjectVisibilityActor): number {
  if (actor.role !== 'owner' || !Number.isInteger(actor.userId)) {
    throw refusal('Only the platform owner may change project visibility.', 'PROJECT_VISIBILITY_FORBIDDEN', 403);
  }
  if (getProjectVisibilityState().locked) {
    throw refusal('Project visibility is fixed by the server environment.', 'PROJECT_VISIBILITY_LOCKED', 409);
  }
  if (actor.platform) {
    throw refusal('Project visibility cannot be changed in platform mode.', 'PROJECT_VISIBILITY_PLATFORM', 409);
  }
  return actor.userId as number;
}

type CommitResult = { seeded: SeedPair[]; revokedShares: AtRiskShare[]; revokedDocumentShares: AtRiskDocumentShare[] };

/** Inserts the seed pairs (INSERT OR IGNORE, added_by = owner); returns those actually added. */
function insertSeeds(db: ReturnType<typeof getConnection>, seeds: SeedPair[], ownerId: number): SeedPair[] {
  const insert = db.prepare(
    "INSERT OR IGNORE INTO project_members (project_id, user_id, role, added_by) VALUES (?, ?, 'member', ?)",
  );
  return seeds.filter((seed) => insert.run(seed.projectId, seed.userId, ownerId).changes > 0);
}

/**
 * Strict-transaction part of a change (condition m1): stale-plan check (only
 * when a plan is required), mode write, optional seeding, optional share-link
 * revocation net of seeding, and the strict audit row with ids only.
 */
function commitChange(
  from: ProjectVisibilityMode,
  change: ProjectVisibilityChange,
  ownerId: number,
  actor: ProjectVisibilityActor,
  requirePlan: boolean,
): CommitResult {
  const db = getConnection();
  const result: CommitResult = { seeded: [], revokedShares: [], revokedDocumentShares: [] };
  db.transaction(() => {
    const plan = requirePlan ? computeVisibilityPlan(db) : null;
    if (plan && plan.planHash !== change.planHash) {
      throw refusal('The access plan changed; review it again.', 'PROJECT_VISIBILITY_PLAN_STALE', 409);
    }
    projectVisibilityModeDb.writeStoredMode(change.mode);
    if (plan && change.seedLaunchers) result.seeded = insertSeeds(db, plan.seeds, ownerId);
    if (plan && change.revokeShareLinks) {
      // Re-read after seeding: a seeded creator keeps their links.
      const atRisk = readAtRiskLinks(db);
      result.revokedShares = atRisk.sessionShares;
      result.revokedDocumentShares = atRisk.documentShares;
      revokeSharesByIds(db, result.revokedShares.map((share) => share.id), 'project_visibility_members');
      revokeDocumentSharesByIds(db, result.revokedDocumentShares.map((share) => share.id));
    }
    const lostToLaunchers = plan && !change.seedLaunchers ? plan.seeds.length : 0;
    recordStrictAuditOnConnection(db, 'project_visibility_mode_changed', {
      userId: ownerId,
      metadata: {
        from,
        to: change.mode,
        seededCount: result.seeded.length,
        seeded: result.seeded,
        revokedShareLinkIds: result.revokedShares.map((share) => share.id),
        revokedDocumentShareIds: result.revokedDocumentShares.map((share) => share.id),
        planHash: plan?.planHash ?? null,
        expectedLossPairs: plan ? plan.seedPlan.totals.loseReadAccess + lostToLaunchers : 0,
      },
      ipAddress: actor.ipAddress ?? null,
      userAgent: actor.userAgent ?? null,
    });
  })();
  return result;
}

const AUDITED_REFUSALS: ReadonlySet<string> = new Set([
  'PROJECT_VISIBILITY_FORBIDDEN',
  'PROJECT_VISIBILITY_LOCKED',
  'PROJECT_VISIBILITY_PLATFORM',
  'PROJECT_VISIBILITY_PLAN_STALE',
]);

/**
 * B-1823b: records a refused PUT (403 forbidden, 409 locked/platform/stale
 * plan) as a non-strict audit row. Ids only: the caller's id, the refusal code
 * and the mode asked for. A malformed body (400) is not recorded.
 */
export function auditRefusedProjectVisibilityChange(
  error: unknown,
  actor: ProjectVisibilityActor,
  attemptedMode: unknown,
): void {
  if (!(error instanceof AppError) || !AUDITED_REFUSALS.has(error.code ?? '')) return;
  auditLogDb.record('project_visibility_change_refused', {
    userId: actor.userId,
    metadata: {
      reason: error.code,
      attemptedMode: isProjectVisibilityMode(attemptedMode) ? attemptedMode : null,
    },
  });
}

const invalid = (message: string) => refusal(message, 'PROJECT_VISIBILITY_INVALID', 400);

/**
 * The 400 rules (ADR-233): with mode 'all', seeding and share revocation are
 * refused; a members->members request that is not a fallback repair may not
 * carry them; planHash is required for all->members and whenever seeding or
 * revocation is asked. Returns whether a plan check is required, or 'noop'.
 */
function classifyChange(change: ProjectVisibilityChange, before: ProjectVisibilityState): boolean | 'noop' {
  const actsOnPlan = change.seedLaunchers || change.revokeShareLinks;
  if (change.mode === 'all' && actsOnPlan) {
    throw invalid('seedLaunchers and revokeShareLinks apply only to mode members.');
  }
  const repairing = before.source === 'fallback';
  if (before.mode === change.mode && !repairing) {
    if (actsOnPlan) throw invalid('Visibility is already members; nothing to seed or revoke.');
    return 'noop';
  }
  const requirePlan = change.mode === 'members' && (before.mode === 'all' || actsOnPlan);
  if (requirePlan && change.planHash === null) {
    throw invalid('planHash is required for this change.');
  }
  return requirePlan;
}

/** Post-commit effects: in-memory mode FIRST, then caches, the sweep and its audit. */
function applyCommitted(
  before: ProjectVisibilityState,
  change: ProjectVisibilityChange,
  committed: CommitResult,
  ownerId: number,
): void {
  storedState = { mode: change.mode, source: 'setting' };
  setProjectVisibilityRuntimeMode(change.mode);
  if (committed.seeded.length > 0) invalidateProjectFormsCache();
  if (committed.revokedShares.length > 0) {
    notifySessionSharesRevoked(committed.revokedShares.map((share) => share.sessionId));
  }
  if (before.mode === change.mode) return;
  const counts = emitProjectAccessLost({ cause: 'visibility_mode', from: before.mode, to: change.mode, changedBy: ownerId });
  auditLogDb.record('project_visibility_sweep_completed', {
    userId: ownerId,
    // turnStopRequests counts abort REQUESTS; their completion is asynchronous.
    metadata: { from: before.mode, to: change.mode, ...counts },
  });
}

/**
 * PUT /api/project-visibility (owner only). Same effective mode is a no-op,
 * except from 'fallback', where saving persists the setting (repair).
 */
export function changeProjectVisibilityMode(
  change: ProjectVisibilityChange,
  actor: ProjectVisibilityActor,
  dependencies: ProjectVisibilityDependencies = {},
): ProjectVisibilityView {
  const ownerId = assertMayChange(actor);
  const before = getProjectVisibilityState();
  const requirePlan = classifyChange(change, before);
  if (requirePlan === 'noop') return describeProjectVisibility(actor);

  const committed = commitChange(before.mode, change, ownerId, actor, requirePlan);
  applyCommitted(before, change, committed, ownerId);
  try {
    dependencies.notifyProjectsUpdated?.();
  } catch (error) {
    console.error('[ADR-233] projects_updated notification failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return describeProjectVisibility(actor);
}
