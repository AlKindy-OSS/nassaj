/**
 * persisted-output (T-1801 M4, S0 C-1j): reads the full output Claude Code persisted when it
 * capped the hook input at 30,000 characters, but only when it is safe to:
 *  - the path is absolute and its directory is exactly `<dirname(transcript)>/<session>/tool-results`
 *    after resolving links (Claude's own layout, measured on 2.1.325);
 *  - the file itself is a regular file, not a link (O_NOFOLLOW), and at most `maxBytes`; it is opened
 *    with O_NONBLOCK so a FIFO planted there cannot block the hook (fstat then rejects it).
 * Anything else throws; the engine then withholds (`truncated` or `oversize`).
 */
import fs from 'node:fs';
import path from 'node:path';

const SESSION_ID = /^[A-Za-z0-9-]{1,128}$/;

function fail(code) {
  throw Object.assign(new Error(code), { code });
}

/** The tool-results dir of the hook's session, resolved, or a thrown `truncated`. */
function toolResultsDir(payload) {
  const transcript = payload?.transcript_path;
  const session = payload?.session_id;
  if (typeof transcript !== 'string' || !path.isAbsolute(transcript) || !SESSION_ID.test(String(session))) fail('truncated');
  return fs.realpathSync(path.join(path.dirname(transcript), session, 'tool-results'));
}

/**
 * The full persisted output as UTF-8 text.
 * @param {{path: string}} persisted from persistedOutputOf
 * @param {object} payload the hook payload (transcript_path, session_id)
 * @param {number} maxBytes
 * @returns {string}
 */
export function readPersistedOutput(persisted, payload, maxBytes) {
  const file = persisted?.path;
  if (typeof file !== 'string' || !path.isAbsolute(file)) fail('truncated');
  const expected = toolResultsDir(payload);
  if (fs.realpathSync(path.dirname(file)) !== expected) fail('truncated');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) fail('truncated');
    if (stat.size > maxBytes) fail('oversize');
    const buffer = Buffer.alloc(stat.size);
    let read = 0;
    while (read < stat.size) {
      const n = fs.readSync(fd, buffer, read, stat.size - read, read);
      if (n === 0) break;
      read += n;
    }
    return buffer.subarray(0, read).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}
