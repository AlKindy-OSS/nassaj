/**
 * host-fingerprint-set (T-1801 M2, ADR-236 §2): keyed fingerprints, the MAC'd
 * host set file, the provisioning marker and the hook-side state table.
 * Every fake value is built at runtime; nothing secret-shaped is a literal.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { afterEach } from 'node:test';

import { MODEL_SOURCES, modelMarker, redactForModel } from '../model-secret-redactor.js';

import {
  FINGERPRINT_BYTES, HOST_FP_FILE, estimateEntropyBits, HOST_KEY_FILE, PROVISIONED_FILE, STALE_AFTER_MS,
  buildHostSetDocument, createFingerprintMatcher, ensureHostKey, fingerprintParts,
  isFingerprintEligible, readHostSet, writeHostSet, writeProvisionedMarker,
} from './host-fingerprint-set.js';

const secret = (bytes = 24) => crypto.randomBytes(bytes).toString('base64url');
const dirs = [];
const tempDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-fp-'));
  dirs.push(dir);
  return path.join(dir, 'redaction');
};
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** Writes a provisioned set holding `values`; returns the dir and key. */
function provision(values, { enabled = true, now = Date.now() } = {}) {
  const dir = tempDir();
  const key = ensureHostKey(dir);
  writeHostSet(dir, buildHostSetDocument({ key, values, enabled, now }));
  writeProvisionedMarker(dir, now);
  return { dir, key };
}

test('eligibility: >= 20 chars, length x log2(alphabet) >= 80 bits, not a placeholder', () => {
  assert.equal(isFingerprintEligible(secret(24)), true);
  assert.equal(isFingerprintEligible(secret(10)), false, 'too short');
  assert.equal(isFingerprintEligible('a'.repeat(64)), false, 'one symbol is a placeholder');
  assert.equal(isFingerprintEligible('abababababababababababab'), false, 'two symbols');
  assert.equal(isFingerprintEligible('0123456789abcdef0123'), true, '20 hex chars ~ 103 bits');
  assert.ok(estimateEntropyBits('abcdefghij') < 80, '10 lower-case chars ~ 47 bits');
  assert.equal(isFingerprintEligible(42), false);
});

test('encoded forms: base64, base64url and URL-encoded copies of a known value match', () => {
  const value = `${secret(18)}!&${secret(6)}`;
  const { dir } = provision([value]);
  const { matcher } = readHostSet(dir);
  const bytes = Buffer.from(value, 'utf8');
  for (const form of [bytes.toString('base64'), bytes.toString('base64url'), encodeURIComponent(value)]) {
    assert.equal(matcher.has(form), true, form === value ? 'raw' : 'encoded form');
  }
});

test('sub-parts: a URL password and the runs around a non-run character are fingerprinted', () => {
  const password = secret(24);
  const parts = fingerprintParts(`postgres://admin:${password}@db.internal/app`);
  assert.ok(parts.includes(password), 'the userinfo password is its own part');
  const left = secret(18);
  const right = secret(18);
  const runs = fingerprintParts(`${left}!${right}`);
  assert.ok(runs.includes(left) && runs.includes(right), 'runs split at characters outside the token class');
  assert.ok(parts.every(isFingerprintEligible));
});

test('matcher: a known value matches, an unknown or short value does not', () => {
  const value = secret(30);
  const { dir } = provision([value]);
  const read = readHostSet(dir);
  assert.equal(read.state, 'ok');
  assert.equal(read.matcher.has(value), true);
  assert.equal(read.matcher.has(secret(30)), false);
  assert.equal(read.matcher.has(value.slice(0, 12)), false);
  assert.equal(read.matcher.has(undefined), false);
  assert.equal(typeof read.matcher.has(value), 'boolean', 'strict boolean, never a Promise');
});

test('redactForModel masks a known value whole, as KEY=, as userinfo and as Bearer', () => {
  const value = secret(30);
  const password = secret(24);
  const { dir } = provision([value, `postgres://u:${password}@h/d`]);
  const { matcher } = readHostSet(dir);
  const text = [`X_CRED=${value}`, `curl -H "Authorization: Bearer ${value}"`, `u:${password}@h`, value].join('\n');
  const out = redactForModel(text, { source: MODEL_SOURCES.CODE, knownFingerprints: matcher }).text;
  assert.ok(!out.includes(value) && !out.includes(password), 'no known value survives');
  assert.ok(out.includes(modelMarker('known-value')));
  assert.ok(out.includes('X_CRED='), 'the name stays');
});

