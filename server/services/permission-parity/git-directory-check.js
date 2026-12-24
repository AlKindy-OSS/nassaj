/**
 * git-directory-check — where the reviewed git readers may run without a question (ADR-275,
 * T-2261). git runs programs its config names, so the repository must be one an agent could not
 * have planted: `.git` is a directory, or the pointer file of a real worktree whose repository
 * lies outside it. Claude Code 2.1.355 asks for every other layout (measured).
 */
import fs from 'node:fs';
import path from 'node:path';

const statOf = (file) => { try { return fs.lstatSync(file); } catch { return null; } };

/** The directory a one-line pointer file names, resolved; throws when it cannot be read. */
const pointerTarget = (text, dir) => fs.realpathSync(path.resolve(dir, text.trim()));

/** Whether `.git` in `dir` is a file that a worktree made by git points back from. */
function isRealWorktree(dir) {
  try {
    const dot = path.join(dir, '.git');
    const pointer = /^gitdir: ([^\n]+)\n?$/u.exec(fs.readFileSync(dot, 'utf8'));
    if (!pointer) return false;
    const target = pointerTarget(pointer[1], dir);
    const inside = path.relative(fs.realpathSync(dir), target);
    return inside.startsWith(`..${path.sep}`) && path.basename(path.dirname(target)) === 'worktrees'
      && fs.statSync(path.join(target, 'commondir')).isFile()
      && pointerTarget(fs.readFileSync(path.join(target, 'gitdir'), 'utf8'), target) === fs.realpathSync(dot);
  } catch {
    return false;
  }
}

/** Whether git started in `cwd` finds a repository that is safe to read. */
export function gitRepositoryIsPlain(cwd) {
  if (statOf(path.join(cwd, 'HEAD'))) return false;
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    const dot = statOf(path.join(dir, '.git'));
    if (dot) return dot.isDirectory() || (dot.isFile() && isRealWorktree(dir));
    if (dir === path.dirname(dir)) return false;
  }
}
