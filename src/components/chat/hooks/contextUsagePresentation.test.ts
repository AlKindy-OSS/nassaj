import { describe, expect, it } from 'vitest';

import { contextUsagePresentation, newestContextUsage } from './contextUsagePresentation';
import { nativeSnapshot } from './contextUsagePresentation.fixtures';

const read = (snapshot: unknown, provider = 'codex') => contextUsagePresentation({ contextSnapshot: snapshot }, provider, 's1', 'm1');

describe('context usage presentation provenance', () => {
  it('preserves real occupancy and the original threshold separately', () => {
    expect(read(nativeSnapshot())).toMatchObject({ used: 120_000, window: 240_000, native: 200_000, proposed: 120_000 });
  });
  it('does not treat last-request input as current occupancy', () => {
    expect(read(nativeSnapshot({ usageKind: 'last_request_input' }))).toMatchObject({ used: null, lastInput: 120_000 });
  });
  it('surfaces transcript input tokens as a ring estimate when observedAt is absent', () => {
    // server/index.js sets observedAt=null for Claude sessions restored from transcript
    // (commit 7855652d5). The ring must show a percentage rather than '?' for past sessions.
    const transcript = nativeSnapshot({ usageKind: 'last_request_input', observedAt: null });
    expect(read(transcript)).toMatchObject({ used: 120_000, window: 240_000 });
    // A null observedAt on a live kind (native_reported_context) stays fully invalid.
    expect(read(nativeSnapshot({ observedAt: null }))).toMatchObject({ used: null, window: null });
  });
  it('never trusts a legacy or cumulative-only counter', () => {
    expect(contextUsagePresentation({ used: 160_000, total: 258_400, cumulativeUsed: 20_000_000 }, 'codex', 's1', 'm1')).toMatchObject({ used: null, window: null, cumulative: 20_000_000 });
  });
  it.each([{ provider: 'claude' }, { sessionId: 'old' }, { modelId: 'old' }, { modelId: null }, { source: '' }, { observedAt: null }, { observedAt: 'bad' }, { version: 2 }])('invalidates mismatched or incomplete native identity %j', (patch) => {
    expect(read(nativeSnapshot(patch))).toMatchObject({ used: null, window: null, proposed: null });
  });
  it.each([null, undefined, -1, NaN, Infinity, '200', 1.5, Number.MAX_SAFE_INTEGER + 1])('rejects non-numeric, missing or invalid counts %s', (value) => {
    expect(read(nativeSnapshot({ usedTokens: value, windowTokens: value }))).toMatchObject({ used: null, window: null });
  });
  it('accepts a proven zero without inventing a positive window', () => {
    expect(read(nativeSnapshot({ usedTokens: 0, windowTokens: 0 }))).toMatchObject({ used: 0, window: null });
  });
  it('does not repeatedly multiply a policy-adjusted threshold', () => {
    expect(read(nativeSnapshot({ proposedCompactTokens: 72_000 })).proposed).toBeNull();
    expect(read(nativeSnapshot({ nativeCompactTokens: null })).proposed).toBeNull();
  });
  it('applies the Claude policy to the carrier even with another model', () => {
    const claude = (windowTokens: unknown) => read(nativeSnapshot({
      provider: 'claude', nativeCompactTokens: null, proposedCompactTokens: null, windowTokens,
    }), 'claude');
    expect(claude(1_000_000)).toMatchObject({ proposed: 400_000, newSession: 600_000 });
    expect(claude(200_000)).toMatchObject({ proposed: 150_000, newSession: 180_000 });
    expect(claude(240_000)).toMatchObject({ proposed: 180_000, newSession: 216_000 });
    expect(claude(null)).toMatchObject({ window: null, proposed: 400_000, newSession: 600_000 });
  });
});


