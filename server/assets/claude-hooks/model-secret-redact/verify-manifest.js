/**
 * verify-manifest (T-1801 M4, ADR-236 §3c): checks an installed bundle against its MANIFEST.json
 * (every file's sha256 and the library digest). The nassaj-core side of the parity test:
 *   node hooks/model-secret-redact/verify-manifest.js   → exit 0 clean, 1 drift (one line each)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { computeLibDigest, sha256 } from './lib-digest.js';

export const MANIFEST_FILE = 'MANIFEST.json';

/** Bundle files (relative, sorted), MANIFEST.json excluded. */
export function bundleFiles(dir, rel = '') {
  const out = [];
  for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const name = path.posix.join(rel, entry.name);
    if (entry.isDirectory()) out.push(...bundleFiles(dir, name));
    else if (name !== MANIFEST_FILE) out.push(name);
  }
  return out.sort();
}

/** The manifest the bundle at `dir` should carry. */
export function buildManifest(dir) {
  const files = Object.fromEntries(bundleFiles(dir).map((rel) => [rel, sha256(fs.readFileSync(path.join(dir, rel)))]));
  return { version: 1, libDigest: computeLibDigest(dir), files };
}

/** Drift lines between the bundle at `dir` and its MANIFEST.json (empty when clean). */
export function verifyManifest(dir) {
  let recorded;
  try {
    recorded = JSON.parse(fs.readFileSync(path.join(dir, MANIFEST_FILE), 'utf8'));
  } catch {
    return ['MANIFEST.json missing or unreadable'];
  }
  const actual = buildManifest(dir);
  const problems = [];
  const names = new Set([...Object.keys(recorded.files ?? {}), ...Object.keys(actual.files)]);
  for (const rel of [...names].sort()) {
    if (recorded.files?.[rel] !== actual.files[rel]) problems.push(`file drift: ${rel}`);
  }
  if (recorded.libDigest !== actual.libDigest) problems.push('library digest drift');
  return problems;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const problems = verifyManifest(path.dirname(fileURLToPath(import.meta.url)));
  for (const line of problems) process.stdout.write(`${line}\n`);
  process.exitCode = problems.length === 0 ? 0 : 1;
}
