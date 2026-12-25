'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { awaitPreviousLauncher, isInstalling } = require('./instance.cjs');

const once = (child, event) => new Promise((resolve) => { child.once(event, resolve); });
const pipeName = () => (process.platform === 'win32' ? `\\\\.\\pipe\\nassaj-test-${randomUUID()}` : `\0nassaj-test-${randomUUID()}`);

test('a new launcher waits for the one before it, also when that one is killed', async (t) => {
  const pipe = pipeName();
  const source = `require(${JSON.stringify(require.resolve('./instance.cjs'))}).awaitPreviousLauncher(${JSON.stringify(pipe)})
    .then((held) => { console.log(held); setInterval(() => {}, 1000); })`;
  const previous = spawn(process.execPath, ['-e', source], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => previous.kill('SIGKILL'));
  await once(previous.stdout, 'data');
  assert.equal(await awaitPreviousLauncher(pipe, 500), false);
  const started = Date.now();
  setTimeout(() => previous.kill('SIGKILL'), 400);
  assert.equal(await awaitPreviousLauncher(pipe, 5000), true);
  assert.ok(Date.now() - started >= 300);
});

test('an installer at work is seen, and one that ends in time is not in the way', { skip: process.platform === 'win32' }, async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj updates '));
  t.after(() => fs.rmSync(folder, { recursive: true }));
  assert.equal(await isInstalling(path.join(folder, 'missing')), false);
  const installer = path.join(folder, 'Nassaj-Setup-x64-2.4.0.9.exe');
  fs.copyFileSync(process.execPath, installer); // Not /bin/sleep: on Ubuntu 26.04 it only works under its own name.
  assert.equal(await isInstalling(folder), false);
  const run = async (ms) => {
    const child = spawn(installer, ['-e', `setTimeout(() => {}, ${ms})`], { stdio: 'ignore' });
    t.after(() => child.kill('SIGKILL'));
    await once(child, 'spawn');
  };
  await run(500);
  assert.equal(await isInstalling(folder, 3000), false);
  await run(10_000);
  assert.equal(await isInstalling(folder, 300), true);
});
