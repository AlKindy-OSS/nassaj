/**
 * ADR-268 gen-2 launch: Nassaj's own `serve` (fd 3) and `run --server` (turn.ts), the one argv
 * builder (argv.ts) and the env contract (env.ts).
 */
import { configuredOpenCodeMcpServers } from '../../opencode-parity-launch.js';
import { prepareOpenCodeParityTurn } from '../../opencode-parity-runtime.js';
import type { OpenCodeLaunch } from '../opencode-adapter.js';

import { assertGen2RunArgs, gen2RunArgs } from './argv.js';
import { applyOpenCode2ParityEnv } from './env.js';
import { configuredOpenCode2McpServers } from './mcp.js';
import { spawnOpenCode2Turn } from './turn.js';

/** Gen-2 process start. */
export const OPENCODE_GEN2_LAUNCH: OpenCodeLaunch = Object.freeze({
  offersRelay: process.platform !== 'win32',
  requiresRelayAck: true,
  buildRunArgs: gen2RunArgs,
  assertArgsAllowed: assertGen2RunArgs,
  applyParityEnv: applyOpenCode2ParityEnv,
  configuredMcpServers: configuredOpenCode2McpServers as typeof configuredOpenCodeMcpServers,
  prepareParityTurn: prepareOpenCodeParityTurn,
  spawnTurn: spawnOpenCode2Turn,
});
