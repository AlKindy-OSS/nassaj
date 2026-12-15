/** Deterministic filesystem identity shared by candidate builds and runtime activation. */
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readlinkSync, realpathSync, readdirSync } from 'node:fs';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';

const WORKER_ROLE = 'nassaj-source-update-tree-hash/v1';
const CHILD_FLAG = '--nassaj-hash-trees';
/** This file's path; read lazily (a CommonJS-transformed copy has no import.meta.url). */
const moduleFile = () => fileURLToPath(import.meta.url);

function sha256(value) {
    return createHash('sha256').update(value).digest('hex');
}
function realDirectory(directory, label) {
    const resolved = realpathSync(directory);
    const metadata = lstatSync(resolved);
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw new Error(`${label} must be a real directory.`);
    return resolved;
}

/** ADR-257 D2: the schema of a stat fingerprint. */
export const TREE_STAT_SCHEMA = 'nassaj-tree-stat/v1';
const BOOT_ID_FILE = '/proc/sys/kernel/random/boot_id';

/**
 * ADR-257 D2 (H2): the kernel boot id, or null when it cannot be read. A
 * fingerprint is usable only within the boot that took it.
 * @param {string} [file] test seam
 * @returns {string|null}
 */
export function readBootId(file = BOOT_ID_FILE) {
    try { return readFileSync(file, 'utf8').trim() || null; } catch { return null; }
}

/**
 * The stat fields of one fingerprint record, in order, between the relative
 * path and kind and a link's target (pinned with the carry capability by the
 * S8 guard test).
 */
export const STAT_RECORD_FIELDS = Object.freeze(['mode', 'uid', 'gid', 'size', 'mtimeNs', 'ctimeNs', 'ino']);
/** Where the change time sits in a record (relative path and kind come first). */
const CTIME_INDEX = 2 + STAT_RECORD_FIELDS.indexOf('ctimeNs');

/** One fingerprint record: every stat field a write moves, plus a link's target. */
function statRecord(relative, metadata, target) {
    const kind = metadata.isDirectory() ? 'dir' : (metadata.isSymbolicLink() ? 'link' : 'file');
    return [relative, kind, ...STAT_RECORD_FIELDS.map((field) => metadata[field]), target]
        .map((value) => (value === null ? null : String(value)));
}

/** Code-point order (UTF-8 byte order), independent of the locale. */
const byCodePoint = (left, right) => Buffer.compare(Buffer.from(left[0]), Buffer.from(right[0]));

/** Seal the collected stat records into the D2 fingerprint. */
function sealFingerprint(records, bootId) {
    records.sort(byCodePoint);
    const hash = createHash('sha256');
    let maxCtimeNs = 0n;
    for (const record of records) {
        hash.update(`${JSON.stringify(record)}\n`);
        if (BigInt(record[CTIME_INDEX]) > maxCtimeNs) maxCtimeNs = BigInt(record[CTIME_INDEX]);
    }
    return { schema: TREE_STAT_SCHEMA, sha256: hash.digest('hex'), entries: records.length,
        maxCtimeNs: String(maxCtimeNs), bootId };
}

/** The target of an in-tree symlink; one that leaves the tree is refused. */
function inTreeLink(root, full, relative) {
    const link = readlinkSync(full);
    const target = path.resolve(path.dirname(full), link);
    if (target !== root && !target.startsWith(`${root}${path.sep}`)) throw new Error(`Candidate symlink escapes its tree: ${relative}`);
    return link;
}

/**
 * Walk a tree once. Each file is `lstat`ed just before it is read; `stats`
 * (when given) collects the D2 record of every entry, directories included.
 */
function walkTree(root, { records, stats }) {
    const bigint = Boolean(stats);
    const visit = (current) => {
        for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
            const full = path.join(current, entry.name);
            const relative = path.relative(root, full).split(path.sep).join('/');
            if (!entry.isDirectory() && !entry.isFile() && !entry.isSymbolicLink()) {
                throw new Error(`Candidate tree contains a special file: ${relative}`);
            }
            const link = entry.isSymbolicLink() ? inTreeLink(root, full, relative) : null;
            // A directory needs no lstat for the content digest, only for the fingerprint.
            const metadata = entry.isDirectory() && !stats ? null : lstatSync(full, { bigint });
            if (stats) stats.push(statRecord(relative, metadata, link));
            if (entry.isDirectory()) { visit(full); continue; }
            const shape = `${Number(metadata.mode) & 0o777}:${Number(metadata.size)}`;
            if (entry.isFile()) records.push([relative, `file:${shape}`, sha256(readFileSync(full))]);
            else records.push([relative, `link:${shape}`, link]);
        }
    };
    visit(root);
}

