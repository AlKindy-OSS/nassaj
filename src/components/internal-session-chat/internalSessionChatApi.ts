import { authenticatedFetch } from '../../utils/api';

/**
 * T-2166: the team room is read-only history. Only the GET routes remain here;
 * colleagues are written to with an @name person note (ADR-243).
 */
export type InternalMessage = {
  id: string;
  sequence: number;
  body: string;
  /** Null once the author's account was deleted (ADR-187: messages stay, author is cleared). */
  authorUserId: string | number | null;
  authorName?: string | null;
  createdAt: string;
  editedAt?: string | null;
};

const roomPath = (sessionId: string) => `/api/sessions/${encodeURIComponent(sessionId)}/internal-room`;
const messagesPath = (sessionId: string) => `/api/sessions/${encodeURIComponent(sessionId)}/internal-messages`;

async function bodyOrNull(response: Response): Promise<any> { try { return await response.json(); } catch { return null; } }

/** True when this session has a team room the caller may read. */
export async function hasInternalRoom(sessionId: string, signal?: AbortSignal): Promise<boolean> {
  const response = await authenticatedFetch(roomPath(sessionId), { signal });
  return response.ok && Boolean(await bodyOrNull(response));
}

/** Paging for the team list (ADR-238 §6): messages strictly below `beforeSequence`, at most `limit` (≤100). */
export type InternalMessagesPage = { beforeSequence?: number; limit?: number };

export async function getInternalMessages(
  sessionId: string, signal?: AbortSignal, page?: InternalMessagesPage,
): Promise<InternalMessage[]> {
  const query = new URLSearchParams();
  if (page?.beforeSequence !== undefined) query.set('beforeSequence', String(page.beforeSequence));
  if (page?.limit !== undefined) query.set('limit', String(page.limit));
  const suffix = query.toString() ? `?${query}` : '';
  const response = await authenticatedFetch(`${messagesPath(sessionId)}${suffix}`, { signal });
  if (!response.ok) return [];
  const payload = await bodyOrNull(response);
  return Array.isArray(payload) ? payload : Array.isArray(payload?.messages) ? payload.messages : [];
}

/**
 * One message of this room by id (ADR-238 §6, `findInRoom`). Null on any miss:
 * deleted, revoked and never-existed are one uniform 404 by design.
 */
export async function getInternalMessage(
  sessionId: string, messageId: string, signal?: AbortSignal,
): Promise<InternalMessage | null> {
  const response = await authenticatedFetch(`${messagesPath(sessionId)}/${encodeURIComponent(messageId)}`, { signal });
  if (!response.ok) return null;
  const payload = await bodyOrNull(response);
  const message = payload?.message ?? payload;
  return message && typeof message.id === 'string' && Number.isSafeInteger(message.sequence) ? message : null;
}
