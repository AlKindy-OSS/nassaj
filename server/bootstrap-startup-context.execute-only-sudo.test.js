// Root startup admission with an execute-only sudo (Fedora ships /usr/bin/sudo ---s--x--x).
// Owner decision 2026-12-18: an unreadable sudo is pinned by root-only metadata, never skipped;
// a readable sudo, the dispatcher and node stay hash-pinned.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { createBootstrapContextHarness } from '../scripts/fixtures/bootstrap-context-harness.mjs';
import { installFixedStateMutexAuthority } from '../scripts/fixtures/fixed-state-mutex-authority.mjs';
import { setupInitialArmFixture } from '../scripts/fixtures/initial-arm-fixture.mjs';

// Root reads any file whatever its mode, so a real execute-only file cannot be produced as root.
// Locally that is a reported skip; under CI a root runner fails loudly instead of passing silently.
const asRoot = process.getuid() === 0;
const skip = asRoot && !process.env.CI ? 'SKIPPED: root bypasses file read permission; run as non-root' : false;

test('execute-only admission cases need a non-root runner under CI', { skip: !(asRoot && process.env.CI) }, () => {
    assert.fail('running as root under CI: the execute-only sudo cases cannot produce EACCES and would not prove anything');
});
const contextModule = f => pathToFileURL(path.join(f.releaseRoot, 'dist-server/server/bootstrap-startup-context.js')).href;

async function refusal(f) {
    const result = await f.start(`import {establishStartupAdmission} from ${JSON.stringify(contextModule(f))};
        await establishStartupAdmission();`).result;
    assert.notEqual(result.code, 0, 'admission must be refused');
    assert.equal(f.read('startup-admission.json').lastClaim, null, 'no root claim may be attempted');
    return result.stderr;
}

test('execute-only sudo that passes every metadata check reaches the signed root claim', { skip }, async t => {
    const f = createBootstrapContextHarness(t, { localBuild: true, simulateInitialOperator: true, executeOnly: { keys: ['sudo'] } });
    assert.throws(() => fs.readFileSync(f.descriptor.sudo.path), { code: 'EACCES' });
    const go = path.join(f.root, 'execute-only-go');
    const running = f.start(`import fs from 'node:fs';import {setTimeout as delay} from 'node:timers/promises';
        import {establishStartupAdmission} from ${JSON.stringify(contextModule(f))};
        while(!fs.existsSync(${JSON.stringify(go)}))await delay(5);
        const value=await establishStartupAdmission();console.log(JSON.stringify({generationId:value.generationId}));`);
    t.after(() => running.child.kill('SIGKILL'));
    const armed = await setupInitialArmFixture(t, { fixture: f, targetChild: running.child });
    installFixedStateMutexAuthority(t, f.root, f.config, { file: path.join(f.root, 'config.json') });
    f.write('config.json', f.config); await armed.arm(); fs.writeFileSync(go, 'go');
    const result = await running.result;
    assert.equal(result.code, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).generationId, `local-forward-${f.descriptor.artifact.archiveSha256}`);
    assert.equal(f.read('startup-admission.json').lastClaim.pid, running.child.pid);
});

for (const [sudoVariant, reason] of [
    ['group-writable', /root_startup_file_unsafe/],
    ['not-root', /root_startup_file_unsafe/],
    ['symlink', /root_startup_path_unsafe/],
    ['parent-writable', /root_startup_ancestor_unsafe/],
    ['no-setuid', /root_startup_sudo_not_setuid/],
]) {
    test(`execute-only sudo that is ${sudoVariant} is refused before any claim`, { skip }, async t => {
        const f = createBootstrapContextHarness(t, { executeOnly: { keys: ['sudo'], sudoVariant } });
        assert.match(await refusal(f), reason);
    });
}

for (const sudoVariant of ['changed-ino', 'changed-ctime']) {
    test(`execute-only sudo whose ${sudoVariant.slice(8)} changes during the check is refused`, { skip }, async t => {
        const f = createBootstrapContextHarness(t, { executeOnly: { keys: ['sudo'], sudoVariant } });
        assert.match(await refusal(f), /root_startup_sudo_changed/);
    });
}

// Only EACCES selects the metadata path. The stand-in is setuid and otherwise admissible, so any
// other open failure must surface as itself rather than fall through to metadata admission.
for (const code of ['ENOENT', 'EPERM', 'ELOOP']) {
    test(`sudo whose open fails with ${code} is refused with that error, never attested`, async t => {
        const f = createBootstrapContextHarness(t, { executeOnly: { denyOpen: [{ key: 'sudo', code }] } });
        const stderr = await refusal(f);
        assert.match(stderr, new RegExp(`${code}: fixture refused open`));
        assert.doesNotMatch(stderr, /root_startup_sudo_/);
    });
}

test('readable sudo with a wrong hash is still refused', async t => {
    const f = createBootstrapContextHarness(t);
    f.descriptor.sudo.sha256 = 'b'.repeat(64); f.write('descriptor.json', f.descriptor);
    assert.match(await refusal(f), /root_startup_executable_mismatch/);
});

test('execute-only sudo is never accepted without a well-formed recorded hash', { skip }, async t => {
    const f = createBootstrapContextHarness(t, { executeOnly: { keys: ['sudo'] } });
    f.descriptor.sudo.sha256 = 'not-a-hash'; f.write('descriptor.json', f.descriptor);
    assert.match(await refusal(f), /root_startup_executable_mismatch/);
});

for (const key of ['dispatcher', 'node']) {
    test(`unreadable ${key} is still refused (the dispatcher stand-in is setuid)`, { skip }, async t => {
        const f = createBootstrapContextHarness(t, { executeOnly: { keys: [key] } });
        assert.match(await refusal(f), /root_startup_file_unreadable/);
    });
}
