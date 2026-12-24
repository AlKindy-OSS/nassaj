/**
 * B-2081 (qa-critic, ADR-268 S2 review): a turn stopped or revoked while the prompt waits for
 * the hello and Claude's UserPromptSubmit hooks must never hand the prompt to OpenCode. The
 * window is real on both generations: the hooks run during the ~9 s plugin start-up. The
 * process layout is faked here (a duplex that plays the plugin's hello), so the shared release
 * logic is driven exactly as either generation drives it.
 */
// B-1349: FIRST import — HOME becomes a /var/tmp sandbox before anything reads it.
import '@/shared/__tests__/sandbox-home.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Duplex } from 'node:stream';
import { after, describe, it } from 'node:test';

import { OPENCODE_PARITY_PROTOCOL } from './adapter/__tests__/single-child.js';
import {
  OPENCODE_RUNTIME_CODES,
  type ParityTurnIo,
  prepareOpenCodeParityTurn,
  startParityTurnWith,
} from './opencode-parity-runtime.js';

const scratch = fs.mkdtempSync(path.join(fs.realpathSync('/var/tmp'), 'oc-parity-stop-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

/** A channel that answers the challenge with a valid hello and reports the server's accept. */
function pluginChannel(onAccepted: () => void): Duplex {
  const channel = new Duplex({
    read() {},
    write(chunk, _encoding, done) {
      for (const line of String(chunk).split('\n').filter(Boolean)) {
        const frame = JSON.parse(line);
        if (frame.type === 'challenge') {
          channel.push(`${JSON.stringify({ type: 'hello', id: 'h', nonce: frame.nonce, pluginDigest: 'digest-1',
            protocol: OPENCODE_PARITY_PROTOCOL })}\n`);
        } else if (frame.id === 'h' && frame.ok === true) onAccepted();
      }
      done();
    },
  });
  return channel;
}

type Harness = { delivered: string[]; kills: number; gate: (verdict: object) => void; accepted: Promise<void> };

function startTurn(isRevoked?: () => boolean, over: { io?: Partial<ParityTurnIo>; timeoutMs?: number } = {}) {
  let release!: (verdict: object) => void;
  const gatePromise = new Promise<object>((resolve) => { release = resolve; });
  let accept!: () => void;
  const harness: Harness = { delivered: [], kills: 0, gate: (verdict) => release(verdict),
    accepted: new Promise((resolve) => { accept = resolve; }) };
  const io: ParityTurnIo = {
    channel: pluginChannel(() => accept()) as unknown as ParityTurnIo['channel'],
    exited: new Promise(() => {}),
    protocol: OPENCODE_PARITY_PROTOCOL,
    helloPolicy: (nonce) => ({ nonce, protocol: OPENCODE_PARITY_PROTOCOL, pluginDigest: 'digest-1' }),
    deliver: (text) => { harness.delivered.push(text); },
    kill: () => { harness.kills += 1; },
    cleanup: async () => {},
    callIdOf: (part) => part.callID,
    ...over.io,
  };
  const prepared = prepareOpenCodeParityTurn({
    createEngine: () => ({ decideTool: async () => ({ decision: 'deny' as const }), userPromptSubmit: () => gatePromise }),
    mirrorHome: scratch, sessionId: null, cwd: scratch,
  });
  const parity = startParityTurnWith(prepared, { pluginDigest: 'digest-1', prompt: 'the prompt', userText: 'the prompt',
    userId: null, writer: null, timeoutMs: over.timeoutMs ?? 4000, ...(isRevoked ? { isRevoked } : {}) } as never, io);
  return { harness, parity };
}

describe('a stopped or revoked turn never releases its prompt', () => {
  it('control: an accepted hello and a passing hook deliver the prompt once', async () => {
    const { harness, parity } = startTurn();
    await harness.accepted;
    harness.gate({ blocked: false });
    assert.deepEqual(await parity.released, { ok: true });
    assert.deepEqual(harness.delivered, ['the prompt']);
  });

  it('stop() while the hooks run: nothing delivered, the turn ends as stopped', async () => {
    const { harness, parity } = startTurn();
    await harness.accepted;
    parity.stop();
    harness.gate({ blocked: false });
    const outcome = await parity.released;
    assert.equal(outcome.ok, false);
    assert.equal(!outcome.ok && outcome.code, OPENCODE_RUNTIME_CODES.stopped);
    assert.deepEqual(harness.delivered, []);
    assert.ok(harness.kills >= 1);
  });

  it('stop() before the hello: nothing delivered', async () => {
    const { harness, parity } = startTurn();
    parity.stop();
    await harness.accepted;
    harness.gate({ blocked: false });
    assert.equal((await parity.released).ok, false);
    assert.deepEqual(harness.delivered, []);
  });

  for (const noticed of ['the exit', 'the exit, before the stop', 'the hello timeout', 'a failed start'] as const) {
    it(`stop() before the hello, and ${noticed} is noticed first: still ends as stopped`, async () => {
      let exit!: () => void;
      const exited = new Promise<void>((resolve) => { exit = resolve; });
      let started!: (ready: boolean) => void;
      const ready = new Promise<boolean>((resolve) => { started = resolve; });
      const { parity } = startTurn(undefined, { timeoutMs: noticed === 'the hello timeout' ? 20 : 4000,
        io: { exited, ready, kill: () => { if (noticed === 'the exit') exit(); if (noticed === 'a failed start') started(false); } } });
      if (noticed === 'the exit, before the stop') exit();
      parity.stop();
      const outcome = await parity.released;
      assert.equal(!outcome.ok && outcome.code, OPENCODE_RUNTIME_CODES.stopped);
    });
  }

  it('a process that is gone, or a refused hello, without a stop is still reported as not loaded', async () => {
    const { parity } = startTurn(undefined, { io: { exited: Promise.resolve(), ready: new Promise(() => {}) } });
    const outcome = await parity.released;
    parity.stop();
    assert.equal(!outcome.ok && outcome.code, OPENCODE_RUNTIME_CODES.notLoaded);
    const refused = startTurn(undefined, { io: { helloPolicy: () => ({}) } });
    const answer = await refused.parity.released;
    assert.equal(!answer.ok && answer.code, OPENCODE_RUNTIME_CODES.notLoaded);
  });

  it('the run fence revoked while the hooks run: nothing delivered, the tree is killed', async () => {
    let revoked = false;
    const { harness, parity } = startTurn(() => revoked);
    await harness.accepted;
    revoked = true;
    harness.gate({ blocked: false });
    const outcome = await parity.released;
    assert.equal(!outcome.ok && outcome.code, OPENCODE_RUNTIME_CODES.stopped);
    assert.deepEqual(harness.delivered, []);
    assert.ok(harness.kills >= 1);
  });
});
