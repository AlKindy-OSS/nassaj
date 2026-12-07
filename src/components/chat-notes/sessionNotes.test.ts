// ADR-243 §3/§5 (client): notes API, the separate note store, and the guard refusal handling.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchMock = vi.fn();
vi.mock('../../utils/api', () => ({ authenticatedFetch: (...args: unknown[]) => fetchMock(...args) }));

import { postSessionNote } from './notesApi';
import { ingestSessionNoteFrame, resetSessionNotes, selectNotes, getSessionNotesSnapshot } from './sessionNoteStore';
import { handlePersonNoteRefusal } from './noteRefusal';

const note = (id: number, body = '@ayat hi') => ({
  id, sessionId: 's1', author: { userId: 2, username: 'nawras' },
  addressees: [{ userId: 3, username: 'ayat' }], body, clientMsgId: `c${id}`, createdAt: '2026-12-07T10:00:00Z',
});
const reply = (status: number, payload: unknown) => ({ ok: status < 300, status, json: async () => payload });

beforeEach(() => { fetchMock.mockReset(); resetSessionNotes(); });
afterEach(() => resetSessionNotes());

describe('postSessionNote', () => {
  it('posts to the notes route, not the provider, and returns the stored note', async () => {
    fetchMock.mockResolvedValueOnce(reply(201, { note: note(1), notified: 1 }));
    const result = await postSessionNote('s 1', { body: '@ayat hi', clientMsgId: 'cmid_1' });
    expect(fetchMock.mock.calls[0][0]).toBe('/api/sessions/s%201/notes');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ body: '@ayat hi', clientMsgId: 'cmid_1' });
    expect(result).toMatchObject({ ok: true, note: { id: 1, body: '@ayat hi' } });
  });

  it('reads 422 not_a_note and addressee_cannot_read as refusals with their codes', async () => {
    fetchMock.mockResolvedValueOnce(reply(422, { error: 'not_a_note' }));
    expect(await postSessionNote('s1', { body: 'x', clientMsgId: 'c' })).toEqual({ ok: false, code: 'not_a_note', names: [], message: null });
    fetchMock.mockResolvedValueOnce(reply(422, { error: 'addressee_cannot_read', names: ['salem'], message: 'salem لا يستطيع' }));
    expect(await postSessionNote('s1', { body: 'x', clientMsgId: 'c' }))
      .toEqual({ ok: false, code: 'addressee_cannot_read', names: ['salem'], message: 'salem لا يستطيع' });
  });
});

describe('session note store', () => {
  it('keeps notes per session from the WS frame, deduplicated, ascending', () => {
    expect(ingestSessionNoteFrame({ type: 'session.note.created', sessionId: 's1', note: note(2) })).toBe(true);
    ingestSessionNoteFrame({ type: 'session.note.created', sessionId: 's1', note: note(1) });
    ingestSessionNoteFrame({ type: 'session.note.created', sessionId: 's1', note: note(2) });
    expect(selectNotes(getSessionNotesSnapshot(), 's1').map((n) => n.id)).toEqual([1, 2]);
    expect(selectNotes(getSessionNotesSnapshot(), 's2')).toEqual([]);
  });

  it('ignores other frames and malformed notes', () => {
    expect(ingestSessionNoteFrame({ type: 'other' })).toBe(false);
    expect(ingestSessionNoteFrame({ type: 'session.note.created', sessionId: 's1', note: { id: 'x' } })).toBe(true);
    expect(selectNotes(getSessionNotesSnapshot(), 's1')).toEqual([]);
  });
});