test('the file is owner-only, carries no raw value, and fingerprints are >= 80 bits', () => {
  const value = secret(30);
  const { dir } = provision([value]);
  const mode = (name) => fs.statSync(path.join(dir, name)).mode & 0o777;
  assert.equal(mode(HOST_FP_FILE), 0o600);
  assert.equal(mode(HOST_KEY_FILE), 0o600);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  const raw = fs.readFileSync(path.join(dir, HOST_FP_FILE), 'utf8');
  assert.ok(!raw.includes(value));
  assert.ok(FINGERPRINT_BYTES * 8 >= 80);
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.includes('.tmp')), [], 'no temp file left');
});

test('ensureHostKey is stable across calls and refuses a damaged key file', () => {
  const dir = tempDir();
  const first = ensureHostKey(dir);
  assert.deepEqual(ensureHostKey(dir), first);
  fs.writeFileSync(path.join(dir, HOST_KEY_FILE), 'short');
  assert.throws(() => ensureHostKey(dir), /host key/i);
});

test('state: no marker and no set file means unprovisioned and inert, with a warning', () => {
  const dir = tempDir();
  for (const prepare of [() => {}, () => ensureHostKey(dir)]) {
    prepare();
    const read = readHostSet(dir);
    assert.equal(read.state, 'unprovisioned');
    assert.equal(read.action, 'pass');
    assert.equal(read.warning, 'redaction_unprovisioned');
    assert.equal(read.matcher, undefined);
  }
});

test('state (D8): a valid set implies provisioning even when the marker is missing', () => {
  const value = secret(30);
  const { dir } = provision([value]);
  fs.rmSync(path.join(dir, PROVISIONED_FILE));
  const read = readHostSet(dir);
  assert.equal(read.state, 'ok');
  assert.equal(read.matcher.has(value), true);
});

test('state (D8): a present but corrupt or tampered set without the marker → withhold', () => {
  const { dir } = provision([secret()]);
  fs.rmSync(path.join(dir, PROVISIONED_FILE));
  const file = path.join(dir, HOST_FP_FILE);
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...doc, mac: '0'.repeat(doc.mac.length) }));
  assert.deepEqual(pick(readHostSet(dir)), { state: 'error', action: 'withhold', code: 'set_mac_bad' });
  fs.writeFileSync(file, '{');
  assert.deepEqual(pick(readHostSet(dir)), { state: 'error', action: 'withhold', code: 'set_corrupt' });
});

test('state: provisioned but set missing → withhold (set_missing)', () => {
  const { dir } = provision([secret()]);
  fs.rmSync(path.join(dir, HOST_FP_FILE));
  assert.deepEqual(pick(readHostSet(dir)), { state: 'error', action: 'withhold', code: 'set_missing' });
});

test('state: corrupt set → withhold (set_corrupt)', () => {
  const { dir } = provision([secret()]);
  fs.writeFileSync(path.join(dir, HOST_FP_FILE), '{not json');
  assert.deepEqual(pick(readHostSet(dir)), { state: 'error', action: 'withhold', code: 'set_corrupt' });
});

test('state: a tampered body (MAC mismatch) → withhold (set_mac_bad)', () => {
  const { dir } = provision([secret()]);
  const file = path.join(dir, HOST_FP_FILE);
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  const body = JSON.parse(doc.body);
  body.fingerprints = [];
  doc.body = JSON.stringify(body);
  fs.writeFileSync(file, JSON.stringify(doc));
  assert.deepEqual(pick(readHostSet(dir)), { state: 'error', action: 'withhold', code: 'set_mac_bad' });
});

test('state: a set signed with another key → withhold (set_mac_bad)', () => {
  const { dir } = provision([secret()]);
  fs.writeFileSync(path.join(dir, HOST_KEY_FILE), crypto.randomBytes(32), { mode: 0o600 });
  assert.equal(readHostSet(dir).code, 'set_mac_bad');
});

