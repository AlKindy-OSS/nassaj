import { useEffect } from 'react';

import { isReservedSteerCommand, isSameSteerDraft, stripSteerPrefix } from '../utils/steerCommand';

/** A steer the turn's end refused, as it stood in the composer when it was sent. */
export type RefusedSteer = {
  draftKey: string | null;
  input: string;
  text: string;
  images: File[];
  files: File[];
  expired?: boolean;
};

/** The refusal can overtake the run's end; past this it is another run, not the one that ended. */
const RUN_END_WAIT_MS = 5_000;

type UseSteerResendArgs = {
  refused: RefusedSteer | null;
  setRefused: (next: RefusedSteer | null) => void;
  /** Frees the one-steer-at-a-time lock, held until the refused steer is settled. */
  release: () => void;
  currentDraftKey: () => string | null;
  input: string;
  setInput: (text: string) => void;
  images: File[];
  files: File[];
  isRunActive: boolean;
  submit: () => void;
  onGiveUp?: (text: string) => void;
};

/**
 * B-2239: sends a steer refused with `turn_not_active` once as a normal message,
 * as soon as the client also knows the run ended. It gives up with the notice when
 * the run goes on, the composer changed, or the text is a command; and silently in
 * another conversation, where the text stays in its own draft.
 */
export function useSteerResend({
  refused, setRefused, release, currentDraftKey, input, setInput, images, files, isRunActive, submit, onGiveUp,
}: UseSteerResendArgs): void {
  useEffect(() => {
    if (!refused) return undefined;
    const timer = setTimeout(() => setRefused({ ...refused, expired: true }), RUN_END_WAIT_MS);
    return () => clearTimeout(timer);
  }, [refused, setRefused]);

  useEffect(() => {
    if (!refused) return;
    const settle = () => { setRefused(null); release(); };
    if (currentDraftKey() !== refused.draftKey) { settle(); return; }
    const changed = !isSameSteerDraft(input, refused.input) || images !== refused.images || files !== refused.files;
    if (changed || refused.expired || refused.text.startsWith('/')) {
      settle();
      onGiveUp?.(refused.text);
      return;
    }
    if (isRunActive) return;
    // The next pass, with the plain text in the composer, sends it like any message.
    if (isReservedSteerCommand(input)) { setInput(stripSteerPrefix(input)); return; }
    settle();
    submit();
  }, [refused, setRefused, release, currentDraftKey, input, setInput, images, files, isRunActive, submit, onGiveUp]);
}
