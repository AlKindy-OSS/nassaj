/**
 * T-2255 H1 (ADR-276 D10 points 3, 5 and 6; B1, B5 to B8, B11 and B14) on a simulated Windows: the button
 * installs Claude after its checks, every failure has its own sentence and leaves nothing behind, and a
 * running install keeps the desktop edition open.
 */
// FIRST import: HOME becomes a sandbox before anything reads it.
import '@/shared/__tests__/sandbox-home.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, mock, test } from 'node:test';

import { HarnessBinaryUnresolvedError } from '@/shared/harness-binaries.js';
import { setApplicationWriterGateForTests, TERMINAL_WRITER_KINDS } from '@/services/update-writer-lease.js';

import { activateDesktopProfile } from '../../../platform/desktop-profile.js';
import { closeDesktopGateIfIdle, createDesktopUpdateGate } from '../../../platform/desktop-update-gate.js';

import {
  bucket, CERTIFICATES, claudeExe, ended, home, install, makeWindowsWorld, onWindowsComputer, placeItself, PROGRAM, signedBy, VERSION, workFolder, workLeft,
  type WindowsWorld,
} from './__tests__/windows-install-world.js';
import { _resetInstallSlot, _setInstallTestDeps, removeOrphanInstallDirs, startHarnessInstall } from './install.service.js';
import { _resetHarnessLeases, isHarnessLeased } from './lease.js';
import { _awaitHarnessJob, getHarnessUpdateJob } from './update-jobs.js';

process.env.NODE_ENV = 'test';
let world: WindowsWorld;

beforeEach(() => { world = makeWindowsWorld(); });
afterEach(() => {
  mock.restoreAll();
  _setInstallTestDeps(null);
});

test('B1: one press installs Claude at its place, checked before its first run', async () => {
  const job = await install(world);
  assert.equal(job.status, 'succeeded', JSON.stringify(job.error));
  assert.equal(job.toVersion, VERSION);
  assert.deepEqual(fs.readFileSync(claudeExe), PROGRAM);
  assert.deepEqual(workLeft(), []);

  const [signature, installer, version] = world.runs;
  assert.equal(world.runs.length, 3);
  assert.equal(signature.cmd, 'D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.deepEqual(signature.args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-Command']);
  assert.equal(signature.opts.env.NASSAJ_SIGNED_FILE, installer.cmd, 'the file that runs is the file that was checked');
  assert.equal(signature.args[3].includes(home), false, 'no path is command text');
  assert.deepEqual(installer.args, ['install', VERSION]);
  assert.equal(path.dirname(path.dirname(installer.cmd)), workFolder);
  assert.deepEqual([version.cmd, version.args, version.opts.timeoutMs], [claudeExe, ['--version'], 60_000]);
  assert.equal(job.log.join('\n').includes(home), false);
});

