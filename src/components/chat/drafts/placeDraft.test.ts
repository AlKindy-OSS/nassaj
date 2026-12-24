// ADR-281 §6: drafts placed from outside the composer, with their attachments.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DraftBlobStore } from './draftBlobStore';
import {
  consumePlacedDraft, hasDraft, placeDraft, readDraft, resetDraftMemoryForTests, saveDraft, setDraftBlobStore, subscribePlacedDrafts,
  transferDraft,
} from './draftStore';

let blobs: Map<string, File>;
const store: DraftBlobStore = {
  put: async (key, file) => { blobs.set(key, file); },
  getMany: async (keys) => new Map(keys.flatMap((key) => (blobs.has(key) ? [[key, blobs.get(key)!] as const] : []))),
  deleteMany: async (keys) => { keys.forEach((key) => blobs.delete(key)); },
  listKeys: async () => [...blobs.keys()],
};
const image = () => new File(['x'], 'a.png', { type: 'image/png' });
const only = (text: string) => ({ text, images: [], files: [] });

/** Full storage: every write fails. */
function fillStorage() {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError'); });
}

afterEach(() => vi.restoreAllMocks());
beforeEach(() => { localStorage.clear(); blobs = new Map(); setDraftBlobStore(store); resetDraftMemoryForTests(); });

describe('placeDraft', () => {
  it('fills an empty draft and appends to a written one, keeping its attachments', async () => {
    await placeDraft('new:a', only('call Sara'));
    expect(readDraft('new:a').text).toBe('call Sara');
    saveDraft('new:b', { text: 'mine', images: [image()], files: [] });
    await placeDraft('new:b', only('call Sara'));
    expect(readDraft('new:b')).toMatchObject({ text: 'mine\n\ncall Sara', images: [{ name: 'a.png' }] });
  });

  it('is idempotent by whole lines, so a short reminder is not lost inside a longer sentence', async () => {
    await placeDraft('new:a', only('call'));
    await placeDraft('new:a', only('call'));
    expect(readDraft('new:a').text).toBe('call');
    await placeDraft('new:b', only('call Ahmad'));
    await placeDraft('new:b', only('call'));
    expect(readDraft('new:b').text).toBe('call Ahmad\n\ncall');
  });
});

describe('transferDraft', () => {
  it('moves the text and attachments, also when only IndexedDB still holds them', async () => {
    saveDraft('new:a', { text: 'review', images: [image()], files: [image()] });
    await Promise.resolve();
    resetDraftMemoryForTests();
    await transferDraft('new:a', 'new:b');
    expect(hasDraft('new:a')).toBe(false);
    expect(readDraft('new:b')).toMatchObject({ text: 'review', images: [{ name: 'a.png' }], files: [{ name: 'a.png' }] });
    expect([...blobs.keys()].every((key) => key.startsWith('new:b#'))).toBe(true);
  });

  it('keeps the first draft and reports it when storage is full', async () => {
    const picture = image();
    saveDraft('new:a', { text: 'review', images: [picture], files: [] });
    fillStorage();
    const listener = vi.fn();
    const stop = subscribePlacedDrafts(listener);
    expect(await transferDraft('new:a', 'new:b')).toBe(false);
    stop();
    expect(readDraft('new:a')).toMatchObject({ text: 'review', images: [picture] });
    expect(readDraft('new:b').text).toBe('');
    expect(readDraft('new:b').images).toEqual([]);
    expect(consumePlacedDraft('new:b')).toBe(false);
    expect(listener).not.toHaveBeenCalled();
  });
});
