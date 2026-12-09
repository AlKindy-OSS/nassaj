/**
 * ADR-248 Decision 10: the grant consent text follows the switch. The grants
 * overview tells the settings page whether a Claude grant keeps the member's own
 * settings, rules and hooks (NASSAJ_CLAUDE_GRANT_OWN_DIR), so the page never
 * states the old ADR-226 H3 behavior while the new one runs, or the reverse.
 * Runner: node:test. Sandboxed $HOME + throwaway DB before any import.
 */
import '@/shared/__tests__/sandbox-home.js';

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, it } from 'node:test';

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj-adr244-consent-'));
process.env.DATABASE_PATH = path.join(sandbox, 'test-db.sqlite');

const { initializeDatabase, closeConnection, userDb } = await import('@/modules/database/index.js');
const { buildCredentialGrantsOverviewForTests } = await import('./credential-grants.js');

await initializeDatabase();

after(() => {
  closeConnection();
  delete process.env.NASSAJ_CLAUDE_GRANT_OWN_DIR;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

it('the overview reports whether Claude grants keep the member own settings', () => {
  const me = userDb.createUser('adr244-consent', 'hash', 'user').id;
  process.env.NASSAJ_CLAUDE_GRANT_OWN_DIR = '1';
  assert.equal(buildCredentialGrantsOverviewForTests(me).claudeGrantOwnDir, true);
  process.env.NASSAJ_CLAUDE_GRANT_OWN_DIR = '0';
  assert.equal(buildCredentialGrantsOverviewForTests(me).claudeGrantOwnDir, false);
});
