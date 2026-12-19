/**
 * ADR-269 G3 — the refresh-lock capability probe reads the installed Claude CLI
 * file, never its version string, and caches the verdict until the file changes.
 * Runner: node:test.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';

import {
  REFRESH_LOCK_MARKERS,
  probeRefreshLockProtocol,
  resetRefreshLockProbeForTests,
} from './claude-refresh-lock-capability.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj-lock-probe-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
beforeEach(() => resetRefreshLockProbeForTests());

/** A fabricated CLI file: a version line plus, optionally, the lock markers in a bytecode-like string table. */
function fakeCli(name: string, markers: readonly string[]): string {
  const file = path.join(dir, name);
  const filler = 'x'.repeat(9 * 1024 * 1024); // markers land across the 8 MiB read boundary
  fs.writeFileSync(file, `#!/bin/sh\necho "9.9.9 (Claude Code)"\n${filler.slice(0, 8 * 1024 * 1024 - 60)}${markers.join('')}${filler}`);
  return file;
}

test('a CLI file carrying every lock marker is verified, whatever its version', async () => {
  const verdict = await probeRefreshLockProtocol(fakeCli('cli-with-markers', REFRESH_LOCK_MARKERS));
  assert.equal(verdict.verified, true);
  assert.deepEqual(verdict.missing, []);
  assert.match(verdict.fingerprint ?? '', /^\d+:\d+:\d+:\d+(\.\d+)?$/u);
});

test('a CLI file missing a marker is unverified and names what is missing', async () => {
  const verdict = await probeRefreshLockProtocol(fakeCli('cli-partial', REFRESH_LOCK_MARKERS.slice(0, -1)));
  assert.equal(verdict.verified, false);
  assert.deepEqual(verdict.missing, [REFRESH_LOCK_MARKERS.at(-1)]);
});

test('no CLI file (unresolved or deleted) is unverified, never a throw', async () => {
  assert.deepEqual(await probeRefreshLockProtocol(null), { verified: false, fingerprint: null, missing: [...REFRESH_LOCK_MARKERS] });
  const gone = await probeRefreshLockProtocol(path.join(dir, 'missing'));
  assert.equal(gone.verified, false);
});

const versionsDir = path.join(os.userInfo().homedir, '.local', 'share', 'claude', 'versions');
const installed = fs.existsSync(versionsDir) ? fs.readdirSync(versionsDir) : [];

// Read-only diagnostics on the real CLI files of this host (CI has none).
for (const version of installed) {
  test(`installed CLI ${version} passes the refresh-lock capability probe`, async () => {
    const verdict = await probeRefreshLockProtocol(path.join(versionsDir, version));
    assert.deepEqual(verdict.missing, [], `CLI ${version} no longer names the refresh-lock protocol`);
  });
}

test('the verdict is cached per file fingerprint and re-read once the file changes', async () => {
  const file = fakeCli('cli-update', []);
  assert.equal((await probeRefreshLockProtocol(file)).verified, false);
  const readStream = fs.createReadStream;
  let reads = 0;
  (fs as { createReadStream: typeof fs.createReadStream }).createReadStream = ((...args: Parameters<typeof readStream>) => {
    reads += 1;
    return readStream(...args);
  }) as typeof fs.createReadStream;
  try {
    assert.equal((await probeRefreshLockProtocol(file)).verified, false);
    assert.equal(reads, 0, 'an unchanged file is not read again');
    fs.writeFileSync(file, `#!/bin/sh\n${REFRESH_LOCK_MARKERS.join('|')}`); // the harness update replaced it
    assert.equal((await probeRefreshLockProtocol(file)).verified, true);
    assert.equal(reads, 1);
  } finally {
    (fs as { createReadStream: typeof fs.createReadStream }).createReadStream = readStream;
  }
});
