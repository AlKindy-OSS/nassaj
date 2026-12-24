import { query, type Options, type SDKMessage, type SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';

// eslint-disable-next-line boundaries/dependencies -- admission is a synchronous leaf; importing the providers barrel here creates the provider-auth graph during adapter boot.
import { isSpawnBlockedForRunProvider } from '../../providers/harness-update/spawn-admission.js';
// eslint-disable-next-line boundaries/dependencies -- ADR-219 ح-1: the relay spawn policy leaf (member count only), applied at every Claude spawn.
import { relaySdkSpawnOptions } from '../../peer-relay/peer-spawn-policy.js';
import { assertClaudeSpawnEnvAllowed } from '../../../services/isolation/claude-spawn-env-guard.js';
import { assertLinkModeRunAllowed } from '../../../services/isolation/link-mode-run-gate.js';
import { localEngineSpawnRefusal } from '../../../services/isolation/local-engine-pin.js';
import { resolveHarnessBinary } from '../../../shared/harness-binaries.js';

import { admitLinkModeRun, type LinkModeRunGate } from './link-mode-admission.js';
import {
  TurnAdapterError,
  type TurnAdapterCapabilities,
  type TurnAdapterProbeRequest,
  type TurnAdapterRegistration,
  type TurnAdapterResult,
} from './types.js';

export const CLAUDE_SDK_MECHANICAL_FLAG = 'NASSAJ_TURN_SUPERVISOR_CLAUDE_CHAT_SDK_MECHANICAL';

export const CLAUDE_SDK_CAPABILITIES: TurnAdapterCapabilities = Object.freeze({
  execution: 'ephemeral-cli',
  persist: false,
  hiddenContext: 'system',
  abort: true,
  effects: 'none',
  nativeDelegation: Object.freeze({
    supported: false,
    reason: 'supervisor_disables_native_delegation',
  }),
});

export function isClaudeSdkMechanicalEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[CLAUDE_SDK_MECHANICAL_FLAG] === '1';
}

type QueryFactory = (input: { prompt: string; options: Options }) => AsyncIterable<SDKMessage>;

export interface ClaudeSdkTurnAdapterOptions {
  readonly enabled?: () => boolean;
  readonly getAuthStatus?: (userId: string | number) => Promise<{
    readonly installed: boolean;
    readonly authenticated: boolean;
  }>;
  readonly queryFactory?: QueryFactory;
  readonly resolveEnvironment?: (
    userId: string | number,
    baseEnv: NodeJS.ProcessEnv,
    credential?: TurnAdapterProbeRequest['credential'],
  ) => NodeJS.ProcessEnv | Promise<NodeJS.ProcessEnv>;
  /** B-1546 seam: the link-mode run gate (throws `LINK_MODE_KEY_MISSING`). */
  readonly assertRunAllowed?: LinkModeRunGate;
}

/**
 * Ephemeral Claude Agent SDK adapter for supervisor-owned roles.
 *
 * It exposes no transcript/websocket/effect surface. Claude's complete built-in
 * tool set is removed, Agent/Task are denied again by name, and the permission
 * callback denies every attempted tool as a final fail-closed boundary.
 */