/**
 * Aggregate a deterministic identity without writing a giant per-file manifest.
 * ADR-257 D2: with `withStat`, the same pass also returns the stat fingerprint
 * (`fingerprint`) built from the `lstat` taken before each read; the content
 * digest is byte-identical with and without the option.
 * @param {string} directory
 * @param {{withStat?: boolean, bootIdFile?: string}} [options]
 * @returns {{sha256: string, files: number, fingerprint?: object}}
 */
export function hashTree(directory, { withStat = false, bootIdFile } = {}) {
    const root = realDirectory(directory, 'Candidate tree');
    const bootId = withStat ? readBootId(bootIdFile) : null;
    const records = [];
    const stats = withStat ? [] : null;
    walkTree(root, { records, stats });
    const hash = createHash('sha256');
    for (const record of records) for (const value of record) hash.update(String(value)).update('\0');
    const identity = { sha256: hash.digest('hex'), files: records.length };
    return withStat ? { ...identity, fingerprint: sealFingerprint(stats, bootId) } : identity;
}

/**
 * ADR-257 D2: a stat-only walk. One record per entry below the root (path,
 * kind, mode, uid, gid, size, mtimeNs, ctimeNs, inode, link target), ordered
 * by code point; the root's own record is left out (a rename changes it, and
 * `(dev, ino)` binds it). Reads no file content.
 * @param {string} directory
 * @param {{bootIdFile?: string}} [options] bootIdFile is a test seam
 * @returns {{schema: string, sha256: string, entries: number, maxCtimeNs: string, bootId: string|null}}
 */
export function statTree(directory, { bootIdFile } = {}) {
    const root = realDirectory(directory, 'Candidate tree');
    const bootId = readBootId(bootIdFile);
    const records = [];
    const visit = (current) => {
        for (const name of readdirSync(current)) {
            const full = path.join(current, name);
            const relative = path.relative(root, full).split(path.sep).join('/');
            const metadata = lstatSync(full, { bigint: true });
            if (!metadata.isDirectory() && !metadata.isFile() && !metadata.isSymbolicLink()) {
                throw new Error(`Candidate tree contains a special file: ${relative}`);
            }
            records.push(statRecord(relative, metadata, metadata.isSymbolicLink() ? inTreeLink(root, full, relative) : null));
            if (metadata.isDirectory()) visit(full);
        }
    };
    visit(root);
    return sealFingerprint(records, bootId);
}

/** The collation locale `localeCompare` uses in this thread (the walk order depends on it). */
function collationLocale() {
    return new Intl.Collator().resolvedOptions().locale;
}

/** Hash one tree in a worker thread running this same module (the unchanged `hashTree`). */
function hashTreeInWorker(directory, locale, withStat) {
    return new Promise((resolve, reject) => {
        const worker = new Worker(new URL(import.meta.url), { workerData: { role: WORKER_ROLE, directory, locale, withStat } });
        let settled = false;
        const settle = (callback, value) => { if (!settled) { settled = true; callback(value); } };
        worker.once('message', (message) => {
            if (message?.ok) settle(resolve, message.identity);
            else settle(reject, Object.assign(new Error(message?.error || 'Tree hash worker failed.'), { refusal: message?.refusal === true }));
        });
        worker.once('error', (error) => settle(reject, error));
        worker.once('exit', (code) => settle(reject, new Error(`Tree hash worker exited ${code} without a digest.`)));
    });
}

/** Child-process body: every tree in its own worker thread, under the parent's collation locale. */
async function hashTreesInThreads({ directories, locale, withStat = [] }) {
    if (collationLocale() !== locale) throw Object.assign(new Error('Tree hash collation locale differs.'), { refusal: false });
    const entries = Object.entries(directories);
    const identities = await Promise.all(entries.map(([name, directory]) =>
        hashTreeInWorker(directory, locale, withStat.includes(name))));
    return Object.fromEntries(entries.map(([name], index) => [name, identities[index]]));
}

