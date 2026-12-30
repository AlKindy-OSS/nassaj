import { describe, expect, it, vi } from 'vitest';

import { createCodexDeviceCodeReader } from './auth';

const link = 'https://auth.openai.com/codex/device';
const instruction = '2. Enter this one-time code (expires in 15 minutes)';
const prompt = `   ${link}\r\n\r\n${instruction}\r\n\r\n`;
const code = 'ABCD-EF12';

describe('B-2304 Codex device code reader', () => {
  it('reads only the complete device code when ANSI formatting and the code span frames', () => {
    const received = vi.fn();
    const read = createCodexDeviceCodeReader(received);
    const output = `  \x1b[4m${link}\x1b[0m\r\n\r\n${instruction}\r\n  \x1b[1m${code}\x1b[0m`;

    for (const character of output) read(character);
    expect(received).not.toHaveBeenCalled();
    read('\r\nContinue only if you started this login in Codex.\r\n');

    expect(received.mock.calls).toEqual([[code]]);
  });

  it.each([
    ['empty output', ''],
    ['ordinary terminal output', `${code}\n`],
    ['missing instruction', `${link}\n${code}\n`],
    ['missing link', `${instruction}\n${code}\n`],
    ['lookalike URL', `${prompt.replace(link, link + '.invalid')}\n${code}\n`],
    ['unrelated line after the prompt', `${prompt}access token:\n${code}\n`],
    ['token containing a code', `${prompt}sk-test-${code}\n`],
    ['lowercase code', `${prompt}abcd-ef12\n`],
    ['too long', `${prompt}${code}X\n`],
    ['too short', `${prompt}ABC-EF12\n`],
    ['oversized line', `${prompt}${'Z'.repeat(100_000)}${code}\n`],
  ])('ignores %s', (_, output) => {
    const received = vi.fn();
    const read = createCodexDeviceCodeReader(received);

    read(output);

    expect(received).not.toHaveBeenCalled();
  });

  it('clears the old code when a fresh prompt begins and reads the new one', () => {
    const received = vi.fn();
    const read = createCodexDeviceCodeReader(received);

    read(`${prompt}${code}\n${link}\n`);
    expect(received.mock.calls).toEqual([[code], [null]]);
    read(`${instruction}\nWXYZ-4567\n`);

    expect(received.mock.calls).toEqual([[code], [null], ['WXYZ-4567']]);
  });

  it('consumes a prompt once and keeps separate attempts isolated', () => {
    const received = vi.fn();
    const read = createCodexDeviceCodeReader(received);
    const another = createCodexDeviceCodeReader(received);

    read(prompt);
    another('ABCD-0000\n');
    read(`${code}\nABCD-1234\n`);

    expect(received.mock.calls).toEqual([[code]]);
  });
});
