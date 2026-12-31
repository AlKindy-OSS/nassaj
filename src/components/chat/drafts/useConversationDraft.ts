/**
 * T-2206 — binds the composer to the draft of the conversation on screen.
 *
 * When the conversation changes, the whole draft (text, images, files) swaps.
 * One exception carries it: leaving an existing conversation through the
 * new-session button moves its non-empty draft into the new conversation. A
 * send from a not-yet-born conversation that then receives its session id
 * keeps whatever was typed meanwhile instead of hiding it in the old slot.
 * A draft placed from outside (`placeDraft`, ADR-281) is shown, never carried over.
 */
import { useCallback, useEffect, useMemo, useRef } from 'react';
import type { Dispatch, MutableRefObject, SetStateAction } from 'react';

import {
  consumeDraft,
  consumePlacedDraft,
  deleteDraft,
  isDraftEmpty,
  isNewDraftKey,
  loadDraftAttachments,
  moveDraft,
  readDraft,
  saveDraft,
  subscribePlacedDrafts,
  subscribeSentDrafts,
  type DraftContent,
  type HeldSend,
  type SentDraft,
} from './draftStore';

type UseConversationDraftArgs = {
  draftKey: string | null;
  newSessionTrigger: number;
  input: string;
  setInput: (text: string) => void;
  images: File[];
  setImages: Dispatch<SetStateAction<File[]>>;
  files: File[];
  setFiles: Dispatch<SetStateAction<File[]>>;
  /** Shell-mode text is never saved: it would come back as chat text (T-2037). */
  isShellMode: () => boolean;
  /** A send of the conversation on screen is a bubble now, or was delivered: take what it carried out of the composer. */
  onConsumed: (sent: SentDraft) => void;
  /** It could not leave after all: its text goes back above the chat text typed since (B-2290). */
  onRestored: (send: HeldSend) => void;
  /** A send of this draft is on its way, so the new-session button must not carry it along. */
  isInFlight: (key: string) => boolean;
};

const mergeLoaded = (loaded: File[]) => (current: File[]) =>
  [...loaded, ...current.filter((file) => !loaded.includes(file))];

type DraftRefs = {
  activeKeyRef: MutableRefObject<string | null>;
  /** The conversation whose stored attachments are being read back; it is not saved meanwhile. */
  loadingRef: MutableRefObject<{ key: string } | null>;
  contentRef: MutableRefObject<DraftContent>;
};

/**
 * Reads the conversation's draft into the composer; stored attachments follow
 * asynchronously. Until they arrive the composer holds only the text, and
 * saving that would record the attachments as removed and delete them.
 */
function useApplyDraft(args: UseConversationDraftArgs, refs: DraftRefs) {
  const { setInput, setImages, setFiles } = args;
  const restoreStoredAttachments = useCallback((key: string) => {
    // A second visit to the same conversation starts a different read (B-2291).
    const request = { key };
    refs.loadingRef.current = request;
    void loadDraftAttachments(key).then((loaded) => {
      // A draft applied since then replaced this one.
      if (refs.loadingRef.current !== request) return;
      refs.loadingRef.current = null;
      if (refs.activeKeyRef.current !== key) return;
      if (loaded.images.length + loaded.files.length === 0) saveDraft(key, refs.contentRef.current);
      if (loaded.images.length > 0) setImages(mergeLoaded(loaded.images));
      if (loaded.files.length > 0) setFiles(mergeLoaded(loaded.files));
    });
  }, [refs, setFiles, setImages]);

  const applyDraft = useCallback((key: string | null) => {
    const draft = key ? readDraft(key) : { text: '', images: [], files: [], complete: true };
    setInput(draft.text);
    setImages(draft.images);
    setFiles(draft.files);
    refs.loadingRef.current = null;
    if (key && !draft.complete) restoreStoredAttachments(key);
  }, [refs, restoreStoredAttachments, setFiles, setImages, setInput]);

  useEffect(() => subscribePlacedDrafts((key) => {
    if (refs.activeKeyRef.current !== key) return;
    consumePlacedDraft(key);
    applyDraft(key);
  }), [applyDraft, refs]);

  useEffect(() => {
    // State already holds the text and any in-memory files. Only disk reads are pending.
    const key = refs.activeKeyRef.current;
    if (key) consumePlacedDraft(key);
    if (key && !readDraft(key).complete) restoreStoredAttachments(key);
    return () => { refs.loadingRef.current = null; };
  }, [refs, restoreStoredAttachments]);

  return applyDraft;
}

