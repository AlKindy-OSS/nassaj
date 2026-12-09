/**
 * ADR-249 §2–5: resolves the session excerpts a sender kept in the composer
 * preview. Authorization runs under the sender (never the session launcher):
 * the source must be readable by the sender AND recorded at exactly the
 * registered project path that owns the requesting session (M1).
 */
import type { SessionExcerptAuditInput } from '@/modules/database/index.js';
import type { SessionExcerptRef } from '@/shared/types.js';

import { EXCERPT_MAX_SOURCES } from '../../../shared/session-excerpt.contract.js';

import { detectSessionTokens, normalizeSessionId } from './session-excerpt.detect.js';
import {
  EXCERPT_MESSAGE_TOKEN_CAP, EXCERPT_SOURCE_TOKEN_CAP, selectExcerpt, textTurns,
} from './session-excerpt.text.js';

export type ExcerptSession = {
  session_id: string; provider: string; project_path: string | null; custom_name?: string | null;
};
export type OwningProject = { project_id: string; project_path: string };

/** Injected collaborators; production wiring lives in session-excerpt.ports.ts. */
export type SessionExcerptPorts = {
  getSession(sessionId: string): ExcerptSession | null;
  canRead(sessionId: string, projectPath: string | null, userId: number): boolean;
  /** May throw (e.g. ProjectOwnershipAmbiguousError); any throw is a refusal. */
  owningProject(rawPath: string): OwningProject | null;
  maskingEnabled(): boolean;
  readHistory(sessionId: string, userId: number, options: { displayMask: true }): Promise<{ messages: readonly unknown[] }>;
  audit(row: SessionExcerptAuditInput): void;
};

export type ExcerptRefusalCode =
  | 'excerpt_not_same_project' | 'excerpt_masking_disabled' | 'excerpt_too_large'
  | 'excerpt_unavailable' | 'excerpt_access_revoked';

export type ExcerptResolution =
  | { kind: 'none' }
  | { kind: 'refused'; code: ExcerptRefusalCode }
  | { kind: 'attached'; wrappers: string[]; refs: SessionExcerptRef[]; tokens: number };

export type ExcerptPreviewItem = {
  sourceSessionId: string; title: string; provider: string; tokens: number; turns: number; omitted: number;
  status: 'will_attach' | 'too_large' | 'refused'; code?: ExcerptRefusalCode;
};

/** Bounds the preview's per-id lookups (detection itself allows more tokens). */
const PREVIEW_MAX_CANDIDATES = 16;

type Scope = {
  requesterSessionId: string | null; requesterProjectPath: string; senderUserId: number; clientMsgId?: string | null;
};
type SourceVerdict =
  | { status: 'dropped' }
  | { status: 'refused'; code: ExcerptRefusalCode }
  | { status: 'ok'; session: ExcerptSession; title: string };
type SourceRead = { status: 'dropped' } | { status: 'failed' } | { status: 'read'; messages: readonly unknown[] };

const isNotFound = (error: unknown): boolean => (error as { code?: unknown } | null)?.code === 'SESSION_NOT_FOUND';

/** Title shown in the wrapper and the card; never written to the audit. */
const titleOf = (session: ExcerptSession): string => (session.custom_name ?? '').trim() || session.session_id;

/**
 * M1: true only when `sourcePath` is literally the path of the registered
 * project that owns `requesterPath`, and that path owns itself (no nested,
 * symlinked or ambiguous registration). Any ownership error is false.
 */
export function isSameProject(ports: Pick<SessionExcerptPorts, 'owningProject'>, requesterPath: string,
  sourcePath: string | null): boolean {
  if (!requesterPath || !sourcePath) return false;
  try {
    const owner = ports.owningProject(requesterPath);
    if (!owner || owner.project_path !== sourcePath) return false;
    return ports.owningProject(sourcePath)?.project_id === owner.project_id;
  } catch {
    return false;
  }
}

