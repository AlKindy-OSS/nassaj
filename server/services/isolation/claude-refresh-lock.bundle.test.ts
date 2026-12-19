/**
 * B-1915 / ADR-269 G3 — evidence for the refresh-lock protocol Nassaj mirrors
 * (claude-refresh-lock.ts). Diagnostics only: no version gates a refresh.
 *
 * The general check, every installed CLI against the runtime capability probe,
 * is in claude-refresh-lock-capability.test.ts. Here: for every version in claude-refresh-lock-proven-versions.json (the live-probe
 * record) that is installed here, its readable-source bundle still carries the
 * full protocol: the two lock paths, the 60 s stale / 5 s update timings, the
 * re-read inside the lock, the legacy-lock contention exit and the owner-record
 * rule. Bytecode builds (2.1.353) keep only the string table; the live probe
 * proves their timings.
 * Versions not installed here are skipped (CI has no CLI). Read-only. Runner: node:test.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { readRefreshLockProvenVersions } from './claude-refresh-lock-proof.js';

const MARKERS = [
  '".oauth_refresh.lock"',
  'realpath:!1,stale:60000,update:5000',
  '}.lock`',
  'tengu_oauth_refresh_legacy_lock_contended',
  'tengu_oauth_token_refresh_race_resolved',
  '".oauth_refresh.lock.owner"',
  'no_owner_record',
];

/** Which markers occur in `file`, streamed with an overlap so none is split. */
async function markersIn(file: string): Promise<Set<string>> {
  const found = new Set<string>();
  const overlap = Math.max(...MARKERS.map((marker) => marker.length));
  let tail = '';
  for await (const chunk of fs.createReadStream(file, { encoding: 'latin1', highWaterMark: 8 * 1024 * 1024 })) {
    const window = tail + chunk;
    for (const marker of MARKERS) if (!found.has(marker) && window.includes(marker)) found.add(marker);
    tail = window.slice(-overlap);
  }
  return found;
}

for (const version of Object.keys(readRefreshLockProvenVersions())) {
  const bundle = path.join(os.userInfo().homedir, '.local', 'share', 'claude', 'versions', version);
  test(`CLI ${version} still carries the refresh-lock protocol Nassaj mirrors`, { skip: !fs.existsSync(bundle) }, async () => {
    const found = await markersIn(bundle);
    assert.deepEqual(MARKERS.filter((marker) => !found.has(marker)), [], `bundle ${version} lacks lock markers`);
  });
}