/** Whether leaving `previous` for `next` moves the composer's draft along instead of swapping it. */
function carriesDraft(previous: string | null, next: string | null, carryPending: boolean, sentFromNew: string | null) {
  if (!previous || !next) return false;
  const carry = carryPending && isNewDraftKey(next);
  const adopt = sentFromNew === previous && !isNewDraftKey(next);
  return carry || adopt;
}

/** What a send takes out of the drafts once it is delivered. */
function useSentDrafts(
  activeKeyRef: DraftRefs['activeKeyRef'], sentFromNewRef: DraftRefs['activeKeyRef'],
  { onConsumed, onRestored, setImages, setFiles }: UseConversationDraftArgs,
) {
  /** A confirmed send consumed the draft of `key`. */
  const discardDraft = useCallback((key: string | null) => {
    if (!key) return;
    deleteDraft(key);
    if (isNewDraftKey(key) && activeKeyRef.current === key) sentFromNewRef.current = key;
  }, [activeKeyRef, sentFromNewRef]);

  useEffect(() => subscribeSentDrafts((key, step, send) => {
    if (activeKeyRef.current !== key) return;
    if (step === 'restored') {
      onRestored(send);
      setImages(mergeLoaded(send.images));
      setFiles(mergeLoaded(send.files));
      return;
    }
    if (step !== 'held' && isNewDraftKey(key)) sentFromNewRef.current = key;
    if (step !== 'settled') onConsumed(send.sent);
  }), [activeKeyRef, onConsumed, onRestored, sentFromNewRef, setFiles, setImages]);

  /** A delivered send of `key` takes only its own content out of that draft (B-2278). */
  const consumeSent = useCallback((key: string | null, sent: SentDraft) => {
    if (key) consumeDraft(key, sent);
  }, []);

  return { discardDraft, consumeSent };
}

/** Keeps the composer and the conversation's stored draft in step. */
export function useConversationDraft(args: UseConversationDraftArgs) {
  const { draftKey, newSessionTrigger, input, images, files, isShellMode, isInFlight } = args;
  const activeKeyRef = useRef<string | null>(draftKey);
  const triggerRef = useRef(newSessionTrigger);
  const carryPendingRef = useRef(false);
  const sentFromNewRef = useRef<string | null>(null);
  const skipSaveRef = useRef(false);
  const loadingRef = useRef<{ key: string } | null>(null);
  const contentRef = useRef<DraftContent>({ text: input, images, files });
  contentRef.current = { text: isShellMode() ? '' : input, images, files };
  const refs = useMemo(() => ({ activeKeyRef, loadingRef, contentRef }), []);
  const applyDraft = useApplyDraft(args, refs);

  useEffect(() => {
    if (newSessionTrigger !== triggerRef.current) {
      triggerRef.current = newSessionTrigger;
      carryPendingRef.current = !isNewDraftKey(activeKeyRef.current);
    }
    const previous = activeKeyRef.current;
    if (previous === draftKey) return;
    const placed = draftKey !== null && consumePlacedDraft(draftKey);
    const leaves = previous !== null && sentFromNewRef.current !== previous && isInFlight(previous);
    const carries = !placed && !leaves && carriesDraft(previous, draftKey, carryPendingRef.current, sentFromNewRef.current);
    carryPendingRef.current = false;
    sentFromNewRef.current = null;
    activeKeyRef.current = draftKey;
    skipSaveRef.current = true;
    if (carries && previous && draftKey && !isDraftEmpty(contentRef.current)) moveDraft(previous, draftKey, contentRef.current);
    else applyDraft(draftKey);
  }, [applyDraft, draftKey, isInFlight, newSessionTrigger]);

  useEffect(() => {
    if (skipSaveRef.current) { skipSaveRef.current = false; return; }
    if (draftKey && activeKeyRef.current === draftKey && loadingRef.current?.key !== draftKey) {
      saveDraft(draftKey, contentRef.current);
    }
  }, [draftKey, input, images, files]);

  /** The conversation the composer is bound to now (capture it when a send starts). */
  const currentDraftKey = useCallback(() => activeKeyRef.current, []);

  const { discardDraft, consumeSent } = useSentDrafts(activeKeyRef, sentFromNewRef, args);
  return { currentDraftKey, discardDraft, consumeSent };
}
