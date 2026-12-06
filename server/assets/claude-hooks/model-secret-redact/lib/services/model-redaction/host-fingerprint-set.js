/**
 * host-fingerprint-set (T-1801 M2, ADR-236 §2): the host-level set of keyed
 * fingerprints of known secret values, the file that carries it, and the state
 * table an out-of-process hook applies when it reads that file.
 *
 * Layout under `~/.config/nassaj/redaction/` (dir 0700, files 0600, shared uid):
 *  - `host.key`     32 random bytes; HMAC keys for fingerprints, the body MAC and
 *                   the switch MAC are derived from it;
 *  - `host.fp`      `{"body": "<json>", "mac": "<hex>"}`; the MAC covers the exact
 *                   body string, so no canonical JSON is needed;
 *  - `provisioned`  marker written after the first successful set write (R1).
 *
 * Only values of at least 20 characters with at least 80 bits of estimated
 * entropy are fingerprinted, so the set is not an offline oracle even though the
 * same uid can read the key. Honest limit: the MAC and marker deter casual
 * tampering; they are not a security boundary.
 *
 * Node built-ins only and no '@/' imports, so a hook can load this file directly.
 * Nothing here logs, and no raw value is ever written.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const REDACTION_DIR_SEGMENTS = Object.freeze(['.config', 'nassaj', 'redaction']);
export const HOST_FP_FILE = 'host.fp';
export const HOST_KEY_FILE = 'host.key';
export const PROVISIONED_FILE = 'provisioned';
/** A set older than this is stale: used with a warning (ADR-236 §2). */
export const STALE_AFTER_MS = 10 * 60 * 1000;
/** A set dated further ahead than this is corrupt: a future date would never go stale (M2-3). */
export const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;
export const MIN_VALUE_LENGTH = 20;
export const MIN_ENTROPY_BITS = 80;
/** 128-bit truncated HMAC-SHA256 per fingerprint (≥ 80 bits). */
export const FINGERPRINT_BYTES = 16;
const HOST_KEY_BYTES = 32;
/** Error code of a host key file with the wrong length. */
export const HOST_KEY_DAMAGED = 'HOST_KEY_DAMAGED';
const SET_VERSION = 1;
const MAX_SET_BYTES = 16 * 1024 * 1024;

/** Default redaction dir of the running uid. */
export function defaultRedactionDir(home = os.homedir()) {
  return path.join(home, ...REDACTION_DIR_SEGMENTS);
}

// ── Eligibility and sub-parts ──────────────────────────────────────────────

/** Fewer distinct characters than this marks a placeholder (`xxxx…`, `abab…`), not a secret. */
const MIN_DISTINCT_CHARS = 6;

/** Character-class alphabet size of `value`: lower 26, upper 26, digits 10, any other 33. */
function alphabetSize(value) {
  let size = 0;
  if (/[a-z]/.test(value)) size += 26;
  if (/[A-Z]/.test(value)) size += 26;
  if (/[0-9]/.test(value)) size += 10;
  if (/[^A-Za-z0-9]/.test(value)) size += 33;
  return size;
}

/** Estimated entropy in bits: length × log2(alphabet size) (ADR-236 §2). */
export function estimateEntropyBits(value) {
  const size = alphabetSize(value);
  return size > 1 ? value.length * Math.log2(size) : 0;
}

/** True when `value` is long and random enough to enter the set. */
export function isFingerprintEligible(value) {
  return typeof value === 'string' && value.length >= MIN_VALUE_LENGTH
    && new Set(value).size >= MIN_DISTINCT_CHARS && estimateEntropyBits(value) >= MIN_ENTROPY_BITS;
}

/**
 * Encoded forms a value is often printed in (base64, base64url, URL-encoded),
 * so a known value is still caught after a casual re-encoding.
 */
export function encodedVariants(value) {
  if (typeof value !== 'string') return [];
  const bytes = Buffer.from(value, 'utf8');
  return [...new Set([value, bytes.toString('base64'), bytes.toString('base64url'), encodeURIComponent(value)])];
}

const RUN = /[A-Za-z0-9_\-./+=:@]+/g;
const SPLIT = /[=:@/]/;
const LEADING_NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}=/;

/**
 * The eligible strings the model tokenizer can produce from `value`: the value,
 * each run of token characters in it, each run without trailing `.`/`:` or a
 * leading `NAME=`, and each part split on `= : @ /` (so a URL password matches).
 */
export function fingerprintParts(value) {
  if (typeof value !== 'string') return [];
  const out = new Set([value]);
  for (const run of value.match(RUN) ?? []) {
    out.add(run);
    out.add(run.replace(/[.:]+$/, ''));
    out.add(run.replace(LEADING_NAME, ''));
    for (const part of run.split(SPLIT)) out.add(part);
  }
  return [...out].filter(isFingerprintEligible);
}

// ── Keys and fingerprints ──────────────────────────────────────────────────

function assertKey(key) {
  if (!Buffer.isBuffer(key) || key.length !== HOST_KEY_BYTES) throw new Error('invalid host key');
}

