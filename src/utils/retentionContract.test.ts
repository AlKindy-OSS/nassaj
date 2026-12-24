/**
 * ADR-259 (B-2037): edge cases of the client's retention contract parsers. The live
 * server output goes through the same functions in
 * server/modules/providers/services/__tests__/adr259-client-contract.test.ts.
 */
import { describe, expect, it } from 'vitest';

import {
  parseMemberRemovalRefusal, parseRemovalPreview, parseRetentionSweepStatus, parseStarResult, parseSweepConfirmAccepted,
  parseSweepDisarmed, parseUnstarWarning, readContractRefusal,
} from './retentionContract';

const status = (overrides: Record<string, unknown> = {}) => ({
  mode: 'dry_run', holdReason: 'first_run', retentionDays: 365, cutoff: '2025-12-17T00:00:00.000Z',
  preview: {
    total: 2, indexed: 10, byProvider: { codex: 2 },
    skipped: { starred: 0, busy: 0, scheduled: 0, badDate: 0, storeBlocked: 0, noStore: 0 },
    storeBlockedByProvider: {}, noStoreByProvider: {}, notListedByProvider: {}, computedAt: '2026-12-17T00:00:00.000Z',
  },
  cap: 50, lastRun: null,
  enginePin: { expected: 3650, source: 3650, managed: null, userFiles: { total: 0, pinned: 0 }, etcLink: false, ok: true },
  ...overrides,
});

describe('parseRetentionSweepStatus', () => {
  it.each([0, 366, 1.5, '7'])('rejects invalid closed retention %s', (closedRetentionDays) => {
    expect(parseRetentionSweepStatus(status({ closedRetentionDays }))).toBeNull();
  });

  it('reads the bare body and the success envelope alike', () => {
    expect(parseRetentionSweepStatus(status())?.preview?.indexed).toBe(10);
    expect(parseRetentionSweepStatus({ success: true, data: status() })?.mode).toBe('dry_run');
  });

  it('reads the policy_invalid status, which has no preview and no cap', () => {
    const parsed = parseRetentionSweepStatus(status({
      mode: 'held', holdReason: 'policy_invalid', retentionDays: null, cutoff: null, preview: null, cap: null,
    }));
    expect(parsed).toMatchObject({ mode: 'held', holdReason: 'policy_invalid', preview: null, cap: null });
  });

  it.each([
    ['an unknown mode', status({ mode: 'paused' })],
    ['an unknown hold reason', status({ holdReason: 'later' })],
    ['a preview without indexed', status({ preview: { ...status().preview, indexed: undefined } })],
    ['a negative count', status({ preview: { ...status().preview, byProvider: { codex: -1 } } })],
    ['a missing skip reason', status({ preview: { ...status().preview, skipped: { starred: 0 } } })],
    ['an unknown run outcome', status({ lastRun: { at: 'x', outcome: 'ok', eligible: 0, deleted: 0, skippedFreshFile: 0, failed: 0 } })],
    ['an engine pin without user files', status({ enginePin: { expected: 3650, ok: true } })],
    ['a refusal body', { error: 'Forbidden', code: 'FORBIDDEN' }],
    ['no body', null],
  ])('is null for %s', (_label, body) => {
    expect(parseRetentionSweepStatus(body)).toBeNull();
  });
});

describe('confirm and disarm answers', () => {
  it('reads the 202 and the dry-run answer, and nothing else', () => {
    expect(parseSweepConfirmAccepted({ mode: 'armed', runStarted: true })).toEqual({ mode: 'armed', runStarted: true });
    expect(parseSweepConfirmAccepted({ mode: 'armed' })).toBeNull();
    expect(parseSweepDisarmed({ mode: 'dry_run' })).toEqual({ mode: 'dry_run' });
    expect(parseSweepDisarmed({ mode: 'armed' })).toBeNull();
  });
});

describe('readContractRefusal', () => {
  it('reads the system-route shape { error, code, ...details }', () => {
    expect(readContractRefusal(409, { error: 'n grew', code: 'RETENTION_PREVIEW_CHANGED', extra: 1 })).toEqual({
      status: 409, code: 'RETENTION_PREVIEW_CHANGED', message: 'n grew', details: { extra: 1 },
    });
  });

  it('reads the AppError envelope and keeps the spread details', () => {
    const body = { success: false, error: { retentionDays: 30, code: 'UNSTAR_WOULD_EXPIRE', message: 'old', details: { retentionDays: 30 } } };
    expect(readContractRefusal(409, body)).toEqual({
      status: 409, code: 'UNSTAR_WOULD_EXPIRE', message: 'old', details: { retentionDays: 30 },
    });
  });

  it('has no code for a body without one', () => {
    expect(readContractRefusal(500, 'oops')).toEqual({ status: 500, code: null, message: null, details: {} });
  });
});

describe('unstar and star', () => {
  const warning = { success: false, error: { retentionDays: 30, lastActivity: '2025-01-01T00:00:00.000Z', code: 'UNSTAR_WOULD_EXPIRE' } };

  it('reads the warning only from a 409 with its code', () => {
    expect(parseUnstarWarning(409, warning)).toEqual({ retentionDays: 30, lastActivity: '2025-01-01T00:00:00.000Z' });
    expect(parseUnstarWarning(400, warning)).toBeNull();
    expect(parseUnstarWarning(409, { success: false, error: { code: 'SESSION_BUSY' } })).toBeNull();
  });

  it('keeps the warning when the period is missing, with no days to show', () => {
    expect(parseUnstarWarning(409, { error: { code: 'UNSTAR_WOULD_EXPIRE' } })).toEqual({ retentionDays: null, lastActivity: null });
  });

  it('reads the star state of a success answer', () => {
    expect(parseStarResult({ success: true, data: { sessionId: 's', starred: false } })).toBe(false);
    expect(parseStarResult({ success: true, data: {} })).toBeNull();
  });
});

describe('member removal', () => {
  it('reads the preview count and the 409 count', () => {
    expect(parseRemovalPreview({ keptOnlyByStar: 2 })).toBe(2);
    expect(parseRemovalPreview({ keptOnlyByStar: 1.5 })).toBeNull();
    expect(parseMemberRemovalRefusal(409, { error: 'x', code: 'MEMBER_STARS_WOULD_EXPIRE', keptOnlyByStar: 3 })).toBe(3);
    expect(parseMemberRemovalRefusal(409, { error: 'x', code: 'identity_changed' })).toBeNull();
    expect(parseMemberRemovalRefusal(200, { success: true })).toBeNull();
  });
});
