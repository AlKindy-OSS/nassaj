/**
 * T-2161 (ADR-244): tree pruning for an admin's unlocked protected root. With
 * `pruneServiceSecrets`, a service-secret entry (harness stores below a harness
 * home, the credentials file, daemon/) is listed `protected: true` without
 * children or metadata and never descended; without it nothing changes.
 * Fixtures under /var/tmp with a throwaway $HOME.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { after, before } from 'node:test';

import { resetSecretPathGuardCache } from '../shared/secret-path-guard.js';
import { buildProjectFileTreeResponse } from './file-tree.js';
import { buildPartialProjectFileTreeResponse } from './file-tree-partial.js';

let sandbox = '';
let core = '';
let savedHome;

before(() => {
  sandbox = fs.realpathSync(fs.mkdtempSync(path.join('/var/tmp', 't2161-tree-')));
  const home = path.join(sandbox, 'home');
  core = path.join(home, 'nassaj-core');
  const files = ['CLAUDE.md', 'hooks/guard.sh', '.credentials.json', 'projects/p1/s.jsonl', 'projects/p2/t.jsonl',
    'daemon/control.key', 'memory/notes.md', '.env'];
  for (const file of files) {
    fs.mkdirSync(path.dirname(path.join(core, file)), { recursive: true });
    fs.writeFileSync(path.join(core, file), 'x');
  }
  fs.symlinkSync(core, path.join(home, '.claude'));
  savedHome = process.env.HOME;
  process.env.HOME = home;
  resetSecretPathGuardCache();
});

after(() => {
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  resetSecretPathGuardCache();
  if (sandbox) fs.rmSync(sandbox, { recursive: true, force: true });
});

const byName = (items, name) => items.find((item) => item.name === name);

function countNodes(items) {
  return items.reduce((sum, item) => sum + 1 + (item.children ? countNodes(item.children) : 0), 0);
}

for (const [label, build] of [
  ['full tree', (options) => buildProjectFileTreeResponse(core, undefined, options)],
  ['partial tree', (options) => buildPartialProjectFileTreeResponse(core, undefined, options)],
]) {
  test(`${label}: service secrets are protected leaves; the rest is listed as usual`, async () => {
    const { status, body } = await build({ pruneServiceSecrets: true });
    assert.equal(status, 200);
    for (const name of ['projects', 'daemon']) {
      assert.deepEqual(byName(body, name), { name, path: path.join(core, name), type: 'directory', protected: true });
    }
    assert.deepEqual(byName(body, '.credentials.json'),
      { name: '.credentials.json', path: path.join(core, '.credentials.json'), type: 'file', protected: true });
    assert.equal(byName(body, 'CLAUDE.md').protected, undefined);
    assert.equal(byName(body, '.env').secretFile, true, 'a project secret stays a confirmable file');
    assert.equal(byName(byName(body, 'memory').children, 'notes.md').type, 'file');
    assert.equal(JSON.stringify(body).includes('jsonl'), false);
    assert.equal(countNodes(body), 9);
  });

  test(`${label}: without pruning the tree is unchanged`, async () => {
    const { body } = await build(undefined);
    assert.equal(byName(body, 'projects').protected, undefined);
    assert.equal(byName(body, 'projects').children.length, 2);
  });
}