test('state: provisioned but key missing → withhold (key_missing)', () => {
  const { dir } = provision([secret()]);
  fs.rmSync(path.join(dir, HOST_KEY_FILE));
  assert.deepEqual(pick(readHostSet(dir)), { state: 'error', action: 'withhold', code: 'key_missing' });
});

test('state: older than 10 minutes → stale, last set kept, warning', () => {
  const value = secret(30);
  const now = Date.now();
  const { dir } = provision([value], { now: now - STALE_AFTER_MS - 1000 });
  const read = readHostSet(dir, { now });
  assert.equal(read.state, 'stale');
  assert.equal(read.action, 'redact');
  assert.equal(read.warning, 'redaction_stale');
  assert.equal(read.matcher.has(value), true, 'the last known set still matches');
  assert.equal(readHostSet(dir, { now: now - STALE_AFTER_MS - 1000 }).state, 'ok');
});

test('state (M2-3): a set dated in the future (beyond clock skew) is corrupt → withhold', () => {
  const now = Date.now();
  const { dir } = provision([secret()], { now: now + 60 * 60 * 1000 });
  assert.deepEqual(pick(readHostSet(dir, { now })), { state: 'error', action: 'withhold', code: 'set_corrupt' });
  const { dir: skewed } = provision([secret()], { now: now + 30 * 1000 });
  assert.equal(readHostSet(skewed, { now }).state, 'ok', 'small clock skew is tolerated');
});

test('switch: off is honoured only with a valid switch MAC; missing or bad reads as on', () => {
  const { dir } = provision([secret()], { enabled: false });
  assert.equal(readHostSet(dir).enabled, false);
  const file = path.join(dir, HOST_FP_FILE);
  const key = ensureHostKey(dir);
  const forge = (mutate) => {
    const body = JSON.parse(buildHostSetDocument({ key, values: [], enabled: false, now: Date.now() }).body);
    mutate(body);
    writeHostSet(dir, buildHostSetDocument({ key, values: [], enabled: false, now: Date.now(), bodyOverride: body }));
  };
  forge((body) => { body.switch.mac = '00'.repeat(32); });
  assert.equal(readHostSet(dir).state, 'ok', 'the outer MAC still verifies');
  assert.equal(readHostSet(dir).enabled, true, 'bad switch MAC reads as on');
  forge((body) => { delete body.switch; });
  assert.equal(readHostSet(dir).enabled, true, 'missing switch reads as on');
  assert.ok(fs.existsSync(file));
});

test('hook library digest (§3c): pinned in the body under the MAC, read back; absent or malformed reads as null', () => {
  const digest = 'ab'.repeat(32);
  const dir = tempDir();
  const key = ensureHostKey(dir);
  writeHostSet(dir, buildHostSetDocument({ key, values: [secret()], hookLibDigest: digest }));
  writeProvisionedMarker(dir);
  assert.equal(readHostSet(dir).libDigest, digest);
  writeHostSet(dir, buildHostSetDocument({ key, values: [secret()] }));
  assert.equal(readHostSet(dir).libDigest, null, 'no pin');
  writeHostSet(dir, buildHostSetDocument({ key, values: [secret()], hookLibDigest: 'not-a-digest' }));
  assert.equal(readHostSet(dir).libDigest, null, 'a malformed pin is not written');
});

test('verified Claude versions: carried in the body; absent or malformed reads as null', () => {
  const dir = tempDir();
  const key = ensureHostKey(dir);
  writeHostSet(dir, buildHostSetDocument({ key, values: [secret()], claudeVerifiedVersions: ['2.1.325'] }));
  writeProvisionedMarker(dir);
  assert.deepEqual(readHostSet(dir).claudeVersions, ['2.1.325']);
  writeHostSet(dir, buildHostSetDocument({ key, values: [secret()], claudeVerifiedVersions: ['latest'] }));
  assert.equal(readHostSet(dir).claudeVersions, null);
  writeHostSet(dir, buildHostSetDocument({ key, values: [secret()] }));
  assert.equal(readHostSet(dir).claudeVersions, null);
});

test('createFingerprintMatcher rejects a bad key', () => {
  assert.throws(() => createFingerprintMatcher(Buffer.alloc(3), new Set()), /key/i);
});

function pick(read) {
  return { state: read.state, action: read.action, code: read.code };
}
