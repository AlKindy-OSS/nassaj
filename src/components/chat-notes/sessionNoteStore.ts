/**
 * ADR-243 §5 — the client's own list of person notes, kept apart from the
 * conversation store: notes never enter the message array used for history,
 * fork or model input. They are placed beside chat rows only at render time.
 *
 * Seeded on session open from `GET /notes`, then fed by the
 * `session.note.created` frame and the author's own POST answer; refetched
 * after the last id when the session is reopened. Cleared on identity change.
 */
import { useEffect, useMemo, useSyncExternalStore } from 'react';

import { fetchSessionNotes, parseChatNote, type ChatNote } from './notesApi';

export const SESSION_NOTE_FRAME_TYPE = 'session.note.created';

/** Per session, notes by id. */
type Snapshot = ReadonlyMap<string, ReadonlyMap<number, ChatNote>>;

let notes: Snapshot = new Map();
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export const getSessionNotesSnapshot = (): Snapshot => notes;

/** Adds notes to their sessions; an id already held is kept as is. */
export function applySessionNotes(batch: ChatNote[]): void {
  let next: Map<string, ReadonlyMap<number, ChatNote>> | null = null;
  for (const note of batch) {
    const current = (next ?? notes).get(note.sessionId);
    if (current?.has(note.id)) continue;
    next ??= new Map(notes);
    next.set(note.sessionId, new Map(current ?? []).set(note.id, note));
  }
  if (!next) return;
  notes = next;
  for (const listener of listeners) listener();
}

/** WS entry point: true when the frame was a note frame (valid or not). */
export function ingestSessionNoteFrame(frame: unknown): boolean {
  const data = frame as { type?: unknown; note?: unknown } | null;
  if (data?.type !== SESSION_NOTE_FRAME_TYPE) return false;
  const note = parseChatNote(data.note);
  if (note) applySessionNotes([note]);
  return true;
}

/** Forgets every note (identity change and tests). */
export function resetSessionNotes(): void {
  if (notes.size === 0) return;
  notes = new Map();
  for (const listener of listeners) listener();
}

if (typeof window !== 'undefined') {
  window.addEventListener('auth:identity-changing', resetSessionNotes);
}

/** The session's notes, oldest first. */
export function selectNotes(all: Snapshot, sessionId: string | null): ChatNote[] {
  const held = sessionId ? all.get(sessionId) : undefined;
  return held ? [...held.values()].sort((a, b) => a.id - b.id) : [];
}

/** Loads what arrived after the newest held note (all of them the first time). */
export async function loadSessionNotes(sessionId: string): Promise<void> {
  const held = selectNotes(notes, sessionId);
  applySessionNotes(await fetchSessionNotes(sessionId, held.at(-1)?.id));
}

/**
 * React view of a session's notes with `createdAt` for placement. Fetches on
 * open and when the tab regains focus (frames missed while away).
 */
export function useSessionNotes(sessionId: string | null, enabled: boolean): ChatNote[] {
  const all = useSyncExternalStore(subscribe, getSessionNotesSnapshot, getSessionNotesSnapshot);
  useEffect(() => {
    if (!sessionId || !enabled) return undefined;
    void loadSessionNotes(sessionId);
    const onFocus = () => { void loadSessionNotes(sessionId); };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [sessionId, enabled]);
  return useMemo(() => selectNotes(all, sessionId), [all, sessionId]);
}
