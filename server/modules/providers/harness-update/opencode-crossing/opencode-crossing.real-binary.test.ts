/**
 * ADR-268 S6 acceptance on REAL binaries, in the owner's terms: the crossing takes a snapshot,
 * installs the pinned 2.6.4 into an isolated HOME (the real npm tarball, every digest checked,
 * the real parity self-test), and the rollback restores 1.x and the member's store.
 *
 * Opt-in; nothing touches a live install, a live store or port 49374. Every path is a
 * /var/tmp world; the gen-1 binary is COPIED in; the tarball is a local copy of the pinned
 * asset served to the verified downloader under its pinned URL; the network is a dead proxy.
 *   NASSAJ_TEST_REAL_OPENCODE1_BINARY=<a 1.x opencode> \
 *   NASSAJ_TEST_OPENCODE2_TARBALL=/var/tmp/<scratch>/cli-linux-x64-2.6.4.tgz TMPDIR=/var/tmp \
 *     systemd-run --user --scope -p MemoryMax=2G \
 *     node scripts/run-isolated-node-tests.mjs server <this file>
 * RELEASE GATE for S8 and for every gen-2 pin bump.
 */

// B-1349: FIRST import — HOME becomes a /var/tmp sandbox before anything reads it.
import '@/shared/__tests__/sandbox-home.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';

import Database from 'better-sqlite3';

import { initializeDatabase } from '@/modules/database/index.js';
import { runOpenCode2ParitySelfTest } from '@/modules/providers/list/opencode/adapter/gen2/self-test.js';
import { OPENCODE_GEN2_RELEASE } from '@/modules/providers/list/opencode/adapter/install-layout.js';
import { AppError } from '@/shared/utils.js';

import { installCompatAsset } from '../opencode-asset.js';
import { startManualRollback } from '../rollback.service.js';
import { hashFile } from '../snapshot/durable-fs.js';
import { removeFixture, writeFixtureFile } from '../snapshot/__tests__/fixtures.js';
import { _setSnapshotRuntimeOverrides } from '../snapshot-runtime.js';
import { _setSharedSpawnLedger } from '../spawn-ledger.js';
import { _awaitHarnessJob, getHarnessUpdateJob } from '../update.service.js';
import { makeWorld, type World } from '../__tests__/harness-world.js';

import { hostPlatformRefusal } from './crossing-deps.js';
import { _setCrossingDepsOverrides, startOpenCodeCrossing } from './crossing.service.js';

const GEN1 = process.env.NASSAJ_TEST_REAL_OPENCODE1_BINARY?.trim() || '';
const TARBALL = process.env.NASSAJ_TEST_OPENCODE2_TARBALL?.trim() || '';
const skip = !GEN1 || !fs.existsSync(GEN1) || !TARBALL || !fs.existsSync(TARBALL)
  ? 'set NASSAJ_TEST_REAL_OPENCODE1_BINARY and NASSAJ_TEST_OPENCODE2_TARBALL to run' : false;
const DEAD_PROXY = 'http://127.0.0.1:9';
const run = promisify(execFile);
let w: World;

/** A clean env whose HOME and XDG dirs are `home` (a member tree or the world's HOME). */
function isolatedEnv(home: string): NodeJS.ProcessEnv {
  return { PATH: '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local/share'), XDG_STATE_HOME: path.join(home, '.local/state'),
    XDG_CACHE_HOME: path.join(home, '.cache'), TMPDIR: path.join(w.root, 'tmp'), OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_DISABLE_MODELS_FETCH: '1', HTTPS_PROXY: DEAD_PROXY, HTTP_PROXY: DEAD_PROXY, NO_PROXY: '127.0.0.1,localhost' };
}

async function cli(binary: string, args: string[], home = w.home): Promise<string> {
  const { stdout } = await run(binary, args, { env: isolatedEnv(home), timeout: 90_000 });
  return stdout.trim();
}

/** The verified downloader fetching the pinned URL; the bytes come from the local copy. */
const localFetch = (async (input: string | URL | Request) => {
  assert.equal(String(input), OPENCODE_GEN2_RELEASE.url);
  const size = fs.statSync(TARBALL).size;
  const body = Readable.toWeb(fs.createReadStream(TARBALL)) as ReadableStream<Uint8Array>;
  return new Response(body, { status: 200, headers: { 'content-length': String(size) } });
}) as typeof fetch;

const binary = () => path.join(w.home, '.opencode', 'bin', 'opencode');
const memberHome = () => path.join(w.home, '.nassaj-users', '1');
const memberStore = () => path.join(memberHome(), '.local', 'share', 'opencode', 'opencode.db');

function tables(file: string): Set<string> {
  const db = new Database(file, { readonly: true });
  try {
    return new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name));
  } finally {
    db.close();
  }
}

