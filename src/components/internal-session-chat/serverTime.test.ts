import { describe, expect, it } from 'vitest';

import { parseServerTime, serverTimeIso } from './serverTime';

describe('parseServerTime', () => {
  it('reads a SQLite CURRENT_TIMESTAMP as UTC', () => {
    expect(parseServerTime('2026-12-05 07:00:00')).toBe(Date.UTC(2026, 11, 5, 7, 0, 0));
    expect(serverTimeIso('2026-12-05 07:00:00')).toBe('2026-12-05T07:00:00.000Z');
  });
  it('keeps ISO values and reports garbage as NaN', () => {
    expect(parseServerTime('2026-12-05T07:00:00Z')).toBe(Date.UTC(2026, 11, 5, 7, 0, 0));
    expect(parseServerTime('nope')).toBeNaN();
  });
});
