/** T-2255 (ADR-276 W4): which process a number means, asked of a real Windows. The workflow runs this from the source. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';

import { readWindowsProcessIdentity } from './windows-process-identity.js';

const skip = process.platform !== 'win32' && 'belongs on the Windows runner';
/** The first PowerShell of a computer starts slowly. */
const options = { skip, timeout: 90_000 };

test('a process keeps its identity while it runs, and has none after it ended', options, async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
    try {
        await once(child, 'spawn');
        const identity = await readWindowsProcessIdentity(child.pid);
        assert.equal(identity?.pid, child.pid);
        assert.deepEqual(await readWindowsProcessIdentity(child.pid), identity);
        assert.notEqual((await readWindowsProcessIdentity(process.pid))?.startTime, identity.startTime);
    } finally {
        child.kill();
    }
    await once(child, 'exit');
    assert.equal(await readWindowsProcessIdentity(child.pid), null);
});

test('no number, and a number of the system, have no identity', async () => {
    for (const pid of [undefined, '12', 0, 4, -1, 1.5]) assert.equal(await readWindowsProcessIdentity(pid), null);
});