describe('picker alias identity (B-1295)', () => {
  it('accepts a picker alias when snapshot carries the same alias', () => {
    const snapshot = nativeSnapshot({ modelId: 'opus[1m]', windowTokens: 1_048_576 });
    expect(contextUsagePresentation({ contextSnapshot: snapshot }, 'codex', 's1', 'opus[1m]'))
      .toMatchObject({ window: 1_048_576, used: 120_000 });
  });
  it('still rejects when alias does not match native id', () => {
    // snapshot carries 'opus[1m]' but prop carries 'claude-opus-5' → mismatch
    const snapshot = nativeSnapshot({ modelId: 'opus[1m]', windowTokens: 1_048_576 });
    expect(contextUsagePresentation({ contextSnapshot: snapshot }, 'codex', 's1', 'claude-opus-5'))
      .toMatchObject({ window: null, used: null });
  });
});

describe('native snapshot ordering', () => {
  const current = { contextSnapshot: nativeSnapshot() };
  it('ignores an older event for the same identity after compaction', () => {
    const older = { contextSnapshot: nativeSnapshot({ observedAt: '2026-09-13T11:00:00Z', usedTokens: 220_000 }) };
    expect(newestContextUsage(current, older)).toBe(current);
  });
  it('preserves live context when a delayed REST hydration arrives without native timing', () => {
    const history = { contextSnapshot: nativeSnapshot({ usageKind: 'last_request_input', observedAt: null }) };
    expect(newestContextUsage(current, history, 'hydration')).toBe(current);
    expect(newestContextUsage(current, history, 'event')).toBe(history);
    expect(newestContextUsage(current, null, 'hydration')).toBeNull();
    expect(newestContextUsage(current, { unavailable: true }, 'hydration')).toEqual({ unavailable: true });
  });
  it('keeps a compaction invalidation newer than delayed pre-compaction events', () => {
    const boundary = { contextSnapshot: nativeSnapshot({ modelId: null, usageKind: 'unknown', usedTokens: null, windowTokens: null, observedAt: '2026-09-13T13:00:00Z', invalidatedBy: 'compact_boundary' }) };
    expect(newestContextUsage(current, boundary)).toBe(boundary);
    expect(newestContextUsage(boundary, current)).toBe(boundary);
    expect(newestContextUsage(boundary, { contextSnapshot: nativeSnapshot({ observedAt: null }) }, 'hydration')).toBe(boundary);
    const fresh = { contextSnapshot: nativeSnapshot({ observedAt: '2026-09-13T14:00:00Z', usedTokens: 10_000 }) };
    expect(newestContextUsage(boundary, fresh)).toBe(fresh);
  });
  it('accepts newer readings, identity changes and explicit clearing', () => {
    const newer = { contextSnapshot: nativeSnapshot({ observedAt: '2026-09-13T13:00:00Z', usedTokens: 20_000 }) };
    expect(newestContextUsage(current, newer)).toBe(newer);
    const changed = { contextSnapshot: nativeSnapshot({ modelId: 'm2' }) };
    expect(newestContextUsage(current, changed)).toBe(changed);
    expect(newestContextUsage(current, null)).toBeNull();
    expect(newestContextUsage(null, newer)).toBe(newer);
    expect(newestContextUsage(current, { unavailable: true })).toEqual({ unavailable: true });
  });
});

