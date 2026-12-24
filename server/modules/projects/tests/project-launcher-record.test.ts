/* eslint-disable boundaries/dependencies -- exercises the step against the real schema. */
/**
 * T-2278 / ADR-282 upgrade step: writes down once who had started chats in a project without being
 * added, adds nobody, and shows them to a platform owner beside the members. Made-up databases only.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { after, beforeEach } from 'node:test';

// B-1544 / B-1551: must stay the first app-side import.
import { removeSandbox, sandboxRoot } from '@/modules/providers/tests/helpers/hermetic-sandbox.js';
import {
  closeConnection, getConnection, initializeDatabase, projectMembersDb, projectsDb, sessionsDb, userDb,
} from '@/modules/database/index.js';
import {
  LAUNCHER_RECORD_KEY, listUnaddedLaunchers, recordUnaddedLaunchers,
} from '@/modules/projects/services/project-launcher-record.service.js';
import { listMembers, removeMember } from '@/modules/projects/services/project-visibility-management.service.js';

type User = { id: number; role: string };

let root = '';
let projectId = '';
let projectPath = '';
let creator: User;
let worker: User;

const members = () => projectMembersDb.listByProject(projectId).map((row: { user_id: number }) => row.user_id).sort();
const audits = () => getConnection()
  .prepare("SELECT metadata FROM audit_log WHERE action = 'project_unadded_launchers_recorded'").all() as Array<{ metadata: string }>;
const recorded = () => getConnection().prepare('SELECT 1 FROM app_config WHERE key = ?').get(LAUNCHER_RECORD_KEY) !== undefined;

function startChat(user: User, attribution = 'spawn'): void {
  const id = `${projectId}-${user.id}`;
  sessionsDb.createSession(id, 'claude', projectPath, id);
  getConnection().prepare('INSERT INTO session_participants (session_id, user_id, attribution) VALUES (?, ?, ?)')
    .run(id, user.id, attribution);
}

beforeEach(async () => {
  closeConnection();
  root = fs.mkdtempSync(path.join(sandboxRoot, 't2278-backfill-'));
  process.env.DATABASE_PATH = path.join(root, 'db.sqlite');
  process.env.WORKSPACES_ROOT = root;
  process.env.PROJECT_MEMBERSHIP_ENFORCE = '0';
  await initializeDatabase();
  creator = userDb.createUser('bf_creator', 'hash', 'user') as User;
  worker = userDb.createUser('bf_worker', 'hash', 'user') as User;
  projectPath = fs.mkdtempSync(path.join(root, 'proj-'));
  projectId = projectsDb.createProjectPath(projectPath, 'P', creator.id).project!.project_id;
  startChat(worker);
});

after(() => {
  delete process.env.PROJECT_MEMBERSHIP_ENFORCE;
  delete process.env.WORKSPACES_ROOT;
  closeConnection();
  removeSandbox();
});

test('records the people who started chats, adds nobody, and writes stay closed', () => {
  const owner = userDb.createUser('bf_owner', 'hash', 'owner') as User;
  const admin = userDb.createUser('bf_admin', 'hash', 'admin') as User;
  const gone = userDb.createUser('bf_disabled', 'hash', 'user') as User;
  const reader = userDb.createUser('bf_reader', 'hash', 'user') as User;
  for (const user of [creator, owner, admin, gone]) startChat(user);
  startChat(reader, 'shared_write');
  getConnection().prepare('UPDATE users SET is_active = 0 WHERE id = ?').run(gone.id);

  const result = recordUnaddedLaunchers();
  assert.deepEqual(result, { ran: true, people: [{ projectId, userId: worker.id, removedEarlier: false }] });
  assert.deepEqual(members(), []);
  assert.equal(projectsDb.isProjectWritableByUser(projectId, worker.id), false);
  assert.deepEqual(JSON.parse(audits()[0].metadata), { people: result.people });
});

for (const mode of ['0', '1']) {
  test(`only a platform owner sees them beside the members, until they are added (enforce=${mode})`, () => {
    process.env.PROJECT_MEMBERSHIP_ENFORCE = mode;
    const owner = userDb.createUser('bf_owner', 'hash', 'owner') as User;
    const admin = userDb.createUser('bf_admin', 'hash', 'admin') as User;
    recordUnaddedLaunchers();
    assert.deepEqual(listMembers(projectId, owner.id).unaddedLaunchers, [
      { userId: worker.id, displayName: 'bf_worker', avatar: null, removedEarlier: false },
    ]);
    for (const user of [creator, admin]) assert.equal('unaddedLaunchers' in listMembers(projectId, user.id), false);
    projectMembersDb.add(projectId, worker.id, 'member', owner.id);
    assert.deepEqual(listMembers(projectId, owner.id).unaddedLaunchers, []);
  });
}

test('someone who was removed earlier is marked, not added back', () => {
  projectMembersDb.add(projectId, worker.id, 'member', creator.id);
  removeMember(projectId, worker.id, creator.id);
  assert.deepEqual(recordUnaddedLaunchers().people, [{ projectId, userId: worker.id, removedEarlier: true }]);
  assert.deepEqual(members(), []);
});

test('runs once: a later start changes nothing', () => {
  const first = recordUnaddedLaunchers();
  startChat(userDb.createUser('bf_late', 'hash', 'user') as User);
  assert.deepEqual(recordUnaddedLaunchers(), { ran: false, people: first.people });
  assert.equal(audits().length, 1);
});

test('without a record, or for another project, the list is empty', () => {
  assert.deepEqual(listUnaddedLaunchers(projectId), []);
  recordUnaddedLaunchers();
  assert.deepEqual(listUnaddedLaunchers('no-such-project'), []);
});

test('a failure writes nothing and the next start repeats the step', () => {
  const db = getConnection();
  db.exec("CREATE TRIGGER no_audit BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT, 'disk'); END");
  assert.throws(() => recordUnaddedLaunchers());
  assert.equal(recorded(), false);
  db.exec('DROP TRIGGER no_audit');
  assert.equal(recordUnaddedLaunchers().people.length, 1);
});
