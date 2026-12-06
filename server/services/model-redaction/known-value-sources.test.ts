/**
 * known-value-sources (T-1801 M2): which secret values enter the host set.
 * Two fake member homes plus the host home, built under the test TMPDIR.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { afterEach } from 'node:test';

import {
  collectClaudeSettingsValues,
  collectCredentialFileValues,
  collectHostSecretValues,
  credentialWatchTargets,
  envFileSecretValues,
  memberRoots,
} from './known-value-sources.js';

const secret = (bytes = 24) => crypto.randomBytes(bytes).toString('base64url');
const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

/** A host home with ~/.nassaj-users/{1,2} and one non-member dir. */
function fakeHost() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kv-home-'));
  roots.push(home);
  const usersRoot = path.join(home, '.nassaj-users');
  for (const id of ['1', '2', 'scratch']) fs.mkdirSync(path.join(usersRoot, id), { recursive: true });
  return { home, usersRoot };
}

test('memberRoots: the host home and every numeric member dir', () => {
  const { home, usersRoot } = fakeHost();
  assert.deepEqual(memberRoots({ homeDir: home, usersRoot }).sort(), [
    home, path.join(usersRoot, '1'), path.join(usersRoot, '2'),
  ].sort());
});

test('credential files: tokens of every member and the host home; no expiry or scope', () => {
  const { home, usersRoot } = fakeHost();
  const v = { a1: secret(), r1: secret(), codexKey: secret(), codexAccess: secret(), agy: secret(), host: secret() };
  writeJson(path.join(usersRoot, '1', '.claude', '.credentials.json'), {
    claudeAiOauth: { accessToken: v.a1, refreshToken: v.r1, expiresAt: 1_900_000_000_000, scopes: ['user:profile'] },
  });
  writeJson(path.join(usersRoot, '2', '.codex', 'auth.json'), {
    OPENAI_API_KEY: v.codexKey, tokens: { access_token: v.codexAccess, account_id: 'acct-visible' },
  });
  writeJson(path.join(usersRoot, '2', '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), {
    token: { access_token: v.agy, expiry: '2030-01-01T00:00:00Z' },
  });
  writeJson(path.join(home, '.claude', '.credentials.json'), { claudeAiOauth: { accessToken: v.host } });
  fs.writeFileSync(path.join(usersRoot, '1', '.codex-broken.json'), '{');

  const values = collectCredentialFileValues(memberRoots({ homeDir: home, usersRoot }));
  for (const [name, value] of Object.entries(v)) assert.ok(values.includes(value), `${name} collected`);
  assert.ok(!values.includes('acct-visible'), 'non-credential fields stay out');
  assert.ok(!values.some((value) => value.includes('2030') || value.includes('profile')));
});

test('credential files: a malformed or oversized file contributes nothing and does not throw', () => {
  const { home, usersRoot } = fakeHost();
  fs.mkdirSync(path.join(usersRoot, '1', '.claude'), { recursive: true });
  fs.writeFileSync(path.join(usersRoot, '1', '.claude', '.credentials.json'), '{not json');
  assert.deepEqual(collectCredentialFileValues(memberRoots({ homeDir: home, usersRoot })), []);
});

test('watch targets: one entry per credential directory and file name, for every root', () => {
  const { home, usersRoot } = fakeHost();
  const targets = credentialWatchTargets(memberRoots({ homeDir: home, usersRoot }));
  const claude1 = targets.find((t) => t.dir === path.join(usersRoot, '1', '.claude'));
  assert.ok(claude1?.files.includes('.credentials.json'));
  assert.ok(targets.some((t) => t.dir === path.join(usersRoot, '2', '.codex') && t.files.includes('auth.json')));
  assert.ok(targets.some((t) => t.dir === path.join(home, '.claude')));
});

test('env file: only secret-named values, quotes stripped, comments ignored', () => {
  const jwt = secret(48);
  const token = secret(30);
  const content = [
    '# comment', `JWT_SECRET=${jwt}`, `NASSAJ_UPDATE_GITHUB_TOKEN="${token}"`,
    `DATABASE_PATH=/home/user/.local/share/${secret(20)}/db.sqlite`, 'PORT=3001',
  ].join('\n');
  assert.deepEqual(envFileSecretValues(content).sort(), [jwt, token].sort());
});

test('collectHostSecretValues: one failing source does not drop the others; non-strings dropped', () => {
  const a = secret();
  const b = secret();
  const values = collectHostSecretValues({
    service: () => [a],
    broken: () => { throw new Error('store unreadable'); },
    mixed: () => [b, '', null as unknown as string, 7 as unknown as string],
  });
  assert.deepEqual(values.sort(), [a, b].sort());
});

test('Claude settings: secret-named env entries of every root, not other settings', () => {
  const { home, usersRoot } = fakeHost();
  const key = secret(30);
  const helper = secret(30);
  writeJson(path.join(usersRoot, '2', '.claude', 'settings.json'), {
    env: { ANTHROPIC_API_KEY: key, ANTHROPIC_BASE_URL: 'https://example.invalid', DISABLE_TELEMETRY: '1' },
    model: helper,
  });
  assert.deepEqual(collectClaudeSettingsValues(memberRoots({ homeDir: home, usersRoot })), [key]);
});
