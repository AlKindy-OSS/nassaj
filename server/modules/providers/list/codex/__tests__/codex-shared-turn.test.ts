import '@/shared/__tests__/sandbox-home.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { writeJsonObjectAtomic } from '@/modules/providers/shared/credentials/atomic-json-file.js';
import { ownCredentialHandle } from '@/services/isolation/credential-choice.js';
import { userConfigDir } from '@/services/isolation/provision-user-dirs.js';

import { createSharedTurn } from '../codex-shared-turn.js';

/** What openai-codex.js passes for a writer on their own account. */
const own = (userId: number) => ({ credential: ownCredentialHandle(userId, 'codex'), credentialHome: userConfigDir(userId, '.codex') });

test('B-2139: only the home the admitted credential names is read, whatever path the launch carries', () => {
  const sessionId = '44444444-1111-4111-8111-111111111111';
  for (const id of [62, 63]) {
    fs.mkdirSync(userConfigDir(id, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(userConfigDir(id, '.codex'), 'auth.json'), 'login of ' + id);
  }
  const projectPath = '/example';
  const jsonlPath = path.join(userConfigDir(63, '.codex'), 'sessions/2026/12/21/rollout-2026-12-21T12-00-00-' + sessionId + '.jsonl');
  fs.mkdirSync(path.dirname(jsonlPath), { recursive: true });
  fs.writeFileSync(jsonlPath, JSON.stringify({ type: 'session_meta', payload: { id: sessionId, cwd: projectPath } }) + '\n');
  const grant = { ownerId: 63, userId: 62, sessionId, projectPath, jsonlPath };
  const start = (account: object) => createSharedTurn(() => grant, { ...grant, cwd: projectPath, ...own(62), ...account });
  start({}).cleanup();
  const mine = ownCredentialHandle(62, 'codex')!;
  const ungranted = { ...mine, ownerId: 63, principalId: 63, credentialId: 'p63-codex', grantedBy: 63 };
  for (const refused of [
    { credentialHome: userConfigDir(63, '.codex') },
    { credential: null },
    own(63),
    { credential: { ...mine, ownerId: 63 }, credentialHome: userConfigDir(63, '.codex') },
    { credential: ungranted, credentialHome: userConfigDir(63, '.codex') },
  ]) assert.throws(() => start(refused), /CODEX_SHARED_RESUME_UNSAFE/u, JSON.stringify(refused));
  assert.deepEqual(fs.readdirSync(path.join(userConfigDir(62, ''), '.codex-shared-turns')), []);
});

test('isolates the index and writer auth, verifies ownership and path before sending and removes the link', () => {
  const sessionId = '11111111-1111-4111-8111-111111111111';
  const writer = userConfigDir(22, '.codex');
  const owner = userConfigDir(33, '.codex');
  const rel = 'sessions/2026/12/21/rollout-2026-12-21T12-00-00-' + sessionId + '.jsonl';
  const jsonlPath = path.join(owner, rel);
  fs.mkdirSync(path.dirname(jsonlPath), { recursive: true });
  fs.mkdirSync(writer, { recursive: true });
  fs.writeFileSync(path.join(owner, 'auth.json'), 'owner');
  fs.writeFileSync(path.join(writer, 'auth.json'), 'writer');
  const projectPath = '/example';
  const meta = JSON.stringify({ type:'session_meta', payload:{ id: sessionId, cwd:projectPath } }) + '\n';
  fs.writeFileSync(jsonlPath, meta);
  const grant = { ownerId:33, userId:22, jsonlPath, sessionId, projectPath };
  const start = () => createSharedTurn(() => grant, { sessionId, projectPath, cwd:projectPath, userId:22, ...own(22) });
  const run = start();
  try {
    assert.equal(fs.statSync(run.home).mode & 0o777, 0o700);
    assert.equal(fs.readFileSync(path.join(run.home, 'auth.json'), 'utf8'), 'writer');
    assert.equal(fs.realpathSync(path.join(run.home, rel)), jsonlPath);
    assert.throws(() => run.resumed('different', jsonlPath));
    run.resumed(sessionId, jsonlPath);
    assert.equal(fs.existsSync(path.join(run.home, rel)), false);
    run.verify();
    grant.ownerId = 55;
    assert.throws(() => run.verify());
    grant.ownerId = 33;
    fs.renameSync(jsonlPath, jsonlPath + '.bak');
    fs.writeFileSync(jsonlPath, meta);
    assert.throws(() => run.verify());
  } finally { run.cleanup(); }
  assert.equal(fs.existsSync(run.home), false);
  assert.deepEqual(fs.readdirSync(writer), ['auth.json']);
  fs.unlinkSync(jsonlPath);
  fs.symlinkSync(jsonlPath + '.bak', jsonlPath);
  assert.throws(start);
});

/** A chat of member `owner` that member `writer` may continue, with the login file the turn runs on. */
function sharedChat(writer: number, owner: number, sessionId: string) {
  const projectPath = '/example';
  const jsonlPath = path.join(userConfigDir(owner, '.codex'), 'sessions/2026/12/21/rollout-2026-12-21T12-00-00-' + sessionId + '.jsonl');
  fs.mkdirSync(path.dirname(jsonlPath), { recursive: true });
  fs.mkdirSync(userConfigDir(writer, '.codex'), { recursive: true });
  fs.writeFileSync(jsonlPath, JSON.stringify({ type: 'session_meta', payload: { id: sessionId, cwd: projectPath } }) + '\n');
  const grant = { ownerId: owner, userId: writer, sessionId, projectPath, jsonlPath };
  return {
    auth: path.join(userConfigDir(writer, '.codex'), 'auth.json'),
    turns: path.join(userConfigDir(writer, ''), '.codex-shared-turns'),
    start: (authorize = () => grant) => createSharedTurn(authorize, { ...grant, cwd: projectPath, ...own(writer) }),
  };
}

test('B-2139: a refresh in the turn and another change of the account\'s file meanwhile are both kept', () => {
  const { auth, start } = sharedChat(42, 43, '22222222-1111-4111-8111-111111111111');
  const read = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(auth, JSON.stringify({ OPENAI_API_KEY: null, tokens: { refresh_token: 'rt-1' } }));
  const run = start();
  // What codex-credentials.writer.ts does for a key added meanwhile: another file under the same name.
  writeJsonObjectAtomic(auth, { ...read(auth), OPENAI_API_KEY: 'sk-synthetic' });
  // What Codex does on a refresh: reads the login of its home again and writes it back.
  const mine = path.join(run.home, 'auth.json');
  fs.writeFileSync(mine, JSON.stringify({ ...read(mine), tokens: { refresh_token: 'rt-2' } }));
  run.cleanup();
  assert.deepEqual(read(auth), { OPENAI_API_KEY: 'sk-synthetic', tokens: { refresh_token: 'rt-2' } });
});

test('B-2139: a finished, failed or dead turn removes the link to the login, never the login', () => {
  const { auth, turns, start } = sharedChat(72, 73, '55555555-1111-4111-8111-111111111111');
  fs.writeFileSync(auth, 'login', { mode: 0o600 });
  const { ino } = fs.statSync(auth);
  const intact = (what: string) => {
    assert.deepEqual(fs.readdirSync(turns), [], what);
    assert.equal(fs.readFileSync(auth, 'utf8'), 'login', what);
    assert.equal(fs.statSync(auth).ino, ino, what);
  };
  const run = start();
  assert.equal(fs.readlinkSync(path.join(run.home, 'auth.json')), auth);
  run.cleanup();
  intact('finished');
  let asked = 0;
  assert.throws(() => start(() => {
    if ((asked += 1) > 1) throw new Error('demoted');
    return { ownerId: 73, userId: 72, sessionId: '55555555-1111-4111-8111-111111111111', projectPath: '/example',
      jsonlPath: path.join(userConfigDir(73, '.codex'), 'sessions/2026/12/21/rollout-2026-12-21T12-00-00-55555555-1111-4111-8111-111111111111.jsonl') };
  }), /demoted/u);
  intact('failed after the login was linked');
  // A turn of a server process that died without cleaning up, swept by the next one.
  const { pid } = spawnSync('true');
  const dead = path.join(turns, `turn-${pid}-abcdef`);
  fs.mkdirSync(dead);
  fs.symlinkSync(auth, path.join(dead, 'auth.json'));
  start().cleanup();
  intact('swept');
});

test('B-2139: the login must be the account\'s own plain file, and still be linked when the turn starts', () => {
  const { auth, turns, start } = sharedChat(82, 83, '66666666-1111-4111-8111-111111111111');
  const none = start();
  assert.equal(fs.lstatSync(path.join(none.home, 'auth.json'), { throwIfNoEntry: false }), undefined, 'an account without a login file');
  none.verify();
  none.cleanup();
  fs.writeFileSync(auth + '.real', 'login');
  fs.symlinkSync(auth + '.real', auth);
  assert.throws(() => start(), /CODEX_SHARED_RESUME_UNSAFE/u, 'a link');
  fs.unlinkSync(auth);
  fs.linkSync(auth + '.real', auth);
  assert.throws(() => start(), /CODEX_SHARED_RESUME_UNSAFE/u, 'a second name');
  fs.unlinkSync(auth + '.real');
  const replaced = start();
  const mine = path.join(replaced.home, 'auth.json');
  fs.unlinkSync(mine);
  fs.writeFileSync(mine, 'another login');
  assert.throws(() => replaced.verify(), 'the link was replaced');
  replaced.cleanup();
  const gone = start();
  fs.unlinkSync(auth);
  assert.throws(() => gone.verify(), 'the account logged out before the turn started');
  gone.cleanup();
  assert.deepEqual(fs.readdirSync(turns), []);
});

test('rejects mismatched headers, hardlinks and replacement during shared turn linking', t => {
  const sessionId = '33333333-1111-4111-8111-111111111111';
  const writer = userConfigDir(52, '.codex');
  const owner = userConfigDir(53, '.codex');
  const jsonlPath = path.join(owner, 'sessions/2026/12/21/rollout-2026-12-21T12-00-00-' + sessionId + '.jsonl');
  const projectPath = '/example';
  const grant = { ownerId: 53, userId: 52, sessionId, projectPath, jsonlPath };
  const start = () => createSharedTurn(() => grant, { ...grant, cwd: projectPath, ...own(52) });
  fs.mkdirSync(path.dirname(jsonlPath), { recursive: true });
  fs.mkdirSync(writer, { recursive: true });
  const write = (id: string, cwd: string) =>
    fs.writeFileSync(jsonlPath, JSON.stringify({ type: 'session_meta', payload: { id, cwd } }) + '\n');
  write('wrong', projectPath);
  assert.throws(start);
  write(sessionId, '/other');
  assert.throws(start);
  write(sessionId, projectPath);
  fs.linkSync(jsonlPath, jsonlPath + '.other');
  assert.throws(start);
  fs.unlinkSync(jsonlPath + '.other');
  const link = fs.symlinkSync;
  t.mock.method(fs, 'symlinkSync', (source: string, destination: string) => {
    fs.renameSync(jsonlPath, jsonlPath + '.original');
    write(sessionId, projectPath);
    link(source, destination);
  });
  assert.throws(start);
  assert.deepEqual(fs.readdirSync(path.join(path.dirname(writer), '.codex-shared-turns')), []);
});
