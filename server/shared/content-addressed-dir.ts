/**
 * A read-only directory nassaj hands to a harness, copied out of the release into nassaj's own
 * state folder: created on first use, compared with the release's bytes on every use, and set
 * aside and made again when anything in it differs. A release update or a stray file never
 * changes what a running harness reads.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** File contents by path inside the directory. */
export type DirContents = Readonly<Record<string, string | Buffer>>;

/** `<state>/nassaj/<name>` of the SERVER process, shared by every member's turns and never in a member's home. */
export function nassajStateDir(name: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.join(env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'nassaj', name);
}

/** True when `dir` holds exactly these files, as regular files with these bytes. */
function isIntact(dir: string, contents: DirContents): boolean {
  try {
    const names = Object.keys(contents);
    const found = fs.readdirSync(dir, { recursive: true, withFileTypes: true });
    return found.filter((entry) => entry.isFile()).length === names.length && found.every((entry) => {
      const file = path.join(entry.parentPath, entry.name);
      const name = path.relative(dir, file);
      if (entry.isDirectory()) return names.some((expected) => expected.startsWith(`${name}/`));
      return entry.isFile() && names.includes(name) && fs.readFileSync(file).equals(Buffer.from(contents[name]!));
    });
  } catch {
    return false;
  }
}

/** Writes the files into a fresh staging directory and moves it to `dir` (first writer wins). */
function stage(root: string, dir: string, contents: DirContents): void {
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const staging = fs.mkdtempSync(path.join(root, '.staging-'));
  for (const [name, bytes] of Object.entries(contents)) {
    const file = path.join(staging, name);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    // Integrity is the check on every use, not the mode bits.
    fs.writeFileSync(file, bytes, { mode: 0o444 });
  }
  try {
    fs.renameSync(staging, dir);
  } catch {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

/**
 * The directory `<root>/<name>` holding exactly `contents`; `name` must carry their digest.
 * @param onQuarantined told the name a directory that was not intact was moved to
 * @returns null when it cannot be made intact
 */
export function ensureContentAddressedDir(
  root: string, name: string, contents: DirContents, onQuarantined: (quarantine: string) => void,
): string | null {
  const dir = path.join(root, name);
  if (!fs.existsSync(dir)) stage(root, dir, contents);
  if (isIntact(dir, contents)) return dir;
  const quarantine = `${dir}.quarantine-${Date.now()}-${randomUUID().slice(0, 8)}`;
  try {
    fs.renameSync(dir, quarantine);
  } catch { /* gone or unmovable: staging again below decides */ }
  onQuarantined(path.basename(quarantine));
  if (!fs.existsSync(dir)) stage(root, dir, contents);
  return isIntact(dir, contents) ? dir : null;
}
