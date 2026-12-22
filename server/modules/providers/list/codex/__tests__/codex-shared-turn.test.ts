import '@/shared/__tests__/sandbox-home.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { userConfigDir } from '@/services/isolation/provision-user-dirs.js';

import { createSharedTurn } from '../codex-shared-turn.js';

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
  const start = () => createSharedTurn(() => grant, { sessionId, projectPath, cwd:projectPath, userId:22, writer });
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

test('preserves a rotated writer login without overwriting concurrent account changes', async () => {
  const sessionId = '22222222-1111-4111-8111-111111111111';
  const writer = userConfigDir(42, '.codex');
  const owner = userConfigDir(43, '.codex');
  const jsonlPath = path.join(owner, 'sessions/2026/12/21/rollout-2026-12-21T12-00-00-' + sessionId + '.jsonl');
  fs.mkdirSync(path.dirname(jsonlPath), { recursive:true });
  fs.mkdirSync(writer, { recursive:true });
  const projectPath = '/example';
  fs.writeFileSync(jsonlPath, JSON.stringify({ type:'session_meta', payload:{id:sessionId,cwd:projectPath} }) + '\n');
  const grant = { ownerId:43,userId:42,sessionId,projectPath,jsonlPath };
  const make = () => createSharedTurn(() => grant, { sessionId,projectPath,cwd:projectPath,userId:42,writer });
  const auth = path.join(writer, 'auth.json');
  const claims = Buffer.from(JSON.stringify({ exp: 4102444800,
    'https://api.openai.com/auth': {chatgpt_account_id:'fixture'} })).toString('base64url');
  const fixture = (day:number) => JSON.stringify({ tokens:{ account_id:'fixture', access_token:['test',claims,day].join('.'),
    refresh_token:'refresh'+day, id_token:'id'+day }, last_refresh:'2020-12-0'+day+'T00:00:00Z' });
  fs.writeFileSync(auth, fixture(1));
  const first = make();
  fs.writeFileSync(path.join(first.home,'auth.json'), fixture(2));
  await first.finish();
  assert.deepEqual(JSON.parse(fs.readFileSync(auth,'utf8')), JSON.parse(fixture(2)));
  const second = make();
  fs.writeFileSync(path.join(second.home,'auth.json'), fixture(3));
  fs.writeFileSync(auth, fixture(4));
  await second.finish();
  assert.equal(fs.readFileSync(auth,'utf8'), fixture(4));
  for (const data of ['broken', fixture(5).replace('fixture', 'other'), fixture(5).replace(claims,'bad')]) {
    const trial = make();
    fs.writeFileSync(path.join(trial.home,'auth.json'), data);
    await trial.finish();
    assert.equal(fs.existsSync(trial.home), false);
    assert.equal(fs.readFileSync(auth,'utf8'), fixture(4));
  }
});

test('rejects mismatched headers, hardlinks and replacement during shared turn linking', t => {
  const sessionId = '33333333-1111-4111-8111-111111111111';
  const writer = userConfigDir(52, '.codex');
  const owner = userConfigDir(53, '.codex');
  const jsonlPath = path.join(owner, 'sessions/2026/12/21/rollout-2026-12-21T12-00-00-' + sessionId + '.jsonl');
  const projectPath = '/example';
  const grant = { ownerId: 53, userId: 52, sessionId, projectPath, jsonlPath };
  const start = () => createSharedTurn(() => grant, { ...grant, cwd: projectPath, writer });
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
