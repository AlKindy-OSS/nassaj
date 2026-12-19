/**
 * T-2161 (ADR-244): which forbidden project roots an admin may unlock for
 * read-only browsing, and the harness `daemon/` store.
 *
 * Unlockable: reason 'secret' only because the root CONTAINS a secret location
 * (nassaj-core behind ~/.claude holds `.credentials.json`). Never: a root that
 * is or holds the home, one that is or lies inside a secret location, or an
 * ordinary root. Fixtures under /var/tmp with a throwaway $HOME.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { after, before } from 'node:test';

import {
  classifySecretPath,
  findForbiddenProjectRootReason,
  isSecretPath,
  isUnlockableProtectedRoot,
  resetSecretPathGuardCache,
} from '@/shared/secret-path-guard.js';
import { openReadableProjectFile, resolveReadPathInProject } from '../utils/path-guard.js';

let sandbox = '';
let home = '';
let core = '';
const saved: Record<string, string | undefined> = {};

function put(root: string, relative: string, content: string): string {
  const target = path.join(root, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  return target;
}

before(() => {
  sandbox = fs.realpathSync(fs.mkdtempSync(path.join('/var/tmp', 'unlockable-root-')));
  home = path.join(sandbox, 'home');
  core = path.join(home, 'nassaj-core');
  put(core, '.credentials.json', '{}');
  put(core, 'CLAUDE.md', 'rules');
  put(core, 'daemon/control.key', 'a8F3kQ9zR2mX7vL1pW4tY6uB0nC5dE8g');
  put(home, '.ssh/keys/id_ed25519', 'PRIVATE');
  put(home, '.cloudflared/cert.pem', 'x');
  put(home, 'Project/app/README.md', 'app');
  fs.symlinkSync(core, path.join(home, '.claude'));
  for (const key of ['HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME']) saved[key] = process.env[key];
  process.env.HOME = home;
  delete process.env.CLAUDE_CONFIG_DIR;
  delete process.env.CODEX_HOME;
  resetSecretPathGuardCache();
});

after(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetSecretPathGuardCache();
  if (sandbox) fs.rmSync(sandbox, { recursive: true, force: true });
});

test('a root that only contains a secret location is unlockable', () => {
  assert.equal(findForbiddenProjectRootReason(core), 'secret');
  assert.equal(isUnlockableProtectedRoot(core), true);
});

test('home, secret-location and ordinary roots are never unlockable', () => {
  const cases: Array<[string, 'home' | 'secret' | null]> = [
    [home, 'home'],
    [sandbox, 'home'],
    [path.join(home, '.ssh'), 'secret'],
    [path.join(home, '.ssh', 'keys'), 'secret'],
    [path.join(home, '.cloudflared'), 'secret'],
    [path.join(home, '.claude'), 'secret'],
    [path.join(core, 'daemon'), null],
    [path.join(home, 'Project', 'app'), null],
    ['', null],
  ];
  for (const [root, reason] of cases) {
    assert.equal(findForbiddenProjectRootReason(root), reason, root);
    assert.equal(isUnlockableProtectedRoot(root), false, root);
  }
});

test('daemon/ below a harness home is a service secret, through either spelling', () => {
  for (const base of [core, path.join(home, '.claude')]) {
    assert.equal(classifySecretPath(path.join(base, 'daemon', 'control.key')), 'service', base);
    assert.equal(classifySecretPath(path.join(base, 'daemon')), 'service', base);
    assert.equal(isSecretPath(path.join(base, 'daemon', 'control.key')), true, base);
  }
  assert.equal(classifySecretPath(path.join(home, 'Project', 'app', 'daemon', 'x.txt')), null,
    'a daemon/ folder outside a harness home is ordinary');
  assert.equal(classifySecretPath(path.join(home, 'Project', 'app', 'daemon', 'x.key')), 'project',
    'B-1581: a private key there is a project secret by name, not a service one');
});

test('.playwright-mcp/ below a harness home is a service secret (browser logs may hold tokens)', () => {
  for (const base of [core, path.join(home, '.claude')]) {
    assert.equal(classifySecretPath(path.join(base, '.playwright-mcp', 'console.log')), 'service', base);
    assert.equal(classifySecretPath(path.join(base, '.playwright-mcp')), 'service', base);
  }
});

test('the read guard opens an unlockable root only when asked, never as an overlay or for a home root', async () => {
  assert.equal((await resolveReadPathInProject(core, 'CLAUDE.md')).code, 'FORBIDDEN_ROOT');
  const opened = await openReadableProjectFile(core, 'CLAUDE.md', { protectedRootUnlocked: true });
  assert.equal(opened.valid, true);
  if (opened.valid) await opened.handle.close();
  assert.equal((await resolveReadPathInProject(core, 'CLAUDE.md',
    { protectedRootUnlocked: true, trustedOverlayRoot: true })).code, 'FORBIDDEN_ROOT');
  assert.equal((await resolveReadPathInProject(home, 'Project/app/README.md',
    { protectedRootUnlocked: true })).code, 'FORBIDDEN_ROOT');
  for (const file of ['.credentials.json', 'daemon/control.key']) {
    const refused = await openReadableProjectFile(core, file,
      { protectedRootUnlocked: true, confirmSecret: true, secretReader: true });
    assert.equal(refused.code, 'SECRET_PATH', file);
  }
});
