import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { projectReleaseReadiness } from './project-release-readiness.js';

test('untrusted proof or caller never starts a Git check', async t => {
  const home = mkdtempSync(path.resolve('.readiness-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const projectPath = path.join(home, 'Project', 'nassaj-dev');
  const parent = path.join(home, '.nassaj-release-work');
  mkdirSync(path.join(projectPath, '.git'), { recursive: true, mode: 0o700 });
  mkdirSync(parent, { mode: 0o700 });
  const file = path.join(parent, 'project-readiness.json');
  const proof = {
    schema: 'nassaj-project-readiness/v1', product: 'nassaj-dev',
    previousTagSha: '1'.repeat(40), sha: '2'.repeat(40), treeOid: '3'.repeat(40),
    version: '1.0.0.1', previousTag: 'v1.0.0.0', checkedAt: Date.now(), expiresAt: Date.now() + 60000,
  };
  let calls = 0;
  const run = () => { calls++; throw new Error('no git expected'); };
  const read = overrides => projectReleaseReadiness({ home, projectPath, role: 'owner', run, ...overrides });
  const original = file + '.original';
  writeFileSync(original, JSON.stringify(proof), { mode: 0o600 });
  symlinkSync(original, file);
  assert.deepEqual(await read(), {});
  rmSync(file);
  writeFileSync(file, JSON.stringify(proof), { mode: 0o600 });
  assert.deepEqual(await read({ role: 'admin' }), {});
  assert.deepEqual(await read({ projectPath: projectPath + '/.git' }), {});
  writeFileSync(file, '{');
  assert.deepEqual(await read(), {});
  assert.equal(calls, 0);
});
