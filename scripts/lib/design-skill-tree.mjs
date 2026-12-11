/**
 * T-2179 / ADR-251: the vendored design skill (server/assets/design-tools/impeccable)
 * must never lead an agent to fetch or run unpinned code. Its whole tree is scanned
 * for the four tokens that would: a package runner, a floating tag and the two
 * downloaders. A hit fails the release fast check and the acceptance test.
 */
import fs from 'node:fs';
import path from 'node:path';

/** The vendored folder, relative to the repo root. */
export const DESIGN_SKILL_REL = 'server/assets/design-tools/impeccable';

const FORBIDDEN = Object.freeze([
  ['npx', /\bnpx\b/i],
  ['@latest', /@latest\b/i],
  ['curl', /\bcurl\b/i],
  ['wget', /\bwget\b/i],
]);

/** Every regular file under `dir`, as sorted `/`-separated relative paths. */
function listFiles(dir, prefix = '') {
  return fs.readdirSync(path.join(dir, prefix), { withFileTypes: true }).flatMap((entry) => {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return listFiles(dir, rel);
    return entry.isFile() ? [rel] : [];
  }).sort();
}

/**
 * Every entry that is neither a directory nor a regular file (symlinks, FIFOs,
 * sockets, devices), as sorted relative paths; a vendored tree must hold none (qa M4).
 * @param {string} dir absolute folder to check
 * @returns {string[]}
 */
export function listNonRegularFiles(dir, prefix = '') {
  return fs.readdirSync(path.join(dir, prefix), { withFileTypes: true }).flatMap((entry) => {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return listNonRegularFiles(dir, rel);
    return entry.isFile() ? [] : [rel];
  }).sort();
}

/**
 * Scan a design-skill tree for forbidden tokens.
 * @param {string} dir absolute folder to scan
 * @returns {{file: string, token: string}[]} one entry per file and token found; empty when clean
 */
export function scanDesignSkillTree(dir) {
  return listFiles(dir).flatMap((file) => {
    const text = fs.readFileSync(path.join(dir, file), 'latin1');
    return FORBIDDEN.filter(([, pattern]) => pattern.test(text)).map(([token]) => ({ file, token }));
  });
}
