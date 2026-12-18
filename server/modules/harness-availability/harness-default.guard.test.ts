/**
 * ADR-258 M2 / B7 (T-2231): the server has ONE default resolver
 * (`resolveDefaultHarness` and its surface form). No production file may fall
 * back to a fixed harness with `|| 'claude'`, `?? 'claude'`, a `'claude'`
 * parameter default or a `readString(…, 'claude')` default, and none reads the
 * client's `selected-provider` key. The old-data label lives in one named
 * constant. The only other hits are Claude-internal names, listed with reasons.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const ROOT = process.cwd();
const FALLBACK = /(?:\|\||\?\?)\s*'claude'|readString\([^)]*,\s*'claude'\)|\bprovider\s*=\s*'claude'\s*[,}]|selected-provider/u;

/** Hits that are not a harness default, each with why. */
const REVIEWED: Readonly<Record<string, string>> = {
  'server/claude-sdk.js': 'inside the Claude launcher: the credential unit of a Claude run, not a harness choice',
  'server/services/claude-delegation-admission.ts': 'the Claude executable name when no path was configured',
};

function productionFiles(): string[] {
  return fs.globSync('server/**/*.{ts,js}', { cwd: ROOT })
    .filter((file) => !/\.test\.|\.test-harness\.|__tests__|\.d\.ts$/u.test(file));
}

test('no production file falls back to a fixed harness outside the resolver', () => {
  const offenders = productionFiles()
    .filter((file) => !(file in REVIEWED))
    .filter((file) => FALLBACK.test(fs.readFileSync(path.join(ROOT, file), 'utf8')));
  assert.deepEqual(offenders, []);
});

test('every reviewed exception still exists, so the list cannot go stale', () => {
  for (const file of Object.keys(REVIEWED)) {
    assert.match(fs.readFileSync(path.join(ROOT, file), 'utf8'), FALLBACK, file);
  }
});
