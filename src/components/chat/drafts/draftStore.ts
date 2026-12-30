/**
 * T-2206 — one composer draft per conversation: its text, images and files.
 *
 * A draft is keyed by the conversation it belongs to: the session id, or
 * `new:<projectId>` for a conversation not sent yet. The record (text plus the
 * list of persisted attachments) lives in localStorage under a `draft_input_`
 * key, so the account purge and the pending-work check keep covering it
 * (accountIdentityIsolation.ts). Attachment bytes live in IndexedDB
 * (draftBlobStore.ts); the File objects of this page stay in memory, so
 * switching conversations restores them at once and an over-cap file still
 * stays in its draft until reload. Every read and write of drafts goes
 * through this module.
 */
import { safeLocalStorage } from '../utils/chatStorage';
import { withoutSentText, withSentText } from '../utils/steerCommand';

import { defaultDraftBlobStore, nullDraftBlobStore, type DraftBlobStore } from './draftBlobStore';

export const DRAFT_STORAGE_PREFIX = 'draft_input_v2:';
const LEGACY_DRAFT_PREFIX = 'draft_input_';
const NEW_CONVERSATION_PREFIX = 'new:';
export const DRAFT_MAX_BYTES = 25 * 1024 * 1024;
export const DRAFTS_TOTAL_MAX_BYTES = 100 * 1024 * 1024;
export const DRAFT_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export type DraftContent = { text: string; images: File[]; files: File[] };
type AttachmentKind = 'image' | 'file';
type AttachmentMeta = { id: string; kind: AttachmentKind; size: number };
/**
 * B-2278: the part of a draft that left as a steer whose answer is still open. It lives in
 * the record, so a remounted or reloaded page can still take that part out once delivery
 * is proven. `clientMsgId` is absent until the steer is on the wire.
 */
export type SendingDraft = { text: string; attachmentIds: string[]; clientMsgId?: string };
type StoredDraft = { text: string; updatedAt: number; attachments: AttachmentMeta[]; sending?: SendingDraft };
/** What a delivered send carried; the only part of its draft that may go. */
export type SentDraft = { text: string; attachmentIds: string[] };
/**
 * `volatile`: attachments over the cap, kept in memory only (lost on reload).
 * `unsaved`: the browser refused the record, so `text` here is newer than the stored one.
 */
type MemoryDraft = DraftContent & { volatile: number; unsaved?: boolean };

const memory = new Map<string, MemoryDraft>();
const fileIds = new WeakMap<File, string>();
const listeners = new Set<() => void>();
/** New-conversation slots written by `placeDraft` and not shown in the composer since. */
const placedKeys = new Set<string>();
const placedListeners = new Set<(key: string) => void>();
/**
 * B-2290: a send on screen as a bubble whose local save is still open. The composer shows the
 * draft without it; the stored draft keeps both, so a reload or a failure loses nothing.
 */
export type HeldSend = {
  sent: SentDraft; images: File[]; files: File[];
  /** The chat text of the draft now, without the send. */
  typed: string;
};
const heldSends = new Map<string, HeldSend>();
/** `settled`: a held send was delivered; the composer gave it up when it was held. */
type SentStep = 'held' | 'restored' | 'settled' | 'consumed';
const sentListeners = new Set<(key: string, step: SentStep, send: HeldSend) => void>();
let blobStore: DraftBlobStore = defaultDraftBlobStore();
let prepared = false;

/** The draft key of a conversation: its session id, else the project's new-conversation slot. */
export function draftKeyFor(projectId: string | null | undefined, sessionId: string | null | undefined): string | null {
  if (sessionId) return sessionId;
  return projectId ? `${NEW_CONVERSATION_PREFIX}${projectId}` : null;
}

/** True for the slot of a conversation that has not been sent yet. */
export function isNewDraftKey(key: string | null | undefined): boolean {
  return Boolean(key?.startsWith(NEW_CONVERSATION_PREFIX));
}

export function isDraftEmpty(content: DraftContent): boolean {
  return content.text === '' && content.images.length === 0 && content.files.length === 0;
}

