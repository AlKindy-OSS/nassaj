/**
 * Execute-only root executable attestation (ADR-143 amendment, ADR-265 D4). Builtin-only, because the
 * bootstrap startup closure imports it. One implementation for the bootstrap and the release readers.
 *
 * Owner decision 2026-12-18: an execute-only sudo (Fedora ships ---s--x--x) cannot be hashed by a
 * non-root uid, so the sudo key alone is admitted on metadata only root can produce. Callers run their
 * own pre-open checks first; this helper repeats the root checks it relies on (exact realpath, a
 * root-owned regular executable that group/other cannot write, a root-owned non-symlink ancestor chain
 * that group/other cannot write), then requires the setuid bit and an unchanged second lstat plus
 * realpath. Node exposes no O_PATH, so this is lstat plus realpath. The recheck guards only the check
 * window; binding at exec time rests on the root-owned ancestor chain, as it does on the hash path.
 * Replacing such a binary already requires root. Every other file stays hash-mandatory.
 */
import fs from 'node:fs';
import path from 'node:path';

export const EXECUTE_ONLY_ATTESTATION = 'execute-only-metadata/v1';
// Sorted, so a record survives the canonical (sorted-key) JSON of the configs byte for byte.
const METADATA_KEYS = Object.freeze(['ctimeMs', 'dev', 'gid', 'ino', 'mode', 'mtimeMs', 'size', 'uid']);

function rootAncestorsSafe(file) {
    for (let parent = path.dirname(file); ; parent = path.dirname(parent)) {
        const info = fs.lstatSync(parent);
        if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== 0 || info.mode & 0o022) return false;
        if (parent === path.dirname(parent)) return true;
    }
}

/**
 * Attest an unreadable root executable from its pre-open lstat `before`.
 * `errors` names the caller's refusal codes: `{ unsafe, notSetuid, changed }`.
 * Returns a frozen `{ attestation, metadata }`; throws on any failed check.
 */
export function attestExecuteOnlyExecutable(file, before, errors) {
    if (!path.isAbsolute(file) || fs.realpathSync(file) !== file || !before.isFile() || before.isSymbolicLink()
        || before.uid !== 0 || before.mode & 0o022 || !(before.mode & 0o111) || !rootAncestorsSafe(file)) throw Error(errors.unsafe);
    if (!(before.mode & 0o4000)) throw Error(errors.notSetuid);
    const after = fs.lstatSync(file);
    if (fs.realpathSync(file) !== file || METADATA_KEYS.some(key => after[key] !== before[key])) throw Error(errors.changed);
    return Object.freeze({ attestation: EXECUTE_ONLY_ATTESTATION,
        metadata: Object.freeze(Object.fromEntries(METADATA_KEYS.map(key => [key, before[key]]))) });
}

/**
 * Open `file` read-only without following a symlink. Only when `attestation` is given (the sudo key)
 * and the open alone fails with EACCES is the file attested instead: returns `{ fd: null, attested }`.
 * Otherwise an EACCES open throws `unreadable` when given, and any other failure surfaces as itself.
 */
export function openOrAttestRootFile(file, before, attestation = null, unreadable = null) {
    try {
        return { fd: fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW) };
    } catch (error) {
        if (error.code !== 'EACCES') throw error;
        if (attestation) return { fd: null, attested: attestExecuteOnlyExecutable(file, before, attestation) };
        if (unreadable) throw Error(unreadable);
        throw error;
    }
}
