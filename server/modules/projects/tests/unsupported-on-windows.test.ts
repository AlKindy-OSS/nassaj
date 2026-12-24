/**
 * ADR-276 D3 (T-2255): permanent deletion and the search inside conversations stay off on
 * Windows. The person is told so before typing a phrase, and nothing is deleted.
 */
// FIRST import — HOME becomes a /var/tmp sandbox before anything reads it.
// eslint-disable-next-line import-x/order -- must evaluate before every other import
import { SANDBOX_HOME } from '@/shared/__tests__/sandbox-home.js';

import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test, { after } from 'node:test';

import express from 'express';

import { getConnection, initializeDatabase, projectsDb, sessionsDb, userDb } from '@/modules/database/index.js';
import { deleteOrArchiveProject } from '@/modules/projects/services/project-delete.service.js';
import { buildProjectDeletePreview, buildSessionDeletePreview } from '@/modules/providers/index.js';
// eslint-disable-next-line boundaries/dependencies -- the route is what the interface reads.
import providerRouter from '@/modules/providers/provider.routes.js';
// eslint-disable-next-line boundaries/dependencies -- the service behind the delete button.
import { sessionsService } from '@/modules/providers/services/sessions.service.js';

// eslint-disable-next-line boundaries/no-unknown -- shared Windows simulation of the platform tests.
const { onSimulatedWindows } = await import('../../../platform/__tests__/simulated-windows.js');

await initializeDatabase();
const ownerId = userDb.createUser('windows-owner', 'hash', 'owner').id;
const app = express();
app.use((request, _response, next) => {
  (request as express.Request & { user?: unknown }).user = { ...userDb.getUserById(ownerId), userId: ownerId };
  (request as express.Request & { assertCurrentIdentity?: () => boolean }).assertCurrentIdentity = () => true;
  next();
});
app.use('/api/providers', providerRouter);
const server = app.listen(0, '127.0.0.1');
await new Promise<void>((resolve) => server.once('listening', () => resolve()));
after(() => server.close());

const unsupported = { code: 'DELETION_UNSUPPORTED', statusCode: 409 };

/** A project of the owner, stored as Windows stores it, with one conversation when `sessionId` is given. */
async function projectWith(name: string, sessionId?: string) {
  const directory = path.join(SANDBOX_HOME, 'workspaces', name);
  fs.mkdirSync(directory, { recursive: true });
  const project = await onSimulatedWindows(async () => projectsDb.createProjectPath(directory, null, ownerId).project!);
  const transcript = path.join(SANDBOX_HOME, `${name}.jsonl`);
  if (sessionId) {
    fs.writeFileSync(transcript, '{}\n');
    getConnection().prepare('INSERT INTO sessions (session_id, provider, project_path, jsonl_path) VALUES (?, ?, ?, ?)')
      .run(sessionId, 'claude', project.project_path, transcript);
  }
  return { project, transcript };
}

test('a conversation: the preview and the delete both refuse by name and keep everything', async () => {
  const { transcript } = await projectWith('one', 'windows-session-1');
  const session = sessionsDb.getSessionById('windows-session-1')!;
  const confirmation = { kind: 'phrase' as const, value: buildSessionDeletePreview(session).confirmPhrase };
  await onSimulatedWindows(async () => {
    assert.throws(() => buildSessionDeletePreview(session), unsupported);
    await assert.rejects(
      sessionsService.deleteOrArchiveSessionById('windows-session-1', ownerId, { force: true, confirmation }),
      unsupported,
    );
  });
  assert.ok(sessionsDb.getSessionById('windows-session-1'));
  assert.ok(fs.existsSync(transcript));
});

test('a project with conversations refuses; one without them can still be deleted', async () => {
  const full = await projectWith('full', 'windows-session-2');
  const empty = await projectWith('empty');
  const confirm = buildProjectDeletePreview(full.project).confirmPhrase;
  await onSimulatedWindows(async () => {
    assert.throws(() => buildProjectDeletePreview(full.project), unsupported);
    await assert.rejects(deleteOrArchiveProject(full.project.project_id, true,
      { actorUserId: ownerId, reason: 'user_project', confirm }), unsupported);
    await deleteOrArchiveProject(empty.project.project_id, true, {
      actorUserId: ownerId, reason: 'user_project', confirm: buildProjectDeletePreview(empty.project).confirmPhrase,
    });
  });
  assert.ok(projectsDb.getProjectById(full.project.project_id));
  assert.ok(sessionsDb.getSessionById('windows-session-2'));
  assert.equal(projectsDb.getProjectById(empty.project.project_id), null);
});

test('the search stream says the search is unsupported instead of ending with no matches', async () => {
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/providers/search/sessions?q=needle`;
  const read = async () => (await fetch(url)).text();
  assert.equal(await onSimulatedWindows(read),
    'event: error\ndata: {"error":"Search failed","code":"platform_feature_unsupported"}\n\n');
  assert.match(await read(), /event: done/);
});
