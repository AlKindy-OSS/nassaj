/**
 * T-2206 — IndexedDB home of composer-draft attachments, so an attached image
 * survives a page reload. Follows the outbox blob store (messageOutbox.ts): one
 * connection per operation that yields to `versionchange`, so the account
 * purge can always delete the database (B-1531). Without IndexedDB every call
 * is a no-op and drafts simply keep their files in memory.
 */

export const DRAFT_DB_NAME = 'nassaj-drafts';
const DRAFT_STORE = 'files';

export interface DraftBlobStore {
  put(key: string, file: File): Promise<void>;
  getMany(keys: string[]): Promise<Map<string, File>>;
  deleteMany(keys: string[]): Promise<void>;
  listKeys(): Promise<string[]>;
}

export const nullDraftBlobStore: DraftBlobStore = {
  put: async () => undefined,
  getMany: async () => new Map(),
  deleteMany: async () => undefined,
  listKeys: async () => [],
};

function openDraftDatabase(): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    try {
      const request = indexedDB.open(DRAFT_DB_NAME, 1);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(DRAFT_STORE)) request.result.createObjectStore(DRAFT_STORE);
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => db.close();
        resolve(db);
      };
      request.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

/** Runs `run` in one transaction; resolves its result on commit, `fallback` on any failure. */
async function withDraftStore<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => () => T,
  fallback: T,
): Promise<T> {
  const db = await openDraftDatabase();
  if (!db) return fallback;
  return new Promise<T>((resolve) => {
    try {
      const tx = db.transaction(DRAFT_STORE, mode);
      const result = run(tx.objectStore(DRAFT_STORE));
      tx.oncomplete = () => { db.close(); resolve(result()); };
      tx.onerror = tx.onabort = () => { db.close(); resolve(fallback); };
    } catch {
      db.close();
      resolve(fallback);
    }
  });
}

function createIndexedDbDraftBlobStore(): DraftBlobStore {
  return {
    put: (key, file) => withDraftStore('readwrite', (store) => { store.put(file, key); return () => undefined; }, undefined),
    getMany: (keys) => withDraftStore('readonly', (store) => {
      const found = new Map<string, File>();
      keys.forEach((key) => {
        const request = store.get(key);
        request.onsuccess = () => { if (request.result instanceof File) found.set(key, request.result); };
      });
      return () => found;
    }, new Map<string, File>()),
    deleteMany: (keys) => withDraftStore('readwrite', (store) => {
      keys.forEach((key) => store.delete(key));
      return () => undefined;
    }, undefined),
    listKeys: () => withDraftStore('readonly', (store) => {
      const request = store.getAllKeys();
      return () => (request.result ?? []).map(String);
    }, [] as string[]),
  };
}

/** The store for this environment: IndexedDB when present, otherwise a no-op. */
export function defaultDraftBlobStore(): DraftBlobStore {
  return typeof indexedDB === 'undefined' ? nullDraftBlobStore : createIndexedDbDraftBlobStore();
}
