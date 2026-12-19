/**
 * local-engine-leak-watch — the only thing that can switch a harness build off on
 * the local-model path (ADR-269 G2; replaces the version registry gate of ADR-227).
 *
 * Every version of every harness runs on a local model server; the protection is
 * structural (credential-free config dir, fixed local env, spawn guard bound to the
 * server origin, and the pre-launch assertion in local-engine-credential-free.js).
 * The header-echo proof is a diagnostic keyed by the BINARY's sha256 fingerprint:
 * only a leak it actually observed is recorded here, and only a recorded leak for
 * the exact binary of the launch refuses (`local_leak_observed`). A binary that
 * cannot be fingerprinted, or an absent or unreadable record, admits: a check that
 * cannot run is not an observation.
 *
 * The record is node-local runtime state (next to the database), never committed.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Bodies the watch knows. */
export const LEAK_WATCH_BODIES = Object.freeze(['claude', 'codex', 'dsh']);

const DIGEST_PATTERN = /^[0-9a-f]{64}$/u;

/** path → {key, digest}; the key is the file identity, so a replaced binary is re-hashed. */
const fingerprintCache = new Map();

/**
 * The observed-leak record of this node: `NASSAJ_LOCAL_ENGINE_LEAKS_FILE`, else
 * next to the database, else under the user data dir.
 * @param {NodeJS.ProcessEnv} [env] the server's env (the proof script passes the app .env)
 * @returns {string}
 */
export function leakObservationsFile(env = process.env) {
  const explicit = env.NASSAJ_LOCAL_ENGINE_LEAKS_FILE;
  if (typeof explicit === 'string' && explicit.trim() !== '') return explicit;
  const dbPath = env.DATABASE_PATH;
  const dir = typeof dbPath === 'string' && dbPath.trim() !== ''
    ? path.dirname(dbPath)
    : path.join(os.homedir(), '.local', 'share', 'nassaj-dev');
  return path.join(dir, 'local-engine-leaks.json');
}

/** Streams a file through sha256 in chunks, off the main thread's critical path. */
async function sha256OfFile(file) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file, { highWaterMark: 1 << 20 })) hash.update(chunk);
  return hash.digest('hex');
}

/**
 * sha256 of the file a path resolves to; null when it cannot be read (not a file,
 * missing, a bare command name). Streamed (the Claude binary is hundreds of MB) and
 * cached per file identity (dev, ino, size, mtime); concurrent callers share one read.
 * @param {string|null|undefined} file
 * @returns {Promise<string|null>}
 */
export async function binaryFingerprint(file) {
  if (typeof file !== 'string' || file === '' || !path.isAbsolute(file)) return null;
  try {
    const real = await fs.promises.realpath(file);
    const stat = await fs.promises.stat(real);
    if (!stat.isFile()) return null;
    const key = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
    const cached = fingerprintCache.get(real);
    if (cached?.key === key) return await cached.digest;
    const entry = { key, digest: sha256OfFile(real).catch(() => null) };
    fingerprintCache.set(real, entry);
    const digest = await entry.digest;
    if (digest === null && fingerprintCache.get(real) === entry) fingerprintCache.delete(real);
    return digest;
  } catch {
    return null;
  }
}

/**
 * Observed leaks, `{ [body]: { [digest]: evidence } }`; `{}` when absent or malformed.
 * @param {string} [file]
 * @returns {Record<string, Record<string, Record<string, unknown>>>}
 */
export function readObservedLeaks(file = leakObservationsFile()) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const leaks = parsed?.leaks;
    return leaks && typeof leaks === 'object' && !Array.isArray(leaks) ? leaks : {};
  } catch {
    return {};
  }
}

/**
 * True only when a leak was recorded for this body and exact binary digest.
 * @param {string} body
 * @param {string|null} digest
 * @param {string} [file]
 * @returns {boolean}
 */
export function isLeakObserved(body, digest, file) {
  if (typeof digest !== 'string' || !DIGEST_PATTERN.test(digest)) return false;
  const forBody = readObservedLeaks(file)[body];
  return Boolean(forBody && typeof forBody === 'object' && Object.hasOwn(forBody, digest));
}

/**
 * Records an OBSERVED leak (the header-echo proof saw a vendor credential reach
 * the local server) for one binary. Never called for a probe that could not run.
 * @param {string} body
 * @param {string} digest binaryFingerprint of the leaking binary
 * @param {Record<string, unknown>} evidence probe name, version, what was seen
 * @param {string} [file]
 * @returns {void}
 */
export function recordObservedLeak(body, digest, evidence, file = leakObservationsFile()) {
  if (!LEAK_WATCH_BODIES.includes(body)) throw new Error(`Unknown local-engine body: ${body}`);
  if (!DIGEST_PATTERN.test(digest)) throw new Error('Not a sha256 binary fingerprint.');
  const leaks = readObservedLeaks(file);
  const next = { ...leaks, [body]: { ...(leaks[body] ?? {}), [digest]: { ...evidence, observedAt: new Date().toISOString() } } };
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `${JSON.stringify({ leaks: next }, null, 2)}\n`, { mode: 0o600 });
}

/**
 * Launch-time check: true only for an observed leak of this exact binary. The
 * record is read first and the binary is hashed only when it names this body, so
 * the normal case (no leak ever observed) costs one small file read.
 * Any failure (no path, unreadable binary, unreadable record) admits.
 * @param {string} body
 * @param {string|null|undefined} binary path of the executable the launch runs
 * @param {{ file?: string, fingerprint?: (file: unknown) => Promise<string|null> }} [options] test seams
 * @returns {Promise<boolean>}
 */
export async function localLeakObservedFor(body, binary, { file = leakObservationsFile(), fingerprint = binaryFingerprint } = {}) {
  const forBody = readObservedLeaks(file)[body];
  if (!forBody || typeof forBody !== 'object' || Object.keys(forBody).length === 0) return false;
  return isLeakObserved(body, await fingerprint(binary), file);
}
