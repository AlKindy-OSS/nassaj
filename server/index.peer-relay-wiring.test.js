/**
 * T-2276 — which real functions server/index.js hands the relay. index.js starts the server when it
 * is imported, so, as in index.security.test.js, the test reads the real source text of the call and
 * evaluates it, with a stand-in for each name it uses. A changed line there fails here.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const SOURCE = fs.readFileSync(path.join(import.meta.dirname, 'index.js'), 'utf8');

/** The object index.js passes to its one call of `name`; a name with no stand-in here is a no-op. */
function argumentOf(name, standIns) {
  const calls = [...SOURCE.matchAll(new RegExp(`^(?:const \\w+ = )?${name}\\((\\{\\n[\\s\\S]*?\\n\\})\\);$`, 'gmu'))];
  assert.equal(calls.length, 1, `index.js calls ${name} once`);
  const scope = new Proxy(standIns, {
    has: () => true,
    get: (names, key) => (key === Symbol.unscopables ? undefined : names[key] ?? globalThis[key] ?? (() => undefined)),
  });
  return new Function('scope', `with (scope) { return (${calls[0][1]}); }`)(scope);
}

test('the relay asks who was added to the project before sending, and who reads the session before naming it', () => {
  const isSharedSessionWriter = () => true;
  const isSessionVisibleToUser = () => true;
  const relay = argumentOf('createPeerRelayRuntime', { isSharedSessionWriter, isSessionVisibleToUser });
  assert.equal(relay.isProjectMember, isSharedSessionWriter);
  assert.equal(relay.canReadSession, isSessionVisibleToUser);
});

test('a session is busy while its Claude runs here, or in a process the last server left behind', () => {
  const alive = { here: false, orphan: false };
  const relay = argumentOf('createPeerRelayRuntime', {
    isClaudeSDKSessionActive: (id) => id === 's' && alive.here, orphanRunControl: { isAlive: (id) => id === 's' && alive.orphan },
  });
  assert.equal(relay.isSessionRunLive('s'), false);
  assert.equal(relay.isSessionRunLive('s', alive.here = true), true);
  alive.here = false;
  assert.equal(relay.isSessionRunLive('s', alive.orphan = true), true);
});

test('a relayed turn\'s prompt answers to the same membership rule', () => {
  const isSharedSessionWriter = () => true;
  const isOwnVisibleSession = () => true;
  const authority = argumentOf('configureClaudeSharedTurnAuthority', { isSharedSessionWriter, isOwnVisibleSession });
  assert.equal(authority.isSharedWriter, isSharedSessionWriter);
  assert.equal(authority.isSessionOwner, isOwnVisibleSession, 'the owner stops it, removed from the project or not');
});
