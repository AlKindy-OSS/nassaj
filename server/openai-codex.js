/**
 * OpenAI Codex SDK Integration
 * =============================
 *
 * This module provides integration with the OpenAI Codex SDK for non-interactive
 * chat sessions. It mirrors the pattern used in claude-sdk.js for consistency.
 *
 * ## Usage
 *
 * - queryCodex(command, options, ws) - Execute a prompt with streaming via WebSocket
 * - abortCodexSession(sessionId) - Cancel an active session
 * - isCodexSessionActive(sessionId) - Check if a session is running
 * - getActiveCodexSessions() - List all active sessions
 */

import { splitImageDataUrl } from '../shared/image-data-url.js';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { Codex } from '@openai/codex-sdk';

import { sendExecutionLimits } from './services/execution-limits.js';
import { getRuntimeInstructions } from './services/runtime-instructions.js';
import {
  acquireCodexLaunchIdentity,
  assertCodexIdentityUnchanged,
  codexIdentityFromExecution,
  codexLaunchOptions,
  CODEX_MACHINE_CLI_MISSING_MESSAGE,
  CODEX_RUNTIME_CHANGED,
  isCodexMachineCliMissing,
} from './shared/codex-executable.js';
import { assertCodexRuntimeCompatible, CODEX_RUNTIME_INCOMPATIBLE } from './shared/codex-runtime-compat.js';
import { notifyRunFailed, notifyRunStopped } from './services/notification-orchestrator.js';
import { assertHistorySourceAccessible, sessionsService } from './modules/providers/services/sessions.service.js';
import { HISTORY_LIMITS, HistoryBudgetError, historyTransferLedger } from './modules/providers/services/history-budget.service.js';
import { providerAuthService } from './modules/providers/services/provider-auth.service.js';
import { providerModelsService } from './modules/providers/services/provider-models.service.js';
import { createNormalizedMessage, stampCoordinatorId, attachCodexCompletionProof } from './shared/utils.js';
import { checkCwdExists, buildCwdMissingPayload } from './shared/cwd-check.js';
import { mapSpawnError } from './shared/spawn-error.js';
import { auditLogDb, participantsDb } from './modules/database/index.js';
import { resolveProviderEnv } from './services/isolation/resolve-provider-env.js';
import { turnCredentialHandle } from './services/isolation/credential-choice.js';
import { pinTurnCredential } from './services/isolation/session-credential-pin.js';
import { noteTranscriptHome } from './services/transcript-home-events.js';
import { withAssistantImageDir } from './services/assistant-image-dir.js';
import { withDesignSkill } from './services/design-skill.js';
import { assertModelRunActor } from './services/isolation/credential-actor.js';
import { isRefusedCodexRetry, refusedByWords } from './services/isolation/credential-rejection.js';
import { assertLinkModeRunAllowed } from './services/isolation/link-mode-run-gate.js';
import { materializeCodexHomeHooks } from './services/isolation/codex-home-hooks.js';
import { CODEX_HOOK_TRUST_CODE, ensureCodexHomeHookTrust } from './services/isolation/codex-hook-trust.js';
import { CODEX_LOCAL_HOME_CODE } from './services/isolation/codex-local-home.js';
import {
  codexLocalPathOrThrow, isModelMetadataNotice, resolveCodexLocalRunOrThrow,
} from './services/isolation/codex-local-run.js';
import { recordLocalEnginePinOrThrow } from './services/isolation/local-engine-pin-writer.js';
import { isLinkModeRunRefusal } from './modules/providers/services/harness-link-mode.service.js';
import { beginProviderRun } from './services/provider-run-presence.js';
import { refuseSpawnIfHarnessUpdating } from './modules/providers/harness-update/spawn-admission.js';
import { PROCESS_TAG_ENV_VAR } from './services/session-process-monitor.js';
import { permissionProcessTag } from './modules/execution-permissions/process-tag-identity.js';
import { classifyCodexFailure, readCodexFailureMessage } from './modules/providers/list/codex/codex-failure.js';
import {
  createCodexLiveProgressPhases,
  isCodexProgressItem,
  stampCodexProgressPhase,
} from './modules/providers/list/codex/codex-progress.js';
import { createCodexLiveRuns, untilStopped } from './modules/providers/list/codex/codex-live-runs.js';
import { createCodexRunSubagentTail } from './modules/providers/list/codex/codex-rollout-tail.js';
import {
  codexMultiAgentConfig,
  codexRunMayDelegate,
  resolveCodexAgentCap,
  resolveCodexMultiAgentEngine,
} from './modules/providers/list/codex/codex-multi-agent.js';
import { codexDeliveryLaunchMode, codexEffectivePermissionMode, composeCodexLaunchConfig } from './modules/providers/list/codex/codex-launch-config.js';
import { CODEX_APP_SERVER_SHUTDOWN, createCodexAppServerThread } from './modules/providers/list/codex/codex-app-server-run.js';
import { recordCodexRedaction } from './services/model-redaction/codex-redaction-status.js';
import { prepareCodexRedaction } from './services/model-redaction/codex-redaction-probe.js';
import { modelRedactionSwitchOn, REDACTION_HOOK_DRIFT_NOTICE_CODE } from './services/model-redaction/claude-hook-drift.js';
import { CREATION_GUARD, SESSION_CONTROL_TURN } from './modules/session-control/index.js';
import { codexMemberTools } from './modules/providers/list/codex/codex-member-tools.js';
import { codexSdkRelayThread } from './modules/providers/list/codex/codex-sdk-relay.js';
import { selectCodexTurnTransport } from './modules/providers/list/codex/codex-turn-transport.js';
import { isCodexPolicyRefusal, openCodexRunPolicy } from './modules/providers/list/codex/codex-run-policy.js';
import { codexTurnWebSearch, codexWebSearchNotice } from './modules/providers/list/codex/codex-web-search.js';
import { codexPolicyRequest } from './services/permission-parity/codex-policy-mode.js';
import {
  armCodexSteerRun,
  bindCodexSteerSession,
  unbindCodexSteerSession,
} from './modules/providers/list/codex/codex-steer-adapter.js';
import {
  codexHelpersOffUserNotice,
  codexTurnDeveloperInstructions,
  decideCodexHelpers,
} from './modules/providers/list/codex/codex-helpers-switch.js';
import { findCodexProjectRoles } from './modules/providers/list/codex/codex-project-roles.js';
import { codexTurnProcessRuntime } from './modules/providers/list/codex/codex-memory-breaker.js';
import { codexHelpersLeaseRuntime } from './modules/providers/list/codex/codex-helpers-lease.js';
import {
  codexFallbackRunTag,
  codexStoppedProcessesNotice,
  codexTurnLaunchMs,
  decideCodexTurnCleanup,
  mapCodexStartedOutcome,
} from './modules/providers/list/codex/codex-turn-cleanup.js';
import {
  accumulateCodexCoordinatorUsage,
  extractCodexTokenBudget,
  selectCodexPostTurnUsage,
} from './modules/providers/list/codex/codex-token-budget.js';
import {
  ensureCodexGovernance,
  GOVERNANCE_MISSING_CODE,
  GOVERNANCE_MISSING_MESSAGE,
} from './modules/providers/list/codex/codex-governance.js';
import { materializeCoordinatorAgents } from './services/isolation/codex-coordinator-agents.js';
import { materializeCodexSkillsForLaunch } from './services/isolation/codex-skills-launch.js';
import { materializePersonaCopy } from './services/isolation/codex-governance-material.js';
import {
  codexHomeForSessionFile,
  operatorCodexHome,
  resolveCodexHomeForUser,
} from './modules/providers/list/codex/codex-home.js';
import {
  buildCodexBranchInput,
  wrapCodexBranchInput,
} from './modules/providers/list/codex/codex-branch-context.js';
import {
  captureCodexTurnBaseline,
  resolveCompletedCodexTurn,
} from './modules/providers/list/codex/codex-turn-metrics.js';
import { settleTurnTiming } from './modules/providers/services/turn-timing.service.js';
import { markRunVerdictSeen } from './modules/websocket/index.js';
import { attachRelayToRun, isRelayOffered, codexModeCategory, readPeerDeliveryTurn, recordSessionMode } from './modules/peer-relay/index.js';
import { bindCodexDisplayReceipt, captureCodexReceiptWindow, resolveCodexUserProof, codexReceiptPayloadHash } from './modules/providers/list/codex/codex-receipt-proof.js';

/** Every turn from the moment it is sent (codex-live-runs.js). */
const codexRuns = createCodexLiveRuns();
// B-1616 / ADR-206: `features.multi_agent` governs v1 models only (true for a helpers-on
// turn since S9, false when B = 0). On v2-engine models the per-turn slot key is the switch. Owner decision 2026-10-13: Nassaj applies no sub-agent count cap; Codex's own
// default (or the user's config) decides. codexMultiAgentConfig pins the thread-cap keys only
// when the operator sets NASSAJ_CODEX_AGENT_CAP. The ADR-199 P4b tail is gated per run on
// the model's engine (codexRunMayDelegate), not on this flag.
/** Conversation id → its turn: `run`, and `done`, which settles once the turn is over and the lock is free. */
const activeCodexTurnLocks = new Map();

async function prepareCodexInput(command, images) {
  const imageList = Array.isArray(images) ? images : [];
  if (imageList.length === 0) {
    return { input: command, tempDir: null };
  }

  // Create the scratch dir first, then guard everything after it with a
  // try/finally. A mid-loop failure (e.g. fs.writeFile throwing before the
  // caller captures `tempDir` into `imagesTempDir`) would otherwise orphan the
  // directory, because the caller's deterministic cleanup only fires once it
  // holds the handle. The dir is handed to the caller — and cleanup skipped
  // here — solely on the committed success path.
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nassaj-codex-images-'));
  let committed = false;
  try {
    const input = [{ type: 'text', text: command }];
    for (const [index, image] of imageList.entries()) {
      const parsed = splitImageDataUrl(image?.data);
      if (!parsed || !/^image\/[a-zA-Z0-9.+-]+$/.test(parsed.mimeType)
        || /[^a-zA-Z0-9+/=]/.test(parsed.base64Data)) {
        continue;
      }
      const extension = parsed.mimeType.split('/')[1].replace(/[^a-zA-Z0-9]/g, '') || 'png';
      const imagePath = path.join(tempDir, `image-${index}.${extension}`);
      await fs.writeFile(imagePath, Buffer.from(parsed.base64Data, 'base64'), { mode: 0o600 });
      input.push({ type: 'local_image', path: imagePath });
    }

    if (input.length === 1) {
      // No decodable image survived — hand back the plain command; the finally
      // block below removes the now-empty scratch dir.
      return { input: command, tempDir: null };
    }
    committed = true;
    return { input, tempDir };
  } finally {
    if (!committed) {
      await fs.rm(tempDir, { recursive: true, force: true }).catch((error) => {
        console.warn('[Codex] Failed to clean temporary images:', error?.message || error);
      });
    }
  }
}

/**
 * Live row id for one SDK item, unique across the whole thread.
 *
 * B-1489: SDK ids (`item_0`, `item_1`, ...) are per-turn counters that restart
 * every turn while the thread id stays constant, so the raw id collided with
 * the previous turn's card in the client store (appendRealtime dedupes by row
 * id) and turn N silently replaced turn N-1's cards. Prefixing the per-spawn
 * `turnNonce` keeps the id stable for started/updated/completed of the same
 * item inside one turn and distinct across turns.
 * @param {string} turnNonce - Random id generated once per queryCodex spawn
 * @param {object} item - SDK thread item
 * @returns {string|undefined}
 */
function liveCodexItemId(turnNonce, item) {
  return typeof item.id === 'string' && item.id ? `codex-${turnNonce}-${item.id}` : undefined;
}

/**
 * Transform Codex SDK event to WebSocket message format
 * @param {object} event - SDK event
 * @param {string} turnNonce - Per-spawn nonce that scopes SDK item ids to this turn
 * @returns {object} - Transformed event for WebSocket
 */
