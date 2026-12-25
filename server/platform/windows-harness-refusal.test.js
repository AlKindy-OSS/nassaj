/**
 * T-2255 W1 (ADR-276 D7): on Windows a harness whose secret hiding is not proven there is refused before
 * any process exists, from the chat gateway and from its own launcher. Windows is simulated.
 */
// FIRST import: HOME becomes a sandbox before anything reads it.
import { SANDBOX_HOME } from '../shared/__tests__/sandbox-home.js';

import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { before, mock, test } from 'node:test';

import { spawnAntigravity } from '../agy-cli.js';
import { initializeDatabase } from '../modules/database/index.js';
import { readAvailability } from '../modules/harness-availability/index.js';
import { admissionRefusal, beginHarnessLaunch } from '../modules/providers/harness-update/spawn-admission.js';
import { spawnDsh } from '../modules/providers/list/dsh/dsh-acp-runtime.js';
import { dispatchAuthorizedProviderCommand } from '../modules/websocket/services/chat-websocket.permission-test-helper.js';
import { dispatchProviderCommand } from '../modules/websocket/services/chat-websocket.service.js';
import { queryCodex } from '../openai-codex.js';

import { onSimulatedWindows } from './__tests__/simulated-windows.js';

const CODE = 'harness_not_ready_on_windows';
const REFUSED = ['complete', CODE, false, true];
const LAUNCHERS = { codex: queryCodex, antigravity: spawnAntigravity, dsh: spawnDsh };
const HARNESSES = Object.keys(LAUNCHERS);

const processes = [];
const dispatch = dispatchAuthorizedProviderCommand.bind(null, dispatchProviderCommand);

before(async () => {
    await initializeDatabase();
    for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync', 'fork']) {
        mock.method(childProcess, name, (file) => {
            processes.push(`${name} ${String(file)}`);
            throw new Error('this test starts no process');
        });
    }
    syncBuiltinESMExports();
});

function recorder() {
    const sent = [];
    return { sent, writer: {
        userId: 77, sessionId: null, setSessionId() {}, send: (frame) => { sent.push(frame); },
    } };
}

const terminal = (sent) => sent.map(({ kind, code, retryable, notStarted }) => [kind, code, retryable, notStarted]);

for (const harness of HARNESSES) {
    test(`${harness} is refused on Windows by the chat gateway and starts no process`, async () => {
        processes.length = 0;
        const { sent, writer } = recorder();
        const dependencies = { queryCodex, spawnAntigravity, spawnDsh, getSessionProvider: () => null,
            hostedTurnSupervisor: { enabled: () => false, supports: () => false } };
        await onSimulatedWindows(() => dispatch(`${harness}-command`, { command: 'hello', options: { clientMsgId: 'c1', cwd: SANDBOX_HOME } },
            writer, dependencies, 77));
        assert.deepEqual(terminal(sent), [REFUSED]);
        assert.deepEqual(processes, []);
    });

    test(`the ${harness} launcher itself refuses on Windows and starts no process`, async () => {
        processes.length = 0;
        const { sent, writer } = recorder();
        await onSimulatedWindows(async () => {
            assert.equal(admissionRefusal(harness)?.code, CODE);
            assert.throws(() => beginHarnessLaunch(harness), { code: CODE, notStarted: true });
            await LAUNCHERS[harness]('hello', { cwd: SANDBOX_HOME }, writer);
        });
        // dsh checks the member's account before admission, so here it stops on the missing account.
        assert.deepEqual(terminal(sent), [harness === 'dsh' ? ['complete', 'CREDENTIAL_NOT_LINKED', undefined, true] : REFUSED]);
        assert.deepEqual(processes, []);
    });
}

test('the answer to the client names the harnesses that are not ready, on Windows only', async () => {
    assert.equal('notReadyOnWindows' in readAvailability(), false);
    await onSimulatedWindows(() => {
        assert.deepEqual([...readAvailability().notReadyOnWindows ?? []].sort(), [...HARNESSES].sort());
    });
    assert.equal(admissionRefusal('codex'), null);
});

test('OpenCode is proven on Windows and may start there', () => onSimulatedWindows(() => {
    assert.equal(admissionRefusal('opencode'), null);
}));
