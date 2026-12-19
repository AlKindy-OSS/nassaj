/**
 * ADR-269 G2 qa item 1 — the leak kill switch is fed by the header-echo proof:
 * only a failed CREDENTIAL-LEAK assertion of a protected run reaches the observed-
 * leak record (and the audit log); any other failure (a hook case, a missing
 * request, a stray DNS packet) records nothing.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import Database from 'better-sqlite3';

import { settleFailedProof } from '../../../scripts/prove-local-engine-lib.mjs';

import { LEAK_MARKER_ENV, assertNoCredentialLeak, credentialLeakFindings } from './local-leak-assertion.fixture-helper.js';
import { binaryFingerprint, localLeakObservedFor, readObservedLeaks } from './local-engine-leak-watch.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj-leak-feed-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const bin = path.join(dir, 'claude');
fs.writeFileSync(bin, 'claude-build');
const clean = { authorization: 'engine', xApiKey: 'none', leakedHeaders: [], oauthBeta: false };

function auditDb(file: string): string {
  const db = new Database(file);
  db.exec('CREATE TABLE audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, action TEXT NOT NULL, metadata TEXT, ip_address TEXT, user_agent TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP)');
  db.close();
  return file;
}

function withMarker<T>(file: string, fn: () => T): T {
  const previous = process.env[LEAK_MARKER_ENV];
  process.env[LEAK_MARKER_ENV] = file;
  try { return fn(); } finally {
    if (previous === undefined) delete process.env[LEAK_MARKER_ENV]; else process.env[LEAK_MARKER_ENV] = previous;
  }
}

test('only vendor-credential signals are leak findings; a missing or other bearer is not', () => {
  assert.deepEqual(credentialLeakFindings(clean), []);
  assert.deepEqual(credentialLeakFindings({ ...clean, authorization: 'none', oauthBeta: true, bodyHasToken: true }), []);
  assert.deepEqual(credentialLeakFindings({
    authorization: 'dummy', xApiKey: 'dummy', leakedHeaders: ['x-extra'], bodyHasDummy: true,
  }), ['authorization', 'x-api-key', 'header:x-extra', 'body']);
});

test('a failed leak assertion records the exact binary and writes an audit row', async () => {
  const markers = path.join(dir, 'leak.markers');
  const record = path.join(dir, 'leaks.json');
  const db = auditDb(path.join(dir, 'audit.db'));
  assert.throws(() => withMarker(markers, () => assertNoCredentialLeak('claude', 'probe.test.ts',
    [clean, { ...clean, authorization: 'dummy' }])), /credential leak observed: authorization/u);

  const outcome = await settleFailedProof({ bodyName: 'claude', bin, version: '9.9.9', probe: 'probe.test.ts',
    markerFile: markers, recordFile: record, databasePath: db });
  assert.equal(outcome.recorded, true);
  assert.equal(outcome.audit, 'recorded');
  const digest = (await binaryFingerprint(bin))!;
  assert.deepEqual(readObservedLeaks(record).claude[digest].findings, ['authorization']);
  assert.equal(await localLeakObservedFor('claude', bin, { file: record }), true, 'the next launch of that binary refuses');
  const rows = new Database(db, { readonly: true }).prepare('SELECT action, metadata FROM audit_log').all() as Array<{ action: string; metadata: string }>;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].action, 'local_engine_leak_observed');
  assert.deepEqual(JSON.parse(rows[0].metadata), { body: 'claude', version: '9.9.9', digest, probe: 'probe.test.ts', findings: ['authorization'] });
});

test('a failure that is not a leak assertion records nothing', async () => {
  const markers = path.join(dir, 'other.markers');
  const record = path.join(dir, 'other-leaks.json');
  const db = auditDb(path.join(dir, 'other-audit.db'));
  withMarker(markers, () => assertNoCredentialLeak('codex', 'hook.test.ts', [clean, { ...clean, authorization: 'none' }]));
  const outcome = await settleFailedProof({ bodyName: 'codex', bin, version: '1.0.0', probe: 'hook.test.ts',
    markerFile: markers, recordFile: record, databasePath: db });
  assert.equal(outcome.recorded, false);
  assert.equal(fs.existsSync(record), false);
  assert.equal(new Database(db, { readonly: true }).prepare('SELECT count(*) AS n FROM audit_log').get().n, 0);
});

test('a marker of another body never records this one; no database still records the leak', async () => {
  const markers = path.join(dir, 'mixed.markers');
  fs.writeFileSync(markers, `${JSON.stringify({ body: 'dsh', probe: 'x', findings: ['body'] })}\nnot json\n`);
  const record = path.join(dir, 'mixed-leaks.json');
  const none = await settleFailedProof({ bodyName: 'codex', bin, version: '1', probe: 'x', markerFile: markers,
    recordFile: record, databasePath: path.join(dir, 'missing.db') });
  assert.equal(none.recorded, false);
  const dsh = await settleFailedProof({ bodyName: 'dsh', bin, version: '1', probe: 'x', markerFile: markers,
    recordFile: record, databasePath: path.join(dir, 'missing.db') });
  assert.deepEqual([dsh.recorded, dsh.audit], [true, 'no-database']);
});
