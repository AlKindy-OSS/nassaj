/**
 * Attachment inbox confinement (B-1374).
 *
 * The upload endpoint (POST /api/projects/:projectId/upload-attachments) stores every
 * agent attachment under `<project>/.nassaj-uploads/inbox` and hands the client a
 * cwd-relative path. A provider that reads attachment files itself (opencode's
 * `run --file`) must only ever be given a path that really lives in that inbox:
 * a client-supplied absolute path or `..` climb would otherwise let a member attach
 * any file the server can read.
 */

import fs from 'node:fs';
import path from 'node:path';

/** The inbox location relative to the project root, as written by the upload endpoint. */
export const ATTACHMENT_INBOX_SEGMENTS = Object.freeze(['.nassaj-uploads', 'inbox']);

/**
 * @param {string} child absolute real path
 * @param {string} parent absolute real path
 * @returns {boolean} true when `child` is strictly inside `parent`
 */
function isStrictlyInside(child, parent) {
  return child.startsWith(parent + path.sep);
}

/** @param {unknown} ref @returns {ref is string} a non-empty string without NUL */
function isUsableRef(ref) {
  return typeof ref === 'string' && ref.trim() !== '' && !ref.includes('\0');
}

/**
 * Opens a project's attachment inbox for confinement checks: the project root and
 * the inbox are realpath-resolved once, and the inbox must lie inside the root
 * (mirroring the upload endpoint's own guard). Null when either is missing or the
 * inbox escapes the project (e.g. a symlinked `.nassaj-uploads`).
 *
 * @param {unknown} projectRoot the run's working directory (the project root)
 * @returns {{ rootAbs: string, realRoot: string, realInbox: string } | null}
 */
export function openAttachmentInbox(projectRoot) {
  if (typeof projectRoot !== 'string' || projectRoot.trim() === '') {
    return null;
  }
  try {
    const rootAbs = path.resolve(projectRoot);
    const realRoot = fs.realpathSync(rootAbs);
    const realInbox = fs.realpathSync(path.join(rootAbs, ...ATTACHMENT_INBOX_SEGMENTS));
    return isStrictlyInside(realInbox, realRoot) ? { rootAbs, realRoot, realInbox } : null;
  } catch {
    return null;
  }
}

/**
 * Resolves one attachment reference against an opened inbox to the REAL path of a
 * regular file inside it, or null. The candidate goes through realpath, so a
 * symlink leading out of the inbox is judged by where it really leads.
 *
 * @param {{ rootAbs: string, realInbox: string }} inbox from openAttachmentInbox
 * @param {unknown} ref the attachment path (root-relative or absolute)
 * @returns {string|null}
 */
export function resolveInOpenInbox(inbox, ref) {
  if (!isUsableRef(ref)) {
    return null;
  }
  try {
    const candidate = path.isAbsolute(ref) ? path.resolve(ref) : path.resolve(inbox.rootAbs, ref);
    const realCandidate = fs.realpathSync(candidate);
    if (!isStrictlyInside(realCandidate, inbox.realInbox) || !fs.statSync(realCandidate).isFile()) {
      return null;
    }
    return realCandidate;
  } catch {
    return null;
  }
}

/**
 * Resolves a client-supplied attachment reference to the REAL path of a regular file
 * inside the project's attachment inbox, or null when it is not one. Missing files,
 * directories, unreadable chains and anything outside the inbox are refused.
 *
 * @param {string} projectRoot the run's working directory (the project root)
 * @param {unknown} ref the attachment path from the request (cwd-relative or absolute)
 * @returns {string|null} absolute real path safe to hand to the provider, or null
 */
export function resolveInboxAttachment(projectRoot, ref) {
  if (!isUsableRef(ref)) {
    return null;
  }
  const inbox = openAttachmentInbox(projectRoot);
  return inbox ? resolveInOpenInbox(inbox, ref) : null;
}

/**
 * The path note a prompt's non-image files reach the model with (normal prompts
 * and steers share it; the share-link reader parses its header).
 *
 * @param {string[]} paths absolute paths, in attachment order
 * @returns {string} the note, or '' when there are no paths
 */
export function buildAttachmentFilesNote(paths) {
  if (!Array.isArray(paths) || paths.length === 0) return '';
  return `\n\n[Files provided at the following paths:]\n${paths.map((p, i) => `${i + 1}. ${p}`).join('\n')}`;
}
