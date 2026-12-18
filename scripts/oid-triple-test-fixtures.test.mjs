import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { attachOidTripleSocketFixture } from './oid-triple-test-fixtures.mjs';

/** Live direct children of this test process, read from /proc (own children only). */
function liveChildren() {
    const children = [];
    for (const entry of fs.readdirSync('/proc')) {
        if (!/^\d+$/.test(entry)) continue;
        let stat;
        try { stat = fs.readFileSync(`/proc/${entry}/stat`, 'utf8'); } catch { continue; }
        const [state, ppid] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        if (Number(ppid) === process.pid && state !== 'Z') children.push(Number(entry));
    }
    return children;
}

/** Socket directories the fixture may create, in every base makeShortSocketDir can pick. */
function socketDirectories() {
    return [os.tmpdir(), '/var/tmp', '/tmp'].flatMap(base => {
        try { return fs.readdirSync(base).filter(name => name.startsWith('triple-rpc-')).map(name => path.join(base, name)); }
        catch { return []; }
    });
}

test('socket fixture kills its daemon child when setup fails after the spawn', { timeout: 30000 }, async () => {
    // Given a supervisor whose slots.json is missing, so setup fails once the child is listening
    // (or earlier, where the host cannot capture the PM2 peer-credential reader).
    const pm2Home = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'triple-fixture-'));
    const before = new Set(liveChildren()), directoriesBefore = new Set(socketDirectories());
    try {
        // When the fixture is attached, Then it rejects instead of returning a close function
        await assert.rejects(attachOidTripleSocketFixture({ pm2Home }));
        // And no socket daemon child is left to keep the test process alive.
        const leaked = liveChildren().filter(pid => !before.has(pid));
        for (const pid of leaked) process.kill(pid, 'SIGKILL');
        assert.deepEqual(leaked, []);
        // And its socket directory is removed.
        assert.deepEqual(socketDirectories().filter(directory => !directoriesBefore.has(directory)), []);
    } finally {
        fs.rmSync(pm2Home, { recursive: true, force: true });
    }
});
