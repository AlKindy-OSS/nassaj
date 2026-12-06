/**
 * bundle-file-set (T-2147, ADR-236 Addendum): file digests of a redaction hook bundle directory and
 * the single digest of a set of them. Shared by the pin generator (scripts/claude-redaction-hook-
 * bundle.mjs), the server deployer, the spawn drift check and the Codex/agy status. Built-ins only.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { readRegularFile } from './bounded-read.js';

/** The bundle's own manifest; never part of a pinned file set. */
export const MANIFEST_FILE = 'MANIFEST.json';
const FILE_CAP = 4 * 1024 * 1024;

/** sha256 hex of a buffer or string. */
export const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

/**
 * sha256 of every file under `dir` (relative posix paths), MANIFEST.json excluded. A link, FIFO,
 * device or oversized entry is never opened for a blocking read: it hashes as `non-regular` (qa I7).
 * Throws when `dir` cannot be listed.
 * @param {string} dir
 * @returns {Record<string, string>}
 */
export function hashTree(dir, rel = '', out = {}) {
  for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const name = path.posix.join(rel, entry.name);
    if (entry.isDirectory()) hashTree(dir, name, out);
    else if (name !== MANIFEST_FILE) {
      const data = entry.isFile() ? readRegularFile(path.join(dir, name), FILE_CAP) : null;
      out[name] = data ? sha256(data) : 'non-regular';
    }
  }
  return out;
}

/** True when both maps hold the same keys with the same values. */
export function sameFileMap(a, b) {
  const keys = Object.keys(a ?? {});
  return keys.length === Object.keys(b ?? {}).length && keys.every((key) => a[key] === b?.[key]);
}

/**
 * One digest for a set of files: sha256 over `<path>\0<sha256>\n` lines sorted by path. The bundle
 * id of a deployed directory and the Codex/agy native digest are both this digest.
 * @param {Record<string, string>} files relative path → sha256 hex
 */
export function fileSetDigest(files) {
  return sha256(Object.keys(files).sort().map((rel) => `${rel}\0${files[rel]}\n`).join(''));
}

/**
 * The digest of the `names` files as they are under `dir`, or null when one is missing, not a
 * regular file or unreadable (bounded, non-blocking reads).
 * @param {string} dir
 * @param {readonly string[]} names
 */
export function digestOfFiles(dir, names) {
  const files = {};
  for (const rel of names) {
    const data = readRegularFile(path.join(dir, rel), FILE_CAP);
    if (!data) return null;
    files[rel] = sha256(data);
  }
  return fileSetDigest(files);
}
