/**
 * ADR-257 §1 (S8): carry the live `node_modules` over an activation whose
 * dependencies are unchanged, instead of exchanging it.
 *
 * `planDependencyCarry` decides; it never throws, and every miss, doubt or
 * error is a bounded reason code that means "exchange as today". The proofs
 * re-check a carried plan later (before the handoff, after boot, in recovery)
 * and throw `dependency_carry_changed` on any difference.
 */
import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { hashTree, statTree } from './source-update-tree-identity.mjs';

/** The capability a candidate server tree declares when its boot code verifies a carry (condition 6). */
export const CARRY_CAPABILITY = 'dependency-carry/v1';
/** Owner decision 3: a tree carried this many times is exchanged on the next update. */
export const CARRY_MAX_COUNT = 10;
/** Owner decision 3: a tree whose full hash is this old is exchanged on the next update. */
export const CARRY_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
/** The generation names an activation exchanges when it carries `node_modules`. */
export const CARRY_GENERATION_NAMES = Object.freeze(['server', 'client']);

const DEPENDENCY_KEY_SCHEMA = 'nassaj-dependency-key/v1';
const SHA256 = /^[0-9a-f]{64}$/;
/** The carried plan a receipt keeps (pinned with the capability by the S8 guard test). */
export const CARRIED_KEYS = Object.freeze(['bootId', 'dev', 'files', 'fingerprintSha256', 'ino', 'originTransactionId', 'sha256']);

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const exactKeys = (value, keys) => isObject(value) && Object.keys(value).sort().join() === [...keys].sort().join();

/**
 * Condition 1 and the emergency switch: `NASSAJ_UPDATE_STAT_PROOFS=0` turns
 * every stat proof off on this node; any other value, or none, leaves them on.
 * @param {Record<string, string|undefined>} [env]
 * @returns {boolean}
 */
export function statProofsEnabled(env = process.env) {
    return env?.NASSAJ_UPDATE_STAT_PROOFS !== '0';
}

/** The builder-sealed key of a manifest, or null (D1: only an exact v1 key counts). */
function sealedKey(value) {
    return exactKeys(value, ['schema', 'sha256']) && value.schema === DEPENDENCY_KEY_SCHEMA && SHA256.test(value.sha256)
        ? value : null;
}

/** Condition 6: the candidate server tree declares `dependency-carry/v1`. */
function declaresCarry(serverDirectory) {
    try {
        const provenance = JSON.parse(readFileSync(path.join(serverDirectory, 'BUILD_PROVENANCE.json'), 'utf8'));
        return Array.isArray(provenance?.updateCapabilities) && provenance.updateCapabilities.includes(CARRY_CAPABILITY);
    } catch { return false; }
}

/** Conditions 1–3: switch, release mode without localSource, a record of this boot. */
function originRefusal({ env, updateMode, manifest, liveRecord, bootId }) {
    if (!statProofsEnabled(env)) return 'disabled';
    if (updateMode !== 'release') return 'local_main';
    if (!isObject(manifest) || Object.hasOwn(manifest, 'localSource')) return 'local_source';
    if (!bootId) return 'boot_id_unreadable';
    if (!liveRecord?.record) return 'no_record';
    if (liveRecord.record.bootId !== bootId) return 'record_other_boot';
    if (!sealedKey(liveRecord.record.nodeModules?.dependencyKey)) return 'record_key_null';
    return null;
}

/** The carry-age cap (owner decision 3): count, then age; a future origin is a doubt. */
function ageRefusal(nodeModules, nowMs) {
    if (!(nodeModules.carriedCount < CARRY_MAX_COUNT)) return 'carry_age_count';
    const age = nowMs - nodeModules.originAtMs;
    return age >= 0 && age < CARRY_MAX_AGE_MS ? null : 'carry_age_days';
}

/** Condition 4: the live path names the recorded directory object. */
function sameDirectoryObject(directory, nodeModules) {
    const metadata = lstatSync(directory, { bigint: true });
    return metadata.isDirectory() && !metadata.isSymbolicLink()
        && String(metadata.dev) === nodeModules.dev && String(metadata.ino) === nodeModules.ino;
}

/** Condition 7: a stat walk of the live tree equals the recorded fingerprint, in this boot. */
function sameFingerprint(directory, fingerprint, bootId, statTreeFn) {
    const walked = statTreeFn(directory);
    return walked.bootId === bootId && walked.sha256 === fingerprint.sha256 && walked.entries === fingerprint.entries;
}

/** Conditions 1–6, the cap and (unless advisory) 7, in order; the first miss is the reason. */
function carryRefusal(input) {
    const origin = originRefusal(input);
    if (origin) return origin;
    const { nodeModules } = input.liveRecord.record;
    const age = ageRefusal(nodeModules, input.nowMs ?? Date.now());
    if (age) return age;
    if (!sameDirectoryObject(input.liveNodeModules, nodeModules)) return 'directory_moved';
    const key = sealedKey(input.manifest.dependencyKey);
    if (!key) return 'key_absent';
    if (key.sha256 !== nodeModules.dependencyKey.sha256) return 'key_mismatch';
    if (!declaresCarry(input.candidateServer)) return 'capability_absent';
    if (input.statWalk === false) return null;
    const walk = input.statTreeFn || ((directory) => statTree(directory));
    return sameFingerprint(input.liveNodeModules, nodeModules.fingerprint, input.bootId, walk) ? null : 'fingerprint_changed';
}

/** The plan a carried activation writes into its receipt before the first rename. */
function carriedPlan(record) {
    const { nodeModules } = record;
    return { originTransactionId: nodeModules.originTransactionId, sha256: nodeModules.sha256, files: nodeModules.files,
        dev: nodeModules.dev, ino: nodeModules.ino, fingerprintSha256: nodeModules.fingerprint.sha256,
        bootId: record.bootId };
}

