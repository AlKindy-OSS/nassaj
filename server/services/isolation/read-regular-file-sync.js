/**
 * read-regular-file-sync (T-2128 qa round 1, HIGH 1): a synchronous read that cannot stall
 * the server's event loop. The file is opened with O_NOFOLLOW | O_NONBLOCK, so a FIFO (or a
 * device) planted under the expected name returns at once; the open descriptor must then be a
 * regular file no larger than the cap, and only then is it read. A file that grows past the cap
 * while being read is refused too.
 *
 * Errors keep a `code`: NOT_A_REGULAR_FILE, FILE_TOO_LARGE, or the system code of the open
 * (ENOENT for a missing file, ELOOP for a symlink when links are not followed).
 */
import fs from 'node:fs';

/** The cap for the small JSON/TOML config files nassaj reads in a member's home. */
export const MAX_CONFIG_FILE_BYTES = 1024 * 1024;
export const NOT_A_REGULAR_FILE = 'NOT_A_REGULAR_FILE';
export const FILE_TOO_LARGE = 'FILE_TOO_LARGE';

const CLOEXEC = /** @type {Record<string, number>} */ (fs.constants).O_CLOEXEC ?? 0;
const FLAGS = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK | CLOEXEC;

function refused(code, file, what) {
  return Object.assign(new Error(`${file} ${what}`), { code });
}

/** Reads up to `limit + 1` bytes of an open regular file; refuses when it holds more than `limit`. */
function readCapped(fd, file, limit) {
  const buffer = Buffer.alloc(limit + 1);
  let at = 0;
  while (at < buffer.length) {
    const n = fs.readSync(fd, buffer, at, buffer.length - at, at);
    if (n === 0) break;
    at += n;
  }
  if (at > limit) throw refused(FILE_TOO_LARGE, file, `is larger than ${limit} bytes`);
  return buffer.subarray(0, at);
}

/**
 * The bytes of `file` when it is a regular file of at most `maxBytes`.
 * @param {string} file
 * @param {{ maxBytes?: number, followLink?: boolean }} [opts] `followLink` resolves the path
 *   first (a link the caller accepts), and the resolved file is still opened without following
 * @returns {Buffer}
 * @throws {Error & {code: string}}
 */
export function readRegularFileSync(file, { maxBytes = MAX_CONFIG_FILE_BYTES, followLink = false } = {}) {
  const target = followLink ? fs.realpathSync(file) : file;
  const fd = fs.openSync(target, FLAGS);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw refused(NOT_A_REGULAR_FILE, file, 'is not a regular file');
    if (stat.size > maxBytes) throw refused(FILE_TOO_LARGE, file, `is larger than ${maxBytes} bytes`);
    return readCapped(fd, file, maxBytes);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * readRegularFileSync as UTF-8 text.
 * @param {string} file
 * @param {{ maxBytes?: number, followLink?: boolean }} [opts]
 * @returns {string}
 */
export function readRegularTextSync(file, opts) {
  return readRegularFileSync(file, opts).toString('utf8');
}
