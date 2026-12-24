/**
 * T-2255 (ADR-276 D7): the hook entries are `sh` commands. On Windows the server takes back the ones it wrote,
 * in the managed tier and in the member's settings, and keeps every other setting. Elsewhere they stay.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { applyOperatorPolicy } from '../services/isolation/claude-managed-settings.js';
import { REDACTION_BUNDLE_ID } from '../services/model-redaction/claude-hook-bundle-pin.js';
import { startRedactionBundleDeploy, stopRedactionBundleDeployForTests } from '../services/model-redaction/redaction-bundle-deploy.js';

import { onSimulatedWindows } from './__tests__/simulated-windows.js';

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 't2255-entries-')));
const claude = path.join(home, '.claude');
const member = path.join(home, '.nassaj-users', '1', '.claude');
const TIERS = { managed: path.join(claude, 'managed-settings.json'), member: path.join(member, 'settings.json') };
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const commands = (file) => Object.values(readJson(file).hooks ?? {}).flat().flatMap(({ hooks }) => hooks).map(({ command }) => command);
const ours = (file) => commands(file).filter((command) => command.includes(REDACTION_BUNDLE_ID)).length;
after(() => {
    stopRedactionBundleDeployForTests();
    fs.rmSync(home, { recursive: true, force: true });
});

test('the entries are written on Linux, withdrawn on Windows, and come back unchanged on Linux', async () => {
    fs.mkdirSync(member, { recursive: true });
    fs.mkdirSync(claude);
    fs.writeFileSync(path.join(claude, 'settings.json'), JSON.stringify({ permissions: { deny: [] },
        hooks: { PostToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'node other.js' }] }] } }));
    fs.writeFileSync(TIERS.member, '{"theme":"dark"}');
    startRedactionBundleDeploy({ operatorHome: home, dataHome: path.join(home, 'data'), logger: { warn() {} } });
    applyOperatorPolicy(member, home);
    const onLinux = Object.values(TIERS).map((file) => fs.readFileSync(file, 'utf8'));
    assert.deepEqual(Object.values(TIERS).map(ours), [2, 2]);

    await onSimulatedWindows(() => applyOperatorPolicy(member, home));
    for (const file of Object.values(TIERS)) assert.deepEqual(commands(file), ['node other.js'], file);
    assert.equal(readJson(TIERS.member).theme, 'dark');

    applyOperatorPolicy(member, home);
    const again = Object.values(TIERS).map((file) => fs.readFileSync(file, 'utf8'));
    assert.deepEqual(again.map((text) => JSON.parse(text)), onLinux.map((text) => JSON.parse(text)));
});
