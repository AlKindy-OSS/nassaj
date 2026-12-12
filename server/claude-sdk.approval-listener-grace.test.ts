/**
 * B-SEC-APPROVAL-WEDGE grace: a transient socket drop must not cancel a pending
 * approval at once. Incident 2026-12-12 (session a8508e27): an AskUserQuestion
 * was cancelled 2s after it was asked because the browser socket closed with
 * 1006; the client reconnected and the re-asked prompt was answered normally.
 * The watcher now waits a grace window and re-checks for a live listener.
 */
import './shared/__tests__/stub-harness-binaries.js';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test, { mock } from 'node:test';

mock.module('@anthropic-ai/claude-agent-sdk', {
  namedExports: { query: () => { throw new Error('not used'); }, createSdkMcpServer: () => ({}), tool: () => ({}) },
});

const sdk = (await import('./claude-sdk.js')) as unknown as Record<string, any>;

const OPEN = 1;
const CLOSED = 3;
const GRACE_MS = 40;

/** A socket double that emits `close` like the `ws` library does. */
function fakeSocket(readyState = OPEN) {
  const socket = new EventEmitter() as EventEmitter & { readyState: number };
  socket.readyState = readyState;
  return socket;
}

/** A writer double exposing the two members the watcher reads. */
function fakeWriter(socket: ReturnType<typeof fakeSocket>) {
  return {
    ws: socket,
    isPrimarySocketAlive() { return this.ws?.readyState === OPEN; },
  };
}

function pendingApproval(requestId: string) {
  let settled: unknown;
  const decision = sdk.waitForToolApproval(requestId, {
    timeoutMs: 5_000,
    metadata: { _sessionId: `grace-${requestId}`, _ownerUserId: 1, _toolName: 'AskUserQuestion', _input: {} },
  }).then((value: unknown) => { settled = value; return value; });
  return { decision, isSettled: () => settled !== undefined };
}

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

test('a socket close does not cancel the approval before the grace window ends', async () => {
  const socket = fakeSocket();
  const writer = fakeWriter(socket);
  const approval = pendingApproval('grace-1');
  const detach = sdk.watchApprovalListenerLoss('grace-1', writer, 'grace-grace-1', { graceMs: GRACE_MS });

  socket.readyState = CLOSED;
  socket.emit('close');
  await wait(5);
  assert.equal(approval.isSettled(), false, 'cancelled before the grace window ended');

  writer.ws = fakeSocket(OPEN); // the tab reconnects and the writer is swapped
  await wait(GRACE_MS * 2);
  assert.equal(approval.isSettled(), false, 'cancelled although a listener came back');

  detach?.();
  sdk.resolveToolApproval('grace-1', { allow: true, requesterUserId: 1 });
  assert.equal((await approval.decision).allow, true);
});

test('the approval is cancelled when nobody comes back within the grace window', async () => {
  const socket = fakeSocket();
  const approval = pendingApproval('grace-2');
  sdk.watchApprovalListenerLoss('grace-2', fakeWriter(socket), 'grace-grace-2', { graceMs: GRACE_MS });

  socket.readyState = CLOSED;
  socket.emit('close');
  const decision = await approval.decision;
  assert.deepEqual(decision, { allow: false, cancelled: true });
});

test('after a reconnect the watch follows the new socket and its later loss', async () => {
  const first = fakeSocket();
  const writer = fakeWriter(first);
  const approval = pendingApproval('grace-3');
  sdk.watchApprovalListenerLoss('grace-3', writer, 'grace-grace-3', { graceMs: GRACE_MS });

  first.readyState = CLOSED;
  first.emit('close');
  const second = fakeSocket(OPEN);
  writer.ws = second;
  await wait(GRACE_MS * 2);
  assert.equal(approval.isSettled(), false);

  second.readyState = CLOSED;
  second.emit('close');
  assert.deepEqual(await approval.decision, { allow: false, cancelled: true });
});

test('detaching after the approval settles stops a pending grace timer', async () => {
  const socket = fakeSocket();
  const approval = pendingApproval('grace-4');
  const detach = sdk.watchApprovalListenerLoss('grace-4', fakeWriter(socket), 'grace-grace-4', { graceMs: GRACE_MS });

  socket.readyState = CLOSED;
  socket.emit('close');
  sdk.resolveToolApproval('grace-4', { allow: true, requesterUserId: 1 });
  detach?.();
  assert.equal((await approval.decision).allow, true);
  assert.equal(socket.listenerCount('close'), 0);
});
