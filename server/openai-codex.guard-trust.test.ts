/**
 * B-2114: what a cloud Codex turn asks of the hook trust check before it spawns anything. The check
 * reads the trust again for another Codex build (so it needs the build's digest) and refuses a home
 * whose guards do not block on failure only where this server installed them.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, mock, test } from 'node:test';

import { acceptFixtureRuntimeCompat, createCodexMachineFixture } from './shared/tests/codex-release-fixture.js';

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'b2114-trust-args-'));
const cwd = path.join(sandbox, 'project');
fs.mkdirSync(path.join(sandbox, '.claude'), { recursive: true });
fs.mkdirSync(cwd);
fs.writeFileSync(path.join(sandbox, '.claude', 'AGENTS.md'), '# AGENTS.md — neutral nassaj governance\n');
Object.assign(process.env, { HOME: sandbox, DATABASE_PATH: path.join(sandbox, 'db.sqlite') });
process.env.CODEX_PATH = createCodexMachineFixture(path.join(sandbox, 'codex-machine')).launcher;
await acceptFixtureRuntimeCompat();

const realSetInterval = globalThis.setInterval;
globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => realSetInterval(...args).unref()) as typeof setInterval;

let installed: { ok: true; written: boolean; reason?: string } = { ok: true, written: true };
const asked: Array<Record<string, unknown>> = [];
const homeHooks = await import('./services/isolation/codex-home-hooks.js');
const hookTrust = await import('./services/isolation/codex-hook-trust.js');
mock.module('./services/isolation/codex-home-hooks.js', { namedExports: { ...homeHooks, materializeCodexHomeHooks: () => installed } });
mock.module('./services/isolation/codex-hook-trust.js', { namedExports: { ...hookTrust,
  ensureCodexHomeHookTrust: async (input: Record<string, unknown>) => { asked.push(input); throw new Error('stop before the spawn'); } } });

const { initializeDatabase, closeConnection, userDb } = await import('@/modules/database/index.js');
const { acquireCodexLaunchIdentity } = await import('@/shared/codex-executable.js');
const { queryCodex } = await import('./openai-codex.js');
globalThis.setInterval = realSetInterval;
await initializeDatabase();
const { id } = userDb.createUser('b2114-member', 'hash', 'user');
after(() => { closeConnection(); fs.rmSync(sandbox, { recursive: true, force: true }); });

for (const [name, result, requireBlocking] of [
  ['a home this server installed', { ok: true, written: false }, true],
  ['a home it does not install', { ok: true, written: false, reason: 'operator_home' }, false],
] as const) {
  test(`the trust check gets the Codex build and whether the guards must block: ${name}`, async () => {
    asked.length = 0;
    installed = result;
    await Promise.resolve(queryCodex('ping', { cwd, model: 'gpt-5-codex' }, { userId: id, send: () => {} } as never)).catch(() => {});
    const identity = acquireCodexLaunchIdentity();
    assert.equal(asked.length, 1);
    assert.ok(identity.treeDigest);
    assert.deepEqual([asked[0].codexBin, asked[0].codexDigest, asked[0].cwd, asked[0].requireBlocking],
      [identity.executablePath, identity.treeDigest, cwd, requireBlocking]);
  });
}
