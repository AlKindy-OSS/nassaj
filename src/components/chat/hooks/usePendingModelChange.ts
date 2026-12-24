/**
 * usePendingModelChange.ts (T-2274) — a model or level change of a chat that is still being saved.
 *
 * The level of an Antigravity turn is read from the server, so a message sent before the change is
 * stored would run on the old one: the send waits here, and the buttons stay locked meanwhile.
 */
import { useCallback, useRef, useState } from 'react';

import { authenticatedFetch } from '../../../utils/api';

export type ModelChange = { scope: 'session' | 'default'; model: string };

/** How long a change may take, and how long a message waits for it before it is given back to its writer. */
export const MODEL_CHANGE_WAIT_MS = 10_000;

/** Runs a request that is aborted, and fails, when it is not answered in time. */
export async function withinModelChangeWait<T>(request: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tooLate = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error('The model change was not answered in time.'));
      controller.abort();
    }, MODEL_CHANGE_WAIT_MS);
  });
  try {
    return await Promise.race([request(controller.signal), tooLate]);
  } finally {
    clearTimeout(timer);
  }
}

/** The model the server holds for a chat, or null when it cannot be read. */
export async function readStoredModel(provider: string, chatId: string): Promise<string | null> {
  try {
    return await withinModelChangeWait(async (signal) => {
      const response = await authenticatedFetch(
        `/api/providers/${encodeURIComponent(provider)}/sessions/${encodeURIComponent(chatId)}/active-model`,
        { signal },
      );
      const body = (await response.json()) as { success?: boolean; data?: { model?: string } };
      return (response.ok && body.success && body.data?.model) || null;
    });
  } catch {
    return null;
  }
}

export function usePendingModelChange(chatId: string | null) {
  const key = chatId ?? '';
  const running = useRef(new Map<string, Promise<ModelChange>>());
  const [states, setStates] = useState<Record<string, 'saving' | 'failed'>>({});

  const mark = useCallback((chat: string, state?: 'saving' | 'failed') => {
    setStates((previous) => {
      if (previous[chat] === state) return previous;
      const { [chat]: _replaced, ...others } = previous;
      return state ? { ...others, [chat]: state } : others;
    });
  }, []);

  /** Starts a change; while one is being saved in this chat, a second pick joins it. */
  const run = useCallback((change: () => Promise<ModelChange>): Promise<ModelChange> => {
    const inFlight = running.current.get(key);
    if (inFlight) return inFlight;
    const saving = change();
    running.current.set(key, saving);
    mark(key, 'saving');
    const end = (state?: 'failed') => { running.current.delete(key); mark(key, state); };
    saving.then(() => end(), () => end('failed'));
    return saving;
  }, [key, mark]);

  /** True once nothing is left to save; false when the change failed or took too long. */
  const waitForSave = useCallback(async (): Promise<boolean> => {
    const saving = running.current.get(key);
    if (!saving) {
      mark(key);
      return true;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tooLate = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), MODEL_CHANGE_WAIT_MS); });
    try {
      return await Promise.race([saving.then(() => true, () => false), tooLate]);
    } finally {
      clearTimeout(timer);
    }
  }, [key, mark]);

  return { isSaving: states[key] === 'saving', hasFailed: states[key] === 'failed', run, waitForSave };
}
