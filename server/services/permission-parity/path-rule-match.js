/**
 * path-rule-match — Claude path rule anchoring and matching for the parity engine
 * (T-2089, ADR-225). Anchors: `//x` absolute; `~/x` a home (allow: Claude's HOME only;
 * deny/ask: Claude's AND dsh's HOME); `/x` relative to the settings file's own dir;
 * `x` and `./x` relative to cwd. Globs: `**` any depth, `*` and `?` within one segment.
 * A pattern with no `/` matches the basename at any depth for deny/ask (gitignore), and
 * directly under its anchor for allow (stricter). Paths are matched after normalization
 * (resolve `..`) and after realpath: deny/ask match when EITHER does, allow when BOTH do.
 * On Windows (T-2255) paths are compared with `/`, without letter case and by their long names, and an absolute
 * rule names the drive as Claude writes it: `//c/x`; `C:\x` means the same.
 */
import path from 'node:path';

import { isPathInside, plainWindowsPath, realPathSync } from '../../platform/windows-paths.js';

/** The file names this process uses. Not `process.platform`: tests that only imitate Windows keep `/` paths. */
const WINDOWS = path.sep === '\\';

const escape = (text) => text.replace(/[.+^${}()|[\]\\]/g, '\\$&');

/** Glob (already anchored, absolute) → RegExp; a trailing `/**` also matches the dir itself. */
function globRegExp(glob, windows) {
  let source = '';
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i];
    if (glob.startsWith('/**', i) && i + 3 === glob.length) { source += '(?:/.*)?'; break; }
    if (glob.startsWith('**/', i)) { source += '(?:.*/)?'; i += 2; continue; }
    if (glob.startsWith('**', i)) { source += '.*'; i += 1; continue; }
    source += ch === '*' ? '[^/]*' : ch === '?' ? '[^/]' : escape(ch);
  }
  return new RegExp(`^${source}$`, windows ? 'i' : '');
}

/**
 * Anchored matchers of one path specifier.
 * @param {string} specifier e.g. `//etc/**`, `~/notes/**`, `/policy/**`, `src/**`
 * @param {'allow'|'deny'|'ask'} effect
 * @param {{ cwd: string, settingsDir: string, claudeHome: string, dshHome: string }} anchors
 * @param {boolean} [windows] tests only
 * @returns {RegExp[]}
 */
export function pathMatchers(specifier, effect, { cwd, settingsDir, claudeHome, dshHome }, windows = WINDOWS) {
  const spec = windows ? specifier.trim().replaceAll('\\', '/') : specifier.trim();
  let bases;
  let rest;
  const drive = windows && /^(?:\/\/([a-z]):?|([a-z]):)\/(.*)$/is.exec(spec);
  if (drive) { bases = [`${drive[1] ?? drive[2]}:/`]; rest = drive[3]; }
  else if (spec.startsWith('//')) { bases = ['/']; rest = spec.slice(2); }
  else if (spec === '~' || spec.startsWith('~/')) {
    bases = effect === 'allow' ? [claudeHome] : [...new Set([claudeHome, dshHome])];
    rest = spec.slice(2);
  } else if (spec.startsWith('/')) { bases = [settingsDir]; rest = spec.slice(1); }
  else { bases = [cwd]; rest = spec.replace(/^\.\//, ''); }
  const anywhere = !rest.includes('/') && effect !== 'allow';
  const { join } = windows ? path.posix : path;
  const anchored = (base) => join(windows ? base.replaceAll('\\', '/') : base, anywhere && rest ? `**/${rest}` : rest) || '/';
  // An absolute rule without a drive (`//**/x`) means every drive.
  return bases.map((base) => globRegExp(windows ? anchored(base).replace(/^\//, '') : anchored(base), windows));
}

/** realpath of the longest existing prefix of an absolute path, plus the rest. */
export function realPathOf(file) {
  const tail = [];
  let current = file;
  for (;;) {
    try {
      return path.join(realPathSync(current), ...tail.reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return file;
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

/** Both forms of a path a decision is taken on: normalized and real. */
export function pathForms(file) {
  const normal = WINDOWS ? plainWindowsPath(file) : path.resolve(file);
  return { normal, real: realPathOf(normal) };
}

/** True when `forms` match `matchers` under the effect's rule (allow needs both forms). */
export function formsMatch(forms, matchers, effect, windows = WINDOWS) {
  const hit = (value) => matchers.some((re) => re.test(windows ? value.replaceAll('\\', '/') : value));
  return effect === 'allow' ? hit(forms.normal) && hit(forms.real) : hit(forms.normal) || hit(forms.real);
}

/** True when both forms lie inside one of `dirs` (each also taken in both forms). */
export function insideDirs(forms, dirs) {
  const platform = WINDOWS ? 'win32' : 'posix';
  const all = dirs.flatMap((dir) => [path.resolve(dir), realPathOf(path.resolve(dir))]);
  return all.some((dir) => isPathInside(dir, forms.normal, platform)) && all.some((dir) => isPathInside(dir, forms.real, platform));
}
