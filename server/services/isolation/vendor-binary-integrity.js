/**
 * vendor-binary-integrity (SL-7 / OCC-15, M-4; ADR-269 G5) — sha256 root-of-trust pin for
 * the vendor CLI binaries nassaj spawns. Since ADR-269 (owner 2026-12-19) it WARNS, never refuses.
 *
 * WHY
 * ---
 * The GLM carrier (`sst/opencode`) is a third-party binary downloaded from GitHub. OCC-15 cleared
 * its supply chain for the pinned version ONLY (opencode 1.18.32). A later swap (another release,
 * a tampered install, a PATH-shadowing `opencode`) runs code that review did not cover. The owner
 * decided that Nassaj accepts every harness version: a different build runs, and the armed pin
 * makes the deviation visible (one warning line and one `vendor_binary_unpinned` audit row per
 * build per process) instead of refusing the spawn.
 *
 * M-4 (qa-critic condition): the digest is checked AFTER the FINAL path is resolved (after the
 * `OPENCODE_PATH` override, the standard install location, and the bare-`opencode` PATH fallback),
 * so `verifyVendorBinaryDigest` takes the already-resolved path and walks $PATH for a bare name.
 *
 * OPT-IN: gated behind `NASSAJ_VENDOR_BINARY_PIN` (default OFF). Off = a strict no-op (no hashing).
 * On = hash and compare; a mismatch or an unreadable binary is reported, and the path is returned
 * unchanged either way.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Root-of-trust digests. These are the ONLY approved bytes for each vendor
 * binary (OCC-15 / KG-1, ADR-062). A version bump is a documented procedure:
 * re-verify the digest against GitHub/npm, then raise the pin here AND in the
 * ADR — never edit one without the other.
 *
 * @type {Readonly<Record<string, { version: string, artifact: string, sha256: string }>>}
 */
export const PINNED_VENDOR_DIGESTS = Object.freeze({
  // anomalyco/opencode 1.18.32 — byte-for-byte with the official linux-x64 release
  // archive (B-1370, 2026-09-28; was 1.17.18 per OCC-15 §1.3).
  opencode: Object.freeze({
    version: '1.18.32',
    artifact: 'opencode',
    sha256: '513f500a1a5ea1dc7d865547ac87b32a8936334e8d5abd5b3ff585c45a170080',
  }),
});

/** Env flag that ARMS the pin. Default OFF. */
export const VENDOR_BINARY_PIN_FLAG = 'NASSAJ_VENDOR_BINARY_PIN';

/** Audit action of a spawned vendor binary that is not the pinned build (ADR-269 G5). */
export const VENDOR_BINARY_UNPINNED_AUDIT = 'vendor_binary_unpinned';

/** Builds already reported in this process (`vendor:reason:sha`): one row per build, not per spawn. */
const reportedBuilds = new Set();

/**
 * Default audit sink: one audit_log row. Loaded lazily (the database imports utils, which
 * imports this module). Never throws; a failed write only logs.
 * @param {string} action
 * @param {Record<string, unknown>} metadata
 */
function auditToDatabase(action, metadata) {
  import('../../modules/database/index.js')
    .then(({ auditLogDb }) => auditLogDb.record(action, { userId: null, metadata }))
    .catch((error) => console.warn('[vendor-binary-integrity] audit not recorded', { error: error?.code ?? 'error' }));
}

/**
 * @param {NodeJS.ProcessEnv} env
 * @returns {boolean} whether the pin guard is armed (`1`/`true`, case-insensitive)
 */
export function isVendorBinaryPinEnabled(env = process.env) {
  const raw = env?.[VENDOR_BINARY_PIN_FLAG];
  if (typeof raw !== 'string') {
    return false;
  }
  const normalized = raw.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on';
}

/**
 * Resolves a spawn target to an absolute, readable file so it can be hashed.
 *
 * A resolved path that already contains a separator (absolute, or the standard
 * install location) is used verbatim. A BARE command name (`opencode`)
 * — the PATH-fallback branch of the resolver — is walked through $PATH here so
 * the pin covers exactly the binary the OS would exec. Returns null when the
 * target cannot be located as a regular file (caller decides the fail-closed
 * response based on whether the guard is armed).
 *
 * @param {string} binaryPath already-resolved spawn target (may be bare)
 * @param {NodeJS.ProcessEnv} env
 * @returns {string|null} absolute-ish readable file path, or null
 */
