import { useLayoutEffect, useRef } from 'react';
import type { Dispatch, RefObject, SetStateAction } from 'react';

import { isReservedSteerCommand, stripSteerPrefix, withSteerPrefix } from '../utils/steerCommand';

/**
 * Auto steer prefix: while the session can be steered (`canSteer`, which already
 * requires the provider's mid-turn injection capability, so it covers every
 * harness that registers steering), the first text entering an empty composer
 * gets «/steer » prepended. That applies to typing, paste and quick-reply
 * inserts alike, since all of them change `input` from empty to non-empty.
 * Attaching an image or file to an empty composer counts the same as typing.
 * Text starting with «/» is left alone so other slash commands still work.
 * If the user removes the prefix, it stays removed for that draft until the
 * composer is emptied or a new steerable turn starts. When steering ends,
 * a leading «/steer» is stripped so the draft becomes a normal message.
 */
export interface AutoSteerState {
  prevInput: string;
  prevCanSteer: boolean;
  prevHasAttachments: boolean;
  optedOut: boolean;
}

const isBlank = (text: string): boolean => text.trim() === '';

/** Pure transition: the next remembered state, and the input to set (null = leave as is). */
export function decideAutoSteer(
  state: AutoSteerState,
  input: string,
  canSteer: boolean,
  hasAttachments = false,
): { state: AutoSteerState; nextInput: string | null } {
  let optedOut = state.optedOut;
  const hadContent = !isBlank(state.prevInput) || state.prevHasAttachments;
  const hasContent = !isBlank(input) || hasAttachments;
  if (!hasContent || (canSteer && !state.prevCanSteer)) optedOut = false;
  const removedPrefix = isReservedSteerCommand(state.prevInput) && !isBlank(input) && !isReservedSteerCommand(input);
  if (canSteer && removedPrefix) optedOut = true;

  let nextInput: string | null = null;
  if (!canSteer && state.prevCanSteer && isReservedSteerCommand(input)) {
    nextInput = stripSteerPrefix(input);
  } else if (canSteer && !optedOut && !hadContent && hasContent
    && !input.trimStart().startsWith('/')) {
    nextInput = withSteerPrefix(input);
  }
  return {
    state: { prevInput: nextInput ?? input, prevCanSteer: canSteer, prevHasAttachments: hasAttachments, optedOut },
    nextInput,
  };
}

interface UseAutoSteerPrefixArgs {
  input: string;
  setInput: Dispatch<SetStateAction<string>>;
  /** Only the prefix inserted here may mark an ordinary message as automatic. */
  autoSteerRef?: { current: boolean };
  /** Mirrors the opt-out: the user removed the prefix from this draft by hand (B-2278). */
  steerOptOutRef?: { current: boolean };
  canSteer: boolean;
  /** True while an image or file is attached; attaching to an empty composer counts as its first content. */
  hasAttachments?: boolean;
  textareaRef: RefObject<HTMLTextAreaElement>;
}

/**
 * Applies `decideAutoSteer` to the composer on every input or eligibility change.
 * Runs as a layout effect so the unprefixed keystroke is never painted, and
 * shifts the caret by the inserted or removed length.
 */
export function useAutoSteerPrefix({
  input, setInput, canSteer, hasAttachments = false, textareaRef, autoSteerRef, steerOptOutRef,
}: UseAutoSteerPrefixArgs): void {
  const stateRef = useRef<AutoSteerState>({
    prevInput: input, prevCanSteer: canSteer, prevHasAttachments: hasAttachments, optedOut: false,
  });
  const pendingCaretRef = useRef<number | null>(null);

  useLayoutEffect(() => {
    const el = textareaRef.current;
    const caret = pendingCaretRef.current;
    if (caret != null && el && el.value === input) {
      el.setSelectionRange(caret, caret);
      pendingCaretRef.current = null;
    }

    const { state, nextInput } = decideAutoSteer(stateRef.current, input, canSteer, hasAttachments);
    stateRef.current = state;
    if (steerOptOutRef) steerOptOutRef.current = state.optedOut;
    if (autoSteerRef && (!isReservedSteerCommand(input) || !canSteer)) {
      autoSteerRef.current = canSteer && nextInput !== null;
    }
    if (nextInput == null || nextInput === input) return;
    if (el) {
      const shift = nextInput.length - input.length;
      pendingCaretRef.current = Math.max(0, (el.selectionStart ?? input.length) + shift);
    }
    setInput(nextInput);
  }, [input, canSteer, hasAttachments, setInput, textareaRef, autoSteerRef, steerOptOutRef]);
}
