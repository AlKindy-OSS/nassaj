// B-1349: FIRST import — HOME becomes a /var/tmp sandbox before anything reads it.
import '@/shared/__tests__/sandbox-home.js';
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, test } from 'node:test';

import { makeFixtureRoot, removeFixture, writeFixtureFile } from '../snapshot/__tests__/fixtures.js';

import { openCodeInstallRootLayout } from './install-root.js';

const root = makeFixtureRoot();
after(() => removeFixture(root));

const isMismatch = (e: unknown) => (e as { code?: string }).code === 'SNAPSHOT_LAYOUT_MISMATCH';

test('the official `<home>/.opencode/bin/opencode` resolves to the whole install root', () => {
  const binary = path.join(root, 'home', '.opencode', 'bin', 'opencode');
  writeFixtureFile(binary, 'opencode 1.19.6', 0o755);
  assert.deepEqual(openCodeInstallRootLayout(binary), {
    layout: 'npm-prefix', linkMode: 'copy', binaryPath: binary,
    packageDir: path.join(root, 'home', '.opencode'), symlinks: [],
  });
});

test('any other binary file name in the same bin directory is a layout mismatch', () => {
  for (const name of ['opencode2', 'claude', 'dsh', 'opencode-ai']) {
    const binary = path.join(root, 'home', '.opencode', 'bin', name);
    writeFixtureFile(binary, 'x', 0o755);
    assert.throws(() => openCodeInstallRootLayout(binary), isMismatch, name);
  }
});

test('the right file name outside the official layout is a layout mismatch', () => {
  for (const binary of [
    path.join(root, 'npm', 'bin', 'opencode'),
    path.join(root, 'home', '.opencode', 'opencode'),
    path.join('.opencode', 'bin', 'opencode'),
  ]) {
    if (path.isAbsolute(binary)) writeFixtureFile(binary, 'x', 0o755);
    assert.throws(() => openCodeInstallRootLayout(binary), isMismatch, binary);
  }
});
