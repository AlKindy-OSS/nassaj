import fs from 'node:fs';
import path from 'node:path';

const MAX_SCANS = 20;

/** Runs `read`; null when `target`, listed a moment ago, no longer exists. Any other error is thrown. */
function unlessGone<T>(target: string, read: () => T): T | null {
  try {
    return read();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !fs.lstatSync(target, { throwIfNoEntry: false })) return null;
    throw error;
  }
}

/**
 * The files below `root` whose bytes match, while other processes may still delete or rename
 * files there. Scans again until nothing vanished during a scan, so a renamed file is not
 * missed; a match in any scan counts. `pattern` must not be global.
 */
export function filesMatching(root: string, pattern: RegExp): string[] {
  const found = new Set<string>();
  for (let scan = 0; scan < MAX_SCANS; scan += 1) {
    let vanished = false;
    const directories = [root];
    for (let dir = directories.pop(); dir !== undefined; dir = directories.pop()) {
      const current = dir;
      const list = () => fs.readdirSync(current, { withFileTypes: true });
      const entries = current === root ? list() : unlessGone(current, list);
      vanished ||= entries === null;
      for (const entry of entries ?? []) {
        const target = path.join(current, entry.name);
        if (entry.isDirectory()) directories.push(target);
        if (!entry.isFile()) continue;
        const text = unlessGone(target, () => fs.readFileSync(target, 'latin1'));
        vanished ||= text === null;
        if (text !== null && pattern.test(text)) found.add(target);
      }
    }
    if (!vanished) return [...found].sort();
  }
  throw new Error(`files kept vanishing below ${root} during ${MAX_SCANS} scans`);
}
