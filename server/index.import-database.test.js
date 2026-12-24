/**
 * ADR-283 §3.1: a failed update is returned only when its migrations never started,
 * and that promise is worth nothing if importing the application already wrote the
 * database. Here the real `server/index.js` is imported and started up to the mark,
 * on a migrated database that lacks tables a release may bring, as an updated node's does.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import Database from 'better-sqlite3';

const SERVER = fileURLToPath(new URL('.', import.meta.url));
const REACHED_THE_MARK = 77;
function run(home, source) {
    return spawnSync(process.execPath, [...process.execArgv.filter((arg) => !arg.startsWith('--test')),
        '--input-type=module', '--eval', source], {
        cwd: path.dirname(SERVER), encoding: 'utf8', timeout: 120_000, killSignal: 'SIGKILL',
        env: { ...process.env, HOME: home, DATABASE_PATH: path.join(home, 'db', 'nassaj.sqlite'),
            NODE_TEST_CONTEXT: undefined, SERVER_PORT: '0' },
    });
}

/** Schema and every row, read without opening the live file for writing. */
function dump(home) {
    const database = new Database(path.join(home, 'db', 'nassaj.sqlite'), { readonly: true });
    try {
        const schema = database.prepare('SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name').all();
        const tables = schema.filter(({ type, sql }) => type === 'table' && !/^CREATE VIRTUAL/i.test(sql || ''));
        return { schema, userVersion: database.pragma('user_version'),
            rows: Object.fromEntries(tables.map(({ name }) => [name, database.prepare(`SELECT * FROM "${name}"`).all()])) };
    } finally { database.close(); }
}

/** Every file below the private home except the database's own trio, by mode and content. */
function files(home, directory = home) {
    return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) return files(home, file);
        if (/nassaj\.sqlite(-wal|-shm)?$/.test(entry.name)) return [];
        const hash = entry.isFile() ? crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') : null;
        return [`${path.relative(home, file)} ${(fs.lstatSync(file).mode & 0o777).toString(8)} ${hash}`];
    }).sort();
}

test('importing the application and starting it up to the migrations mark writes neither the database nor the home', (t) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj-import-database-'));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    fs.mkdirSync(path.join(home, 'db'), { mode: 0o700 });
    // The import creates one row when it is absent: the signing secret. Every node that has served a
    // login holds it already (or sets JWT_SECRET), so it is part of the installed state, stated here.
    const database = JSON.stringify(new URL('./modules/database/index.js', import.meta.url).href);
    const prepared = run(home, `const { initializeDatabase, closeConnection, getConnection, appConfigDb } = await import(${database});
        await initializeDatabase(); appConfigDb.set('import-test', 'a row to keep');
        appConfigDb.set('jwt_secret', '${'ab'.repeat(64)}');
        const db = getConnection();
        db.pragma('foreign_keys = OFF');
        // Leave only the installed signing configuration. Even an unrelated CREATE at import must be visible.
        const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name != 'app_config' AND name NOT GLOB 'sqlite_*'").all();
        for (const { name } of tables) db.exec('DROP TABLE IF EXISTS "' + name.replaceAll('"', '""') + '"');
        closeConnection(); process.exit(0);`);
    assert.equal(prepared.status, 0, prepared.stderr);
    const before = { dump: dump(home), files: files(home) };
    assert.deepEqual(Object.keys(before.dump.rows).filter((name) => !name.startsWith('sqlite_')), ['app_config']);
    assert.ok(before.dump.rows.app_config.some(({ value }) => value === 'a row to keep'));

    const started = run(home, `globalThis[Symbol.for('nassaj.sourceUpdate.bootstrapOwnership.v1')] = {
            markMigrationsStarted() { process.exit(${REACHED_THE_MARK}); } };
        await import(${JSON.stringify(new URL('./index.js', import.meta.url).href)});`);
    assert.equal(started.status, REACHED_THE_MARK, `the start never reached the mark: ${started.stderr}`);
    assert.deepEqual({ dump: dump(home), files: files(home) }, before);
});
