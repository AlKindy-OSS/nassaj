/**
 * B-1831 (ADR-233): `loading_progress` frames name the project path being read,
 * so they reach only the sockets of the user whose request built the list.
 * B-1834 widens the guard: a member's own load never names a project they
 * cannot see, a string-typed socket id still matches, and every tab of the
 * requester gets the frames.
 *
 * Cast: owner O (sees every project), member M (member of X, not Y), and an
 * unauthenticated socket. Mode is 'members'.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';

import {
  closeConnection,
  initializeDatabase,
  projectMembersDb,
  projectsDb,
  userDb,
} from '@/modules/database/index.js';
// eslint-disable-next-line boundaries/dependencies -- test seam deliberately kept off the public barrel.
import { __setProjectVisibilityModeForTests } from '@/modules/database/repositories/project-access.js';
import { getProjectsWithSessions } from '@/modules/projects/services/projects-with-sessions-fetch.service.js';
import { WS_OPEN_STATE, connectedClients } from '@/modules/websocket/index.js';
import type { RealtimeClientConnection } from '@/shared/types.js';

type FakeSocket = { userId: number | string | null; frames: Array<Record<string, unknown>> };

let O: { id: number };
let M: { id: number };
let xPath = '';
let yPath = '';
const sockets: FakeSocket[] = [];
const registered: RealtimeClientConnection[] = [];

function connect(userId: number | string | null): FakeSocket {
  const socket: FakeSocket = { userId, frames: [] };
  const client = {
    userId,
    readyState: WS_OPEN_STATE,
    send: (data: string) => socket.frames.push(JSON.parse(data) as Record<string, unknown>),
  } as unknown as RealtimeClientConnection;
  connectedClients.add(client);
  registered.push(client);
  sockets.push(socket);
  return socket;
}

const progressFrames = (socket: FakeSocket) => socket.frames.filter((frame) => frame.type === 'loading_progress');

before(async () => {
  delete process.env.PROJECT_MEMBERSHIP_ENFORCE;
  closeConnection();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'b1831-progress-'));
  process.env.WORKSPACES_ROOT = root;
  process.env.DATABASE_PATH = path.join(root, 'db.sqlite');
  await initializeDatabase();
  __setProjectVisibilityModeForTests('members');

  O = userDb.createUser('p_owner', 'hash', 'owner') as { id: number };
  M = userDb.createUser('p_member', 'hash', 'user') as { id: number };
  xPath = fs.mkdtempSync(path.join(root, 'proj-x-'));
  yPath = fs.mkdtempSync(path.join(root, 'proj-y-'));
  const X = projectsDb.createProjectPath(xPath, 'X', O.id).project!.project_id;
  projectsDb.createProjectPath(yPath, 'Y', O.id);
  projectMembersDb.add(X, M.id, 'member', O.id);
});

after(() => {
  for (const client of registered) connectedClients.delete(client);
  __setProjectVisibilityModeForTests(null);
  delete process.env.WORKSPACES_ROOT;
  closeConnection();
});

test('B-1831: a project-list load sends progress only to the requesting user', async () => {
  const owner = connect(O.id);
  const member = connect(M.id);
  const anonymous = connect(null);

  await getProjectsWithSessions({ skipSynchronization: true, currentUserId: O.id });

  const ownerFrames = progressFrames(owner);
  assert.ok(ownerFrames.length > 0, 'requester still receives progress frames');
  assert.ok(
    ownerFrames.some((frame) => frame.currentProject === yPath),
    'requester sees progress for its own visible project Y',
  );
  assert.equal(ownerFrames.at(-1)?.phase, 'complete', 'requester receives the completion frame');
  assert.deepEqual(progressFrames(member), [], 'member M receives no frame from the owner\'s load');
  assert.deepEqual(progressFrames(anonymous), [], 'a socket with no user receives nothing');
});

test('B-1831: a load with no resolved user sends progress to nobody', async () => {
  for (const socket of sockets) socket.frames.length = 0;

  await getProjectsWithSessions({ skipSynchronization: true, currentUserId: null });

  for (const socket of sockets) assert.deepEqual(progressFrames(socket), []);
});

test('B-1834a: a member\'s own load never names a project it cannot access', async () => {
  for (const socket of sockets) socket.frames.length = 0;
  const owner = connect(O.id);
  const member = connect(M.id);

  await getProjectsWithSessions({ skipSynchronization: true, currentUserId: M.id });

  const frames = progressFrames(member);
  assert.ok(frames.length > 0, 'the member still receives their own progress frames');
  // Positive control: without it, an empty frame set would pass the Y check below.
  assert.ok(
    frames.some((frame) => frame.currentProject === xPath),
    'the member sees progress for X, the project they belong to',
  );
  assert.deepEqual(progressFrames(owner), [], 'the owner receives nothing from M\'s load');
  for (const frame of frames) {
    assert.notEqual(
      frame.currentProject,
      yPath,
      'a project the member cannot see never reaches the frame set',
    );
  }
});

test('B-1834b: a socket stamped with a string user id still receives its own frames', async () => {
  for (const socket of sockets) socket.frames.length = 0;
  // The JWT identity can arrive as `'5'` while the read keys on numeric `5`.
  const stringIdSocket = connect(String(M.id));

  await getProjectsWithSessions({ skipSynchronization: true, currentUserId: M.id });

  assert.ok(
    progressFrames(stringIdSocket).length > 0,
    'the numeric/string mismatch must not silence a user\'s own progress',
  );
});

test('B-1834c: two tabs of the same requesting user both receive the frames', async () => {
  for (const socket of sockets) socket.frames.length = 0;
  const firstTab = connect(M.id);
  const secondTab = connect(M.id);

  await getProjectsWithSessions({ skipSynchronization: true, currentUserId: M.id });

  const first = progressFrames(firstTab);
  const second = progressFrames(secondTab);
  assert.ok(first.length > 0, 'the first tab receives progress');
  assert.deepEqual(second, first, 'the second tab receives the same progress frames');
});