describe('Claude live turn keeps the last native reading (B-1803)', () => {
  // Native readings (result path) carry the picker alias; live assistant events carry the native id.
  const native = { contextSnapshot: nativeSnapshot({ provider: 'claude', modelId: 'opus[1m]', windowTokens: 1_000_000 }), cacheTtlMinutes: 5 };
  const liveCache = { version: 1, provider: 'claude', sessionId: 's1', modelId: 'claude-opus-5-5', scope: 'last_request', source: 'claude.message.usage', inputTokens: 130_000, cacheReadTokens: 100_000, transport: 'live' };
  const assistant = (usedTokens: number | null, observedAt = '2026-09-13T12:00:01Z') => ({
    used: null, total: null, cacheSnapshot: liveCache, cacheTtlMinutes: 60,
    contextSnapshot: nativeSnapshot({ provider: 'claude', modelId: 'claude-opus-5-5', usageKind: usedTokens === null ? 'unknown' : 'last_request_input',
      usedTokens, windowTokens: null, source: 'claude.message.usage', observedAt, nativeCompactTokens: null, proposedCompactTokens: null }),
  });
  const view = (usage: Record<string, unknown> | null) => contextUsagePresentation(usage, 'claude', 's1', 'opus[1m]');

  it('a live non-native Claude event does not erase a native reading', () => {
    const merged = newestContextUsage(native, assistant(110_000));
    expect(view(merged)).toMatchObject({ used: 120_000, window: 1_000_000, stale: true });
    expect(merged?.cacheSnapshot).toBe(liveCache);
    expect(merged?.cacheTtlMinutes).toBe(60);
    expect(view(native)).toMatchObject({ used: 120_000, stale: false });
  });
  it('a stale estimate shows the larger of the preserved reading and the latest live input', () => {
    const merged = newestContextUsage(newestContextUsage(native, assistant(110_000)), assistant(150_000, '2026-09-13T12:00:02Z'));
    expect(view(merged)).toMatchObject({ used: 150_000, window: 1_000_000, stale: true });
  });
  it('failed result read keeps the last reading, marked stale', () => {
    const failed = { used: null, total: null, contextSnapshot: nativeSnapshot({ provider: 'claude', modelId: 'opus[1m]', usageKind: 'unknown',
      usedTokens: null, windowTokens: null, source: 'claude.message.usage', observedAt: '2026-09-13T12:05:00Z' }) };
    expect(view(newestContextUsage(native, failed))).toMatchObject({ used: 120_000, window: 1_000_000, stale: true });
  });
  it('compact invalidation still clears', () => {
    const boundary = { contextSnapshot: nativeSnapshot({ provider: 'claude', modelId: null, usageKind: 'unknown', usedTokens: null, windowTokens: null,
      observedAt: '2026-09-13T12:05:00Z', invalidatedBy: 'compact_boundary' }) };
    const merged = newestContextUsage(newestContextUsage(native, assistant(110_000)), boundary);
    expect(merged).toBe(boundary);
    expect(view(merged)).toMatchObject({ used: null, window: null, stale: false });
  });
  it('genuine model switch clears', () => {
    const switched = { contextSnapshot: nativeSnapshot({ provider: 'claude', modelId: 'sonnet', usageKind: 'unknown', usedTokens: null, windowTokens: null,
      observedAt: '2026-09-13T12:05:00Z' }) };
    expect(newestContextUsage(native, switched)).toBe(switched);
    const nativeSwitch = { contextSnapshot: nativeSnapshot({ provider: 'claude', modelId: 'sonnet', observedAt: '2026-09-13T12:05:00Z' }) };
    expect(newestContextUsage(newestContextUsage(native, assistant(110_000)), nativeSwitch)).toBe(nativeSwitch);
  });
  it('a fresh native reading replaces the stale estimate', () => {
    const fresh = { contextSnapshot: nativeSnapshot({ provider: 'claude', modelId: 'opus[1m]', windowTokens: 1_000_000, usedTokens: 140_000, observedAt: '2026-09-13T12:06:00Z' }) };
    const merged = newestContextUsage(newestContextUsage(native, assistant(110_000)), fresh);
    expect(view(merged)).toMatchObject({ used: 140_000, stale: false });
  });
  it('does not preserve Codex readings across live snapshots', () => {
    const codexNative = { contextSnapshot: nativeSnapshot() };
    const codexUnknown = { contextSnapshot: nativeSnapshot({ usageKind: 'unknown', usedTokens: null, windowTokens: null, observedAt: '2026-09-13T12:00:01Z' }) };
    expect(newestContextUsage(codexNative, codexUnknown)).toBe(codexUnknown);
  });
});

