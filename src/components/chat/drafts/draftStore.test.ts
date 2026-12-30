/**
 * T-2206 — unit tests of the per-conversation draft store: caps, eviction,
 * expiry, orphan cleanup, migration, move and deletion.
 *
 * Run: NODE_ENV=test npx vitest run src/components/chat/drafts/draftStore.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DraftBlobStore } from './draftBlobStore';
import {
  DRAFT_STORAGE_PREFIX,
  DRAFT_TTL_MS,
  consumeDraft,
  deleteDraft,
  draftAttachmentIds,
  draftKeyFor,
  hasDraft,
  holdSend,
  isDraftVolatile,
  loadDraftAttachments,
  moveDraft,
  pruneDrafts,
  readDraft,
  resetDraftMemoryForTests,
  restoreSend,
  saveDraft,
  setDraftBlobStore,
  subscribeDrafts,
} from './draftStore';

const MB = 1024 * 1024;
let blobs: Map<string, File>;

function memoryBlobs(): DraftBlobStore {
  return {
    put: async (key, file) => { blobs.set(key, file); },
    getMany: async (keys) => new Map(keys.flatMap((key) => (blobs.has(key) ? [[key, blobs.get(key)!] as const] : []))),
    deleteMany: async (keys) => { keys.forEach((key) => blobs.delete(key)); },
    listKeys: async () => [...blobs.keys()],
  };
}

const file = (name: string, size: number) => new File([new Uint8Array(size)], name, { type: 'image/png' });
const blobNames = () => [...blobs.keys()].map((key) => key.split('#')[0]).sort();
const stored = (key: string) => JSON.parse(localStorage.getItem(DRAFT_STORAGE_PREFIX + key) ?? 'null');

beforeEach(() => {
  localStorage.clear();
  blobs = new Map();
  setDraftBlobStore(memoryBlobs());
  resetDraftMemoryForTests();
});

describe('draft keys', () => {
  it('uses the session id, else the project new-conversation slot', () => {
    expect(draftKeyFor('p', 's')).toBe('s');
    expect(draftKeyFor('p', null)).toBe('new:p');
    expect(draftKeyFor(null, null)).toBeNull();
  });
});

describe('saving and reading', () => {
  it('stores the text in a draft_input_ record so the account purge covers it', () => {
    saveDraft('s', { text: 'hi', images: [], files: [] });
    expect(Object.keys(localStorage).some((name) => name.startsWith('draft_input_'))).toBe(true);
    expect(readDraft('s').text).toBe('hi');
  });

  it('an empty draft is deleted', () => {
    saveDraft('s', { text: 'hi', images: [], files: [] });
    saveDraft('s', { text: '', images: [], files: [] });
    expect(hasDraft('s')).toBe(false);
  });

  it('reads persisted attachments back after a reload, images and files apart', async () => {
    saveDraft('s', { text: '', images: [file('a.png', 5)], files: [file('b.txt', 5)] });
    resetDraftMemoryForTests();
    expect(readDraft('s').complete).toBe(false);
    const loaded = await loadDraftAttachments('s');
    expect(loaded.images.map((f) => f.name)).toEqual(['a.png']);
    expect(loaded.files.map((f) => f.name)).toEqual(['b.txt']);
  });

  it('a file over the 25 MB per-draft cap stays in memory only and marks the draft volatile', () => {
    saveDraft('s', { text: '', images: [file('small.png', MB), file('big.png', 25 * MB)], files: [] });
    expect(isDraftVolatile('s')).toBe(true);
    expect(stored('s').attachments).toHaveLength(1);
    expect(readDraft('s').images).toHaveLength(2);
  });

  it('notifies subscribers when a draft appears and disappears, not on every keystroke', () => {
    const listener = vi.fn();
    const unsubscribe = subscribeDrafts(listener);
    saveDraft('s', { text: 'a', images: [], files: [] });
    saveDraft('s', { text: 'ab', images: [], files: [] });
    deleteDraft('s');
    unsubscribe();
    expect(listener).toHaveBeenCalledTimes(2);
  });
});

describe('caps and eviction', () => {
  it('over 100 MB in total, the oldest drafts lose their stored attachments first', () => {
    const now = vi.spyOn(Date, 'now');
    ['old', 'mid', 'new', 'newest'].forEach((key, index) => {
      now.mockReturnValue(1_000 + index);
      saveDraft(key, { text: `t-${key}`, images: [file(`${key}.png`, 24 * MB)], files: [] });
    });
    now.mockReturnValue(2_000);
    saveDraft('latest', { text: '', images: [file('latest.png', 24 * MB)], files: [] });
    now.mockRestore();
    expect(stored('old').attachments).toEqual([]);
    expect(stored('old').text).toBe('t-old');
    expect(stored('mid').attachments).toHaveLength(1);
    expect(blobNames()).toEqual(['latest', 'mid', 'new', 'newest']);
  });
});

describe('move and delete', () => {
  it('moving into the new-conversation slot replaces what it held and empties the source', () => {
    saveDraft('new:p', { text: 'older', images: [file('x.png', 5)], files: [] });
    const carried = { text: 'carried', images: [file('y.png', 5)], files: [] };
    saveDraft('s', carried);
    moveDraft('s', 'new:p', carried);
    expect(hasDraft('s')).toBe(false);
    expect(readDraft('new:p').text).toBe('carried');
    expect(blobNames()).toEqual(['new:p']);
    expect(readDraft('new:p').images.map((f) => f.name)).toEqual(['y.png']);
  });

  it('deleting a session draft removes its stored attachments', () => {
    saveDraft('s', { text: 'x', images: [file('a.png', 5)], files: [] });
    deleteDraft('s');
    expect(hasDraft('s')).toBe(false);
    expect(blobs.size).toBe(0);
  });
});

describe('prune on load', () => {
  it('drops drafts untouched for 30 days and keeps fresher ones', async () => {
    const now = Date.now();
    localStorage.setItem(`${DRAFT_STORAGE_PREFIX}stale`, JSON.stringify({ text: 'x', updatedAt: now - DRAFT_TTL_MS - 1, attachments: [] }));
    localStorage.setItem(`${DRAFT_STORAGE_PREFIX}fresh`, JSON.stringify({ text: 'y', updatedAt: now - 1000, attachments: [] }));
    await pruneDrafts(now);
    expect(hasDraft('stale')).toBe(false);
    expect(hasDraft('fresh')).toBe(true);
  });

  it('removes attachment bytes that no draft lists', async () => {
    blobs.set('gone#1', file('orphan.png', 5));
    saveDraft('s', { text: '', images: [file('kept.png', 5)], files: [] });
    await pruneDrafts();
    expect(blobNames()).toEqual(['s']);
  });

  it('migrates old per-project text once without overwriting a newer slot draft', async () => {
    localStorage.setItem('draft_input_p1', 'legacy one');
    localStorage.setItem('draft_input_p2', 'legacy two');
    saveDraft('new:p2', { text: 'already here', images: [], files: [] });
    await pruneDrafts();
    expect(readDraft('new:p1').text).toBe('legacy one');
    expect(readDraft('new:p2').text).toBe('already here');
    expect(localStorage.getItem('draft_input_p1')).toBeNull();
    expect(localStorage.getItem('draft_input_p2')).toBeNull();
  });
});

describe('account identity change', () => {
  it('forgets this page\'s in-memory files', () => {
    saveDraft('s', { text: '', images: [file('a.png', 26 * MB)], files: [] });
    window.dispatchEvent(new Event('auth:identity-changing'));
    expect(readDraft('s').images).toEqual([]);
  });
});

describe('full browser storage (B-2179)', () => {
  const only = (text: string) => ({ text, images: [], files: [] });
  const fillStorage = () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError'); });
  };
  afterEach(() => vi.restoreAllMocks());

  it('keeps the drafts of the other conversations when a write fails', () => {
    saveDraft('other', only('unsent'));
    fillStorage();
    saveDraft('s', only('new text'));
    expect(stored('other')).toMatchObject({ text: 'unsent' });
  });

  it('keeps the text it could not store for as long as the page is open, then stores it', () => {
    saveDraft('s', only('old'));
    fillStorage();
    saveDraft('s', only('old and new'));
    expect(readDraft('s').text).toBe('old and new');
    vi.restoreAllMocks();
    saveDraft('s', only('old and new'));
    expect(stored('s')).toMatchObject({ text: 'old and new' });
  });

  it('frees the first draft before storing the moved one', () => {
    saveDraft('from', only('moved'));
    const write = Storage.prototype.setItem;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function full(this: Storage, key, value) {
      if (this.length > 0) throw new DOMException('full', 'QuotaExceededError');
      write.call(this, key, value);
    });
    moveDraft('from', 'to', only('moved'));
    expect(stored('to')).toMatchObject({ text: 'moved' });
    expect(stored('from')).toBeNull();
  });

  it('does not delete an old-format draft it could not convert', async () => {
    localStorage.setItem('draft_input_p1', 'legacy');
    fillStorage();
    await pruneDrafts();
    expect(localStorage.getItem('draft_input_p1')).toBe('legacy');
  });
});

describe('a send whose local save is still open (B-2290)', () => {
  const shot = file('shot.png', 5);
  const sent = { text: 'sent', attachmentIds: draftAttachmentIds([shot]) };
  const next = file('next.png', 5);

  beforeEach(() => {
    saveDraft('s', { text: 'sent', images: [shot], files: [] });
    holdSend('s', sent, [shot], []);
  });

  it('is not shown, but survives a reload with what was typed since', async () => {
    expect(readDraft('s')).toEqual({ text: '', images: [], files: [], complete: true });
    saveDraft('s', { text: 'next', images: [next], files: [] });
    expect(readDraft('s')).toMatchObject({ text: 'next', images: [next] });
    resetDraftMemoryForTests();
    expect(readDraft('s').text).toBe('sent\n\nnext');
    expect((await loadDraftAttachments('s')).images.map(({ name }) => name)).toEqual(['shot.png', 'next.png']);
  });

  it('leaves only the next message once saved, even one that begins with the same words', () => {
    saveDraft('s', { text: 'sent again', images: [next], files: [] });
    consumeDraft('s', sent);
    expect(readDraft('s')).toMatchObject({ text: 'sent again', images: [next] });
    expect(stored('s')).toMatchObject({ text: 'sent again', attachments: [{ size: 5 }] });
    expect(blobs.size).toBe(1);
  });

  it('comes back when it did not leave', () => {
    saveDraft('s', { text: 'next', images: [], files: [] });
    restoreSend('s');
    expect(readDraft('s')).toMatchObject({ text: 'sent\n\nnext', images: [shot] });
  });

  it('is kept when the text typed since is discarded', () => {
    saveDraft('s', { text: 'a note', images: [], files: [] });
    deleteDraft('s');
    expect(stored('s')).toMatchObject({ text: 'sent' });
  });

  it('is an ordinary stored draft again when an account switch begins', async () => {
    saveDraft('s', { text: 'next', images: [], files: [] });
    window.dispatchEvent(new Event('auth:identity-changing'));
    expect(readDraft('s').text).toBe('sent\n\nnext');
    expect((await loadDraftAttachments('s')).images).toHaveLength(1);
  });

  it('leaves no record when nothing was typed', () => {
    consumeDraft('s', sent);
    expect([hasDraft('s'), blobs.size]).toEqual([false, 0]);
  });
});

it('a delivered draft leaves only the text added after it, in the stored draft too', () => {
  saveDraft('s', { text: 'sent and more', images: [], files: [] });
  consumeDraft('s', { text: 'sent', attachmentIds: [] });
  expect(stored('s').text).toBe('and more');
});
