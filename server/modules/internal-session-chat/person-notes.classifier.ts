/**
 * ADR-243 §1: the server-side person-note classifier. The shared syntactic half
 * finds the leading handles; this half decides, from accounts and the session
 * read gate, whether the draft is a model prompt, a note, or refused. In doubt
 * it never answers "prompt" for a draft that names a readable account first.
 */
import { leadingPersonHandles } from '../../../shared/person-note-address.js';

import { canUseSession } from './access.js';
import { findActiveUserByName } from './mentions.js';

export type NoteAddressee = { userId: number; username: string };
export type PersonNoteRefusalCode = 'addressee_cannot_read' | 'note_needs_session' | 'too_many_addressees';
export type PersonAddressVerdict =
  | { kind: 'prompt' }
  | { kind: 'note'; addressees: NoteAddressee[] }
  | { kind: 'refused'; code: PersonNoteRefusalCode; names: string[] };

const PROMPT: PersonAddressVerdict = { kind: 'prompt' };

/** Arabic hint for a refusal or a note, as shown to the sender. */
export function personNoteHint(code: PersonNoteRefusalCode | 'addressed_to_person' | 'notes_unavailable',
  names: string[] = []): string {
  const list = names.join('، ');
  switch (code) {
    case 'addressed_to_person': return `ملاحظة إلى @${names.join(' @')} — لا تصل إلى النموذج`;
    case 'addressee_cannot_read': return `${list} لا يستطيع رؤية هذه الجلسة`;
    case 'note_needs_session': return 'ابدأ المحادثة أولاً';
    case 'too_many_addressees': return 'عدد الأسماء في بداية الرسالة أكبر من المسموح';
    default: return 'الملاحظات غير متاحة الآن';
  }
}

/** Resolves every leading handle; collects the names that are not readers of the session. */
function resolveAddressees(handles: string[], authorId: number, sessionId: string) {
  const addressees: NoteAddressee[] = [];
  const blocked: string[] = [];
  for (const handle of handles) {
    const user = findActiveUserByName(handle);
    if (!user) { blocked.push(handle); continue; }
    if (user.id === authorId || addressees.some(a => a.userId === user.id)) continue;
    if (canUseSession(sessionId, user.id, 'read')) addressees.push({ userId: user.id, username: user.username });
    else blocked.push(user.username);
  }
  return { addressees, blocked };
}

/**
 * Classifies a draft by `authorId` for `sessionId` (null: a conversation not
 * created yet). Throws only on a database failure; callers fail closed.
 */
export function classifyPersonAddress(text: string, authorId: number, sessionId: string | null): PersonAddressVerdict {
  const { handles, tooMany } = leadingPersonHandles(text);
  if (handles.length === 0) return PROMPT;
  const first = findActiveUserByName(handles[0]);
  if (!first || first.id === authorId) return PROMPT;
  if (tooMany) return { kind: 'refused', code: 'too_many_addressees', names: [] };
  if (!sessionId) return { kind: 'refused', code: 'note_needs_session', names: [] };
  const { addressees, blocked } = resolveAddressees(handles, authorId, sessionId);
  if (blocked.length > 0 || addressees.length === 0) {
    return { kind: 'refused', code: 'addressee_cannot_read', names: blocked.length > 0 ? blocked : [first.username] };
  }
  return { kind: 'note', addressees };
}
