/**
 * T-2255 (ADR-276 D7): the same texts through both checks of Windows: the callback that Claude's results pass, and
 * the parity broker's check for the results of the other harnesses. Neither may hide less than the other.
 */
import '../../../shared/__tests__/sandbox-home.js';

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, test } from 'node:test';

import { initializeDatabase, userDb } from '../../../modules/database/index.js';
import { onSimulatedWindows } from '../../../platform/__tests__/simulated-windows.js';
import { redactToolResult } from '../../../platform/windows-redaction.js';
import { getKnownValueService, startModelRedactionBundle } from '../../model-redaction/known-value-runtime.js';
import { MARKER_RE } from '../../model-redaction/model-write-guard.js';
import { stopRedactionBundleDeployForTests } from '../../model-redaction/redaction-bundle-deploy.js';
import { harnessRedactOutput } from '../windows-harness-protection.js';

await initializeDatabase();
if (!userDb.getUserById(1)) userDb.createUser('member-1', 'hash', 'user');
startModelRedactionBundle();
getKnownValueService().refresh('test');
after(stopRedactionBundleDeployForTests);

const secret = `ghp_${crypto.randomBytes(18).toString('hex')}`;
const FIXTURES = {
    'a line of a settings file': `GITHUB_TOKEN=${secret}\r\n`,
    'the middle of a long text': `${'word '.repeat(2000)}${secret} ${'word '.repeat(2000)}`,
    'JSON': JSON.stringify({ list: [{ value: secret }] }),
    'JSON with a line break right before the secret': JSON.stringify({ value: `first\n${secret}` }),
    'text with nothing to hide': 'C:\\work\\new\\table.txt',
};

const viaClaude = async (text) => {
    const response = { stdout: text, stderr: '', interrupted: false, isImage: false };
    const answer = await redactToolResult({ hook_event_name: 'PostToolUse', tool_name: 'PowerShell', tool_input: { command: 'type a.env' }, tool_response: response });
    return (answer.hookSpecificOutput?.updatedToolOutput ?? response).stdout;
};
const viaBroker = async (text) => (await harnessRedactOutput([text], { tool: 'bash', args: { command: 'type a.env' }, run: 'test' })).texts?.[0];

/** Known gap of Claude's check on every system: the `n` of `\\n` before the token hides where the token begins. */
const CLAUDE_MISSES = 'JSON with a line break right before the secret';

for (const [name, text] of Object.entries(FIXTURES)) {
    for (const [check, run] of Object.entries({ viaClaude, viaBroker })) {
        const todo = check === 'viaClaude' && name === CLAUDE_MISSES && 'the hook of Claude does not look behind JSON escapes';
        test(`${name}: ${check}`, { todo }, () => onSimulatedWindows(async () => {
            const seen = await run(text);
            assert.equal(typeof seen, 'string');
            assert.ok(!seen.includes(secret), 'the secret came through');
            if (text.includes(secret)) assert.match(seen, MARKER_RE);
            else assert.equal(seen, text);
        }));
    }
}
