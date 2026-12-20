/**
 * ADR-252 S6 (T-2193): the dialog's poll honours the server's `retryAfterMs`
 * (about 1 s while a job moves) and keeps its own backoff without it; a job
 * parked on sessions, terminals or scheduled messages reads as "scheduled".
 */
import i18next from 'i18next';
import { describe, expect, it } from 'vitest';

import arCommon from '../../i18n/locales/ar/common.json';

import {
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

describe('activationIdleAtMs (ADR-252 S6)', () => {
  const T0 = Date.UTC(2026, 11, 12, 9, 0, 0);
  const job = (state: string, extra: Record<string, unknown> = {}): UpdateJobSnapshot =>
    normalizeUpdateJob({ state, ...extra });

  it('reads activationIdleAtMs from the snapshot', () => {
    expect(job('activating', { activationIdleAtMs: T0 }).activationIdleAtMs).toBe(T0);
    expect(job('activating', { activationIdleAtMs: '1' }).activationIdleAtMs).toBeNull();
    expect(job('activating').activationIdleAtMs).toBeNull();
  });
});

describe('the scheduled session count reads as proper Arabic (ADR-252 S6)', () => {
  const instance = i18next.createInstance();
  instance.init({ lng: 'ar', resources: { ar: { common: arCommon } }, initAsync: false });
  it.each([
    [1, 'بانتظار جلسة مفتوحة واحدة'],
    [2, 'بانتظار جلستين مفتوحتين'],
    [3, 'بانتظار 3 جلسات مفتوحة'],
    [11, 'بانتظار 11 جلسة مفتوحة'],
  ])('count %i reads %s', (count, text) => {
    expect(instance.t('versionUpdate.wait.sessionsTitle', { ns: 'common', count })).toBe(text);
  });
});
