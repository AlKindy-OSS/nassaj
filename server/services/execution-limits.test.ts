import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

mock.module('@/modules/websocket/services/session-outcome.service.js', {
  namedExports: { isOutcomeSignalKind: () => false, applyOutcomePayload: assert.fail },
});
const { WebSocketWriter, addSessionMirror, removeSessionMirrorsForSocket } =
  await import('@/modules/websocket/services/websocket-writer.service.js');

function socket(userId: number) {
  const frames: unknown[] = [];
  return { userId, readyState: 1, frames, send: (value: string) => frames.push(JSON.parse(value)) };
}

const identity = { sessionId: 'session-1', clientMsgId: 'cmid_1' };
const codex = { provider: 'codex', sandboxMode: 'workspace-write', approvalPolicy: 'on-request' } as const;

test('the sender sees this turn’s launch limits, never a shared viewer or the transcript', async () => {
  const sender = socket(1);
  const viewer = socket(2);
  const writer = new WebSocketWriter(sender, 1);
  addSessionMirror(identity.sessionId, viewer);
  try {
    const { sendExecutionLimits } = await import('./execution-limits.js');
    sendExecutionLimits(writer, identity, { ...codex, networkAccessEnabled: true });
    assert.deepEqual(sender.frames, [{
      type: 'execution-limits', ...identity, provider: 'codex', sandbox: 'workspace-write',
      network: 'enabled', approval: 'on-request', enforcement: 'sdk',
    }]);
    assert.deepEqual(viewer.frames, []);
    writer.updateWebSocket(viewer);
    sendExecutionLimits(writer, identity, codex);
    assert.deepEqual(viewer.frames, []);
  } finally {
    removeSessionMirrorsForSocket(viewer);
  }
});

test('a revoked run, missing identity or non-chat writer cannot unicast or broadcast limits', async () => {
  const { sendExecutionLimits } = await import('./execution-limits.js');
  const sender = socket(1);
  const writer = new WebSocketWriter(sender, 1);
  sendExecutionLimits(writer, { ...identity, clientMsgId: null }, codex);
  sendExecutionLimits(writer, { ...identity, sessionId: '../not-an-id' }, codex);
  sendExecutionLimits(new WebSocketWriter(sender), identity, codex);
  writer.isRunOutputRevoked = () => true;
  sendExecutionLimits(writer, identity, codex);
  sendExecutionLimits({ userId: 1, ws: sender, send: assert.fail } as never, identity, codex);
  assert.deepEqual(sender.frames, []);
});

test('only resolved settings can describe each launcher and a tool broker never implies sandboxing', async () => {
  const { sendExecutionLimits } = await import('./execution-limits.js');
  const sender = socket(1);
  const writer = new WebSocketWriter(sender, 1);
  const cases = [
    [codex, 'workspace-write', 'default-off', 'on-request', 'sdk'],
    [{ ...codex, approvalPolicy: 'never', sandboxMode: 'danger-full-access' }, 'danger-full-access', 'unrestricted', 'never', 'sdk'],
    [{ provider: 'claude', mode: 'plan' }, 'unknown', 'unknown', 'plan', 'sdk'],
    [{ provider: 'opencode', mode: 'acceptEdits' }, 'unknown', 'unknown', 'acceptEdits', 'tool-broker'],
    [{ provider: 'dsh', mode: 'dontAsk' }, 'unknown', 'unknown', 'dontAsk', 'tool-broker'],
    [{ provider: 'antigravity', transport: 'print', skip: true }, 'unknown', 'unknown', 'skip', 'print'],
    [{ provider: 'antigravity', transport: 'acp', skip: true }, 'unknown', 'unknown', 'skip', 'acp'],
    [{ provider: 'claude', mode: '/private/home' }, 'unknown', 'unknown', 'unknown', 'sdk'],
  ] as const;
  for (const [launch, sandbox, network, approval, enforcement] of cases) {
    const resolved = { ...launch, env: { TOKEN: 'ignored' }, network: 'enabled' };
    sendExecutionLimits(writer, identity, resolved);
    assert.deepEqual(sender.frames.pop(), {
      type: 'execution-limits', ...identity, provider: launch.provider, sandbox, network, approval, enforcement,
    });
  }
});

test('unrecognized fields, malformed identities and spoofed combinations are rejected by the shared reader', async () => {
  const { readExecutionLimits } = await import('../../shared/execution-limits.contract.js');
  const frame = { ...identity, type: 'execution-limits', provider: 'codex', sandbox: 'workspace-write',
    network: 'default-off', approval: 'on-request', enforcement: 'sdk' };
  assert.deepEqual(readExecutionLimits(frame), frame);
  for (const bad of [null, [], {}, { ...frame, token: 'secret' }, { ...frame, approval: 'other' },
    { ...frame, clientMsgId: 'a'.repeat(129) }, { ...frame, provider: 'dsh' }, { ...frame, network: 'unrestricted' }]) {
    assert.equal(readExecutionLimits(bad), null);
  }
});
