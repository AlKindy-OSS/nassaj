import { describe, expect, it } from 'vitest';

import { isReservedSteerCommand, parseSteerText, stripSteerPrefix, withoutSentText, withSentText, withSteerPrefix } from './steerCommand';

describe('isReservedSteerCommand', () => {
  it('is true for "/steer" alone and "/steer <text>"', () => {
    expect(isReservedSteerCommand('/steer')).toBe(true);
    expect(isReservedSteerCommand('/steer focus here')).toBe(true);
    expect(isReservedSteerCommand('  /steer focus here')).toBe(true);
  });

  it('is false for a different command or plain text', () => {
    expect(isReservedSteerCommand('/steering')).toBe(false);
    expect(isReservedSteerCommand('/btw question')).toBe(false);
    expect(isReservedSteerCommand('hello /steer')).toBe(false);
    expect(isReservedSteerCommand('')).toBe(false);
  });
});

describe('parseSteerText', () => {
  it('extracts the trimmed text after "/steer "', () => {
    expect(parseSteerText('/steer  focus on the bug  ')).toBe('focus on the bug');
  });

  it('returns empty for bare "/steer" with no following text', () => {
    expect(parseSteerText('/steer')).toBe('');
  });

  it('returns empty for non-steer input', () => {
    expect(parseSteerText('/btw focus on the bug')).toBe('');
  });
});

describe('withSteerPrefix', () => {
  it('inserts the prefix into an empty composer', () => {
    expect(withSteerPrefix('')).toBe('/steer ');
  });

  it('is idempotent when the command is already present', () => {
    expect(withSteerPrefix('/steer ')).toBe('/steer ');
    expect(withSteerPrefix('/steer hello')).toBe('/steer hello');
    expect(withSteerPrefix('/steer')).toBe('/steer');
    expect(withSteerPrefix(withSteerPrefix('x'))).toBe('/steer x');
  });

  it('prepends to existing text without wiping it', () => {
    expect(withSteerPrefix('fix X')).toBe('/steer fix X');
    expect(withSteerPrefix('/steering')).toBe('/steer /steering');
  });

  it('respects leading whitespace', () => {
    expect(withSteerPrefix('  /steer hi')).toBe('  /steer hi');
    expect(withSteerPrefix('   fix X')).toBe('/steer fix X');
  });
});

describe('stripSteerPrefix', () => {
  it('removes the "/steer" token and one following space, keeping the rest', () => {
    expect(stripSteerPrefix('/steer focus here')).toBe('focus here');
    expect(stripSteerPrefix('  /steer  two spaces')).toBe(' two spaces');
    expect(stripSteerPrefix('/steer')).toBe('');
    expect(stripSteerPrefix('/steer ')).toBe('');
  });

  it('leaves non-steer input untouched', () => {
    expect(stripSteerPrefix('/steering wheel')).toBe('/steering wheel');
    expect(stripSteerPrefix('hello /steer')).toBe('hello /steer');
  });
});

describe('withoutSentText (B-2290)', () => {
  it.each([
    ['ok', 'ok', ''],
    ['ok  ', '  ok', ''],
    ['', '', ''],
    ['ok and more', 'ok', 'and more'],
    ['ok\n\n  more ', 'ok\n', 'more '],
    ['okay then', 'ok', 'okay then'],
    ['A، تكملة', 'A', '، تكملة'],
    ['A،تكملة', 'A', '،تكملة'],
    ['A؛ x', 'A', '؛ x'],
    ['A. x', 'A', '. x'],
    ['A...', 'A', '...'],
    ['ok.pdf', 'ok', 'ok.pdf'],
    ['okay', 'ok', 'okay'],
    ['v2.1', 'v2', 'v2.1'],
    ['10:30', '10', '10:30'],
    ['1،5', '1', '1،5'],
    ['١،٥', '١', '١،٥'],
    ['C++', 'C', 'C++'],
    ['src/app', 'src', 'src/app'],
    ['example.com', 'example', 'example.com'],
    ['كتابٌ', 'كتاب', 'كتابٌ'],
    ['not ok', 'ok', 'not ok'],
    ['typed below an image', '', 'typed below an image'],
    ['/steer ok and more', '/steer ok', '/steer and more'],
    ['ok and more', '/steer ok', 'and more'],
    ['/steer ok', 'ok', ''],
  ])('%j without the sent %j is %j', (current, sent, left) => {
    expect(withoutSentText(current, sent)).toBe(left);
  });
});

describe('withSentText (B-2290)', () => {
  it.each([
    ['', 'ok', 'ok'],
    ['more', 'ok', 'ok\n\nmore'],
    ['more', '', 'more'],
    ['/steer more', 'ok', '/steer ok\n\nmore'],
  ])('%j with the unsent %j above it is %j', (current, sent, whole) => {
    expect(withSentText(current, sent)).toBe(whole);
  });
});
