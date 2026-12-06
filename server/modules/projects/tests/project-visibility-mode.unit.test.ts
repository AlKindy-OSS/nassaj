/**
 * T-2123 / ADR-233 unit checks: env/setting/default precedence, the reserved
 * app_config prefix, and parity of the seed plan between the CLI script and
 * the server (one computation, condition m2).
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';

import {
  appConfigDb,
  closeConnection,
  getConnection,
  initializeDatabase,
  isProjectMembershipEnforced,
  projectsDb,
  readProjectMembershipEnvOverride,
  sessionsDb,
  userDb,
} from '@/modules/database/index.js';
// eslint-disable-next-line boundaries/dependencies -- test seam deliberately kept off the public barrel.
import { __setProjectVisibilityModeForTests } from '@/modules/database/repositories/project-access.js';
import {
  __resetProjectVisibilityServiceForTests,
  computeProjectVisibilityImpact,
  getProjectVisibilityState,
  loadProjectVisibilityMode,
} from '@/modules/projects/services/project-visibility.service.js';

import { computeSeedPlan as sharedPlan, hashSeedPlan, launcherSeedPairs } from '../../../../shared/project-membership-seed-plan.js';
import { computeSeedPlan as scriptPlan } from '../../../../scripts/project-membership-seed.mjs';

before(async () => {
  delete process.env.PROJECT_MEMBERSHIP_ENFORCE;
  closeConnection();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 't2123-unit-'));
  process.env.WORKSPACES_ROOT = root;
  process.env.DATABASE_PATH = path.join(root, 'db.sqlite');
  await initializeDatabase();
});

after(() => {
  __resetProjectVisibilityServiceForTests();
  delete process.env.PROJECT_MEMBERSHIP_ENFORCE;
  closeConnection();
});

test('precedence: non-empty env > stored setting > default all', () => {
  __setProjectVisibilityModeForTests(null);
  assert.equal(isProjectMembershipEnforced({}), false, 'boot default is all');
  __setProjectVisibilityModeForTests('members');
  assert.equal(isProjectMembershipEnforced({}), true, 'setting governs without env');
  assert.equal(isProjectMembershipEnforced({ PROJECT_MEMBERSHIP_ENFORCE: '0' }), false, 'env off beats setting');
  assert.equal(isProjectMembershipEnforced({ PROJECT_MEMBERSHIP_ENFORCE: '  ' }), true, 'blank env = unset');
  __setProjectVisibilityModeForTests('all');
  assert.equal(isProjectMembershipEnforced({ PROJECT_MEMBERSHIP_ENFORCE: 'ON' }), true, 'env on beats setting');
  assert.deepEqual(readProjectMembershipEnvOverride({ PROJECT_MEMBERSHIP_ENFORCE: 'maybe' }),
    { enforced: false, recognized: false });
  assert.equal(readProjectMembershipEnvOverride({}), null);

  const env = { PROJECT_MEMBERSHIP_ENFORCE: 'yes' };
  assert.deepEqual(getProjectVisibilityState(env), { mode: 'members', source: 'env', locked: true });
});

test('an unrecognized env value is warned about and treated as off', () => {
  const warnings: unknown[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args); };
  try {
    const state = loadProjectVisibilityMode({ env: { PROJECT_MEMBERSHIP_ENFORCE: 'maybe' } });
    assert.deepEqual([state.mode, state.source, state.locked], ['all', 'env', true]);
  } finally {
    console.warn = original;
  }
  assert.equal(warnings.length, 1);
});

test('the generic app_config writer refuses the reserved project_visibility. prefix', () => {
  assert.throws(() => appConfigDb.set('project_visibility.mode', 'all'), /APP_CONFIG_RESERVED_PREFIX/);
  assert.throws(() => appConfigDb.set('project_visibility.other', 'x'), /APP_CONFIG_RESERVED_PREFIX/);
});

test('seed plan parity: the script and the server compute the same plan and hash', () => {
  const creator = userDb.createUser('u_creator', 'hash', 'user') as { id: number };
  const launcher = userDb.createUser('u_launcher', 'hash', 'user') as { id: number };
  const dir = fs.mkdtempSync(path.join(process.env.WORKSPACES_ROOT as string, 'parity-'));
  projectsDb.createProjectPath(dir, 'P', creator.id);
  sessionsDb.createSession('p1', 'claude', dir, 'parity');
  getConnection().prepare("INSERT INTO session_participants (session_id, user_id, attribution) VALUES ('p1', ?, 'spawn')")
    .run(launcher.id);
  assert.equal(scriptPlan, sharedPlan, 'the script re-exports the shared computation');
  const fromScript = scriptPlan(getConnection());
  const fromServer = sharedPlan(getConnection());
  assert.equal(fromScript.planHash, fromServer.planHash);
  assert.equal(fromServer.totals.seedInserts, 2, 'creator + launcher');
});

test('qa LOW-a: the service reset restores both the flag and the stored state', () => {
  __setProjectVisibilityModeForTests('members');
  getConnection().prepare(`INSERT INTO app_config (key, value) VALUES ('project_visibility.mode', 'nonsense')
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run();
  assert.equal(loadProjectVisibilityMode({ env: {} }).source, 'fallback');
  __resetProjectVisibilityServiceForTests();
  assert.deepEqual(getProjectVisibilityState({}), { mode: 'all', source: 'default', locked: false });
  assert.equal(isProjectMembershipEnforced({}), false);
  getConnection().prepare("DELETE FROM app_config WHERE key = 'project_visibility.mode'").run();
});

test('qa LOW-d: planHash is stable across runs and ignores generatedAt, but follows the data', async () => {
  const first = sharedPlan(getConnection());
  await new Promise((resolve) => setTimeout(resolve, 5));
  const second = sharedPlan(getConnection());
  assert.notEqual(first.generatedAt, undefined);
  assert.equal(second.planHash, first.planHash, 'same data, same hash');
  assert.equal(hashSeedPlan({ ...first, generatedAt: 'later' }), first.planHash, 'generatedAt is excluded');
  assert.match(first.planHash, /^[a-f0-9]{64}$/);

  userDb.createUser('u_new_member', 'hash', 'user');
  assert.notEqual(sharedPlan(getConnection()).planHash, first.planHash, 'a new user changes the plan');
});

test('seeding excludes owner/admin and launchersToSeed counts people, not pairs (CLI parity kept)', () => {
  const admin = userDb.createUser('u_admin_launcher', 'hash', 'admin') as { id: number };
  const owner = userDb.createUser('u_owner_launcher', 'hash', 'owner') as { id: number };
  const person = userDb.createUser('u_two_projects', 'hash', 'user') as { id: number };
  const dirs = [1, 2].map((n) => fs.mkdtempSync(path.join(process.env.WORKSPACES_ROOT as string, `seed-${n}-`)));
  dirs.forEach((dir, index) => {
    projectsDb.createProjectPath(dir, `S${index}`, owner.id);
    sessionsDb.createSession(`seed-session-${index}`, 'claude', dir, 'seed');
    for (const id of [admin.id, owner.id, person.id]) {
      getConnection().prepare("INSERT INTO session_participants (session_id, user_id, attribution) VALUES (?, ?, 'spawn')")
        .run(`seed-session-${index}`, id);
    }
  });
  const plan = sharedPlan(getConnection());
  const pairs = launcherSeedPairs(plan) as Array<{ userId: number }>;
  const seededIds = new Set(pairs.map((pair) => pair.userId));
  assert.ok(!seededIds.has(admin.id) && !seededIds.has(owner.id), 'owner/admin are never seeded');
  assert.equal(pairs.filter((pair) => pair.userId === person.id).length, 2, 'two pairs for one person');
  assert.equal(scriptPlan(getConnection()).planHash, plan.planHash, 'CLI computes the same plan');

  const { impact } = computeProjectVisibilityImpact();
  assert.equal(impact.launchersToSeed, seededIds.size, 'distinct people');
  assert.ok(impact.membersWithZeroProjects >= 1, 'the two-project launcher has no membership yet');
  const hasProject = getConnection().prepare(`SELECT 1 FROM projects p WHERE p.isArchived = 0 AND (p.created_by = ?
    OR EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id = p.project_id AND pm.user_id = ?))`);
  const seededWithoutProject = [...seededIds].filter((id) => !hasProject.get(id, id)).length;
  assert.ok(seededWithoutProject >= 1);
  assert.equal(impact.membersWithZeroProjects - impact.membersWithZeroProjectsAfterSeed, seededWithoutProject,
    'every seeded person without a project leaves the zero count');
});
