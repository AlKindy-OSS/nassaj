/**
 * ADR-275 §4 (S4b): what the self-test concludes without a real OpenCode 2: a program that does
 * not start, or that serves its API without the password, failed; a node with no room for the
 * throwaway tree could not test. opencode2-self-test.real-binary.test.ts runs real builds.
 */
import { sandboxRoot } from '@/modules/providers/tests/helpers/hermetic-sandbox.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { runOpenCode2ParitySelfTest } from './self-test.js';

const run = (binary: string) => runOpenCode2ParitySelfTest(binary, { scratchParent: sandboxRoot, timeoutMs: 5_000 });

/** A stand-in `serve` whose request handler is `handler` (`req` and `res` in scope). */
function fakeServe(name: string, handler: string): string {
  const file = path.join(sandboxRoot, `serve-${name}.mjs`);
  fs.writeFileSync(file, `#!${process.execPath}
import http from 'node:http';
const server = http.createServer((req, res) => { ${handler} });
server.listen(0, '127.0.0.1', () => console.log('server listening on http://127.0.0.1:' + server.address().port));
`, { mode: 0o755 });
  return file;
}
const answering = (status: number) => fakeServe(String(status), `res.writeHead(${status}); res.end('{}');`);

test('a program that does not start failed', async () => {
  assert.deepEqual(await run('/bin/false'), { verdict: 'failed', check: 'start' });
});

test('an API that answers without the password failed', async () => {
  assert.deepEqual(await run(answering(200)), { verdict: 'failed', check: 'listener' });
});

test('a program that crashes on the first request failed', async () => {
  assert.deepEqual(await run(fakeServe('crash', 'process.exit(1);')), { verdict: 'failed', check: 'listener' });
});

test('a program that never answers failed', async () => {
  assert.deepEqual(await run(fakeServe('hang', '')), { verdict: 'failed', check: 'listener' });
});

test('a program that keeps its API closed but never loads the plugin failed', async () => {
  assert.deepEqual(await run(answering(401)), { verdict: 'failed', check: 'hello' });
});

test('no room for the throwaway tree: the test could not run', async () => {
  const result = await runOpenCode2ParitySelfTest('/bin/false', { scratchParent: path.join(sandboxRoot, 'missing') });
  assert.deepEqual(result, { verdict: 'not_run', check: 'scratch' });
});

test('nothing of the throwaway tree is left', () => {
  assert.deepEqual(fs.readdirSync(sandboxRoot).filter((name) => name.startsWith('nassaj-opencode2-selftest-')), []);
});