/**
 * ADR-257 §1: decide whether this activation carries `node_modules`. Never throws.
 * @param {object} input
 * @param {Record<string, string|undefined>} input.env the process environment (condition 1)
 * @param {string} input.updateMode `resolveHostUpdateMode()`: only 'release' carries (condition 2)
 * @param {object} input.manifest the sealed candidate manifest (localSource, dependencyKey)
 * @param {string} input.candidateServer the candidate server tree (its BUILD_PROVENANCE.json)
 * @param {{jobId: string, record: object}|null} input.liveRecord `readLiveGenerationRecord()`
 * @param {string} input.liveNodeModules the live `node_modules` path
 * @param {string|null} input.bootId the current kernel boot id
 * @param {number} [input.nowMs] the clock of the age cap
 * @param {boolean} [input.statWalk] false at adoption (advisory, conditions 1–6 only)
 * @param {Function} [input.statTreeFn] test seam
 * @returns {{carry: true, carried: object}|{carry: false, reason: string}}
 */
export function planDependencyCarry(input) {
    try {
        const reason = carryRefusal(input);
        return reason ? { carry: false, reason } : { carry: true, carried: carriedPlan(input.liveRecord.record) };
    } catch {
        return { carry: false, reason: 'carry_check_failed' };
    }
}

/**
 * Validate a carried plan read back from an activation receipt.
 * @param {unknown} value
 * @returns {object|null} the plan, or null when it is not exactly one
 */
export function parseCarriedPlan(value) {
    return exactKeys(value, CARRIED_KEYS) && typeof value.originTransactionId === 'string' && value.originTransactionId
        && SHA256.test(value.sha256) && Number.isSafeInteger(value.files) && value.files >= 0
        && /^(0|[1-9][0-9]*)$/.test(value.dev) && /^(0|[1-9][0-9]*)$/.test(value.ino)
        && SHA256.test(value.fingerprintSha256) && typeof value.bootId === 'string' && value.bootId ? value : null;
}

function carryChanged() {
    return Object.assign(new Error('dependency_carry_changed'), { code: 'dependency_carry_changed' });
}

/** The record still vouches for exactly the carried tree and the candidate's key. */
function recordMatches({ carried, liveRecord, manifest }) {
    const nodeModules = liveRecord?.record?.nodeModules;
    const key = sealedKey(manifest?.dependencyKey);
    return Boolean(nodeModules && key) && liveRecord.record.bootId === carried.bootId
        && nodeModules.originTransactionId === carried.originTransactionId && nodeModules.sha256 === carried.sha256
        && nodeModules.files === carried.files && nodeModules.dev === carried.dev && nodeModules.ino === carried.ino
        && nodeModules.fingerprint.sha256 === carried.fingerprintSha256 && nodeModules.dependencyKey?.sha256 === key.sha256;
}

/**
 * Conditions 3–5 and 7 again, by stat, in the boot that planned the carry:
 * before the handoff and after a same-boot restart. Throws
 * `dependency_carry_changed` on any difference.
 * @param {{carried: object, liveRecord: object|null, manifest: object, liveNodeModules: string,
 *   bootId: string|null, statTreeFn?: Function}} input
 * @returns {{sha256: string, files: number}} the carried identity
 */
export function proveCarriedByStat({ carried, liveRecord, manifest, liveNodeModules, bootId, statTreeFn = statTree }) {
    if (!bootId || carried.bootId !== bootId || !recordMatches({ carried, liveRecord, manifest })) throw carryChanged();
    const { nodeModules } = liveRecord.record;
    if (!sameDirectoryObject(liveNodeModules, nodeModules)
        || !sameFingerprint(liveNodeModules, nodeModules.fingerprint, bootId, statTreeFn)) throw carryChanged();
    return { sha256: carried.sha256, files: carried.files };
}

/**
 * The full-hash proof (recovery, rollback, another boot, stat proofs off):
 * the live tree's content must equal the carried digest.
 * @param {{carried: object, liveNodeModules: string, hashTreeFn?: Function}} input
 * @returns {{sha256: string, files: number}}
 */
export function proveCarriedByHash({ carried, liveNodeModules, hashTreeFn = hashTree }) {
    const actual = hashTreeFn(liveNodeModules);
    if (actual.sha256 !== carried.sha256 || actual.files !== carried.files) throw carryChanged();
    return { sha256: carried.sha256, files: carried.files };
}

/**
 * The post-boot proof of a carried tree. In the boot that planned the carry,
 * with a record read back, it is the stat proof and never falls back (a record
 * that disagrees aborts startup, MANUAL). After a host restart, with no boot
 * id, with stat proofs off, or with no record to prove against (absent,
 * unparseable, the database unreadable), the full hash decides.
 * @param {object} input proveCarriedByStat input plus `env` and `hashTreeFn`
 * @returns {{identity: {sha256: string, files: number}, proof: 'stat'|'hash'}}
 */
export function proveCarriedAtBoot(input) {
    if (statProofsEnabled(input.env) && input.bootId && input.carried.bootId === input.bootId
        && input.liveRecord?.record) {
        return { identity: proveCarriedByStat(input), proof: 'stat' };
    }
    return { identity: proveCarriedByHash(input), proof: 'hash' };
}

/**
 * D3: the record a carried activation restates under its own job: the same
 * tree, boot and origin, `carried` true and one more carry counted.
 * @param {object} record the record the carry was proven against
 * @returns {object} a new record
 */
export function restateCarriedRecord(record) {
    return { ...record, nodeModules: { ...record.nodeModules, carried: true,
        carriedCount: record.nodeModules.carriedCount + 1 } };
}
