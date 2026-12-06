import type { TFunction } from 'i18next';

import { api } from '../../../utils/api';
import { alertDialog, typedConfirmDialog } from '../../../shared/dialogs/dialogService';
import { hardDeleteErrorMessage, phraseForLanguage, readDeletePreview } from '../../../shared/dialogs/hardDelete';
import { bulkDeletePhrases } from '../../../../shared/delete-confirm-phrase';

/**
 * B-1880 / ADR-241 D10 — the sidebar's typed confirmation for every hard
 * delete. Each `ask*` resolves the phrase(s) to send, or null when the user
 * cancelled or the preview was refused (that refusal is already explained).
 */

/** B-1647: server refusal of a permanent delete by a non-creator/non-owner/non-admin. */
export const SESSION_DELETE_FORBIDDEN = 'session_delete_forbidden';
export const SESSION_DELETE_FORBIDDEN_KEY = 'chat:sessionDelete.forbidden';
export const SESSION_DELETE_FORBIDDEN_FALLBACK =
  "Only the conversation's creator, the project owner, or an admin can delete it permanently. "
  + 'You can archive it instead.';

/** Common-namespace text with an English fallback. */
function common(t: TFunction, key: string, fallback: string, options: Record<string, unknown> = {}): string {
  return t(`hardDelete.${key}`, { ns: 'common', defaultValue: fallback, ...options }) as string;
}

/** The message for a refused delete or preview; `fallback` when the code is not a known one. */
export function deleteFailureMessage(t: TFunction, code: string | null, fallback: string): string {
  if (code === SESSION_DELETE_FORBIDDEN) return t(SESSION_DELETE_FORBIDDEN_KEY, SESSION_DELETE_FORBIDDEN_FALLBACK) as string;
  return hardDeleteErrorMessage(t, code) ?? fallback;
}

async function askFromPreview(
  t: TFunction,
  request: Promise<Response>,
  copy: (phrase: string) => { title: string; message: string },
  fallback: string,
): Promise<string | null> {
  const result = await readDeletePreview(await request);
  if ('error' in result) {
    void alertDialog(deleteFailureMessage(t, result.error.code, result.error.message ?? fallback));
    return null;
  }
  const { confirmPhrase, counts } = result.preview;
  return typedConfirmDialog({
    ...copy(confirmPhrase),
    phrase: confirmPhrase,
    counts,
    confirmLabel: common(t, 'confirm', 'Delete permanently'),
  });
}

/** One session: type its name (or short id). */
export function askSessionDelete(t: TFunction, sessionId: string, fallback: string): Promise<string | null> {
  return askFromPreview(t, api.getSessionDeletePreview(sessionId), (name) => ({
    title: common(t, 'sessionTitle', 'Delete this conversation permanently?'),
    message: common(t, 'sessionMessage',
      'The conversation “{{name}}” and everything recorded with it will be deleted for good. This cannot be undone.',
      { name, interpolation: { escapeValue: false } }),
  }), fallback);
}

/** One project: type its name (or the first 8 characters of its id). */
export function askProjectDelete(t: TFunction, projectId: string, fallback: string): Promise<string | null> {
  return askFromPreview(t, api.getProjectDeletePreview(projectId), (name) => ({
    title: common(t, 'projectTitle', 'Delete this project permanently?'),
    message: common(t, 'projectMessage',
      'The project “{{name}}” and all of its conversations will be deleted for good. This cannot be undone.',
      { name, interpolation: { escapeValue: false } }),
  }), fallback);
}

/** Bulk sessions: the fixed count phrase in the UI language. */
export function askBulkSessionsDelete(t: TFunction, count: number, language: string | undefined): Promise<string | null> {
  return typedConfirmDialog({
    title: common(t, 'bulkTitle', 'Delete {{count}} conversations permanently?', { count }),
    message: common(t, 'bulkMessage',
      'The selected conversations and everything recorded with them will be deleted for good. This cannot be undone.'),
    phrase: phraseForLanguage(bulkDeletePhrases(count), language),
    counts: { sessions: count, teamMessages: 0, peerMessages: 0, scheduled: 0 },
    confirmLabel: common(t, 'confirm', 'Delete permanently'),
  });
}

/** Bulk projects: each project's own name, one dialog per project; any cancel cancels all. */
export async function askBulkProjectsDelete(
  t: TFunction,
  projectIds: readonly string[],
  fallback: string,
): Promise<Record<string, string> | null> {
  const confirms: Record<string, string> = {};
  for (const projectId of projectIds) {
    const typed = await askProjectDelete(t, projectId, fallback);
    if (typed === null) return null;
    confirms[projectId] = typed;
  }
  return confirms;
}