describe('guard refusal handling', () => {
  const deps = () => ({
    isOwnSend: vi.fn((_sessionId: string | null, _clientMsgId: string) => true),
    outboxSessionId: vi.fn((_clientMsgId: string): string | null | undefined => 's1'),
    viewSessionId: 's1' as string | null,
    withdrawOptimistic: vi.fn(() => '@ayat الصور كثيرة'),
    removeOutbox: vi.fn(),
    outboxText: vi.fn(() => null),
    restoreToComposer: vi.fn(),
    showError: vi.fn(),
    clearRunState: vi.fn(),
  });
  const frame = (extra: Record<string, unknown>) => ({
    kind: 'complete', success: false, notStarted: true, sessionId: 's1', clientMsgId: 'cmid_9', ...extra,
  });

  it('addressed_to_person: removes bubble and outbox first, then posts the note with the same clientMsgId', async () => {
    const d = deps();
    const order: string[] = [];
    d.withdrawOptimistic.mockImplementation(() => { order.push('withdraw'); return '@ayat الصور كثيرة'; });
    d.removeOutbox.mockImplementation(() => { order.push('outbox'); });
    fetchMock.mockImplementation(async () => { order.push('post'); return reply(201, { note: note(5, '@ayat الصور كثيرة'), notified: 1 }); });
    expect(handlePersonNoteRefusal(frame({ code: 'addressed_to_person', addressees: ['ayat'] }), d)).toBe(true);
    await vi.waitFor(() => expect(order).toEqual(['withdraw', 'outbox', 'post']));
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ body: '@ayat الصور كثيرة', clientMsgId: 'cmid_9' });
    expect(d.clearRunState).toHaveBeenCalledWith('s1');
    await vi.waitFor(() => expect(selectNotes(getSessionNotesSnapshot(), 's1').map((n) => n.id)).toEqual([5]));
    expect(d.restoreToComposer).not.toHaveBeenCalled();
  });

  it('a note post refused with 422 not_a_note never resends as a prompt: error shown, text kept', async () => {
    const d = deps();
    fetchMock.mockResolvedValueOnce(reply(422, { error: 'not_a_note' }));
    handlePersonNoteRefusal(frame({ code: 'addressed_to_person' }), d);
    await vi.waitFor(() => expect(d.showError).toHaveBeenCalledWith('not_a_note', []));
    expect(d.restoreToComposer).toHaveBeenCalledWith('@ayat الصور كثيرة');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('/api/sessions/s1/notes');
  });

  it('hint refusals (cannot read, needs session) return the text to the composer and show the hint', () => {
    const d = deps();
    expect(handlePersonNoteRefusal(frame({ code: 'addressee_cannot_read', names: ['salem'] }), d)).toBe(true);
    expect(d.restoreToComposer).toHaveBeenCalledWith('@ayat الصور كثيرة');
    expect(d.showError).toHaveBeenCalledWith('addressee_cannot_read', ['salem']);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('M1: after a session switch the note goes to the session the send was bound to', async () => {
    const d = { ...deps(), viewSessionId: 'other' };
    d.outboxSessionId.mockReturnValue('s-origin');
    fetchMock.mockResolvedValueOnce(reply(201, { note: { ...note(6), sessionId: 's-origin' }, notified: 1 }));
    handlePersonNoteRefusal(frame({ code: 'addressed_to_person', sessionId: 'other' }), d);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(fetchMock.mock.calls[0][0]).toBe('/api/sessions/s-origin/notes');
    expect(d.withdrawOptimistic).toHaveBeenCalledWith('s-origin', 'cmid_9');
  });

  it('M1: a frame without sessionId falls back to the outbox binding, never the viewed session', async () => {
    const d = { ...deps(), viewSessionId: 'viewed' };
    d.outboxSessionId.mockReturnValue('s-bound');
    fetchMock.mockResolvedValueOnce(reply(201, { note: note(8), notified: 1 }));
    handlePersonNoteRefusal(frame({ code: 'addressed_to_person', sessionId: undefined }), d);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(fetchMock.mock.calls[0][0]).toBe('/api/sessions/s-bound/notes');
  });

  it('M1: with no known session nothing is posted; the text is kept and the error shown', async () => {
    const d = { ...deps(), viewSessionId: 'viewed' };
    d.outboxSessionId.mockReturnValue(null);
    d.withdrawOptimistic.mockReturnValue(null as unknown as string);
    d.outboxText.mockReturnValue('@ayat نص' as unknown as null);
    expect(handlePersonNoteRefusal(frame({ code: 'addressed_to_person', sessionId: undefined }), d)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(d.restoreToComposer).toHaveBeenCalledWith('@ayat نص');
    expect(d.showError).toHaveBeenCalledWith('failed', []);
  });

  it('L1: note_needs_session (new conversation, no session) shows the hint and sends nothing', async () => {
    const d = { ...deps(), viewSessionId: null };
    d.outboxSessionId.mockReturnValue(null);
    d.withdrawOptimistic.mockReturnValue(null as unknown as string);
    d.outboxText.mockReturnValue('@ayat ابدأ' as unknown as null);
    expect(handlePersonNoteRefusal(frame({ code: 'note_needs_session', sessionId: undefined }), d)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(d.removeOutbox).toHaveBeenCalledWith('cmid_9');
    expect(d.restoreToComposer).toHaveBeenCalledWith('@ayat ابدأ');
    expect(d.showError).toHaveBeenCalledWith('note_needs_session', []);
  });

  it('leaves other frames and other members’ sends alone', () => {
    const d = deps();
    expect(handlePersonNoteRefusal(frame({ code: 'session_busy' }), d)).toBe(false);
    d.isOwnSend.mockReturnValue(false);
    expect(handlePersonNoteRefusal(frame({ code: 'addressed_to_person' }), d)).toBe(true);
    expect(d.withdrawOptimistic).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
