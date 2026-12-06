/**
 * T-2147 (ADR-236 Addendum U4, qa round 2): the Codex/agy native pin covers exactly what the native
 * hook runs, and only that.
 *  - NATIVE_HOOK_FILES equals the static import closure of native-hook.js, dynamic import() included,
 *    plus package.json, parsed here with es-module-lexer (independent of the generator's regex).
 *  - native-hook.js prints the same thing when model-write-guard.js is removed or changed: its only
 *    contact with that file is lib-digest's fs read, which feeds `redaction_lib_drift`, a log line.
 *  - `redaction_lib_drift` feeds no badge: the events summary ignores it.
 *  - The build's native digest is a released one (RELEASING invariant 6).
 * Every bundle copy and home here is a temp dir; nassaj-core is never read.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { init, parse } from 'es-module-lexer';

import { fileSetDigest } from './bundle-file-set.js';
import { CLAUDE_HOOK_LIB_DIGEST } from './claude-hook-lib-digest.js';
import { NATIVE_HOOK_BUNDLE_SHA256, NATIVE_HOOK_FILES } from './claude-hook-bundle-pin.js';
import { summarizeHookEvents } from './hook-events-summary.js';
import {
  buildHostSetDocument, ensureHostKey, writeHostSet, writeProvisionedMarker,
} from './host-fingerprint-set.js';
import { KNOWN_NATIVE_BUNDLE_SHA256 } from './native-bundle-known.js';

const repo = path.resolve(import.meta.dirname, '..', '..', '..');
const BUNDLE = path.join(repo, 'server/assets/claude-hooks/model-secret-redact');
const GUARD_LIB = 'lib/services/model-redaction/model-write-guard.js';
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 't2147-native-')));
after(() => fs.rmSync(root, { recursive: true, force: true }));

/** The closure of `entry` by es-module-lexer: static imports, re-exports and literal import(). */
async function lexerClosure(entry) {
  await init;
  const seen = new Set();
  const visit = (rel) => {
    if (seen.has(rel)) return;
    seen.add(rel);
    const [imports] = parse(fs.readFileSync(path.join(BUNDLE, rel), 'utf8'), rel);
    for (const item of imports) {
      if (item.d === -2) continue; // import.meta, not a module
      assert.notEqual(item.n, undefined, `${rel}: a non-literal import() cannot be pinned`);
      if (item.n.startsWith('.')) visit(path.posix.normalize(path.posix.join(path.posix.dirname(rel), item.n)));
    }
  };
  visit(entry);
  return seen;
}

test('NATIVE_HOOK_FILES is the import closure of native-hook.js (dynamic import() included) plus package.json', async () => {
  const closure = await lexerClosure('native-hook.js');
  assert.deepEqual([...closure, 'package.json'].sort(), Object.keys(NATIVE_HOOK_FILES).sort());
  assert.ok(!closure.has(GUARD_LIB), 'the write guard is not part of what Codex/agy run');
});

test('RELEASING invariant 6: the build\'s native digest is a bundle nassaj-core shipped', () => {
  assert.equal(NATIVE_HOOK_BUNDLE_SHA256, fileSetDigest(NATIVE_HOOK_FILES));
  assert.ok(KNOWN_NATIVE_BUNDLE_SHA256.includes(NATIVE_HOOK_BUNDLE_SHA256),
    'a change to a NATIVE_HOOK_FILES file must add the digest nassaj-core ships to KNOWN_NATIVE_BUNDLE_SHA256');
});

/** A provisioned passwd home whose host.fp pins this build's library digest and one known value. */
function provisionedHome(value) {
  const home = fs.mkdtempSync(path.join(root, 'home-'));
  const dir = path.join(home, '.config', 'nassaj', 'redaction');
  writeHostSet(dir, buildHostSetDocument({ key: ensureHostKey(dir), values: [value], hookLibDigest: CLAUDE_HOOK_LIB_DIGEST }));
  writeProvisionedMarker(dir);
  return { home, dir };
}

/** Runs the copied bundle's native-hook.js as the wrapper does (env -i, --home); returns stdout. */
function runNative(bundle, home, payload) {
  const r = spawnSync('/usr/bin/env', ['-i', `HOME=${home}`, 'PATH=/usr/bin:/bin', process.execPath, path.join(bundle, 'native-hook.js'),
    '--harness', 'codex', '--home', home], { input: payload, encoding: 'utf8', timeout: 15000 });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

test('qa round 2: native-hook.js output is identical with model-write-guard.js intact, changed or removed', () => {
  const value = crypto.randomBytes(30).toString('base64url');
  const token = `ghp_${crypto.randomBytes(18).toString('hex')}`;
  // The real Codex 0.169.0 Bash payload (fixtures/native-post/codex/bash.json).
  const payload = fs.readFileSync(path.join(BUNDLE, '..', '__tests__', 'fixtures', 'native-post', 'codex', 'bash.json'), 'utf8')
    .split('${FAKE_SECRET}').join(token);
  const outputs = {};
  const events = {};
  for (const variant of ['intact', 'changed', 'removed']) {
    const bundle = path.join(root, `bundle-${variant}`);
    fs.cpSync(BUNDLE, bundle, { recursive: true });
    if (variant === 'changed') fs.appendFileSync(path.join(bundle, GUARD_LIB), '\n// another release\n');
    if (variant === 'removed') fs.rmSync(path.join(bundle, GUARD_LIB));
    const { home, dir } = provisionedHome(value);
    outputs[variant] = runNative(bundle, home, payload).replaceAll(value, '<v>');
    const log = path.join(dir, 'hook-events.jsonl');
    events[variant] = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
  }
  assert.ok(!outputs.intact.includes(token), 'the engine ran and redacted');
  assert.equal(outputs.changed, outputs.intact);
  assert.equal(outputs.removed, outputs.intact);
  assert.ok(!events.intact.includes('redaction_lib_drift'));
  assert.ok(events.changed.includes('redaction_lib_drift'), 'a changed library is logged, not shown');
});

test('qa round 2: redaction_lib_drift feeds no badge (the events summary does not count it)', () => {
  const dir = fs.mkdtempSync(path.join(root, 'events-'));
  const at = new Date().toISOString();
  fs.writeFileSync(path.join(dir, 'hook-events.jsonl'),
    `${JSON.stringify({ at, event: 'redaction_lib_drift', session: 's1', harness: 'codex' })}\n`.repeat(5));
  const summary = summarizeHookEvents(dir);
  assert.deepEqual({ ...summary, lastAt: null }, { windowHours: summary.windowHours, withheld: 0, deadline: 0, unverified: 0,
    redacted: 0, writeDenied: 0, lastAt: null, readable: true });
});
