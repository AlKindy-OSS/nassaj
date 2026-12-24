/**
 * T-2260: a member home or an extra Codex key created AFTER the server started still has its chat
 * history. Real router, watcher, synchronizer and repositories in a sandboxed HOME, throwaway DB.
 * Runner: node:test (TMPDIR=/var/tmp).
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

// eslint-disable-next-line boundaries/no-unknown -- the shared HTTP harness of the credential suites.
import { createCredentialsApi } from '@/routes/__tests__/credentials-api.harness.js';

const api = await createCredentialsApi('late-home', { providerRoutes: true });
const { call, member, flag, addKey, database, sandbox, home, userConfigDir } = api;
const { participantsDb, sessionsDb } = database;
const { codexCredentialHome } = await import('@/services/isolation/credential-extras.js');
const { provisionUserDirs } = await import('@/services/isolation/provision-user-dirs.js');
const { initializeSessionsWatcher, closeSessionsWatcher } = await import('@/modules/providers/services/sessions-watcher.service.js');
// eslint-disable-next-line boundaries/no-unknown -- the leaf event under test.
const { noteTranscriptHome } = await import('@/services/transcript-home-events.js');

const PROJECT = path.join(sandbox, 'project');

before(async () => {
  fs.mkdirSync(PROJECT, { recursive: true });
  process.env.NASSAJ_UNIFIED_VENDOR_KEYS = '1';
  member('early');
  await initializeSessionsWatcher({ startUsageBackfill: async () => undefined, scheduleUsageIngestion: async () => undefined });
});
after(async () => {
  await closeSessionsWatcher();
  flag(false);
  delete process.env.NASSAJ_UNIFIED_VENDOR_KEYS;
  await api.close();
});

/** Writes the rollout of one finished turn the way Codex does, in `codexHome`. */
function writeRollout(codexHome: string, sessionId: string): string {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, '0');
  const dir = path.join(codexHome, 'sessions', String(now.getFullYear()), pad(now.getMonth() + 1), pad(now.getDate()));
  const file = path.join(dir, `rollout-${now.toISOString().slice(0, 19).replaceAll(':', '-')}-${sessionId}.jsonl`);
  const timestamp = now.toISOString();
  const message = (role: string, type: string, text: string) => ({ timestamp, type: 'response_item', payload: { type: 'message', role, content: [{ type, text }] } });
  const records = [
    { timestamp, type: 'session_meta', payload: { id: sessionId, cwd: PROJECT, source: 'exec', thread_source: 'user' } },
    message('user', 'input_text', 'hello late home'),
    message('assistant', 'output_text', 'reply from the late home'),
  ];
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, records.map((record) => `${JSON.stringify(record)}\n`).join(''));
  return file;
}

/** What the launch path records for a new chat before its transcript is known. */
function recordLaunch(user: number): string {
  const sessionId = crypto.randomUUID();
  sessionsDb.insertDiscoveredSession({ sessionId, provider: 'codex', projectPath: PROJECT });
  participantsDb.recordSpawn(sessionId, user, { provider: 'codex', projectPath: PROJECT });
  return sessionId;
}

const history = (user: number, sessionId: string, query = '') => call(user, 'GET', `/api/providers/sessions/${sessionId}/messages${query}`);

async function assertReadable(user: number, sessionId: string): Promise<void> {
  const answer = await history(user, sessionId);
  assert.equal(answer.status, 200, answer.text);
  assert.ok(answer.text.includes('reply from the late home'), answer.text);
}

describe('history of a Codex home that appeared after the start', () => {
  it('flag off: the first account of a member created while the server runs', async () => {
    const user = member('late');
    provisionUserDirs(user);
    const sessionId = recordLaunch(user);
    const file = writeRollout(userConfigDir(user, '.codex'), sessionId);
    await assertReadable(user, sessionId);
    assert.equal(sessionsDb.getSessionById(sessionId)?.jsonl_path, file);
  });

  it('flag on: an extra key added while the server runs, for its owner and for a grantee', async () => {
    flag(true);
    try {
      const [owner, grantee] = [member('key-owner'), member('key-grantee')];
      const id = await addKey(owner, 'codex', 'Late key', 'sk-codex-late');
      assert.equal((await call(owner, 'PUT', `/${id}/grantees`, { userIds: [grantee] })).status, 200);
      assert.equal((await call(grantee, 'PUT', '/api/credential-defaults/codex', { credentialId: id })).status, 200);
      for (const user of [owner, grantee]) {
        const sessionId = recordLaunch(user);
        writeRollout(codexCredentialHome(owner, id), sessionId);
        await assertReadable(user, sessionId);
      }
    } finally { flag(false); }
  });

  it('a stranger\'s home is never searched', async () => {
    const [user, stranger] = [member('searcher'), member('stranger')];
    const sessionId = recordLaunch(user);
    writeRollout(userConfigDir(stranger, '.codex'), sessionId);
    const answer = await history(user, sessionId);
    assert.equal(answer.text.includes('reply from the late home'), false);
    assert.equal(sessionsDb.getSessionById(sessionId)?.jsonl_path ?? null, null);
  });
});

describe('a home named by a run is watched from then on', () => {
  it('its next rollout is indexed with no history request', async () => {
    const user = member('watched-late');
    provisionUserDirs(user);
    const codexHome = userConfigDir(user, '.codex');
    await noteTranscriptHome('codex', path.join(codexHome, 'sessions'));
    const sessionId = recordLaunch(user);
    const file = writeRollout(codexHome, sessionId);
    const deadline = Date.now() + 5_000;
    while (!sessionsDb.getSessionById(sessionId)?.jsonl_path && Date.now() < deadline) await new Promise((resolve) => { setTimeout(resolve, 50); });
    assert.equal(sessionsDb.getSessionById(sessionId)?.jsonl_path, file);
  });

  it('Claude needs none: a late member writes into the shared, already watched projects tree', () => {
    const user = member('claude-late');
    provisionUserDirs(user);
    fs.mkdirSync(path.join(home, '.claude', 'projects'), { recursive: true });
    assert.equal(fs.realpathSync(path.join(userConfigDir(user, '.claude'), 'projects')), fs.realpathSync(path.join(home, '.claude', 'projects')));
  });
});
