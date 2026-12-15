/**
 * ADR-257 D2/D3 (S5): the live-generation record — which `node_modules` the
 * running process stands on, vouched for by a stat fingerprint taken in the
 * same pass as its full hash and bound to the kernel boot id.
 *
 * S5 builds, writes and reads it; nothing decides on it yet (S6/S8 do). Every
 * doubt therefore ends in "no record", which is always the full-hash path.
 */
import { createHash } from 'node:crypto';
import { lstatSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { TREE_STAT_SCHEMA, readBootId, statTree } from './source-update-tree-identity.mjs';

export const LIVE_GENERATIONS_SCHEMA = 'nassaj-live-generations/v1';
const DEPENDENCY_KEY_SCHEMA = 'nassaj-dependency-key/v1';
/** Racy rule (as in git's index): every change time at least this much older than the pass. */
const RACY_MARGIN_NS = 2_000_000_000n;
const NS_PER_MS = 1_000_000n;
const NS_PER_SECOND = 1_000_000_000n;
const PROBE_FILE = '.ctime-resolution-probe';
const SHA256 = /^[0-9a-f]{64}$/;
const DECIMAL = /^(0|[1-9][0-9]*)$/;
/** The `nodeModules` keys of a record (pinned with the carry capability by the S8 guard test). */
export const RECORD_KEYS = Object.freeze(['carried', 'carriedCount', 'dependencyKey', 'dev', 'files', 'fingerprint',
    'ino', 'originAtMs', 'originTransactionId', 'sha256']);

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const exactKeys = (value, keys) => isObject(value) && Object.keys(value).sort().join() === [...keys].sort().join();
const count = (value) => Number.isSafeInteger(value) && value >= 0;
const digest = (value) => createHash('sha256').update(value).digest('hex');

/**
 * ADR-257 D2 (L1): prove this filesystem keeps change times at sub-second
 * resolution. Three writes `intervalMs` apart to a probe file in `directory`;
 * each change time needs a non-zero sub-second part and the three must differ.
 * @param {string} directory the update control root (same filesystem as the generations)
 * @param {{writes?: number, intervalMs?: number, lstat?: Function}} [options] lstat is a test seam
 * @returns {Promise<{ok: boolean, code?: string, ctimesNs: string[]}>} never throws
 */
export async function probeCtimeResolution(directory, { writes = 3, intervalMs = 20, lstat = lstatSync } = {}) {
    const file = path.join(directory, PROBE_FILE);
    const ctimes = [];
    try {
        for (let index = 0; index < writes; index += 1) {
            if (index > 0) await delay(intervalMs);
            writeFileSync(file, String(index), { mode: 0o600 });
            ctimes.push(BigInt(lstat(file, { bigint: true }).ctimeNs));
        }
    } catch {
        return { ok: false, code: 'ctime_probe_failed', ctimesNs: ctimes.map(String) };
    } finally {
        rmSync(file, { force: true });
    }
    const ctimesNs = ctimes.map(String);
    if (ctimes.some((value) => value % NS_PER_SECOND === 0n)) return { ok: false, code: 'ctime_coarse', ctimesNs };
    if (new Set(ctimesNs).size !== ctimes.length) return { ok: false, code: 'ctime_static', ctimesNs };
    return { ok: true, ctimesNs };
}

/** The dependency key sealed in the origin manifest, or null (only the builder seals one, D1). */
function sealedDependencyKey(manifest) {
    const key = manifest?.dependencyKey;
    return exactKeys(key, ['schema', 'sha256']) && key.schema === DEPENDENCY_KEY_SCHEMA && SHA256.test(key.sha256)
        ? { schema: key.schema, sha256: key.sha256 } : null;
}

/** The first rule the pass breaks, or null: boot, racy rule, directory object, second walk. */
function passRefusal({ directory, pass, bootId, statTreeFn }) {
    if (!bootId) return 'boot_id_unreadable';
    if (pass.fingerprint?.bootId !== bootId) return 'fingerprint_other_boot';
    const startedAtNs = BigInt(pass.startedAtMs) * NS_PER_MS;
    if (BigInt(pass.fingerprint.maxCtimeNs) > startedAtNs - RACY_MARGIN_NS) return 'fingerprint_racy';
    const now = lstatSync(directory, { bigint: true });
    if (now.dev !== BigInt(pass.dev) || now.ino !== BigInt(pass.ino)) return 'directory_moved';
    const again = statTreeFn(directory);
    if (again.bootId !== bootId || again.sha256 !== pass.fingerprint.sha256 || again.entries !== pass.fingerprint.entries) {
        return 'fingerprint_changed';
    }
    return null;
}

/**
 * ADR-257 D3: build the record of an exchanged `node_modules` from the
 * post-boot full pass. Refused (no record) when the boot id is unreadable or
 * not the pass's, the probe fails, an entry changed less than 2 s before the
 * pass, the path names another directory object, or a second stat-only walk
 * differs.
 * @param {object} options
 * @param {string} options.directory the live `node_modules`
 * @param {{sha256: string, files: number, dev: bigint|string, ino: bigint|string,
 *   fingerprint: object, startedAtMs: number}} options.pass the post-boot pass
 * @param {{transactionId: string}} options.origin the activation that installed it
 * @param {object} [options.manifest] the origin candidate manifest (its sealed `dependencyKey`)
 * @param {string} options.controlRoot where the change-time probe writes
 * @param {string} [options.bootIdFile] test seam
 * @param {Function} [options.probe] test seam
 * @param {Function} [options.statTreeFn] test seam
 * @returns {Promise<{record: object}|{refused: string}>}
 */
export async function captureLiveGenerationRecord({
    directory, pass, origin, manifest = null, controlRoot, bootIdFile, probe = probeCtimeResolution,
    statTreeFn = (root) => statTree(root, { bootIdFile }),
}) {
    const bootId = readBootId(bootIdFile);
    if (!bootId) return { refused: 'boot_id_unreadable' };
    const probed = await probe(controlRoot);
    if (!probed.ok) return { refused: probed.code || 'ctime_probe_failed' };
    const refused = passRefusal({ directory, pass, bootId, statTreeFn });
    if (refused) return { refused };
    const { schema, sha256, entries } = pass.fingerprint;
    return { record: { schema: LIVE_GENERATIONS_SCHEMA, bootId, nodeModules: {
        carried: false, carriedCount: 0, originTransactionId: origin.transactionId, originAtMs: pass.startedAtMs,
        sha256: pass.sha256, files: pass.files, dev: String(pass.dev), ino: String(pass.ino),
        fingerprint: { schema, sha256, entries }, dependencyKey: sealedDependencyKey(manifest),
    } } };
}

/**
 * Validate a record read back from a receipt. Exact keys and types; anything
 * else is not a record.
 * @param {unknown} value
 * @returns {object|null} the record, or null
 */
export function parseLiveGenerationRecord(value) {
    if (!exactKeys(value, ['schema', 'bootId', 'nodeModules']) || value.schema !== LIVE_GENERATIONS_SCHEMA
        || typeof value.bootId !== 'string' || !value.bootId) return null;
    const nm = value.nodeModules;
    const valid = exactKeys(nm, RECORD_KEYS) && typeof nm.carried === 'boolean' && count(nm.carriedCount)
        && typeof nm.originTransactionId === 'string' && nm.originTransactionId.length > 0
        && Number.isSafeInteger(nm.originAtMs) && nm.originAtMs > 0 && SHA256.test(nm.sha256) && count(nm.files)
        && typeof nm.dev === 'string' && DECIMAL.test(nm.dev) && typeof nm.ino === 'string' && DECIMAL.test(nm.ino)
        && exactKeys(nm.fingerprint, ['schema', 'sha256', 'entries']) && nm.fingerprint.schema === TREE_STAT_SCHEMA
        && SHA256.test(nm.fingerprint.sha256) && count(nm.fingerprint.entries)
        && (nm.dependencyKey === null || sealedDependencyKey(nm) !== null);
    return valid ? value : null;
}

/** The job whose activation is the live one: the most recent `activated` job. */
function latestActivatedJob(jobs) {
    const activated = jobs.listCandidateRetentionReferences().filter((job) => job.state === 'activated');
    activated.sort((left, right) => String(left.completedAt ?? '').localeCompare(String(right.completedAt ?? ''))
        || left.rowOrder - right.rowOrder);
    return activated.at(-1) ?? null;
}

/** The record on the job's last `activated`/`done` receipt that carries one, if intact. */
function recordOfJob(receipts) {
    const row = [...receipts].reverse().find((receipt) => receipt.phase === 'activated' && receipt.kind === 'done'
        && typeof receipt.facts_json === 'string' && receipt.facts_json.includes('"liveGenerations"'));
    if (!row || digest(row.facts_json) !== row.facts_sha256) return null;
    try { return parseLiveGenerationRecord(JSON.parse(row.facts_json).liveGenerations); } catch { return null; }
}

/**
 * ADR-257 D3: the record of the most recent activated job, only when it was
 * taken in this boot. An older job is never consulted. Never throws.
 * @param {{jobs: {listCandidateRetentionReferences: Function, listReceipts: Function}, bootId: string|null}} options
 * @returns {{jobId: string, record: object}|null}
 */
export function readLiveGenerationRecord({ jobs, bootId }) {
    if (!bootId) return null;
    try {
        const job = latestActivatedJob(jobs);
        const record = job ? recordOfJob(jobs.listReceipts(job.id) || []) : null;
        return record && record.bootId === bootId ? { jobId: job.id, record } : null;
    } catch {
        return null;
    }
}

/**
 * ADR-257 D3 (L4): write the record as an additive fact on an `activated`/`done`
 * receipt and hand the stored receipt to `mirror` (the receipt directory). No
 * job field changes.
 * @param {{jobs: {appendActivationReceipt: Function}, identity: object, record: object,
 *   mirror?: (entry: object) => void}} options
 * @returns {object} the stored receipt
 */
export function appendLiveGenerationRecord({ jobs, identity, record, mirror }) {
    const stored = jobs.appendActivationReceipt(identity, 'activated', 'done', { liveGenerations: record });
    mirror?.({ sequence: stored.sequence, workerFence: stored.workerFence, phase: 'activated', kind: 'done',
        factsJson: stored.factsJson, factsSha256: stored.factsSha256 });
    return stored;
}

/**
 * Capture and write the record after an activation that exchanged
 * `node_modules`. Measurement-grade: any refusal or failure is logged once and
 * returns null; the activation is already complete and is not affected.
 * @param {object} options captureLiveGenerationRecord options plus `jobs`, `identity`, `mirror`, `logger`
 * @returns {Promise<object|null>} the record written, or null
 */
export async function recordLiveGeneration({ jobs, identity, mirror, logger = console, ...capture }) {
    try {
        const { record, refused } = await captureLiveGenerationRecord(capture);
        if (!record) {
            logger.info(`[source-update] no live-generation record (${refused})`);
            return null;
        }
        appendLiveGenerationRecord({ jobs, identity, record, mirror });
        return record;
    } catch (error) {
        logger.warn(`[source-update] live-generation record failed (${String(error?.message || error).slice(0, 200)})`);
        return null;
    }
}
