/**
 * T-1801 M7: whether the Codex / agy redaction hook really runs for a session (the badge reads
 * best-effort only then), and whether the installed CLI is a verified version.
 * qa round 1: M1 (agy: the member's installed plugin, not the core file), M2 (the installed bundle
 * must match the pin), H2 (unverified CLI version → warning). Throwaway cores and homes only.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import { NATIVE_HOOK_FILES, NATIVE_REDACT_ENTRIES, REDACTION_BUNDLE_FILES } from './claude-hook-bundle-pin.js';
import { nativeHarnessUnverified, nativeRedactHookShipped, resetNativeVersionCacheForTests } from './native-redact-status.js';

const repo = path.resolve(import.meta.dirname, '..', '..', '..');
const BUNDLE_SRC = path.join(repo, 'server/assets/claude-hooks/model-secret-redact');
const RELEASED = path.join(repo, 'server/services/isolation/__fixtures__/codex-released-dists');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'm7-status-')));
after(() => fs.rmSync(root, { recursive: true, force: true }));

const group = ({ matcher, command, timeout }) => ({ matcher, hooks: [{ type: 'command', command, timeout }] });

/** A core with the bundle copied (unless `bundle: false`) and the given Codex dist. */
function core({ bundle = true, codexPost = true } = {}) {
  const dir = fs.mkdtempSync(path.join(root, 'core-'));
  if (bundle) fs.cpSync(BUNDLE_SRC, path.join(dir, 'hooks', 'model-secret-redact'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'dist', 'codex'), { recursive: true });
  // Released dists: all seven guards, with (owner-patch-m7) or without (owner-patch-2) the redaction entry.
  fs.copyFileSync(path.join(RELEASED, codexPost ? 'owner-patch-m7.json' : 'owner-patch-2.json'), path.join(dir, 'dist', 'codex', 'hooks.json'));
  return dir;
}

/** A member agy HOME whose installed nassaj plugin holds `post` (host-rendered for `coreDir`). */
function agyHome(coreDir, post) {
  const home = fs.mkdtempSync(path.join(root, 'home-'));
  const plugin = path.join(home, '.gemini', 'config', 'plugins', 'nassaj');
  fs.mkdirSync(plugin, { recursive: true });
  const doc = { 'nassaj-service-gate': { PreToolUse: [], ...(post ? { PostToolUse: post } : {}) } };
  fs.writeFileSync(path.join(plugin, 'hooks.json'), JSON.stringify(doc).replaceAll('@NASSAJ_CORE@', coreDir));
  return home;
}

const GUARD_LIB = 'lib/services/model-redaction/model-write-guard.js';

test('pin: the native pin is the hook\'s own files; the agy check still covers the whole bundle', () => {
  for (const name of ['native-engine.js', 'native-hook.js', 'redact-engine.js', 'package.json']) {
    assert.ok(Object.hasOwn(NATIVE_HOOK_FILES, name), name);
  }
  for (const name of [GUARD_LIB, 'pre-hook.js', 'fallback.js', 'settings-entry.json']) {
    assert.ok(!Object.hasOwn(NATIVE_HOOK_FILES, name), name);
    assert.ok(Object.hasOwn(REDACTION_BUNDLE_FILES, name), name);
  }
});

test('Codex: shipped only with the pinned dist entry AND a released native bundle (M2, T-2147 U4)', () => {
  assert.equal(nativeRedactHookShipped('codex', { coreRoot: core() }), true);
  assert.equal(nativeRedactHookShipped('codex', { coreRoot: core({ codexPost: false }) }), false);
  assert.equal(nativeRedactHookShipped('codex', { coreRoot: core({ bundle: false }) }), false);
  const drifted = core();
  fs.appendFileSync(path.join(drifted, 'hooks', 'model-secret-redact', 'native-engine.js'), '\n// x\n');
  assert.equal(nativeRedactHookShipped('codex', { coreRoot: drifted }), false, 'an unknown native digest is unenforced');
});

test('T-2147 test 12: a core that differs from this build only outside the Codex hook files reads shipped for Codex', () => {
  // This host's nassaj-core on 2026-12-07: an older model-write-guard.js and MANIFEST.json, nothing else.
  const lagging = core();
  const bundle = path.join(lagging, 'hooks', 'model-secret-redact');
  fs.appendFileSync(path.join(bundle, GUARD_LIB), '\n// the copy nassaj-core shipped before f9bf47a4e\n');
  fs.writeFileSync(path.join(bundle, 'MANIFEST.json'), '{}\n');
  fs.rmSync(path.join(bundle, 'pre-hook.js'));
  assert.equal(nativeRedactHookShipped('codex', { coreRoot: lagging }), true);
  // agy (deferred by the owner, 2026-12-07): its check is unchanged, so its badge stays.
  const ok = agyHome(lagging, [group(NATIVE_REDACT_ENTRIES.agy)]);
  assert.equal(nativeRedactHookShipped('antigravity', { coreRoot: lagging, userId: 5, agyHomeFor: () => ok }), false);
});

test('agy: shipped only when the member\'s installed plugin holds the entry (M1) and the bundle is unchanged', () => {
  const c = core();
  const ok = agyHome(c, [group(NATIVE_REDACT_ENTRIES.agy)]);
  assert.equal(nativeRedactHookShipped('antigravity', { coreRoot: c, userId: 5, agyHomeFor: () => ok }), true);
  const none = agyHome(c, null);
  assert.equal(nativeRedactHookShipped('antigravity', { coreRoot: c, userId: 5, agyHomeFor: () => none }), false);
  const edited = agyHome(c, [group({ ...NATIVE_REDACT_ENTRIES.agy, command: `${NATIVE_REDACT_ENTRIES.agy.command} ` })]);
  assert.equal(nativeRedactHookShipped('antigravity', { coreRoot: c, userId: 5, agyHomeFor: () => edited }), false);
  assert.equal(nativeRedactHookShipped('antigravity', { coreRoot: c, userId: null, agyHomeFor: () => ok }), false, 'no member: unknown');
  assert.equal(nativeRedactHookShipped('antigravity', { coreRoot: core({ bundle: false }), userId: 5, agyHomeFor: () => ok }), false);
});

test('unreadable or missing core, and other providers: not shipped', () => {
  assert.equal(nativeRedactHookShipped('codex', { coreRoot: path.join(root, 'missing') }), false);
  assert.equal(nativeRedactHookShipped('codex', { coreRoot: null }), false);
  assert.equal(nativeRedactHookShipped('claude', { coreRoot: core() }), false);
});

test('H2: an unverified installed CLI version is flagged; a verified or unknown one is not', async () => {
  resetNativeVersionCacheForTests();
  const versions = { codex: '0.170.0', antigravity: '1.5.24' };
  const read = async (id) => versions[id] ?? null;
  assert.equal(nativeHarnessUnverified('codex', { read }), false, 'unknown until the first read lands');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(nativeHarnessUnverified('codex', { read }), true);
  assert.equal(nativeHarnessUnverified('antigravity', { read }), false);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(nativeHarnessUnverified('antigravity', { read }), false);
  assert.equal(nativeHarnessUnverified('claude', { read }), false);
});
