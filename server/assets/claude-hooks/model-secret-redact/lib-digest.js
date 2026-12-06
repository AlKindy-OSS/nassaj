/**
 * lib-digest (T-1801 M4, ADR-236 §3c): the digest of the detector library this bundle carries.
 * The library files are byte-identical copies of the nassaj-dev sources (same relative layout
 * under lib/, so their imports resolve unchanged). The server pins this digest in host.fp; a
 * hook whose own digest differs logs `redaction_lib_drift` and continues.
 *
 * Digest = sha256 over `<relative path>\0<sha256 hex of the file>\n` for each file, in the
 * order of LIB_FILES (sorted).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** Bundle-relative library files; each mirrors `server/<path after lib/>` in nassaj-dev. */
export const LIB_FILES = Object.freeze([
  'lib/services/model-redaction/bounded-read.js',
  'lib/services/model-redaction/host-fingerprint-set.js',
  'lib/services/model-redaction/model-write-guard.js',
  'lib/services/model-secret-redactor.js',
  'lib/services/permission-parity/tool-output-source-hint.js',
  'lib/services/secret-patterns.js',
]);

/** sha256 hex of a buffer or string. */
export function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/** The library digest of the bundle at `bundleDir`, or null when a file cannot be read. */
export function computeLibDigest(bundleDir) {
  try {
    const lines = LIB_FILES.map((rel) => `${rel}\0${sha256(fs.readFileSync(path.join(bundleDir, rel)))}\n`);
    return sha256(lines.join(''));
  } catch {
    return null;
  }
}
