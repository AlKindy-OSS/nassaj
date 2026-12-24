/**
 * ADR-275 S12: each OpenCode question is announced to the launcher, which notifies the turn's owner
 * (opencode-cli.js), so a scheduled turn does not wait unannounced. The child plays the plugin on a real fd 3 (no opencode, no model).
 */
// B-1349: FIRST import — HOME becomes a /var/tmp sandbox before anything reads it.
import '@/shared/__tests__/sandbox-home.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, it } from 'node:test';

import { argumentHash } from '@/services/permission-parity/parity-broker.js';
import { resolveParityPermission } from '@/services/permission-parity/parity-permissions.js';

import { OPENCODE_PARITY_PROTOCOL, startOpenCodeParityTurn } from './adapter/__tests__/single-child.js';
import { prepareOpenCodeParityTurn } from './opencode-parity-runtime.js';

type Row = Record<string, any>;
const scratch = fs.mkdtempSync(path.join(fs.realpathSync('/var/tmp'), 'oc-question-notify-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

const ARGS = { questions: [{ question: 'Which colour?', header: 'Colour', options: [] }] };
/** Hello, then two questions in a row under one reused call id (measured on local model servers). */
const CHILD = `
const net = require('net');
const socket = new net.Socket({ fd: 3, readable: true, writable: true });
const send = (frame) => socket.write(JSON.stringify(frame) + '\\n');
const args = ${JSON.stringify(ARGS)}; let left = 2; let buffer = '';
const pre = () => send({ type: 'pre', id: 'pre', sessionID: 's1', callID: 'c', tool: 'question', args, hash: '${argumentHash(ARGS)}' });
socket.on('error', () => {});
socket.on('data', (chunk) => { buffer += chunk; let at;
  while ((at = buffer.indexOf('\\n')) >= 0) { const frame = JSON.parse(buffer.slice(0, at)); buffer = buffer.slice(at + 1);
    if (frame.type === 'challenge') send({ type: 'hello', id: 'h', nonce: frame.nonce, pluginDigest: 'd', protocol: '${OPENCODE_PARITY_PROTOCOL}' });
    else if (frame.id === 'h') pre();
    else if (frame.id === 'pre') send({ type: 'question', id: 'q', sessionID: 's1', callID: 'c' });
    else if (frame.id === 'q') send({ type: 'post', id: 'post', sessionID: 's1', callID: 'c', hash: '${argumentHash(ARGS)}', output: 'x', bodyRan: true });
    else if (frame.id === 'post') { if (--left) pre(); else process.exit(0); } } });
setTimeout(() => process.exit(3), 10000);
`;

it('each question is announced once, with its own request id', async () => {
  const file = path.join(scratch, 'child.cjs');
  fs.writeFileSync(file, CHILD);
  const child = spawn(process.execPath, [file], { stdio: ['pipe', 'pipe', 'inherit', 'pipe'], detached: true });
  const engine = { userPromptSubmit: async () => ({ blocked: false }),
    decideTool: async () => ({ decision: 'allow', claude: { tool_name: 'AskUserQuestion', tool_input: ARGS } }) };
  const prepared = prepareOpenCodeParityTurn({ createEngine: () => engine, mirrorHome: scratch, sessionId: 's1', cwd: scratch });
  const cards: Row[] = [];
  const announced: Row[] = [];
  const writer = { send(frame: unknown) {
    const card = frame as Row;
    if (card.kind !== 'permission_request') return;
    cards.push(card);
    setImmediate(() => resolveParityPermission(card.requestId, { allow: true, updatedInput: { answers: { 'Which colour?': 'blue' } }, requesterUserId: 7 }));
  } };
  const parity = startOpenCodeParityTurn(prepared, { child, pluginDigest: 'd', prompt: 'p', userText: 'p', userId: 7, writer, timeoutMs: 4000,
    onQuestion: (question) => { announced.push(question); } });
  assert.equal(await new Promise((resolve) => { child.once('exit', resolve); }), 0);
  await parity.finish();
  assert.equal(cards.length, 2);
  assert.deepEqual(announced, cards.map(({ requestId }) => ({ sessionId: 's1', requestId })));
});
