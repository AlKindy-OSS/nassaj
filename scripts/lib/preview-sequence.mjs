#!/usr/bin/env node
/**
 * B-1315: the single allocator for preview event sequence numbers.
 *
 * Every writer (the commit arbiter, update-button waiters, local-main preparation) reserves through
 * `reservePreviewSequence` while holding the preview event mutation lock (flock EX on
 * `<common git dir>/nassaj-preview-event-mutation.lock`). The number is
 * max(sequence.json.last, control records, event refs) + 1 and is persisted to sequence.json before
 * it is returned, so sequence.json is the monotonic floor: pruning control records or refs never
 * lowers it.
 *
 * Repair for PREVIEW_SEQUENCE_STATE_CORRUPT (sequence.json unreadable or not `{schema:1,last:N}`):
 * every reservation, including the update button, fails closed until an operator replaces the file.
 * Under the event lock, write `{"schema":1,"last":N}` where N is at least the highest sequence ever
 * issued: the largest of the old file's readable `last`, every
 * `nassaj-preview-oid-event-control-<seq>.json` name, every `refs/nassaj/previews/v1/events/<seq>/`
 * ref and every `sequence` in `nassaj/commit-arbiter/cutovers/*.json` and `preview-replays/*.json`.
 * When unsure, add a margin (e.g. +1000); gaps are harmless, reuse is not. Keep the corrupt file
 * as `sequence.json.corrupt-<date>` for diagnosis.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { hardenGitArgs } from '../../shared/git-safety.js';
import { commonGitDir } from '../git-control-root.mjs';

export const PREVIEW_SEQUENCE_STATE_CORRUPT = 'preview_sequence_state_corrupt';
export const PREVIEW_SEQUENCE_STATE_UNSAFE = 'preview_sequence_state_unsafe';
export const PREVIEW_SEQUENCE_EXHAUSTED = 'preview_sequence_exhausted';
export const PREVIEW_SEQUENCE_LOCK_TIMEOUT = 'preview_sequence_lock_timeout';
/** Bounded wait for the event lock when the arbiter reserves from a child process (review M6). */
export const PREVIEW_SEQUENCE_LOCK_WAIT_SECONDS = 10;

const EVENT_REF = /^refs\/nassaj\/previews\/v1\/events\/(\d{16})\/(?:event|client|server)$/;
const CONTROL_RECORD = /^nassaj-preview-oid-event-control-(\d{16})\.json$/;

const fail = (code, detail = '') => { throw Object.assign(new Error(detail ? `${code}: ${detail}` : code), { code }); };

/** Directory shared by the arbiter and the control writers: `<common git dir>/nassaj/commit-arbiter`. */
export function previewSequenceStateDir(root) {
    const common = commonGitDir(root);
    let directory = common;
    for (const part of ['nassaj', 'commit-arbiter']) {
        directory = path.join(directory, part);
        const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
        if (!stat) fs.mkdirSync(directory, { mode: 0o700 });
        else if (!stat.isDirectory() || stat.isSymbolicLink()) fail(PREVIEW_SEQUENCE_STATE_UNSAFE, directory);
    }
    return directory;
}

/** Highest sequence named by any preview event ref; malformed names fail closed. */
export function previewEventHighwater(root) {
    const result = spawnSync('git', hardenGitArgs(['for-each-ref', '--format=%(refname)', 'refs/nassaj/previews/v1/events/']),
        { cwd: root, encoding: 'utf8' });
    if (result.status !== 0) throw new Error(`cannot list preview event refs: ${String(result.stderr || '').trim()}`);
    const output = result.stdout.trim();
    let highwater = 0;
    for (const ref of output ? output.split('\n') : []) {
        const match = ref.match(EVENT_REF);
        if (!match) throw new Error(`malformed preview event ref: ${ref}`);
        highwater = Math.max(highwater, Number(match[1]));
    }
    return highwater;
}

/** Highest sequence named by a control record file; the name is the record's identity. */
function controlRecordHighwater(root) {
    return fs.readdirSync(commonGitDir(root)).reduce((highest, name) => {
        const match = name.match(CONTROL_RECORD);
        return match ? Math.max(highest, Number(match[1])) : highest;
    }, 0);
}

function readFloor(file) {
    let text;
    try { text = fs.readFileSync(file, { encoding: 'utf8', flag: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW }); }
    catch (error) {
        if (error.code === 'ENOENT') return 0;
        if (error.code === 'ELOOP') fail(PREVIEW_SEQUENCE_STATE_UNSAFE, file);
        throw error;
    }
    let state;
    try { state = JSON.parse(text); } catch { fail(PREVIEW_SEQUENCE_STATE_CORRUPT, `${file} is not JSON; see repair note in scripts/lib/preview-sequence.mjs`); }
    if (state?.schema !== 1 || !Number.isSafeInteger(state.last) || state.last < 0) {
        fail(PREVIEW_SEQUENCE_STATE_CORRUPT, `${file} is not {schema:1,last:N}; see repair note in scripts/lib/preview-sequence.mjs`);
    }
    return state.last;
}

function writeFloor(file, last) {
    const temporary = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
    const descriptor = fs.openSync(temporary, 'wx', 0o600);
    try { fs.writeFileSync(descriptor, `${JSON.stringify({ schema: 1, last }, null, 2)}\n`); fs.fsyncSync(descriptor); }
    finally { fs.closeSync(descriptor); }
    fs.renameSync(temporary, file);
    const directory = fs.openSync(path.dirname(file), 'r');
    try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
}

/**
 * Reserve and persist the next preview sequence. The caller MUST hold the preview event mutation
 * lock; this function takes no lock itself so in-process holders cannot deadlock on it.
 */
export function reservePreviewSequence(root) {
    const file = path.join(previewSequenceStateDir(root), 'sequence.json');
    const sequence = Math.max(readFloor(file), controlRecordHighwater(root), previewEventHighwater(root)) + 1;
    if (!Number.isSafeInteger(sequence)) fail(PREVIEW_SEQUENCE_EXHAUSTED);
    writeFloor(file, sequence);
    return sequence;
}

/** CLI for synchronous callers that wrap it in `flock -x -w <s> <event lock>`: prints the number. */
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try {
        process.stdout.write(`${reservePreviewSequence(process.argv[2] || process.cwd())}\n`);
    } catch (error) {
        process.stderr.write(`${error.code || 'preview_sequence_failed'}\n${error.message}\n`);
        process.exitCode = 2;
    }
}
