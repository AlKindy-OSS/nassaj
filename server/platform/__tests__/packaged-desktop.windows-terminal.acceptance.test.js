/**
 * T-2255 / B-2119: both terminals of the packaged server on a simulated Windows. PowerShell is a
 * stand-in script at the exact path the server must start; real ConPTY needs the Windows runner.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';

import {
    becomeWindows, buildPackagedLayout, createProfile, freePort, launcherEnvironment, sandboxUnavailable, signIn,
    startPackagedServer, waitForHealth, windowsSwitch,
} from './packaged-desktop.fixture.mjs';

const skip = sandboxUnavailable() || false;
/** Prints its own arguments and whether a Unix-only launcher variable reached it, then acts as the shell. */
const POWERSHELL = `#!/bin/bash
echo "args=[$*] managed=[$NASSAJ_MANAGED_CLAUDE_MODE$NASSAJ_MANAGED_CLAUDE_BROKER_SOCKET] config=[$CLAUDE_CONFIG_DIR]"
shift 2
if [ "$1" = -Command ]; then exec bash --norc --noprofile -c "$2"; fi
exec bash --norc --noprofile -i
`;
let layout;

before(() => { if (!skip) layout = buildPackagedLayout(); });
after(() => layout?.remove());

/** Everything one terminal socket sends until `expected` appears. */
function readTerminal(url, firstMessage, expected, onAttached) {
    return new Promise((resolve, reject) => {
        let output = '';
        const socket = new WebSocket(url);
        const deadline = setTimeout(() => finish(new Error(`terminal did not show ${expected}:\n${output.slice(-1500)}`)), 20_000);
        function finish(error) {
            clearTimeout(deadline);
            socket.close();
            if (error) reject(error); else resolve(output);
        }
        socket.onopen = () => socket.send(JSON.stringify(firstMessage));
        socket.onmessage = ({ data }) => {
            const message = JSON.parse(data);
            if (message.type === 'attached') socket.send(JSON.stringify({ type: 'input', data: onAttached }));
            output += message.type === 'output' ? message.data : data;
            if (output.includes(expected)) finish();
        };
    });
}

test('the terminals tab and the Claude sign-in both run in PowerShell', { skip }, async (t) => {
    const profile = createProfile(layout.scratch);
    const systemRoot = path.join(layout.scratch, 'Windows');
    const powershell = `${systemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
    fs.writeFileSync(powershell, POWERSHELL, { mode: 0o755 });
    fs.writeFileSync(path.join(profile.project, 'note.txt'), 'read by the terminal');
    const port = await freePort();
    const server = startPackagedServer(layout, launcherEnvironment(profile, port, {
        ...windowsSwitch(layout), SystemRoot: systemRoot, PATH: `${path.join(profile.home, '.local/bin')}:/usr/bin:/bin`,
    }));
    t.after(() => server.kill());
    await waitForHealth(server);
    const { call, token } = await signIn(server, profile);
    await becomeWindows(server);

    const created = await call('/api/terminals', { method: 'POST', body: { cwd: profile.project } });
    assert.equal(created.status, 201, await created.clone().text() + server.output().slice(-1500));
    const socket = (name) => `ws://127.0.0.1:${port}/${name}?token=${encodeURIComponent(token)}`;
    const { terminal } = await created.json();
    const tab = await readTerminal(socket('terminal'), { type: 'init', terminalId: terminal.id, cols: 200, rows: 30 },
        'read by the terminal', 'cat note.txt\r');
    assert.match(tab, /args=\[-NoLogo -NoProfile\] managed=\[\]/);

    const login = await readTerminal(socket('shell'), {
        type: 'init', projectPath: profile.project, sessionId: null, hasSession: false, provider: 'claude',
        isPlainShell: true, cols: 200, rows: 30, initialCommand: 'claude auth login',
    }, 'stub');
    assert.match(login, /args=\[-NoLogo -NoProfile -Command claude auth login\] managed=\[\] config=\[[^\]]+\]/);
});
