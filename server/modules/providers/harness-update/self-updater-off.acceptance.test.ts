/**
 * ADR-275 S5 acceptance, in the owner's terms: «لا يتغير الإصدار إلا من الزر», for Codex and agy as
 * for Claude. What each switch does to the real programs is proven in
 * self-updater-off.real-binary.test.ts; here every launch Nassaj makes carries it, and the button
 * says when a newer version is out.
 */

// B-1349: FIRST import — HOME becomes a /var/tmp sandbox before anything reads it.
import '@/shared/__tests__/sandbox-home.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { initializeDatabase } from '@/modules/database/index.js';
import { installManagedClaudeTerminalEnv, stripManagedClaudeTerminalEnv } from '@/services/isolation/managed-claude-terminal-env.js';
// eslint-disable-next-line boundaries/no-unknown -- the board services are the subject of the test.
import { createCustomCommand, getCustomAction } from '@/services/command-board-custom.js';
// eslint-disable-next-line boundaries/no-unknown -- the same.
import { buildRawSpawn } from '@/services/command-board-raw.js';
import { SYSTEM_ACTOR } from '@/services/isolation/credential-actor.js';
import { resolveProviderEnv } from '@/services/isolation/resolve-provider-env.js';
import { codexShellCommand } from '@/shared/codex-executable.js';
import { ALL_HARNESS_UPDATERS_OFF_ENV } from '@/shared/harness-updater-switches.js';

import { batchSkipReason } from '../../../../shared/harness-update-batch.js';

import { deriveHarnessNotices, HARNESS_UPDATE_DESCRIPTORS } from './descriptors.js';
import { defaultRunVersion } from './run-command.js';
import { makeFixtureRoot, removeFixture, writeFixtureFile } from './snapshot/__tests__/fixtures.js';
import { _resetLatestCache, _setVersionStatusTestDeps, fetchPublishedVersion, getHarnessVersionStatus } from './version-status.service.js';

const AGY_OFF = 'AGY_CLI_DISABLE_AUTO_UPDATE';
const CODEX_OFF = ['-c', 'check_for_update_on_startup=false'];
let root: string;

before(async () => {
  await initializeDatabase();
  root = makeFixtureRoot('nassaj-s5-');
});

after(() => {
  _setVersionStatusTestDeps(null);
  removeFixture(root);
});

/** An executable that prints its arguments and agy's switch. */
function echoProgram(rel: string): string {
  const file = path.join(root, rel);
  writeFixtureFile(file, `#!/bin/sh\necho "9.9.9 [$*] agy=$${AGY_OFF}"\n`, 0o755);
  return file;
}

test('agy: turns, the model list, sign-in and any terminal carry the off-switch', () => {
  // A plain terminal resolves as claude, and agy may be typed there.
  for (const provider of ['agy', 'claude', 'codex', 'opencode'] as const) {
    assert.equal(resolveProviderEnv(7, provider, { PATH: '/usr/bin' })[AGY_OFF], 'true', provider);
    assert.equal(resolveProviderEnv(SYSTEM_ACTOR, provider, { PATH: '/usr/bin' })[AGY_OFF], 'true', `${provider} (system)`);
  }
});

test('agy: both version probes carry the off-switch', async () => {
  const agy = echoProgram('.local/bin/agy');
  assert.match((await defaultRunVersion(agy, ['--version'])) ?? '', /agy=true/u);
  const seen = path.join(root, 'seen');
  writeFixtureFile(agy, `#!/bin/sh\necho "$${AGY_OFF}" > '${seen}'\necho 1.0.0\n`, 0o755);
  const saved = process.env.AGY_PATH;
  process.env.AGY_PATH = agy;
  try {
    _resetLatestCache();
    _setVersionStatusTestDeps({ fetchManifestVersion: async () => '1.0.0' });
    await getHarnessVersionStatus('antigravity');
  } finally {
    if (saved === undefined) delete process.env.AGY_PATH;
    else process.env.AGY_PATH = saved;
  }
  assert.equal(fs.readFileSync(seen, 'utf8').trim(), 'true');
});

test('codex: Nassaj\'s own terminals and sign-in switch its updater off', () => {
  const codex = echoProgram('codex-release/bin/codex');
  for (const args of [[], ['login', '--device-auth'], ['resume', '--include-non-interactive', 'abc']]) {
    const line = codexShellCommand({ executablePath: codex }, args);
    assert.match(execFileSync('bash', ['-c', line], { encoding: 'utf8' }),
      new RegExp(`\\[${[...CODEX_OFF, ...args].join(' ')}\\]`, 'u'));
  }
});

test('codex typed in a plain terminal switches its updater off, and Claude itself never gets the wrapper', () => {
  writeFixtureFile(path.join(process.env.HOME!, '.local', 'bin', 'claude'), '#!/bin/sh\n', 0o755);
  const bin = path.dirname(echoProgram('plain/codex'));
  const env = installManagedClaudeTerminalEnv({ PATH: `${bin}:/usr/bin:/bin` }, { userId: 7, mode: 'general' });
  const out = execFileSync('bash', ['--noprofile', '--norc', '-c', 'codex exec "a b"'], { env, encoding: 'utf8' });
  assert.match(out, /\[-c check_for_update_on_startup=false exec a b\]/u);
  assert.deepEqual(Object.keys(stripManagedClaudeTerminalEnv(env)).filter((name) => name.startsWith('BASH_FUNC_')), []);
});

