/** T-2255 S3 (ADR-276 D3): owner-only files and shared Claude links where modes and symlinks do not exist. */
// FIRST import: HOME becomes a sandbox before anything reads it.
import { SANDBOX_HOME } from '../shared/__tests__/sandbox-home.js';

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { initializeDatabase } from '../modules/database/index.js';
import { assertSecureBackupDirectory, assertSecureBackupFile, currentOwnerUid } from '../modules/database/sqlite-backup-core.js';
import { loadProviderSecretsKeyFile } from '../services/isolation/provider-secrets-key-manager.js';
import { invalidateProvisioned, provisionUserDirs, userConfigDir } from '../services/isolation/provision-user-dirs.js';

import { onSimulatedWindows } from './__tests__/simulated-windows.js';

await initializeDatabase();
const outside = fs.mkdtempSync(path.join(path.dirname(SANDBOX_HOME), 'owner-only-outside-'));
process.on('exit', () => fs.rmSync(outside, { recursive: true, force: true }));

/** Windows reports 0666 for every file, whatever its ACL says. */
function windowsFile(directory, name, bytes) {
    const file = path.join(directory, name);
    fs.writeFileSync(file, bytes);
    fs.chmodSync(file, 0o666);
    return file;
}

test('a key file inside the profile is trusted; outside it, or linked twice, it is not', async () => {
    const key = windowsFile(SANDBOX_HOME, 'secrets.key', Buffer.alloc(32, 7));
    assert.throws(() => loadProviderSecretsKeyFile({ filePath: key }), /provider_secrets_key_file_insecure/);
    await onSimulatedWindows(() => {
        assert.equal(loadProviderSecretsKeyFile({ filePath: key }).length, 32);
        const stray = windowsFile(outside, 'secrets.key', Buffer.alloc(32, 7));
        assert.throws(() => loadProviderSecretsKeyFile({ filePath: stray }), /provider_secrets_key_file_insecure/);
        fs.linkSync(key, path.join(SANDBOX_HOME, 'second-name'));
        assert.throws(() => loadProviderSecretsKeyFile({ filePath: key }), /provider_secrets_key_file_insecure/);
    });
});

test('database backups accept a profile directory and refuse one outside', async () => {
    const directory = path.join(SANDBOX_HOME, 'backups');
    fs.mkdirSync(directory);
    fs.chmodSync(directory, 0o777);
    const copy = windowsFile(directory, 'copy.sqlite', 'x');
    const uid = currentOwnerUid('t');
    assert.throws(() => assertSecureBackupDirectory(directory, SANDBOX_HOME, uid, 't'), /t_directory_insecure/);
    assert.throws(() => assertSecureBackupFile(copy, directory, uid, 't'), /t_file_insecure/);
    await onSimulatedWindows(() => {
        assertSecureBackupDirectory(directory, SANDBOX_HOME, currentOwnerUid('t'), 't');
        assertSecureBackupFile(copy, directory, currentOwnerUid('t'), 't');
        assert.throws(() => assertSecureBackupDirectory(outside, path.dirname(outside), currentOwnerUid('t'), 't'), /t_directory_insecure/);
    });
});

test('shared Claude directories are linked, files are copied and refreshed, a failed copy refuses', async () => {
    const shared = path.join(SANDBOX_HOME, '.claude');
    fs.mkdirSync(path.join(shared, 'agents'), { recursive: true });
    fs.writeFileSync(path.join(shared, 'CLAUDE.md'), 'first');
    const member = path.join(userConfigDir(5), '.claude');
    await onSimulatedWindows(() => {
        provisionUserDirs(5);
        assert.equal(fs.realpathSync(path.join(member, 'agents')), path.join(shared, 'agents'));
        assert.equal(fs.lstatSync(path.join(member, 'CLAUDE.md')).isFile(), true);
        fs.writeFileSync(path.join(shared, 'CLAUDE.md'), 'second');
        invalidateProvisioned(5);
        provisionUserDirs(5);
        assert.equal(fs.readFileSync(path.join(member, 'CLAUDE.md'), 'utf8'), 'second');

        fs.rmSync(path.join(member, 'CLAUDE.md'));
        fs.mkdirSync(path.join(member, 'CLAUDE.md'));
        invalidateProvisioned(5);
        assert.throws(() => provisionUserDirs(5), /platform_shared_copy_failed/);
    });
});