export function resolveExecutableForHashing(binaryPath, env = process.env) {
  if (typeof binaryPath !== 'string' || binaryPath.trim() === '') {
    return null;
  }
  const target = binaryPath.trim();

  const looksLikePath = path.isAbsolute(target)
    || target.includes(path.posix.sep)
    || target.includes(path.win32.sep);

  if (looksLikePath) {
    try {
      return fs.statSync(target).isFile() ? target : null;
    } catch {
      return null;
    }
  }

  // Bare command name — resolve through $PATH exactly like exec would (covers
  // the PATH-fallback branch of resolveOpenCodeBinaryPath, per M-4).
  const pathEntries = (env?.PATH ?? '').split(path.delimiter).filter(Boolean);
  for (const dir of pathEntries) {
    const candidate = path.join(dir, target);
    try {
      if (fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // Not in this PATH entry; keep scanning.
    }
  }
  return null;
}

/**
 * Streams a file through sha256 and returns the lowercase hex digest.
 * @param {string} filePath absolute/readable path
 * @returns {string} hex sha256
 */
export function computeFileSha256(filePath) {
  const hash = createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

/**
 * Hashes the ALREADY-RESOLVED spawn target when the pin is armed and reports a deviation.
 * Returns `binaryPath` unchanged in every case (`spawn(verifyVendorBinaryDigest(id, p), ...)`).
 *
 *   - guard DISABLED → no hashing at all;
 *   - guard ENABLED + no pin for `vendorId`, or the bytes match → nothing reported;
 *   - guard ENABLED + MISMATCH or UNVERIFIABLE (cannot locate/read) → one warning line and one
 *     `vendor_binary_unpinned` audit row per build per process; the spawn still runs (ADR-269 G5).
 *
 * @param {string} vendorId e.g. 'opencode'
 * @param {string} binaryPath the FINAL resolved spawn target (post-override/PATH)
 * @param {object} [deps]
 * @param {NodeJS.ProcessEnv} [deps.env]
 * @param {boolean} [deps.enforced] explicit arm/disarm override (else read the flag)
 * @param {Record<string, { version?: string, sha256: string }>} [deps.pins] digest table (tests)
 * @param {(p: string, env: NodeJS.ProcessEnv) => string|null} [deps.resolveExecutable]
 * @param {(p: string) => string} [deps.hashFile]
 * @param {(msg: string) => void} [deps.logWarn]
 * @param {(action: string, metadata: Record<string, unknown>) => void} [deps.audit]
 * @param {Set<string>} [deps.seen] builds already reported (tests pass a fresh set)
 * @returns {string} `binaryPath`, unchanged
 */
export function verifyVendorBinaryDigest(vendorId, binaryPath, deps = {}) {
  const { env = process.env, pins = PINNED_VENDOR_DIGESTS } = deps;
  const enforced = typeof deps.enforced === 'boolean' ? deps.enforced : isVendorBinaryPinEnabled(env);
  const pin = enforced ? pins?.[vendorId] : null;
  if (!pin || typeof pin.sha256 !== 'string' || pin.sha256.trim() === '') return binaryPath;
  const deviation = digestDeviation(binaryPath, pin.sha256.trim().toLowerCase(), env, deps);
  if (deviation) reportDeviation(vendorId, pin, deviation, deps);
  return binaryPath;
}

/**
 * null when the resolved binary hashes to `expected`; else what was observed.
 * @returns {{ reason: 'mismatch'|'unverifiable', actual: string|null, resolvedPath: string|null }|null}
 */
function digestDeviation(binaryPath, expected, env, deps) {
  const { resolveExecutable = resolveExecutableForHashing, hashFile = computeFileSha256 } = deps;
  const resolvedPath = resolveExecutable(binaryPath, env);
  if (!resolvedPath) return { reason: 'unverifiable', actual: null, resolvedPath: null };
  let actual;
  try {
    actual = hashFile(resolvedPath).trim().toLowerCase();
  } catch {
    return { reason: 'unverifiable', actual: null, resolvedPath };
  }
  return actual === expected ? null : { reason: 'mismatch', actual, resolvedPath };
}

/** One warning line and one audit row per build per process. Never throws. */
function reportDeviation(vendorId, pin, deviation, deps) {
  const { logWarn = console.warn, audit = auditToDatabase, seen = reportedBuilds } = deps;
  const key = `${vendorId}:${deviation.reason}:${deviation.actual ?? deviation.resolvedPath ?? ''}`;
  if (seen.has(key)) return;
  seen.add(key);
  const what = deviation.reason === 'mismatch' ? `sha256 ${deviation.actual}` : 'an unreadable binary';
  try {
    logWarn(`[vendor-binary-integrity] "${vendorId}" at ${deviation.resolvedPath ?? '(unresolved)'} is not the reviewed `
      + `${vendorId} ${pin.version ?? ''} build (${what}); it runs anyway (ADR-269 G5).`);
    audit(VENDOR_BINARY_UNPINNED_AUDIT, {
      vendorId, reason: deviation.reason, pinnedVersion: pin.version ?? null, actualSha256: deviation.actual,
    });
  } catch {
    /* reporting never blocks the spawn */
  }
}
