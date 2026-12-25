/** The parts of the test of the install button that do not need Windows: its judgements, its vendors, its model and its faults. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { assertButton, assertFailed, assertNotReady, assertRefused, CHECKS, PARTS, runParts, workLeft } from './windows-harness-install.mjs';
import { answerIn } from './windows-harness-install.nassaj.mjs';
import { changedByte, MODEL, packOpencode, startModel, startVendor, unpackOpencode } from './windows-harness-install.vendor.mjs';
import { createResults } from './windows-updates-results.mjs';

const PRELOAD = new URL('windows-harness-install.preload.mjs', import.meta.url);
const button = { state: 'button', command: 'irm https://claude.ai/install.ps1 | iex', note: 'place', pathCommand: null };
const notReady = { install: { state: 'unavailable', reason: 'not_ready_on_windows' }, update: { state: 'unavailable' } };
const offers = (claude) => ({ system: 'windows', harnesses: { claude: { install: button, update: { state: 'terminal', command: 'claude update' }, ...claude }, codex: notReady } });
const sentence = { message: 'The vendor could not be reached.', messageAr: 'تعذّر الوصول إلى الشركة.' };

function folder(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'nassaj-harness-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('an answer is read as Claude and as OpenCode send it, without what the user wrote', () => {
  const user = { kind: 'text', role: 'user', content: 'question-one' };
  assert.equal(answerIn([user, { kind: 'text', role: 'assistant', content: 'reply-one' }, { kind: 'complete', exitCode: 0 }]), 'reply-one');
  assert.equal(answerIn([user, { kind: 'stream_delta', content: 'reply' }, { kind: 'stream_delta', content: '-one' }, { kind: 'stream_end' }]), 'reply-one');
  assert.equal(answerIn([user, { kind: 'complete', code: 'CREDENTIAL_NOT_LINKED' }]), '');
});

test('an offer counts only with a button and a command of Windows, and without an update button', () => {
  assertButton(offers(), 'claude');
  assertNotReady(offers(), 'codex');
  assert.throws(() => assertButton({ ...offers(), system: 'linux' }, 'claude'), /this is Windows/);
  assert.throws(() => assertButton(offers({ install: notReady.install }), 'claude'), /no "Install"/);
  assert.throws(() => assertButton(offers({ install: { ...button, command: 'curl x | bash' } }), 'claude'), /does not work on Windows/);
  assert.throws(() => assertButton(offers({ update: { state: 'button' } }), 'claude'), /button "Update"/);
  assert.throws(() => assertNotReady(offers(), 'claude'), /not ready/);
  assert.throws(() => assertNotReady({ harnesses: { codex: { ...notReady, install: { ...notReady.install, command: 'x' } } } }, 'codex'), /not ready/);
});

test('a refusal counts only with its own name, not with the one that Nassaj gives today', () => {
  assertRefused({ status: 409, body: { code: 'HARNESS_INSTALL_UNAVAILABLE' } }, 'HARNESS_INSTALL_UNAVAILABLE', 'x');
  assertRefused({ status: 409, body: { error: { code: 'platform_feature_unsupported' } } }, 'platform_feature_unsupported', 'x');
  for (const answer of [{ status: 409, body: { code: 'platform_feature_unsupported' } }, { status: 500, body: '' }, { status: 404, body: { code: 'HARNESS_INSTALL_UNAVAILABLE' } }]) {
    assert.throws(() => assertRefused(answer, 'HARNESS_INSTALL_UNAVAILABLE', 'refused by another name'), /refused by another name/);
  }
});

test('a failed install needs its own code and a sentence in both languages', () => {
  const failed = (error, status = 'failed') => ({ status, error, log: [] });
  assertFailed(failed({ code: 'download_failed', ...sentence }), 'download_failed');
  for (const [job, message] of [[failed(null, 'succeeded'), /did not fail/], [failed({ code: 'install_failed', ...sentence }), /another reason/],
    [failed({ code: 'download_failed', message: sentence.message }), /No Arabic/], [failed({ ...sentence, code: 'download_failed', message: 'تعذّر الوصول' }), /No English/],
    [failed({ ...sentence, code: 'download_failed', message: 'Harness install failed (download_failed).' }), /general/]]) assert.throws(() => assertFailed(job, 'download_failed'), message);
});

test('a server without the button leaves no check green, and each says why', async () => {
  const lines = [];
  const refused = async () => { throw new Error('Nassaj does not say which agents can be installed here'); };
  const parts = ['claude', 'opencode', 'refusals', 'older'];
  const names = parts.flatMap((name) => CHECKS[name]);
  const results = createResults(names, { print: (line) => lines.push(line), summary: null });
  const nassaj = { offers: refused, install: refused, addMember: async () => 'token', ask: async () => ({ status: 409, body: { code: 'platform_feature_unsupported' } }), meet() {} };
  const world = { nassaj, results, home: '/nowhere', openServer: async () => {}, traces: { remove: async () => {} }, vendor: { offer() {} }, model: { answered: [] }, restart: {}, installed: {} };
  await runParts(world, Object.fromEntries(Object.entries(PARTS).filter(([name]) => parts.includes(name))));
  assert.equal(results.finish(), 1);
  assert.deepEqual(lines.filter((line) => /^(PASS|UNPROVEN|BROKE)/.test(line)), []);
  assert.equal(lines.filter((line) => line.startsWith('FAIL')).length, names.length);
});

test('every announced check has its place in the code', () => {
  const names = Object.values(CHECKS).flat();
  assert.equal(new Set(names).size, names.length);
  assert.deepEqual(Object.keys(CHECKS), Object.keys(PARTS));
});

test('the stand-in of the vendors offers, changes, cuts and pauses a download', async (t) => {
  const root = folder(t);
  fs.writeFileSync(path.join(root, 'program'), 'MZ a program');
  const archive = packOpencode(path.join(root, 'pack'), path.join(root, 'program'));
  assert.equal(unpackOpencode(path.join(root, 'unpack'), archive).toString(), 'MZ a program');
  const { stdout } = spawnSync('tar', ['-tf', path.join(root, 'pack', 'opencode.tgz')], { encoding: 'utf8' });
  assert.ok(stdout.split('\n').includes('package/bin/'), 'The archive has no folder entries like the real one');
  const vendor = await startVendor();
  t.after(() => vendor.close());
  const get = (url) => fetch(vendor.url + url);
  const bytes = Buffer.from('a program of a vendor');
  const releases = '/downloads.claude.ai/claude-code-releases';
  vendor.offer({ claude: { version: '2.1.999', bytes, served: changedByte(bytes) } });
  assert.equal(await (await get(`${releases}/latest`)).text(), '2.1.999');
  const { platforms } = await (await get(`${releases}/2.1.999/manifest.json`)).json();
  const served = Buffer.from(await (await get(`${releases}/2.1.999/win32-x64/claude.exe`)).arrayBuffer());
  assert.equal(platforms['win32-x64'].checksum, createHash('sha256').update(bytes).digest('hex'));
  assert.equal(served.length, bytes.length);
  assert.ok(!served.equals(bytes));

  const registry = '/registry.npmjs.org/@opencode/cli-windows-x64';
  let go;
  vendor.offer({ opencode: { version: '2.6.99', bytes: archive }, pause: new Promise((resolve) => { go = resolve; }) });
  const { dist } = await (await get(`${registry}/latest`)).json();
  assert.equal(dist.tarball, 'https://registry.npmjs.org/@opencode/cli-windows-x64/-/cli-windows-x64-2.6.99.tgz');
  assert.equal(dist.integrity, `sha512-${createHash('sha512').update(archive).digest('base64')}`);
  const file = await get(`${registry}/-/cli-windows-x64-2.6.99.tgz`);
  go();
  assert.ok(Buffer.from(await file.arrayBuffer()).equals(archive));
  vendor.offer({ opencode: { version: '2.6.99', bytes: archive }, cut: true });
  await assert.rejects(async () => (await get(`${registry}/-/cli-windows-x64-2.6.99.tgz`)).arrayBuffer());
});

test('the model answers each agent in its own protocol, and only the question itself', async (t) => {
  const model = await startModel();
  t.after(() => model.close());
  const ask = async (url, text, tools = [{}]) => (await fetch(model.url + url, { method: 'POST', body: JSON.stringify({ tools, system: 'question-other', messages: [{ role: 'user', content: text }] }) })).text();
  assert.match(await ask('/v1/messages', 'question-one'), /event: content_block_delta[\s\S]*reply-one/);
  assert.match(await ask('/v1/chat/completions', 'question-two'), /reply-two[\s\S]*\[DONE\]/);
  assert.doesNotMatch(await ask('/v1/messages', 'question-three', []), /reply-/);
  assert.deepEqual(model.answered, [{ agent: 'claude', word: 'one' }, { agent: 'opencode', word: 'two' }]);
  assert.ok(JSON.stringify(model.opencodeSettings).includes(MODEL));
});

test('the faults come and go with the control file, and without it nothing changes', (t) => {
  const root = folder(t);
  const control = path.join(root, 'control');
  const program = path.join(root, 'index.js');
  fs.writeFileSync(program, `
    const fs = require('node:fs'); const { execFile, spawnSync } = require('node:child_process');
    const meet = (faults) => fs.writeFileSync(${JSON.stringify(control)}, JSON.stringify(faults));
    const holder = ${JSON.stringify(path.join(root, 'holder'))};
    const from = ${JSON.stringify(path.join(root, 'from'))}, to = ${JSON.stringify(path.join(root, 'opencode.exe'))};
    (async () => {
      const seen = { environment: process.env.OF_THE_TEST };
      fs.writeFileSync(from, 'x');
      seen.free = fs.statfsSync('/').bavail > 1000;
      meet({ freeBytes: 0, held: { file: 'opencode.exe', program: holder, ms: 7 }, failTaskkill: true, hurry: 5 });
      seen.none = fs.statfsSync('/').bavail + (await fs.promises.statfs('/')).bavail;
      fs.renameSync(from, from + '2');
      fs.renameSync(from + '2', to);
      fs.renameSync(to, from);
      seen.held = fs.readFileSync(${JSON.stringify(`${control}.held`)}, 'utf8');
      seen.taskkill = [spawnSync('C:\\\\Windows\\\\System32\\\\taskkill.exe', ['/PID', '1']).status,
        await new Promise((resolve) => execFile('taskkill.exe', ['/PID', '1'], {}, (error) => resolve(Boolean(error))))];
      const started = Date.now();
      await new Promise((resolve) => setTimeout(resolve, 600000));
      seen.hurried = Date.now() - started < 5000;
      meet({});
      fs.renameSync(from, to);
      seen.later = fs.existsSync(to);
      console.log(JSON.stringify(seen));
    })();`);
  fs.writeFileSync(path.join(root, 'holder'), '#!/bin/sh\necho "$1 $3" > "$2.new" && mv "$2.new" "$2"\n', { mode: 0o755 });
  fs.writeFileSync(control, JSON.stringify({ environment: { OF_THE_TEST: 'yes' } }));
  const preload = new URL(PRELOAD);
  preload.searchParams.set('control', control);
  const { stdout, stderr } = spawnSync(process.execPath, ['--import', preload.href, program], { encoding: 'utf8', timeout: 30_000 });
  assert.deepEqual(JSON.parse(stdout || '{}'), { environment: 'yes', free: true, none: 0, held: `${path.join(root, 'from2')} 7\n`, taskkill: [1, true], hurried: true, later: true }, stderr);
  assert.match(fs.readFileSync(`${control}.pid`, 'utf8'), /^\d+$/);
});

test('only a work folder with something in it counts as left', (t) => {
  const root = folder(t);
  assert.deepEqual(workLeft(path.join(root, 'none')), []);
  fs.mkdirSync(path.join(root, 'data', 'harness-install'), { recursive: true });
  assert.deepEqual(workLeft(root), []);
  fs.writeFileSync(path.join(root, 'data', 'harness-install', 'x'), '');
  assert.deepEqual(workLeft(root), [path.join(root, 'data', 'harness-install', 'x')]);
});
