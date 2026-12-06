/**
 * known-value.service (T-1801 M2): refresh, provisioning marker (R1), rotation on
 * credential-file change, staleness, switch mirroring and failure handling.
 * Fake member homes live under the test TMPDIR; values are random per run.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { afterEach } from 'node:test';

import { signalSecretsChanged } from '../isolation/secret-change-signal.js';

import {
  HOST_FP_FILE, HOST_KEY_FILE, PROVISIONED_FILE, STALE_AFTER_MS, readHostSet,
} from './host-fingerprint-set.js';
import { collectCredentialFileValues, credentialWatchTargets, memberRoots } from './known-value-sources.js';
import { CLAUDE_HOOK_LIB_DIGEST, CLAUDE_REDACTION_VERIFIED_VERSIONS } from './claude-hook-lib-digest.js';
import { createKnownValueService, type KnownValueServiceOptions } from './known-value.service.js';

const secret = (bytes = 24) => crypto.randomBytes(bytes).toString('base64url');
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function tempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kv-svc-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

type Recorded = { action: string; metadata: Record<string, unknown> };

function harness(overrides: Partial<KnownValueServiceOptions> = {}) {
  const root = tempRoot();
  const audits: Recorded[] = [];
  let provisionedAt: number | null = null;
  let values = [secret(30)];
  const options: KnownValueServiceOptions = {
    dir: path.join(root, 'redaction'),
    collectValues: () => values,
    watchTargets: () => [],
    readSwitch: () => ({ enabled: true, macOk: true }),
    provisioning: { isRecorded: () => provisionedAt !== null, record: (at) => { provisionedAt = at; } },
    audit: (action, metadata) => audits.push({ action, metadata }),
    sweepMs: 0,
    debounceMs: 20,
    logger: { info: () => {}, warn: () => {} },
    ...overrides,
  };
  const service = createKnownValueService(options);
  cleanups.push(() => service.stop());
  return {
    service, audits, options, root,
    setValues: (next: string[]) => { values = next; },
    values: () => values,
    provisionedAt: () => provisionedAt,
  };
}

async function waitFor(predicate: () => boolean, ms = 4000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not reached');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test('before any refresh: matcher matches nothing, status is unprovisioned and stale', () => {
  const { service } = harness();
  assert.equal(service.getKnownMatcher().has(secret(30)), false);
  assert.deepEqual(
    (({ provisioned, stale, updatedAt }) => ({ provisioned, stale, updatedAt }))(service.getStatus()),
    { provisioned: false, stale: true, updatedAt: null },
  );
});

test('first refresh writes the set, the marker and the DB record, audited once', () => {
  const h = harness();
  const status = h.service.refresh('test');
  assert.equal(status.provisioned, true);
  assert.equal(status.stale, false);
  assert.equal(status.macOk, true);
  assert.ok(status.updatedAt);
  for (const name of [HOST_FP_FILE, HOST_KEY_FILE, PROVISIONED_FILE]) {
    assert.ok(fs.existsSync(path.join(h.options.dir, name)), name);
  }
  assert.ok(h.provisionedAt());
  assert.equal(h.service.getKnownMatcher().has(h.values()[0]), true, 'in-process matcher');
  const read = readHostSet(h.options.dir);
  assert.equal(read.state, 'ok');
  assert.equal(read.matcher?.has(h.values()[0]), true, 'hook-side matcher');
  h.service.refresh('again');
  assert.equal(h.audits.filter((a) => a.action === 'model_redaction_provisioned').length, 1);
  assert.ok(!JSON.stringify(h.audits).includes(h.values()[0]), 'no value in audit metadata');
});

test('T-1801 M4 (§3c): the set pins the Claude hook library digest', () => {
  const h = harness();
  h.service.refresh('test');
  assert.equal(readHostSet(h.options.dir).libDigest, CLAUDE_HOOK_LIB_DIGEST);
});

test('T-1801 M4 (qa round 1): the set carries the Claude versions the hook shapes were verified on', () => {
  const h = harness();
  h.service.refresh('test');
  assert.deepEqual(readHostSet(h.options.dir).claudeVersions, [...CLAUDE_REDACTION_VERIFIED_VERSIONS]);
  assert.ok(CLAUDE_REDACTION_VERIFIED_VERSIONS.length > 0);
});

test('a missing marker on a node the DB records as provisioned is rewritten and audited', () => {
  const h = harness();
  h.service.refresh('first');
  fs.rmSync(path.join(h.options.dir, PROVISIONED_FILE));
  h.service.refresh('second');
  assert.ok(fs.existsSync(path.join(h.options.dir, PROVISIONED_FILE)));
  assert.equal(h.audits.filter((a) => a.action === 'model_redaction_marker_restored').length, 1);
});

test('T-1801 M7 qa M3: an agent removing both host.fp and the marker is undone by the next refresh, audited', () => {
  const h = harness();
  h.service.refresh('first');
  fs.rmSync(path.join(h.options.dir, PROVISIONED_FILE));
  fs.rmSync(path.join(h.options.dir, 'host.fp'));
  h.service.refresh('sweep');
  assert.ok(fs.existsSync(path.join(h.options.dir, PROVISIONED_FILE)));
  assert.equal(readHostSet(h.options.dir).action, 'redact');
  assert.equal(h.audits.filter((a) => a.action === 'model_redaction_marker_restored').length, 1);
});

test('secret change: notifySecretsChanged refreshes; the old value stops matching', async () => {
  const h = harness();
  await h.service.start();
  const old = h.values()[0];
  const next = secret(30);
  h.setValues([next]);
  h.service.notifySecretsChanged();
  await waitFor(() => h.service.getKnownMatcher().has(next));
  assert.equal(h.service.getKnownMatcher().has(old), false);
  assert.equal(readHostSet(h.options.dir).matcher?.has(next), true);
});

test('rotation: a rewritten member credential file refreshes the set through fs.watch', async () => {
  const root = tempRoot();
  const usersRoot = path.join(root, '.nassaj-users');
  const credFile = path.join(usersRoot, '7', '.claude', '.credentials.json');
  const write = (token: string) => {
    fs.mkdirSync(path.dirname(credFile), { recursive: true });
    const tmp = `${credFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ claudeAiOauth: { accessToken: token, refreshToken: secret() } }));
    fs.renameSync(tmp, credFile);
  };
  const first = secret(30);
  write(first);
  const rootsOf = () => memberRoots({ homeDir: root, usersRoot });
  const h = harness({
    collectValues: () => collectCredentialFileValues(rootsOf()),
    watchTargets: () => credentialWatchTargets(rootsOf()),
  });
  await h.service.start();
  assert.equal(h.service.getKnownMatcher().has(first), true, 'start refreshes');
  assert.ok(h.service.watcherCount() > 0);
  const rotated = secret(30);
  write(rotated);
  await waitFor(() => h.service.getKnownMatcher().has(rotated));
  assert.equal(h.service.getKnownMatcher().has(first), false);
  assert.equal(readHostSet(h.options.dir).matcher?.has(rotated), true);
});

test('a member dir created after start is attached by the sweep', async () => {
  const root = tempRoot();
  const usersRoot = path.join(root, '.nassaj-users');
  fs.mkdirSync(usersRoot, { recursive: true });
  const rootsOf = () => memberRoots({ homeDir: root, usersRoot });
  const h = harness({
    collectValues: () => collectCredentialFileValues(rootsOf()),
    watchTargets: () => credentialWatchTargets(rootsOf()),
    sweepMs: 50,
  });
  await h.service.start();
  const token = secret(30);
  const file = path.join(usersRoot, '9', '.codex', 'auth.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ OPENAI_API_KEY: token }));
  await waitFor(() => h.service.getKnownMatcher().has(token));
});

test('switch: off is mirrored into the set; a bad DB MAC reads as on and reports macOk=false', () => {
  let sw = { enabled: false, macOk: true };
  const h = harness({ readSwitch: () => sw });
  assert.equal(h.service.refresh('off').enabled, false);
  assert.equal(readHostSet(h.options.dir).enabled, false);
  sw = { enabled: true, macOk: false };
  const status = h.service.refresh('tampered');
  assert.equal(status.enabled, true);
  assert.equal(status.macOk, false);
  assert.equal(readHostSet(h.options.dir).enabled, true);
});

test('a failing collection keeps the last set and reports the error code', () => {
  let fail = false;
  const kept = secret(30);
  const h = harness({ collectValues: () => { if (fail) throw new Error('boom'); return [kept]; } });
  h.service.refresh('ok');
  fail = true;
  const status = h.service.refresh('broken');
  assert.equal(status.lastError, 'collect_failed');
  assert.equal(h.service.getKnownMatcher().has(kept), true);
  assert.equal(readHostSet(h.options.dir).matcher?.has(kept), true);
});

test('staleness: status turns stale after 10 minutes without a successful refresh', () => {
  let now = Date.now();
  const h = harness({ now: () => now });
  h.service.refresh('ok');
  assert.equal(h.service.getStatus().stale, false);
  now += STALE_AFTER_MS + 1;
  assert.equal(h.service.getStatus().stale, true);
});

test('a damaged host key is replaced and audited; the hook reads the new set', () => {
  const h = harness();
  h.service.refresh('first');
  fs.writeFileSync(path.join(h.options.dir, HOST_KEY_FILE), 'damaged');
  const status = h.service.refresh('second');
  assert.equal(status.lastError, null);
  assert.equal(h.audits.filter((a) => a.action === 'model_redaction_key_replaced').length, 1);
  assert.equal(readHostSet(h.options.dir).state, 'ok');
});

test('in-server substring matcher: glued and encoded values; follows rotation', async () => {
  const h = harness();
  await h.service.start();
  const value = h.values()[0];
  const sub = h.service.getKnownSubstringMatcher();
  const text = `mysql -p${value} && echo ${encodeURIComponent(`${value}&`)}`;
  assert.deepEqual(sub.findAll(text).map(({ start, end }) => text.slice(start, end)), [value, value]);
  const next = secret(30);
  h.setValues([next]);
  h.service.refresh('rotate');
  assert.deepEqual(sub.findAll(`x${value}x`), [], 'the same handle sees the new set');
  assert.equal(sub.findAll(`backup_${next}.tar`).length, 1);
});

test('values below the eligibility bar never enter the set', () => {
  const h = harness();
  h.setValues(['short-pass', 'a'.repeat(40)]);
  h.service.refresh('low');
  assert.equal(h.service.getStatus().count, 0);
  assert.equal(h.service.getKnownMatcher().has('a'.repeat(40)), false);
});

test('unchanged digest (M2-1): no rebuild and no host.fp rewrite until the rewrite interval', () => {
  let now = Date.now();
  const h = harness({ now: () => now });
  const first = h.service.refresh('first');
  const file = path.join(h.options.dir, HOST_FP_FILE);
  const before = fs.readFileSync(file, 'utf8');
  now += 60_000;
  const second = h.service.refresh('sweep');
  assert.equal(second.generation, first.generation, 'same set, same generation');
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'host.fp not rewritten');
  assert.equal(second.updatedAt, first.updatedAt);
  now += 5 * 60_000;
  const third = h.service.refresh('sweep');
  assert.equal(third.generation, first.generation);
  assert.notEqual(fs.readFileSync(file, 'utf8'), before, 'generatedAt refreshed before it could go stale');
  assert.equal(readHostSet(h.options.dir, { now }).state, 'ok');
  h.setValues([secret(30)]);
  assert.equal(h.service.refresh('changed').generation, first.generation + 1);
});

test('a switch change alone is a new digest (rewritten at once)', () => {
  let sw = { enabled: true, macOk: true };
  const h = harness({ readSwitch: () => sw });
  const first = h.service.refresh('first');
  sw = { enabled: false, macOk: true };
  assert.equal(h.service.refresh('switch').generation, first.generation + 1);
  assert.equal(readHostSet(h.options.dir).enabled, false);
});

test('lazy (M2-1): the substring index is built on first use, once per generation', () => {
  const h = harness();
  h.service.refresh('first');
  assert.equal(h.service.getStatus().substringIndexBuilt, false);
  h.service.getKnownSubstringMatcher().findAll(`x${h.values()[0]}`);
  assert.equal(h.service.getStatus().substringIndexBuilt, true);
  h.service.refresh('same');
  assert.equal(h.service.getStatus().substringIndexBuilt, true, 'unchanged set keeps the index');
  h.setValues([secret(30)]);
  h.service.refresh('changed');
  assert.equal(h.service.getStatus().substringIndexBuilt, false, 'a new set drops the old index');
});

test('signal (M2-2): signalSecretsChanged() schedules a refresh of a started service', async () => {
  const h = harness();
  await h.service.start();
  const next = secret(30);
  h.setValues([next]);
  signalSecretsChanged();
  await waitFor(() => h.service.getKnownMatcher().has(next));
});

test('watchers (M2-5): a removed member dir drops its watcher; a recreated one is re-armed', async () => {
  const root = tempRoot();
  const usersRoot = path.join(root, '.nassaj-users');
  const memberDir = path.join(usersRoot, '4');
  const file = path.join(memberDir, '.codex', 'auth.json');
  const write = (token: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ OPENAI_API_KEY: token }));
  };
  write(secret(30));
  const rootsOf = () => memberRoots({ homeDir: root, usersRoot });
  const h = harness({
    collectValues: () => collectCredentialFileValues(rootsOf()),
    watchTargets: () => credentialWatchTargets(rootsOf()),
  });
  await h.service.start();
  const armed = h.service.watcherCount();
  assert.ok(armed >= 1);
  fs.rmSync(memberDir, { recursive: true, force: true });
  h.service.sweep();
  assert.equal(h.service.watcherCount(), armed - 1, 'the removed member dir is no longer watched');
  const token = secret(30);
  write(token);
  h.service.sweep();
  assert.equal(h.service.watcherCount(), armed);
  const rotated = secret(30);
  write(rotated);
  await waitFor(() => h.service.getKnownMatcher().has(rotated));
  assert.equal(h.service.getKnownMatcher().has(token), false);
});

test('round 2 (12): the substring drop count appears in status once the index is built', () => {
  const h = harness();
  h.service.refresh('first');
  assert.equal(h.service.getStatus().substringDropped, null, 'unknown before the lazy build');
  h.service.getKnownSubstringMatcher().findAll('nothing');
  assert.equal(h.service.getStatus().substringDropped, 0);
});
