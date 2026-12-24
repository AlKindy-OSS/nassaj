/** T-2255 (ADR-276 D2, schema safety): the desktop database and the app version move together. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import Database from 'better-sqlite3';

import { DATABASE_BACKUPS, prepareDesktopDatabase } from './desktop-database-guard.js';

/** A data directory whose database holds one note, written by `appVersion`. */
function installed(t, appVersion) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-database-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const databasePath = path.join(directory, 'nassaj.db');
    prepareDesktopDatabase({ databasePath, appVersion });
    const use = (work) => { const db = new Database(databasePath); try { return work(db); } finally { db.close(); } };
    use((db) => { db.pragma('journal_mode = WAL'); db.exec('CREATE TABLE notes(text)'); db.prepare('INSERT INTO notes VALUES (?)').run(appVersion); });
    const notes = () => use((db) => db.prepare('SELECT text FROM notes').pluck().all());
    const backups = () => (fs.existsSync(path.join(directory, DATABASE_BACKUPS))
        ? fs.readdirSync(path.join(directory, DATABASE_BACKUPS)).sort() : []);
    return { directory, databasePath, use, notes, backups, start: (version, restore = false) => prepareDesktopDatabase({ databasePath, appVersion: version, restore }) };
}

test('a newer app backs the database up once, with the version it came from beside it', (t) => {
    const data = installed(t, '2.4.0.6');
    data.start('2.4.0.6');
    assert.deepEqual(data.backups(), []);
    data.start('2.4.0.7');
    data.start('2.4.0.7');
    const [record, copy, ...rest] = data.backups();
    assert.deepEqual(rest, []);
    assert.match(copy, /\.sqlite$/);
    const directory = path.join(data.directory, DATABASE_BACKUPS);
    assert.equal(JSON.parse(fs.readFileSync(path.join(directory, record), 'utf8')).appVersion, '2.4.0.6');
    assert.equal(fs.statSync(path.join(directory, copy)).mode & 0o777, 0o600);
    assert.deepEqual(data.notes(), ['2.4.0.6']);
});

test('a database without a version is backed up as unknown', (t) => {
    const data = installed(t, '2.4.0.6');
    data.use((db) => db.pragma('user_version = 0'));
    data.start('2.4.0.6');
    const record = data.backups().find((name) => name.endsWith('.json'));
    assert.equal(JSON.parse(fs.readFileSync(path.join(data.directory, DATABASE_BACKUPS, record), 'utf8')).appVersion, null);
});

test('an older app refuses a newer database by name and leaves it untouched', (t) => {
    const data = installed(t, '2.4.0.6');
    data.start('2.5.0.0');
    data.use((db) => db.exec("INSERT INTO notes VALUES ('written by 2.5')"));
    const before = fs.readFileSync(data.databasePath);
    assert.throws(() => data.start('2.4.0.6'), /^Error: desktop_database_newer_schema$/);
    assert.deepEqual(fs.readFileSync(data.databasePath), before);
});

test('a confirmed rollback brings back the copy of exactly this version and keeps the newer database', (t) => {
    const data = installed(t, '2.4.0.6');
    data.start('2.5.0.0');
    data.use((db) => db.exec("INSERT INTO notes VALUES ('written by 2.5')"));
    assert.throws(() => data.start('2.4.0.5', true), /desktop_database_backup_missing/);
    assert.deepEqual(data.notes(), ['2.4.0.6', 'written by 2.5']);
    data.start('2.4.0.6', true);
    assert.deepEqual(data.notes(), ['2.4.0.6']);
    const kept = fs.readdirSync(data.directory).find((name) => name.includes('.from-2.5.0.0-'));
    const newer = new Database(path.join(data.directory, kept), { readonly: true });
    assert.deepEqual(newer.prepare('SELECT text FROM notes').pluck().all(), ['2.4.0.6', 'written by 2.5']);
    newer.close();
    data.start('2.4.0.6');
});

test('a damaged copy is not restored, and a backup that fails stops the start before any change', (t) => {
    const data = installed(t, '2.4.0.6');
    data.start('2.5.0.0');
    const directory = path.join(data.directory, DATABASE_BACKUPS);
    const copy = data.backups().find((name) => name.endsWith('.sqlite'));
    fs.writeFileSync(path.join(directory, copy), 'not a database');
    assert.throws(() => data.start('2.4.0.6', true), /desktop_database_backup_missing/);
    assert.deepEqual(data.notes(), ['2.4.0.6']);

    fs.rmSync(directory, { recursive: true });
    fs.writeFileSync(directory, 'in the way');
    assert.throws(() => data.start('2.6.0.0'), /desktop_database_backup_failed/);
    assert.throws(() => data.start('2.4.0.6'), /desktop_database_newer_schema/, 'the stamp still says 2.5.0.0');
    data.start('2.5.0.0');
});