export function createClaudeSdkTurnAdapter(
  options: ClaudeSdkTurnAdapterOptions = {},
): TurnAdapterRegistration {
  const enabled = options.enabled ?? isClaudeSdkMechanicalEnabled;
  const getAuthStatus = options.getAuthStatus
    ?? (async (userId) => {
      const { providerAuthService } = await import('../../providers/index.js');
      return providerAuthService.getProviderAuthStatus('claude', userId);
    });
  const queryFactory = options.queryFactory ?? ((input) => query(input));
  const assertRunAllowed = options.assertRunAllowed
    ?? ((userId, credential) => assertLinkModeRunAllowed(userId, 'claude', { credential }));
  const resolveEnvironment = options.resolveEnvironment
    ?? (async (userId, baseEnv, credential) => {
      const { resolveClaudeModelRunEnvWithGrant } = await import('../../../services/isolation/claude-grant-spawn.js');
      const { reconcileClaudeSkillsForEnv } = await import('../../../services/isolation/claude-skills-link.js');
      // ADR-152 A1 §3.5: the credential gate admits the turn before the env exists.
      // ADR-248 (qa r1 H2): on a grant, own config dir plus the grant bearer, as on a turn.
      const env = await resolveClaudeModelRunEnvWithGrant(userId, baseEnv, 'agent', { credential });
      reconcileClaudeSkillsForEnv(env); // ADR-203: shared/private skills link
      return env;
    });

  const adapter: TurnAdapterRegistration = {
    id: 'claude-sdk-ephemeral',
    capabilities: CLAUDE_SDK_CAPABILITIES,
    supports(provider: string): provider is 'claude' {
      return provider === 'claude';
    },
    async probe(request): Promise<boolean> {
      if (request.provider !== 'claude' || !enabled()) return false;
      // T-1749/ADR-159: claude is unavailable while its harness is being updated.
      if (isSpawnBlockedForRunProvider('claude')) return false;
      const status = await getAuthStatus(request.userId);
      // ADR-273: an extra key was admitted on its own presence, whatever the member's first login says.
      return status.installed && (status.authenticated || request.credential?.isPrimary === false);
    },
    async invoke(request): Promise<TurnAdapterResult> {
      if (request.provider !== 'claude' || !enabled()) {
        throw new TurnAdapterError('provider_unavailable', 'Claude SDK supervisor cell is disabled');
      }
      if (request.persist !== false) {
        throw new TurnAdapterError('invalid_persistence', 'Claude supervisor roles require persist:false');
      }
      if (request.effects && request.effects.length > 0) {
        throw new TurnAdapterError('effects_unsupported', 'Claude supervisor roles cannot execute effects');
      }
      if (request.signal?.aborted) throw aborted(request.signal.reason);
      // ADR-227: this role runs on official Anthropic with no engine verdict; a
      // local model id is refused, never sent to Anthropic.
      const localRefusal = localEngineSpawnRefusal({ model: request.model, site: 'supervisor role' });
      if (localRefusal) throw new TurnAdapterError('provider_unavailable', localRefusal.message);
      if (isSpawnBlockedForRunProvider('claude')) {
        throw new TurnAdapterError('provider_unavailable', 'The claude runtime is being updated right now');
      }
      await admitLinkModeRun(assertRunAllowed, request.userId, request.credential);

      const abortController = new AbortController();
      const forwardAbort = (): void => abortController.abort(request.signal?.reason);
      request.signal?.addEventListener('abort', forwardAbort, { once: true });

      try {
        const env = await resolveEnvironment(request.userId, { ...process.env }, request.credential);
        // B-1764: the spawn env and every settings file the CLI may load. The
        // query sets no cwd, so the child inherits this process's.
        await assertClaudeSpawnEnvAllowed(env, { cwd: process.cwd() });
        const sdkOptions: Options = {
          abortController,
          env,
          model: request.model,
          maxTurns: 1,
          persistSession: false,
          settingSources: [],
          tools: [],
          allowedTools: [],
          disallowedTools: ['Agent', 'Task'],
          // ADR-219 ح-1: refuse inbound cross-session messages on a relay-mode node (the role is toolless).
          ...relaySdkSpawnOptions(),
          agents: {},
          mcpServers: {},
          plugins: [],
          skills: [],
          permissionMode: 'dontAsk',
          includePartialMessages: false,
          pathToClaudeCodeExecutable: resolveHarnessBinary('claude'),
          systemPrompt: [request.system, ...(request.hiddenContext ?? [])]
            .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
            .join('\n\n'),
          canUseTool: async () => ({
            behavior: 'deny',
            message: 'Turn Supervisor internal roles have no effect or native-spawn authority.',
            interrupt: true,
          }),
        };
        if (process.env.NASSAJ_PROVIDER_CAGE === '1') {
          const { buildCagedSdkSpawn } = await import('../../../services/isolation/provider-cage-wiring.js');
          const cagedSpawn = buildCagedSdkSpawn({ userId: request.userId, cwd: null });
          if (cagedSpawn) sdkOptions.spawnClaudeCodeProcess = cagedSpawn;
        }

        let terminal: SDKResultMessage | undefined;
        for await (const message of queryFactory({ prompt: request.prompt, options: sdkOptions })) {
          if (abortController.signal.aborted) throw aborted(abortController.signal.reason);
          if (message.type === 'assistant' && message.message.content.some((block) => block.type === 'tool_use')) {
            abortController.abort('tool_use_denied');
            throw new TurnAdapterError(
              'effects_unsupported',
              'Claude emitted a tool call despite the toolless supervisor profile',
            );
          }
          if (message.type === 'result') terminal = message;
        }
        if (!terminal) {
          throw new TurnAdapterError('remote_error', 'Claude SDK ended without a terminal result');
        }
        if (terminal.subtype !== 'success' || terminal.is_error) {
          throw new TurnAdapterError('remote_error', 'Claude SDK returned a failed terminal result');
        }

        const usage = {
          inputTokens: terminal.usage.input_tokens,
          outputTokens: terminal.usage.output_tokens,
        };
        await request.writer.capture({ type: 'text', text: terminal.result });
        await request.writer.capture({ type: 'usage', ...usage });
        await request.writer.capture({ type: 'complete', stopReason: terminal.stop_reason ?? undefined });
        return {
          provider: 'claude',
          model: request.model,
          text: terminal.result,
          stopReason: terminal.stop_reason ?? undefined,
          usage,
        };
      } catch (error) {
        if (error instanceof TurnAdapterError) throw error;
        if (abortController.signal.aborted || request.signal?.aborted || isAbortError(error)) {
          throw aborted(request.signal?.reason ?? abortController.signal.reason ?? error);
        }
        throw new TurnAdapterError('remote_error', 'Claude SDK supervisor request failed', { cause: error });
      } finally {
        request.signal?.removeEventListener('abort', forwardAbort);
      }
    },
  };
  return Object.freeze(adapter);
}

function isAbortError(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'name' in error && error.name === 'AbortError');
}

function aborted(cause: unknown): TurnAdapterError {
  return new TurnAdapterError('aborted', 'Claude SDK supervisor request was aborted', { cause });
}
