/**
 * ADR-243 — the notes routes (Implementation contract in the ADR). A note is
 * stored and shown beside the conversation; it never goes to a provider, so
 * nothing here imports the chat send path.
 */
import { authenticatedFetch } from '../../utils/api';

export type ChatNote = {
  id: number;
  sessionId: string;
  author: { userId: number; username: string | null } | null;
  addressees: Array<{ userId: number; username: string }>;
  body: string;
  clientMsgId: string;
  /** ISO UTC. */
  createdAt: string;
};

export type NoteRefusalCode =
  | 'not_a_note' | 'addressee_cannot_read' | 'too_many_addressees' | 'note_needs_session'
  | 'notes_unavailable' | 'rate_limited' | 'not_found' | 'failed';

export type PostNoteResult =
  | { ok: true; note: ChatNote }
  | { ok: false; code: NoteRefusalCode; names: string[]; message: string | null };

const KNOWN_CODES: ReadonlySet<string> = new Set([
  'not_a_note', 'addressee_cannot_read', 'too_many_addressees', 'note_needs_session', 'notes_unavailable',
]);

const isText = (value: unknown): value is string => typeof value === 'string';
const isId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

/** Narrows one server `Note`, or null when an identity field is malformed. */
export function parseChatNote(value: unknown): ChatNote | null {
  const n = value as Record<string, unknown> | null;
  if (!n || typeof n !== 'object') return null;
  if (!isId(n.id) || !isText(n.sessionId) || !isText(n.body) || !isText(n.createdAt)) return null;
  const author = n.author as Record<string, unknown> | null;
  const addressees = Array.isArray(n.addressees) ? n.addressees : [];
  return {
    id: n.id,
    sessionId: n.sessionId,
    author: author && isId(author.userId)
      ? { userId: author.userId, username: isText(author.username) ? author.username : null } : null,
    addressees: addressees.filter((a): a is { userId: number; username: string } =>
      isId((a as { userId?: unknown })?.userId) && isText((a as { username?: unknown })?.username)),
    body: n.body,
    clientMsgId: isText(n.clientMsgId) ? n.clientMsgId : '',
    createdAt: n.createdAt,
  };
}

const notesUrl = (sessionId: string) => `/api/sessions/${encodeURIComponent(sessionId)}/notes`;

function refusal(status: number, payload: Record<string, unknown> | null): PostNoteResult {
  const error = isText(payload?.error) ? payload.error : '';
  const code: NoteRefusalCode = KNOWN_CODES.has(error) ? error as NoteRefusalCode
    : status === 429 ? 'rate_limited' : status === 404 ? 'not_found' : 'failed';
  const names = Array.isArray(payload?.names) ? payload.names.filter(isText) : [];
  return { ok: false, code, names, message: isText(payload?.message) ? payload.message : null };
}

/** Posts a note. Never throws; a refusal carries the server code (never a cue to resend as a prompt). */
export async function postSessionNote(
  sessionId: string, input: { body: string; clientMsgId: string },
): Promise<PostNoteResult> {
  try {
    const response = await authenticatedFetch(notesUrl(sessionId), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: input.body, clientMsgId: input.clientMsgId }),
    });
    const payload = await response.json().catch(() => null) as Record<string, unknown> | null;
    if (!response.ok) return refusal(response.status, payload);
    const note = parseChatNote(payload?.note);
    return note ? { ok: true, note } : refusal(response.status, null);
  } catch {
    return { ok: false, code: 'failed', names: [], message: null };
  }
}

/** Notes after `after` (oldest first), or the newest page; [] on any refusal. */
export async function fetchSessionNotes(sessionId: string, after?: number): Promise<ChatNote[]> {
  try {
    const query = after ? `?after=${after}&limit=200` : '?limit=200';
    const response = await authenticatedFetch(`${notesUrl(sessionId)}${query}`);
    if (!response.ok) return [];
    const payload = await response.json() as { items?: unknown };
    return (Array.isArray(payload?.items) ? payload.items : [])
      .map(parseChatNote).filter((note): note is ChatNote => note !== null);
  } catch {
    return [];
  }
}
