/**
 * ADR-241 D4/D10 — the pre-flight of a hard delete, run BEFORE any irreversible
 * effect (transcript removal, OpenCode delete, DB transaction):
 *   readiness (503 DELETION_UNAVAILABLE) → typed confirmation (409
 *   DELETE_CONFIRM_MISMATCH) → busy (409 SESSION_BUSY).
 * Authorization stays with the callers (B-1647 mandate, project manage, recover =
 * platform owner) and runs first. Also: the delete preview and the one-time retention
 * run token of the Settings retention button (qa R2-M3).
 *
 * The phrase travels in the request body (`confirm`) or the header
 * `X-Nassaj-Delete-Confirm` (percent-encoded UTF-8), never in the URL.
 */
import { randomBytes } from 'node:crypto';
import path from 'node:path';

import type { Request } from 'express';

import {
  evaluateHardDeleteReadiness, getConnection, getHardDeleteReadiness, SessionPurgeBusyError,
} from '@/modules/database/index.js';
// eslint-disable-next-line boundaries/no-unknown -- B-1668: the confirm phrase uses the sidebar's display-title pipeline.
import { displaySessionTitle } from '@/services/session-title-text.js';
import { AppError } from '@/shared/utils.js';

import {
  bulkDeletePhrases, confirmPhraseMatches, projectConfirmPhrase, retentionRunPhrases, sessionConfirmPhrase,
} from '../../../../shared/delete-confirm-phrase.js';

import { findBusySessions } from './session-busy.js';

/** Owner decision Q3 (default): a hard delete always removes the transcript. */
export const HARD_DELETE_MAY_KEEP_TRANSCRIPT = false;
export const DELETE_CONFIRM_HEADER = 'x-nassaj-delete-confirm';
const RETENTION_PREFIX = 'retention:';
const RETENTION_RUN_TTL_MS = 10 * 60 * 1000;
const RETENTION_MAX_COUNT = 100_000;
const RETENTION_MAX_DAYS = 3650;
/** Live retention runs per user; issuing one more retires that user's oldest. */
const RETENTION_RUNS_PER_USER = 3;

export type DeleteConfirmation =
  | { kind: 'phrase'; value: string | null }
  | { kind: 'bulk'; value: string | null; count: number }
  | { kind: 'retention'; token: string };

type SessionLike = { session_id: string; custom_name: string | null; created_at?: string | null; updated_at?: string | null };
type ProjectLike = { project_id: string; project_path: string; custom_project_name?: string | null };

const mismatch = () => new AppError('The confirmation does not match. Nothing was deleted.', {
  code: 'DELETE_CONFIRM_MISMATCH', statusCode: 409,
});

/** The typed phrase from the body or the header; the URL is never read. */
export function readDeleteConfirm(req: Request): string | null {
  const body = (req.body as { confirm?: unknown } | undefined)?.confirm;
  if (typeof body === 'string') return body;
  const header = req.get(DELETE_CONFIRM_HEADER);
  if (typeof header !== 'string' || header.length === 0) return null;
  try { return decodeURIComponent(header); } catch { return null; }
}

/** The confirmation of a bulk request: a retention token or the fixed bulk phrase. */
export function readBulkConfirmation(req: Request, count: number): DeleteConfirmation {
  const value = readDeleteConfirm(req);
  if (value?.startsWith(RETENTION_PREFIX)) return { kind: 'retention', token: value.slice(RETENTION_PREFIX.length) };
  return { kind: 'bulk', value, count };
}

/** 400 when a hard delete would keep the transcript (H6, owner decision Q3). */
export function assertTranscriptRemoval(deletedFromDisk: boolean | undefined): void {
  if (deletedFromDisk === false && !HARD_DELETE_MAY_KEEP_TRANSCRIPT) {
    throw new AppError('A permanent delete always removes the conversation file.', {
      code: 'HARD_DELETE_REQUIRES_TRANSCRIPT', statusCode: 400,
    });
  }
}

/** 503 while an unclassified session column switched hard delete off (D8). */
export function assertHardDeleteReady(): void {
  if (!getHardDeleteReadiness().ready) {
    throw new AppError('Permanent delete is temporarily unavailable. Archive still works.', {
      code: 'DELETION_UNAVAILABLE', statusCode: 503,
    });
  }
}

/** The phrase that confirms deleting this session (D10). */
export function sessionDeletePhrase(session: SessionLike): string {
  return sessionConfirmPhrase(displaySessionTitle(session.custom_name), session.session_id);
}