function isStoredDraft(value: unknown): value is StoredDraft {
  const draft = value as StoredDraft | null;
  return typeof draft?.text === 'string' && typeof draft.updatedAt === 'number' && Array.isArray(draft.attachments);
}

function readStored(key: string): StoredDraft | null {
  const raw = safeLocalStorage.getItem(DRAFT_STORAGE_PREFIX + key);
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isStoredDraft(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function writeStored(key: string, draft: StoredDraft): boolean {
  return safeLocalStorage.setItem(DRAFT_STORAGE_PREFIX + key, JSON.stringify(draft));
}

function storedKeys(): string[] {
  try {
    return Object.keys(localStorage)
      .filter((name) => name.startsWith(DRAFT_STORAGE_PREFIX))
      .map((name) => name.slice(DRAFT_STORAGE_PREFIX.length));
  } catch {
    return [];
  }
}

function fileIdOf(file: File): string {
  let id = fileIds.get(file);
  if (!id) {
    id = typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;
    fileIds.set(file, id);
  }
  return id;
}

/** The identity of an attachment across a chat switch and a reload. */
export const draftAttachmentIds = (files: File[]): string[] => files.map(fileIdOf);

/** `files` without the ones a delivered send carried. */
export function withoutSentFiles(files: File[], sent: SentDraft): File[] {
  const left = files.filter((file) => !sent.attachmentIds.includes(fileIdOf(file)));
  return left.length === files.length ? files : left;
}

const blobKey = (key: string, id: string) => `${key}#${id}`;

function notify(): void {
  listeners.forEach((listener) => listener());
}

/** Subscribe to changes in which conversations hold a draft (and its volatility). */
export function subscribeDrafts(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** True when the conversation holds an unsent draft. */
export function hasDraft(key: string): boolean {
  ensurePrepared();
  return memory.has(key) || readStored(key) !== null;
}

/** True when part of the draft's attachments will not survive a reload. */
export function isDraftVolatile(key: string): boolean {
  return (memory.get(key)?.volatile ?? 0) > 0;
}

/**
 * The draft as far as it is known synchronously. `complete` is false when its
 * attachments still have to be read back from IndexedDB (after a reload).
 */
export function readDraft(key: string): DraftContent & { complete: boolean } {
  ensurePrepared();
  const stored = readStored(key);
  const inMemory = memory.get(key);
  const held = heldSends.get(key);
  const text = held ? held.typed : inMemory?.unsaved ? inMemory.text : stored?.text ?? '';
  if (inMemory) {
    const { images, files } = inMemory;
    if (held) return { text, images: withoutSentFiles(images, held.sent), files: withoutSentFiles(files, held.sent), complete: true };
    return { text, images, files, complete: true };
  }
  return { text, images: [], files: [], complete: !stored?.attachments.length };
}

/** Reads the draft's persisted attachments back from IndexedDB. */
export async function loadDraftAttachments(key: string): Promise<{ images: File[]; files: File[] }> {
  const metas = readStored(key)?.attachments ?? [];
  const loaded = { images: [] as File[], files: [] as File[] };
  if (metas.length === 0) return loaded;
  const found = await blobStore.getMany(metas.map((meta) => blobKey(key, meta.id)));
  // A send proven meanwhile may have taken some of them out (B-2278).
  const listed = new Set((readStored(key)?.attachments ?? []).map((meta) => meta.id));
  metas.filter((meta) => listed.has(meta.id)).forEach((meta) => {
    const file = found.get(blobKey(key, meta.id));
    if (!file) return;
    fileIds.set(file, meta.id);
    (meta.kind === 'image' ? loaded.images : loaded.files).push(file);
  });
  return loaded;
}

/** Splits attachments into the ones persisted (within the per-draft cap) and the volatile count. */
function planAttachments(content: DraftContent): { persisted: AttachmentMeta[]; volatile: number } {
  const all: Array<[File, AttachmentKind]> = [
    ...content.images.map((file): [File, AttachmentKind] => [file, 'image']),
    ...content.files.map((file): [File, AttachmentKind] => [file, 'file']),
  ];
  const persisted: AttachmentMeta[] = [];
  let bytes = 0;
  let volatile = 0;
  for (const [file, kind] of all) {
    if (bytes + file.size > DRAFT_MAX_BYTES) { volatile += 1; continue; }
    bytes += file.size;
    persisted.push({ id: fileIdOf(file), kind, size: file.size });
  }
  return { persisted, volatile };
}

const sameAttachments = (left: AttachmentMeta[], right: AttachmentMeta[]) =>
  left.length === right.length && left.every((meta, index) => meta.id === right[index].id);

function syncBlobs(key: string, before: AttachmentMeta[], after: AttachmentMeta[], content: DraftContent): void {
  const kept = new Set(after.map((meta) => meta.id));
  const had = new Set(before.map((meta) => meta.id));
  const removed = before.filter((meta) => !kept.has(meta.id)).map((meta) => blobKey(key, meta.id));
  if (removed.length > 0) void blobStore.deleteMany(removed);
  [...content.images, ...content.files].forEach((file) => {
    const id = fileIdOf(file);
    if (kept.has(id) && !had.has(id)) void blobStore.put(blobKey(key, id), file);
  });
}

/** Stores the conversation's draft, with the send it still holds; an empty draft is deleted. */
export function saveDraft(key: string, content: DraftContent): void {
  const held = heldSends.get(key);
  if (!held) { writeDraft(key, content); return; }
  held.typed = content.text;
  writeDraft(key, {
    text: withSentText(content.text, held.sent.text),
    images: appendFiles(held.images, content.images), files: appendFiles(held.files, content.files),
  });
}

function writeDraft(key: string, content: DraftContent): void {
  if (isDraftEmpty(content)) { dropDraft(key); return; }
  const previous = readStored(key);
  const { persisted, volatile } = planAttachments(content);
  const volatileChanged = (memory.get(key)?.volatile ?? 0) !== volatile;
  memory.set(key, { ...content, volatile });
  if (previous && previous.text === content.text && sameAttachments(previous.attachments, persisted)) {
    if (volatileChanged) notify();
    return;
  }
  const record = { text: content.text, updatedAt: Date.now(), attachments: persisted };
  if (!writeStored(key, previous?.sending ? { ...record, sending: previous.sending } : record)) {
    memory.set(key, { ...content, volatile, unsaved: true });
    notify();
    return;
  }
  syncBlobs(key, previous?.attachments ?? [], persisted, content);
  enforceTotalCap(key);
  if (!previous || volatileChanged) notify();
}

/** Removes the conversation's draft, except a send it still holds. */
export function deleteDraft(key: string): void {
  saveDraft(key, { text: '', images: [], files: [] });
}

/** Removes the record, attachment bytes and in-memory files. */
function dropDraft(key: string): void {
  const stored = readStored(key);
  const existed = memory.delete(key) || stored !== null;
  if (stored?.attachments.length) void blobStore.deleteMany(stored.attachments.map((meta) => blobKey(key, meta.id)));
  safeLocalStorage.removeItem(DRAFT_STORAGE_PREFIX + key);
  if (existed) notify();
}

/** Marks (or, with null, unmarks) the part of a stored draft whose steer is still unanswered. */
export function setDraftSending(key: string, sending: SendingDraft | null): void {
  const stored = readStored(key);
  if (!stored) return;
  const { sending: _previous, ...record } = stored;
  writeStored(key, sending ? { ...record, sending } : record);
}

/** The unanswered steer of this draft, if any. */
export function readDraftSending(key: string): SendingDraft | null {
  const sending = readStored(key)?.sending;
  return sending && typeof sending.text === 'string' && Array.isArray(sending.attachmentIds) ? sending : null;
}

/** The steer just written to the wire for this conversation: its answer names this id. */
export function tagDraftSending(key: string, clientMsgId: string): void {
  const sending = readDraftSending(key);
  if (sending && !sending.clientMsgId) setDraftSending(key, { ...sending, clientMsgId });
}

/** Takes a send out of the composer while its local save is open; `restoreSend` or `consumeDraft` ends it. */
export function holdSend(key: string, sent: SentDraft, images: File[], files: File[]): void {
  const draft = readDraft(key);
  const typed = withoutSentText(draft.text, sent.text);
  const held: HeldSend = { sent, images, files, typed };
  heldSends.set(key, held);
  if (draft.complete) saveDraft(key, { text: typed, images: withoutSentFiles(draft.images, sent), files: withoutSentFiles(draft.files, sent) });
  sentListeners.forEach((listener) => listener(key, 'held', held));
}

/** The send did not leave: it is an ordinary draft again, above what was typed since. */
export function restoreSend(key: string): void {
  const held = heldSends.get(key);
  if (!held) return;
  heldSends.delete(key);
  sentListeners.forEach((listener) => listener(key, 'restored', held));
}

/**
 * Delivery is proven: what was sent leaves the draft, here and in any composer showing it.
 * Text and attachments added since then stay (B-2278).
 */
export function consumeDraft(key: string, sent: SentDraft): void {
  setDraftSending(key, null);
  const inMemory = memory.get(key);
  const stored = readStored(key);
  const held = heldSends.get(key);
  // What was typed since a held send is a text of its own, even if it begins with the same words.
  const text = held ? held.typed : withoutSentText(readDraft(key).text, sent.text);
  heldSends.delete(key);
  if (inMemory) {
    writeDraft(key, { text, images: withoutSentFiles(inMemory.images, sent), files: withoutSentFiles(inMemory.files, sent) });
  } else if (stored) {
    const attachments = stored.attachments.filter((meta) => !sent.attachmentIds.includes(meta.id));
    if (text === '' && attachments.length === 0) dropDraft(key);
    else {
      writeStored(key, { text, updatedAt: Date.now(), attachments });
      syncBlobs(key, stored.attachments, attachments, { text, images: [], files: [] });
    }
  }
  const send = held ?? { sent, images: [], files: [], typed: text };
  sentListeners.forEach((listener) => listener(key, held ? 'settled' : 'consumed', send));
}

/** Subscribe to a send leaving a draft or coming back to it. */
export function subscribeSentDrafts(listener: Parameters<typeof sentListeners.add>[0]): () => void {
  sentListeners.add(listener);
  return () => { sentListeners.delete(listener); };
}

/** Moves a draft to another conversation, replacing what that one held. */
export function moveDraft(from: string, to: string, content: DraftContent): void {
  // Deleted first: with full storage, its space is what the new record needs.
  deleteDraft(from);
  saveDraft(to, content);
}

/** The whole draft, with attachments read back from IndexedDB when this page does not hold them. */
async function readFullDraft(key: string): Promise<DraftContent> {
  const { images, files, complete } = readDraft(key);
  const attachments = complete ? { images, files } : await loadDraftAttachments(key);
  // Read again: the text may have changed while the attachments loaded.
  return { text: readDraft(key).text, ...attachments };
}

/** `added` as its own block below `current`; nothing when those lines are already there. */
function appendText(current: string, added: string): string {
  if (!added || `\n${current}\n`.includes(`\n${added}\n`)) return current;
  return current.trim() === '' ? added : `${current}\n\n${added}`;
}

const appendFiles = (current: File[], added: File[]) => [...current, ...added.filter((file) => !current.includes(file))];

/**
 * Adds content to a new conversation's draft without replacing what it holds (ADR-281).
 * The composer reloads if it is on that conversation; otherwise its next visit reads this
 * draft instead of carrying over the text of the conversation being left. False when the
 * browser could not store it (full storage): the draft is then as it was before.
 */
export async function placeDraft(key: string, content: DraftContent): Promise<boolean> {
  placedKeys.add(key);
  const current = await readFullDraft(key);
  const text = appendText(current.text, content.text);
  saveDraft(key, {
    text, images: appendFiles(current.images, content.images), files: appendFiles(current.files, content.files),
  });
  if (memory.get(key)?.unsaved) {
    placedKeys.delete(key);
    saveDraft(key, current);
    return false;
  }
  placedListeners.forEach((listener) => listener(key));
  return true;
}

/**
 * Moves a whole draft into another new conversation, below what that one holds. False when
 * it could not be stored there; it then stays where it was.
 */
export async function transferDraft(from: string, to: string): Promise<boolean> {
  const draft = await readFullDraft(from);
  const moved = await placeDraft(to, draft);
  if (moved) deleteDraft(from);
  return moved;
}

/** Subscribe to the key of every draft `placeDraft` wrote. */
export function subscribePlacedDrafts(listener: (key: string) => void): () => void {
  placedListeners.add(listener);
  return () => { placedListeners.delete(listener); };
}

/** True once after `placeDraft`: the composer now shows this conversation. */
export function consumePlacedDraft(key: string): boolean {
  return placedKeys.delete(key);
}

/** Over the total cap, the oldest other drafts lose their stored attachments first (text stays). */
function enforceTotalCap(currentKey: string): void {
  const drafts = storedKeys().flatMap((key) => {
    const stored = readStored(key);
    return stored ? [{ key, stored }] : [];
  });
  const bytesOf = (stored: StoredDraft) => stored.attachments.reduce((sum, meta) => sum + meta.size, 0);
  let total = drafts.reduce((sum, draft) => sum + bytesOf(draft.stored), 0);
  const oldestFirst = drafts
    .filter((draft) => draft.key !== currentKey && draft.stored.attachments.length > 0)
    .sort((left, right) => left.stored.updatedAt - right.stored.updatedAt);
  for (const { key, stored } of oldestFirst) {
    if (total <= DRAFTS_TOTAL_MAX_BYTES) break;
    total -= bytesOf(stored);
    void blobStore.deleteMany(stored.attachments.map((meta) => blobKey(key, meta.id)));
    if (stored.text === '') safeLocalStorage.removeItem(DRAFT_STORAGE_PREFIX + key);
    else writeStored(key, { ...stored, attachments: [] });
    const inMemory = memory.get(key);
    if (inMemory) inMemory.volatile = inMemory.images.length + inMemory.files.length;
  }
}

/** One-time move of the old per-project text drafts into their project's new-conversation slot. */
function migrateLegacyDrafts(now: number): void {
  let names: string[] = [];
  try { names = Object.keys(localStorage); } catch { return; }
  names
    .filter((name) => name.startsWith(LEGACY_DRAFT_PREFIX) && !name.startsWith(DRAFT_STORAGE_PREFIX))
    .forEach((name) => {
      const text = safeLocalStorage.getItem(name) ?? '';
      const key = draftKeyFor(name.slice(LEGACY_DRAFT_PREFIX.length), null);
      const convert = key !== null && text !== '' && !readStored(key);
      if (convert && !writeStored(key, { text, updatedAt: now, attachments: [] })) return;
      safeLocalStorage.removeItem(name);
    });
}

/** Deletes drafts untouched for 30 days, empty records, and attachment bytes no draft lists. */
export async function pruneDrafts(now = Date.now()): Promise<void> {
  migrateLegacyDrafts(now);
  storedKeys().forEach((key) => {
    const stored = readStored(key);
    const empty = stored && stored.text === '' && stored.attachments.length === 0;
    if (!stored || empty || now - stored.updatedAt > DRAFT_TTL_MS) deleteDraft(key);
  });
  const listed = new Set(storedKeys().flatMap((key) =>
    (readStored(key)?.attachments ?? []).map((meta) => blobKey(key, meta.id))));
  const orphans = (await blobStore.listKeys()).filter((name) => !listed.has(name));
  if (orphans.length > 0) await blobStore.deleteMany(orphans);
}

function ensurePrepared(): void {
  if (prepared) return;
  prepared = true;
  void pruneDrafts();
}

if (typeof window !== 'undefined') {
  // The account purge removes the stored records; the files of this page go with them. The switch
  // may still be cancelled with the chat on screen, so a held send goes back to its composer first
  // (B-2290). In a completed switch the chat leaves the page before the purge.
  window.addEventListener('auth:identity-changing', () => {
    [...heldSends.keys()].forEach(restoreSend);
    memory.clear();
    placedKeys.clear();
    notify();
  });
}

/** Replaces the attachment store (tests, or an environment without IndexedDB). */
export function setDraftBlobStore(store: DraftBlobStore | null): void {
  blobStore = store ?? nullDraftBlobStore;
}

/** Forgets this page's in-memory files and the prune flag, as a reload would. */
export function resetDraftMemoryForTests(): void {
  memory.clear();
  heldSends.clear();
  placedKeys.clear();
  prepared = false;
}
