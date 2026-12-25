import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createKeyboardPaste } from './keyboardPaste';

const key = (init: KeyboardEventInit) => new KeyboardEvent('keydown', { key: 'v', cancelable: true, bubbles: true, ...init });

/** jsdom has no ClipboardEvent with data. */
function pasteEvent(text: string) {
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', { value: { getData: (type: string) => (type === 'text/plain' ? text : '') } });
  return event;
}

describe('createKeyboardPaste', () => {
  const send = vi.fn();
  const readClipboard = vi.fn();
  const terminalPaste = vi.fn();
  let container: HTMLElement;
  let input: HTMLElement;
  let paste: ReturnType<typeof createKeyboardPaste>;

  beforeEach(() => {
    vi.clearAllMocks();
    container = document.createElement('div');
    input = container.appendChild(document.createElement('textarea'));
    input.addEventListener('paste', terminalPaste);
    document.body.append(container);
    paste = createKeyboardPaste({ container, send, readClipboard, isMac: false });
  });
  afterEach(() => {
    paste.dispose();
    container.remove();
  });

  it('leaves Ctrl+V to the browser and sends the pasted text as it is, once, without reading the clipboard', () => {
    const event = key({ ctrlKey: true });
    paste.onShortcut(event);
    expect(event.defaultPrevented).toBe(false);
    const pasted = pasteEvent('سطر\nline two');
    input.dispatchEvent(pasted);
    expect(send.mock.calls).toEqual([['سطر\nline two']]);
    expect(pasted.defaultPrevented).toBe(true);
    expect(terminalPaste).not.toHaveBeenCalled();
    expect(readClipboard).not.toHaveBeenCalled();
  });

  it('leaves a paste from the browser menu to the terminal library', () => {
    input.dispatchEvent(pasteEvent('from the menu'));
    paste.onShortcut(key({ ctrlKey: true }));
    input.dispatchEvent(pasteEvent('by keyboard'));
    input.dispatchEvent(pasteEvent('from the menu again'));
    expect(terminalPaste).toHaveBeenCalledTimes(2);
    expect(send.mock.calls).toEqual([['by keyboard']]);
  });

  it('sends nothing for a clipboard without text', () => {
    paste.onShortcut(key({ ctrlKey: true }));
    input.dispatchEvent(pasteEvent(''));
    expect(send).not.toHaveBeenCalled();
  });

  it('reads the clipboard for Ctrl+V on a Mac, where the browser pastes only for Command+V', () => {
    paste.dispose();
    paste = createKeyboardPaste({ container, send, readClipboard, isMac: true });
    const control = key({ ctrlKey: true });
    paste.onShortcut(control);
    expect(control.defaultPrevented).toBe(true);
    expect(readClipboard).toHaveBeenCalledTimes(1);
    const command = key({ metaKey: true });
    paste.onShortcut(command);
    expect(command.defaultPrevented).toBe(false);
    input.dispatchEvent(pasteEvent('text'));
    expect(send.mock.calls).toEqual([['text']]);
  });

  it('stops listening when it is disposed', () => {
    paste.onShortcut(key({ ctrlKey: true }));
    paste.dispose();
    input.dispatchEvent(pasteEvent('text'));
    expect(send).not.toHaveBeenCalled();
  });
});
