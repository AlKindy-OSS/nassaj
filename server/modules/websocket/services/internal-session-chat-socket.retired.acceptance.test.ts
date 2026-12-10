/**
 * T-2168 acceptance: the retired team room (T-2166) has no live socket left.
 * An upgrade to `/internal-session-chat` is handled exactly like any unknown
 * path (plain close, no room admission, no terminal 4404 contract), the room
 * realtime registry is gone from the module surface, the dev proxy no longer
 * forwards the path, and the notification bell realtime on `/ws` is kept.
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import test, { before } from 'node:test';

const { initializeDatabase } = await import('@/modules/database/index.js');
const internalChat = await import('@/modules/internal-session-chat/index.js') as Record<string, unknown>;
const { createWebSocketServer } = await import('./websocket-server.service.js');

/** A `ws`-shaped socket that records its closes. */
class FakeSocket extends EventEmitter {
  readyState = 1;
  readonly closes: Array<[number, string]> = [];
  send(): void {}
  ping(): void {}
  terminate(): void {}
  close(code = 1000, reason = ''): void {
    if (this.readyState !== 1) return;
    this.readyState = 3;
    this.closes.push([code, reason]);
    this.emit('close', code, Buffer.from(reason));
  }
}

before(async () => {
  assert.ok(process.env.DATABASE_PATH, 'Use the isolated node test runner');
  await initializeDatabase();
});

function closesFor(route: string): Array<[number, string]> {
  const gateway = createWebSocketServer(createServer(), {
    verifyClient: {} as never, chat: {} as never, shell: {} as never, terminal: {} as never,
  });
  try {
    const socket = new FakeSocket();
    gateway.emit('connection', socket, { url: route, headers: {} });
    return socket.closes;
  } finally {
    gateway.close();
  }
}

test('an /internal-session-chat upgrade is closed like any unknown path', () => {
  const unknown = closesFor('/definitely-not-a-socket-path');
  assert.deepEqual(unknown, [[1000, '']]);
  assert.deepEqual(closesFor('/internal-session-chat?sessionId=room'), unknown);
  assert.deepEqual(closesFor('/internal-session-chat'), unknown);
});

test('the room realtime registry and socket admission are no longer exported', () => {
  for (const name of ['internalChatRealtime', 'handleInternalChatConnection']) {
    assert.equal(name in internalChat, false, name);
  }
});

test('the notification bell realtime stays exported', () => {
  assert.equal(typeof internalChat.configureNotificationSockets, 'function');
  assert.equal(typeof internalChat.notificationRealtime, 'object');
});

test('the dev proxy no longer forwards /internal-session-chat', () => {
  const viteConfig = readFileSync(path.join(process.cwd(), 'vite.config.js'), 'utf8');
  assert.equal(viteConfig.includes('/internal-session-chat'), false);
  assert.ok(viteConfig.includes("'/ws'"), 'the /ws proxy that carries the bell stays');
});
