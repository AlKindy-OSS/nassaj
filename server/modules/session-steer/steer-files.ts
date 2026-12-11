/**
 * Steer file attachments: turns the client's `{ name }` refs into the model-facing
 * path note and the display refs, trusting nothing the client sent but the name.
 */

import fs from 'node:fs';
import path from 'node:path';

import { isSteerFileName, STEER_FILES_MAX } from '../../../shared/session-steer.contract.js';
import type { SteerFileRef } from '../../../shared/session-steer.contract.js';
/* eslint-disable boundaries/no-unknown -- steer files reuse the upload endpoint's inbox confinement. */
import {
  ATTACHMENT_INBOX_SEGMENTS, buildAttachmentFilesNote, openAttachmentInbox, resolveInOpenInbox,
} from '../../utils/attachment-inbox.js';
/* eslint-enable boundaries/no-unknown */

export type SteerFilesResolved = { note: string; files: SteerFileRef[] };

/**
 * Resolves every ref by NAME inside `<projectRoot>/.nassaj-uploads/inbox`. The
 * name must be a bare upload name (no separator, no climb); the root and the
 * inbox are realpath-resolved once per call and each file once (B-1931), so a
 * symlink leading out and another project's file never resolve. Any bad ref, a count outside
 * 1..STEER_FILES_MAX, or a file above `maxBytes` refuses the whole list (null).
 * A repeated name is attached once.
 */
export function resolveSteerFiles(projectRoot: string | null, refs: unknown[], maxBytes: number): SteerFilesResolved | null {
  if (!projectRoot || !Array.isArray(refs) || refs.length === 0 || refs.length > STEER_FILES_MAX) return null;
  const inbox = openAttachmentInbox(projectRoot);
  if (!inbox) return null;
  const paths: string[] = [];
  const files: SteerFileRef[] = [];
  for (const ref of refs) {
    const name = ref && typeof ref === 'object' ? (ref as Record<string, unknown>).name : undefined;
    if (!isSteerFileName(name)) return null;
    if (files.some(file => file.name === name)) continue;
    const real = resolveInOpenInbox(inbox, path.join(...ATTACHMENT_INBOX_SEGMENTS, name));
    if (!real) return null;
    const size = fs.statSync(real, { throwIfNoEntry: false })?.size;
    if (size === undefined || size > maxBytes) return null;
    paths.push(real);
    files.push({ name, size });
  }
  return { note: buildAttachmentFilesNote(paths), files };
}
