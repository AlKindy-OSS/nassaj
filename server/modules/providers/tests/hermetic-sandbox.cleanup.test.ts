/**
 * hermetic-sandbox.cleanup.test.ts — B-2177. A test process that imports the
 * sandbox must leave nothing in /var/tmp, whether or not it calls
 * `removeSandbox`, and whether it ends normally, by `process.exit` or by an error.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const helper = pathToFileURL(path.resolve('server/modules/providers/tests/helpers/hermetic-sandbox.ts')).href;

/** Runs `body` in a process that imported the sandbox; returns its root and exit code. */
function runWithSandbox(body: string): { root: string; status: number | null } {
  const program = `
    const fs = await import('node:fs');
    const sandbox = await import(${JSON.stringify(helper)});
    fs.writeSync(1, sandbox.sandboxRoot);
    fs.writeFileSync(sandbox.sandboxRoot + '/late.txt', 'x');
    ${body}
  `;
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', program], { encoding: 'utf8' });
  assert.match(result.stdout, /\/hermetic-test-[^/]+$/, result.stderr);
  return { root: result.stdout, status: result.status };
}

const endings: Array<[name: string, body: string, status: number]> = [
  ['a process that never calls removeSandbox', '', 0],
  ['process.exit, as --test-force-exit does', 'process.exit(3);', 3],
  ['an uncaught error', 'throw new Error("boom");', 1],
  ['a write after removeSandbox', 'sandbox.removeSandbox(); fs.mkdirSync(sandbox.sandboxHome, { recursive: true });', 0],
];

for (const [name, body, status] of endings) {
  test(`the sandbox is gone after ${name}`, () => {
    const outcome = runWithSandbox(body);
    assert.equal(outcome.status, status);
    assert.equal(fs.existsSync(outcome.root), false, `${outcome.root} was left behind`);
  });
}
