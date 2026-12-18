import { expect, it, vi } from 'vitest';
import { pasteTerminalText } from './paste';

it('reports rejected and unavailable clipboard reads without sending text', async () => {
  const send = vi.fn();
  expect(await pasteTerminalText(undefined, send)).toBe(false);
  expect(await pasteTerminalText(async () => { throw new Error('denied'); }, send)).toBe(false);
  expect(send).not.toHaveBeenCalled();
});

it('does not report delivery to a detached terminal', async () => {
  expect(await pasteTerminalText(async () => 'text', () => false)).toBe(false);
  expect(await pasteTerminalText(async () => 'text', data => data === 'text')).toBe(true);
});