type Required = { kind: string; token: string }[];
async function requiredOf(p: Promise<unknown>): Promise<Required> {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof AppError && e.code === 'CONFIRMATION_REQUIRED', String(e));
    return (e.details as { required: Required }).required;
  }
  throw new Error('expected CONFIRMATION_REQUIRED');
}

before(async () => {
  if (skip) return;
  await initializeDatabase();
  w = makeWorld();
  fs.mkdirSync(path.join(w.root, 'tmp'));
  _setSharedSpawnLedger(w.ledger);
  _setSnapshotRuntimeOverrides({ ...w.rt, runVersion: async (cmd, args) => cli(cmd, args).catch(() => null) });
  _setCrossingDepsOverrides({
    // The release that carries S2 to S6 with the supported set {1, 2}; this one still says no.
    releaseSupportsGen2: () => true,
    bridgeReady: () => true,
    platformRefusal: () => hostPlatformRefusal(),
    asset: OPENCODE_GEN2_RELEASE,
    installAsset: (opts) => installCompatAsset({ ...opts, stagingParent: w.root, fetchImpl: localFetch }),
    selfTest: (bin) => runOpenCode2ParitySelfTest(bin, { scratchParent: w.root }),
  });
  fs.mkdirSync(path.dirname(binary()), { recursive: true });
  fs.copyFileSync(GEN1, binary());
  fs.chmodSync(binary(), 0o755);
  writeFixtureFile(path.join(w.home, '.opencode', 'bin', 'opencode2'), '#!/bin/sh\nexec "$(dirname "$0")/opencode" "$@"\n', 0o755);
  await cli(binary(), ['session', 'list'], memberHome());
  writeFixtureFile(path.join(path.dirname(memberStore()), 'auth.json'), '{"zai":{"type":"api","key":"before"}}', 0o600);
});

after(() => {
  _setSnapshotRuntimeOverrides(null);
  _setSharedSpawnLedger(null);
  _setCrossingDepsOverrides(null);
  if (w) removeFixture(w.root);
});

test('crossing then rollback with the real binaries', { skip, timeout: 600_000 }, async () => {
  const gen1Version = await cli(binary(), ['--version']);
  assert.match(gen1Version, /^1\.\d+\.\d+$/u);
  assert.equal(tables(memberStore()).has('session_v2'), false, 'a real gen-1 store to start from');

  const required = await requiredOf(startOpenCodeCrossing({ userId: 1, acks: undefined }));
  const crossed = await startOpenCodeCrossing({ userId: 1, acks: required.map((r) => ({ kind: r.kind, token: r.token })) });
  await _awaitHarnessJob(crossed.jobId);
  const job = getHarnessUpdateJob(crossed.jobId)!;
  assert.equal(job.status, 'succeeded', JSON.stringify({ error: job.error, log: job.log }));
  assert.equal(await cli(binary(), ['--version']), 'opencode v2.6.4');
  assert.equal(hashFile(binary()).sha256, OPENCODE_GEN2_RELEASE.binarySha256);
  assert.equal(tables(memberStore()).has('session_v2'), false, 'the crossing itself migrated no store');

  // The member's first gen-2 use migrates their store.
  await cli(binary(), ['session', 'list', '--standalone'], memberHome());
  assert.equal(tables(memberStore()).has('session_v2'), true);
  fs.writeFileSync(path.join(path.dirname(memberStore()), 'auth.json'), '{"zai":{"type":"api","key":"after"}}');

  await assert.rejects(startManualRollback({ harness: 'opencode', jobId: crossed.jobId, scope: 'binary', acks: undefined, userId: 1 }),
    (e: unknown) => e instanceof AppError && e.code === 'CROSSING_ROLLBACK_NEEDS_DATA');
  const dataAcks = await requiredOf(startManualRollback({ harness: 'opencode', jobId: crossed.jobId, scope: 'binary+data', acks: undefined, userId: 1 }));
  assert.deepEqual(dataAcks.map((r) => r.kind), ['memberDataRestore']);
  const back = await startManualRollback({ harness: 'opencode', jobId: crossed.jobId, scope: 'binary+data',
    acks: dataAcks.map((r) => ({ kind: r.kind, token: r.token })), userId: 1 });
  await _awaitHarnessJob(back.jobId);
  assert.equal(getHarnessUpdateJob(back.jobId)!.status, 'rolled_back');
  assert.equal(await cli(binary(), ['--version']), gen1Version);
  assert.equal(tables(memberStore()).has('session_v2'), false, 'the pre-crossing store is back');
  assert.equal(fs.readFileSync(path.join(path.dirname(memberStore()), 'auth.json'), 'utf8'), '{"zai":{"type":"api","key":"after"}}',
    'B-2083: the live auth.json (kept current on gen 2) is kept, not the snapshot copy');
  assert.notEqual(await cli(binary(), ['session', 'list'], memberHome()).catch(() => 'refused'), 'refused', 'gen 1 opens the restored store');
});
