import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { parseEnvFileText, writeNodeEnv, writeReleaseSourceLock } from './install-node.mjs';
import { normalizeGitHubRepositoryIdentity, resolveReleaseSource } from '../server/services/release-source-config.js';

function checkout(root, name, repositoryUrl) {
    const cwd = join(root, name);
    const configDir = join(cwd, 'config');
    mkdirSync(configDir, { recursive: true });
    const git = (...args) => execFileSync('git', args, {
        cwd, env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1' },
    }).toString().trim();
    git('init', '-q', '-b', 'main');
    git('-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', name, '--allow-empty');
    git('remote', 'add', 'origin', repositoryUrl);
    const { identity } = normalizeGitHubRepositoryIdentity(repositoryUrl);
    const { path: lockPath } = writeReleaseSourceLock({ configDir, identity, repositoryUrl, confirmedBy: 'fixture' });
    return { cwd, git, configDir, lockPath, repositoryUrl };
}

function checkData(file, expected) {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
        assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
        assert.equal(db.prepare('SELECT count(*) AS n FROM projects').get().n, expected);
    } finally { db.close(); }
}

function snapshotDatabase(root, database) {
    const guide = readFileSync(new URL('../docs/RELEASING.md', import.meta.url), 'utf8');
    const snapshot = guide.match(/<!-- offline-snapshot -->\n```bash\n([\s\S]+?)\n```/);
    assert.ok(snapshot, 'document the executable offline snapshot step');
    const backup = join(root, 'backup');
    const env = { PATH: process.env.PATH, OLD_DB: database, BACKUP: backup };
    execFileSync('bash', ['-c', snapshot[1]], { env });
    return backup;
}

test('separate public history and data permit rollback before opening writes', (t) => {
    const root = mkdtempSync(join(tmpdir(), 'nassaj-rehearsal-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const old = checkout(root, 'private', 'git@github.com:example/private.git');
    const next = checkout(root, 'public', 'https://github.com/AlKindy-OSS/nassaj.git');
    const previous = old.git('rev-parse', 'HEAD');
    next.git('fetch', '-q', old.cwd, 'main');
    assert.throws(() => next.git('merge-base', 'HEAD', 'FETCH_HEAD'), { status: 1 });
    const database = join(old.cwd, 'data.db');
    const db = new DatabaseSync(database);
    db.exec('CREATE TABLE projects(id INTEGER); INSERT INTO projects VALUES(7)');
    db.close();
    const settings = { NASSAJ_RELEASE_SOURCE: old.repositoryUrl, DATABASE_PATH: database, FEATURE: 'enabled' };
    const original = writeNodeEnv({ configDir: old.configDir, values: settings });
    writeFileSync(join(old.cwd, 'upload'), 'fixture');
    assert.throws(() => resolveReleaseSource(settings, next), /release_source_lock_mismatch/);
    const backup = snapshotDatabase(root, database);
    const restored = join(next.cwd, 'data.db');
    cpSync(join(backup, 'data.db'), restored);
    cpSync(join(old.cwd, 'upload'), join(next.cwd, 'upload'));
    assert.equal(readFileSync(join(next.cwd, 'upload'), 'utf8'), 'fixture');
    const values = { ...settings, DATABASE_PATH: restored, NASSAJ_RELEASE_SOURCE: next.repositoryUrl };
    const candidate = writeNodeEnv({ configDir: next.configDir, values });
    const read = (file) => parseEnvFileText(readFileSync(file.path, 'utf8'));
    assert.equal(read(candidate).FEATURE, 'enabled');
    assert.equal(resolveReleaseSource(read(candidate), next).pinnedIdentity, 'github.com/alkindy-oss/nassaj');
    const probe = new DatabaseSync(restored);
    probe.exec('INSERT INTO projects VALUES(8)');
    probe.close();
    checkData(restored, 2);
    checkData(join(backup, 'data.db'), 1);
    checkData(database, 1);
    assert.deepEqual(read(original), settings);
    assert.equal(resolveReleaseSource(read(original), old).pinnedIdentity, 'github.com/example/private');
    assert.equal(old.git('rev-parse', 'HEAD'), previous);
    assert.equal(old.git('remote', 'get-url', 'origin'), old.repositoryUrl);
});
