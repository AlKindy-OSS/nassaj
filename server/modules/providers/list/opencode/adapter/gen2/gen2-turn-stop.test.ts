/**
 * B-2081: once a gen-2 turn was killed (Stop, refusal, revoked fence), `run --server` is never
 * spawned, so no prompt can reach a `serve` that is still shutting down.
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';

import type { OpenCodeSpawnTurnInput } from '../opencode-adapter.js';

import { Gen2TurnProcess } from './turn.js';
import type { ServeProcess } from './serve.js';

function fakeServe(): ServeProcess & { stops: number } {
  const child = Object.assign(new EventEmitter(), { pid: 999_999_001, stdio: [] });
  const serve = {
    child, password: 'p', stops: 0,
    exited: new Promise<void>(() => {}),
    listening: new Promise(() => {}),
    stop: async () => { serve.stops += 1; },
  };
  return serve as unknown as ServeProcess & { stops: number };
}

function turnInput(spawned: string[][]): OpenCodeSpawnTurnInput {
  return {
    spawn: ((_binary: string, argv: readonly string[]) => { spawned.push([...argv]); return new EventEmitter(); }) as never,
    binary: '/nonexistent/opencode', args: ['run', '--format', 'json'], cwd: '/var/tmp', env: {},
    prepared: {} as never, turn: {} as never,
  };
}

test('kill() before the release: startRun spawns no run', () => {
  const spawned: string[][] = [];
  const serve = fakeServe();
  const turn = new Gen2TurnProcess(serve, turnInput(spawned));
  turn.onListening('http://127.0.0.1:1');
  turn.kill();
  turn.startRun('the prompt');
  assert.deepEqual(spawned, []);
  assert.ok(serve.stops >= 1, 'serve is stopped');
});
