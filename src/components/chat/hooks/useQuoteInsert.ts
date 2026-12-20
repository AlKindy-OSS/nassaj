import { useCallback, useEffect, useRef } from 'react';
import type { Dispatch, RefObject, SetStateAction } from 'react';

import { buildQuoteBlock, insertQuoteIntoDraft } from '../utils/quoteReply';

/** How many frames to wait for the quoted draft to reach the textarea before giving up on the caret. */
const FOCUS_FRAMES = 30;

type QuoteInsertOptions = {
  setInput: Dispatch<SetStateAction<string>>;
  textareaRef: RefObject<HTMLTextAreaElement>;
  /** Starts a new session in the current project; absent hides "quote in new session". */
  onNewSession?: () => void;
};

export type QuoteInsertActions = {
  quoteInReply: (selectedText: string) => void;
  quoteInNewSession?: (selectedText: string) => void;
};

/**
 * T-2201 — the composer side of "quote a selection".
 *
 * `quoteInReply` puts the selection, as a `>` blockquote, where the caret was
 * when the user left the composer (the end when they never were in it), then
 * focuses the composer under the quote. `quoteInNewSession` opens a new session
 * in the same project and appends the quote there: the draft is kept per
 * project, so it travels with the switch. Neither sends anything.
 */
export function useQuoteInsert({ setInput, textareaRef, onNewSession }: QuoteInsertOptions): QuoteInsertActions {
  // Selecting text in the transcript blurs the composer; its caret is read at that moment.
  const lastCaretRef = useRef<number | null>(null);
  useEffect(() => {
    const rememberCaret = (event: FocusEvent) => {
      const el = textareaRef.current;
      if (el && event.target === el) lastCaretRef.current = el.selectionStart;
    };
    document.addEventListener('focusout', rememberCaret);
    return () => document.removeEventListener('focusout', rememberCaret);
  }, [textareaRef]);

  const focusUnderQuote = useCallback((quoteBlock: string, caretOf: () => number | null) => {
    // Focused at once too: a phone raises its keyboard only for a focus made inside the tap.
    textareaRef.current?.focus({ preventScroll: true });
    let framesLeft = FOCUS_FRAMES;
    const place = () => {
      const el = textareaRef.current;
      if (el && el.value.includes(quoteBlock)) {
        const caret = caretOf() ?? el.value.length;
        el.focus();
        el.setSelectionRange(caret, caret);
        lastCaretRef.current = caret;
        return;
      }
      framesLeft -= 1;
      if (framesLeft > 0) requestAnimationFrame(place);
    };
    requestAnimationFrame(place);
  }, [textareaRef]);

  const insert = useCallback((selectedText: string, caret: number | null): string | null => {
    const quoteBlock = buildQuoteBlock(selectedText);
    if (!quoteBlock) return null;
    let nextCaret: number | null = null;
    setInput((current) => {
      const next = insertQuoteIntoDraft(current, quoteBlock, caret);
      nextCaret = next.caret;
      return next.text;
    });
    focusUnderQuote(quoteBlock, () => nextCaret);
    return quoteBlock;
  }, [focusUnderQuote, setInput]);

  const quoteInReply = useCallback((selectedText: string) => {
    insert(selectedText, lastCaretRef.current);
  }, [insert]);

  const quoteInNewSession = useCallback((selectedText: string) => {
    if (!onNewSession || !buildQuoteBlock(selectedText)) return;
    onNewSession();
    insert(selectedText, null);
  }, [insert, onNewSession]);

  return { quoteInReply, quoteInNewSession: onNewSession ? quoteInNewSession : undefined };
}