function transformCodexEvent(event, turnNonce) {
  // Map SDK event types to a consistent format
  switch (event.type) {
    case 'item.started':
    case 'item.updated':
    case 'item.completed':
      const item = event.item;
      if (!item) {
        return { type: event.type, item: null };
      }
      const uuid = liveCodexItemId(turnNonce, item);

      // Transform based on item type
      switch (item.type) {
        case 'agent_message':
          return {
            type: 'item',
            itemType: 'agent_message',
            // Transport-local id scoped by the turn nonce (B-1489). It is NOT
            // the durable rollout `payload.id` (`msg_<hex>`) and never appears
            // in the JSONL, so it can only identify the live row — see
            // codex-turn-metrics.newestCompletedTurnFromJsonl (B-822).
            uuid,
            message: {
              role: 'assistant',
              content: item.text
            }
          };

        case 'reasoning':
          return {
            type: 'item',
            itemType: 'reasoning',
            message: {
              role: 'assistant',
              content: item.text,
              isReasoning: true
            }
          };

        // B-1482: every tool-shaped item carries an SDK `item.id`
        // (CommandExecutionItem/FileChangeItem/McpToolCallItem/WebSearchItem/
        // TodoListItem — @openai/codex-sdk). Without it normalizeMessage()
        // fell back to a FRESH random id (generateMessageId) on every call.
        // The id is turn-scoped via liveCodexItemId (B-1489).
        case 'command_execution':
          return {
            type: 'item',
            itemType: 'command_execution',
            uuid,
            command: item.command,
            output: item.aggregated_output,
            exitCode: item.exit_code,
            status: item.status
          };

        case 'file_change':
          return {
            type: 'item',
            itemType: 'file_change',
            uuid,
            changes: item.changes,
            status: item.status
          };

        case 'mcp_tool_call':
          return {
            type: 'item',
            itemType: 'mcp_tool_call',
            uuid,
            server: item.server,
            tool: item.tool,
            arguments: item.arguments,
            result: item.result,
            error: item.error,
            status: item.status
          };

        case 'web_search':
          return {
            type: 'item',
            itemType: 'web_search',
            uuid,
            query: item.query
          };

        case 'todo_list':
          return {
            type: 'item',
            itemType: 'todo_list',
            uuid,
            items: item.items
          };

        // ADR-199 P4a: the stream's only multi-agent signal (spawn is not
        // streamed); mapped to an anonymous subagent record by the adapter.
        case 'collab_tool_call':
          return {
            type: 'item',
            itemType: 'collab_tool_call',
            uuid,
            tool: item.tool,
            status: item.status
          };

        case 'error':
          return {
            type: 'item',
            itemType: 'error',
            message: {
              role: 'error',
              content: item.message
            }
          };

        default:
          return {
            type: 'item',
            itemType: item.type,
            item: item
          };
      }

    case 'turn.started':
      return {
        type: 'turn_started'
      };

    case 'turn.completed':
      return {
        type: 'turn_complete',
        usage: event.usage
      };

    case 'turn.failed':
      return {
        type: 'turn_failed',
        error: event.error
      };

    case 'thread.started':
      return {
        type: 'thread_started',
        threadId: event.thread_id || event.id
      };

    case 'error':
      return {
        type: 'error',
        message: event.message
      };

    default:
      return {
        type: event.type,
        data: event
      };
  }
}

/**
 * Map a nassaj permission mode to Codex SDK sandbox options.
 *
 * SECURITY CEILING (T-884, committee decision 2026-07-14). Both live spawn paths
 * — REST (/api/agent) and the interactive WS path, which forwards CLIENT-supplied
 * options straight through — funnel through this single parser, so the ceiling is
 * enforced here rather than at any call site. On a shared uid the default MUST NOT
 * be danger-full-access:
 *   - 'bypassPermissions' (the mode both paths historically pinned) is CAPPED to the
 *     same workspace-write ceiling as 'acceptEdits'. A client selecting it over WS
 *     can no longer elevate itself to full disk/network access.
 *   - danger-full-access is reachable ONLY behind the explicit operator deployment
 *     flag CODEX_ALLOW_FULL_ACCESS==='true' (default OFF, read from the SERVER env —
 *     never a per-user or client-controlled value).
 *
 * OPERATOR PARITY OVERRIDE (owner decision 2026-08-10, B-603 — amends ADR-058 and
 * OVERRIDES its qa-critic red line). The measured reality that motivated this: the
 * workspace-write sandbox was never a security boundary between members on this
 * deployment. From inside it a turn already writes `dist-server/` (the live server
 * code) and `.env`, and READS every other member's `.credentials.json` and
 * JWT_SECRET — while being blocked from the one thing nassaj governance REQUIRES of
 * it (writing a row to the command-board queue, B-601). The sandbox withheld the
 * obligation and left the danger, so Codex alone was crippled relative to Claude,
 * which runs with no OS sandbox at all.
 *
 * The owner's instruction is parity by LEVELLING UP: remove Codex's OS wall so it
 * writes the whole machine exactly like Claude does, while KEEPING every textual
 * and structural governance layer intact (the fingerprinted AGENTS.md gate, the
 * always-on coordinator layer, approval policy per mode).
 *
 * So when CODEX_ALLOW_FULL_ACCESS==='true' the flag no longer unlocks ONE mode; it
 * declares the deployment unsandboxed for Codex, and EVERY write-capable mode maps
 * to danger-full-access. Each mode KEEPS its own approvalPolicy, which is what makes
 * this true parity rather than a blanket escalation: 'default' still asks the user
 * ('untrusted') exactly like Claude's default permission prompts, and only the modes
 * that already meant "don't ask me" ('acceptEdits'/'bypassPermissions') run
 * unattended. The OS wall is what is removed — not the consent layer above it.
 *
 * With the flag OFF (the FLEET DEFAULT, and what every other node still gets) the
 * original T-884 ceiling below is untouched, so this is a per-deployment opt-in and
 * `git revert` is not needed to undo it — unset the env var and restart.
 *
 * COORDINATOR ROLE (T-886, redirected 2026-07-15): coordination is NO LONGER a sandbox
 * mode. It is a PERMANENT, always-on textual governance layer applied to EVERY Codex
 * launch across all three modes below — mirroring Claude Code's zero-rule (governance
 * sits ABOVE the modes; it is not a mode you pick). That layer lives at the spawn
 * chokepoint (queryCodexUnlocked), not here. This parser therefore has no coordinator
 * branch: the sandbox always follows the session's actual mode. There is no OS-enforced
 * read-only floor for the root anymore — the delegate-first guarantee is textual (the
 * root contract), exactly like the zero-rule; a structural Codex-root guard is a separate
 * future follow-up.
 *
 * @param {string} permissionMode - 'default', 'acceptEdits', or 'bypassPermissions'
 *   (absent = 'default'); any other value, 'plan' included, throws
 *   `codex_permission_mode_unsupported` (B-2043, fail closed)
 * @param {object} [env] - environment carrying the escape-hatch flag (defaults to process.env)
 * @returns {{ sandboxMode: string, approvalPolicy: string }}
 */
function mapPermissionModeToCodexOptions(permissionMode, env = process.env, permissionExecution = null) {
  if (permissionExecution?.mode === 'enforce') {
    if (permissionExecution.effectivePolicy?.profileId !== 'full_delegation') {
      throw new Error('PERMISSION_EFFECTIVE_POLICY_REQUIRED');
    }
    return { sandboxMode: 'danger-full-access', approvalPolicy: 'never' };
  }
  // The safe autonomous ceiling: writes confined to the workspace, no approval
  // prompts (so headless/REST turns don't stall). Reused for acceptEdits AND the
  // capped bypassPermissions mode — one source of truth, no re-typed literal.
  const workspaceWriteAutonomous = {
    sandboxMode: 'workspace-write',
    approvalPolicy: 'never',
  };

  // Owner parity override (B-603): the flag declares the whole deployment unsandboxed
  // for Codex, so the sandbox dimension collapses to danger-full-access for every
  // write-capable mode. approvalPolicy is resolved per-mode BELOW and deliberately
  // preserved — the OS wall goes, the consent layer stays.
  const unsandboxed = env?.CODEX_ALLOW_FULL_ACCESS === 'true';
  const writeCeiling = unsandboxed ? 'danger-full-access' : 'workspace-write';

  switch (permissionMode) {
    case 'acceptEdits':
      return { sandboxMode: writeCeiling, approvalPolicy: 'never' };
    case 'bypassPermissions':
      // Absent the flag (the fleet default) bypassPermissions stays indistinguishable
      // from acceptEdits — capped to workspace-write, the original T-884 ceiling.
      return unsandboxed ? { sandboxMode: 'danger-full-access', approvalPolicy: 'never' } : workspaceWriteAutonomous;
    case undefined:
    case 'default':
      // Was 'untrusted' (ask before each action); see B-CODEX-0153 note below.
      // default mode. Under the parity override the sandbox no longer ALSO refuses
      // what the user just approved.
      // B-CODEX-0153: codex-cli 0.153 dropped 'untrusted' ("no longer supported"); 'on-request'
      // is the closest surviving policy — the model asks before risky actions.
      return { sandboxMode: writeCeiling, approvalPolicy: 'on-request' };
    default:
      // B-2043: Codex has no plan mode, and an unknown mode must not run as
      // 'default' (danger-full-access under the parity flag). Refuse before launch.
      throw codexPermissionModeUnsupported();
  }
}

/** B-2043: the fail-closed refusal of a permission mode Codex does not offer. */
function codexPermissionModeUnsupported() {
  const error = new Error('CODEX_PERMISSION_MODE_UNSUPPORTED');
  error.code = 'codex_permission_mode_unsupported';
  return error;
}

/**
 * Resolve whether Codex network access should be enabled for a workspace-write turn.
 *
 * SERVER-FLAG-ONLY (T-895/B-169). Network is OFF by default and can be turned on
 * EXCLUSIVELY by the operator deployment flag CODEX_WORKSPACE_NETWORK==='true'.
 * The per-session CLIENT opt-in (`options.networkAccess` / `options.networkAccessEnabled`)
 * that used to enable it is REMOVED and is now IGNORED entirely: the interactive WS
 * path forwards raw client options into queryCodex, so under a shared uid — where
 * reads across users stay open until read isolation lands (T-893) — a client opt-in
 * let any authenticated user open an outbound channel and exfiltrate another user's
 * auth.json in a single turn. The per-session opt-in can be reintroduced safely once
 * T-893 provides system-level read isolation. Returns `undefined` (not `false`) when
 * off so the caller OMITS the field and the SDK never emits a network_access config
 * line, leaving Codex's own workspace-write default (OFF).
 *
 * @param {object} [_options] - per-run options; network fields are intentionally IGNORED (T-895)
 * @param {object} [env] - environment carrying the deployment flag (defaults to process.env)
 * @returns {true|undefined}
 */
function resolveCodexNetworkAccess(_options = {}, env = process.env) {
  // Client-supplied network opt-in is deliberately NOT consulted (T-895/B-169);
  // the server deployment flag is the ONLY enable path until read isolation (T-893).
  return env?.CODEX_WORKSPACE_NETWORK === 'true' ? true : undefined;
}

/**
 * ADR-174 write boundary: product sessions never receive an external docs/core
 * writable root. Governance writes belong to the typed core CLI, outside this
 * product process; an escaped docs symlink therefore grants nothing.
 *
 * @param {string} workingDirectory - the session's resolved cwd
 * @returns {string[]} zero or one absolute path to add to sandbox writable roots
 */
function resolveCodexDocsWritableRoots(workingDirectory) {
  void workingDirectory;
  return [];
}

// SDK-accepted ModelReasoningEffort values (codex-sdk/dist/index.d.ts). The
// composer UI (ChatComposer.tsx via providerCapabilities.ts codex.effort.modes)
// only ever offers a subset of these ('none'/low/medium/high/xhigh, no 'minimal'),
// but this validator is the SERVER's own safety net — the one chokepoint both live
// spawn paths (WS + REST /api/agent) funnel through — so a client sending anything
// outside the SDK's real enum can never reach `codex.startThread`/`resumeThread` raw.
const CODEX_REASONING_EFFORT_VALUES = new Set(['minimal', 'low', 'medium', 'high', 'xhigh']);
// Clamp map for UI-only tiers that have no ModelReasoningEffort equivalent
// ('max'/'ultracode' — Claude-only concepts in effortModes.ts) to the nearest
// real Codex tier, in case a stale/hand-crafted client payload ever sends them.
const CODEX_REASONING_EFFORT_CLAMP = { max: 'xhigh', ultracode: 'xhigh' };

/**
 * Resolve `options.reasoningEffort` (T-905/T-884-follow-up) to a value safe to
 * hand the Codex SDK's `modelReasoningEffort`, or `undefined` to omit the field
 * entirely (Codex then falls back to its own config.toml default, "medium").
 * `undefined`/`'none'`/anything unrecognized (and not clampable) all omit the
 * field — the SDK is NEVER handed a raw, unvalidated client string.
 *
 * @param {unknown} reasoningEffort - client-supplied options.reasoningEffort
 * @returns {string|undefined}
 */
function resolveCodexReasoningEffort(reasoningEffort) {
  if (typeof reasoningEffort !== 'string' || !reasoningEffort) {
    return undefined;
  }
  const normalized = reasoningEffort.toLowerCase();
  if (CODEX_REASONING_EFFORT_VALUES.has(normalized)) {
    return normalized;
  }
  return CODEX_REASONING_EFFORT_CLAMP[normalized];
}

// Exported for unit/regression coverage (T-884/T-905). The live code paths call
// these internally; the tests import them to assert the ceiling without a real
// subprocess.
export {
  mapPermissionModeToCodexOptions,
  resolveCodexNetworkAccess,
  resolveCodexReasoningEffort,
  resolveCodexDocsWritableRoots,
  transformCodexEvent,
};

/** ADR-227 / T-2107: typed local-engine refusals whose message the user must read intact. */
const LOCAL_ENGINE_REFUSAL_CODES = new Set([
  'ENGINE_PROVIDER_UNAVAILABLE', 'ENGINE_PIN_WRITE_FAILED', CODEX_LOCAL_HOME_CODE, 'ENGINE_PIN_CONFIG_DIR_FAILED',
  CODEX_HOOK_TRUST_CODE,
]);