test('the vendor programs get the fixed variables alone', async () => {
  await install(world);
  const [signature, installer] = world.runs;
  const fixed = ['APPDATA', 'LOCALAPPDATA', 'PATH', 'SystemDrive', 'SystemRoot', 'TEMP', 'USERPROFILE'];
  assert.deepEqual(Object.keys(installer.opts.env).sort(), [...fixed, 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC'].sort());
  assert.deepEqual(Object.keys(signature.opts.env).sort(), [...fixed, 'NASSAJ_SIGNED_FILE'].sort());
  assert.equal(installer.opts.env.PATH, 'D:\\Windows\\System32;D:\\Windows\\System32\\WindowsPowerShell\\v1.0');
  assert.equal(installer.opts.env.USERPROFILE, home);
});

const noNetwork = (async () => { throw new TypeError('fetch failed'); }) as typeof fetch;
const fullDisk = Object.assign(new Error('no space'), { code: 'ENOSPC' });
type Failure = { code: string; reads: RegExp; arrange: (w: WindowsWorld) => void; isBeforeFirstRun?: false };
const FAILURES: Record<string, Failure> = {
  'a changed byte': { code: 'digest_mismatch', reads: /not the one the vendor published/,
    arrange: (w) => { w.deps.fetchImpl = bucket(w, { served: Buffer.from('MZ fake claudX') }); } },
  'another signer': { code: 'signature_rejected', reads: /signature of Anthropic/,
    arrange: (w) => { w.signature = () => signedBy(CERTIFICATES.otherCompany); } },
  'two companies in the certificate': { code: 'signature_rejected', reads: /signature/,
    arrange: (w) => { w.signature = () => signedBy(CERTIFICATES.twoCompanies); } },
  'the company hidden in another name': { code: 'signature_rejected', reads: /signature/,
    arrange: (w) => { w.signature = () => signedBy(CERTIFICATES.hiddenInName); } },
  'no signature': { code: 'signature_rejected', reads: /signature/, arrange: (w) => { w.signature = () => signedBy('', 'NotSigned', 'None'); } },
  'a changed signed file': { code: 'signature_rejected', reads: /signature/,
    arrange: (w) => { w.signature = () => signedBy(CERTIFICATES.anthropic, 'HashMismatch'); } },
  'a catalogue signature': { code: 'signature_rejected', reads: /signature/,
    arrange: (w) => { w.signature = () => signedBy(CERTIFICATES.anthropic, 'Valid', 'Catalog'); } },
  'PowerShell is blocked': { code: 'verifier_unavailable', reads: /PowerShell did not answer/,
    arrange: (w) => { w.signature = () => ended({ code: null, spawnError: 'EACCES' }); } },
  'little free space': { code: 'insufficient_space', reads: /1\.5 GB/, arrange: (w) => { w.deps.freeBytes = () => 1024 ** 3; } },
  'the disk fills up': { code: 'insufficient_space', reads: /1\.5 GB/,
    arrange: () => { mock.method(fs, 'writeSync', () => { throw fullDisk; }); } },
  'no network': { code: 'download_failed', reads: /could not be reached.*does not use a proxy\./, arrange: (w) => { w.deps.fetchImpl = noNetwork; } },
  'a low version with another signer': { code: 'signature_rejected', reads: /signature/, arrange: (w) => {
    w.deps.fetchImpl = bucket(w, { version: '1.0.0' });
    w.signature = () => signedBy(CERTIFICATES.otherCompany);
  } },
  'Windows blocks the program': { code: 'program_blocked', reads: /did not let the program start/, isBeforeFirstRun: false,
    arrange: (w) => { w.install = () => ended({ code: null, spawnError: 'EACCES' }); } },
  'an old processor': { code: 'processor_unsupported', reads: /AVX2/, isBeforeFirstRun: false,
    arrange: (w) => { w.install = () => ended({ code: 0xC000001D }); } },
  'the installer fails': { code: 'install_failed', reads: /install failed/, isBeforeFirstRun: false,
    arrange: (w) => { w.install = () => ended({ code: 1 }); } },
  'the installer takes too long': { code: 'install_timeout', reads: /too long/, isBeforeFirstRun: false,
    arrange: (w) => { w.install = () => ended({ code: null, timedOut: true }); } },
  'the installer places another file': { code: 'verify_failed', reads: /was removed/, isBeforeFirstRun: false,
    arrange: (w) => { const { install: place } = w; w.install = (run) => { const end = place(run); fs.writeFileSync(claudeExe, 'MZ other'); return end; }; } },
  'the installed program answers another version': { code: 'verify_failed', reads: /was removed/, isBeforeFirstRun: false,
    arrange: (w) => { w.version = () => ended({ stdout: '2.1.300 (Claude Code)' }); } },
};

for (const [name, { code, reads, arrange, isBeforeFirstRun = true }] of Object.entries(FAILURES)) {
  test(`B6: ${name} ends with ${code} and leaves nothing`, async () => {
    arrange(world);
    const { status, error, log } = await install(world);
    mock.restoreAll();
    assert.deepEqual([status, error?.code], ['failed', code]);
    assert.match(error?.message ?? '', reads);
    assert.match(error?.messageAr ?? '', /[؀-ۿ]/u);
    assert.equal(fs.existsSync(claudeExe), false, log.join('\n'));
    assert.deepEqual(workLeft(), []);
    assert.equal(world.runs.some(({ args }) => args[0] === 'install'), !isBeforeFirstRun, 'nothing runs before it is proven');
    assert.equal(isHarnessLeased('claude'), false, 'the button works again');
  });
}

test('B6: a cut network names the proxy of the computer without its user and password', async () => {
  world.deps.fetchImpl = noNetwork;
  world.deps.serverEnv = () => ({ https_proxy: 'http://salem:hunter2@proxy.example:3128' });
  const { error, log } = await install(world);
  for (const text of [error?.message, error?.messageAr]) assert.match(text ?? '', /proxy\.example:3128/);
  assert.doesNotMatch(JSON.stringify([error, log, world.audits]), /salem|hunter2/);
});

test('B-2273: Windows accepts a low version after publisher, file and installed version checks', async () => {
  world.deps.fetchImpl = bucket(world, { version: '1.0.0' });
  world.version = () => ended({ stdout: '1.0.0 (Claude Code)' });
  const job = await install(world);
  assert.deepEqual([job.status, job.toVersion], ['succeeded', '1.0.0']);
  assert.deepEqual(world.runs.map(({ args }) => args[0]), ['-NoProfile', 'install', '--version']);
});

test('B8: a program that is there is refused and stays as it is, healthy or damaged', async () => {
  for (const [content, code] of [['MZ mine', 'HARNESS_ALREADY_INSTALLED'], ['damaged', 'HARNESS_INSTALL_INVALID']]) {
    fs.mkdirSync(path.dirname(claudeExe), { recursive: true });
    fs.writeFileSync(claudeExe, content);
    await assert.rejects(install(world), { code });
    assert.equal(fs.readFileSync(claudeExe, 'utf8'), content);
  }
  assert.deepEqual([world.runs, world.fetched], [[], []]);
});

test('B7: folders of a server that was closed by force are removed at the next start, whatever their age', async () => {
  const orphan = path.join(workFolder, 'nassaj-harness-install-abcdef');
  fs.mkdirSync(orphan, { recursive: true });
  fs.writeFileSync(path.join(orphan, 'claude.exe'), 'MZ');
  await onWindowsComputer(() => assert.equal(removeOrphanInstallDirs(workFolder), 1));
  assert.deepEqual(workLeft(), []);
  assert.equal((await install(world)).status, 'succeeded');
});

const desktop = createDesktopUpdateGate({ projectPath: home });
const nothingElse = { terminalKinds: TERMINAL_WRITER_KINDS, countSessions: () => 0 };
const desktopLease = () => desktop.acquireWriterLease({ kind: 'harness-install' });

test('B14: an installer that cannot be stopped blocks installs until a restart, and never the restart', async () => {
  world.deps.acquireWriterLease = desktopLease;
  world.install = () => ended({ code: null, timedOut: true, quiesced: false });
  const { status, error } = await install(world);
  assert.deepEqual([status, error?.code], ['failed', 'installer_still_running']);
  assert.match(error?.message ?? '', /Close Nassaj and open it again/);
  assert.equal(workLeft().length, 1, 'nothing is deleted under a running installer');
  for (const id of ['claude', 'opencode'] as const) await assert.rejects(install(world, id), { code: 'HARNESS_INSTALL_STUCK' }, id);

  // The restart, with the old installer still running from its folder.
  _resetInstallSlot();
  _resetHarnessLeases();
  world.fetched.length = 0;
  const rmSync = mock.method(fs, 'rmSync', () => { throw Object.assign(new Error('in use'), { code: 'EPERM' }); });
  assert.equal((await install(world)).error?.code, 'installer_still_running');
  assert.deepEqual(world.fetched, [], 'refused before any download');
  rmSync.mock.restore();

  world.install = placeItself;
  assert.equal((await install(world)).status, 'succeeded', 'once it has ended, the button works');
});

test('B11: on a server an install takes no writer lease', async () => {
  const asked: string[] = [];
  setApplicationWriterGateForTests({ acquireWriterLease: async ({ kind }: { kind: string }) => { asked.push(kind); return { release() {} }; } });
  const { acquireWriterLease: _none, ...deps } = world.deps;
  const resolveBinary = () => { throw new HarnessBinaryUnresolvedError('claude', 'not-installed', 'missing'); };
  _setInstallTestDeps({ ...deps, resolveBinary, sources: {} });
  await startHarnessInstall('claude', { userId: 1 }).done;
  assert.deepEqual(asked, []);
});

test('B5: the application cannot close from the press to the end of the install', async () => {
  // The shipped wiring: the desktop profile and its gate, nothing injected.
  activateDesktopProfile({ dataLock: {} });
  setApplicationWriterGateForTests(desktop);
  delete world.deps.acquireWriterLease;
  let closedInside = true;
  const { install: place } = world;
  world.install = (run) => { closedInside = closeDesktopGateIfIdle(nothingElse); return place(run); };
  _setInstallTestDeps(world.deps);
  await onWindowsComputer(async () => {
    const { jobId } = startHarnessInstall('claude', { userId: 1 });
    assert.equal(closeDesktopGateIfIdle(nothingElse), false, 'counted in the tick of the press');
    await _awaitHarnessJob(jobId);
    assert.equal(getHarnessUpdateJob(jobId)?.status, 'succeeded');
  });
  assert.equal(closedInside, false);
});

test('an application that is already closing starts nothing', async () => {
  world.deps.acquireWriterLease = desktopLease;
  assert.equal(closeDesktopGateIfIdle(nothingElse), true, 'every install above gave its lease back');
  const { status, error } = await install(world);
  assert.deepEqual([status, error?.code], ['failed', 'application_closing']);
  assert.deepEqual([world.runs, world.fetched, fs.existsSync(workFolder)], [[], [], false]);
});

test('a claude.exe that the user installed during the download stays, also when ours fails', async () => {
  const placeByHand = () => { fs.mkdirSync(path.dirname(claudeExe), { recursive: true }); fs.writeFileSync(claudeExe, 'MZ mine'); };
  for (const [served, code] of [[PROGRAM, 'HARNESS_ALREADY_INSTALLED'], [Buffer.from('MZ fake claudX'), 'digest_mismatch']] as const) {
    fs.rmSync(claudeExe, { force: true });
    const vendor = bucket(world, { served });
    world.deps.fetchImpl = (async (url: string) => { if (url.endsWith('claude.exe')) placeByHand(); return vendor(url); }) as typeof fetch;
    const { error } = await install(world);
    assert.equal(error?.code, code);
    assert.match(error?.messageAr ?? '', /[\u0600-\u06FF]/u);
    assert.equal(fs.readFileSync(claudeExe, 'utf8'), 'MZ mine');
  }
  assert.equal(world.runs.some(({ args }) => args[0] === 'install'), false);
  assert.deepEqual(workLeft(), []);
});
