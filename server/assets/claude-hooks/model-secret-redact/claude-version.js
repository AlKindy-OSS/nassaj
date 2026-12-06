/**
 * claude-version (T-1801 M4, qa round 1): the Claude Code version that runs this hook, read from
 * the tail of the session transcript (every JSONL entry carries `"version":"x.y.z"`, measured on
 * 2.1.325). The hook payload has no version field and `claude --version` would cost a process.
 * Reads at most the last 64 KiB of a regular file (O_NOFOLLOW, O_NONBLOCK); null when unknown.
 */
import fs from 'node:fs';
import path from 'node:path';

const TAIL_BYTES = 64 * 1024;
const VERSION = /"version":"(\d+\.\d+\.\d+)"/g;

/** The running Claude version from `transcriptPath`, or null. Never throws. */
export function transcriptClaudeVersion(transcriptPath) {
  if (typeof transcriptPath !== 'string' || !path.isAbsolute(transcriptPath)) return null;
  let fd;
  try {
    fd = fs.openSync(transcriptPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return null;
    const length = Math.min(stat.size, TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    const read = fs.readSync(fd, buffer, 0, length, stat.size - length);
    const versions = [...buffer.subarray(0, read).toString('utf8').matchAll(VERSION)];
    return versions.at(-1)?.[1] ?? null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
