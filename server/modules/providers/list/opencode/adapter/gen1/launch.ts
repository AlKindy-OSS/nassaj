/**
 * ADR-268 gen-1 launch: `opencode run --format json` with the prompt on stdin (sent after the
 * plugin's hello) and fd 3 as the ADR-226 parity channel. Moved unchanged from the launcher.
 */
import {
  applyOpenCodeParityEnv,
  configuredOpenCodeMcpServers,
} from '../../opencode-parity-launch.js';
import { prepareOpenCodeParityTurn, startOpenCodeParityTurn } from '../../opencode-parity-runtime.js';
import type { OpenCodeLaunch, OpenCodeRunArgsInput, OpenCodeSpawnTurnInput, OpenCodeStartedTurn, OpenCodeTurnProcess }
  from '../opencode-adapter.js';

/** Flags that would run OpenCode without the nassaj parity plugin (ADR-226). */
const OPENCODE_FORBIDDEN_ARGS = new Set(['--pure', '--command', '--attach', '--port', '--dangerously-skip-permissions']);

/** The `run` argv: session, model, the permission args, then one `--file` per attachment. */
function buildRunArgs({ sessionId, model, permissionArgs, filePaths }: OpenCodeRunArgsInput): string[] {
  const args = ['run', '--format', 'json'];
  if (sessionId) {
    args.push('--session', sessionId);
  }
  if (model) {
    args.push('--model', model);
  }
  // ADR-226: plan → `--agent plan`, else nothing (never OpenCode's skip flag).
  args.push(...permissionArgs);
  // OC-22: attach images (materialized) and files via -f/--file, one per path.
  // ADR-226: the prompt goes over stdin (written only after the plugin's hello), so
  // the array option `--file` (B-1753) has no word after it to swallow.
  for (const attachmentPath of filePaths) {
    args.push('--file', attachmentPath);
  }
  return args;
}

/** Refuses an argv that carries a flag bypassing the parity plugin. */
function assertArgsAllowed(args: readonly string[]): void {
  if (args.some((arg) => OPENCODE_FORBIDDEN_ARGS.has(arg))) {
    throw new Error('opencode argv carries a flag that bypasses the nassaj parity plugin');
  }
}

/** One `run` child, detached (its own process group), fd 3 = the parity channel. */
function spawnTurn({ spawn, binary, args, cwd, env, prepared, turn }: OpenCodeSpawnTurnInput): OpenCodeStartedTurn {
  const child = spawn(binary, args, { cwd, stdio: ['pipe', 'pipe', 'pipe', 'pipe'], env, detached: true });
  const parityTurn = startOpenCodeParityTurn(prepared, { ...turn, child });
  const process = Object.assign(child, { turnPids: () => (child.pid ? [child.pid] : []) });
  return { process: process as typeof process & OpenCodeTurnProcess, parityTurn };
}

/** Gen-1 process start. */
export const OPENCODE_GEN1_LAUNCH: OpenCodeLaunch = Object.freeze({
  buildRunArgs,
  assertArgsAllowed,
  applyParityEnv: applyOpenCodeParityEnv,
  configuredMcpServers: configuredOpenCodeMcpServers,
  prepareParityTurn: prepareOpenCodeParityTurn,
  spawnTurn,
});