/**
 * Execute a Codex query with streaming
 * @param {string} command - The prompt to send
 * @param {object} options - Options including cwd, sessionId, model, permissionMode
 * @param {WebSocket|object} ws - WebSocket connection or response writer
 */
export function queryCodex(command, options = {}, ws) {
  let lockKey = null, lock = null;
  try {
    // T-1749/ADR-159: refuse a new spawn while codex is mid-update. Inside the try so an
    // options accessor failure still surfaces as a rejected Promise, never a sync throw.
    if (refuseSpawnIfHarnessUpdating('codex', ws, { sessionId: options.sessionId, clientMsgId: options.clientMsgId })) {
      return Promise.resolve();
    }
    const clientMsgIdField = typeof options.clientMsgId === 'string' && options.clientMsgId
      ? { clientMsgId: options.clientMsgId } : {};
    lockKey = typeof options.sessionId === 'string' && options.sessionId ? options.sessionId : null;
    const holder = lockKey ? activeCodexTurnLocks.get(lockKey) : null;
    // B-2114: a turn stopped before it reached Codex is unwinding; the next message waits for that moment.
    if (holder?.run?.status === 'aborted' && !holder.run.entered) return holder.done.then(() => queryCodex(command, options, ws));
    if (holder) {
      sendMessage(ws, createNormalizedMessage({
        kind: 'error', code: 'session_busy', content: 'This Codex conversation is already processing another message.',
        sessionId: lockKey, provider: 'codex', ...clientMsgIdField,
      }));
      return Promise.resolve();
    }
    const run = codexRuns.begin(options, ws);
    if (lockKey) { lock = { run, done: Promise.resolve() }; activeCodexTurnLocks.set(lockKey, lock); }
    // A synchronous entry has no suspended formal-argument register retaining command's backing string.
    const running = queryCodexUnlocked(command, options, ws, run);
    command = undefined;
    let failed = false;
    const turn = running.catch(error => {
      failed = true;
      if (run.status === 'aborted' && !run.entered) { givePermissionBack(options.permissionExecution); return; }
      if (!(error instanceof HistoryBudgetError)) throw error;
      options.permissionExecution?.notStarted();
      sendMessage(ws, createNormalizedMessage({
        kind: 'error', code: error.code, content: error.message, provider: 'codex',
        sessionId: lockKey, ...clientMsgIdField,
        ...(error.code === 'HISTORY_BUSY' ? { retryAfter: 1 } : {}),
      }));
    }).finally(() => {
      codexRuns.end(run);
      if (lockKey) activeCodexTurnLocks.delete(lockKey);
      // B-2270: only this completion can trigger a new send. Release the lock first,
      // preserving the original proof-bearing frame even when cleanup rejected.
      if (!run.deferredCompletion) return;
      const { frame, steerTurnId } = run.deferredCompletion;
      if (!failed && !run.abortController.signal.aborted && !ws?.runFenceRevoked) frame.steerTurnId = steerTurnId;
      else if (options[CREATION_GUARD]) Object.assign(frame, { success: false, exitCode: 1 });
      sendMessage(ws, frame);
    });
    if (lock) lock.done = turn.then(() => {}, () => {});
    return turn;
  } catch (error) {
    if (lock) activeCodexTurnLocks.delete(lockKey);
    return Promise.reject(error);
  }
}

/** A turn stopped before its permission was used gives it back; one already used or given back is settled. */
function givePermissionBack(permissionExecution) {
  try { permissionExecution?.notStarted(); } catch (error) {
    if (error?.code !== 'DECISION_NOT_SETTLEABLE') throw error;
  }
}

// Explicit iteration lets existing run cancellation reach the owned teardown boundary.
function nextCodexHistoryEvent(iterator, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => { signal.removeEventListener('abort', abort); reject(Object.assign(new Error('Codex run aborted'), { name: 'AbortError' })); };
    if (signal.aborted) { abort(); return; }
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve().then(() => { signal.throwIfAborted(); return iterator.next(); }).then(
      step => { signal.removeEventListener('abort', abort); resolve(step); },
      error => { signal.removeEventListener('abort', abort); reject(error); },
    );
  });
}

/**
 * ADR-273 L5: a Codex rollout stays in the home it started in, so another credential named for
 * its chat starts nothing: the client offers a new chat on it instead.
 */
function codexSwitchRefusalFrame(sessionId, credentialId, clientMsgIdField) {
  return createNormalizedMessage({
    kind: 'complete', provider: 'codex', sessionId, exitCode: 1, success: false, notStarted: true,
    code: 'CREDENTIAL_SWITCH_NEEDS_NEW_CHAT',
    error: 'This chat stays on the credential it started on. Start a new chat on the other one.',
    credential: { code: 'CREDENTIAL_SWITCH_NEEDS_NEW_CHAT', provider: 'codex', action: 'start_new_chat', credentialId },
    ...clientMsgIdField,
  });
}

function queryCodexUnlocked(command, options = {}, ws, run) {
  return queryCodexOwned({ command, options, ws, run });
}