function subKey(key, label) {
  assertKey(key);
  return crypto.createHmac('sha256', key).update(`nassaj-redaction/${label}/v1`).digest();
}

/** Keyed fingerprint of one value (base64url). */
export function fingerprintValue(key, value) {
  return crypto.createHmac('sha256', subKey(key, 'fp')).update(value, 'utf8').digest()
    .subarray(0, FINGERPRINT_BYTES).toString('base64url');
}

/** The MAC tying a switch state to its write time. */
export function switchMac(key, enabled, atMs) {
  return crypto.createHmac('sha256', subKey(key, 'switch')).update(`switch:${enabled === true}:${atMs}`).digest('hex');
}

function bodyMac(key, body) {
  return crypto.createHmac('sha256', subKey(key, 'body')).update(body, 'utf8').digest('hex');
}

function macEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

/**
 * A `{has(token)}` matcher over a set of fingerprints. Short tokens never match;
 * a token is hashed only when it could be in the set.
 */
export function createFingerprintMatcher(key, fingerprints) {
  const fpKey = subKey(key, 'fp');
  const set = new Set(fingerprints);
  const has = (token) => {
    if (typeof token !== 'string' || token.length < MIN_VALUE_LENGTH || set.size === 0) return false;
    const fp = crypto.createHmac('sha256', fpKey).update(token, 'utf8').digest()
      .subarray(0, FINGERPRINT_BYTES).toString('base64url');
    return set.has(fp);
  };
  return Object.freeze({ has, size: set.size });
}

/** Sorted, unique fingerprints of every eligible part of every value and of its encoded forms. */
export function fingerprintValues(key, values) {
  const fps = new Set();
  for (const value of values) {
    // Only an eligible value brings its encoded forms (an encoding adds no entropy).
    if (!isFingerprintEligible(value)) continue;
    for (const variant of encodedVariants(value)) {
      for (const part of fingerprintParts(variant)) fps.add(fingerprintValue(key, part));
    }
  }
  return [...fps].sort();
}

// ── Files ──────────────────────────────────────────────────────────────────

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
}

