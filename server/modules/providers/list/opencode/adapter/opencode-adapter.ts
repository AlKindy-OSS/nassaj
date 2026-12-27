/** ADR-269: OpenCode uses the V2 protocol after a functional admission check. */
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import type { EventEmitter } from 'node:events';
import type { Readable } from 'node:stream';

import type { NormalizedMessage } from '@/shared/types.js';

import type { applyOpenCodeParityEnv, configuredOpenCodeMcpServers, ensureParityPluginDir, parityToolErrorCode }
  from '../opencode-parity-launch.js';
import type {
  OpenCodeParityPrepared, ParityTurnInput, prepareOpenCodeParityTurn, startParityTurnWith,
} from '../opencode-parity-runtime.js';
import type { createOpenCodeStderrReader, resolveOpenCodePermissionParity } from '../opencode-run-permissions.js';

/** The `run` argv inputs a launch needs. */
export type OpenCodeRunArgsInput = {
  sessionId: string | null | undefined;
  model: string | null | undefined;
  permissionArgs: readonly string[];
  filePaths: readonly string[];
};

/** The spawn function the launcher injects (child_process.spawn, or cross-spawn on win32). */
export type OpenCodeSpawn = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

/** What the launcher reads from a started turn: stdout events, stderr, close and error. */
export interface OpenCodeTurnProcess extends EventEmitter {
  readonly pid?: number;
  readonly stdout: Readable;
  readonly stderr: Readable;
  /** Every pid this turn started (`serve` and `run`). */
  turnPids(): number[];
  /** Ends the turn and its attached server. */
  kill(signal?: NodeJS.Signals): boolean;
}

/** One turn's process start: the spawn, the binary, argv, env and the parity side. */
export type OpenCodeSpawnTurnInput = {
  spawn: OpenCodeSpawn;
  current?: () => boolean;
  binary: string;
  /** From `buildRunArgs`. */
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  prepared: OpenCodeParityPrepared;
  turn: ParityTurnInput;
};

/** A started turn: the process the launcher reads, and its parity side. */
export type OpenCodeStartedTurn = { process: OpenCodeTurnProcess; parityTurn: ReturnType<typeof startParityTurnWith> };

/** Process start: argv, env, and the fd-3 parity channel. */
export interface OpenCodeLaunch {
  /** ADR-280: this generation's plugin can add the session relay to OpenCode in memory. */
  readonly offersRelay: boolean;
  /** The plugin acknowledges the relay separately from the initial hello. */
  readonly requiresRelayAck?: boolean;
  buildRunArgs(input: OpenCodeRunArgsInput): string[];
  /** Throws when argv carries a flag that bypasses the parity plugin. */
  assertArgsAllowed(args: readonly string[]): void;
  applyParityEnv: typeof applyOpenCodeParityEnv;
  configuredMcpServers: typeof configuredOpenCodeMcpServers;
  prepareParityTurn: typeof prepareOpenCodeParityTurn;
  /** Starts the turn's processes; the prompt is handed over only after an accepted hello. */
  spawnTurn(input: OpenCodeSpawnTurnInput): OpenCodeStartedTurn;
}

/** The channel-client plugin and its digest. */
export interface OpenCodeParityPlugin {
  ensure: typeof ensureParityPluginDir;
}

/** Per turn: watches stdout events; returns the terminal error that ends the turn, else null. */
export interface OpenCodeRetryGate {
  observe(event: unknown, sessionId: string | null): NormalizedMessage | null;
}

/** stdout events and stderr lines, read into nassaj's shapes. */
export interface OpenCodeEvents {
  sessionIdOf(event: unknown): string | null;
  normalize(event: unknown, sessionId: string | null): NormalizedMessage[];
  /** The vendor's retry loop, capped per turn (gen 2: 3 consecutive `retry` events). */
  createRetryGate(): OpenCodeRetryGate;
  /** A stdout line that is not JSON: reply text (gen 1) or noise to drop (gen 2: a usage dump). */
  readonly nonJsonStdout: 'reply' | 'drop';
  parityToolErrorCode: typeof parityToolErrorCode;
  parityErrorText: Readonly<Record<string, string>>;
  createStderrReader: typeof createOpenCodeStderrReader;
}

/** The L1 permissions and Claude-parity mode of a turn. */
export interface OpenCodePermissions {
  resolveLaunch: typeof resolveOpenCodePermissionParity;
}

/** Token totals a finished turn reports, read from the vendor store. */
export type OpenCodeTokenUsage = {
  used: number;
  inputTokens: number;
  outputTokens: number;
  breakdown: { input: number; output: number };
};

/** Reads from the member's OpenCode store. */
export interface OpenCodeStore {
  readTokenUsage(
    sessionId: string | null | undefined,
    userId?: string | number | null,
    options?: { honorGrants?: boolean },
  ): OpenCodeTokenUsage | null;
  /** Tokens a resumed session already fills (I8), or null when unknown. */
  readStoredFill(callerId: string | number, sessionId: string): number | null;
  /**
   * ADR-268 §5: throws (code `opencode_store_ahead_of_binary`) when the turn's store was
   * migrated by a newer OpenCode than this generation; a missing store is fine.
   */
  assertTurnStore(dbPath: string): Promise<void>;
}

/** Removing one conversation from the member's store with the CLI (ADR-241 D11). */
export interface OpenCodeSessionDelete {
  /** The argv of one `session delete`. */
  argv(sessionId: string): string[];
  /** Variables added to the delete's minimal env; `scratch` is its own empty directory. */
  env(scratch: string): Record<string, string>;
}

/** One member's credential target: their OpenCode data dir, the binary, the provider id. */
export type OpenCodeCredentialTarget = { dataHome: string; binary: string | null; target: string; beforeCall?: (dir: string) => Promise<void> };

/**
 * The member's provider keys (ADR-268 §4), per generation through `openCodeCredentialsFor`
 * (kept off the adapter object so a turn's launch never loads the key writers). Callers validate the key and apply the
 * subscription-token guard first; each store refuses to replace or remove a login it did not
 * write (B-377, 409 CREDENTIAL_IS_LOGIN). A key is never passed on argv or logged.
 */
export interface OpenCodeCredentials {
  setKey(at: OpenCodeCredentialTarget, apiKey: string): Promise<void>;
  deleteKey(at: OpenCodeCredentialTarget): Promise<void>;
  isConfigured(at: OpenCodeCredentialTarget): Promise<boolean>;
}

/** One OpenCode generation, one module per concern. */
export interface OpenCodeAdapter {
  readonly generation: number;
  readonly launch: OpenCodeLaunch;
  readonly parityPlugin: OpenCodeParityPlugin;
  readonly events: OpenCodeEvents;
  readonly permissions: OpenCodePermissions;
  readonly store: OpenCodeStore;
  readonly sessionDelete: OpenCodeSessionDelete;
}