async function queryCodexOwned(invocation) {
  let command = invocation.command;
  const options = invocation.options, ws = invocation.ws, run = invocation.run;
  invocation.command = undefined; invocation = undefined;
  // Ownership begins before the first awaited preflight, including branch/model/baseline failures.
  const { abortController } = run;
  const orStopped = (work, late) => untilStopped(abortController.signal, work, late);
  let transferHandle, branchContext = null, coordinatorTokenBudget = null;
  let codex, thread, preparedInput, streamedTurn, streamIterator;
  // B-2038 stage 4: the steer side of an App Server run (null on the SDK transport or in plan mode).
  let codexSteer = null;
  // ADR-280: this turn's session relay (list and send tools, and their token), or null.
  let relayRun = null;
  // ADR-227 / T-2107: the local-engine launch, or null for a cloud Codex chat.
  let localRun = null;
  let sharedBridge = null;
  // ADR-275 S6: Claude's rules and cards for this run's tools.
  let runPolicy = null;
  let transferEffectEntered = false, iteratorDone = false;
  let receiptWindow = null, reservedNewReceiptSession = null, receiptPayloadHash = null;
  // ADR-206 S2: the run tag of a helpers lease this turn still has to finish (B = 1 only).
  let helpersLeaseTag = null;
  try {
  const clientMsgIdField = typeof options.clientMsgId === 'string' && options.clientMsgId
    ? { clientMsgId: options.clientMsgId }
    : {};
  // ADR-280: the relayed message this turn delivers, or null.
  const peerDelivery = readPeerDeliveryTurn(options);
  // B-1489: one nonce per spawn scopes the per-turn SDK `item_N` counters.
  const turnNonce = randomUUID();
  const responseToMessageIdField = typeof options.clientMsgId === 'string' && options.clientMsgId
    ? { responseToMessageId: options.clientMsgId }
    : {};
  let turnStartedAt = null;
  let turnUsageBoundaryAt = null;
  const permissionExecution = options.permissionExecution;
  let permissionConsumed = false;
  let permissionStarted = false;
  let permissionEffectAttempted = false;
  let permissionCaughtFailure = false;
  if (permissionExecution !== undefined && (
    !permissionExecution
    || typeof permissionExecution.consume !== 'function'
    || typeof permissionExecution.markStarted !== 'function'
    || typeof permissionExecution.settle !== 'function'
    || typeof permissionExecution.notStarted !== 'function'
  )) {
    throw new Error('PERMISSION_EXECUTION_HANDLE_INVALID');
  }
  let sawFinalAssistant = false;
  // ADR-199 P4a: run-scoped phases of plan/subagent items; dies with the run.
  const progressPhases = createCodexLiveProgressPhases();
  // B-31: verify the project directory exists before spawning Codex.
  const cwdToCheck = options.cwd || options.projectPath;
  if (cwdToCheck) {
    const cwdCheck = await checkCwdExists(cwdToCheck);
    if (!cwdCheck.ok) {
      if (ws) {
        ws.send(createNormalizedMessage({
          ...buildCwdMissingPayload(cwdCheck.error, { sessionId: options.sessionId || null, provider: 'codex' }),
          ...clientMsgIdField,
        }));
      }
      permissionExecution?.notStarted();
      return;
    }
  }

  // Fail-closed governance gate (ADR-057 §5, owner decision 2026-07-12): Codex —
  // like any agent engine — must NEVER run outside nassaj governance. BEFORE any
  // thread is spawned, verify (and self-heal once) that the spawner's effective
  // $CODEX_HOME/AGENTS.md resolves to non-empty neutral governance. If it still
  // cannot be established after a single re-provision/relink attempt, REFUSE the
  // launch with a structural error — no Codex process is constructed, no turn runs.
  // ADR-273 PIN: the one credential of this turn, admitted by its entry point; every home below follows it.
  const turnCredential = turnCredentialHandle(options, ws?.userId, 'codex', options.sessionId);
  // T-2260: OpenAI refused the account; a local server is not one.
  const refusalOf = (failure) => (localRun ? null : refusedByWords('codex', readCodexFailureMessage(failure)));
  const governance = ensureCodexGovernance(ws?.userId ?? null, turnCredential);
  if (!governance.ok) {
    console.error('[Codex] launch REFUSED — nassaj governance not established', {
      userId: ws?.userId ?? null,
      codexHome: governance.codexHome,
      agentsPath: governance.agentsPath,
      reason: governance.reason,
    });
    sendMessage(ws, createNormalizedMessage({
      kind: 'error',
      code: GOVERNANCE_MISSING_CODE,
      content: GOVERNANCE_MISSING_MESSAGE,
      sessionId: options.sessionId || null,
      provider: 'codex',
      ...clientMsgIdField,
    }));
    permissionExecution?.notStarted();
    return;
  }

  const {
    sessionId,
    sessionSummary,
    cwd,
    projectPath,
    model,
    images,
    permissionMode = 'default',
    reasoningEffort,
  } = options;

  const requesterUserId = Number.isInteger(ws?.userId) ? ws.userId : null;
  const sharing = options.sharedResume === true;
  if (sharing) {
    if (!sessionId || !requesterUserId || typeof options.authorizeCodexSharedResume !== 'function') {
      throw new HistoryBudgetError('SESSION_NOT_FOUND');
    }
    const source = assertHistorySourceAccessible(sessionId, requesterUserId, 'write');
    const grant = options.authorizeCodexSharedResume();
    if (source.jsonl_path !== grant.jsonlPath || source.project_path !== grant.projectPath) {
      throw new HistoryBudgetError('SESSION_NOT_FOUND');
    }
  } else if (sessionId) {
    const sourceSession = assertHistorySourceAccessible(sessionId, requesterUserId, 'restamp');
    const sourceHome = sourceSession.jsonl_path
      ? codexHomeForSessionFile(sourceSession.jsonl_path)
      : resolveCodexHomeForUser(requesterUserId, turnCredential);
    const requesterHome = resolveCodexHomeForUser(requesterUserId, turnCredential);
    if (path.resolve(sourceHome) !== path.resolve(requesterHome)) {
      if (peerDelivery) { // A copy would answer in another conversation: never delivered there.
        permissionExecution?.notStarted();
        sendMessage(ws, createNormalizedMessage({ kind: 'complete', provider: 'codex', sessionId, exitCode: 1, success: false,
          notStarted: true, code: 'peer_delivery_unavailable', error: 'This Codex conversation is kept in another home.', ...clientMsgIdField }));
        return;
      }
      if (turnCredential?.source === 'request') {
        sendMessage(ws, codexSwitchRefusalFrame(sessionId, turnCredential.credentialId, clientMsgIdField));
        permissionExecution?.notStarted();
        return;
      }
      await sessionsService.withHistoryLeaseCallback(sessionId, requesterUserId, {
        limit: null, offset: 0, access: 'restamp',
      }, abortController.signal, (history, lease) => {
        transferHandle = historyTransferLedger.acquire('branch');
        const built = buildCodexBranchInput(sessionId, history.messages, command, lease);
        lease.charge('copyBytes', command.length * 6, HISTORY_LIMITS.jobBytes);
        // Preserve JS code units while severing any slice/rope backing owned by the caller.
        command = Buffer.from(command, 'utf16le').toString('utf16le');
        branchContext = transferHandle.commitBranch(wrapCodexBranchInput(built.input), {
          includedMessages: built.includedMessages, includedBytes: built.includedBytes, omittedMessages: built.omittedMessages,
        });
      });
    }
  }

  const resolvedModel = await providerModelsService.resolveResumeModel(
    'codex',
    sessionId,
    model,
  );

  const workingDirectory = cwd || projectPath || process.cwd();
  // ADR-280 D1: a delivery runs in the mode the relay resolved; parity never lifts it to bypass.
  const pinned = peerDelivery !== null && permissionMode !== 'bypassPermissions';
  const { sandboxMode, approvalPolicy } = mapPermissionModeToCodexOptions(
    pinned ? codexDeliveryLaunchMode(permissionMode) : permissionMode,
    process.env,
    pinned ? null : permissionExecution,
  );
  // Network access is only a workspace-write concern (danger-full-access already
  // has the network; read-only has no writes to exfiltrate through). Under
  // workspace-write it stays OFF unless the operator deployment flag is set; the
  // client opt-in was removed (T-895/B-169) so `options` is not consulted here —
  // see resolveCodexNetworkAccess.
  const networkAccessEnabled =
    sandboxMode === 'workspace-write' ? resolveCodexNetworkAccess() : undefined;
  // T-905: the ThinkingModeSelector's chosen effort, validated/clamped against the
  // SDK's real ModelReasoningEffort enum (see resolveCodexReasoningEffort above) —
  // omitted entirely when absent/invalid so Codex falls back to its config.toml
  // default ("medium") rather than ever receiving a raw unvalidated client string.
  const modelReasoningEffort = resolveCodexReasoningEffort(reasoningEffort);
  // ADR-174: remains empty even when docs is an external symlink.
  const docsWritableRoots =
    sandboxMode === 'workspace-write' ? resolveCodexDocsWritableRoots(workingDirectory) : [];

  // Coordinator governance layer (T-886, redirected 2026-07-15): nassaj's "delegate,
  // don't execute" rule is a PERMANENT, always-on layer applied to EVERY Codex launch —
  // across all three modes (default/acceptEdits/bypassPermissions) — not an opt-in mode.
  // It mirrors Claude Code's zero-rule: governance sits ABOVE the modes. This is the one
  // spawn chokepoint (queryCodexUnlocked) that BOTH live paths funnel through — REST
  // (/api/agent) and the interactive WS path — so applying it here covers both.
  //
  // FAIL-OPEN (deliberate — the exact opposite of the earlier opt-in's fail-closed):
  // materialize every nassaj delegate agent (the full roster) into $CODEX_HOME/agents/
  // without pinning a model, so the coordinator may select model/reasoning per spawn.
  // If that fails (missing card, unwritable dir,
  // transient fs error), LOG loudly and STILL launch — a permanent layer that refused on a
  // transient glitch would take down ALL Codex. The root contract below is a constant
  // string that cannot fail, so the delegate-first instruction is ALWAYS injected even
  // when the TOMLs could not be written. NOTE: T-883 governance (the AGENTS.md
  // fingerprint) stays fail-closed and is entirely separate — untouched here.
  //
  // OWNER-ONLY NOT ENFORCED (T-903 §3, honest scope): this coordinator layer is a
  // capability REDUCTION — "delegate, don't execute" is a subset (⊂) of the session's
  // actual sandbox capability — applied UNIFORMLY to EVERY user's every Codex launch. It
  // is NOT restricted to (nor gated on) the owner in code, and the root sandbox still
  // follows the session's real mode (no OS-enforced read-only floor — see
  // mapPermissionModeToCodexOptions). The delegate-first guarantee is TEXTUAL (the root
  // contract), like Claude's zero-rule. That is an ACCEPTED gap until system-level read
  // isolation lands (T-893): on the shared uid a per-user owner-only privilege can't be
  // meaningfully enforced anyway. Revisit owner-scoping once T-893 gives real isolation.
  const materialized = materializeCoordinatorAgents(governance.codexHome);
  if (!materialized.ok) {
    console.warn('[Codex] coordinator delegate agents unavailable — launching WITHOUT them (fail-open)', {
      userId: ws?.userId ?? null,
      codexHome: governance.codexHome,
      agentsDir: materialized.agentsDir,
      reason: materialized.reason,
    });
  }

  // Shared nassaj skills (T-2000, ADR-202, best-effort, non-blocking): an isolated
  // per-user CODEX_HOME has no nassaj skills unless we copy the manifest-verified
  // portable skills into <codexHome>/skills/. The operator home is skipped (it stays
  // with nassaj-core's sync-harness-homes). Failure is logged and never blocks launch.
  // ADR-203: the home owner's private store replaces the shared set in private mode.
  const sharedSkills = materializeCodexSkillsForLaunch(governance.codexHome);
  if (!sharedSkills.ok) {
    console.warn('[Codex] shared nassaj skills unavailable — launching without them', {
      userId: ws?.userId ?? null,
      codexHome: governance.codexHome,
      reason: sharedSkills.reason,
    });
  }

  // Persona reference material (T-909, best-effort, non-blocking): re-check/refresh
  // $CODEX_HOME/.agents/agents.md on every launch too — unlike AGENTS.md governance,
  // whose fingerprint match short-circuits ensureCodexGovernance's repair path above
  // and so never revisits this file, an already-provisioned user's tree would
  // otherwise keep a missing/stale persona copy until their next fresh provision.
  // Failure here only leaves AGENTS.md's `.agents/agents.md` cross-reference
  // unresolved; it never affects governance or delegation and must never block launch.
  materializePersonaCopy(governance.codexHome);

  const isCrossHomeBranch = branchContext !== null;
  let capturedSessionId = isCrossHomeBranch ? null : sessionId;
  // ADR-275 S13: the member's Claude hooks that this chat runs without; said once the conversation has its id.
  let hooksNotice = null;
  let limitsReported = false;
  let relayUnavailable = false;
  let relayTransportKnown = false;
  let relayLossReported = false;
  const reportRelayNotice = () => {
    if (!limitsReported || !relayTransportKnown || !relayUnavailable) return;
    relayUnavailable = false;
    relayLossReported = true;
    sendMessage(ws, createNormalizedMessage({
      kind: 'status', sessionId: capturedSessionId, provider: 'codex', canInterrupt: true,
      text: thread?.transport === 'app-server'
        ? 'تعذّر ربط أدوات الجلسات والتذكيرات والتحكم والتفويض لهذه الرسالة. / Session and reminder tools, session control and delegation are unavailable for this turn.'
        : 'تعمل الرسالة عبر SDK دون أدوات الجلسات والتذكيرات والتحكم والتفويض. / This SDK turn lacks session and reminder tools, session control and delegation.',
    }));
  };
  const reportHooksNotice = () => {
    if (hooksNotice) sendMessage(ws, createNormalizedMessage({ kind: 'status', text: hooksNotice, sessionId: capturedSessionId, provider: 'codex', canInterrupt: true }));
    hooksNotice = null;
  };
  let sessionCreatedSent = false;
  let terminalFailure = null;
  // T-2260: the frame fields of a refused account, once the error frame carries them.
  let accountRefused = null;
  /** A refused turn has an ordinary end too, or the page keeps showing it as running. */
  const sendRefusedEnd = () => sendMessage(ws, createNormalizedMessage({
    kind: 'complete', provider: 'codex', exitCode: 1, success: false,
    actualSessionId: capturedSessionId || sessionId || null, sessionId: capturedSessionId || sessionId || null, ...clientMsgIdField,
  }));
  let turnAborted = false;
  // ADR-206 §6: an error cleans up only before the turn's first completed agent reply.
  let sawCompletedReply = false;
  let naturalCompletion = false;
  // ADR-206 S3: the breaker registration of this turn (from the SDK effect seam on).
  let breakerTurn = null;
  let launchMs = null;
  let execChildProtectTried = false;
  let participantRecorded = false;
  let imagesTempDir = null;
  let turnBaseline = capturedSessionId
    ? await captureCodexTurnBaseline(capturedSessionId)
    : null;
  // ADR-199 P4b: one parent-rollout tail per run, rooted at the principal CODEX_HOME the
  // spawn env uses; started at thread.started, stopped after the stream and in finally.
  // ADR-206 S1: the per-turn helpers switch B (on/off, never a count, never a refusal).
  // B = 0 for `direct`, smoothed CPU >= 80%, a failed memory check (S2), project-layer
  // roles (C3; $CODEX_HOME and the operator ~/.codex are user layers) or the operator
  // switch; it pins root-only slots for this launch only and puts a notice in the slot.
  const runCodexHome = resolveCodexHomeForUser(requesterUserId, turnCredential);
  // ADR-206 §6: a tag is never reused across launches (the decision is consumed once; the
  // fallback is a random UUID), which is what makes the 1 s start-time slack of cleanup safe.
  // ADR-206 S2: it also names this turn's helpers lease (turn_id `codex:<tag>`).
  const processRunTag = permissionProcessTag(permissionExecution?.decisionId) ?? codexFallbackRunTag();
  let roleHit = null;
  const helpersDecision = await decideCodexHelpers({
    level: options?.coordinationLevel,
    memoryContext: { tag: processRunTag, userId: requesterUserId },
    projectRoles: async () => {
      roleHit = await findCodexProjectRoles(workingDirectory, {
        excludedCodexHomes: [runCodexHome, operatorCodexHome()],
      });
      return roleHit;
    },
  });
  // B = 1 means the S2 memory check passed and holds an accounting lease for this turn.
  if (helpersDecision.helpers) helpersLeaseTag = processRunTag;
  const multiAgentConfig = codexMultiAgentConfig(resolveCodexAgentCap(process.env), helpersDecision.helpers);
  const multiAgentEngine = await resolveCodexMultiAgentEngine(runCodexHome, resolvedModel);
  const subagentTailEnabled = codexRunMayDelegate(multiAgentEngine, multiAgentConfig);
  // B-1616: one structured line per launch; model id and engine only, never a path.
  console.log('[Codex] multi-agent engine', {
    engine: multiAgentEngine,
    model: resolvedModel || null,
    childCap: multiAgentConfig['agents.max_concurrent_threads_per_session'] ?? null,
    tail: subagentTailEnabled,
    helpers: helpersDecision.helpers,
    helpersOffReason: helpersDecision.reason,
    cpuPercent: helpersDecision.cpu ? Math.round(helpersDecision.cpu.percent) : null,
    cpuSource: helpersDecision.cpu?.source ?? null,
    projectRoleKind: roleHit?.kind ?? null,
  });
  const subagentTail = createCodexRunSubagentTail({
    enabled: subagentTailEnabled,
    codexHome: () => resolveCodexHomeForUser(requesterUserId, turnCredential),
    signal: abortController.signal,
    sessionId: () => capturedSessionId || sessionId || null,
    emit: (msg) => {
      stampCoordinatorId(msg, ws?.userId);
      Object.assign(msg, clientMsgIdField, responseToMessageIdField);
      sendMessage(ws, msg);
    },
  });

  // B-395: the "Running" badge / busy dot / active-conversations count all come
  // from the process monitor, and codex-sdk hides the CLI's pid — so tag the
  // child env the way claude-sdk does and let the monitor resolve the pid from
  // /proc. Registration itself waits for a session id (a fresh thread only
  // learns one at `thread.started`), see runPresence.rekey below.
  // T-1910 S2: an admitted run carries the durable tag pe-<decisionId> (inherited by the CLI and
  // its descendants). No child identity is recorded for Codex in this slice: codex-sdk hides the
  // pid, the sdk_turn footprint is external (identity would not change fencing), and an attach
  // failure would block the generation. Without identity the fence stays (fail-safe).
  // The run tag itself is minted above, before the helpers decision (ADR-206 S2).
  const runPresence = beginProviderRun({
    provider: 'codex',
    writer: ws,
    sessionId,
    projectPath: workingDirectory,
    runTag: processRunTag,
  });

  // ADR-280 §5: the mode of this run in Claude's words. Under Claude's rules (ADR-275) it is
  // Claude's own; the sandbox and approval values tell it only for a run without them.
  const relayMode = () => (runPolicy ? { permissionMode: runPolicy.mode } : {
    permissionMode: codexEffectivePermissionMode(sandboxMode, approvalPolicy),
    modeCategory: codexModeCategory(sandboxMode, approvalPolicy),
  });

  // Record the authenticated human who spawned this run once a session id is
  // known. Idempotent; skipped for unauthenticated runs (no ws.userId).
  const recordParticipant = (sid) => {
    if (participantRecorded || !sid || !ws?.userId) {
      return;
    }
    participantRecorded = true;
    recordSessionMode(sid, ws.userId, relayMode().permissionMode);
    participantsDb.recordSpawn(sid, ws.userId, {
      provider: 'codex',
      projectPath: sharing ? projectPath : workingDirectory,
      ...(sharing ? { sharedWriter: true } : {}),
    });
    // ADR-273 §3.3: a local run spends no Codex credential, so it pins none.
    if (!localRun) pinTurnCredential({ sessionId: sid, credential: turnCredential, writer: ws });
  };

  try {
    // Seed the persisted budget so the live update can retain the coordinator's
    // separate cumulative total. The gauge itself uses only a persisted native
    // token_count context sample, never SDK turn usage or the cumulative total.
    if (capturedSessionId && requesterUserId !== null) {
      try {
        await sessionsService.withHistoryLeaseCallback(capturedSessionId, requesterUserId, {
          limit: 1, offset: 0,
        }, abortController.signal, (history) => {
          if (history.tokenUsage == null) return;
          const acquired = !transferHandle;
          transferHandle ??= historyTransferLedger.acquire('usage');
          try { coordinatorTokenBudget = transferHandle.commitUsage(history.tokenUsage); }
          catch (error) { if (acquired) { transferHandle.release(); transferHandle = undefined; } throw error; }
        });
      } catch (error) {
        coordinatorTokenBudget = null;
        if (!branchContext) { transferHandle?.release(); transferHandle = undefined; }
        console.warn('[Codex] could not seed cumulative coordinator usage', {
          sessionId: capturedSessionId,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    }

    // Per-user credential isolation (B-136 / B-ISO-CODEX): build the child env via
    // the central resolver so each authenticated user spawns Codex against their own
    // CODEX_HOME (~/.nassaj-users/<userId>/.codex) instead of inheriting the shared
    // operator ~/.codex — where auth.json is the owner's OpenAI subscription (ToS
    // violation) and sessions/ hold other users' transcripts (resumeThread leak).
    // codex-sdk does NOT inherit process.env once `env` is supplied, so hand it the
    // FULL resolved env (resolveProviderEnv spreads process.env). Anonymous/single-
    // user (null userId) returns the base env unchanged — no non-isolated regression.
    // ADR-134 vertical slice: consume the server-issued, one-use permit at the
    // final SDK seam. A serialized/client-shaped object has no callable handle.
    // T-1872: the machine Codex release this admission fingerprinted. Acquired
    // once per launch (by the gateway, or here for handle-less callers) and
    // executed by exact realpath — never the SDK-bundled copy, never PATH.
    let launchIdentity;
    let spawnEnv;
    // B-2038 stage 3: the hooks this launch trusted, re-checked by an App Server run's own process.
    let trustedHooks = [];
    let turnTransport;
    const memberTurn = options[SESSION_CONTROL_TURN] === true && !peerDelivery && permissionExecution?.mode !== 'enforce'
      && Boolean(options.authenticatedPrincipal);
    let redaction;
    let redactionFailed = false;
    try {
      // B-2114: a stop during any of these steps ends the wait, and nothing starts after it.
      abortController.signal.throwIfAborted();
      // ADR-227 / T-2107: a local-pinned chat, or a new chat on a local model, runs
      // on the member's own local server or is refused; a cloud chat never moves.
      const localPath = codexLocalPathOrThrow({
        sessionId: sessionId || null, requestedModel: resolvedModel ?? null,
      });
      // B-1546: api_key link mode with no key → refused before any spawn, so the
      // run never falls back to the (possibly a grantor's) ChatGPT subscription.
      // A local run carries no OpenAI credential at all, so the gate does not apply.
      if (sharing && localPath) throw new Error('CODEX_SHARED_LOCAL_UNAVAILABLE');
      if (!localPath) await assertLinkModeRunAllowed(ws?.userId ?? null, 'codex', { credential: turnCredential });
      // An admitted launch runs only the identity its decision fingerprinted.
      launchIdentity = permissionExecution
        ? codexIdentityFromExecution(permissionExecution) : acquireCodexLaunchIdentity();
      // T-1872 part 2: a machine release Nassaj cannot speak to refuses here (cached verdict).
      await orStopped(assertCodexRuntimeCompatible(launchIdentity));
      localRun = localPath ? await orStopped(resolveCodexLocalRunOrThrow({
        userId: ws?.userId, storedEngine: localPath.storedEngine,
        requestedModel: resolvedModel ?? null,
        codexBin: launchIdentity.executablePath, codexDigest: launchIdentity.treeDigest, cwd: workingDirectory, signal: abortController.signal,
        // T-2107 qa high 6: no explicit re-pick → a bare rollout id may be the pinned server's.
        qualifyBareModel: Boolean(sessionId)
          && !(await providerModelsService.getChangedActiveModel('codex', sessionId)).changed,
      })) : null;
      spawnEnv = localRun ? localRun.env : resolveProviderEnv(assertModelRunActor(ws?.userId), 'codex', process.env, 'chat',
        { credential: turnCredential });
      if (sharing) {
        const { createSharedTurn } = await import('./modules/providers/list/codex/codex-shared-turn.js');
        const { materializeGovernanceCopy } = await import('./services/isolation/codex-governance-material.js');
        try {
          sharedBridge = createSharedTurn(options.authorizeCodexSharedResume, {
            sessionId, userId: requesterUserId, projectPath, cwd: workingDirectory,
            credential: turnCredential, credentialHome: spawnEnv.CODEX_HOME,
          });
        } catch { throw new Error('CODEX_SHARED_RESUME_UNSAFE'); }
        const home = sharedBridge.home;
        if (!governance.exempt && !materializeGovernanceCopy(home)) throw new Error(GOVERNANCE_MISSING_CODE);
        materializeCoordinatorAgents(home);
        materializeCodexSkillsForLaunch(home);
        materializePersonaCopy(home);
        spawnEnv = { ...spawnEnv, HOME: sharedBridge.memberRoot, CODEX_HOME: home, CODEX_SQLITE_HOME: home };
      }
      // T-2175: the same servable image dir a Claude spawn gets (B-1930). Env only, like
      // agy/OpenCode: developer instructions stay on the runtime-instructions
      // facade (B-1941); the harness rules already name $NASSAJ_IMAGE_DIR.
      spawnEnv = withAssistantImageDir(spawnEnv, workingDirectory);
      // T-2179: the pinned design skill folder; its pointer rides the developer-instructions facade.
      spawnEnv = withDesignSkill(spawnEnv);
      // B-1790: the CLI runs a hooks.json hook only when config.toml trusts it, so a
      // cloud run trusts nassaj's own hooks (the B-95 service gate) in the member's
      // CODEX_HOME first, or is refused. A local run's derived home carries its own.
      // T-2128: the member's hooks.json is first brought to every guard the server's own
      // nassaj-core declares (codex-home-hooks.js), so an old or fresh home is fixed, not refused.
      // A home it cannot fix (broken JSON, a link, a FIFO) or a dist that is not the pinned guard
      // set throws CODEX_HOOK_TRUST_CODE with a message the member can act on (qa round 1 M4).
      if (!localRun) {
        const codexHome = spawnEnv.CODEX_HOME || path.join(spawnEnv.HOME || os.homedir(), '.codex');
        // T-2260: the home may be newer than the server (a member or an extra key added since).
        if (!sharing) void noteTranscriptHome('codex', path.join(codexHome, 'sessions'));
        const installed = materializeCodexHomeHooks(codexHome);
        trustedHooks = await ensureCodexHomeHookTrust({
          codexBin: launchIdentity.executablePath, codexDigest: launchIdentity.treeDigest, cwd: workingDirectory, codexHome,
          requireBlocking: !installed.reason, signal: abortController.signal,
        });
      }
      // B-2038 stage 3: the owner's transport switch (App Server by default), chosen once per turn.
      turnTransport = await orStopped(selectCodexTurnTransport(launchIdentity, {
        memberRelay: memberTurn && isRelayOffered(requesterUserId),
      }));
      console.log('[Codex] turn transport', turnTransport);
      if (sharing && turnTransport.transport !== 'app-server') throw new Error('CODEX_SHARED_TRANSPORT_UNAVAILABLE');
      // ADR-275 S6: every tool call of this run is decided by Claude's rules, or the run is refused here.
      runPolicy = await orStopped(openCodexRunPolicy({
        identity: launchIdentity, userId: requesterUserId, cwd: workingDirectory, env: spawnEnv,
        codexHome: spawnEnv.CODEX_HOME || path.join(spawnEnv.HOME || os.homedir(), '.codex'),
        request: codexPolicyRequest(options, permissionMode), writer: ws,
        memberOrigin: memberTurn && turnTransport.transport === 'app-server' ? {
          principal: options.authenticatedPrincipal, signal: abortController.signal,
          peerRun: () => relayRun?.peerRun() ?? null,
          currentTurnId: (id) => thread?.peerTurnId?.(id) ?? null,
        } : undefined,
        notice: (text) => { hooksNotice = text; if (limitsReported) reportHooksNotice(); },
        transport: turnTransport.transport, transportReason: turnTransport.reason,
      }), (late) => late?.end());
      if (turnTransport.transport === 'app-server') {
        redaction = await orStopped(prepareCodexRedaction({
          identity: launchIdentity, lines: runPolicy?.configLines, homeHook: trustedHooks.find(entry => entry.engine === 'model-secret-redact'),
          env: spawnEnv, userId: requesterUserId, cwd: workingDirectory,
        }));
        redactionFailed = redaction?.failed === true;
      }
      abortController.signal.throwIfAborted();
    } catch (identityError) {
      permissionExecution?.notStarted();
      throw identityError;
    }
    if (permissionExecution) {
      permissionExecution.consume();
      permissionConsumed = true;
    }
    // B-395: PROCESS_TAG_ENV_VAR rides along in the child env so the process
    // monitor can match this run to a pid in /proc (codex-sdk exposes none).
    // Appended AFTER the isolation resolver so it can never displace a
    // per-user credential var. B-2038: the App Server transport gets this same env.
    const codexRunEnv = { ...spawnEnv, [PROCESS_TAG_ENV_VAR]: processRunTag };
    const codexRunConfig = composeCodexLaunchConfig({
      multiAgentConfig,
      developerInstructions: codexTurnDeveloperInstructions(
        options?.coordinationLevel, helpersDecision, getRuntimeInstructions,
      ),
      sandboxMode,
      docsWritableRoots,
      localConfig: localRun ? localRun.config : null,
    });
    // Thread options with sandbox and approval settings. networkAccessEnabled is
    // included ONLY when the operator flag enabled it (workspace-write); omitting it
    // leaves the SDK from emitting any network_access config, so the default is OFF.
    // T-895/B-169: the built-in web search is always set explicitly, never left to a default. It
    // fires no hook, so it is on only when Claude would search without asking (ADR-275 S9a).
    const webSearch = codexTurnWebSearch(runPolicy, Boolean(localRun));
    const threadOptions = {
      workingDirectory,
      skipGitRepoCheck: true,
      sandboxMode,
      approvalPolicy,
      model: localRun ? localRun.local.model : resolvedModel,
      ...webSearch.options,
      ...(networkAccessEnabled === true ? { networkAccessEnabled: true } : {}),
      ...(modelReasoningEffort ? { modelReasoningEffort } : {}),
    };

    const verifyCreation = options[CREATION_GUARD] ? (model) => {
      options[CREATION_GUARD](localRun ? null : model, relayMode().permissionMode);
    } : undefined;
    const createSdkThread = (extra) => {
      codex = new Codex({
        ...codexLaunchOptions(extra ? { ...codexRunEnv, ...extra.env } : codexRunEnv, launchIdentity),
        // ADR-206 S1: `agents.max_depth = 10` (T-1601) rides every launch but binds v1 models
        // only; on v2 the only mechanical bound is the slot count: Codex's own limit for
        // B = 1 (Nassaj sets none, owner decision 2026-10-13), root-only for B = 0.
        //
        // T-1315 (الموجة الثانية) — **لم يُرفع عمداً.** كان المطلوب أن يتبع مستوى
        // التنسيق صعوداً (1 → 2) عند `delegate_review`، وهذا بالضبط نقضٌ لضابط أمني
        // قائم لا سدُّ ثغرة: رفعه يسمح للحفيد بالولادة على uid مشترك. تعديل قرارٍ
        // أمني سابق يستوجب إذن مالك مستقلاً بعينه (لم يُمنح)، فبقي 1 غير مشروط،
        // ودرجةُ إنفاذ كودكس أُعلنت **نصّية** في الواصف — لا وعدَ بحدٍّ لا يُفرض.
        //
        // ADR-174: no product-derived path may widen the sandbox into governance.
        // B-1616: no thread-cap key by default (owner decision 2026-10-13); both keys only
        // under an operator NASSAJ_CODEX_AGENT_CAP override (see codex-multi-agent.ts).
        // ADR-206 S1: a B = 0 turn pins root-only slots here, for this launch only.
        // T-1315 slot; ADR-206 §2.2: when B = 0 the notice replaces the level directive.
        config: extra ? { ...codexRunConfig, ...extra.config } : codexRunConfig,
      });
      return sessionId && !isCrossHomeBranch ? codex.resumeThread(sessionId, threadOptions) : codex.startThread(threadOptions);
    };
    const relayInput = {
      userId: requesterUserId, sessionId: capturedSessionId || null, cwd: workingDirectory,
      ...relayMode(), delivery: peerDelivery, signal: abortController.signal,
      foreignSenders: () => codexSteer?.run.foreignSenderUserIds() ?? [],
    };
    const offered = isRelayOffered(requesterUserId);
    const endAppRelay = () => {
      relayRun?.end();
      relayRun = null;
    };
    const unavailable = () => {
      relayUnavailable = true;
      reportRelayNotice();
    };
    // The SDK policy gate has already refused restricted direct runs. The App Server
    // enforces the same condition before handing off. Neither path passes member tools.
    thread = offered ? codexSdkRelayThread({
      run: relayInput, create: createSdkThread, unavailable,
      verify: () => {
        assertCodexIdentityUnchanged(launchIdentity);
        verifyCreation?.(threadOptions.model);
      },
      active: (retry) => !ws?.runFenceRevoked && (retry
        ? ws?.isRunOutputRevoked?.(capturedSessionId) === false
        : !ws?.isRunOutputRevoked?.(capturedSessionId)),
    }) : createSdkThread();
    if (turnTransport.transport === 'app-server') {
      relayRun = await attachRelayToRun({
        ...relayInput,
        memberTools: memberTurn
          ? codexMemberTools({ principal: options.authenticatedPrincipal, signal: abortController.signal,
            currentTurnId: (id) => thread?.peerTurnId?.(id) ?? null,
            consumeApproval: runPolicy?.consumeMemberApproval, consumePeerClose: runPolicy?.consumePeerClose },
          options.toolsSettings?.allowVendorDelegation === true)
          : undefined,
      });
      thread = createCodexAppServerThread({
        identity: launchIdentity,
        env: codexRunEnv,
        config: codexRunConfig,
        threadOptions, verifyCreation,
        resumeThreadId: sessionId && !isCrossHomeBranch ? sessionId : null,
        codexHome: codexRunEnv.CODEX_HOME || path.join(codexRunEnv.HOME || os.homedir(), '.codex'),
        expectedHookTrust: trustedHooks.map(({ key, hash }) => ({ key, hash })),
        sdkThread: thread,
        relay: relayRun ?? undefined,
        onSdkFallback: () => { endAppRelay(); relayUnavailable = false; },
        onRelayUnavailable: () => {
          if (!relayRun) return;
          endAppRelay();
          unavailable();
        },
        policy: runPolicy,
        redaction: redaction?.trust ? { ...redaction, untrusted: () => { redactionFailed = true; } } : undefined,
        sharedBridge: sharedBridge ? { ...sharedBridge, started: () => recordParticipant(sessionId) } : undefined,
      });
      codexSteer = armCodexSteerRun({
        thread, starterUserId: ws?.userId, permissionMode,
        peerRun: relayRun?.peerRun() ?? (peerDelivery ? { autoSteerBoundary: 'peer_woken' } : null),
        sessionId: () => capturedSessionId || sessionId || null,
        send: (frame) => sendMessage(ws, frame),
        peer: {
          current: () => {
            if (!relayRun || abortController.signal.aborted || !isRelayOffered(requesterUserId)) return null;
            if (!localRun && (turnCredential?.actorId !== requesterUserId || turnCredential?.ownerId !== requesterUserId
              || turnCredential.selectionLost || turnCredential.pinMismatch)) return null;
            return relayRun.peerRun();
          },
          interrupt: () => { if (peerDelivery) abortController.abort(); },
        },
      });
    }

    relayUnavailable = turnTransport.transport === 'app-server' && !relayRun && offered;
    const registerSession = (id) => {
      if (!id) {
        return;
      }
      // B-2038: a steer to this session reaches this run (an SDK-transport run is live but unarmed).
      relayRun?.bindSession(id);
      if (codexSteer) codexSteer.bind(id);
      else bindCodexSteerSession(id, null);
      run.sessionId = id;
    };

    // The run is live since it was sent; a new session gets its id after thread.started.
    if (capturedSessionId) {
      registerSession(capturedSessionId);
      if (!sharing) recordParticipant(capturedSessionId);
    }

    // Coordinator contract (T-886, D3): ALWAYS injected at the ROOT turn input — never
    // into AGENTS.md (keeps the T-883 fingerprint intact) and never inherited by spawned
    // children (they carry their own leaf contract from their TOML, so the root contract
    // does not leak into their context). This is the permanent "delegate, don't execute"
    // instruction that authorizes the root to spawn specialists; sub-agents receive the
    // coordinator's per-delegation prompt instead. A constant string, so this never fails
    // even when delegate materialization above did (fail-open).
    // T-1283 (supersedes T-886/D3's injection): the contract is no longer prepended
    // here — it reaches the model from $CODEX_HOME/AGENTS.md, whose source is now the
    // COMPOSED coordinator+neutral file (codexGovernanceSource). Three reasons the
    // file beats the injection: it is Codex's own sanctioned channel (its base
    // instructions gate sub-agent spawning on "applicable AGENTS.md instructions"), it
    // is fail-CLOSED rather than fail-open (a fingerprint mismatch refuses the launch,
    // where a prepended constant merely rode along), and it stops the contract from
    // appearing as prose at the head of every single message. Delegates are unaffected:
    // they still carry their own leaf contract from their TOML.
    //
    // T-1315 (الموجة الثانية، قرار المالك 2026-08-17): مستوى تنسيق **هذه الجولة**
    // يُحقن هنا في مُدخَل الجولة — وهو موضعٌ مختلف تماماً عن عقد المنسّق أعلاه:
    // ذاك ثابتٌ دائم مكانه `$CODEX_HOME/AGENTS.md` المبصوم (مادّة لا تُحقن فيها،
    // وأي مسٍّ بها يُفشل بصمة T-1283 fail-closed)، وهذا قرارٌ يتغيّر بين رسالة
    // وأخرى فلا موضع له إلا مُدخَل الجولة. `direct` لا يضيف حرفاً.
    //
    // ADR-206 S9: `features.multi_agent` يحكم نماذج محرّك v1 وحدها (true حين B = 1)؛ أمّا v2
    // فمفتاح الخانات لكل جولة هو المفتاح الفعلي، ويُثبَّت على 1 حين B = 0.
    preparedInput = await prepareCodexInput(branchContext ? branchContext.input : command, images);
    imagesTempDir = preparedInput.tempDir;
    // Identity selection is native; this bounded hash only verifies all submitted/displayed parts.
    receiptPayloadHash = !peerDelivery && !branchContext && !options.files?.length && !options.attachments?.length
      ? codexReceiptPayloadHash(command, Array.isArray(images) ? images.map(image => image?.data) : []) : null;
    receiptWindow = capturedSessionId ? await captureCodexReceiptWindow(capturedSessionId, 'resume') : null;

    // `runStreamed` is the SDK effect seam. A failure after entering it is
    // ambiguous (the child/turn may already exist), so it must never be
    // rewritten as the stronger `spawn_failed` fact.
    abortController.signal.throwIfAborted();
    // A release swapped or edited since admission refuses before the start fence.
    assertCodexIdentityUnchanged(launchIdentity);
    // A new session must never fall back to the account default, a different
    // engine or a wider permission profile after preflight.
    verifyCreation?.(threadOptions.model);
    run.entered = true;
    turnUsageBoundaryAt = new Date().toISOString();
    if (permissionExecution) {
      permissionExecution.markStarted();
      permissionStarted = true;
    }
    // Only after the start fence: a refused start never entered the SDK, so its transfer is not stuck.
    permissionEffectAttempted = true;
    if (peerDelivery) peerDelivery.consumed = true;
    transferEffectEntered = Boolean(transferHandle);
    launchMs = codexTurnLaunchMs();
    breakerTurn = registerCodexBreakerTurn(processRunTag, launchMs, helpersDecision.helpers, abortController);
    streamedTurn = await thread.runStreamed(preparedInput.input, {
      signal: abortController.signal
    });
    streamIterator = streamedTurn.events[Symbol.asyncIterator]();
    // The SDK cannot carry the session PostToolUse flags. Check the final transport
    // after startup too: a resumed App Server thread may already have reported limits.
    let checkedRedaction = false;
    const reportLimits = () => {
      sendExecutionLimits(ws, { sessionId: capturedSessionId, ...clientMsgIdField }, {
        provider: 'codex', sandboxMode: threadOptions.sandboxMode, approvalPolicy: threadOptions.approvalPolicy,
        networkAccessEnabled: threadOptions.networkAccessEnabled,
      });
      const text = codexWebSearchNotice(capturedSessionId, webSearch.reason);
      if (text) sendMessage(ws, createNormalizedMessage({ kind: 'status', text, sessionId: capturedSessionId, provider: 'codex', canInterrupt: true }));
      limitsReported = true;
      reportRelayNotice();
      reportHooksNotice();
    };
    if (capturedSessionId) reportLimits();
    // ADR-206 §2.2: the user sees why this turn runs without helpers (one status line,
    // the T-1665 pattern). Sent once the turn is underway, never in place of it.
    if (!helpersDecision.helpers && helpersDecision.reason) {
      sendMessage(ws, createNormalizedMessage({
        kind: 'status',
        text: codexHelpersOffUserNotice(helpersDecision.reason),
        sessionId: capturedSessionId || sessionId || null,
        provider: 'codex',
        canInterrupt: true,
      }));
    }

    // Try before the first output. A busy or unindexed rollout gets two later chances.
    let displayAttempts = 0;
    while (true) {
      const step = transferHandle ? await nextCodexHistoryEvent(streamIterator, abortController.signal) : await streamIterator.next();
      if (step.done) { iteratorDone = true; break; }
      const event = step.value;
      // T-2107 qa high 7: a local model has no Codex catalog entry; the CLI's notice is logged.
      if (localRun && isModelMetadataNotice(event)) {
        console.info('[Codex] local model has no catalog metadata (expected)', { model: localRun.local.model });
        continue;
      }
      // ADR-206 §3.4: oom_score_adj 1000 on the codex exec at the first stream event (one
      // /proc pass); the breaker sampler covers it and every tagged descendant afterwards.
      if (!execChildProtectTried) {
        execChildProtectTried = true;
        protectCodexExecChild(processRunTag);
        // ADR-206 §3.2: the tree RSS now is the lease's growth baseline.
        if (helpersLeaseTag) markCodexLeaseFirstEvent(processRunTag, launchMs);
      }
      // Capture thread/session id lazily from the stream (Codex emits this asynchronously).
      if (event.type === 'thread.started') {
        relayTransportKnown = true;
        reportRelayNotice();
        const discoveredSessionId = event.thread_id || event.id || null;
        subagentTail.onThreadStarted(discoveredSessionId, Boolean(sessionId && !isCrossHomeBranch),
          turnBaseline?.filePath ?? null);
        if (discoveredSessionId && !capturedSessionId) {
          // Reserve the SDK-minted ID before any observer can submit a resumed turn.
          if (activeCodexTurnLocks.has(discoveredSessionId)) throw new Error('CODEX_NEW_THREAD_ID_COLLISION');
          // T-1910 S2 (B-1202): one-shot CAS binding this new-chat decision to its thread, so a
          // later crash fences session:<id> instead of every Codex chat of this user. Codex exec
          // exposes no host tool hook, so the short window before this line cannot be gated and
          // a death inside it keeps the user-wide fence. A refused bind stops the turn.
          if (permissionExecution && typeof permissionExecution.isSessionBound === 'function'
            && !permissionExecution.isSessionBound()) {
            permissionExecution.bindSession(discoveredSessionId);
          }
          activeCodexTurnLocks.set(discoveredSessionId, { run, done: null });
          reservedNewReceiptSession = discoveredSessionId;
          capturedSessionId = discoveredSessionId;
          registerSession(capturedSessionId);
          recordParticipant(capturedSessionId);
          // ADR-227 / T-2107: a local chat's pin must settle, or the run stops.
          if (localRun) {
            recordLocalEnginePinOrThrow({
              newSessionId: capturedSessionId,
              parentSessionId: isCrossHomeBranch ? sessionId : null,
              pin: localRun.local.pin,
            });
          }
          // Capture the physical transcript before consuming any model item.
          // If the synchronizer has not indexed it yet, persistence remains
          // unavailable for this turn; a late baseline would skip evidence.
          turnBaseline = await captureCodexTurnBaseline(capturedSessionId);
          receiptWindow = await captureCodexReceiptWindow(capturedSessionId, 'new');
          if (isCrossHomeBranch && requesterUserId !== null) {
            auditLogDb.record('codex_session_branch', {
              userId: requesterUserId,
              metadata: {
                parentSessionId: sessionId,
                childSessionId: capturedSessionId,
                includedMessages: branchContext.includedMessages,
                includedBytes: branchContext.includedBytes,
                omittedMessages: branchContext.omittedMessages,
              },
            });
          }
          // B-395: move the badge onto the real id (a fresh run registered
          // under none, a resumed run under the resume id).
          runPresence.rekey(capturedSessionId);

          // T-874(2): codex has no per-session model memory of its own, so pin this
          // new session to its creation-time model in nassaj's per-session store —
          // a later model pick in ANOTHER conversation must not make this session
          // resume on the catalog default. Idempotent + best-effort.
          // .catch() guards against an unhandled rejection escaping this
          // fire-and-forget seed and crashing the spawn (B-136 regression).
          void providerModelsService
            .seedSessionModel('codex', capturedSessionId, resolvedModel)
            .catch(() => {});

          if (ws.setSessionId && typeof ws.setSessionId === 'function') {
            ws.setSessionId(capturedSessionId);
          }

          if ((!sessionId || isCrossHomeBranch) && !sessionCreatedSent) {
            sessionCreatedSent = true;
            sendMessage(ws, createNormalizedMessage({
              kind: 'session_created',
              newSessionId: capturedSessionId,
              sessionId: capturedSessionId,
              parentSessionId: isCrossHomeBranch ? sessionId : null,
              forked: isCrossHomeBranch,
              provider: 'codex',
              ...clientMsgIdField,
            }));
            reportLimits();
          }
        }
      }

      if (capturedSessionId && !checkedRedaction) {
        checkedRedaction = true;
        const sdk = turnTransport.transport === 'sdk' || thread.transport === 'sdk';
        if (sdk && offered && memberTurn && !relayUnavailable && !relayLossReported) {
          sendMessage(ws, createNormalizedMessage({
            kind: 'status', sessionId: capturedSessionId, provider: 'codex', canInterrupt: true,
            text: 'تعمل الرسالة عبر SDK دون التحكم بالجلسات أو التفويض. / This SDK turn lacks session control and delegation.',
          }));
        }
        if (turnTransport.reason === 'member_relay' && !sdk && relayRun) {
          sendMessage(ws, createNormalizedMessage({
            kind: 'status', sessionId: capturedSessionId, provider: 'codex', canInterrupt: true,
            text: 'استُخدم App Server لهذه الرسالة لربط أدوات نسّاج بأمان. بقي إعداد SDK محفوظًا. / This turn used App Server for secure tool access. Your SDK setting is unchanged.',
          }));
        }
        recordCodexRedaction(requesterUserId, capturedSessionId, !sdk && !redactionFailed && Boolean(redaction?.trust));
        if ((sdk || redactionFailed) && process.platform !== 'win32' && await modelRedactionSwitchOn()) {
          sendMessage(ws, createNormalizedMessage({
            kind: 'notice', noticeCode: REDACTION_HOOK_DRIFT_NOTICE_CODE, noticeLevel: 'warning',
            noticeReason: sdk ? 'codex_transport' : 'unprotected', sessionId: capturedSessionId, provider: 'codex',
            content: 'Tool output may reach Codex without secret redaction.',
          }));
        }
      }

      // B-2038: the native turn is bound now; tell the starter and every mirror they may steer it.
      if (event.type === 'turn.started') codexSteer?.announce();

      if (displayAttempts < 3 && capturedSessionId && requesterUserId && clientMsgIdField.clientMsgId
        && receiptPayloadHash && (event.type === 'turn.started' || ['item.started', 'item.completed', 'turn.failed', 'error'].includes(event.type))) {
        displayAttempts++;
        const bound = await bindCodexDisplayReceipt({
          sessionId: capturedSessionId, userId: requesterUserId, clientMsgId: clientMsgIdField.clientMsgId,
        }, receiptWindow, reservedNewReceiptSession === capturedSessionId, receiptPayloadHash,
        new Set(codexSteer?.sentHashes() ?? []), displayAttempts === 1);
        if (bound) displayAttempts = 3;
      }

      // Check if session was aborted
      if (abortController.signal.aborted) {
        turnAborted = true;
        break;
      }

      // Codex item events are the first provider-attested indication of model
      // work (reasoning/tool activity may precede prose).  Do not use
      // thread.started: it only says the transport created a thread.
      if (
        (event.type === 'item.started' || event.type === 'item.updated' || event.type === 'item.completed')
        && event.item
        && !turnStartedAt
      ) {
        turnStartedAt = new Date().toISOString();
      }
      if (event.type === 'item.completed' && event.item?.type === 'agent_message') sawCompletedReply = true;
      // Plan and subagent items also forward their start and updates so the
      // live percent moves before the turn ends (ADR-199 P4a); others do not.
      if ((event.type === 'item.started' || event.type === 'item.updated') && !isCodexProgressItem(event.item)) {
        continue;
      }

      // T-2260: one error frame says the account was refused: not each retry, nor the same failure again.
      if (event.type === 'error' && !localRun && isRefusedCodexRetry(event.message)) continue;
      if (accountRefused && (event.type === 'turn.failed' || event.type === 'error')) continue;

      if ((event.type === 'turn.failed' || event.type === 'error') && !terminalFailure) {
        terminalFailure = event.error || event.message || new Error('Turn failed');
        accountRefused = refusalOf(terminalFailure);
        const failure = classifyCodexFailure(
          terminalFailure,
          capturedSessionId || sessionId || null,
          command,
        );
        sendMessage(ws, createNormalizedMessage({
          kind: 'error',
          provider: 'codex',
          ...clientMsgIdField,
          sessionId: capturedSessionId || sessionId || null,
          ...failure,
          ...accountRefused,
        }));
        notifyRunFailed({
          userId: ws?.userId || null,
          provider: 'codex',
          sessionId: capturedSessionId || sessionId || null,
          sessionName: sessionSummary,
          error: terminalFailure
        });
        continue;
      }

      if (event.type === 'turn.completed') {
        naturalCompletion = event.hookStopped !== true;
        // B-726: Codex has already attested terminal success here, but its
        // process may disappear before the stream closes and before the single
        // normalized `complete` frame below is emitted. Latch only the verdict
        // (do not persist `done` early) so PID teardown cannot infer a false
        // silent-stop error during that gap.
        markRunVerdictSeen(capturedSessionId || sessionId || null);
        const turnBudget = extractCodexTokenBudget(event, resolvedModel, capturedSessionId || sessionId || null);
        if (turnBudget) {
          coordinatorTokenBudget = accumulateCodexCoordinatorUsage(
            coordinatorTokenBudget,
            turnBudget,
          );
          if (transferHandle) coordinatorTokenBudget = transferHandle.commitUsage(coordinatorTokenBudget);
          sendMessage(ws, createNormalizedMessage({
            kind: 'status',
            text: 'token_budget',
            tokenBudget: coordinatorTokenBudget,
            sessionId: capturedSessionId || sessionId || null,
            provider: 'codex',
          }));
        }
        // The single terminal `complete` is emitted after the stream closes.
        continue;
      }

      const transformed = transformCodexEvent(event, turnNonce);
      if (!stampCodexProgressPhase(progressPhases, event.type, event.item, transformed)) {
        continue;
      }
      // A labelled spawn from the rollout replaces the anonymous collab card (ADR-199 §20).
      if (subagentTail.hidesCollab(transformed)) {
        continue;
      }

      // Normalize the transformed event into NormalizedMessage(s) via adapter
      const normalizedMsgs = sessionsService.normalizeMessage('codex', transformed, capturedSessionId || sessionId || null);
      for (const msg of normalizedMsgs) {
        if (
          msg.kind === 'text'
          && msg.role === 'assistant'
          && typeof msg.content === 'string'
          && msg.content.trim()
        ) {
          sawFinalAssistant = true;
        }
        // Coordinator attribution (B-MU-UX-FIX-ASSISTANT-AUTHOR): tag assistant
        // output with the JWT-sourced spawner so viewers attribute it correctly.
        stampCoordinatorId(msg, ws?.userId);
        Object.assign(msg, clientMsgIdField, responseToMessageIdField);
        sendMessage(ws, msg);
      }

    }
    relayRun?.end();
    // Read the rollout's last appended spawns/settlements, then release the fd.
    await subagentTail.stop({ drain: !turnAborted && !terminalFailure });

    // A created session needs an explicit natural end. A stopped hook, an
    // exhausted iterator or an abort after the last item is not that proof.
    if (options[CREATION_GUARD] && !terminalFailure && (!naturalCompletion || turnAborted || abortController.signal.aborted)) {
      turnAborted ||= abortController.signal.aborted;
      if (!turnAborted) terminalFailure = new Error('Codex did not confirm completion');
      sendRefusedEnd();
      return;
    }
    // Send completion event
    if (!terminalFailure && !turnAborted) {
      const completedAt = new Date().toISOString();
      const completedSessionId = capturedSessionId || sessionId || null;
      let durableTiming = {};
      const codexUserProof = completedSessionId && !abortController.signal.aborted
        ? await resolveCodexUserProof(completedSessionId, receiptWindow,
          reservedNewReceiptSession === completedSessionId, receiptPayloadHash,
          new Set(codexSteer?.sentHashes() ?? [])) : null;
      // The durable ids come from the rollout, never from the live stream: the
      // live row is `codex-<turnNonce>-item_N` (B-1489) while Codex files the
      // answer under `msg_<hex>`, so
      // ownership is proven by the inode/offset-bound append window instead.
      if (turnStartedAt && sawFinalAssistant && completedSessionId) {
        const durableTurn = await resolveCompletedCodexTurn(completedSessionId, turnBaseline);
        if (durableTurn) {
          const timing = settleTurnTiming({
            sessionId: completedSessionId,
            assistantMessageId: durableTurn.assistantMessageId,
            startedAt: turnStartedAt,
            completedAt,
            turnId: durableTurn.turnId,
          });
          if (timing.responseTurnMetric) {
            // يظل رد البث الحيّ تحت `codex-<nonce>-item_N`، لكن الكلفة والتاريخ يستخدمان
            // `msg_<hex>` المتين من rollout. يحمل إطار الإكمال المفتاحين كي
            // تلصق الواجهة المعرف المتين بالرد الحي قبل مطابقة تذييل الكلفة.
            durableTiming = {
              ...responseToMessageIdField,
              transcriptMessageId: durableTurn.assistantMessageId,
              ...timing,
            };
          }
        }
      }
      // The SDK's turn.completed usage is aggregate consumption, not context
      // occupancy. Once the stream has ended and Codex has flushed the rollout,
      // re-read the newest persisted token_count through the authorized history
      // lease. The selector rejects pre-turn, cross-model and cross-session rows.
      if (completedSessionId && requesterUserId !== null && turnStartedAt && turnUsageBoundaryAt) {
        try {
          let refreshed = false;
          await sessionsService.withHistoryLeaseCallback(completedSessionId, requesterUserId, {
            limit: 1, offset: 0,
          }, abortController.signal, (history) => {
            const latest = selectCodexPostTurnUsage(history.tokenUsage, {
              sessionId: completedSessionId,
              modelId: resolvedModel,
              notBefore: turnUsageBoundaryAt,
            });
            if (!latest) return;
            const acquired = !transferHandle;
            transferHandle ??= historyTransferLedger.acquire('usage');
            try {
              coordinatorTokenBudget = transferHandle.commitUsage(latest);
              refreshed = true;
            } catch (error) {
              if (acquired) { transferHandle.release(); transferHandle = undefined; }
              throw error;
            }
          });
          if (refreshed) {
            sendMessage(ws, createNormalizedMessage({
              kind: 'status',
              text: 'token_budget',
              tokenBudget: coordinatorTokenBudget,
              sessionId: completedSessionId,
              provider: 'codex',
            }));
          }
        } catch (error) {
          console.warn('[Codex] post-turn context usage unavailable', {
            sessionId: completedSessionId,
            reason: error instanceof Error ? error.message : String(error),
          });
        }
      }
      // The turn could have been stopped during the asynchronous receipt reads.
      if (options[CREATION_GUARD] && abortController.signal.aborted) {
        turnAborted = true;
        sendRefusedEnd();
        return;
      }
      const completion = attachCodexCompletionProof(createNormalizedMessage({
        kind: 'complete',
        ...(options[CREATION_GUARD] ? { success: true, exitCode: 0 } : {}),
        actualSessionId: capturedSessionId || thread.id || sessionId || null,
        sessionId: capturedSessionId || sessionId || null,
        provider: 'codex',
        ...clientMsgIdField,
        ...durableTiming,
      }), codexUserProof);
      if (naturalCompletion && codexSteer?.run.hasDeferredAutoSteer()) {
        run.deferredCompletion = { frame: completion, steerTurnId: codexSteer.run.turnId };
      } else {
        sendMessage(ws, completion);
      }
      notifyRunStopped({
        userId: ws?.userId || null,
        provider: 'codex',
        sessionId: capturedSessionId || sessionId || null,
        sessionName: sessionSummary,
        stopReason: 'completed'
      });
    }
    if (accountRefused && !turnAborted) sendRefusedEnd();

  } catch (error) {
    permissionCaughtFailure = true;
    const wasAborted =
      abortController.signal.aborted ||
      error?.name === 'AbortError' ||
      String(error?.message || '').toLowerCase().includes('aborted');
    // ADR-206 §3.4: a stop (user or breaker) is a known terminal, not a failure. Only a proven
    // stop counts (our abort signal): a provider error whose text
    // says "aborted", or an AbortError we did not cause, must not run cleanup after a completed
    // reply and kill a server the user asked for (C1).
    if (abortController.signal.aborted) turnAborted = true;
    if (options[CREATION_GUARD] && wasAborted && !terminalFailure) sendRefusedEnd();

    const creatorOnly = sharing && (error?.message === 'CODEX_SHARED_TRANSPORT_UNAVAILABLE'
      || error?.message === 'CODEX_SHARED_LOCAL_UNAVAILABLE');
    if (!wasAborted && sharing && (creatorOnly || error?.code === 'shared_write_transcript_unavailable'
      || error?.message === 'CODEX_SHARED_RESUME_UNSAFE')) {
      sendMessage(ws, createNormalizedMessage({
        kind: 'complete', provider: 'codex', sessionId, exitCode: 1, success: false, notStarted: true,
        // B-2139: an account or record that cannot be used now is not "only its creator can continue".
        code: creatorOnly ? 'shared_writing_unsupported' : 'shared_write_transcript_unavailable', canFork: true, ...clientMsgIdField,
        error: 'The original Codex conversation cannot be resumed safely.',
      }));
    } else if (!wasAborted && accountRefused) {
      // The process ends with an error after the turn failed; its cause has been told.
      sendRefusedEnd();
    } else if (!wasAborted) {
      console.error('[Codex] Error:', error);

      // B-32: map spawn/runtime errors to structured codes.
      const installed = await providerAuthService.isProviderInstalled('codex');
      // Classify once and reuse: both the mapped code/content below and the
      // conversation_not_found metadata attached to the error message derive
      // from the same classification result.
      const classified = classifyCodexFailure(error, capturedSessionId || sessionId || null, command);
      let errorCode;
      let errorContent;
      if (isCodexMachineCliMissing(error)) {
        errorCode = 'cli_not_installed';
        errorContent = CODEX_MACHINE_CLI_MISSING_MESSAGE;
      } else if (isLinkModeRunRefusal(error?.code) || LOCAL_ENGINE_REFUSAL_CODES.has(error?.code)) {
        // B-1546/B-1547: refused before spawn; the message names no credential.
        // ADR-227 / T-2107: a local-engine refusal reads intact (no key, no address).
        errorCode = 'spawn_failed';
        errorContent = error.message;
      } else if (isCodexPolicyRefusal(error)) {
        // ADR-275 S6: refused before any process; the message says what the member can do.
        errorCode = error.code;
        errorContent = error.message;
      } else if (error?.code === CODEX_RUNTIME_INCOMPATIBLE) {
        errorCode = 'codex_runtime_incompatible';
        errorContent = error.message;
      } else if (error?.code === CODEX_APP_SERVER_SHUTDOWN) {
        // B-2038 I-9: the server stopped mid-turn and interrupted it; a stop, never a refusal.
        errorCode = CODEX_APP_SERVER_SHUTDOWN;
        errorContent = error.message;
      } else if (error?.code === CODEX_RUNTIME_CHANGED) {
        errorCode = 'codex_runtime_changed';
        errorContent = 'The Codex installation changed while starting. Please try again.';
      } else if (!installed) {
        errorCode = 'cli_not_installed';
        errorContent = 'Codex CLI is not configured. Please set up authentication first.';
      } else {
        const mapped = mapSpawnError(error);
        errorCode = classified.code === 'codex_turn_failed' ? mapped.code : classified.code;
        errorContent = classified.code === 'codex_turn_failed' ? mapped.fallbackMessage : classified.content;
        accountRefused = refusalOf(error);
      }

      sendMessage(ws, createNormalizedMessage({
        kind: 'error',
        code: errorCode,
        content: errorContent,
        sessionId: capturedSessionId || sessionId || null,
        provider: 'codex',
        ...clientMsgIdField,
        ...(errorCode === 'conversation_not_found'
          ? { staleSessionId: classified.staleSessionId, command: classified.command }
          : {}),
        ...accountRefused,
      }));
      if (accountRefused) sendRefusedEnd();
      if (!terminalFailure) {
        notifyRunFailed({
          userId: ws?.userId || null,
          provider: 'codex',
          sessionId: capturedSessionId || sessionId || null,
          sessionName: sessionSummary,
          error
        });
      }
    }

  } finally {
    relayRun?.end();
    runPolicy?.end();
    breakerTurn?.unregister();
    // ADR-206 §6 order: stop and drain the tail → cleanup → settle → presence.
    // ADR-199 P4b: the rollout fd never outlives the run (idempotent after the drain above).
    try { await subagentTail.stop(); } catch (tailError) {
      console.warn('[Codex] rollout tail stop failed', { reason: tailError?.message || String(tailError) });
    }
    const leaseTag = helpersLeaseTag;
    helpersLeaseTag = null;
    const cleanup = await endCodexTurnProcesses(ws, {
      tag: processRunTag,
      launchMs,
      leaseTag,
      effectAttempted: permissionEffectAttempted,
      succeeded: iteratorDone && !turnAborted && !terminalFailure && !permissionCaughtFailure,
      aborted: turnAborted || abortController.signal.aborted,
      abortReason: abortController.signal.reason,
      errored: permissionCaughtFailure || Boolean(terminalFailure),
      completedReply: sawCompletedReply,
      breach: breakerTurn?.breach() ?? null,
      fields: { sessionId: capturedSessionId || sessionId || null, ...clientMsgIdField },
    });
    if (permissionExecution && permissionConsumed) {
      const permissionOutcome = permissionStarted
        ? mapCodexStartedOutcome({
          aborted: turnAborted,
          failed: permissionCaughtFailure || Boolean(terminalFailure),
          cleanup,
        })
        : (permissionEffectAttempted ? 'reconciled_unknown' : 'spawn_failed');
      try {
        permissionExecution.settle(permissionOutcome);
      } catch (permissionError) {
        // Process truth wins; the durable unfinished decision is reconciled on
        // the next readiness pass rather than rewriting the provider outcome.
        console.error('[Codex] permission terminal reconciliation required', {
          code: permissionError?.code || permissionError?.message || 'PERMISSION_SETTLE_FAILED',
        });
      }
    }
    // B-395: clear the badge on EVERY exit path (success, turn.failed, thrown
    // spawn error, abort) — this finally is the only one all of them share.
    runPresence.end();
    if (imagesTempDir) {
      await fs.rm(imagesTempDir, { recursive: true, force: true }).catch((error) => {
        console.warn('[Codex] Failed to clean temporary images:', error?.message || error);
      });
    }
    // B-2038: what is still in flight settles (never re-sent); the session takes no more steers.
    if (codexSteer) codexSteer.close(turnAborted ? 'turn_aborted' : 'input_closed');
    else unbindCodexSteerSession(capturedSessionId, null);
    codexRuns.end(run);
  }
  } finally {
    // ADR-206 S2: a throw between the helpers decision and the turn body never ran the
    // finish above. runStreamed was never entered, so the lease is released at once.
    if (helpersLeaseTag) {
      finishCodexHelpersLease(helpersLeaseTag, { started: false, succeeded: false, cleanup: null, notBeforeMs: null });
      helpersLeaseTag = null;
    }
    // Async generator completion/return owns SDK input until teardown actually settles.
    let teardownConfirmed = !transferEffectEntered || iteratorDone;
    if (!iteratorDone && streamIterator && typeof streamIterator.return === 'function') {
      let cleanupTimer;
      try {
        // A timed-out return remains alive and charged; this timeout never grants release.
        teardownConfirmed = await Promise.race([
          Promise.resolve(streamIterator.return()).then(result => result.done === true),
          ...(transferHandle ? [new Promise(resolve => { cleanupTimer = setTimeout(() => resolve(false), HISTORY_LIMITS.executionMs); })] : []),
        ]);
      } catch { teardownConfirmed = false; }
      finally { if (cleanupTimer) clearTimeout(cleanupTimer); }
    }
    if (!teardownConfirmed) transferHandle?.markStuck();
    branchContext = null; coordinatorTokenBudget = null; preparedInput = undefined; command = undefined;
    streamedTurn = undefined; streamIterator = undefined; thread = undefined; codex = undefined;
    transferHandle?.release(); transferHandle = undefined;
    if (reservedNewReceiptSession) activeCodexTurnLocks.delete(reservedNewReceiptSession);
    sharedBridge?.cleanup();
  }
}

/**
 * ADR-206 S3: registers a live turn with the memory breaker. The breaker aborts through the
 * turn's own abortController. A registration failure leaves the turn running unprotected.
 */
function registerCodexBreakerTurn(tag, launchMs, helpers, abortController) {
  try {
    return codexTurnProcessRuntime.breaker.register({
      tag,
      launchMs,
      helpers,
      isAborted: () => abortController.signal.aborted,
      abort: (reason) => abortController.abort(reason),
    });
  } catch (error) {
    console.warn('[Codex] memory breaker registration failed', { reason: error?.message || String(error) });
    return null;
  }
}

/**
 * ADR-206 §6 then §3.3, at the end of every Codex SDK turn, in order: cleanup (user stop,
 * breaker, or an error before the first completed reply only) → the user notice → release of
 * the helpers lease with the cleanup result as proof (`started` = runStreamed was entered).
 * Returns the cleanup result, or null when none ran, for the permission outcome. Never throws.
 */
async function endCodexTurnProcesses(ws, turn) {
  const cleanupReason = decideCodexTurnCleanup({
    effectAttempted: turn.effectAttempted,
    succeeded: turn.succeeded,
    aborted: turn.aborted,
    abortReason: turn.abortReason,
    errored: turn.errored,
    completedReply: turn.completedReply,
  });
  const cleanup = cleanupReason
    ? await runCodexTurnCleanup(cleanupReason, turn.tag, turn.launchMs ?? codexTurnLaunchMs()) : null;
  if (cleanup) reportCodexTurnCleanup(ws, cleanupReason, cleanup, turn.breach, turn.fields);
  if (turn.leaseTag) {
    finishCodexHelpersLease(turn.leaseTag, {
      started: turn.effectAttempted, succeeded: turn.succeeded, cleanup, notBeforeMs: turn.launchMs,
    });
  }
  return cleanup;
}

/** ADR-206 §3.2: the lease's growth baseline at the first stream event. Never throws. */
function markCodexLeaseFirstEvent(tag, launchMs) {
  try {
    codexHelpersLeaseRuntime.leases.firstStreamEvent(tag, launchMs ?? 0);
  } catch (error) {
    console.warn('[Codex] helpers lease baseline failed', { reason: error?.message || String(error) });
  }
}

/**
 * ADR-206 §3.3: ends the turn's helpers lease (process_exit on success, process_dead on a
 * proven-absent tag); anything unproven stays for the reclaimer. Never throws.
 */
function finishCodexHelpersLease(tag, end) {
  try {
    return codexHelpersLeaseRuntime.leases.finish(tag, end);
  } catch (error) {
    console.warn('[Codex] helpers lease finish failed', { reason: error?.message || String(error) });
    return 'retained';
  }
}

/** ADR-206 §3.4: true once the codex exec pid carries oom_score_adj 1000. */
function protectCodexExecChild(tag) {
  try { return codexTurnProcessRuntime.protectExecChild(tag) === true; } catch { return false; }
}

/** ADR-206 §6: never throws; a failed cleanup is `uncertain`, never `absent`. */
async function runCodexTurnCleanup(reason, tag, launchMs) {
  let result;
  try {
    result = await codexTurnProcessRuntime.cleanup({ tag, launchMs });
  } catch {
    result = { outcome: 'uncertain', stopped: [] };
  }
  console.log('[Codex] turn cleanup', {
    reason, outcome: result.outcome, stopped: result.stopped.length,
    ...(result.finalScans ? { finalScans: result.finalScans } : {}),
  });
  return result;
}

/**
 * User stop and breaker show the user which processes were stopped (§6). The notice arrives
 * after the abort route has already sent the turn's `complete`, so it is never a `status`
 * frame (its text re-arms the chat spinner). B-1624: a user stop is the user's own choice,
 * so it is a neutral `notice` (no error colour or sound, no failed-send card); the breaker
 * stays an `error`.
 */
function reportCodexTurnCleanup(ws, reason, cleanup, breach, fields) {
  if (reason === 'error' || (reason === 'user_abort' && cleanup.stopped.length === 0)) return;
  sendMessage(ws, createNormalizedMessage({
    kind: reason === 'breaker' ? 'error' : 'notice',
    code: reason === 'breaker' ? 'codex_resource_breach' : 'codex_processes_stopped',
    content: codexStoppedProcessesNotice(reason, cleanup, breach),
    provider: 'codex',
    ...fields,
  }));
}

/**
 * Stops a Codex turn, one still being prepared included. An empty id stops a new chat of the tab
 * `rawWs`: the message `expectedTurnKey` started, or without a key the newest.
 * @param {string} sessionId
 * @param {unknown} [rawWs]
 * @param {string|null} [expectedTurnKey] another turn is left alone and answered with `staleTarget`
 * @returns {boolean | { aborted: false, staleTarget: true }} whether a turn was stopped
 */
export function abortCodexSession(sessionId, rawWs = null, expectedTurnKey = null) {
  return codexRuns.abort(sessionId, rawWs, expectedTurnKey);
}

/**
 * Check if a session is active
 * @param {string} sessionId - Session ID to check
 * @returns {boolean} - Whether session is active
 */
export function isCodexSessionActive(sessionId) {
  return codexRuns.active().some(({ id }) => id === sessionId);
}

/**
 * Get all active sessions
 * @returns {Array} - Array of active session info
 */
export function getActiveCodexSessions() {
  return codexRuns.active();
}

/** Live Codex turns, new chats without a session id yet included (drain). */
export function countCodexRuns() {
  return codexRuns.count();
}

/**
 * Helper to send message via WebSocket or writer
 * @param {WebSocket|object} ws - WebSocket or response writer
 * @param {object} data - Data to send
 */
function sendMessage(ws, data) {
  try {
    if (ws.isSSEStreamWriter || ws.isWebSocketWriter) {
      // Writer handles stringification (SSEStreamWriter or WebSocketWriter)
      ws.send(data);
    } else if (typeof ws.send === 'function') {
      // Raw WebSocket - stringify here
      ws.send(JSON.stringify(data));
    }
  } catch (error) {
    console.error('[Codex] Error sending message:', error);
  }
}

// Drop stopped turns that never unwound.
setInterval(() => codexRuns.dropStale(30 * 60 * 1000), 5 * 60 * 1000);
