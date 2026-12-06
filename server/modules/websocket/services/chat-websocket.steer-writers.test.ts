/**
 * T-2126 / ADR-237 D4 (rule of T-2125 / ADR-235): a steerer is a CONCRETE
 * writer of the session when he is the project's creator, has an explicit
 * project_members row, spawned on the project, or participates in this
 * session. A platform owner/admin or an open-visibility grant alone admits
 * (`isSessionWritableByUser`) but is not concrete, so his steer forces the
 * starter's approval. D4 is consulted only for a steerer admission already let
 * in. Real schema and repositories.
 */
/* eslint-disable boundaries/dependencies -- the matrix composes real repositories. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, beforeEach } from 'node:test';

import {
  closeConnection, getConnection, initializeDatabase, projectMembersDb, projectsDb, sessionsDb, userDb,
} from '@/modules/database/index.js';
import { __setProjectVisibilityModeForTests } from '@/modules/database/repositories/project-access.js';

import { isConcreteSessionSteerWriter, isSessionWritableByUser } from './chat-websocket.service.js';

type Mode = 'all' | 'members';
const ids: Record<string, number> = {};
let root = '';
let tex = '';
let solo = '';
let loose = '';
let counter = 0;

const spawn = (sessionId: string, userId: number) => getConnection()
  .prepare("INSERT INTO session_participants (session_id, user_id, attribution) VALUES (?, ?, 'spawn')")
  .run(sessionId, userId);
const session = (projectPath: string, participants: number[] = []) => {
  counter += 1;
  const id = `steer-writers-${counter}`;
  sessionsDb.createSession(id, 'claude', projectPath, 'S');
  for (const user of participants) spawn(id, user);
  return id;
};
const setMode = (mode: Mode) => {
  delete process.env.PROJECT_MEMBERSHIP_ENFORCE;
  __setProjectVisibilityModeForTests(mode);
};

before(async () => {
  closeConnection();
  root = fs.realpathSync(fs.mkdtempSync(path.join(process.env.NASSAJ_TEST_TMP || os.tmpdir(), 'steer-writers-')));
  process.env.WORKSPACES_ROOT = root;
  process.env.DATABASE_PATH = path.join(root, 'db.sqlite');
  await initializeDatabase();
  for (const [name, role] of [['owner', 'owner'], ['admin', 'admin'], ['ayat', 'user'], ['creator', 'user'],
    ['participant', 'user'], ['stranger', 'user'], ['loner', 'user']] as const) {
    ids[name] = (userDb.createUser(name, 'hash', role) as { id: number }).id;
  }
  tex = fs.mkdtempSync(path.join(root, 'tex-'));
  fs.mkdirSync(path.join(tex, 'sub'));
  const texId = projectsDb.createProjectPath(tex, 'TEX', ids.creator).project!.project_id;
  // The owner's real case: no project_members row on TEX; Ayat has one.
  projectMembersDb.add(texId, ids.ayat, 'member', ids.creator);
  solo = fs.mkdtempSync(path.join(root, 'solo-'));
  projectsDb.createProjectPath(solo, 'Solo', ids.loner);
  // A path no project owns (open to everyone in `all` mode).
  loose = fs.mkdtempSync(path.join(root, 'loose-'));
});

beforeEach(() => setMode('all'));

after(() => {
  __setProjectVisibilityModeForTests(null);
  delete process.env.WORKSPACES_ROOT;
  closeConnection();
  fs.rmSync(root, { recursive: true, force: true });
});

test('members mode: a spawner who lost project access is concrete yet not admitted (admission runs first)', () => {
  setMode('all');
  session(tex, [ids.participant]);
  const ayatRun = session(tex, [ids.ayat]);
  setMode('members');
  assert.equal(isConcreteSessionSteerWriter(ayatRun, ids.participant), true, 'he spawned on the project');
  assert.equal(isSessionWritableByUser(ayatRun, ids.participant), false, 'not_writable refuses him before D4');
});

test('acceptance 9: platform owner/admin on a member\'s solo project are admitted but not concrete', () => {
  setMode('members');
  const run = session(solo, [ids.loner]);
  for (const user of [ids.owner, ids.admin]) {
    assert.equal(isSessionWritableByUser(run, user), true, 'admission is unchanged');
    assert.equal(isConcreteSessionSteerWriter(run, user), false, 'a role alone is not concrete');
  }
});

test('all mode: an open grant is not concrete; a participant is', () => {
  setMode('all');
  const shared = session(loose, [ids.loner, ids.stranger]);
  assert.equal(isConcreteSessionSteerWriter(shared, ids.stranger), true, 'a participant is concrete');
  assert.equal(isConcreteSessionSteerWriter(shared, ids.owner), false);
  assert.equal(isConcreteSessionSteerWriter(shared, ids.admin), false);
});

test('creator, member and spawner on the project are concrete (both modes)', () => {
  setMode('all');
  session(tex, [ids.owner]); // the owner spawned on TEX earlier, no project_members row
  const ayatRun = session(tex, [ids.ayat]);
  for (const mode of ['all', 'members'] as const) {
    setMode(mode);
    assert.equal(isConcreteSessionSteerWriter(ayatRun, ids.creator), true, `${mode}: creator`);
    assert.equal(isConcreteSessionSteerWriter(ayatRun, ids.owner), true, `${mode}: spawner on the project`);
    assert.equal(isConcreteSessionSteerWriter(session(tex, [ids.owner]), ids.ayat), true, `${mode}: member`);
    assert.equal(isConcreteSessionSteerWriter(ayatRun, ids.stranger), false, `${mode}: stranger`);
  }
});

test('unknown inputs fail closed', () => {
  assert.equal(isConcreteSessionSteerWriter('', ids.ayat), false);
  assert.equal(isConcreteSessionSteerWriter('no-such-session', ids.ayat), false);
  assert.equal(isConcreteSessionSteerWriter(session(tex, [ids.ayat]), Number.NaN), false);
});