test('codex and agy no longer warn that they may update themselves', () => {
  for (const id of ['codex', 'antigravity']) {
    assert.equal(deriveHarnessNotices(HARNESS_UPDATE_DESCRIPTORS[id])?.selfUpdating, false, id);
  }
});

test('agy: with its updater off, the button and "Update all" say when a newer version is out', async () => {
  const status = async (published: string | null) => {
    _resetLatestCache();
    return (await getHarnessVersionStatus('antigravity', {
      runVersion: async () => '1.6.2', fetchManifestVersion: async () => published,
    }))!;
  };
  const newer = await status('1.6.3');
  assert.deepEqual([newer.latestVersion, newer.upToDate, newer.reason, newer.updatable], ['1.6.3', false, 'update-available', true]);
  assert.equal(batchSkipReason(newer), null);
  assert.equal(batchSkipReason(await status('1.6.2')), 'up_to_date');
  const unknown = await status(null);
  assert.deepEqual([unknown.reason, unknown.updatable], ['probe-failed', true], 'the button stays when the vendor does not answer');
});

test('an installed version newer than the last published one read is not offered an "update" back', async () => {
  const against = async (installed: string, published: string) => {
    _resetLatestCache();
    const s = (await getHarnessVersionStatus('antigravity', {
      runVersion: async () => installed, fetchManifestVersion: async () => published,
    }))!;
    return [s.upToDate, s.reason];
  };
  assert.deepEqual(await against('1.6.4', '1.6.3'), [true, null]);
  assert.deepEqual(await against('1.6.9', '1.6.10'), [false, 'update-available']);
  for (const malformed of ['v1.6.4', '', '1.6', 'latest']) {
    assert.deepEqual(await against('1.6.3', malformed), [null, 'probe-failed'], `"${malformed}" is no version`);
  }
});

/** Serves `handler` on loopback for the length of `use`. */
async function withServer(handler: http.RequestListener, use: (base: string) => Promise<void>): Promise<void> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await use(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

test('the published version is read from the vendor\'s own address and from a small answer only', async () => {
  let sent = 0;
  let followed = false;
  await withServer((req, res) => {
    if (req.url === '/ok') return void res.end('{"version":"1.6.3"}');
    if (req.url === '/moved') return void res.writeHead(302, { location: '/elsewhere' }).end();
    if (req.url === '/elsewhere') { followed = true; return void res.end('{"version":"6.6.6"}'); }
    const chunk = Buffer.alloc(64 * 1024, 0x20);
    const more = () => {
      while (!res.destroyed) {
        sent += chunk.length;
        if (!res.write(chunk)) return void res.once('drain', more);
      }
    };
    more();
  }, async (base) => {
    assert.equal(await fetchPublishedVersion(`${base}/ok`), '1.6.3');
    assert.equal(await fetchPublishedVersion(`${base}/moved`), null);
    assert.equal(followed, false);
    const started = Date.now();
    assert.equal(await fetchPublishedVersion(`${base}/endless`), null);
    assert.ok(Date.now() - started < 4_000, 'given up at the size cap, not at the timeout');
    assert.ok(sent < 32 * 1024 * 1024, `${sent} bytes were taken`);
  });
});

test('command board: a harness started by a board command does not update itself', () => {
  const key = 's5-lint';
  assert.equal(createCustomCommand({ key, label: 'Lint', cmd: 'npm', args: ['run', 'lint'] }).ok, true);
  for (const env of [buildRawSpawn('agy models').env, getCustomAction(key)!.env] as Record<string, string>[]) {
    for (const [name, value] of Object.entries(ALL_HARNESS_UPDATERS_OFF_ENV)) assert.equal(env[name], value, name);
  }
});

const SERVER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
/** Users of the bare board env that need no switch, with the reason. */
const NO_SWITCH_NEEDED: Readonly<Record<string, string>> = {
  'modules/providers/harness-update/snapshot-runtime.ts': 'the env of the update itself',
  'modules/peer-relay/peer-harness-probe.ts': 'runs `--version` only, measured not to update',
};

test('guard: whatever starts a child under cleanSpawnEnv() adds the updater switches last', () => {
  const files = (fs.readdirSync(SERVER_ROOT, { recursive: true }) as string[])
    .filter((f) => /\.(?:js|ts)$/u.test(f) && !/\.test\.|(?:^|\/)(?:__tests__|tests)\//u.test(f));
  const missing: string[] = [];
  let users = 0;
  for (const file of files) {
    const code = fs.readFileSync(path.join(SERVER_ROOT, file), 'utf8').replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gmu, '');
    for (const line of code.split('\n').filter((l) => l.includes('cleanSpawnEnv()') && !l.includes('function '))) {
      users += 1;
      if (!(file in NO_SWITCH_NEEDED) && !/\.\.\.ALL_HARNESS_UPDATERS_OFF_ENV \}/u.test(line)) missing.push(`${file}: ${line.trim()}`);
    }
  }
  assert.ok(users >= 5, `the sweep found the known users (${users})`);
  assert.deepEqual(missing, []);
});
