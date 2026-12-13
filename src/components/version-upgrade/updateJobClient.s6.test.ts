/**
 * ADR-252 S6 (T-2193): the dialog's poll honours the server's `retryAfterMs`
 * (about 1 s while a job moves) and keeps its own backoff without it; a job
 * parked on sessions, terminals or scheduled messages reads as "scheduled";
 * and the elapsed clock counts from T0 (idle), never from the click.
 */
import i18next from 'i18next';
import { describe, expect, it } from 'vitest';

import arCommon from '../../i18n/locales/ar/common.json';

import {
  activationClockOrigin,
  isScheduledUpdate,
  nextPollDelay,
  normalizeUpdateJob,
  pollingDelay,
  type UpdateJobSnapshot,
} from './updateJobClient';

const queued = (autoActivation: Record<string, unknown> | null, autoActivate = true) => normalizeUpdateJob({
  state: 'restart_queued', autoActivate, autoActivation,
});

describe('nextPollDelay (ADR-252 S6, M1)', () => {
  it('honours retryAfterMs from the job status', () => {
    expect(nextPollDelay(5, 1_000)).toBe(1_000);
    expect(nextPollDelay(0, 2_500)).toBe(2_500);
  });

  it('bounds a hostile or odd retryAfterMs to 0.5–30 s', () => {
    expect(nextPollDelay(5, 10)).toBe(500);
    expect(nextPollDelay(5, 3_600_000)).toBe(30_000);
  });

  it('falls back to the exponential backoff when the hint is absent or not a number', () => {
    for (const hint of [undefined, null, '1000', Number.NaN, Number.POSITIVE_INFINITY, {}]) {
      expect(nextPollDelay(3, hint)).toBe(pollingDelay(3));
    }
    expect(nextPollDelay(20, undefined)).toBe(10_000);
  });
});

describe('isScheduledUpdate (ADR-252 S6)', () => {
  it('is scheduled while parked in awaiting_sessions', () => {
    expect(isScheduledUpdate(normalizeUpdateJob({ state: 'awaiting_sessions' }))).toBe(true);
  });

  it('is scheduled while automatic activation waits on sessions, terminals or scheduled messages', () => {
    expect(isScheduledUpdate(queued({ state: 'waiting_sessions', code: 'live_sessions', liveSessions: 2 }))).toBe(true);
    expect(isScheduledUpdate(queued({ state: 'waiting_terminals', code: 'open_terminals', liveSessions: 0,
      openTerminals: { count: 1, attached: 1, detached: 0, usernames: [] } }))).toBe(true);
    expect(isScheduledUpdate(queued({ state: 'waiting_scheduled', code: 'scheduled_messages_due' }))).toBe(true);
  });

  it('is not scheduled for a lock wait, a running restart, a refusal, or a manual restart', () => {
    expect(isScheduledUpdate(queued({ state: 'waiting_sessions', code: 'update_lock_contended' }))).toBe(false);
    expect(isScheduledUpdate(queued({ state: 'restarting' }))).toBe(false);
    expect(isScheduledUpdate(queued({ state: 'refused', code: 'x' }))).toBe(false);
    expect(isScheduledUpdate(queued({ state: 'waiting_sessions', code: 'live_sessions' }, false))).toBe(false);
    expect(isScheduledUpdate(normalizeUpdateJob({ state: 'staging' }))).toBe(false);
    expect(isScheduledUpdate(null)).toBe(false);
  });
});

describe('activationClockOrigin (ADR-252 S6)', () => {
  const T0 = Date.UTC(2026, 11, 12, 9, 0, 0);
  const job = (state: string, extra: Record<string, unknown> = {}): UpdateJobSnapshot =>
    normalizeUpdateJob({ state, ...extra });

  it('reads activationIdleAtMs from the snapshot', () => {
    expect(job('activating', { activationIdleAtMs: T0 }).activationIdleAtMs).toBe(T0);
    expect(job('activating', { activationIdleAtMs: '1' }).activationIdleAtMs).toBeNull();
    expect(job('activating').activationIdleAtMs).toBeNull();
  });

  it('has no origin until activation actually starts', () => {
    expect(activationClockOrigin(null, job('staging'), T0 + 5_000)).toBeNull();
    expect(activationClockOrigin(null, queued({ state: 'waiting_sessions', liveSessions: 1 }), T0)).toBeNull();
    expect(activationClockOrigin(T0, job('activated'), T0 + 9_000)).toBeNull();
  });

  it('counts from the server T0, never from when the dialog saw it', () => {
    expect(activationClockOrigin(null, job('activating', { activationIdleAtMs: T0 }), T0 + 7_000)).toBe(T0);
    expect(activationClockOrigin(T0 + 7_000, job('activating', { activationIdleAtMs: T0 }), T0 + 8_000)).toBe(T0);
    const restarting = normalizeUpdateJob({ state: 'restart_queued', autoActivate: true,
      autoActivation: { state: 'restarting' }, activationIdleAtMs: T0 });
    expect(activationClockOrigin(null, restarting, T0 + 2_000)).toBe(T0);
  });

  it('keeps the known origin across the restart, when the new process no longer knows T0', () => {
    expect(activationClockOrigin(T0, job('runtime_verifying'), T0 + 20_000)).toBe(T0);
  });

  it('falls back to the first moment activation was seen when no T0 exists', () => {
    expect(activationClockOrigin(null, job('activating'), T0 + 3_000)).toBe(T0 + 3_000);
  });

  it('ignores a T0 in the future', () => {
    expect(activationClockOrigin(null, job('activating', { activationIdleAtMs: T0 + 60_000 }), T0)).toBe(T0);
  });
});

describe('the scheduled session count reads as proper Arabic (ADR-252 S6)', () => {
  const instance = i18next.createInstance();
  instance.init({ lng: 'ar', resources: { ar: { common: arCommon } }, initImmediate: false });
  it.each([
    [1, 'جلسة حيّة واحدة'],
    [2, 'جلستان حيّتان'],
    [3, '3 جلسات حيّة'],
    [11, '11 جلسة حيّة'],
  ])('count %i reads %s', (count, text) => {
    expect(instance.t('versionUpdate.deferral.sessionCount', { ns: 'common', count })).toBe(text);
  });
});
