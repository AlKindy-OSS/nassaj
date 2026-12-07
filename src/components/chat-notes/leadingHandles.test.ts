// ADR-243 §1: the leading-address rule the composer strip uses (the server decides at send).
import { describe, expect, it } from 'vitest';

import { leadingHandles, noteAddressees } from './leadingHandles';

describe('leadingHandles', () => {
  it.each([
    ['@ayat الصور كثيرة', ['ayat']],
    ['  @ayat hi', ['ayat']],
    ['@ayatالصور كثيرة', ['ayat']],
    ['@ayat، الصور', ['ayat']],
    ['@ayat: look', ['ayat']],
    ['@ayat @sara نص', ['ayat', 'sara']],
    ['@ayat, @sara: نص', ['ayat', 'sara']],
    ['@ayat. hi', ['ayat']],
    ['@ayat', ['ayat']],
  ])('%s → %j', (draft, expected) => {
    expect(leadingHandles(draft)).toEqual(expected);
  });

  it.each([
    'راجع ما كتبته @ayat',
    '@types/node is missing',
    '@Injectable() class',
    '@a.png please',
    '@my-lib build',
    '/steer @ayat',
    '```\n@ayat\n```',
    'hello',
    '@ نص',
  ])('%s is not person-addressed', (draft) => {
    expect(leadingHandles(draft)).toEqual([]);
  });
});

describe('noteAddressees', () => {
  const known = new Set(['ayat', 'sara']);

  it('is the addressees when every leading handle is mentionable', () => {
    expect(noteAddressees('@ayat @sara نص', known)).toEqual(['ayat', 'sara']);
  });

  it('is null when any leading handle is not mentionable (server decides)', () => {
    expect(noteAddressees('@ayat @nobody نص', known)).toBeNull();
    expect(noteAddressees('@nobody نص', known)).toBeNull();
  });

  it('is null for a mid-text mention (stays a model prompt)', () => {
    expect(noteAddressees('راجع ما كتبته @ayat', known)).toBeNull();
  });
});

describe('parity with the shared table (client strip = server guard)', async () => {
  const { LEADING_HANDLE_TABLE } = await import('../../../shared/person-note-address');
  it.each(LEADING_HANDLE_TABLE.map(([draft, handles]) => [draft, handles] as const))('%s', (draft, handles) => {
    expect(leadingHandles(draft)).toEqual(handles);
  });
});
