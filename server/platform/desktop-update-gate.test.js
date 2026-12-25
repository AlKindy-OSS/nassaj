/** T-2255 S7b1 (ADR-276 D8): the desktop gate counts running work and closes only when there is none. */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { TERMINAL_WRITER_KINDS, isDeferrableGateDenial } from '../services/update-writer-lease.js';

/** Each test gets its own gate state, as each server process does. */
let instances = 0;
async function freshGate() {
    const module = await import(`./desktop-update-gate.js?instance=${instances += 1}`);
    const gate = module.createDesktopUpdateGate({ projectPath: '/opt/nassaj' });
    const idle = (countSessions = () => 0) => ({ terminalKinds: TERMINAL_WRITER_KINDS, countSessions });
    return { ...module, gate, idle };
}

test('work is counted in the tick that asks for the lease, and every gate of the process shares the count', async () => {
    const { gate, createDesktopUpdateGate, readDesktopActivity, idle } = await freshGate();
    const other = createDesktopUpdateGate({ projectPath: '/opt/nassaj' });
    const asked = other.acquireWriterLease({ kind: 'provider-turn' });
    assert.deepEqual(readDesktopActivity(idle()), { busy: true, terminals: 0 });
    const lease = await asked;
    lease.release();
    lease.release();
    assert.deepEqual(readDesktopActivity(idle()), { busy: false, terminals: 0 });
    assert.equal(gate.readPublicStatus().gateClosed, false);
});

test('open terminals are counted apart and never make the server busy', async () => {
    const { gate, readDesktopActivity, idle } = await freshGate();
    for (const kind of TERMINAL_WRITER_KINDS) await gate.acquireWriterLease({ kind });
    assert.deepEqual(readDesktopActivity(idle()), { busy: false, terminals: TERMINAL_WRITER_KINDS.length });
    await gate.acquireWriterLease({ kind: 'file-save' });
    assert.equal(readDesktopActivity(idle()).busy, true);
});

test('the gate stays open while a lease or a session runs, then closes for every new writer', async () => {
    const { gate, closeDesktopGateIfIdle, idle } = await freshGate();
    const lease = await gate.acquireWriterLease({ kind: 'provider-side-query' });
    assert.equal(closeDesktopGateIfIdle(idle()), false);
    lease.release();
    assert.equal(closeDesktopGateIfIdle(idle(() => 1)), false);
    assert.throws(() => closeDesktopGateIfIdle(idle(() => { throw new Error('unreadable'); })), /unreadable/);
    assert.equal(gate.readPublicStatus().gateClosed, false);

    assert.equal(closeDesktopGateIfIdle(idle()), true);
    assert.equal(gate.readPublicStatus().gateClosed, true);
    assert.equal(gate.readRecoveryEvidence().gateClosed, true);
    for (const kind of ['provider-turn', 'provider-side-query', 'file-save', 'standalone-pty']) {
        await assert.rejects(gate.acquireWriterLease({ kind }), isDeferrableGateDenial, kind);
    }
});
