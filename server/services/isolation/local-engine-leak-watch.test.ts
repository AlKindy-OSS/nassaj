/**
 * ADR-269 G2 — the observed-leak record and the pre-launch credential assertion
 * that replace the local-engine version gate.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { assertLocalLaunchCredentialFree, localLaunchCredentialFindings } from './local-engine-credential-free.js';
import {
  binaryFingerprint, isLeakObserved, localLeakObservedFor, readObservedLeaks, recordObservedLeak,
} from './local-engine-leak-watch.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj-leak-watch-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const binary = path.join(dir, 'cli');
fs.writeFileSync(binary, 'build-a');
const record = path.join(dir, 'leaks.json');

test('a binary fingerprint is its sha256 (streamed), re-read when the file changes; none for a bare name', async () => {
  const pending = binaryFingerprint(binary);
  assert.ok(pending instanceof Promise, 'hashing never blocks the event loop');
  const first = await pending;
  assert.equal(first, crypto.createHash('sha256').update('build-a').digest('hex'));
  fs.writeFileSync(binary, 'build-b-longer');
  assert.notEqual(await binaryFingerprint(binary), first);
  assert.equal(await binaryFingerprint('codex'), null);
  assert.equal(await binaryFingerprint(path.join(dir, 'missing')), null);
  assert.equal(await binaryFingerprint(dir), null, 'a directory is not a binary');
});

test('qa item 2: no hashing at all while the record has no entry for that body', async () => {
  const empty = path.join(dir, 'empty-leaks.json');
  let hashed = 0;
  const fingerprint = async (file: unknown) => { hashed += 1; return binaryFingerprint(file as string); };
  assert.equal(await localLeakObservedFor('claude', binary, { file: empty, fingerprint }), false);
  assert.equal(hashed, 0, 'an absent record never hashes');
  recordObservedLeak('codex', 'a'.repeat(64), { probe: 'codex' }, empty);
  assert.equal(await localLeakObservedFor('claude', binary, { file: empty, fingerprint }), false);
  assert.equal(hashed, 0, 'an entry for another body never hashes this one');
  recordObservedLeak('claude', (await binaryFingerprint(binary))!, { probe: 'claude' }, empty);
  assert.equal(await localLeakObservedFor('claude', binary, { file: empty, fingerprint }), true);
  assert.equal(hashed, 1, 'hashed once the record names this body');
});

test('only a recorded leak of that body and exact digest counts; an unreadable record admits', async () => {
  const digest = (await binaryFingerprint(binary))!;
  assert.equal(isLeakObserved('codex', digest, record), false);
  recordObservedLeak('codex', digest, { probe: 'codex-local-engine.header-echo.test.ts' }, record);
  assert.equal(isLeakObserved('codex', digest, record), true);
  assert.equal(isLeakObserved('claude', digest, record), false, 'another body is not affected');
  assert.equal(isLeakObserved('codex', 'f'.repeat(64), record), false, 'another build is not affected');
  assert.equal(isLeakObserved('codex', null, record), false);
  assert.ok(readObservedLeaks(record).codex[digest].observedAt);
  fs.writeFileSync(record, '{not json');
  assert.equal(isLeakObserved('codex', digest, record), false);
  assert.throws(() => recordObservedLeak('other', digest, {}, record));
  assert.throws(() => recordObservedLeak('codex', 'short', {}, record));
});

test('the launch-time check reads the default record and admits an unfingerprintable binary', async () => {
  const previous = process.env.NASSAJ_LOCAL_ENGINE_LEAKS_FILE;
  process.env.NASSAJ_LOCAL_ENGINE_LEAKS_FILE = path.join(dir, 'default-leaks.json');
  try {
    recordObservedLeak('dsh', (await binaryFingerprint(binary))!, { probe: 'dsh' });
    assert.equal(await localLeakObservedFor('dsh', binary), true);
    assert.equal(await localLeakObservedFor('dsh', 'dsh'), false);
  } finally {
    if (previous === undefined) delete process.env.NASSAJ_LOCAL_ENGINE_LEAKS_FILE;
    else process.env.NASSAJ_LOCAL_ENGINE_LEAKS_FILE = previous;
  }
});

test('pre-launch assertion: a credential file in the derived dir or a vendor credential in the env refuses', () => {
  const configDir = fs.mkdtempSync(path.join(dir, 'derived-'));
  const clean = { ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: 'nassaj-local-no-key', PATH: '/usr/bin' };
  assert.deepEqual(localLaunchCredentialFindings('claude', { env: clean, configDir }), []);
  assert.doesNotThrow(() => assertLocalLaunchCredentialFree('claude', { env: clean, configDir }));

  fs.symlinkSync('/nowhere', path.join(configDir, '.credentials.json'));
  const oauth = ['sk', 'ant', 'oat01', 'x'].join('-');
  const findings = localLaunchCredentialFindings('claude', {
    env: { ...clean, ANTHROPIC_API_KEY: 'k', CLAUDE_CODE_OAUTH_TOKEN: 't', OTHER: oauth }, configDir,
  });
  assert.deepEqual(findings.sort(), ['env:ANTHROPIC_API_KEY', 'env:CLAUDE_CODE_OAUTH_TOKEN', 'env:OTHER', 'file:.credentials.json']);
  assert.throws(() => assertLocalLaunchCredentialFree('claude', { env: clean, configDir }), (error: Error & { code?: string; reason?: string }) => {
    assert.equal(error.code, 'ENGINE_PROVIDER_UNAVAILABLE');
    assert.equal(error.reason, 'credential_present');
    assert.ok(!error.message.includes(oauth), 'the message never carries a value');
    return true;
  });

  const codexHome = fs.mkdtempSync(path.join(dir, 'codex-'));
  assert.deepEqual(localLaunchCredentialFindings('codex', { env: { NASSAJ_LOCAL_API_KEY: 'k' }, configDir: codexHome }), []);
  fs.writeFileSync(path.join(codexHome, 'auth.json'), '{}');
  assert.deepEqual(localLaunchCredentialFindings('codex', { env: { OPENAI_API_KEY: 'k' }, configDir: codexHome }).sort(), ['env:OPENAI_API_KEY', 'file:auth.json']);
  assert.deepEqual(localLaunchCredentialFindings('dsh', { env: { DEEPSEEK_API_KEY: 'k' } }), ['env:DEEPSEEK_API_KEY']);
  assert.deepEqual(localLaunchCredentialFindings('dsh', { env: { NASSAJ_DSH_LOCAL_TOKEN: 'abc' } }), []);
  assert.throws(() => localLaunchCredentialFindings('other' as 'dsh', { env: {} }));
});
