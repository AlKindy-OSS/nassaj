import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { ChatMessage } from '../../types/types';

import { getHiddenErrorIndexes } from './hideErrors.js';

// "Hide errors" preference (default OFF). When ON, errored tool cards and error
// rows with nothing for the user to do are dropped. Actionable failures (stale
// resume, sign-in, quota, send/upload refusals) always stay, as do notices and
// interactive tool prompts.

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

  it('hides an error row whether or not its turn has an assistant reply', () => {
    assert.deepEqual(hidden([user, errRow, reply]), [1]);
    assert.deepEqual(hidden([user, reply, errRow]), [2]);
    assert.deepEqual(hidden([user, errRow]), [1]);
  });

  it('hides a runtime cancellation row while the turn is still running', () => {
    const cancelled = msg({ type: 'error', content: 'Tool use was cancelled by the runtime' });
    const thinking = msg({ isThinking: true, content: 'hmm' });
    assert.deepEqual(hidden([user, thinking, toolOk, cancelled]), [3]);
  });

  it('hides error rows with no action for the user (generic provider and connection codes)', () => {
    for (const code of ['provider_failed', 'disconnected', 'network', 'codex_turn_failed', undefined]) {
      const row = msg({ type: 'error', content: 'x', errorCode: code });
      assert.deepEqual(hidden([user, row]), [1], String(code));
    }
  });

  it('keeps actionable error rows: stale resume, recovery gap, sign-in and quota codes', () => {
    for (const code of ['conversation_not_found', 'stream_recovery_gap', 'authentication_required',
      'provider_auth_failed', 'oidc_reauth_required', 'credential_revoked', 'usage_limit',
      'rate_limited', 'attachment_rejected']) {
      const row = msg({ type: 'error', content: 'x', errorCode: code });
      assert.deepEqual(hidden([user, row]), [], code);
    }
  });

  it('keeps a stale-resume row identified only by staleSessionId', () => {
    const stale = msg({ type: 'error', content: 'x', staleSessionId: 'old-1' });
    assert.deepEqual(hidden([user, stale]), []);
  });

  it('keeps a client-side failure flagged as actionable (file upload)', () => {
    const upload = msg({ type: 'error', content: 'Failed to upload files: too big', actionableError: true });
    assert.deepEqual(hidden([user, upload]), []);
  });

  it('never hides notices', () => {
    const notice = msg({ type: 'error', isNotice: true, content: 'n' });
    assert.deepEqual(hidden([user, notice, reply]), []);
  });
});
