/**
 * ADR-249 §1: the read-only composer preview over the chat socket. Nothing is
 * claimed, audited or sent to a provider; the reply goes to the asking socket.
 *
 *   → { type: 'session-excerpt-preview', requestId, sessionId: string | null, command, projectPath? }
 *   ← { type: 'session-excerpt-preview-result', requestId, items | code }
 */
import type { ExcerptPreviewItem, SessionExcerptCore } from './session-excerpt.service.js';

const MAX_PREVIEW_COMMAND = 200_000;
const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

export type ExcerptPreviewContext = {
  senderUserId: number | null;
  /** Only an interactive human principal may preview (M2). */
  interactive: boolean;
  /** Project path recorded for an existing requesting session; null when unknown. */
  getSessionProjectPath: (sessionId: string) => string | null;
  /** The shared read predicate; an unreadable requesting session lends no path. */
  canReadSession: (sessionId: string, projectPath: string | null, userId: number) => boolean;
};

export type ExcerptPreviewReply = {
  type: 'session-excerpt-preview-result';
  requestId: string;
  items: ExcerptPreviewItem[];
  code?: string;
};

/**
 * The requesting session's own recorded path wins, but only when the sender
 * may read that session (otherwise '', so the verdict is no same-project
 * oracle); a new conversation (no session yet) names the project it will start in.
 */
function requesterPathOf(data: Record<string, unknown>, context: ExcerptPreviewContext, userId: number): string {
  const sessionId = typeof data.sessionId === 'string' && data.sessionId ? data.sessionId : null;
  if (!sessionId) return typeof data.projectPath === 'string' ? data.projectPath.trim() : '';
  const path = context.getSessionProjectPath(sessionId);
  return path && context.canReadSession(sessionId, path, userId) ? path : '';
}

/** Answers one preview request; never throws. */
export async function handleSessionExcerptPreview(
  data: Record<string, unknown>, context: ExcerptPreviewContext, core: SessionExcerptCore,
): Promise<ExcerptPreviewReply> {
  const requestId = typeof data.requestId === 'string' && REQUEST_ID.test(data.requestId) ? data.requestId : '';
  const reply = (items: ExcerptPreviewItem[], code?: string): ExcerptPreviewReply => ({
    type: 'session-excerpt-preview-result', requestId, items, ...(code ? { code } : {}),
  });
  const command = typeof data.command === 'string' ? data.command : '';
  if (!requestId || command.length > MAX_PREVIEW_COMMAND) return reply([], 'invalid_preview_request');
  if (!context.interactive || context.senderUserId === null) return reply([], 'excerpt_sender_not_allowed');
  try {
    const items = await core.preview({
      requesterSessionId: typeof data.sessionId === 'string' && data.sessionId ? data.sessionId : null,
      requesterProjectPath: requesterPathOf(data, context, context.senderUserId),
      senderUserId: context.senderUserId,
      command,
    });
    return reply(items);
  } catch (error) {
    console.error('session_excerpt_preview_failed', { error: error instanceof Error ? error.name : 'unknown' });
    return reply([], 'excerpt_unavailable');
  }
}

/**
 * One in-flight preview per socket (the /btw flood-guard shape). A request
 * arriving meanwhile waits as the single pending one; a newer one replaces it,
 * and a reply superseded by a waiting request is dropped (the client applies
 * only its latest requestId anyway).
 */
export function createExcerptPreviewQueue<T>(send: (reply: T) => void) {
  let inFlight = false;
  let waiting: (() => Promise<T>) | null = null;
  async function drain(first: () => Promise<T>): Promise<void> {
    inFlight = true;
    try {
      for (let job: (() => Promise<T>) | null = first; job; job = waiting, waiting = null) {
        const reply = await job();
        if (!waiting) send(reply);
      }
    } finally {
      inFlight = false;
      waiting = null;
    }
  }
  return (job: () => Promise<T>): Promise<void> => {
    if (!inFlight) return drain(job);
    waiting = job;
    return Promise.resolve();
  };
}
