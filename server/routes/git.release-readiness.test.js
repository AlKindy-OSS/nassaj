import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';

import express from 'express';

import { projectReleaseReadiness } from '../services/project-release-readiness.js';

function fixture(t) {
  const home = mkdtempSync(path.join(tmpdir(), 'nassaj-readiness-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = path.join(home, 'Project', 'nassaj-dev');
  const parent = path.join(home, '.nassaj-release-work');
  mkdirSync(root, { recursive: true });
  mkdirSync(parent, { mode: 0o700 });
  const git = (...args) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.org', ...args],
    { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: home } }).trim();
  git('init', '-q', '-b', 'main');
  git('commit', '-q', '--allow-empty', '-m', 'baseline');
  git('tag', 'v1.0.0.0');
  const manifest = path.join(root, 'package.json');
  const version = '1.0.0.1';
  writeFileSync(manifest, JSON.stringify({ version }));
  git('add', 'package.json');
  git('commit', '-q', '-m', 'candidate');
  const checkedAt = Date.now();
  const proof = {
    schema: 'nassaj-project-readiness/v1', product: 'nassaj-dev',
    previousTagSha: git('rev-parse', 'HEAD~1'), sha: git('rev-parse', 'HEAD'),
    treeOid: git('rev-parse', 'HEAD^{tree}'), version, previousTag: 'v1.0.0.0',
    checkedAt, expiresAt: checkedAt + 60000,
  };
  const file = path.join(parent, 'project-readiness.json');
  const write = patch => writeFileSync(file, JSON.stringify({ ...proof, ...patch }), { mode: 0o600 });
  return { home, root, git, manifest, proof, write, file };
}

async function remoteStatus(t, { home, root }) {
  const alias = path.join(home, 'alias');
  symlinkSync(root, alias);
  mock.module('@/modules/database/index.js', {
    namedExports: {
      projectsDb: {
        isProjectVisibleToUser: id => id !== 'private',
        getProjectPathById: id => id === 'alias' ? alias : root,
      },
      userDb: {}, githubTokensDb: {},
    },
  });
  mock.module('@/claude-sdk.js', { namedExports: { queryClaudeSDK: async () => undefined } });
  mock.module('@/cursor-cli.js', { namedExports: { spawnCursor: async () => undefined } });
  mock.module('@/services/isolation/credential-gate.js', {
    namedExports: { admitCredentialTurn: () => null, credentialNotLinkedPayload: () => null },
  });
  mock.module('../services/project-release-readiness.js', {
    namedExports: { projectReleaseReadiness: args => projectReleaseReadiness({ ...args, home }) },
  });
  const app = express();
  let actor;
  app.use((req, res, next) => {
    req.user = { id: 1, role: actor };
    next();
  });
  app.use('/api/git', (await import('./git.js')).default);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => server.close());
  return async (role = 'owner', project = 'product') => {
    actor = role;
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/git/remote-status?project=' + project);
    assert.equal(response.status, project === 'private' ? 404 : 200);
    const body = await response.json();
    assert.equal(body.sha, undefined);
    return body.releaseReadyVersion;
  };
}

test('GET remote-status shows release readiness only for the visible, trusted project and owner', async t => {
  const product = fixture(t);
  const { git, manifest, proof, write, file } = product;
  const { version, checkedAt } = proof;
  const read = await remoteStatus(t, product);
  assert.equal(await read(), undefined);
  write({});
  assert.equal(await read(), version);
  assert.equal(await read('admin'), undefined);
  assert.equal(await read('owner', 'alias'), undefined);
  assert.equal(await read('owner', 'private'), undefined);
  chmodSync(file, 0o644);
  assert.equal(await read(), undefined);
  chmodSync(file, 0o600);
  for (const patch of [
    { expiresAt: checkedAt - 1 }, { checkedAt: checkedAt + 120000 },
    { version: '1.0.0.2' }, { treeOid: proof.sha }, { previousTagSha: proof.sha },
    { product: 'untrusted' }, { schema: null }, { expiresAt: checkedAt + 900001 },
    { sha: git('rev-parse', 'HEAD~1') }, { data: 'x'.repeat(4096) },
  ]) {
    write(patch);
    assert.equal(await read(), undefined);
  }
  write({});
  writeFileSync(manifest, '{}');
  assert.equal(await read(), undefined);
  git('add', 'package.json');
  assert.equal(await read(), undefined);
  writeFileSync(manifest, JSON.stringify({ version }));
  git('add', 'package.json');
  assert.equal(await read(), version);
  git('tag', 'v' + version);
  assert.equal(await read(), undefined);
});
