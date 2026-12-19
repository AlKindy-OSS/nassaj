/**
 * ADR-268 S1: the generation-aware seam. The supported set stays {1}; an unreadable version
 * keeps the B-2078 admission (gen 1, the parity hello is the gate); major 2 or more is
 * refused. Gen-1 concerns are today's functions, bound unchanged.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  PARITY_ERROR_TEXT,
  applyOpenCodeParityEnv,
  configuredOpenCodeMcpServers,
  ensureParityPluginDir,
  parityToolErrorCode,
} from '../opencode-parity-launch.js';
import { prepareOpenCodeParityTurn } from '../opencode-parity-runtime.js';
import { createOpenCodeStderrReader, resolveOpenCodePermissionParity } from '../opencode-run-permissions.js';
import { OPENCODE_MAJOR_UNSUPPORTED_CODE, resolveOpenCodeAdapter } from '../opencode-version-gate.js';

import { OPENCODE_SUPPORTED_MAJOR, openCodeAdapterFor } from './opencode-adapter.js';

test('the supported set stays {1}; an unreadable major keeps the B-2078 admission', () => {
  assert.equal(OPENCODE_SUPPORTED_MAJOR, 1);
  assert.equal(openCodeAdapterFor(1)?.generation, 1);
  assert.equal(openCodeAdapterFor(null)?.generation, 1);
  for (const major of [2, 3, 10]) assert.equal(openCodeAdapterFor(major), null, `major ${major}`);
});

test('gen-1 concerns are today\'s functions, unchanged', () => {
  const gen1 = openCodeAdapterFor(1)!;
  assert.equal(gen1.permissions.resolveLaunch, resolveOpenCodePermissionParity);
  assert.equal(gen1.parityPlugin.ensure, ensureParityPluginDir);
  assert.equal(gen1.launch.applyParityEnv, applyOpenCodeParityEnv);
  assert.equal(gen1.launch.configuredMcpServers, configuredOpenCodeMcpServers);
  assert.equal(gen1.launch.prepareParityTurn, prepareOpenCodeParityTurn);
  assert.equal(gen1.events.parityToolErrorCode, parityToolErrorCode);
  assert.equal(gen1.events.parityErrorText, PARITY_ERROR_TEXT);
  assert.equal(gen1.events.createStderrReader, createOpenCodeStderrReader);
});

test('gen-1 spawnTurn keeps one detached run child with fd 3 as the parity channel', () => {
  const { launch } = openCodeAdapterFor(1)!;
  let seen: unknown = null;
  const spawn = ((binary: string, args: string[], options: object) => {
    seen = { binary, args, options };
    throw new Error('captured');
  }) as never;
  assert.throws(() => launch.spawnTurn({
    spawn, binary: 'opencode', args: ['run', '--format', 'json'], cwd: '/w', env: { A: '1' }, prepared: {} as never, turn: {} as never,
  }), /captured/u);
  assert.deepEqual(seen, { binary: 'opencode', args: ['run', '--format', 'json'],
    options: { cwd: '/w', stdio: ['pipe', 'pipe', 'pipe', 'pipe'], env: { A: '1' }, detached: true } });
});

test('gen-1 run argv keeps its layout', () => {
  const { launch } = openCodeAdapterFor(1)!;
  assert.deepEqual(launch.buildRunArgs({
    sessionId: 'ses_1', model: 'glm/glm-4.6', permissionArgs: ['--agent', 'plan'], filePaths: ['/a', '/b'],
  }), ['run', '--format', 'json', '--session', 'ses_1', '--model', 'glm/glm-4.6', '--agent', 'plan',
    '--file', '/a', '--file', '/b']);
  assert.deepEqual(launch.buildRunArgs({ sessionId: null, model: null, permissionArgs: [], filePaths: [] }),
    ['run', '--format', 'json']);
});

test('gen-1 argv guard refuses every flag that bypasses the parity plugin', () => {
  const { launch } = openCodeAdapterFor(1)!;
  for (const flag of ['--pure', '--command', '--attach', '--port', '--dangerously-skip-permissions']) {
    assert.throws(() => launch.assertArgsAllowed(['run', flag]), /bypasses the nassaj parity plugin/u, flag);
  }
  assert.doesNotThrow(() => launch.assertArgsAllowed(['run', '--format', 'json']));
});

test('gen-1 events read the session id as before', () => {
  const { events } = openCodeAdapterFor(1)!;
  assert.equal(events.sessionIdOf({ sessionID: 'ses_a' }), 'ses_a');
  assert.equal(events.sessionIdOf({ sessionId: 'ses_b' }), 'ses_b');
  assert.equal(events.sessionIdOf({}), null);
  assert.equal(events.sessionIdOf(null), null);
  assert.equal(events.sessionIdOf('text'), null);
});

function gateDeps(output: string | null) {
  return {
    resolveBinary: () => '/home/op/.opencode/bin/opencode',
    runVersion: async () => output,
    fileKey: () => null,
  };
}

test('the installed binary selects the adapter or the typed refusal', async () => {
  for (const output of ['1.18.32\n', null, 'unknown']) {
    const admission = await resolveOpenCodeAdapter(gateDeps(output), new Map());
    assert.equal(admission.refusal, null, String(output));
    assert.equal(admission.adapter?.generation, 1, String(output));
  }
  const refused = await resolveOpenCodeAdapter(gateDeps('opencode v2.6.4'), new Map());
  assert.equal(refused.adapter, null);
  assert.equal(refused.refusal?.code, OPENCODE_MAJOR_UNSUPPORTED_CODE);
  assert.equal(refused.refusal?.installedVersion, '2.6.4');
});