/** Writes `data` to `dir/name` atomically (temp file 0600, fsync, rename). */
function writeAtomic(dir, name, data) {
  ensureDir(dir);
  const tmp = path.join(dir, `.${name}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      fs.writeSync(fd, data);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, path.join(dir, name));
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
}

/** Reads the host key; null when absent, throws when the file is damaged. */
export function readHostKey(dir) {
  let key;
  try {
    key = fs.readFileSync(path.join(dir, HOST_KEY_FILE));
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  if (key.length !== HOST_KEY_BYTES) throw Object.assign(new Error('host key file is damaged'), { code: HOST_KEY_DAMAGED });
  return key;
}

/** The host key, created (0600) on first use. Throws when the existing file is damaged. */
export function ensureHostKey(dir) {
  const existing = readHostKey(dir);
  if (existing) return existing;
  ensureDir(dir);
  try {
    fs.writeFileSync(path.join(dir, HOST_KEY_FILE), crypto.randomBytes(HOST_KEY_BYTES), { mode: 0o600, flag: 'wx' });
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
  }
  const key = readHostKey(dir);
  if (!key) throw new Error('host key could not be created');
  return key;
}

/**
 * Replaces a damaged host key with a fresh one (atomic). Every MAC made with the old key stops verifying.
 * @returns {Buffer}
 */
export function replaceHostKey(dir) {
  const key = crypto.randomBytes(HOST_KEY_BYTES);
  writeAtomic(dir, HOST_KEY_FILE, key);
  return key;
}

/**
 * Builds the file document. `bodyOverride` exists for tests that forge a body
 * which is then MAC'd correctly (to exercise the inner switch MAC).
 * `hookLibDigest` pins the sha256 of the hook's detector library (ADR-236 §3c); a hook whose
 * own digest differs continues with a `redaction_lib_drift` warning. A malformed digest is dropped.
 * `claudeVerifiedVersions` lists the Claude Code versions the hook's shape adapters were verified on
 * live; a hook under another version continues with a `redaction_claude_unverified` warning.
 * @param {{key: Buffer, values?: Iterable<string>, fingerprints?: string[], enabled?: boolean, now?: number,
 *   hookLibDigest?: string, claudeVerifiedVersions?: string[], bodyOverride?: object}} input
 * @returns {{body: string, mac: string}}
 */
export function buildHostSetDocument({ key, values = [], fingerprints, enabled = true, now = Date.now(), hookLibDigest,
  claudeVerifiedVersions, bodyOverride }) {
  const body = bodyOverride ?? {
    version: SET_VERSION,
    generatedAtMs: now,
    generatedAt: new Date(now).toISOString(),
    switch: { enabled: enabled === true, atMs: now, mac: switchMac(key, enabled === true, now) },
    fingerprints: fingerprints ?? fingerprintValues(key, values),
    ...(isLibDigest(hookLibDigest) ? { hookLibDigest } : {}),
    ...(versionList(claudeVerifiedVersions) ? { claudeVerifiedVersions } : {}),
  };
  const text = JSON.stringify(body);
  return { body: text, mac: bodyMac(key, text) };
}

/** Writes `host.fp` atomically with mode 0600. */
export function writeHostSet(dir, document) {
  writeAtomic(dir, HOST_FP_FILE, JSON.stringify(document));
}

/** Writes the provisioning marker atomically. */
export function writeProvisionedMarker(dir, now = Date.now()) {
  writeAtomic(dir, PROVISIONED_FILE, JSON.stringify({ provisionedAt: new Date(now).toISOString() }));
}

/** True when the provisioning marker exists. */
export function hasProvisionedMarker(dir) {
  try {
    return fs.statSync(path.join(dir, PROVISIONED_FILE)).isFile();
  } catch {
    return false;
  }
}

// ── Reading (hook side) ────────────────────────────────────────────────────

/** A non-empty list of version strings (`2.1.325`). */
function versionList(value) {
  return Array.isArray(value) && value.length > 0 && value.every((v) => typeof v === 'string' && /^\d+\.\d+\.\d+$/.test(v));
}

/** A sha256 hex digest. */
function isLibDigest(value) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

const withhold = (code) => ({ state: 'error', action: 'withhold', code, enabled: true });

function readDocument(dir) {
  let raw;
  try {
    const file = path.join(dir, HOST_FP_FILE);
    if (fs.statSync(file).size > MAX_SET_BYTES) return { error: 'set_corrupt' };
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    return { error: error?.code === 'ENOENT' ? 'set_missing' : 'set_corrupt' };
  }
  try {
    const doc = JSON.parse(raw);
    if (typeof doc?.body !== 'string' || typeof doc?.mac !== 'string') return { error: 'set_corrupt' };
    return { doc };
  } catch {
    return { error: 'set_corrupt' };
  }
}

function parseBody(text) {
  try {
    const body = JSON.parse(text);
    const valid = body && Number.isFinite(body.generatedAtMs) && Array.isArray(body.fingerprints)
      && body.fingerprints.every((fp) => typeof fp === 'string');
    return valid ? body : null;
  } catch {
    return null;
  }
}

/** Switch is off only when the field exists and its MAC verifies; anything else reads as on. */
function switchEnabled(key, body) {
  const sw = body.switch;
  if (!sw || typeof sw.enabled !== 'boolean' || !Number.isFinite(sw.atMs)) return true;
  if (!macEquals(sw.mac, switchMac(key, sw.enabled, sw.atMs))) return true;
  return sw.enabled;
}

/**
 * Reads the host set and applies the ADR-236 §2 state table. Never throws. A
 * present set file (valid or corrupt) implies provisioning even when the marker
 * is missing (D8), so a corrupt or tampered set withholds rather than passing.
 * @returns {{state: 'ok'|'stale'|'unprovisioned'|'error', action: 'redact'|'pass'|'withhold',
 *   code?: string, warning?: string, enabled: boolean, generatedAtMs?: number, count?: number,
 *   libDigest?: string|null, claudeVersions?: string[]|null, matcher?: {has(token: string): boolean}}}
 */
export function readHostSet(dir = defaultRedactionDir(), { now = Date.now() } = {}) {
  // D8: a present set file, valid or not, means the node was provisioned.
  if (hasProvisionedMarker(dir) || hasSetFile(dir)) return verifyHostSet(dir, now);
  return { state: 'unprovisioned', action: 'pass', warning: 'redaction_unprovisioned', enabled: true };
}

function hasSetFile(dir) {
  try {
    fs.lstatSync(path.join(dir, HOST_FP_FILE));
    return true;
  } catch {
    return false;
  }
}

/** Reads and verifies the set and applies the state table rows for a provisioned node. */
function verifyHostSet(dir, now) {
  let key;
  try {
    key = readHostKey(dir);
  } catch {
    return withhold('key_bad');
  }
  if (!key) return withhold('key_missing');
  const { doc, error } = readDocument(dir);
  if (error) return withhold(error);
  if (!macEquals(doc.mac, bodyMac(key, doc.body))) return withhold('set_mac_bad');
  const body = parseBody(doc.body);
  if (!body || body.generatedAtMs - now > MAX_FUTURE_SKEW_MS) return withhold('set_corrupt');
  const base = {
    action: 'redact', enabled: switchEnabled(key, body), generatedAtMs: body.generatedAtMs,
    count: body.fingerprints.length, matcher: createFingerprintMatcher(key, body.fingerprints),
    libDigest: isLibDigest(body.hookLibDigest) ? body.hookLibDigest : null,
    claudeVersions: versionList(body.claudeVerifiedVersions) ? body.claudeVerifiedVersions : null,
  };
  if (now - body.generatedAtMs > STALE_AFTER_MS) return { ...base, state: 'stale', warning: 'redaction_stale' };
  return { ...base, state: 'ok' };
}
