/**
 * Rehearsal of the billing probe with fake CLIs and a fake vendor: no account, no network.
 * The fake CLI pays with the credential the real one would use (env token before login file) and
 * the fake usage meters read what it paid.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import pty from 'node-pty';

const HERE = path.dirname(fileURLToPath(import.meta.url));

const FAKE_CLI = `#!${process.execPath}
const fs = require('node:fs'); const path = require('node:path');
const here = __dirname; const args = process.argv.slice(2); const env = process.env;
const codex = path.basename(process.argv[1]) === 'codex';
const dir = codex ? env.CODEX_HOME : env.CLAUDE_CONFIG_DIR;
const file = path.join(dir, codex ? 'auth.json' : '.credentials.json');
const bump = (name) => { const f = path.join(here, name); const n = fs.existsSync(f) ? Number(fs.readFileSync(f)) + 1 : 1; fs.writeFileSync(f, String(n)); return n; };
if (args.includes('login')) {
  const who = bump(codex ? 'n-codex' : 'n-claude') === 1 || env.FAKE_SAME ? 'A' : 'B';
  if (codex) fs.writeFileSync(file, JSON.stringify({ tokens: { access_token: who + '-secret-token-codex-0', account_id: 'acct-' + who } }));
  else {
    fs.writeFileSync(file, JSON.stringify({ claudeAiOauth: { accessToken: who + '-secret-token-claude-0', refreshToken: who + '-refresh-0', expiresAt: Date.now() + 8 * 3600e3, scopes: ['user:inference'] } }));
    fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'uuid-' + who, emailAddress: who + '@example.test' } }));
  }
} else if (args.includes('logout')) { if (FAIL_LOGOUT) process.exit(1); fs.rmSync(file); fs.appendFileSync(path.join(here, 'logouts'), 'x'); }
else {
  if (HANG) { fs.writeFileSync(path.join(here, 'hanging'), ''); setTimeout(() => {}, 1e6); return; }
  fs.readFileSync(0);
  const own = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file)) : {};
  const token = env.CLAUDE_CODE_OAUTH_TOKEN || env.ANTHROPIC_AUTH_TOKEN || own.claudeAiOauth?.accessToken || own.tokens?.access_token;
  if (!token) { console.error('not logged in'); process.exit(1); }
  fs.appendFileSync(path.join(here, 'paid-' + (codex ? 'codex' : 'claude')), WRONG_PAYER || token[0]);
  console.log(JSON.stringify({ is_error: false, result: 'OK someone@example.test' }));
}
`;
const FAKE_VENDOR = `
import fs from 'node:fs'; import path from 'node:path';
const here = import.meta.dirname; let issued = 0;
const paid = (name, who) => { const f = path.join(here, 'paid-' + name); return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split(who).length - 1 : 0; };
globalThis.fetch = async (url, init = {}) => {
  const who = (init.headers?.Authorization ?? '').slice(7, 8);
  if (String(url).includes('/api/oauth/usage')) return Response.json({ five_hour: { utilization: paid('claude', who), resets_at: null } });
  if (String(url).includes('/wham/usage')) return Response.json({ rate_limit: { primary_window: { used_percent: paid('codex', who) } } });
  if (String(url).includes('/oauth/token')) {
    const owner = String(init.body).match(/([AB])-refresh/)[1]; issued += 1;
    return Response.json({ access_token: owner + '-secret-token-claude-' + issued, refresh_token: owner + '-refresh-' + issued, expires_in: 28800, scope: 'user:inference' });
  }
  throw new Error('unexpected network call');
};
`;

const PROBE = path.join(HERE, 'run.sh');

/** Fake CLIs in one folder, and a `server/bin/claude` like the launcher of Nassaj's terminal. */
function makeFakes({ wrongPayer = '', failLogout = false, hang = false } = {}) {
  const fakes = fs.mkdtempSync(path.join(os.tmpdir(), 'billing-probe-fakes-'));
  const source = FAKE_CLI.replace('WRONG_PAYER', JSON.stringify(wrongPayer)).replace('FAIL_LOGOUT', String(failLogout)).replace('HANG', String(hang));
  // The fakes are CommonJS; under the suite runner TMPDIR is inside this checkout, whose package is ESM.
  fs.writeFileSync(path.join(fakes, 'package.json'), '{"type":"commonjs"}');
  for (const name of ['claude', 'codex']) fs.writeFileSync(path.join(fakes, name), source, { mode: 0o755 });
  fs.mkdirSync(path.join(fakes, 'server/bin'), { recursive: true });
  fs.writeFileSync(path.join(fakes, 'server/bin/claude'), `#!/bin/sh\ntouch ${fakes}/launcher-used\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(fakes, 'vendor.mjs'), FAKE_VENDOR);
  const env = {
    PATH: `${fakes}/server/bin:${fakes}:${process.env.PATH}`, ANTHROPIC_API_KEY: 'inherited-key',
    CLAUDE_CONFIG_DIR: path.join(fakes, 'real-config'), NODE_OPTIONS: `--import ${path.join(fakes, 'vendor.mjs')}`,
  };
  const has = (name) => fs.existsSync(path.join(fakes, name));
  const logouts = () => (has('logouts') ? fs.readFileSync(path.join(fakes, 'logouts'), 'utf8').length : 0);
  const paidWithKeys = () => has('paid-claude') ? fs.readFileSync(path.join(fakes, 'paid-claude'), 'utf8') : '';
  return { env, has, logouts, paidWithKeys, remove: () => fs.rmSync(fakes, { recursive: true, force: true }) };
}

function rehearse({ args = [], input = '', ...options } = {}) {
  const fakes = makeFakes(options);
  const run = spawnSync('bash', [PROBE, '--settle', '0', '--max-turns', '2', ...args],
    { cwd: '/', input, encoding: 'utf8', timeout: 120_000, env: fakes.env });
  const result = {
    status: run.status, text: run.stdout + run.stderr, last: run.stdout.trim().split('\n').slice(-2).join('\n'),
    logouts: fakes.logouts(), touchedReal: fakes.has('launcher-used') || fakes.has('real-config'),
    paidWithKeys: fakes.paidWithKeys(),
  };
  fakes.remove();
  return result;
}
const leftovers = () => fs.readdirSync('/var/tmp').filter((name) => name.startsWith('nassaj-billing-probe-'));

test('names the account each choice billed, prints no secret and leaves nothing behind', () => {
  const before = leftovers();
  const { status, text, last, logouts, touchedReal } = rehearse();
  assert.equal(status, 0, text);
  assert.equal(text.match(/^PASS/gm)?.length, 8, text);
  assert.match(last, /^النتيجة: نجح الفحص\. .*\nسُجّل الخروج من الحسابات كلها/);
  assert.equal(touchedReal, false, 'neither the terminal launcher nor the real config dir is used');
  assert.match(text, /PASS +claude \| shared by B \| should bill B \| billed: B;/);
  assert.match(text, /PASS +claude \| B's token, A's identity removed \| should bill B \| billed: B;/);
  assert.match(text, /PASS +codex \| own login \| should bill A \| billed: A;/);
  assert.doesNotMatch(text, /secret-token|-refresh-|example\.test|inherited-key/);
  assert.equal(logouts, 4, 'both accounts of both harnesses are logged out');
  assert.deepEqual(leftovers(), before);
});

test('fails when the other account paid', () => {
  const { status, text, last } = rehearse({ args: ['--harness', 'codex'], wrongPayer: 'A' });
  assert.equal(status, 1);
  assert.match(text, /FAIL +codex \| shared by B \| should bill B \| billed: A;/);
  assert.match(last, /^النتيجة: لم ينجح الفحص\. راجع: codex: shared by B\./);
});

for (const vendor of ['glm', 'kimi', 'deepseek']) {
  test(`${vendor}: both selected keys reach the CLI in order, without exposing their values`, () => {
    const input = `A-secret-token-${vendor}\nB-secret-token-${vendor}\n${vendor}-model\n`;
    const { status, text, paidWithKeys } = rehearse({ args: ['--harness', vendor], input });
    assert.equal(status, 0, text);
    assert.equal(paidWithKeys, 'AB');
    assert.ok(text.includes(`${vendor} | first key | should bill A | key sent: A, accepted by the vendor`));
    assert.ok(text.includes(`${vendor} | second key | should bill B | key sent: B, accepted by the vendor`));
    assert.doesNotMatch(text, /secret-token/);
  });
}

test('says which logins it could not end', () => {
  const before = leftovers();
  const { status, last } = rehearse({ args: ['--harness', 'codex'], failLogout: true });
  assert.equal(status, 1);
  assert.match(last, /تعذّر تسجيل الخروج من: codex A، codex B\./);
  assert.deepEqual(leftovers(), before);
});

test('closing the terminal in the middle of a turn still logs out and deletes everything', async () => {
  const before = leftovers();
  const fakes = makeFakes({ hang: true });
  const terminal = pty.spawn('bash', ['--noprofile', '--norc', '-i'], { cwd: '/', env: fakes.env });
  const until = async (ready) => { for (let i = 0; i < 300 && !ready(); i += 1) await sleep(100); return ready(); };
  terminal.write(`bash ${PROBE}\r`);
  assert.ok(await until(() => fakes.has('hanging')), 'a turn is running');
  assert.equal(leftovers().length, before.length + 1);
  terminal.kill();
  assert.ok(await until(() => leftovers().length === before.length), 'the home is deleted');
  assert.equal(fakes.logouts(), 2, 'both accounts are logged out');
  fakes.remove();
});
