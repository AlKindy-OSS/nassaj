/**
 * B-1832 item 1: the project list's `isMember` flag must be true for an
 * explicit project_members row, not only for session participation.
 *
 * Observed live: member M (project_members row present, access granted under
 * visibility 'members', ADR-233) received `isMember=false` for project X
 * because the flag was derived from session_participants alone.
 */

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  closeConnection,
  initializeDatabase,
  participantsDb,
  projectMembersDb,
  projectsDb,
  sessionsDb,
  userDb,
} from '@/modules/database/index.js';
import {
  getArchivedProjectsWithSessions,
  getProjectsWithSessions,
} from '@/modules/projects/services/projects-with-sessions-fetch.service.js';

async function withIsolatedDatabase(runTest: () => Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'proj-is-member-db-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();
  try {
    await runTest();
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDatabasePath;
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

let seq = 0;
function makeUser(): number {
  seq += 1;
  return userDb.createUser(`m_${seq}_${Date.now()}`, 'hash', 'user').id;
}

async function isMemberFor(userId: number, projectPath: string): Promise<boolean | undefined> {
  const projects = await getProjectsWithSessions({ skipSynchronization: true, currentUserId: userId });
  return projects.find((p) => p.fullPath === projectPath)?.isMember;
}

test('B-1832: a project_members row marks isMember=true with no session participation', async () => {
  await withIsolatedDatabase(async () => {
    const creator = makeUser();
    const member = makeUser();
    const outsider = makeUser();
    const created = projectsDb.createProjectPath('/workspace/x', null, creator);
    projectMembersDb.add(created.project!.project_id, member, 'member', creator);

    assert.equal(await isMemberFor(member, '/workspace/x'), true);
    assert.equal(await isMemberFor(outsider, '/workspace/x'), false);
  });
});

test('B-1832: session participation still marks isMember=true (legacy signal kept)', async () => {
  await withIsolatedDatabase(async () => {
    const creator = makeUser();
    const participant = makeUser();
    projectsDb.createProjectPath('/workspace/y', null, creator);
    sessionsDb.createSession('sess-y', 'claude', '/workspace/y');
    participantsDb.recordSpawn('sess-y', participant);

    assert.equal(await isMemberFor(participant, '/workspace/y'), true);
  });
});

test('B-1832: archived list reports isMember from project_members, not a fixed false', async () => {
  await withIsolatedDatabase(async () => {
    const creator = makeUser();
    const member = makeUser();
    const outsider = makeUser();
    const created = projectsDb.createProjectPath('/workspace/z', null, creator);
    projectMembersDb.add(created.project!.project_id, member, 'member', creator);
    projectsDb.updateProjectIsArchivedById(created.project!.project_id, true);

    const forMember = await getArchivedProjectsWithSessions({ skipSynchronization: true, currentUserId: member });
    const forOutsider = await getArchivedProjectsWithSessions({ skipSynchronization: true, currentUserId: outsider });
    assert.equal(forMember.find((p) => p.fullPath === '/workspace/z')?.isMember, true);
    assert.equal(forOutsider.find((p) => p.fullPath === '/workspace/z')?.isMember, false);
  });
});
