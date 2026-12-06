/**
 * Client side of the secrets-file confirmation contract (B-1593).
 *
 * The server serves a project's own `.env*` or SQLite file only when the
 * request carries an explicit confirmation flag; otherwise it answers 428 with
 * SECRET_FILE_CONFIRMATION_CODE. `requestWithSecretConfirmation` sends the
 * request, and on that answer asks the user ("this is a secrets file, open
 * it?") and retries once with the flag. The running service's own secrets are
 * refused with 403 whatever the client sends.
 *
 * B-1825: only a platform owner/admin may open a project secrets file. Anyone
 * else gets 403 with SECRET_FILE_ADMIN_ONLY_CODE (no confirmation is offered);
 * the request then resolves to SECRET_FILE_ADMIN_ONLY.
 */
import i18n from 'i18next';

import { alertDialog, confirmDialog } from '../shared/dialogs/dialogService';

/** Error code of the 428 answer that asks for confirmation. */
export const SECRET_FILE_CONFIRMATION_CODE = 'secret_file_confirmation_required';

/** Error code of the 403 answer: only an administrator may open this file (B-1825). */
export const SECRET_FILE_ADMIN_ONLY_CODE = 'secret_file_admin_only';

/** Outcome when the user declined to open a secrets file. */
export const SECRET_FILE_DECLINED = 'declined' as const;

/** Outcome when the server refused the secrets file to this (non-admin) user. */
export const SECRET_FILE_ADMIN_ONLY = 'admin_only' as const;

/** A request that did not reach the file: declined by the user or admin-only. */
export type SecretFileRefusal = typeof SECRET_FILE_DECLINED | typeof SECRET_FILE_ADMIN_ONLY;

/** True when `response` has `status` and a JSON body whose code is `code`. */
async function hasErrorCode(response: Response, status: number, code: string): Promise<boolean> {
  if (response.status !== status) return false;
  try {
    const body = await response.clone().json();
    return body?.code === code;
  } catch {
    return false;
  }
}

/** True when `response` is the server asking to confirm a secrets file. */
export async function isSecretConfirmationRequired(response: Response): Promise<boolean> {
  return hasErrorCode(response, 428, SECRET_FILE_CONFIRMATION_CODE);
}

/** True when `response` is the server refusing a secrets file to a non-admin (B-1825). */
export async function isSecretAdminOnly(response: Response): Promise<boolean> {
  return hasErrorCode(response, 403, SECRET_FILE_ADMIN_ONLY_CODE);
}

/** Tells the user that only an administrator can open `fileName` (B-1825). */
export function notifySecretFileAdminOnly(fileName: string): Promise<void> {
  return alertDialog({
    title: i18n.t('secretFile.title'),
    message: i18n.t('secretFile.adminOnly', { fileName }),
  });
}

/**
 * Default prompt: the app's themed confirm dialog (T-2039) with the localized
 * question, danger tone so Cancel holds the initial focus. Uses the global
 * i18next instance that src/i18n/config.js initialises at startup.
 */
export function confirmOpenSecretFile(fileName: string): Promise<boolean> {
  return confirmDialog({
    title: i18n.t('secretFile.title'),
    message: i18n.t('secretFile.confirm', { fileName }),
    tone: 'danger',
  });
}

/**
 * Sends `request(confirmSecret)`. When the server asks for confirmation and
 * `alreadyConfirmed` is false, asks via `confirm` and retries once with the
 * flag. Resolves to the final response, SECRET_FILE_DECLINED when the user
 * said no (nothing was read or written), or SECRET_FILE_ADMIN_ONLY when the
 * server keeps the file for administrators (the user is never asked then).
 */
export async function requestWithSecretConfirmation(
  request: (confirmSecret: boolean) => Promise<Response>,
  {
    fileName,
    alreadyConfirmed = false,
    confirm = confirmOpenSecretFile,
  }: { fileName: string; alreadyConfirmed?: boolean; confirm?: (fileName: string) => Promise<boolean> },
): Promise<Response | SecretFileRefusal> {
  const first = await request(alreadyConfirmed);
  if (await isSecretAdminOnly(first)) return SECRET_FILE_ADMIN_ONLY;
  if (alreadyConfirmed || !(await isSecretConfirmationRequired(first))) return first;
  if (!(await confirm(fileName))) return SECRET_FILE_DECLINED;
  const retried = await request(true);
  return (await isSecretAdminOnly(retried)) ? SECRET_FILE_ADMIN_ONLY : retried;
}
