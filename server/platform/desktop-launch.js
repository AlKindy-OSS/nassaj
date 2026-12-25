/** Desktop activation order (ADR-276 D2): checks, exclusive data directory, launcher channel, database version. */
import fs from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';

import { resolveDatabaseFilePath } from '../modules/database/database-path.js';

import { markDatabasePreparation, needsDatabasePreparation, prepareDesktopDatabase } from './desktop-database-guard.js';
import { announceDesktopPreparation, connectLauncherChannel } from './desktop-launcher-channel.js';
import { activateDesktopProfile, assertDesktopEnvironment, assertDesktopLaunch } from './desktop-profile.js';

const LOCK_FILE = 'desktop-instance.lock';
/** A predecessor that just died may release its lock a moment later (Windows frees it asynchronously). */
const LOCK_WAIT_MS = 5_000;

/**
 * Hold the data directory for the whole life of this process (C3). The OS releases the lock when
 * the process dies, however it dies, so obtaining it proves that the previous server is dead.
 * Nothing else may open this file: on POSIX, closing any descriptor of it here drops the lock.
 */
export function lockDataDirectory(directory, { waitMs = LOCK_WAIT_MS } = {}) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const lock = new Database(path.join(directory, LOCK_FILE), { timeout: waitMs });
    try {
        lock.pragma('locking_mode = EXCLUSIVE');
        lock.exec('BEGIN EXCLUSIVE; COMMIT');
        return lock;
    } catch (error) {
        lock.close();
        if (error.code === 'SQLITE_BUSY') throw new Error('desktop_data_directory_locked', { cause: error });
        throw error;
    }
}

/** Start a desktop launch before `.env` is applied; the caller runs `activate` after it. */
export function beginDesktopLaunch({ projectPath, env = process.env }) {
    assertDesktopLaunch({ projectPath, env });
    // Read before `.env`: only the launcher can say that the user confirmed a rollback.
    const restore = env.NASSAJ_DESKTOP_RESTORE_DATABASE === '1';
    return {
        async activate() {
            assertDesktopEnvironment(env);
            const databasePath = resolveDatabaseFilePath(env);
            activateDesktopProfile({ dataLock: lockDataDirectory(path.dirname(databasePath)) });
            connectLauncherChannel();
            const { version } = JSON.parse(fs.readFileSync(path.join(projectPath, 'package.json'), 'utf8'));
            const request = { databasePath, appVersion: version, restore };
            if (needsDatabasePreparation(request)) {
                await announceDesktopPreparation({ finished: markDatabasePreparation(databasePath) });
            }
            prepareDesktopDatabase(request);
        },
    };
}