test('a record cut off by a crash blocks neither the next update nor a rollback', (t) => {
    const data = installed(t, '2.4.0.6');
    data.start('2.5.0.0');
    const directory = path.join(data.directory, DATABASE_BACKUPS);
    fs.writeFileSync(path.join(directory, '1-2.4.0.5-cut.json'), '');
    fs.writeFileSync(path.join(directory, '2-2.4.0.5-other.json'), 'null');
    data.start('2.6.0.0');
    data.start('2.4.0.6', true);
    assert.deepEqual(data.notes(), ['2.4.0.6']);
});

test('a backup that fails half way leaves no copy behind', (t) => {
    const data = installed(t, '2.4.0.6');
    data.start('2.5.0.0');
    const before = data.backups();
    t.mock.method(fs, 'renameSync', () => { throw new Error('disk full'); });
    assert.throws(() => data.start('2.6.0.0'), /desktop_database_backup_failed/);
    t.mock.restoreAll();
    assert.deepEqual(data.backups(), before);
});

/** The durable steps in order: every fsync by the path of its descriptor, and every rename. */
function recordDurableSteps(t, directory) {
    const steps = [];
    const { fsyncSync, renameSync } = fs;
    t.mock.method(fs, 'fsyncSync', (fd) => {
        steps.push(`fsync ${path.relative(directory, fs.readlinkSync(`/proc/self/fd/${fd}`)) || '.'}`);
        return fsyncSync(fd);
    });
    t.mock.method(fs, 'renameSync', (from, to) => {
        steps.push(`rename ${path.relative(directory, to)}`);
        return renameSync(from, to);
    });
    return steps;
}

test('a record appears only complete, and the newer data is on the disk before it is replaced', (t) => {
    const data = installed(t, '2.4.0.6');
    const steps = recordDurableSteps(t, fs.realpathSync(data.directory));
    data.start('2.5.0.0');
    const record = steps.findIndex((step) => /^rename .*\.json$/.test(step));
    assert.match(steps[record - 1], /^fsync database-backups\/.*\.json\.new$/);
    assert.equal(steps[record + 1], 'fsync database-backups');

    steps.length = 0;
    data.start('2.4.0.6', true);
    const swap = steps.indexOf('rename nassaj.db');
    const aside = steps.findIndex((step) => step.startsWith('fsync nassaj.db.from-2.5.0.0-'));
    assert.ok(aside !== -1 && aside < swap, steps.join('\n'));
    assert.ok(steps.slice(aside, swap).includes('fsync .'), 'its name is durable too');
});

test('a rollback stops while another program holds the database', (t) => {
    const data = installed(t, '2.4.0.6');
    data.start('2.5.0.0');
    const reader = new Database(data.databasePath, { readonly: true });
    t.after(() => reader.close());
    reader.exec('BEGIN');
    reader.prepare('SELECT * FROM notes').all();
    assert.throws(() => data.start('2.4.0.6', true), /^Error: desktop_database_in_use$/);
    assert.ok(!fs.readdirSync(data.directory).some((name) => name.includes('.from-')));
});

test('only the three newest copies are kept', (t) => {
    const data = installed(t, '2.4.0.1');
    for (const patch of [2, 3, 4, 5, 6]) data.start(`2.4.0.${patch}`);
    const kept = data.backups().filter((name) => name.endsWith('.json'))
        .map((name) => JSON.parse(fs.readFileSync(path.join(data.directory, DATABASE_BACKUPS, name), 'utf8')).appVersion);
    assert.deepEqual(kept.sort(), ['2.4.0.3', '2.4.0.4', '2.4.0.5']);
    assert.equal(data.backups().length, 6);
});

test('a version outside the desktop mapping is refused, never truncated', (t) => {
    const data = installed(t, '2.4.0.6');
    for (const version of ['2.4.6', '2.4.65.0', '2.4.0.1000', '32.0.0.0', undefined]) {
        assert.throws(() => data.start(version), /desktop_app_version_invalid/, String(version));
    }
});