/** Creates the resolver over `ports`. */
export function createSessionExcerptCore(ports: SessionExcerptPorts) {
  /** Rules 2–4 for one source id. Unknown or unreadable ids are dropped silently (no existence oracle). */
  function authorizeSource(sourceId: string, scope: Scope): SourceVerdict {
    const session = ports.getSession(sourceId);
    if (!session || !ports.canRead(sourceId, session.project_path, scope.senderUserId)) return { status: 'dropped' };
    if (!isSameProject(ports, scope.requesterProjectPath, session.project_path)) {
      return { status: 'refused', code: 'excerpt_not_same_project' };
    }
    return { status: 'ok', session, title: titleOf(session) };
  }

  async function readSource(sourceId: string, senderUserId: number): Promise<SourceRead> {
    try {
      const history = await ports.readHistory(sourceId, senderUserId, { displayMask: true });
      return { status: 'read', messages: Array.isArray(history?.messages) ? history.messages : [] };
    } catch (error) {
      return isNotFound(error) ? { status: 'dropped' } : { status: 'failed' };
    }
  }

  function audit(scope: Scope, sourceSessionId: string, outcome: string, counts?: { turns: number; omitted: number; tokens: number }) {
    try {
      ports.audit({
        requesterSessionId: scope.requesterSessionId, sourceSessionId, senderUserId: scope.senderUserId,
        clientMsgId: scope.clientMsgId ?? null, turnsIncluded: counts?.turns ?? 0, turnsOmitted: counts?.omitted ?? 0,
        tokenEstimate: counts?.tokens ?? 0, outcome,
      });
    } catch (error) {
      console.error('session_excerpt_audit_failed', { error: error instanceof Error ? error.name : 'unknown' });
      throw error;
    }
  }

  /** The kept ids that the server also re-detects in the typed text, in text order. */
  function candidates(command: string, include: readonly string[], requesterSessionId: string | null): string[] {
    const kept = new Set(include.map(normalizeSessionId));
    return detectSessionTokens(command, requesterSessionId).map(token => token.id).filter(id => kept.has(id));
  }

  /** ADR-249 §1–5 for one send: wrappers for every kept source, or the first refusal. */
  async function resolve(input: Scope & { command: string; include: readonly string[] }): Promise<ExcerptResolution> {
    const ids = candidates(input.command, input.include, input.requesterSessionId);
    if (ids.length === 0) return { kind: 'none' };
    const refuse = (id: string, code: ExcerptRefusalCode): ExcerptResolution => {
      audit(input, id, code);
      return { kind: 'refused', code };
    };
    if (ids.length > EXCERPT_MAX_SOURCES) return refuse(ids[0], 'excerpt_too_large');
    if (!ports.maskingEnabled()) return refuse(ids[0], 'excerpt_masking_disabled');
    const wrappers: string[] = [];
    const refs: SessionExcerptRef[] = [];
    const attached: Array<{ id: string; turns: number; omitted: number; tokens: number }> = [];
    let used = 0;
    for (const id of ids) {
      const verdict = authorizeSource(id, input);
      if (verdict.status === 'refused') return refuse(id, verdict.code);
      const read = verdict.status === 'ok' ? await readSource(id, input.senderUserId) : verdict;
      if (read.status === 'dropped') { audit(input, id, 'dropped'); continue; }
      if (read.status === 'failed' || verdict.status !== 'ok') return refuse(id, 'excerpt_unavailable');
      const budget = Math.min(EXCERPT_SOURCE_TOKEN_CAP, EXCERPT_MESSAGE_TOKEN_CAP - used);
      const selection = selectExcerpt(verdict.title, id, textTurns(read.messages), budget);
      if (!selection) return refuse(id, 'excerpt_too_large');
      used += selection.tokens;
      wrappers.push(selection.wrapper);
      refs.push({ sourceSessionId: id, title: verdict.title, turns: selection.turns, omitted: selection.omitted });
      attached.push({ id, turns: selection.turns, omitted: selection.omitted, tokens: selection.tokens });
    }
    // 'resolved', not 'attached': the context guard and the ingress claim still follow.
    for (const row of attached) audit(input, row.id, 'resolved', row);
    return wrappers.length === 0 ? { kind: 'none' } : { kind: 'attached', wrappers, refs, tokens: used };
  }

  /**
   * M3 retry of a `not_started` row: re-checks rules 2–4 for the stored sources
   * without reading or re-expanding them. Null when every source still passes.
   */
  function recheck(input: Scope & { refs: readonly SessionExcerptRef[] }): ExcerptRefusalCode | null {
    if (input.refs.length === 0) return null;
    if (!ports.maskingEnabled()) return 'excerpt_masking_disabled';
    for (const ref of input.refs) {
      const verdict = authorizeSource(ref.sourceSessionId, input);
      const code = verdict.status === 'ok' ? null
        : verdict.status === 'refused' ? verdict.code : 'excerpt_access_revoked';
      if (code) {
        audit(input, ref.sourceSessionId, code);
        return code;
      }
    }
    return null;
  }

  /**
   * Read-only preview for the composer (no claim, no audit); unknown and
   * unreadable ids are omitted. History is read only while fewer than the cap
   * are kept; later sources show as too_large without a read.
   */
  async function preview(input: Scope & { command: string }): Promise<ExcerptPreviewItem[]> {
    const ids = detectSessionTokens(input.command, input.requesterSessionId)
      .slice(0, PREVIEW_MAX_CANDIDATES).map(token => token.id);
    const items: ExcerptPreviewItem[] = [];
    const masking = ports.maskingEnabled();
    let used = 0;
    let kept = 0;
    for (const id of ids) {
      const verdict = authorizeSource(id, input);
      if (verdict.status === 'dropped') continue;
      const base = { sourceSessionId: id, tokens: 0, turns: 0, omitted: 0 };
      if (verdict.status === 'refused') {
        items.push({ ...base, title: '', provider: '', status: 'refused', code: verdict.code });
        continue;
      }
      const named = { ...base, title: verdict.title, provider: verdict.session.provider };
      if (!masking) { items.push({ ...named, status: 'refused', code: 'excerpt_masking_disabled' }); continue; }
      const tooLarge = { ...named, status: 'too_large' as const, code: 'excerpt_too_large' as const };
      if (kept >= EXCERPT_MAX_SOURCES) { items.push(tooLarge); continue; }
      const read = await readSource(id, input.senderUserId);
      if (read.status === 'dropped') continue;
      if (read.status === 'failed') { items.push({ ...named, status: 'refused', code: 'excerpt_unavailable' }); continue; }
      const budget = Math.min(EXCERPT_SOURCE_TOKEN_CAP, EXCERPT_MESSAGE_TOKEN_CAP - used);
      const selection = selectExcerpt(verdict.title, id, textTurns(read.messages), budget);
      if (!selection) { items.push(tooLarge); continue; }
      kept += 1;
      used += selection.tokens;
      items.push({ ...named, tokens: selection.tokens, turns: selection.turns, omitted: selection.omitted, status: 'will_attach' });
    }
    return items;
  }

  return { resolve, recheck, preview };
}

export type SessionExcerptCore = ReturnType<typeof createSessionExcerptCore>;