/** The display name of a project, as the sidebar shows it. */
function projectDisplayName(project: ProjectLike): string {
  const custom = project.custom_project_name?.trim();
  return custom || path.basename(project.project_path) || project.project_path;
}

/** The phrase that confirms deleting this project (D10). */
export function projectDeletePhrase(project: ProjectLike): string {
  return projectConfirmPhrase(projectDisplayName(project), project.project_id);
}

/** 409 unless the project's phrase was typed. */
export function assertProjectDeleteConfirmed(project: ProjectLike, typed: string | null): void {
  if (!confirmPhraseMatches(typed, projectDeletePhrase(project))) throw mismatch();
}

/**
 * qa round 1: an error of the in-transaction fence becomes the same answer as the
 * pre-flight (409 SESSION_BUSY, 503 DELETION_UNAVAILABLE), never a 500. The row stays;
 * an external removal already done is reported by the caller's audit/response.
 */
export function mapDeleteTransactionError(error: unknown): unknown {
  if (error instanceof SessionPurgeBusyError) {
    return new AppError('This conversation started running during the delete. Stop it first, then delete again.', {
      code: 'SESSION_BUSY', statusCode: 409,
    });
  }
  if (error instanceof Error && error.message === 'DELETION_DEPENDENCY_UNCLASSIFIED') {
    evaluateHardDeleteReadiness();
    return new AppError('Permanent delete is temporarily unavailable. Archive still works.', {
      code: 'DELETION_UNAVAILABLE', statusCode: 503,
    });
  }
  return error;
}

/** Re-checks readiness and busy right before an irreversible effect (qa round 1). */
export function assertStillDeletable(sessionIds: readonly string[]): void {
  assertHardDeleteReady();
  assertSessionsIdle(sessionIds);
}

/** 409 when any id is running (stop first, then delete). */
export function assertSessionsIdle(sessionIds: readonly string[]): void {
  if (findBusySessions(sessionIds).length > 0) {
    throw new AppError('This conversation is still running. Stop it first, then delete.', {
      code: 'SESSION_BUSY', statusCode: 409,
    });
  }
}

/** 409 unless the confirmation fits this session (phrase, bulk phrase or retention token). */
export function assertSessionDeleteConfirmed(session: SessionLike, userId: number | null, confirmation: DeleteConfirmation): void {
  if (confirmation.kind === 'retention') {
    assertRetentionItemAllowed(confirmation.token, userId, session);
    return;
  }
  if (confirmation.kind === 'bulk') {
    const phrases = bulkDeletePhrases(confirmation.count);
    if (!confirmPhraseMatches(confirmation.value, phrases.en) && !confirmPhraseMatches(confirmation.value, phrases.ar)) throw mismatch();
    return;
  }
  if (!confirmPhraseMatches(confirmation.value, sessionDeletePhrase(session))) throw mismatch();
}

/** True when the bulk phrase fits N items (checked once before the first item). */
export function bulkConfirmationMatches(confirmation: DeleteConfirmation): boolean {
  if (confirmation.kind !== 'bulk') return true;
  const phrases = bulkDeletePhrases(confirmation.count);
  return confirmPhraseMatches(confirmation.value, phrases.en) || confirmPhraseMatches(confirmation.value, phrases.ar);
}

// ---------------------------------------------------------------- preview (D10, L4)

type PreviewCounts = { sessions: number; teamMessages: number; peerMessages: number; scheduled: number };

function countForSessions(where: string, param: string): PreviewCounts {
  const db = getConnection();
  const ids = `SELECT session_id FROM sessions WHERE ${where}`;
  const count = (sql: string, params: string[]): number => {
    try { return Number((db.prepare(sql).get(...params) as { n: number } | undefined)?.n ?? 0); } catch { return 0; }
  };
  return {
    sessions: count(`SELECT COUNT(*) AS n FROM sessions WHERE ${where}`, [param]),
    teamMessages: count(`SELECT COUNT(*) AS n FROM session_internal_messages WHERE session_id IN (${ids})`, [param]),
    peerMessages: count(`SELECT COUNT(*) AS n FROM peer_messages WHERE from_session_id IN (${ids}) OR to_session_id IN (${ids})`,
      [param, param]),
    scheduled: count(`SELECT COUNT(*) AS n FROM scheduled_messages WHERE session_id IN (${ids})`, [param]),
  };
}

