/**
 * B-138 — projectsDb.isProjectWritableByUser(projectId, userId).
 *
 * The WRITE-authorization sibling of the READ predicate isProjectVisibleToUser.
 * The whole point of B-138 is the DIVERGENCE from visibility: a `public` project
 * is READABLE by any authenticated user but must NOT be WRITABLE by a non-member,
 * otherwise a stranger could replace/plant/delete files in another user's public
 * project. These tests pin that divergence plus the three membership routes
 * (creator / explicit member / active session participant) and the fail-closed
 * edges, against a real migrated database using the shared isolated-db harness.
 */

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, getConnection } from '@/modules/database/connection.js';
import { initializeDatabase } from '@/modules/database/init-db.js';
import { __setProjectVisibilityModeForTests } from '@/modules/database/repositories/project-access.js';
import { projectsDb } from '@/modules/database/repositories/projects.db.js';
import { sessionsDb } from '@/modules/database/repositories/sessions.db.js';
import { userDb } from '@/modules/database/repositories/users.js';

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'projects-db-writable-'));
  const databasePath = path.join(tempDirectory, 'db.sqlite');

  closeConnection();
  process.env.DATABASE_PATH = databasePath;
  await initializeDatabase();

  try {
    await runTest();
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

/** Narrows a nullable repo row to a definite value (strict-null safe). */
function requireRow<T>(row: T | null | undefined, message: string): T {
  if (!row) {
    throw new Error(message);
  }
  return row;
}

/** Grants an explicit project_members row (mirrors the membership route). */
function addMember(projectId: string, userId: number, role = 'member', addedBy: number | null = null): void {
  getConnection()
    .prepare('INSERT INTO project_members (project_id, user_id, role, added_by) VALUES (?, ?, ?, ?)')
    .run(projectId, userId, role, addedBy);
}

/**
 * Records `userId` as a participant of a session living in `projectPath`.
 * session_participants.session_id has a FK to sessions(session_id), so the
 * session row must exist first; createSession also upserts the projects row.
 */
function addParticipant(sessionId: string, projectPath: string, userId: number, role: 'owner' | 'participant' = 'participant'): void {
  sessionsDb.createSession(sessionId, 'claude', projectPath);
  getConnection()
    .prepare('INSERT INTO session_participants (session_id, user_id, role) VALUES (?, ?, ?)')
    .run(sessionId, userId, role);
}

test('B-138 crux: a PUBLIC project is VISIBLE to a non-member but NOT WRITABLE by them', async () => {
  await withIsolatedDatabase(() => {
    const creator = userDb.createUser('creator', 'hash', 'user');
    const stranger = userDb.createUser('stranger', 'hash', 'user');

    const created = projectsDb.createProjectPath('/workspace/public-proj', 'Public', creator.id);
    const projectId = requireRow(created.project, 'created project row').project_id;
    assert.equal(projectsDb.getProjectVisibility(projectId), 'public', 'project is public by default');

    // The read gate lets any authenticated user SEE a public project ...
    assert.equal(projectsDb.isProjectVisibleToUser(projectId, stranger.id), true, 'public ⇒ visible to stranger');
    // ... but the write gate must REFUSE a non-member. This is B-138.
    assert.equal(projectsDb.isProjectWritableByUser(projectId, stranger.id), false, 'public ⇏ writable by non-member');
  });
});

test('B-138: the creator is writable, and an explicit project_members row grants write', async () => {
  await withIsolatedDatabase(() => {
    const creator = userDb.createUser('creator', 'hash', 'user');
    const member = userDb.createUser('member', 'hash', 'user');

    const created = projectsDb.createProjectPath('/workspace/team-proj', 'Team', creator.id);
    const projectId = requireRow(created.project, 'created project row').project_id;

    assert.equal(projectsDb.isProjectWritableByUser(projectId, creator.id), true, 'creator writable');

    // Before membership the member is a stranger: not writable.
    assert.equal(projectsDb.isProjectWritableByUser(projectId, member.id), false, 'pre-membership: not writable');
    addMember(projectId, member.id, 'member', creator.id);
    assert.equal(projectsDb.isProjectWritableByUser(projectId, member.id), true, 'explicit member writable');
  });
});

test('B-138: an active session participant is writable; a non-participant is not', async () => {
  await withIsolatedDatabase(() => {
    const participant = userDb.createUser('participant', 'hash', 'user');
    const stranger = userDb.createUser('stranger', 'hash', 'user');

    // A project created purely via a session upsert has NO creator and NO
    // membership, so participation is the ONLY route to write here.
    const created = projectsDb.createProjectPath('/workspace/participant-proj');
    const project = requireRow(created.project, 'created project row');
    const projectId = project.project_id;
    assert.equal(project.created_by, null, 'no creator on a session-upserted project');

    addParticipant('sess-1', project.project_path, participant.id, 'participant');

    assert.equal(projectsDb.isProjectWritableByUser(projectId, participant.id), true, 'participant writable');
    assert.equal(projectsDb.isProjectWritableByUser(projectId, stranger.id), false, 'non-participant not writable');
  });
});

test('B-138 fail-closed: anonymous / non-integer userId and unknown projectId are never writable', async () => {
  await withIsolatedDatabase(() => {
    const creator = userDb.createUser('creator', 'hash', 'user');
    const created = projectsDb.createProjectPath('/workspace/fc-proj', 'FailClosed', creator.id);
    const projectId = requireRow(created.project, 'created project row').project_id;

    // An unresolved caller is refused even on a public project (no public bypass).
    assert.equal(projectsDb.isProjectWritableByUser(projectId, null), false, 'null userId not writable');
    assert.equal(projectsDb.isProjectWritableByUser(projectId, Number.NaN), false, 'NaN userId not writable');
    assert.equal(projectsDb.isProjectWritableByUser(projectId, 1.5), false, 'non-integer userId not writable');

    // Unknown project: false, never throws — existence is never disclosed.
    assert.equal(projectsDb.isProjectWritableByUser('does-not-exist', creator.id), false, 'unknown project not writable');
  });
});

test('B-138 / ADR-089: the WRITE gate outlives project visibility — read is shared, write is not', async () => {
  await withIsolatedDatabase(() => {
    const creator = userDb.createUser('creator', 'hash', 'user');
    const stranger = userDb.createUser('stranger', 'hash', 'user');

    const created = projectsDb.createProjectPath('/workspace/shared-proj', 'Shared', creator.id);
    const projectId = requireRow(created.project, 'created project row').project_id;

    assert.equal(projectsDb.isProjectWritableByUser(projectId, creator.id), true, 'creator writable');
    assert.equal(projectsDb.isProjectWritableByUser(projectId, stranger.id), false, 'non-member not writable');
    // ADR-089 retired project visibility: the read gate now shares every project
    // with the team, and the write gate is the ONLY thing still separating them.
    // This pair is the regression net against "shared read" quietly widening
    // into "shared write".
    assert.equal(projectsDb.isProjectVisibleToUser(projectId, stranger.id), true, 'read is shared');
  });
});

test("B-1902: in 'all' mode the platform owner may write a project created by another user", async () => {
  await withIsolatedDatabase(() => {
    __setProjectVisibilityModeForTests('all');
    try {
      const creator = userDb.createUser('creator', 'hash', 'user');
      const owner = userDb.createUser('platform-owner', 'hash', 'owner');
      const admin = userDb.createUser('platform-admin', 'hash', 'admin');
      const member = userDb.createUser('plain-user', 'hash', 'user');

      const created = projectsDb.createProjectPath('/workspace/others-proj', 'Others', creator.id);
      const projectId = requireRow(created.project, 'created project row').project_id;

      assert.equal(projectsDb.isProjectWritableByUser(projectId, owner.id), true, 'owner writable on any project');
      assert.equal(projectsDb.isProjectWritableByUser(projectId, admin.id), false, 'admin gains nothing (ADR-089)');
      assert.equal(projectsDb.isProjectWritableByUser(projectId, member.id), false, 'plain non-creator not writable');
      assert.equal(projectsDb.isProjectWritableByUser('does-not-exist', owner.id), false, 'unknown project refused');
    } finally {
      __setProjectVisibilityModeForTests(null);
    }
  });
});

test("B-1902 fail-closed: a disabled owner and an unknown user id get no write in 'all' mode", async () => {
  await withIsolatedDatabase(() => {
    __setProjectVisibilityModeForTests('all');
    try {
      const creator = userDb.createUser('creator', 'hash', 'user');
      const owner = userDb.createUser('disabled-owner', 'hash', 'owner');
      const created = projectsDb.createProjectPath('/workspace/fc-owner-proj', 'FcOwner', creator.id);
      const projectId = requireRow(created.project, 'created project row').project_id;

      getConnection().prepare('UPDATE users SET is_active = 0 WHERE id = ?').run(owner.id);
      assert.equal(projectsDb.isProjectWritableByUser(projectId, owner.id), false, 'inactive owner refused');
      assert.equal(projectsDb.isProjectWritableByUser(projectId, 999_999), false, 'unknown user refused');
      for (const badId of [null, 1.5]) assert.equal(projectsDb.isProjectWritableByUser(projectId, badId), false);
    } finally {
      __setProjectVisibilityModeForTests(null);
    }
  });
});