/** The longest one hash child may run; a hung child must not hold a closed gate. */
export const TREE_HASH_CHILD_TIMEOUT_MS = 300_000;

/**
 * Run the threads in a child process so the caller's memory, and its later forks, stay small.
 * A timeout kills the child and is final (`timedOut`); any other failure is not.
 */
function hashTreesInChild(directories, { timeoutMs = TREE_HASH_CHILD_TIMEOUT_MS, childCommand, locale, withStat = [] } = {}) {
    return new Promise((resolve, reject) => {
        const input = JSON.stringify({ directories, locale: locale ?? collationLocale(), withStat });
        const [file, ...args] = childCommand ?? [process.execPath, moduleFile(), CHILD_FLAG, input];
        execFile(file, args, { maxBuffer: 1024 * 1024, encoding: 'utf8', timeout: timeoutMs, killSignal: 'SIGKILL' },
            (error, stdout) => {
                if (error?.killed) {
                    reject(Object.assign(new Error('Tree hash child timed out.'), { timedOut: true }));
                    return;
                }
                let reply = null;
                try { reply = JSON.parse(stdout); } catch { /* no reply: treated as a worker failure */ }
                const complete = reply?.ok && Object.keys(directories).every((name) => reply.identities?.[name]);
                if (complete) resolve(reply.identities);
                else reject(Object.assign(new Error(reply?.error || error?.message || 'Tree hash child gave no digest.'),
                    { refusal: reply?.refusal === true }));
            });
    });
}

/**
 * ADR-252 S1 (M1, L1): hash several trees at once, off the caller's event
 * loop: one child process, one worker thread per tree inside it. Each worker
 * runs the unchanged `hashTree` under the caller's collation locale (checked),
 * so a digest is byte-identical to the main-thread one. The child keeps the
 * hashing memory out of the caller, whose every later fork (git per source
 * path) would otherwise pay for it.
 *
 * Outcomes (qa-critic M1/M2/L1): a refusal by `hashTree` itself (special file,
 * escaping symlink) and a child past `timeoutMs` (killed with SIGKILL) THROW;
 * any other child failure (no output, non-JSON, a missing digest, a locale
 * mismatch) falls back to a full synchronous hash here, logs one warning and
 * calls `onFallback(reason)`. A digest is never missing and never skipped.
 * ADR-257 D2: a tree named in `withStat` also returns its stat fingerprint from
 * the same pass (`hashTree(dir, { withStat: true })`); its digest is unchanged.
 * @param {Record<string, string>} directories name -> tree directory
 * @param {{timeoutMs?: number, logger?: {warn: Function}, onFallback?: (reason: string) => void,
 *   childCommand?: string[], locale?: string, withStat?: string[]}} [options] childCommand and locale
 *   are test seams
 * @returns {Promise<Record<string, {sha256: string, files: number}>>}
 */
export async function hashTreesInParallel(directories, options = {}) {
    const entries = Object.entries(directories);
    if (!entries.length) return {};
    try { return await hashTreesInChild(directories, options); } catch (error) {
        if (error?.refusal || error?.timedOut) throw new Error(error.message);
        const reason = String(error?.message || 'tree_hash_child_failed').slice(0, 200);
        (options.logger ?? console).warn(`[source-update] tree hash child failed (${reason}); hashing in full on this thread`);
        options.onFallback?.(reason);
        const withStat = options.withStat ?? [];
        return Object.fromEntries(entries.map(([name, directory]) =>
            [name, hashTree(directory, { withStat: withStat.includes(name) })]));
    }
}

if (!isMainThread && workerData?.role === WORKER_ROLE) {
    try {
        parentPort.postMessage({ ok: true, identity: hashTree(workerData.directory, { withStat: workerData.withStat === true }) });
    } catch (error) {
        parentPort.postMessage({ ok: false, refusal: true, error: String(error?.message || error) });
    }
} else if (isMainThread && process.argv[2] === CHILD_FLAG && process.argv[1] === moduleFile()) {
    // No top-level await: some consumers load this module through a CommonJS transform.
    Promise.resolve().then(() => hashTreesInThreads(JSON.parse(process.argv[3]))).then(
        (identities) => process.stdout.write(`${JSON.stringify({ ok: true, identities })}\n`),
        (error) => process.stdout.write(`${JSON.stringify({
            ok: false, refusal: error?.refusal === true, error: String(error?.message || error),
        })}\n`),
    );
}
