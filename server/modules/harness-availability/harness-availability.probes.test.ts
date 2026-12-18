/**
 * ADR-258 M4 (T-2231): background probes skip a harness the owner turned off
 * without logging an error. The boot binary check is the one background probe
 * that reports per harness; a turned-off harness is not an operator action item.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { afterEach } from 'node:test';
import { fileURLToPath } from 'node:url';

import { getConnection } from '@/modules/database/index.js';
import { isHarnessTurnedOffByOwner } from '@/modules/harness-availability/index.js';
import { HARNESS_BINARY_SPECS, logUnresolvedHarnessBinaries } from '@/shared/harness-binaries.js';

import { HARNESS_AVAILABILITY_KEY, OWNER_TOGGLEABLE_HARNESS_IDS } from '../../../shared/harness-availability.contract.js';

function storeAvailability(value: string | null): void {
  const db = getConnection();
  if (value === null) db.prepare('DELETE FROM app_config WHERE key = ?').run(HARNESS_AVAILABILITY_KEY);
  else db.prepare('INSERT INTO app_config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(HARNESS_AVAILABILITY_KEY, value);
}

/** The ids the boot check warns about, with every toggleable binary forced unresolved. */
function reportedIds(): string[] {
  const reported: string[] = [];
  logUnresolvedHarnessBinaries((_message, details) => {
    for (const entry of (details.unresolved as Array<{ id: string }>)) reported.push(entry.id);
  }, isHarnessTurnedOffByOwner);
  return reported;
}

const saved = new Map<string, string | undefined>();
for (const id of OWNER_TOGGLEABLE_HARNESS_IDS) {
  const env = HARNESS_BINARY_SPECS[id].overrideEnv;
  saved.set(env, process.env[env]);
  process.env[env] = `/nonexistent/t2231/${id}`;
}

afterEach(() => storeAvailability(null));
process.on('exit', () => {
  for (const [env, value] of saved) {
    if (value === undefined) delete process.env[env];
    else process.env[env] = value;
  }
});

for (const harnessId of OWNER_TOGGLEABLE_HARNESS_IDS) {
  test(`the boot binary check does not report ${harnessId} while it is turned off`, () => {
    assert.ok(reportedIds().includes(harnessId), `${harnessId} is reported while on`);
    storeAvailability(JSON.stringify({
      disabled: [harnessId], defaultHarness: OWNER_TOGGLEABLE_HARNESS_IDS.find(id => id !== harnessId), revision: 1,
    }));
    const reported = reportedIds();
    assert.ok(!reported.includes(harnessId), `${harnessId} is skipped while off`);
    for (const other of OWNER_TOGGLEABLE_HARNESS_IDS.filter(id => id !== harnessId)) {
      assert.ok(reported.includes(other), `${other} is still reported`);
    }
  });
}

test('the server boot check passes the owner switch and harness-binaries stays free of the database', () => {
  // B-2053: the permission registry's compiled closure imports harness-binaries, so the owner
  // predicate is injected at boot instead of imported there (an @/ import breaks that closure).
  const serverRoot = fileURLToPath(new URL('../../', import.meta.url));
  const boot = fs.readFileSync(path.join(serverRoot, 'index.js'), 'utf8');
  assert.match(boot, /logUnresolvedHarnessBinaries\(console\.warn, isHarnessTurnedOffByOwner\);/);
  const binaries = fs.readFileSync(path.join(serverRoot, 'shared/harness-binaries.ts'), 'utf8');
  assert.doesNotMatch(binaries, /from '@\/|harness-availability|modules\/database/);
});
