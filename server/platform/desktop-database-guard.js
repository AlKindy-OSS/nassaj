/**
 * Schema safety of the desktop edition (ADR-276 D2). The app is updated by an installer, so the
 * version that last opened the database is stamped inside it (`user_version`), before any migration:
 * an interrupted migration already counts as the newer version. Runs under the data directory lock,
 * before the application opens the database.
 *
 * Newer app: copy first, with the version it came from in a record beside it. Older app: refuse by
 * name; when the user confirmed a rollback in the launcher, put back the copy of exactly this
 * version and keep the newer database aside. Nothing is deleted except the oldest copies.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';

import { parseNassajReleaseVersion } from '../../shared/release-version-policy.js';
import {
    assertSecureBackupDirectory, assertSecureBackupFile, currentOwnerUid, verifySqliteIntegrity,
} from '../modules/database/sqlite-backup-core.js';

import { fsyncPath } from './owner-only.js';

export const DATABASE_BACKUPS = 'database-backups';
/** Exists from the start of a preparation until its migrations are done, so an interrupted one is known. */
const PREPARATION_MARK = 'desktop-preparing';
const BACKUPS_KEPT = 3;
const ERROR_PREFIX = 'desktop_database_backup';
/** Bits of each version part; C <= 64 and D <= 999 are the ADR-276 D6 limits. The sum fits `user_version`. */
const PART_BITS = [5, 7, 7, 10];
const PART_LIMITS = [31, 127, 64, 999];

function encodeVersion(version) {
    const parts = parseNassajReleaseVersion(version);
    if (!parts || parts.some((part, index) => part > PART_LIMITS[index])) throw new Error('desktop_app_version_invalid');
    return parts.reduce((stamp, part, index) => stamp * 2 ** PART_BITS[index] + part, 0);
}

/** Null for a database that no desktop version has stamped. */
function decodeVersion(stamp) {
    if (stamp <= 0) return null;
    let rest = stamp;
    const parts = [...PART_BITS].reverse().map((bits) => {
        const part = rest % 2 ** bits;
        rest = Math.floor(rest / 2 ** bits);
        return part;
    });
    return parts.reverse().join('.');
}

function withDatabase(file, options, work) {
    const database = new Database(file, options);
    try { return work(database); } finally { database.close(); }
}

const readStamp = (file) => withDatabase(file, { readonly: true, fileMustExist: true },
    (database) => database.pragma('user_version', { simple: true }));

function writeStamp(file, stamp) {
    withDatabase(file, {}, (database) => { database.pragma(`user_version = ${stamp}`); });
}

function backupDirectory(databasePath) {
    const parent = fs.realpathSync(path.dirname(databasePath));
    const directory = path.join(parent, DATABASE_BACKUPS);
    if (!fs.existsSync(directory)) fs.mkdirSync(directory, { mode: 0o700 });
    assertSecureBackupDirectory(directory, parent, currentOwnerUid(ERROR_PREFIX), ERROR_PREFIX);
    return directory;
}

/** Null for a record that a crash or another program damaged: its copy does not count. */
function readRecord(file) {
    try {
        const { appVersion, createdAt } = JSON.parse(fs.readFileSync(file, 'utf8'));
        return Number.isSafeInteger(createdAt) ? { appVersion, createdAt } : null;
    } catch {
        return null;
    }
}

/** The complete copies, newest first; a copy without its record was interrupted and does not count. */
function listBackups(directory) {
    return fs.readdirSync(directory).filter((name) => name.endsWith('.json')).flatMap((name) => {
        const record = path.join(directory, name);
        const fields = readRecord(record);
        return fields ? [{ ...fields, record, copy: record.replace(/\.json$/, '.sqlite') }] : [];
    }).sort((left, right) => right.createdAt - left.createdAt);
}

/** The record vouches for its copy, so it appears under its name only once it is complete on the disk. */
function writeRecord(record, fields) {
    const incoming = `${record}.new`;
    fs.writeFileSync(incoming, `${JSON.stringify(fields)}\n`, { flag: 'wx' });
    fsyncPath(incoming);
    fs.renameSync(incoming, record);
}