describe('Claude live turn keeps a transcript estimate (B-1997)', () => {
  // Hydration (open / reload) yields a transcript estimate under the picker alias, no observedAt;
  // the turn's live assistant events carry the native id and an observedAt.
  const hydrated = { contextSnapshot: nativeSnapshot({ provider: 'claude', modelId: 'opus[1m]', usageKind: 'last_request_input',
    usedTokens: 70_000, windowTokens: 1_000_000, source: 'claude.message.usage', observedAt: null,
    nativeCompactTokens: null, proposedCompactTokens: null }) };
  const live = (usedTokens: number, observedAt = '2026-09-13T12:00:01Z') => ({ used: null, total: null,
    contextSnapshot: nativeSnapshot({ provider: 'claude', modelId: 'claude-opus-5-5', usageKind: 'last_request_input', usedTokens,
      windowTokens: null, source: 'claude.message.usage', observedAt, nativeCompactTokens: null, proposedCompactTokens: null }) });
  const view = (usage: Record<string, unknown> | null) => contextUsagePresentation(usage, 'claude', 's1', 'opus[1m]');

  it('a live last-request event does not turn the ring into "?"', () => {
    expect(view(hydrated)).toMatchObject({ used: 70_000, window: 1_000_000 });
    expect(view(newestContextUsage(hydrated, live(60_000)))).toMatchObject({ used: 70_000, window: 1_000_000, stale: true });
  });
  it('never under-states: a larger live input wins, across several events', () => {
    const merged = newestContextUsage(newestContextUsage(hydrated, live(90_000)), live(95_000, '2026-09-13T12:00:02Z'));
    expect(view(merged)).toMatchObject({ used: 95_000, window: 1_000_000, stale: true });
  });
  it('the native result, an invalidation and a model switch still replace it', () => {
    const fresh = { contextSnapshot: nativeSnapshot({ provider: 'claude', modelId: 'opus[1m]', windowTokens: 1_000_000, usedTokens: 98_000,
      observedAt: '2026-09-13T12:06:00Z' }) };
    expect(view(newestContextUsage(newestContextUsage(hydrated, live(90_000)), fresh))).toMatchObject({ used: 98_000, stale: false });
    const boundary = { contextSnapshot: nativeSnapshot({ provider: 'claude', modelId: null, usageKind: 'unknown', usedTokens: null,
      windowTokens: null, observedAt: '2026-09-13T12:05:00Z', invalidatedBy: 'compact_boundary' }) };
    expect(newestContextUsage(hydrated, boundary)).toBe(boundary);
    const switched = { contextSnapshot: nativeSnapshot({ provider: 'claude', modelId: 'sonnet', usageKind: 'unknown', usedTokens: null,
      windowTokens: null, observedAt: '2026-09-13T12:05:00Z' }) };
    expect(newestContextUsage(hydrated, switched)).toBe(switched);
  });
  it('does not preserve a Codex transcript estimate', () => {
    const codexHydrated = { contextSnapshot: nativeSnapshot({ usageKind: 'last_request_input', observedAt: null }) };
    const codexLive = { contextSnapshot: nativeSnapshot({ usageKind: 'last_request_input', observedAt: '2026-09-13T12:00:01Z' }) };
    expect(newestContextUsage(codexHydrated, codexLive)).toBe(codexLive);
  });
});

describe('Claude first live turn with no prior reading (B-1998)', () => {
  const live = (windowTokens: number | null) => ({ used: null, total: null, contextSnapshot: nativeSnapshot({ provider: 'claude',
    modelId: 'opus[1m]', usageKind: 'last_request_input', usedTokens: 70_000, windowTokens, source: 'claude.message.usage',
    observedAt: '2026-09-13T12:00:01Z', nativeCompactTokens: null, proposedCompactTokens: null }) });
  const view = (usage: Record<string, unknown> | null, provider = 'claude') => contextUsagePresentation(usage, provider, 's1', 'opus[1m]');

  it('shows the live last-request input as an estimate against the known window', () => {
    expect(view(newestContextUsage(null, live(1_000_000)))).toMatchObject({ used: 70_000, window: 1_000_000, stale: true });
  });
  it('keeps "?" when the window is unknown, and for any other provider', () => {
    expect(view(live(null))).toMatchObject({ used: null, window: null });
    const codex = { contextSnapshot: { ...live(1_000_000).contextSnapshot, provider: 'codex' } };
    expect(view(codex, 'codex')).toMatchObject({ used: null });
  });
});
