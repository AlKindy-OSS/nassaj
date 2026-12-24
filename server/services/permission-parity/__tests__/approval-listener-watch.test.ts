/**
 * approval-listener-watch.test — ADR-275 S12: a prompt ends once nobody has been listening for
 * the grace window, however the tabs came and went; a live listener is never cut off.
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';

import { watchListenerLoss } from '@/services/permission-parity/approval-listener-watch.js';

const GRACE_MS = 60;
const wait = (ms: number) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** A writer whose primary tab and other tab open and close; counts the abandonments. */
function setup({ primary = true, other = false } = {}) {
  const socket = () => Object.assign(new EventEmitter(), { readyState: 1 });
  const writer = { ws: socket(), other, isPrimarySocketAlive() { return this.ws.readyState === 1; }, hasLiveMirror() { return this.other; } };
  const close = () => { writer.ws.readyState = 3; writer.ws.emit('close'); };
  if (!primary) close();
  let ended = 0;
  const detach = watchListenerLoss(writer, 's', () => { ended += 1; }, GRACE_MS);
  return { writer, close, detach, socket, ended: () => ended };
}

describe('listener loss while the primary tab is gone', () => {
  it('a tab that came back is not cut off, and its own loss ends the prompt', async () => {
    const { writer, close, ended, detach } = setup();
    close();
    writer.other = true;
    await wait(GRACE_MS * 3);
    assert.equal(ended(), 0, 'the returned tab is listening');
    writer.other = false;
    await wait(GRACE_MS / 2);
    assert.equal(ended(), 0, 'the window starts when the last tab closes');
    await wait(GRACE_MS * 2);
    assert.equal(ended(), 1);
    detach?.();
  });

  it('another tab open at the time keeps the prompt until it closes too', async () => {
    const { writer, close, ended, detach } = setup({ other: true });
    close();
    await wait(GRACE_MS * 3);
    assert.equal(ended(), 0);
    writer.other = false;
    await wait(GRACE_MS * 2.5);
    assert.equal(ended(), 1);
    detach?.();
  });

  it('a tab closed before the question starts the window at once', async () => {
    const { ended, detach } = setup({ primary: false });
    await wait(GRACE_MS / 2);
    assert.equal(ended(), 0);
    await wait(GRACE_MS * 2);
    assert.equal(ended(), 1);
    detach?.();
  });

  it('a closed primary with another live tab from the start is not cut off', async () => {
    const { ended, detach } = setup({ primary: false, other: true });
    await wait(GRACE_MS * 3);
    assert.equal(ended(), 0);
    detach?.();
  });

  it('a swapped-in primary stops the count and is watched instead; detaching stops everything', async () => {
    const { writer, close, socket, ended, detach } = setup();
    close();
    writer.ws = socket();
    await wait(GRACE_MS * 3);
    assert.equal(ended(), 0);
    assert.equal(writer.ws.listenerCount('close'), 1);
    close();
    detach?.();
    await wait(GRACE_MS * 2);
    assert.equal(ended(), 0);
    assert.equal(writer.ws.listenerCount('close'), 0);
  });
});
