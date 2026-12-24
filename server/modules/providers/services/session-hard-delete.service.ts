/**
 * ADR-241 D4/D10 — the pre-flight of a hard delete, run BEFORE any irreversible
 * effect (transcript removal, OpenCode delete, DB transaction):
 *   readiness (503 DELETION_UNAVAILABLE) → typed confirmation (409
 *   DELETE_CONFIRM_MISMATCH) → busy (409 SESSION_BUSY).
 * Authorization stays with the callers (B-1647 mandate, project manage, recover =
 * platform owner) and runs first. Also: the delete preview. Policy deletes (ADR-259)
 * have no typed phrase per item: the owner's phrase arms the sweep once
 * (retention-sweep.service.ts); the retention-run token is gone (ADR-259 D9).
 *
 * The phrase travels in the request body (`confirm`) or the header
 * `X-Nassaj-Delete-Confirm` (percent-encoded UTF-8), never in the URL.
 */
import path from 'node:path';

import type { Request } from 'express';

import {
  evaluateHardDeleteReadiness, getConnection, getHardDeleteReadiness, SessionPurgeBusyError,
} from '@/modules/database/index.js';
// eslint-disable-next-line boundaries/no-unknown -- B-1668: the confirm phrase uses the sidebar's display-title pipeline.
import { displaySessionTitle } from '@/services/session-title-text.js';
import { AppError } from '@/shared/utils.js';

import {
  bulkDeletePhrases, confirmPhraseMatches, projectConfirmPhrase, sessionConfirmPhrase,
} from '../../../../shared/delete-confirm-phrase.js';

import { platformSupports } from '../../../platform/capabilities.js';

import { findBusySessions } from './session-busy.js';

/** Owner decision Q3 (default): a hard delete always removes the transcript. */
export const HARD_DELETE_MAY_KEEP_TRANSCRIPT = false;
export const DELETE_CONFIRM_HEADER = 'x-nassaj-delete-confirm';

export type DeleteConfirmation =
  | { kind: 'phrase'; value: string | null }
  | { kind: 'bulk'; value: string | null; count: number };

type SessionLike = { session_id: string; jsonl_path?: string | null; custom_name: string | null; created_at?: string | null; updated_at?: string | null };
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

/** The confirmation of a bulk request: the fixed bulk phrase for N items. */
export function readBulkConfirmation(req: Request, count: number): DeleteConfirmation {
  return { kind: 'bulk', value: readDeleteConfirm(req), count };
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

/**
 * ADR-276 D3: 409 where the platform cannot prove which transcript file it removes. Raised by
 * the preview too, so the person learns it before typing the phrase.
 */
export function assertTranscriptRemovalSupported(sessions: readonly { jsonl_path?: string | null }[]): void {
  if (platformSupports('pinned-file-read') || !sessions.some((session) => session.jsonl_path?.trim())) return;
  throw new AppError('Permanent delete is not available on Windows yet. Nothing was deleted; archive still works.', {
    code: 'DELETION_UNSUPPORTED', statusCode: 409,
  });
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

/** 409 unless the confirmation fits this session (phrase or bulk phrase). */
export function assertSessionDeleteConfirmed(session: SessionLike, confirmation: DeleteConfirmation): void {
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
  assertTranscriptRemovalSupported([session]);
  return { confirmPhrase: sessionDeletePhrase(session), counts: countForSessions('session_id = ?', session.session_id), filesKept: true };
}

function transcriptsOfProject(projectPath: string): { jsonl_path: string | null }[] {
  return getConnection().prepare('SELECT jsonl_path FROM sessions WHERE project_path = ?').all(projectPath) as { jsonl_path: string | null }[];
}

/** What a project hard delete removes; counts from the DB only. */
export function buildProjectDeletePreview(project: ProjectLike) {
  assertTranscriptRemovalSupported(transcriptsOfProject(project.project_path));
  return { confirmPhrase: projectDeletePhrase(project), counts: countForSessions('project_path = ?', project.project_path), filesKept: true };
}
