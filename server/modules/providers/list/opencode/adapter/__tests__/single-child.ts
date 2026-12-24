/** Process double for suites that inject a single fake stdout stream or a pipe client. */
import type { ChildProcess } from 'node:child_process';

import { normalizeHelloPolicy } from '@/services/permission-parity/parity-broker.js';
import { openPluginPipeOnWindows, pipeSpawnOptions } from '@/platform/policy-channel.js';

import { applyOpenCodeParityEnv, configuredOpenCodeMcpServers, ensureParityPluginDir } from '../../opencode-parity-launch.js';
import * as runtime from '../../opencode-parity-runtime.js';
import type { OpenCodeParityPrepared, ParityTurnInput, ParityTurnIo } from '../../opencode-parity-runtime.js';
import type { OpenCodeRelay } from '../../opencode-relay.js';
import { createOpenCodeStderrReader, resolveOpenCodePermissionParity } from '../../opencode-run-permissions.js';
import { assertGen2RunArgs, gen2RunArgs } from '../gen2/argv.js';
import { OPENCODE_GEN2_EVENTS } from '../gen2/events.js';
import { OPENCODE_GEN2_STORE } from '../gen2/store.js';
import type { OpenCodeLaunch } from '../opencode-adapter.js';

export const OPENCODE_PARITY_PROTOCOL = 'nassaj-opencode-parity/1';
type Channel = NonNullable<Awaited<ParityTurnIo['channel']>>;
type FixtureInput = ParityTurnInput & { child: ChildProcess; pipe?: { connected: Promise<Channel> } | null };

/** Fixture: the `run` child itself carries fd 3 and reads the prompt on stdin. */
function fixtureTurnIo(input: FixtureInput): ParityTurnIo {
  const { child } = input;
  return {
    channel: input.pipe ? input.pipe.connected : child.stdio[3] as Channel | null | undefined,
    exited: new Promise<void>((resolve) => { child.once('exit', () => resolve()); child.once('error', () => resolve()); }),
    protocol: OPENCODE_PARITY_PROTOCOL,
    helloPolicy: (nonce) => fixtureHelloPolicy({ nonce, pluginDigest: input.pluginDigest, protocol: OPENCODE_PARITY_PROTOCOL }, input.relay),
    deliver: (text) => {
      child.stdin?.on('error', () => {});
      child.stdin?.end(text);
    },
    // Between two runs of one turn the child is gone and its pid may be another process's.
    kill: () => { if ((child.exitCode ?? child.signalCode ?? null) === null) void runtime.killChildTree(child); },
    cleanup: async () => {
      // A leader that already exited may have a reused pid: only its group is signalled then.
      if (child.exitCode === null && child.signalCode === null) await runtime.killChildTree(child);
      else if (child.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } }
    },
    callIdOf: (part) => part.callID,
  };
}

/**
 * After spawn: the parity side of one turn. `released` settles once the prompt was written
 * (ok) or the tree was killed before it (refusal code). Call `onStdoutEvent` for every parsed
 * stdout line and `finish` once the child closed.
 */
export function startOpenCodeParityTurn(prepared: OpenCodeParityPrepared, input: FixtureInput) {
  return runtime.startParityTurnWith(prepared, input, fixtureTurnIo(input));
}

/** The fixture hello check; its reply carries the session relay over fd 3, the only channel tool processes cannot read. */
function fixtureHelloPolicy(expected: { nonce: string; pluginDigest: string; protocol: string }, relay: OpenCodeRelay | null | undefined) {
  if (!relay) return expected;
  const policy = normalizeHelloPolicy(expected);
  return { check: (frame: unknown) => {
    const verdict = policy.check(frame);
    return verdict.ok ? { ...verdict, reply: { relay: { server: relay.server, url: relay.url, token: relay.token } } } : verdict;
  } };
}

// Stream-only suites provide their own mock prompt delivery instead of opening a channel.
const startFixture = (runtime as { startOpenCodeParityTurn?: typeof startOpenCodeParityTurn }).startOpenCodeParityTurn
  ?? startOpenCodeParityTurn;

export const fixtureLaunch: OpenCodeLaunch = {
  offersRelay: true, buildRunArgs: gen2RunArgs, assertArgsAllowed: assertGen2RunArgs,
  applyParityEnv: applyOpenCodeParityEnv, configuredMcpServers: configuredOpenCodeMcpServers,
  prepareParityTurn: runtime.prepareOpenCodeParityTurn,
  spawnTurn({ spawn, binary, args, cwd, env, prepared, turn }) {
    const pipe = openPluginPipeOnWindows();
    const child = spawn(binary, args, pipeSpawnOptions({ cwd, stdio: ['pipe', 'pipe', 'pipe', 'pipe'], env, detached: true }, pipe));
    if (pipe) child.once('close', pipe.close);
    const process = Object.assign(child, { turnPids: () => child.pid ? [child.pid] : [] });
    return { process: process as never, parityTurn: startFixture(prepared, { ...turn, child, pipe }) };
  },
};

export const fixtureAdapter = {
  generation: 2, launch: fixtureLaunch, parityPlugin: { ensure: ensureParityPluginDir },
  permissions: { resolveLaunch: resolveOpenCodePermissionParity }, store: OPENCODE_GEN2_STORE,
  events: { ...OPENCODE_GEN2_EVENTS, createStderrReader: createOpenCodeStderrReader },
};
