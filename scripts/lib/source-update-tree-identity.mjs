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

/** Aggregate a deterministic identity without writing a giant per-file manifest. */
export function hashTree(directory) {
    const root = realDirectory(directory, 'Candidate tree');
    const records = [];
    function walk(current) {
        for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
            const full = path.join(current, entry.name);
            const relative = path.relative(root, full).split(path.sep).join('/');
            if (entry.isDirectory()) walk(full);
            else if (entry.isFile()) {
                const metadata = lstatSync(full);
                records.push([relative, `file:${metadata.mode & 0o777}:${metadata.size}`, sha256(readFileSync(full))]);
            }
            else if (entry.isSymbolicLink()) {
                const link = readlinkSync(full);
                const target = path.resolve(path.dirname(full), link);
                if (target !== root && !target.startsWith(`${root}${path.sep}`)) throw new Error(`Candidate symlink escapes its tree: ${relative}`);
                const metadata = lstatSync(full);
                records.push([relative, `link:${metadata.mode & 0o777}:${metadata.size}`, link]);
            } else throw new Error(`Candidate tree contains a special file: ${relative}`);
        }
    }
    walk(root);
    const hash = createHash('sha256');
    for (const record of records) for (const value of record) hash.update(String(value)).update('\0');
    return { sha256: hash.digest('hex'), files: records.length };
}


/** The collation locale `localeCompare` uses in this thread (the walk order depends on it). */
function collationLocale() {
    return new Intl.Collator().resolvedOptions().locale;
}

/** Hash one tree in a worker thread running this same module (the unchanged `hashTree`). */
function hashTreeInWorker(directory, locale) {
    return new Promise((resolve, reject) => {
        const worker = new Worker(new URL(import.meta.url), { workerData: { role: WORKER_ROLE, directory, locale } });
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
async function hashTreesInThreads({ directories, locale }) {
    if (collationLocale() !== locale) throw Object.assign(new Error('Tree hash collation locale differs.'), { refusal: false });
    const entries = Object.entries(directories);
    const identities = await Promise.all(entries.map(([, directory]) => hashTreeInWorker(directory, locale)));
    return Object.fromEntries(entries.map(([name], index) => [name, identities[index]]));
}

/** The longest one hash child may run; a hung child must not hold a closed gate. */
export const TREE_HASH_CHILD_TIMEOUT_MS = 300_000;

/**
 * Run the threads in a child process so the caller's memory, and its later forks, stay small.
 * A timeout kills the child and is final (`timedOut`); any other failure is not.
 */
function hashTreesInChild(directories, { timeoutMs = TREE_HASH_CHILD_TIMEOUT_MS, childCommand, locale } = {}) {
    return new Promise((resolve, reject) => {
        const input = JSON.stringify({ directories, locale: locale ?? collationLocale() });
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
 * @param {Record<string, string>} directories name -> tree directory
 * @param {{timeoutMs?: number, logger?: {warn: Function}, onFallback?: (reason: string) => void,
 *   childCommand?: string[], locale?: string}} [options] childCommand and locale are test seams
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
        return Object.fromEntries(entries.map(([name, directory]) => [name, hashTree(directory)]));
    }
}

if (!isMainThread && workerData?.role === WORKER_ROLE) {
    try { parentPort.postMessage({ ok: true, identity: hashTree(workerData.directory) }); } catch (error) {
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
