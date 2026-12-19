/**
 * ADR-269 diagnostics: each harness status row shows, per proven feature, the installed version,
 * the last version a proof script recorded, and proven | unverified. Read-only: it feeds no gate,
 * so an unlisted version still runs and still shows as updatable.
 */
// B-1349: FIRST import — HOME becomes a /var/tmp sandbox before anything reads it.
import '@/shared/__tests__/sandbox-home.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { _resetLatestCache, getHarnessVersionStatus, invalidateInstalledVersion } from '../version-status.service.js';

import { harnessProofDiagnostics } from './harness-proofs.js';

test('an unlisted Claude CLI (9.9.9) is shown as unverified per feature, with the last proven version', () => {
  const proofs = harnessProofDiagnostics('claude', '9.9.9');
  assert.deepEqual(proofs.map((p) => p.feature), ['shared_writing', 'local_engine', 'credential_refresh']);
  for (const proof of proofs) {
    assert.equal(proof.installedVersion, '9.9.9');
    assert.equal(proof.proofStatus, 'unverified');
    assert.match(String(proof.lastProvenVersion), /^\d+\.\d+\.\d+/u, proof.feature);
  }
});

test('a proven version shows proven; the newest recorded version is the last proven one', () => {
  const local = harnessProofDiagnostics('claude', '2.1.312').find((p) => p.feature === 'local_engine');
  assert.deepEqual(local, { feature: 'local_engine', installedVersion: '2.1.312', lastProvenVersion: '2.1.312', proofStatus: 'proven' });
  const dsh = harnessProofDiagnostics('dsh', '0.2.2-rc.1');
  assert.deepEqual(dsh, [{ feature: 'local_engine', installedVersion: '0.2.2-rc.1', lastProvenVersion: '0.2.2-rc.1', proofStatus: 'proven' }]);
  const opencode = harnessProofDiagnostics('opencode', '1.18.40');
  assert.deepEqual(opencode, [{ feature: 'reviewed_build', installedVersion: '1.18.40', lastProvenVersion: '1.18.32', proofStatus: 'unverified' }]);
  assert.deepEqual(harnessProofDiagnostics('antigravity', '1.2.3'), [], 'a harness without proofs has no rows');
  assert.equal(harnessProofDiagnostics('codex', null)[0].proofStatus, 'unverified');
});

test('the status row carries the proofs and they gate nothing: 9.9.9 stays updatable', async () => {
  _resetLatestCache();
  invalidateInstalledVersion('claude');
  const status = await getHarnessVersionStatus('claude', {
    now: () => 1_000, isLeased: () => false, activeJobId: () => null, getJob: () => null, recoveryBlocked: () => false,
    pinEnabled: () => false, runVersion: async () => '9.9.9 (Claude Code)', fetchNpmLatest: async () => '9.9.9',
    fetchGithubLatest: async () => null, driftAudit: () => {}, compatVerified: () => false,
    versionLedger: { read: () => ({}), write: () => {} },
  });
  assert.equal(status!.installedVersion, '9.9.9');
  assert.equal(status!.updatable, true);
  assert.equal(status!.proofs?.length, 3);
  assert.ok(status!.proofs!.every((p) => p.proofStatus === 'unverified' && p.installedVersion === '9.9.9'));
});
