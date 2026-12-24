/**
 * ADR-268 S3 acceptance, in the owner's terms, on events captured from the real 2.6.4 binary
 * (`__fixtures__/opencode-2.6.4`, capture-fixtures.ts and capture-s3-fixtures.ts):
 *  - a gen-2 reply streams once (no doubled text);
 *  - tools show as cards, with the same names and records gen 1 produces;
 *  - a vendor error shows its message; three retries in a row end the turn with it;
 *  - a refused argv shows one honest error, never the usage text as a reply.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { OPENCODE_AUTH_ERROR_CODE } from '../../opencode-sessions.provider.js';

import {
  OPENCODE2_AUTH_ERROR_CODE, OPENCODE2_RETRY_LIMIT, OPENCODE_RETRY_EXHAUSTED_CODE, OPENCODE_GEN2_EVENTS,
} from './events.js';

type Row = Record<string, any>;
const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), '__fixtures__', 'opencode-2.6.4');
const s3 = (name: string): Row => JSON.parse(fs.readFileSync(path.join(FIXTURES, 's3', `${name}.json`), 'utf8'));
const s2Events = (): Row[] => fs.readFileSync(path.join(FIXTURES, 'run-events.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
const normalizeAll = (events: Row[]) => events.flatMap((event) => OPENCODE_GEN2_EVENTS.normalize(event, null));

describe('gen-2 events: a reply streams once', () => {
  it('a text streamed in three deltas arrives as one event and one message', () => {
    const messages = normalizeAll(s3('reply').events);
    const texts = messages.filter((message) => message.kind === 'stream_delta');
    assert.deepEqual(texts.map((message) => message.content), ['whole reply text']);
    assert.equal(messages.filter((message) => message.kind === 'stream_end').length, 1);
    assert.equal(texts[0].sessionId, s3('reply').events[0].sessionID);
  });

  it('step_finish carries gen 1\'s cost and token fields and closes the step', () => {
    const finish = s3('reply').events.find((event: Row) => event.type === 'step_finish');
    assert.deepEqual(Object.keys(finish.part.tokens).sort(), ['cache', 'input', 'output', 'reasoning']);
    assert.equal(typeof finish.part.cost, 'number');
    assert.deepEqual(OPENCODE_GEN2_EVENTS.normalize(finish, null).map((message) => message.kind), ['stream_end']);
  });

  it('retry and background_wait events add nothing to the chat', () => {
    const quiet = [...s3('provider-500').events, ...s2Events()].filter((event) => ['retry', 'background_wait'].includes(event.type));
    assert.ok(quiet.length > 0);
    assert.deepEqual(normalizeAll(quiet), []);
  });
});

describe('gen-2 events: tools show as cards', () => {
  const tools = () => normalizeAll(s2Events()).filter((message) => message.kind === 'tool_use');

  it('each settled tool part is one card with its call id, input and result', () => {
    const cards = tools();
    const parts = s2Events().filter((event) => event.type === 'tool_use').map((event) => event.part);
    assert.deepEqual(cards.map((card) => card.toolId), parts.map((part) => part.id));
    assert.deepEqual(cards[0].toolInput, { command: 'echo captured-output' });
    assert.deepEqual(cards[0].toolResult, { content: 'captured-output\n', isError: false });
    assert.deepEqual(cards[1].toolResult, { content: 'File not found: missing-file.txt', isError: true });
    assert.equal(cards[0].id, `${parts[0].messageID}_${parts[0].partID}`, 'the live id is built from the message and part ids');
  });

  it('gen-2 tool names read as gen 1\'s (shell → bash, subagent → task, patch → apply_patch); MCP names stay', () => {
    assert.deepEqual(tools().map((card) => card.toolName), ['bash', 'read', 'echo_echo', 'task']);
  });

  it('a subagent call carries the same subagent record a gen-1 task does', () => {
    const subagent = tools().find((card) => card.toolName === 'task');
    assert.equal(subagent?.subagent?.label, 'probe');
    assert.equal(subagent?.subagent?.agentName, 'general');
    assert.equal(subagent?.subagent?.state, 'completed');
    assert.equal(subagent?.subagent?.id, 'call_4');
  });

  it('an L1-denied tool shows as a failed card with the vendor\'s text', () => {
    const card = normalizeAll(s3('denied-shell').events).find((message) => message.kind === 'tool_use');
    assert.equal(card?.toolName, 'bash');
    assert.equal(card?.toolResult?.isError, true);
    assert.match(String(card?.toolResult?.content), /No tool named "shell"/u);
  });
});

describe('gen-2 events: vendor errors', () => {
  it('an auth error shows the vendor\'s message with the auth code, never the raw response body', () => {
    const [error] = normalizeAll(s3('provider-401').events).filter((message) => message.kind === 'error');
    assert.equal(error.content, 'fake provider error 401');
    assert.equal(error.code, 'provider_auth_failed');
    assert.doesNotMatch(JSON.stringify(error), /fake_error/u);
  });

  it('the auth code is gen 1\'s', () => {
    assert.equal(OPENCODE2_AUTH_ERROR_CODE, OPENCODE_AUTH_ERROR_CODE);
  });

  it('a typed provider.auth error without a status still gets the auth code', () => {
    const [error] = OPENCODE_GEN2_EVENTS.normalize({ type: 'error', sessionID: 'ses_1', error: { type: 'provider.auth', message: 'no key' } }, null);
    assert.deepEqual([error.content, error.code], ['no key', 'provider_auth_failed']);
  });

  it('an overflow worded by the vendor keeps gen 1\'s overflow code', () => {
    const [error] = OPENCODE_GEN2_EVENTS.normalize({ type: 'error', error: { type: 'provider.invalid-request',
      message: 'This model\'s maximum context length is 8192 tokens' } }, null);
    assert.equal(error.code, 'provider_context_overflow');
  });
});

describe('gen-2 events: the retry cap', () => {
  it(`ends the turn at the ${OPENCODE2_RETRY_LIMIT}rd consecutive retry with the vendor's message`, () => {
    const gate = OPENCODE_GEN2_EVENTS.createRetryGate();
    const events = s3('provider-500').events as Row[];
    const verdicts = events.map((event) => gate.observe(event, null));
    const stopAt = verdicts.findIndex(Boolean);
    assert.equal(events.slice(0, stopAt + 1).filter((event) => event.type === 'retry').length, OPENCODE2_RETRY_LIMIT);
    const stop = verdicts[stopAt]!;
    assert.deepEqual([stop.kind, stop.content, stop.code], ['error', 'fake provider error 500', OPENCODE_RETRY_EXHAUSTED_CODE]);
    assert.equal(stop.sessionId, events[0].sessionID);
  });

  it('any other event resets the count', () => {
    const gate = OPENCODE_GEN2_EVENTS.createRetryGate();
    const retry = s3('provider-500').events.find((event: Row) => event.type === 'retry');
    const step = s3('reply').events[0];
    const verdicts = [retry, retry, step, retry, retry].map((event) => gate.observe(event, null));
    assert.deepEqual(verdicts, [null, null, null, null, null]);
  });


});

describe('ADR-275 S12: a question reads as Claude\'s AskUserQuestion', () => {
  it('the settled part carries the card\'s own name and input', () => {
    const option = { label: 'blue', description: 'calm' };
    const part = { type: 'tool', id: 'call_1', partID: 'prt_1', tool: 'question', state: { status: 'completed', output: 'answered',
      input: { questions: [{ question: 'Which colour?', header: 'Colour', options: [option], multiple: true }] } } };
    const [message] = normalizeAll([{ type: 'tool_use', sessionID: 's', timestamp: 1, part }]) as Row[];
    assert.equal(message.toolName, 'AskUserQuestion');
    assert.deepEqual(message.toolInput, { questions: [{ question: 'Which colour?', header: 'Colour', options: [option], multiSelect: true }] });
    assert.deepEqual(message.toolResult, { content: 'answered', isError: false });
  });
});

describe('gen-2 stdout and stderr', () => {
  it('a refused argv: one args-rejected error, the rest dropped; the usage text on stdout is not a reply', () => {
    const reader = OPENCODE_GEN2_EVENTS.createStderrReader();
    const lines = String(s3('bad-argv').stderr).split('\n');
    const verdicts = lines.map((line) => reader.read(line));
    const errors = verdicts.filter((verdict) => verdict.kind === 'error');
    assert.equal(errors.length, 1);
    assert.equal(errors[0].kind === 'error' && errors[0].error.code, 'opencode_cli_args_rejected');
    assert.deepEqual(lines.filter((line, i) => line.trim() && verdicts[i].kind === 'plain'), [], 'no usage line shown as text');
    assert.equal(OPENCODE_GEN2_EVENTS.nonJsonStdout, 'drop');
  });

  it('an ordinary stderr line stays plain', () => {
    assert.deepEqual(OPENCODE_GEN2_EVENTS.createStderrReader().read('some vendor warning'), { kind: 'plain' });
  });
});
