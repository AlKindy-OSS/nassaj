import { isMacPlatform } from '../../wiki/platformKey';

type KeyboardPasteOptions = {
  /** The element around the terminal; its paste events are seen before the terminal library's own. */
  container: HTMLElement;
  /** Receives the text exactly as it was copied. */
  send: (text: string) => void;
  /** The way for Ctrl+V on a Mac, where the browser pastes only for Command+V. */
  readClipboard: () => void;
  isMac?: boolean;
};

/**
 * Paste by keyboard from the browser's own paste event. Unlike `navigator.clipboard.readText` it needs
 * no permission, which the Windows app refuses to every page (ADR-276 D1). A paste from a menu stays
 * with the terminal library.
 */
export function createKeyboardPaste({ container, send, readClipboard, isMac = isMacPlatform() }: KeyboardPasteOptions) {
  let isAsked = false;
  const onPaste = (event: ClipboardEvent) => {
    if (!isAsked) return;
    isAsked = false;
    event.preventDefault();
    event.stopPropagation();
    const text = event.clipboardData?.getData('text/plain');
    if (text) send(text);
  };
  container.addEventListener('paste', onPaste, true);
  return {
    /** For the keydown of Ctrl/Cmd+V: the browser answers it with a paste event. */
    onShortcut(event: KeyboardEvent) {
      event.stopPropagation();
      if (isMac && !event.metaKey) {
        event.preventDefault();
        readClipboard();
        return;
      }
      isAsked = true;
    },
    dispose() {
      container.removeEventListener('paste', onPaste, true);
    },
  };
}