/** What a session hard delete removes; counts from the DB only, no transcript read. */
export function buildSessionDeletePreview(session: SessionLike) {
  return { confirmPhrase: sessionDeletePhrase(session), counts: countForSessions('session_id = ?', session.session_id), filesKept: true };
}

/** What a project hard delete removes; counts from the DB only. */
export function buildProjectDeletePreview(project: ProjectLike) {
  return { confirmPhrase: projectDeletePhrase(project), counts: countForSessions('project_path = ?', project.project_path), filesKept: true };
}

// ---------------------------------------------------------------- retention run token (qa R2-M3)

type RetentionRun = { userId: number; count: number; olderThanDays: number; used: number; expiresAt: number };
const retentionRuns = new Map<string, RetentionRun>();

function invalidRun(code: string, message: string): AppError {
  return new AppError(message, { code, statusCode: 409 });
}

function readPositiveInt(value: unknown, max: number, name: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) {
    throw new AppError(`${name} must be an integer between 1 and ${max}.`, { code: 'INVALID_RETENTION_RUN', statusCode: 400 });
  }
  return value;
}

/**
 * Issues a one-time token for a Settings retention run after its single
 * confirmation (`delete N conversations older than D days`). Bound to the user,
 * N, D and a 10-minute expiry; each chunk then sends `{ confirm: 'retention:<token>' }`.
 */
export function issueRetentionRun(userId: number | null, body: unknown, nowMs = Date.now()) {
  if (userId === null) throw new AppError('Not found', { code: 'SESSION_NOT_FOUND', statusCode: 404 });
  const input = (body ?? {}) as { count?: unknown; olderThanDays?: unknown; confirm?: unknown };
  const count = readPositiveInt(input.count, RETENTION_MAX_COUNT, 'count');
  const olderThanDays = readPositiveInt(input.olderThanDays, RETENTION_MAX_DAYS, 'olderThanDays');
  const phrases = retentionRunPhrases(count, olderThanDays);
  const typed = typeof input.confirm === 'string' ? input.confirm : null;
  if (!confirmPhraseMatches(typed, phrases.en) && !confirmPhraseMatches(typed, phrases.ar)) throw mismatch();
  for (const [token, run] of retentionRuns) if (run.expiresAt <= nowMs) retentionRuns.delete(token);
  const mine = [...retentionRuns].filter(([, run]) => run.userId === userId).sort((a, b) => a[1].expiresAt - b[1].expiresAt);
  for (const [token] of mine.slice(0, Math.max(0, mine.length - RETENTION_RUNS_PER_USER + 1))) retentionRuns.delete(token);
  const runToken = randomBytes(24).toString('base64url');
  const expiresAt = nowMs + RETENTION_RUN_TTL_MS;
  retentionRuns.set(runToken, { userId, count, olderThanDays, used: 0, expiresAt });
  return { runToken, expiresAt: new Date(expiresAt).toISOString(), count, olderThanDays };
}

function lastActivityMs(session: SessionLike): number {
  const raw = session.updated_at || session.created_at || '';
  const iso = raw.includes('T') ? raw : `${raw.replace(' ', 'T')}Z`;
  return Date.parse(iso);
}

/** Checks one item of a run: same user, not expired, budget left, last activity older than D days. */
function assertRetentionItemAllowed(token: string, userId: number | null, session: SessionLike, nowMs = Date.now()): void {
  const run = retentionRuns.get(token);
  if (!run || run.expiresAt <= nowMs || run.userId !== userId) {
    throw invalidRun('RETENTION_RUN_INVALID', 'The retention run expired or is not yours. Nothing was deleted.');
  }
  if (run.used >= run.count) {
    retentionRuns.delete(token);
    throw invalidRun('RETENTION_RUN_EXHAUSTED', 'The retention run already deleted its confirmed number of conversations.');
  }
  const activity = lastActivityMs(session);
  if (!Number.isFinite(activity) || activity > nowMs - run.olderThanDays * 86_400_000) {
    throw invalidRun('RETENTION_NOT_OLD_ENOUGH', 'This conversation is newer than the confirmed retention age.');
  }
}

/**
 * Spends one item of a run, only after its delete committed (qa round 1): a refused
 * or failed item leaves the budget intact. Chunks are sequential, so check-then-spend
 * cannot exceed N.
 */
export function recordRetentionItemDeleted(token: string): void {
  const run = retentionRuns.get(token);
  if (run) run.used += 1;
}