function backUp(databasePath, appVersion) {
    const directory = backupDirectory(databasePath);
    const createdAt = Date.now();
    const base = path.join(directory, `${createdAt}-${appVersion ?? 'unknown'}-${randomBytes(4).toString('hex')}`);
    const copy = `${base}.sqlite`;
    const previousUmask = process.umask(0o077);
    try {
        withDatabase(databasePath, { fileMustExist: true }, (database) => database.prepare('VACUUM INTO ?').run(copy));
        assertSecureBackupFile(copy, directory, currentOwnerUid(ERROR_PREFIX), ERROR_PREFIX);
        fsyncPath(copy);
        if (!verifySqliteIntegrity(copy)) throw new Error('desktop_database_backup_damaged');
        writeRecord(`${base}.json`, { appVersion, createdAt });
    } catch (error) {
        for (const leftover of [copy, `${base}.json.new`]) fs.rmSync(leftover, { force: true });
        throw error;
    } finally {
        process.umask(previousUmask);
    }
    fsyncPath(directory);
    for (const old of listBackups(directory).slice(BACKUPS_KEPT)) {
        fs.rmSync(old.record);
        fs.rmSync(old.copy, { force: true });
    }
}

function isUsableCopy(backup, stamp) {
    try {
        return verifySqliteIntegrity(backup.copy) && readStamp(backup.copy) === stamp;
    } catch {
        return false;
    }
}

/** Fold the write-ahead log in, so the database is one file and no stale log meets the copy. */
function foldWriteAheadLog(databasePath) {
    let mode;
    try {
        mode = withDatabase(databasePath, { fileMustExist: true }, (database) => database.pragma('journal_mode = DELETE', { simple: true }));
    } catch (error) {
        throw new Error('desktop_database_in_use', { cause: error });
    }
    if (mode !== 'delete') throw new Error('desktop_database_in_use');
}

/** Swap in the newest intact copy of `appVersion`; the newer database stays beside it. */
function restore(databasePath, appVersion, newerVersion) {
    const stamp = encodeVersion(appVersion);
    const backup = listBackups(backupDirectory(databasePath))
        .find((candidate) => candidate.appVersion === appVersion && isUsableCopy(candidate, stamp));
    if (!backup) throw new Error('desktop_database_backup_missing');
    foldWriteAheadLog(databasePath);
    const aside = `${databasePath}.from-${newerVersion}-${Date.now()}`;
    fs.copyFileSync(databasePath, aside, fs.constants.COPYFILE_EXCL);
    fsyncPath(aside);
    const incoming = `${databasePath}.restoring`;
    fs.copyFileSync(backup.copy, incoming);
    fsyncPath(incoming);
    fsyncPath(path.dirname(databasePath));
    fs.renameSync(incoming, databasePath);
    fsyncPath(path.dirname(databasePath));
}

const preparationMark = (databasePath) => path.join(path.dirname(databasePath), PREPARATION_MARK);

/**
 * True when this start copies or migrates the database, which can take longer than a start may:
 * another version stamped it, or the last preparation did not finish. A start that will be refused
 * prepares nothing.
 */
export function needsDatabasePreparation({ databasePath, appVersion, restore: restoreConfirmed = false }) {
    if (!fs.existsSync(databasePath)) return false;
    const current = readStamp(databasePath);
    const stamp = encodeVersion(appVersion);
    if (current > stamp) return restoreConfirmed;
    return current < stamp || fs.existsSync(preparationMark(databasePath));
}

/** Note the preparation on the disk; the returned function removes the note once it is done. */
export function markDatabasePreparation(databasePath) {
    const mark = preparationMark(databasePath);
    fs.writeFileSync(mark, '');
    return () => fs.rmSync(mark, { force: true });
}

/**
 * Bring the database and `appVersion` together, or refuse the start by name. `restoreConfirmed`
 * is the user's answer in the launcher; without it an older app never touches a newer database.
 */
export function prepareDesktopDatabase({ databasePath, appVersion, restore: restoreConfirmed = false }) {
    const stamp = encodeVersion(appVersion);
    // An empty stamped file: the application creates its schema in it.
    if (!fs.existsSync(databasePath)) return writeStamp(databasePath, stamp);
    const current = readStamp(databasePath);
    if (current === stamp) return undefined;
    if (current > stamp) {
        if (!restoreConfirmed) throw new Error('desktop_database_newer_schema');
        return restore(databasePath, appVersion, decodeVersion(current));
    }
    try {
        backUp(databasePath, decodeVersion(current));
    } catch (error) {
        throw new Error('desktop_database_backup_failed', { cause: error });
    }
    return writeStamp(databasePath, stamp);
}
