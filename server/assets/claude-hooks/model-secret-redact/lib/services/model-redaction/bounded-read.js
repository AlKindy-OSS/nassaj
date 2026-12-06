/**
 * bounded-read (T-1801 M6, qa I7): reads a file only when it is a regular file under a size cap,
 * without ever blocking. The path is resolved first (a settings link such as ~/.claude/settings.json
 * is followed on purpose), then opened with O_NOFOLLOW | O_NONBLOCK, so a FIFO, a device or a link
 * swapped in afterwards returns null instead of freezing the caller (the server's event loop, or a
 * hook). Node built-ins only: the Claude bundle carries a byte-identical copy.
 */
import fs from 'node:fs';

const FLAGS = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;

/**
 * The bytes of `file`, or null when it is missing, not a regular file or larger than `cap`.
 * @param {string} file
 * @param {number} cap bytes
 * @returns {Buffer|null}
 */
export function readRegularFile(file, cap) {
  let fd;
  try {
    fd = fs.openSync(fs.realpathSync(file), FLAGS);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > cap) return null;
    const buffer = Buffer.alloc(stat.size);
    let at = 0;
    while (at < stat.size) {
      const n = fs.readSync(fd, buffer, at, stat.size - at, at);
      if (n === 0) break;
      at += n;
    }
    return buffer.subarray(0, at);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** `readRegularFile` as UTF-8 text, or null. */
export function readRegularText(file, cap) {
  return readRegularFile(file, cap)?.toString('utf8') ?? null;
}
