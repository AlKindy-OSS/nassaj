/**
 * Text body of a file opened by openReadableProjectFile, for the JSON
 * file-read route (B-1644).
 *
 * The guard reads and inspects files up to MAX_INSPECTED_FILE_BYTES whole and
 * hands back those exact bytes, and refuses anything that is not a regular file.
 * A larger file is refused here without reading it, so one request can never
 * buffer an arbitrarily large file into memory.
 * Raw bytes of large files stay available through the streaming
 * /files/content route.
 */
import { MAX_INSPECTED_FILE_BYTES } from './path-guard.js';

export const FILE_TOO_LARGE_CODE = 'file_too_large';
export const NOT_A_REGULAR_FILE_CODE = 'not_a_regular_file';

/** 400 for a guard NOT_A_REGULAR_FILE refusal (directory, FIFO, socket, device). */
export function sendNotARegularFile(res) {
  return res.status(400).json({ error: 'Only regular files can be opened', code: NOT_A_REGULAR_FILE_CODE });
}

/**
 * @param {{ content: Buffer | null }} guard A valid result of openReadableProjectFile
 *   (always a regular file); the caller still owns and closes its `handle`.
 * @returns {Promise<{ content: string } | { refusal: { status: number, body: object } }>}
 */
export async function guardedFileText(guard) {
  if (guard.content) return { content: guard.content.toString('utf8') };
  return {
    refusal: {
      status: 413,
      body: {
        error: 'This file is too large to open in the editor',
        code: FILE_TOO_LARGE_CODE,
        maxBytes: MAX_INSPECTED_FILE_BYTES,
      },
    },
  };
}
