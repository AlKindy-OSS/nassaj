import { describe, expect, it } from 'vitest';

import { normalizeUpdateJob, type UpdateJobSnapshot } from './updateJobClient';
import { replaceRefusal, replaceRequestBody, staleUpdateTarget } from './updateJobReplace';

const URL = '/api/system/update/jobs/0b6a3c1e-1d2f-4a5b-8c7d-9e0f1a2b3c4d';
const job = (extra: Partial<UpdateJobSnapshot> = {}): UpdateJobSnapshot => ({
  state: 'restart_queued', statusUrl: URL, targetVersion: '2.3.3.15',
  replaceable: { ok: true, reason: null }, latestVersion: '2.3.3.17', ...extra,
});

describe('normalizeUpdateJob replace fields (ADR-253 F3)', () => {
  it('reads replaceable and latestVersion', () => {
    const snap = normalizeUpdateJob({ state: 'restart_queued', replaceable: { ok: false, reason: 'worker_running' }, latestVersion: '2.3.3.17' });
    expect(snap.replaceable).toEqual({ ok: false, reason: 'worker_running' });
    expect(snap.latestVersion).toBe('2.3.3.17');
  });

  it('leaves them unknown from an older server and rejects malformed values', () => {
    expect(normalizeUpdateJob({ state: 'accepted' }).replaceable).toBeUndefined();
    const snap = normalizeUpdateJob({ state: 'accepted', replaceable: { ok: false, reason: '<b>x</b>' }, latestVersion: '2.3<script>' });
    expect(snap.replaceable).toEqual({ ok: false, reason: 'changed' });
    expect(snap.latestVersion).toBeNull();
    expect(normalizeUpdateJob({ state: 'accepted', replaceable: { ok: 'yes' } }).replaceable).toBeUndefined();
  });
});

describe('staleUpdateTarget', () => {
  it('reports the pending and the newer latest version', () => {
    expect(staleUpdateTarget(job(), [], null)).toEqual({
      pendingVersion: '2.3.3.15', latestVersion: '2.3.3.17', replaceable: { ok: true, reason: null },
    });
  });

  it('is null when the job already targets the latest, is terminal, or the server is older', () => {
    expect(staleUpdateTarget(job({ targetVersion: '2.3.3.17' }), [], null)).toBeNull();
    expect(staleUpdateTarget(job({ state: 'superseded' }), [], null)).toBeNull();
    expect(staleUpdateTarget(job({ replaceable: undefined }), ['2.3.3.17'], null)).toBeNull();
    expect(staleUpdateTarget(null, [], null)).toBeNull();
  });

  it('compares versions numerically and takes the newest candidate', () => {
    expect(staleUpdateTarget(job({ targetVersion: '2.3.3.9', latestVersion: null }), ['2.3.3.10'], null)?.latestVersion).toBe('2.3.3.10');
    expect(staleUpdateTarget(job(), ['2.3.3.18', null, 'junk'], null)?.latestVersion).toBe('2.3.3.18');
  });

  it('applies a remembered refusal only to the same job and the same latest', () => {
    const block = { statusUrl: URL, latestVersion: '2.3.3.17', reason: 'gate_closed' };
    expect(staleUpdateTarget(job(), [], block)?.replaceable).toEqual({ ok: false, reason: 'gate_closed' });
    expect(staleUpdateTarget(job(), ['2.3.3.18'], block)?.replaceable.ok).toBe(true);
    expect(staleUpdateTarget(job({ statusUrl: '/other' }), [], block)?.replaceable.ok).toBe(true);
  });
});

describe('replaceRequestBody', () => {
  it('consents to exactly the version it requests', () => {
    expect(replaceRequestBody('id-1', '2.3.3.17')).toEqual({
      expectedVersion: '2.3.3.17', replaceJobId: 'id-1', consent: { version: '2.3.3.17' },
      activateWhenIdle: true, deferUntilIdle: true,
    });
  });
});

describe('replaceRefusal', () => {
  const cases: Array<[number, Record<string, unknown>, string | null, string | null, string | null]> = [
    [409, { code: 'update_target_not_latest', latestVersion: '2.3.3.18' }, 'versionUpdate.staleTarget.errors.notLatest', 'latest_unknown', '2.3.3.18'],
    [409, { code: 'update_target_not_latest', reason: 'discovery_unavailable' }, 'versionUpdate.staleTarget.errors.discoveryUnavailable', 'latest_unknown', null],
    [409, { code: 'update_not_replaceable', reason: 'in_flight_restart' }, null, 'in_flight_restart', null],
    [409, { code: 'update_not_replaceable' }, null, 'changed', null],
    [409, { code: 'update_consent_mismatch' }, 'versionUpdate.staleTarget.errors.consentMismatch', null, null],
    [409, { code: 'idempotency_mismatch' }, 'versionUpdate.staleTarget.errors.idempotencyMismatch', null, null],
    [409, { code: 'update_replace_target_not_active' }, 'versionUpdate.staleTarget.errors.notActive', 'changed', null],
    [409, { code: 'update_target_not_newer' }, 'versionUpdate.staleTarget.errors.notNewer', 'not_newer', null],
    [404, { code: 'update_job_not_found' }, 'versionUpdate.staleTarget.errors.notFound', 'changed', null],
    [403, {}, 'versionUpdate.errors.authorization', null, null],
    [429, {}, 'versionUpdate.errors.rateLimited', null, null],
    [503, { code: 'update_schema_unavailable' }, 'versionUpdate.staleTarget.errors.failed', null, null],
  ];
  it.each(cases)('%i %j', (status, body, messageKey, blockReason, newerLatest) => {
    expect(replaceRefusal(status, body)).toEqual({ messageKey, blockReason, newerLatest });
  });
});
