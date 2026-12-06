/**
 * read-regular-file-sync (T-2128 qa round 1, HIGH 1): a synchronous read on the server's
 * event loop must never stall on a FIFO, a directory or a huge file. Each refusal runs in a
 * child process with a short timeout, so a regression fails here instead of hanging the run.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';

import { MAX_CONFIG_FILE_BYTES, readRegularFileSync, readRegularTextSync } from './read-regular-file-sync.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'read-regular-')));
after(() => fs.rmSync(root, { recursive: true, force: true }));

/** Runs readRegularFileSync(file) in a child; returns the error code it threw (or 'ok') and the time taken. */
function readInChild(file: string, followLink = false): { code: string; ms: number } {
  const module = path.join(HERE, 'read-regular-file-sync.js');
  const code = `import { readRegularFileSync } from ${JSON.stringify(module)};
    try { readRegularFileSync(${JSON.stringify(file)}, { followLink: ${followLink} }); console.log('ok'); }
    catch (error) { console.log(error.code ?? 'unknown'); }`;
  const started = Date.now();
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code],
    { encoding: 'utf8', timeout: 5_000, killSignal: 'SIGKILL' });
  return { code: result.signal ? `killed:${result.signal}` : result.stdout.trim(), ms: Date.now() - started };
}

test('a regular file is read whole, as bytes and as text', () => {
  const file = path.join(root, 'plain.json');
  fs.writeFileSync(file, '{"a":1}\n');
  assert.equal(readRegularFileSync(file).toString('utf8'), '{"a":1}\n');
  assert.equal(readRegularTextSync(file), '{"a":1}\n');
});

test('a FIFO is refused at once, never read', () => {
  const fifo = path.join(root, 'hooks.fifo');
  execFileSync('mkfifo', [fifo]);
  const { code, ms } = readInChild(fifo);
  assert.equal(code, 'NOT_A_REGULAR_FILE');
  assert.ok(ms < 4_000, `took ${ms} ms`);
});

test('a directory is refused', () => {
  const dir = path.join(root, 'a-dir');
  fs.mkdirSync(dir);
  assert.throws(() => readRegularFileSync(dir), { code: 'NOT_A_REGULAR_FILE' });
});

test('a file over the 1 MiB cap is refused without being read', () => {
  const big = path.join(root, 'big.json');
  fs.writeFileSync(big, Buffer.alloc(MAX_CONFIG_FILE_BYTES + 1, 0x20));
  assert.equal(MAX_CONFIG_FILE_BYTES, 1024 * 1024);
  const { code, ms } = readInChild(big);
  assert.equal(code, 'FILE_TOO_LARGE');
  assert.ok(ms < 4_000, `took ${ms} ms`);
});

test('a symlink is refused unless the caller follows links; a link to a FIFO is refused either way', () => {
  const target = path.join(root, 'target.json');
  fs.writeFileSync(target, '{}');
  const link = path.join(root, 'link.json');
  fs.symlinkSync(target, link);
  assert.throws(() => readRegularFileSync(link), { code: 'ELOOP' });
  assert.equal(readRegularTextSync(link, { followLink: true }), '{}');
  const fifo = path.join(root, 'linked.fifo');
  execFileSync('mkfifo', [fifo]);
  const fifoLink = path.join(root, 'fifo-link.json');
  fs.symlinkSync(fifo, fifoLink);
  assert.equal(readInChild(fifoLink, true).code, 'NOT_A_REGULAR_FILE');
});

test('a missing file keeps ENOENT so callers can tell absent from refused', () => {
  assert.throws(() => readRegularFileSync(path.join(root, 'nope.json')), { code: 'ENOENT' });
});
