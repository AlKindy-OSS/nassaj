/**
 * B-1832 item 2: a process that opens the app database without DATABASE_PATH
 * (a sidecar whose env had the host secret stripped) must not create a fresh
 * database inside the code tree. Only an existing legacy file is honoured.
 *
 * Runs `getConnection()` in a child process outside the test runtime (which
 * deliberately keeps the in-repo scratch fallback), against a copy of the code
 * tree under /var/tmp: the legacy path is relative to connection.ts, and a real
 * checkout may legitimately hold a legacy database/auth.db.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { copyCodeTree } from '../../../tests/helpers/code-tree-copy.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/** Open the copy's connection with no DATABASE_PATH; returns the child's stdout. */
function openWithoutDatabasePath(root: string): string {
  const connection = path.join(root, 'server', 'modules', 'database', 'connection.ts');
  const script = `const { getConnection } = await import(${JSON.stringify(connection)});\n`
    + 'try { getConnection(); console.log("OPENED"); } catch (error) { console.log("REFUSED", error.message); }\n';
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    cwd: root,
    encoding: 'utf8',
    timeout: 60_000,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR,
      NODE_ENV: 'development',
      TSX_TSCONFIG_PATH: path.join(root, 'server', 'tsconfig.json'),
    },
  });
  return `${result.stdout}\n${result.stderr}`;
}

test('B-1832: getConnection without DATABASE_PATH refuses to create a database in the code tree', (context) => {
  const copy = copyCodeTree(REPO_ROOT);
  context.after(copy.cleanup);
  const output = openWithoutDatabasePath(copy.root);
  assert.equal(fs.existsSync(path.join(copy.root, 'database', 'auth.db')), false, output);
  assert.match(output, /REFUSED .*DATABASE_PATH/, output);
});

test('B-1832: an existing legacy code-tree database is still opened (old installs)', (context) => {
  const copy = copyCodeTree(REPO_ROOT);
  context.after(copy.cleanup);
  fs.mkdirSync(path.join(copy.root, 'database'));
  fs.writeFileSync(path.join(copy.root, 'database', 'auth.db'), '');
  const output = openWithoutDatabasePath(copy.root);
  assert.match(output, /^OPENED$/mu, output);
});
