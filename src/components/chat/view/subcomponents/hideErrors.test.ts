import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { ChatMessage } from '../../types/types';

import { getHiddenErrorIndexes } from './hideErrors.js';

// "Hide errors" preference (default OFF). When ON the transcript drops errored
// tool cards and error-type rows, but never: interactive tools, notices,
// actionable/auth error codes, or a turn's error when it is that turn's only outcome.

const msg = (over: Partial<ChatMessage>): ChatMessage =>
  ({ type: 'assistant', content: '', timestamp: 1, ...over }) as ChatMessage;

const user = msg({ type: 'user', content: 'go' });
const reply = msg({ type: 'assistant', content: 'done' });
const toolErr = msg({ isToolUse: true, toolName: 'Bash', toolResult: { isError: true, content: 'boom' } });
const toolOk = msg({ isToolUse: true, toolName: 'Bash', toolResult: { content: 'ok' } });
const errRow = msg({ type: 'error', content: 'failed', errorCode: 'provider_failed' });

const hidden = (list: ChatMessage[], ...on: [boolean | undefined] | []) =>
  [...getHiddenErrorIndexes(list, on.length ? on[0] : true)].sort();

describe('getHiddenErrorIndexes', () => {
  it('hides nothing while the preference is off or absent (default)', () => {
    assert.deepEqual(hidden([user, toolErr, errRow, reply], false), []);
    assert.deepEqual(hidden([user, toolErr, errRow, reply], undefined), []);
  });

  it('hides errored tool cards but keeps successful ones', () => {
    assert.deepEqual(hidden([user, toolOk, toolErr, reply]), [2]);
  });

  it('keeps errored interactive tools (AskUserQuestion / ExitPlanMode)', () => {
    const ask = msg({ isToolUse: true, toolName: 'AskUserQuestion', toolResult: { isError: true } });
    const plan = msg({ isToolUse: true, toolName: 'ExitPlanMode', toolResult: { isError: true } });
    assert.deepEqual(hidden([user, ask, plan, reply]), []);
  });

  it('hides an error row when the same turn also has an assistant reply', () => {
    assert.deepEqual(hidden([user, errRow, reply]), [1]);
    assert.deepEqual(hidden([user, reply, errRow]), [2]);
  });

  it('keeps an error row that is the only outcome of its turn', () => {
    assert.deepEqual(hidden([user, errRow]), []);
    assert.deepEqual(hidden([user, toolErr, errRow, user, reply]), [1]);
  });

  it('thinking and tool cards do not count as a reply for that exemption', () => {
    const thinking = msg({ isThinking: true, content: 'hmm' });
    assert.deepEqual(hidden([user, thinking, toolOk, errRow]), []);
  });

  it('keeps actionable and auth/connection error codes', () => {
    for (const code of ['conversation_not_found', 'stream_recovery_gap', 'oidc_reauth_required',
      'credential_revoked', 'disconnected', 'network']) {
      const row = msg({ type: 'error', content: 'x', errorCode: code });
      assert.deepEqual(hidden([user, row, reply]), [], code);
    }
  });

  it('never hides notices', () => {
    const notice = msg({ type: 'error', isNotice: true, content: 'n' });
    assert.deepEqual(hidden([user, notice, reply]), []);
  });
});
