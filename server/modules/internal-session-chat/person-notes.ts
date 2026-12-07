/**
 * ADR-243 §3, §5: `POST|GET /api/sessions/:sessionId/notes`. A note never
 * starts a provider run, so the write gate is the only gate (M4): no hold,
 * busy or shared-writing check. Paths are absolute; mount with `app.use(router)`.
 * The realtime broadcaster is injected at the composition root, so this module
 * never imports the websocket or provider graph.
 */
import { Router, type Request, type RequestHandler, type Response } from 'express';

import { isChatPersonNotesFlagOn } from '@/modules/database/index.js';

import { canUseSession } from './access.js';
import { notificationRealtime } from './notification.realtime.js';
import { classifyPersonAddress, personNoteHint, type PersonAddressVerdict } from './person-notes.classifier.js';
import { createNote, isPersonNotesReady, listNotes, type NoteDto } from './person-notes.store.js';

export { isPersonNotesReady } from './person-notes.store.js';

export type PersonNotesRouterOptions = {
  /** authenticateToken at the composition root (tests inject their own user). */
  authenticate?: RequestHandler;
  /** 30/min per user on POST. */
  writeLimiter?: RequestHandler;
  /** Read budget on GET. */
  readLimiter?: RequestHandler;
};

type Broadcast = (sessionId: string, serialized: string) => void;
let broadcast: Broadcast = () => undefined;

/** Installs the session-mirror broadcaster; `null` restores the send-nothing default. */
export function configurePersonNoteBroadcast(next: Broadcast | null): void {
  broadcast = next ?? (() => undefined);
}

const MAX_BODY = 8000;
const MAX_PAGE = 200;
const DEFAULT_PAGE = 100;
const passThrough: RequestHandler = (_req, _res, next) => next();
const absent = (res: Response) => res.status(404).json({ error: 'Not found' });
const invalid = (res: Response) => res.status(400).json({ error: 'invalid_request' });
const validSessionId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9._:-]{1,200}$/.test(value);
const validClientMsgId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value);
const validBody = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '' && value.length <= MAX_BODY;
const userOf = (req: Request): number | undefined => {
  const id = (req as Request & { user?: { id?: unknown } }).user?.id;
  return Number.isInteger(id) ? id as number : undefined;
};

/** The caller and session when the feature is ready and the caller passes `mode`; else null (404). */
function gate(req: Request, mode: 'read' | 'write'): { userId: number; sessionId: string } | null {
  const userId = userOf(req);
  const sessionId = req.params.sessionId;
  if (!isPersonNotesReady() || userId === undefined || !validSessionId(sessionId)) return null;
  return canUseSession(sessionId, userId, mode) ? { userId, sessionId } : null;
}

/** After commit: count frames for each recipient and the note frame to every live mirror. */
function publish(note: NoteDto, notified: number[]): void {
  for (const userId of notified) notificationRealtime.publishCount(userId);
  try {
    broadcast(note.sessionId, JSON.stringify({ type: 'session.note.created', sessionId: note.sessionId, note }));
  } catch {
    /* clients refetch `after=<last id>` on reconnect or focus */
  }
}

function postNote(req: Request, res: Response) {
  const caller = gate(req, 'write');
  if (!caller) return absent(res);
  const { body, clientMsgId } = (req.body ?? {}) as { body?: unknown; clientMsgId?: unknown };
  if (!validBody(body) || !validClientMsgId(clientMsgId)) return invalid(res);
  const verdict = classifyPersonAddress(body, caller.userId, caller.sessionId);
  if (verdict.kind === 'prompt') return res.status(422).json({ error: 'not_a_note' });
  if (verdict.kind === 'refused') {
    return res.status(422).json({ error: verdict.code, names: verdict.names, message: personNoteHint(verdict.code, verdict.names) });
  }
  const result = createNote(caller.sessionId, caller.userId, body, clientMsgId, verdict.addressees.map(a => a.userId));
  if (result.kind === 'conflict') return invalid(res);
  if (result.kind === 'duplicate') return res.status(200).json({ note: result.note, notified: 0, duplicate: true });
  publish(result.note, result.notified);
  console.log('chat_note_created', {
    sessionId: caller.sessionId, noteId: result.note.id, mentioned: result.mentioned,
    notified: result.notified.length, suppressed: result.suppressed,
  });
  return res.status(201).json({ note: result.note, notified: result.notified.length });
}

/** A non-negative integer query value, `undefined` when absent, `null` when malformed. */
function intParam(value: unknown): number | undefined | null {
  if (value === undefined) return undefined;
  return typeof value === 'string' && /^\d{1,15}$/.test(value) ? Number(value) : null;
}

function getNotes(req: Request, res: Response) {
  const caller = gate(req, 'read');
  if (!caller) return absent(res);
  const after = intParam(req.query.after), before = intParam(req.query.before), limit = intParam(req.query.limit);
  if (after === null || before === null || limit === null || (limit !== undefined && (limit < 1 || limit > MAX_PAGE))) {
    return invalid(res);
  }
  return res.json(listNotes(caller.sessionId, { after, before, limit: limit ?? DEFAULT_PAGE }));
}

export type PromptNoteRefusal = { code: string; error: string; addressees?: string[]; names?: string[] };

/** The guard's answer for a classified address (null: an ordinary prompt). */
function refusalOf(verdict: PersonAddressVerdict): PromptNoteRefusal | null {
  if (verdict.kind === 'prompt') return null;
  if (!isPersonNotesReady()) return { code: 'notes_unavailable', error: personNoteHint('notes_unavailable') };
  if (verdict.kind === 'refused') {
    return { code: verdict.code, error: personNoteHint(verdict.code, verdict.names), names: verdict.names };
  }
  const addressees = verdict.addressees.map(a => a.username);
  return { code: 'addressed_to_person', error: personNoteHint('addressed_to_person', addressees), addressees };
}

/**
 * ADR-243 §4: the classifier port of the provider-turn guard and of scheduled
 * messages. While the flag is on, a person-addressed text is refused whatever
 * the table state (H1); any failure refuses as `notes_unavailable` (fail-closed).
 */
export function personNotePromptRefusal(input: {
  command: string; userId: number; sessionId: string | null;
}): PromptNoteRefusal | null {
  // §7: the owner's lever — off restores ADR-239 Slice 1 (the text reaches the model).
  if (!isChatPersonNotesFlagOn()) return null;
  try {
    return refusalOf(classifyPersonAddress(input.command, input.userId, input.sessionId));
  } catch {
    console.error('chat_note_classify_failed', { reason: 'database' });
    return { code: 'notes_unavailable', error: personNoteHint('notes_unavailable') };
  }
}

/** Router with the two notes routes. */
export function createPersonNotesRouter(options: PersonNotesRouterOptions = {}) {
  const router = Router();
  const auth = options.authenticate ?? passThrough;
  router.post('/api/sessions/:sessionId/notes', auth, options.writeLimiter ?? passThrough, (req, res) => {
    try { postNote(req, res); } catch (error) {
      console.error('chat_note_failed', { error: error instanceof Error ? error.name : 'unknown' });
      res.status(500).json({ error: 'internal_error' });
    }
  });
  router.get('/api/sessions/:sessionId/notes', auth, options.readLimiter ?? passThrough, (req, res) => {
    try { getNotes(req, res); } catch (error) {
      console.error('chat_note_list_failed', { error: error instanceof Error ? error.name : 'unknown' });
      res.status(500).json({ error: 'internal_error' });
    }
  });
  return router;
}
