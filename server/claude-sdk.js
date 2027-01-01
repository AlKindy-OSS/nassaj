import { runLocalUpdateBackground } from './services/update-writer-lease.js';
/**
 * Claude SDK Integration
 *
 * This module provides SDK-based integration with Claude using the @anthropic-ai/claude-agent-sdk.
 * It mirrors the interface of claude-cli.js but uses the SDK internally for better performance
 * and maintainability.
 *
 * Key features:
 * - Direct SDK integration without child processes
 * - Session management with abort capability
 * - Options mapping between CLI and SDK formats
 * - WebSocket message streaming
 */

import crypto from 'crypto';
import { promises as fs, realpathSync } from 'fs';
import path from 'path';
import os from 'os';

import { query } from '@anthropic-ai/claude-agent-sdk';

// T-1315 (الموجة الثانية): نصّ التوجيه لم يعد محبوساً هنا — صار في shared/ ليقرأه
// كل مُشعِل مزوّد. القيم منقولة حرفياً فجولة Claude مطابقة لما كانت عليه.
import { getRuntimeInstructions } from './services/runtime-instructions.js';
import { engineProviderLabel } from '../shared/engineProviders.js';

import { sendExecutionLimits } from './services/execution-limits.js';
import { claudeDelegationProfile, prepareClaudeReviewedDelegation } from './services/claude-delegation-admission.js';
import { evaluatePublicPageWrite } from './services/public-page-agent-guidance.js';
import { claudeSpawnEnvFor } from './services/isolation/claude-spawn-env.js';
import { carriedCredentialHandle, resolveCredentialChoice, turnCredentialHandle } from './services/isolation/credential-choice.js';
import { pinTurnCredential } from './services/isolation/session-credential-pin.js';
import {
  CREDENTIAL_REJECTED, claudeRefusalWords, credentialRejectedError, isRefusedKeyRetry, providerRefusal,
} from './services/isolation/credential-rejection.js';
import { REDACTION_HOOK_DRIFT_NOTICE_CODE, REDACTION_HOOK_DRIFT_NOTICE_TEXT } from './services/model-redaction/claude-hook-drift.js';
import { isClaudeRedactionRefusal, prepareClaudeRedaction } from './services/model-redaction/claude-redaction-gate.js';
import { isSameUser, restoreMaskedUpdatedInput } from './services/display-secret-mask.js';
import { claudeTextPayloadHash, createClaudeReceiptPrompt, isTrustedClaudeActivity } from './modules/providers/list/claude/claude-receipt-identity.js';
import {
  createClaudeProgressFold, claudeNotifiedTasks, claudeSettlements,
} from './modules/providers/list/claude/claude-progress-fold.js';
import { CLAUDE_TERMINAL_TASK_STATUSES } from './modules/providers/list/claude/claude-task-events.js';
import { resolveSettingsDefaultMode } from './services/isolation/claude-settings-default-mode.js';
import { resolveClaudeRequestedPermissionMode } from './services/isolation/claude-permission-mode.js';
import { createScheduledWakeupTracker, SCHEDULED_WAKEUP_NOTICE_CODE, SCHEDULED_WAKEUP_NOTICE_TEXT }
  from './modules/providers/list/claude/claude-scheduled-wakeup.js';
import { createWakeupHoldBudget, peakUsagePercent, planWakeupHold, readWakeupHoldConfig,
  WAKEUP_HOLD_CLOSE_REASONS, WAKEUP_HOLD_CLOSED_NOTICE_CODE, WAKEUP_HOLD_QUOTA_LIMIT_PERCENT }
  from './modules/providers/list/claude/claude-wakeup-hold-policy.js';
import { claudeUsageService } from './modules/providers/services/claude-usage.service.js';
import { createSeededLiveFold } from './modules/providers/list/claude/claude-progress-seed.js';
import { createClaudeStreamNotices } from './modules/providers/list/claude/claude-stream-notices.js';
import { DRAIN_PROVEN_IDLE_REASON, trackControlCallbacks }
  from './modules/providers/list/claude/claude-drain-hold-proof.js';
import { createBaselineGate, createRunDrainHold, resetDrainHoldProofForTests, setDrainHoldProofPortsForTests,
  startBackgroundHoldProofForDrain } from './modules/providers/list/claude/claude-drain-hold-registry.js';
import { createLaunchReservations, createRunActivity, describeRunOccupancy, isForeignRunSender,
  readLaunchReservationMaxMs, readRunStuckAfterMs } from './modules/providers/list/claude/claude-run-occupancy.js';
import { claudeParticipantContext } from './modules/providers/list/claude/claude-participant-context.js';
import { auditSharedTurn, boundNonStarterDecision, decideTurnStop, hashDecisionText, isExternalIdentityTool,
  isSessionOwnerNow, isSharedTurnWriter, isStarterOnlyTool, memberDisplayName, sharedUserTurnFrame,
  shouldAnnounceUserTurn } from './modules/providers/list/claude/claude-shared-turn-authority.js';
import { isSharedSessionWritingEnabled } from './modules/providers/list/claude/shared-session-writing-flag.js';
import { createClaudeLaunchTranscriptRecorder } from './modules/providers/list/claude/claude-launch-transcript.js';
import { checkClaudeResumeBridgeAfterTurn, ensureClaudeResumeReachable, recordedClaudeTranscriptPath } from './modules/providers/list/claude/claude-resume-bridge.js';
import { readAgentMeta } from './modules/providers/list/claude/agent-transcript.reader.js';
import {
  isTranscriptHandle,
  openRecordedTranscript,
  openSessionArtifactDir,
} from './modules/providers/shared/session-transcript-reader.js';
import {
  confirmWithRetry,
  createSteerRun,
  createTranscriptScanner,
  isSteeringAllowedFor,
  registerMidTurnInjection,
  steerTranscriptOpener,
} from './modules/session-steer/index.js';
import { claudeCacheSnapshot, claudeCacheTtlMinutes, claudeCompactBoundarySnapshot, claudeLiveContextSnapshot, readClaudeContextSnapshot } from './modules/providers/list/claude/claude-token-usage.js';
import { messageCoordinationDb, providerRunFailuresDb, auditLogDb, messageAuthorsDb, participantsDb, sessionsDb  } from './modules/database/index.js';
import { createStartedTurnAcceptor } from './modules/database/repositories/started-turn.db.js';
import {
  classifyEngineFailure,
  engineFailureMessage,
} from './modules/providers/services/engine-quota-failure.js';
import { CLAUDE_FALLBACK_MODELS } from './modules/providers/list/claude/claude-models.provider.js';
import { recordBrokenModel } from './modules/providers/list/claude/claude-broken-models.store.js';
import { providerModelsService } from './modules/providers/services/provider-models.service.js';
import { contextGuard, resolveClaudeCompactionModel } from './modules/context-guard/index.js';
import { resolveHarnessBinary } from './shared/harness-binaries.js';
import {
  createNotificationEvent,
  notifyRunFailed,
  notifyRunStopped,
  notifyUserIfEnabled
} from './services/notification-orchestrator.js';
import { sessionsService } from './modules/providers/services/sessions.service.js';
import { isModelActivity, settleTurnTiming } from './modules/providers/services/turn-timing.service.js';
import { providerAuthService } from './modules/providers/services/provider-auth.service.js';
import { createNormalizedMessage, stampCoordinatorId, stampHumanUserId } from './shared/utils.js';
import { checkCwdExists, buildCwdMissingPayload } from './shared/cwd-check.js';
import { buildChatImageNote, saveChatImages } from './services/chat-image-store.js';
import { mapSpawnError } from './shared/spawn-error.js';
import { resolveProviderEnv } from './services/isolation/resolve-provider-env.js';
import { assertModelRunActor } from './services/isolation/credential-actor.js';
import { reconcileClaudeSkillsForEnv } from './services/isolation/claude-skills-link.js';
import {
  admissionRefusal,
  admissionRefusalMessage,
  assertHarnessNotUpdating,
  beginHarnessLaunch,
  refuseSpawnIfHarnessUpdating,
} from './modules/providers/harness-update/spawn-admission.js';
import { assertAnthropicBaseUrlAllowed } from './services/isolation/anthropic-base-url-guard.js';
import { assertClaudeSpawnEnvAllowed } from './services/isolation/claude-spawn-env-guard.js';
import { CAGE_DATABASE_REFUSED } from './services/isolation/provider-cage-refusal.js';
import { windowsClaudeRun } from './platform/windows-claude-process.js';
import { buildCagedSdkSpawn } from './services/isolation/provider-cage-wiring.js';
import {
  OFFICIAL_ENGINE,
  PIN_SOURCE,
  pickEngineModel,
} from './services/isolation/engine-pin.js';
import { isLocalModelId, publicEngineValue } from './services/isolation/local-engine-pin.js';
import { recordLocalEnginePinOrThrow } from './services/isolation/local-engine-pin-writer.js';
import { resolveClaudeRunProfileOrThrow } from './services/isolation/resolve-claude-run-profile.js';
import { registerWarmCredentialProcess } from './services/isolation/warm-credential-processes.js';
import { GRANT_RESUME_PROMPT, applyGrantRelaunch, isGrantAuthRejection } from './services/isolation/claude-grant-relaunch.js';
import { isLinkModeRunRefusal } from './modules/providers/services/harness-link-mode.service.js';
import { runAuthorizedProviderCatalog } from './modules/execution-permissions/runtime-catalog.js';
import { readRuntimeProcessIdentity } from './modules/execution-permissions/adapter.js';
import { findDirectChildByProcessTag, permissionProcessTag } from './modules/execution-permissions/process-tag-identity.js';
import { buildVendorDelegateMcp } from './modules/providers/shared/vendor/vendor-delegate-mcp.js';
// ADR-254 (T-2209): the per-spawn `nassaj-sessions` tool (stop/close/reopen other sessions).
import {
  buildSessionControlMcp, claudeCreationGate, CREATION_GUARD, createSessionControlOriginGuard, SESSION_CONTROL_SERVER_NAME, SESSION_CONTROL_TOOL,
  SESSION_CONTROL_TURN,
} from './modules/session-control/index.js';
// T-822 (§ج-4): the per-conversation chat-turn lock. BOTH imports are
// side-effect-free (pure function/flag modules — no top-level I/O/timers). The
// lock is engaged ONLY when isChatTurnLockEnabled() (master + the dedicated
// WORKFLOW_SUPERVISOR_CHAT_LOCK sub-flag) is true AND this is a resume; otherwise
// the seam below is a synchronous no-op (byte-identical critical path).
import { isChatTurnLockEnabled } from './modules/workflow-supervisor/config.js';
import { acquireChatTurnLockForLiveTurn } from './modules/workflow-supervisor/chat-turn-lock.js';
import { buildAttachmentFilesNote, openAttachmentInbox, resolveInOpenInbox } from './utils/attachment-inbox.js';
import { buildGitAuthorEnv } from './utils/gitIdentity.js';
import { repairResumeTranscript } from './services/transcript-block-repair.js';
import { collapseNpxLaunchers } from './services/mcp-npx-direct.js';
import { mcpConfigDir, splitSdkMcpServers, writeMcpConfigFile } from './services/mcp-config-file.js';
// T-937 (ADR-064 baseline): neutral, disk-derived ground-truth injected into the
// coordinator session at delegation time to counter replay self-execution. Every
// entry point is fail-safe (never throws / never blocks) — see the module header.
import {
  isCoordinatorInjectionEnabled,
  buildGroundTruthContext,
} from './services/coordinator-ground-truth.js';
// T-938 (ADR-064 baseline ④): phrasing-resistant marker-lock layered on ① to catch
// RE-PHRASED replays of an already-dispatched delegation. WARN-ONLY (soak) and
// absolutely fail-safe — see the module header. Merged into ①'s additionalContext.
import { evaluateMarkerLock } from './services/coordinator-marker-lock.js';
// T-939 (ADR-064 baseline ②): SessionStart-time ground-truth injection. Closes the
// compaction door ① misses — a compaction that never routes through a delegation.
// PreCompact cannot inject; SessionStart (source: compact/resume/startup) can via
// additionalContext. Absolutely fail-safe — see the module header.
import { buildSessionStartContext } from './services/coordinator-session-start.js';
import {
  PROCESS_TAG_ENV_VAR,
  registerSessionProcess,
  unregisterSessionProcess
} from './services/session-process-monitor.js';
import { SessionRegistry } from './session-registry.js';
import { applyAssistantImageDir } from './services/assistant-image-dir.js';
import { applyDesignSkill } from './services/design-skill.js';
import { probeWorkflowLiveness, resolveWorkflowPid } from './services/workflow-liveness.js';
// ADR-042 (B-80c) ghost-detach: read-only listener-detection seam. Imported one
// way only (writer service NEVER imports claude-sdk — verified, no circularity).
import { addSessionMirror, countLiveMirrors } from './modules/websocket/services/websocket-writer.service.js';
import { APPROVAL_LISTENER_LOSS_GRACE_MS, watchListenerLoss } from './services/permission-parity/approval-listener-watch.js';
import { claudeRunExited, hasSessionAgent, observeClaudeRunEvent } from './modules/providers/services/session-agents/session-agents.service.js';
// ADR-219 S1 (T-2072): the cross-session relay — spawn-time mode, in-process hook, delivery turns.
import {
  buildPeerRelayHookMatcher, createPeerHookDependencies, createPeerRunState, escapePeerWrapperTags,
  markPeerRunEnded, observePeerRunMessage, readActiveMemberCount, readPeerDeliveryTurn, recordPeerPromptDecision, recordSessionMode,
  relayModeNow, relaySdkSettings, relayServerForNativeRun,
  settlePeerRunMode,
  holdPeerRowsAfterSpendLimit, peerSpendLimitNotice, relaySdkSpawnOptions, stopTurn,
} from './modules/peer-relay/index.js';

// ADR-041 (B-80): per-session read-only replay registry for claude, isolated in
// its OWN SessionRegistry instance gated behind SESSION_REGISTRY_claude. When the
// flag is OFF every call here is a cheap no-op and the live stream path is
// byte-for-byte the pre-slice behaviour (coexistence contract). This is a SECOND
// instance of the same engine agy uses — session-registry.js itself is reused
// unchanged. Exported so the websocket layer (check-session-status / attach)
// reads the SAME instance: one source of truth for both the replay buffer and
// the active flag. It NEVER swaps the active writer and NEVER aborts the run —
// it only re-emits buffered payloads (seq > lastSeq) to a reconnecting socket,
// honouring the ADR-021 `if(!isActive)` no-swap veto.
const claudeSessionRegistry = new SessionRegistry('SESSION_REGISTRY_claude', { capacity: 500 });

// B-N-DROP (mirrors agy-cli.js): how long a session's replay buffer is retained
// AFTER the run reaches a terminal state (complete/error) before it is dropped —
// the post-close replay window. A socket that reconnects within this grace
// period can still receive the final payloads via differential attach. After it
// elapses the entry is dropped so the registry never grows unbounded across
// uptime. The timer is cancelled if the same key is reopened/reused first.
const CLAUDE_BUFFER_RETENTION_MS = 120000;

// Pending post-close drop timers keyed by sessionId, so a reopen/reuse of the key
// (resume) can cancel the scheduled drop and keep the buffer alive for the run.
const claudePendingDropTimers = new Map();

// Cancel any scheduled post-close drop for `key`. Called whenever the key is
// reopened or reused before its retention window elapses.
function cancelClaudePendingDrop(key) {
  if (!key) return;
  const timer = claudePendingDropTimers.get(key);
  if (timer) {
    clearTimeout(timer);
    claudePendingDropTimers.delete(key);
  }
}

// B-N-DROP: schedule a deferred drop of `key` after CLAUDE_BUFFER_RETENTION_MS.
// Replaces any previously scheduled drop for the same key. `.unref()` so a
// pending drop never holds the event loop open at shutdown.
function scheduleClaudeBufferDrop(key) {
  if (!key) return;
  cancelClaudePendingDrop(key);
  const timer = setTimeout(() => {
    claudePendingDropTimers.delete(key);
    claudeSessionRegistry.drop(key);
  }, CLAUDE_BUFFER_RETENTION_MS);
  timer.unref?.();
  claudePendingDropTimers.set(key, timer);
}

/**
 * B-515 — يُخزَّن **ثم** يُرسَل، ولا يُرهَن الإرسال بالتخزين.
 *
 * كانت حمولات الفشل والإذن (`error` و`permission_request`
 * و`permission_cancelled`) تتجاوز المخزن الحلقي بـ`ws.send` مباشر «كي لا يُرهَن
 * الفشل بالسجل». والمبرَّر صحيح، لكن التنفيذ جعل الحمولة **غير قابلة
 * للاسترجاع**: مقبس يموت قبل التسليم (حادثة 2026-08-06: ‏`code=1006`
 * و`hadActiveStreamAtClose=true`) يُضيع الخطأ نهائياً — لا إعادة البثّ
 * التفاضلية تعيده لأنه لم يُخزَّن قط، ولا دمج الذيل عبر REST يجده لأن الأخطاء
 * ليست صفوفاً في سجلّ المحادثة.
 *
 * فالمبرَّر الأصلي محفوظ هنا بالترتيب لا بالحذف: التخزين داخل `try/catch`
 * وشرطُه معرّفُ جلسة، والإرسال بعده **بلا شرط**. فشل التخزين يخسر إعادة البثّ
 * وحدها، ولا يخسر معها وصول الخطأ إلى صاحبه.
 *
 * والحمولة تُرسَل مرّة واحدة على المقبس الحيّ: هذه الدالة تحلّ محلّ `ws.send`
 * ولا تُضاف إليه.
 *
 * @param {Object} ws - الكاتب (WebSocketWriter أو بديل اختباري).
 * @param {string|null} sessionKey - مفتاح المخزن؛ `null` ⇒ إرسالٌ بلا تخزين
 *   (نافذة ما قبل التقاط معرّف الجلسة، وهي النافذة نفسها التي يتركها
 *   `sendAndBuffer` بلا تخزين).
 * @param {Object} payload - حمولة `createNormalizedMessage`.
 */
function bufferThenSend(ws, sessionKey, payload) {
  try {
    // T-1854 (qa M2): nothing a revoked run fence drops may enter the replay ring.
    const seq = sessionKey && ws?.runFenceRevoked !== true
      ? claudeSessionRegistry.record(sessionKey, payload)
      : null;
    if (seq !== null && seq !== undefined) {
      payload.sequence = seq;
    }
  } catch (bufferError) {
    console.warn(
      '[ADR-041] failed to buffer a payload for replay; delivering it anyway:',
      bufferError?.message || bufferError
    );
  }
  ws.send(payload);
}

/**
 * T-2113: sends the stream-notice frames of one SDK message. Broadcast frames go
 * through the replay buffer like any chat row. Owner-only frames (an ending
 * sign-in belongs to the run owner's own Claude login; a hook failure's server
 * detail) go to the owner's socket alone, unbuffered and never mirrored. A writer
 * without that channel, or whose socket is not the run owner's, drops them.
 */
function sendStreamNotices(ws, frames, sendAndBuffer) {
  for (const frame of frames.broadcast) sendAndBuffer(frame);
  if (frames.ownerOnly.length === 0 || typeof ws?.sendViewerFrames !== 'function') return;
  if (!isSameUser(ws.ws?.userId, ws.userId)) return;
  for (const frame of frames.ownerOnly) {
    if (ws.userId !== null && ws.userId !== undefined) frame.audienceUserId = ws.userId;
    ws.sendViewerFrames(frame, frame, null);
  }
}

const activeSessions = new Map();
const pendingToolApprovals = new Map();

// B-1696: a task id taken from task_started names a file (`agent-<id>.jsonl`).
const SIDECAR_AGENT_ID = /^[A-Za-z0-9_-]{1,64}$/u;

function createClaudeAgentSidecarPoller(dependencies = {}) {
  const agents = new Map();
  const pending = new Map();
  const settled = new Set();
  let artifactDir = null;
  let artifactTranscript = null;
  let latestSessionId = null;
  let nextAgentIndex = 0;
  let timer = null;
  let ticking = false;
  let activeTick = null;

  async function openArtifacts(sessionId) {
    const row = sessionsDb.getHistorySource(sessionId);
    if (!row || row.provider !== 'claude') return null;
    const transcript = await openRecordedTranscript(row, 'agents');
    if (!isTranscriptHandle(transcript)) return null;
    const artifacts = await openSessionArtifactDir(transcript, 'subagents');
    if ('dir' in artifacts) {
      await transcript.fd.close().catch(() => undefined);
      return artifacts;
    }
    artifactTranscript = transcript;
    return null;
  }

  async function readNewLines(agent) {
    const stat = await agent.file.handle.stat();
    if (stat.size <= agent.offset) return [];
    const length = Math.min(stat.size - agent.offset, 256 * 1024);
    const buffer = Buffer.alloc(length);
    const result = await agent.file.handle.read(buffer, 0, length, agent.offset);
    agent.offset += result.bytesRead;
    const text = agent.pending + buffer.subarray(0, result.bytesRead).toString('utf8');
    const lines = text.split('\n');
    agent.pending = lines.pop() || '';
    return lines.filter((line) => line.trim()).flatMap((line) => {
      try { return [JSON.parse(line)]; } catch { return []; }
    });
  }

  return {
    observe(raw, sessionId) {
      if (sessionId) latestSessionId = sessionId;
      for (const { toolUseId } of claudeSettlements(raw)) settled.add(toolUseId);
      // B-1696: a FOREGROUND agent returns its agentId only in the final tool result,
      // when it has already settled, so it was never tailed. Its task_started carries
      // the same id up front (the CLI's local_agent task id is the agent file's id).
      if (raw?.type === 'system' && raw.subtype === 'task_started' && raw.task_type === 'local_agent'
        && typeof raw.task_id === 'string' && SIDECAR_AGENT_ID.test(raw.task_id)
        && typeof raw.tool_use_id === 'string' && raw.tool_use_id
        && !agents.has(raw.task_id) && pending.size < 100) {
        pending.set(raw.task_id, raw.tool_use_id);
      }
      const blocks = Array.isArray(raw?.message?.content) ? raw.message.content : [];
      for (const block of blocks) {
        const result = block?.toolUseResult ?? block?.tool_use_result
          ?? raw?.toolUseResult ?? raw?.tool_use_result;
        const agentId = result?.agentId ?? block?.agentId;
        const toolId = block?.tool_use_id ?? block?.id ?? raw?.tool_use_id;
        if (typeof agentId === 'string' && typeof toolId === 'string' && pending.size < 100) {
          pending.set(agentId, toolId);
        }
      }
    },
    start(progressFoldReady, emit, ws, clientMsgIdField, responseToMessageIdField) {
      if (timer) return;
      timer = setInterval(async () => {
        if (ticking || !latestSessionId) return;
        ticking = true;
        activeTick = (async () => {
          try {
            const progressFold = await progressFoldReady;
            const updates = await this.poll(null, latestSessionId, progressFold);
            for (const update of updates) {
              stampCoordinatorId(update, ws?.userId);
              Object.assign(update, clientMsgIdField, responseToMessageIdField);
              emit(update);
            }
          } catch {
            // An optional sidecar read must never stop the SDK stream.
          } finally {
            ticking = false;
            activeTick = null;
          }
        })();
        await activeTick;
      }, 500);
      timer.unref?.();
    },
    async poll(_raw, sessionId, progressFold) {
      if (!sessionId) return [];
      if (!artifactDir) {
      artifactDir = artifactTranscript
        ? await openSessionArtifactDir(artifactTranscript, 'subagents').then((result) =>
          'dir' in result ? result : null)
        : await (dependencies.openArtifacts ?? openArtifacts)(sessionId);
        if (artifactDir && artifactTranscript) {
          await artifactTranscript.fd.close().catch(() => undefined);
          artifactTranscript = null;
        }
      }
      if (!artifactDir) return [];

      for (const [agentId, toolId] of pending) {
        // B-1696: task_started and the tool result can both name an agent already tailed.
        if (agents.has(agentId)) { pending.delete(agentId); continue; }
        let meta;
        let file;
        try {
          meta = await (dependencies.readAgentMeta ?? readAgentMeta)(artifactDir, agentId);
          if (meta.toolUseId !== toolId) { pending.delete(agentId); continue; }
          file = await artifactDir.openFile(`agent-${agentId}.jsonl`);
          if (!('handle' in file)) { pending.delete(agentId); continue; }
        } catch {
          pending.delete(agentId);
          continue;
        }
        agents.set(agentId, { file, offset: 0, pending: '', parentId: toolId, tools: new Map() });
        pending.delete(agentId);
      }

      const updates = [];
      const tickStarted = Date.now();
      const agentEntries = [...agents.entries()];
      if (agentEntries.length) {
        const startIndex = nextAgentIndex % agentEntries.length;
        agentEntries.push(...agentEntries.splice(0, startIndex));
        nextAgentIndex = (startIndex + 1) % agentEntries.length;
      }
      for (const [agentId, agent] of agentEntries) {
        if (settled.has(agent.parentId)) {
          await artifactDir.closeFile(agent.file);
          agents.delete(agentId);
          continue;
        }
        if (Date.now() - tickStarted >= 50) break;
        for (const entry of await readNewLines(agent)) {
          const model = entry?.message?.model ?? entry?.model;
          const effort = entry?.message?.effort ?? entry?.message?.reasoning_effort
            ?? entry?.effort ?? entry?.reasoning_effort;
          const content = Array.isArray(entry?.message?.content) ? entry.message.content : [];
          let lastTool = null;
          for (const part of content) {
            if (part?.type === 'tool_use' && typeof part.name === 'string') {
              agent.tools.set(part.id, { name: part.name, status: 'running' });
              lastTool = { ...agent.tools.get(part.id), id: part.id };
            } else if (part?.type === 'tool_result') {
              const tool = agent.tools.get(part.tool_use_id);
              if (tool) {
                tool.status = part.is_error ? 'failed' : 'completed';
                lastTool = { ...tool, id: part.tool_use_id };
              }
            }
          }
          const progress = {
            type: 'system', subtype: 'task_progress', tool_use_id: agent.parentId,
            session_id: latestSessionId,
            ...(lastTool ? { last_tool_name: lastTool.name,
              tool_status: lastTool.status, tool_id: lastTool.id } : {}),
            ...(typeof model === 'string' ? { resolvedModel: model } : {}),
            ...(typeof effort === 'string' ? { effort } : {}),
          };
          const rows = [];
          const foldedRows = progressFold.observe(progress, rows);
          updates.push(...rows, ...foldedRows);
        }
      }
      return updates;
    },
    async close() {
      if (timer) clearInterval(timer);
      timer = null;
      await activeTick;
      for (const agent of agents.values()) await artifactDir?.closeFile(agent.file);
      await artifactTranscript?.fd.close().catch(() => undefined);
      await artifactDir?.close();
    },
  };
}

// T-1903: Claude is the first provider with the server-registered
// `midTurnInjection` capability. A run is steerable only while its entry is
// active AND it armed a steer controller at start. Starter
// consent is enforced at admission, per sender (self-steer skips it); an
// admitted steer never changes the run's tool permissions (ADR-250).
registerMidTurnInjection('claude', {
  findRun(sessionId) {
    const session = activeSessions.get(sessionId);
    return session && session.status === 'active' && session.steerRun ? session.steerRun : null;
  },
  hasUnarmedRun(sessionId) {
    const session = activeSessions.get(sessionId);
    return Boolean(session && session.status === 'active' && !session.steerRun);
  },
  payloadHash: (wrapped) => claudeTextPayloadHash(wrapped),
  // The native uuid lives in the receipt-identity column (B-1025); history proves it there.
  receiptIdentity: true,
});

/**
 * ADR-219 P2 live steer (T-2208): the live, steerable run of a session as the
 * relay dispatcher sees it — its relay state, its T-1903 steer controller and a
 * stop of exactly this run (the USD watch). Null when no armed run is active.
 * The relay decides admission (peer-steer.ts); nothing here admits anything.
 */
function findClaudePeerSteerTarget(sessionId) {
  const session = activeSessions.get(sessionId);
  if (!session || session.status !== 'active' || !session.steerRun || !session.peerRun || !session.stopForPeer) return null;
  return { peerRun: session.peerRun, steer: session.steerRun, interrupt: session.stopForPeer };
}

/** What the run's viewers read when a steered peer row's guard stopped the turn. */
const PEER_STEER_STOP_TEXT = {
  budget_stop: 'This turn was stopped: since a relayed message joined it, '
    + 'its spend passed the per-turn cap of a relayed message.',
  wall_clock_cap: 'This turn was stopped: it ran past the time limit of a relayed message that joined it.',
};

// Per-connection active-session index (abort robustness, B-ABORT-FALLBACK).
// Maps a raw WebSocket → an insertion-ordered Set of the claude sessionIds that
// are currently active on THAT socket. Lets abortClaudeSDKSession fall back to
// the connection's own newest active run when the client-supplied sessionId is
// missing or stale (the brand-new-session race: the user hits STOP before the
// SDK has reported its real session_id, so the front end has no concrete id to
// send yet). A WeakMap so a closed socket's entry is GC'd with the socket; we
// still prune explicitly in removeSession to keep getNewestSessionForSocket
// accurate while the socket lives.
const sessionsByConnection = new WeakMap(); // rawWs → Set<sessionId> (ordered)

/** Returns the raw underlying socket for a session's writer, or null. */
function rawSocketForSession(session) {
  const ws = session?.writer?.ws ?? session?.writer ?? null;
  return ws && typeof ws === 'object' ? ws : null;
}

// B-ABORT-CROSSKILL: how recently a run must have started for the empty-id abort
// fallback to accept it. The fallback exists for ONE race only — the user hits
// STOP in the seconds between spawn and the SDK reporting its session_id — so a
// run older than this window is by definition not the run being raced.
const ABORT_FALLBACK_MAX_AGE_MS = 60000;

/**
 * Resolves the newest still-active claude sessionId bound to a given raw socket.
 * Used as the abort fallback ONLY when the client supplied no id at all.
 *
 * B-ABORT-CROSSKILL: a browser tab holds ONE socket for every session it opens,
 * so this index routinely lists several unrelated live runs. Returning the newest
 * unconditionally is therefore a cross-session kill whenever the caller's own run
 * is not the newest — measured 2026-08-05 06:18 and 08:51 in [WS-DIAG]: a second
 * STOP on an already-finished session resolved to a stranger's run and killed it,
 * once per press, walking down the socket's session list. Two guards now bound
 * it: the caller must pass no id (enforced in abortClaudeSDKSession), and the
 * candidate must be young enough to be the run being raced.
 *
 * @returns {string|null} The candidate id, or null when the socket has no live
 *   session young enough to be the pre-id run.
 */
function getNewestSessionForSocket(rawWs) {
  if (!rawWs) return null;
  const ids = sessionsByConnection.get(rawWs);
  if (!ids || ids.size === 0) return null;
  let newest = null;
  const now = Date.now();
  // Insertion order is preserved by Set; the last live id is the newest run.
  for (const id of ids) {
    const session = activeSessions.get(id);
    if (!session) continue;
    if (now - (session.startTime ?? 0) > ABORT_FALLBACK_MAX_AGE_MS) continue;
    newest = id;
  }
  return newest;
}

/**
 * T-2093: the live run on this connection that `turnKey` started, or null. Used
 * by an empty-id stop from a turn-scoped client instead of "the newest run".
 *
 * @param {object|null} rawWs - Raw socket the stop arrived on.
 * @param {string} turnKey - clientMsgId that started the wanted run.
 * @returns {string|null} The matching session id.
 */
function getSessionForSocketByTurnKey(rawWs, turnKey) {
  if (!rawWs || !turnKey) return null;
  for (const id of sessionsByConnection.get(rawWs) ?? []) {
    if (activeSessions.get(id)?.clientMsgId === turnKey) return id;
  }
  return null;
}
// Guards the race window between removeSession() and the next addSession() for
// the same sessionId — a writer swap during this gap would mismatch the new ws.
const recentlyEndedSessions = new Map(); // sessionId → expiry timestamp
const RECENTLY_ENDED_GRACE_MS = 2000;

// ─── ADR-042 (B-80c): ghost-session DETACH (not abort) ──────────────────────
// A claude run keeps its for-await loop consuming the SDK child's stdout even
// after every listener (primary socket + read-only mirrors) is gone — the loop
// is a stdout CONSUMER, not the CLI turn driver. The child owns the session and
// writes its <sessionId>.jsonl incrementally regardless of the socket, so the
// work is on disk independent of the stream. The remaining problem is purely
// the DRAIN COUNT: such a "ghost" stays counted active in `activeSessions`, so
// every `pm2 restart` enters the unbounded graceful drain and hangs until PM2's
// kill_timeout (5min). Fix = DETACH: after a grace period with no listener, flag
// the session `detached` so the drain stops counting it — WITHOUT aborting. We
// never call child.kill()/interrupt/close and never stop the generator; the
// child finishes the turn and writes complete jsonl (zero work lost, matching
// the B-N-DRAIN philosophy that children complete). detach only changes whether
// the session BLOCKS the drain; it never touches the no-swap veto or the stream
// (the writer still fans out to any returning mirror normally).
const GHOST_DETACH_SWEEP_MS = parseInt(process.env.CLAUDE_GHOST_DETACH_SWEEP_MS, 10) || 30000;
const GHOST_DETACH_GRACE_MS = parseInt(process.env.CLAUDE_GHOST_DETACH_GRACE_MS, 10) || 180000;
let ghostSweepTimer = null;

// Separate flag from SESSION_REGISTRY_claude (which gates B-80a replay/buffer —
// an orthogonal concern). OFF by default: the sweep never starts, no session is
// ever flagged detached, and index.js keeps using getActiveClaudeSDKSessions()
// for the drain count byte-for-byte. Coexistence: zero behaviour change until
// explicitly enabled.
function ghostDetachEnabled() {
  const raw = process.env.CLAUDE_GHOST_DETACH;
  if (typeof raw !== 'string') return false;
  const v = raw.trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}

// One pass over activeSessions: any session whose primary socket is dead AND has
// zero live mirrors for longer than the grace period gets flagged `detached`.
// A session that still has any listener resets its grace counter. NO abort: the
// generator is left to complete and clean itself up via the normal removeSession
// path when the turn ends. Exported for unit tests (ADR-042 test plan).
function sweepGhostSessions(now = Date.now()) {
  if (activeSessions.size === 0) {
    stopGhostSweep();
    return;
  }
  for (const [sid, session] of activeSessions) {
    if (session.detached) continue; // already excluded from the drain count
    const writerAlive = session.writer?.isPrimarySocketAlive?.() === true;
    const liveMirrors = countLiveMirrors(sid);
    if (writerAlive || liveMirrors > 0) {
      // Still has a listener — reset the no-listener clock.
      session.lastListenerSeenAt = now;
      session.noListenerSince = null;
      continue;
    }
    // No listener. Start/continue the grace countdown.
    if (!session.noListenerSince) session.noListenerSince = now;
    if (now - session.noListenerSince >= GHOST_DETACH_GRACE_MS) {
      session.detached = true; // ← excluded from getDrainBlockingClaudeSessions()
      console.log(
        `[GHOST-DETACH] session=${sid} detached after no-listener grace; `
          + 'generator left to complete and write jsonl (no abort)'
      );
    }
  }
}

// Lazy periodic sweep, mirroring session-process-monitor.js: started on first
// addSession (only when the flag is ON), stopped when activeSessions empties.
// .unref() so it never keeps the event loop alive at shutdown/drain.
function startGhostSweep() {
  if (ghostSweepTimer || !ghostDetachEnabled()) return;
  ghostSweepTimer = setInterval(() => {
    void runLocalUpdateBackground('claude-ghost-sweep', () => sweepGhostSessions()).catch(() => { /* retry next sweep */ });
  }, GHOST_DETACH_SWEEP_MS);
  ghostSweepTimer.unref?.();
}

function stopGhostSweep() {
  if (!ghostSweepTimer) return;
  clearInterval(ghostSweepTimer);
  ghostSweepTimer = null;
}
// ────────────────────────────────────────────────────────────────────────────

const TOOL_APPROVAL_TIMEOUT_MS = parseInt(process.env.CLAUDE_TOOL_APPROVAL_TIMEOUT_MS, 10) || 55000;

// B-117: how long the streaming-input prompt (and therefore the control channel
// the CLI answers hook callbacks / permission prompts on) is held open after a
// `result` before we close it and let the CLI exit. Long enough to cover a
// continuation that starts right after a result — a background-task notification
// or a queued message re-entering the loop — short enough that an idle run does
// not keep a CLI process alive. Any CLI message re-disarms the timer. Read per
// run (not frozen at import) so it stays overridable in tests and by env.
const sdkInputCloseGraceMs = () =>
  parseInt(process.env.CLAUDE_SDK_INPUT_CLOSE_GRACE_MS, 10) || 8000;

// B-1120: a background task still running when its turn's `result` lands finishes
// minutes later, and its notification re-enters the SAME CLI process — whose next
// Agent/Task call then dies at entry if the grace above already closed the control
// channel. While such tasks are pending the channel is held instead, bounded by this
// idle ceiling (re-armed on every CLI message) so a task that never reports back
// cannot keep a CLI process alive for ever. Read per run, like the grace above.
// Note: `parseInt('0') || default` yields the default, so 0 can NOT disable the
// hold — the smallest effective value is 1ms (same for the continuation wait below).
const sdkBackgroundHoldIdleMaxMs = () =>
  parseInt(process.env.CLAUDE_SDK_BACKGROUND_HOLD_IDLE_MAX_MS, 10) || 3600000;

// B-1942: a background Bash may declare a `timeout` up to the harness maximum (2 h),
// and a silent one (a release watcher) shows no activity, so the 1 h idle cap above
// closed the channel under it and its notification then cancelled the next Agent or
// SendMessage call. Such a task holds until its own timeout plus the continuation
// wait instead. The clamp keeps the hold finite whatever the model declares.
const BACKGROUND_TASK_TIMEOUT_MAX_MS = 7200000;

/**
 * The timeout a tool call declares for its background run, clamped to the harness
 * maximum, or null when the call does not run in the background or declares none.
 * @param {unknown} input - the tool_use input
 * @returns {number|null}
 */
function declaredBackgroundTimeoutMs(input) {
  if (!input || typeof input !== 'object' || input.run_in_background !== true) return null;
  const timeout = Number(input.timeout);
  if (!Number.isFinite(timeout) || timeout <= 0) return null;
  return Math.min(timeout, BACKGROUND_TASK_TIMEOUT_MAX_MS);
}

// B-1120: once a task ends after the main loop went quiet, its notification starts a
// new cycle (system/init → assistant …). Until that cycle is seen the channel waits
// this long — not the 8s grace, which a slow CLI can outlast before its first message.
const sdkContinuationWaitMs = () =>
  parseInt(process.env.CLAUDE_SDK_CONTINUATION_WAIT_MS, 10) || 120000;

// B-1699: a scheduled wake-up (ScheduleWakeup, `/loop`, session-only CronCreate)
// fires inside the CLI process, so the channel is held for it. The bounds (margin,
// total cap, pulses, listener grace, kill switch) live in claude-wakeup-hold-policy.
//
// Runs held ONLY for a wake-up (no task, steer or turn wait of their own):
// release function → sessionId. They do not block a restart: the safe-restart scan
// exempts their CLI pids (published on a direct local /health only), a drain releases
// them (the wake-up dies with the CLI process either way), and a new user message to
// the session releases the hold and starts a fresh run.
const wakeOnlyHolds = new Map();
let scheduledWakeupHoldsDraining = false;
// B-1132: the notice a run gets when a drain proves its held task gone and closes the channel.
const BACKGROUND_HOLD_CLOSED_NOTICE_CODE = 'background_hold_closed';

/**
 * Called at the start of a drain: closes the input of every run held only for a
 * scheduled wake-up, so its CLI exits and the drain is not blocked by a `/loop`.
 * @returns {number} how many held runs were released
 */
function releaseScheduledWakeupHoldsForDrain() {
  scheduledWakeupHoldsDraining = true;
  const releasers = [...wakeOnlyHolds.keys()];
  for (const release of releasers) {
    try { release('drain-scheduled-wakeup'); } catch { /* one run must never stop the drain */ }
  }
  return releasers.length;
}

/** Test seam: the drain flag is process-wide and otherwise stays set. */
function resetScheduledWakeupDrainForTests() {
  scheduledWakeupHoldsDraining = false;
}

/**
 * CLI pids (as resolved by the session process monitor) of runs held only for a
 * wake-up. A pid not resolved yet is left out, so the restart scan still counts it.
 * @returns {number[]}
 */
function getScheduledWakeupHoldPids() {
  const pids = new Set();
  for (const sessionId of wakeOnlyHolds.values()) {
    const pid = sessionId ? resolveWorkflowPid(sessionId) : null;
    if (Number.isInteger(pid) && pid > 0) pids.add(pid);
  }
  return [...pids].sort((a, b) => a - b);
}

/**
 * B-1699 (M2): a new user message to a session whose run is held only for a
 * wake-up releases that hold and waits (bounded) for the run to end, so the
 * message starts a fresh run instead of being refused as session_busy.
 * @returns {Promise<boolean>} true when such a hold was released
 */
async function yieldWakeOnlyHold(sessionId, waitMs = 20000) {
  const entry = [...wakeOnlyHolds].find(([, sid]) => sid === sessionId);
  if (!entry) return false;
  entry[0]('superseded-by-user-turn');
  const until = Date.now() + waitMs;
  while (isSessionRunLive(sessionId) && Date.now() < until) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return true;
}

// ADR-173 rev.3 P1 (always on): one launch at a time per resumed session, taken in the
// same tick as the busy check (claimClaudeRunLaunch) and released by registration or
// by the launch's end. A launch that hangs before registering is ended by a privileged
// stop or by the valve: aborted and revoked (it never spawns or registers), then freed.
const launchReservations = createLaunchReservations({
  maxMs: () => readLaunchReservationMaxMs(),
  onExpire: (sessionId, userId) => console.warn(`[ADR-173] launch reservation overdue `
    + `session=${sessionId} user=${userId ?? 'none'}; launch aborted and revoked, reservation freed`),
});

function hasPendingApprovalForSession(sessionId) {
  for (const resolver of pendingToolApprovals.values()) {
    if (resolver._sessionId === sessionId) return true;
  }
  return false;
}

/** True only when the run's CLI pid (resolved by the process monitor) is recorded and gone. */
function isRunProcessKnownDead(sessionId) {
  try {
    const { known, alive } = probeWorkflowLiveness(sessionId);
    return known && !alive;
  } catch {
    return false;
  }
}

/** Phase and stuck verdict of a registered active run (ADR-173 rev.3; M-b process liveness). */
function activeRunOccupancy(sessionId, entry) {
  return describeRunOccupancy({
    activity: entry.activity?.snapshot() ?? null,
    wakeOnly: [...wakeOnlyHolds.values()].includes(sessionId),
    pendingApproval: hasPendingApprovalForSession(sessionId),
    now: Date.now(),
    stuckAfterMs: readRunStuckAfterMs(),
    processDead: isRunProcessKnownDead(sessionId),
  });
}

/**
 * ADR-173 rev.3: what occupies `sessionId` now, as session_busy fields
 * `{ busyBy, phase, stuck, canStop }`, or null when nothing does. `canStop` answers
 * for `viewerUserId` with the P5 stop rights (today's gate when the flag is off).
 */
function describeSessionOccupancy(sessionId, viewerUserId = null) {
  const reservation = launchReservations.holder(sessionId);
  const entry = reservation ? null : activeSessions.get(sessionId);
  if (!reservation && (!entry || entry.status !== 'active')) return null;
  const { phase, stuck } = reservation ? { phase: 'launching', stuck: false } : activeRunOccupancy(sessionId, entry);
  const starterUserId = (reservation ? reservation.userId : entry.writer?.userId) ?? null;
  const canStop = !isSharedSessionWritingEnabled()
    || decideTurnStop({ sessionId, requesterUserId: viewerUserId, starterUserId, stuck }).allowed;
  return { busyBy: starterUserId, phase, stuck, canStop };
}

/**
 * ADR-173 rev.3 P5 (owner decision 2): may `requesterUserId` stop the active turn of
 * `sessionId`? The caller has already passed the write gate. No active run = nothing
 * to refuse; flag '0' = today's gate (any writer). A non-starter's request is audited.
 *
 * @returns {{ allowed: boolean, role: string|null, stuck: boolean, starterUserId: unknown }}
 */
function authorizeClaudeTurnStop(sessionId, requesterUserId) {
  const entry = sessionId ? activeSessions.get(sessionId) : null;
  const active = entry?.status === 'active';
  // qa r2 #1: a launch not yet registered is stopped by the same rights (never stuck).
  const reservation = !active && sessionId ? launchReservations.holder(sessionId) : null;
  if ((!active && !reservation) || !isSharedSessionWritingEnabled()) {
    return { allowed: true, role: null, stuck: false, starterUserId: entry?.writer?.userId ?? reservation?.userId ?? null };
  }
  const starterUserId = (active ? entry.writer?.userId : reservation.userId) ?? null;
  const { stuck } = active ? activeRunOccupancy(sessionId, entry) : { stuck: false };
  const { allowed, role } = decideTurnStop({ sessionId, requesterUserId, starterUserId, stuck });
  if (role !== 'starter') {
    auditSharedTurn('shared_turn_stop', requesterUserId, { sessionId, starterUserId, role, allowed, stuck });
  }
  return { allowed, role, stuck, starterUserId };
}

/**
 * ADR-173 rev.3 (always on, H3/H4): admits a launch on `sessionId` by `senderUserId`
 * and reserves it in the same tick, or returns the session_busy fields refusing it:
 * any launch in progress, or an active run of another user (whatever its phase).
 * Runs before any hold is yielded, so a member never ends another member's hold.
 */
function claimClaudeRunLaunch(sessionId, senderUserId, runToken, clientMsgId = null) {
  if (!sessionId) return null;
  const entry = activeSessions.get(sessionId);
  const foreignRun = entry?.status === 'active' && isForeignRunSender(entry.writer?.userId ?? null, senderUserId);
  if (launchReservations.holder(sessionId) || foreignRun) return describeSessionOccupancy(sessionId, senderUserId);
  launchReservations.reserve(sessionId, senderUserId ?? null, runToken, clientMsgId);
  return null;
}

/** T-1903: a "/steer …" typed into the normal composer (a steer attempt, not a turn). */
function isSteerChatCommand(command) {
  return /^\/steer(?:\s|$)/iu.test(String(command ?? '').trimStart());
}

/** T-1903: the refusal of a "/steer" chat message on a busy session; nothing is injected. */
function steerRequiresSessionSteerFrame(sessionId, clientMsgId) {
  return createNormalizedMessage({
    kind: 'error',
    code: 'steer_requires_session_steer',
    content: 'Steering a running turn must use the steer action; "/steer" sent as a chat message '
      + 'was not delivered.',
    sessionId,
    provider: 'claude',
    notStarted: true,
    ...(typeof clientMsgId === 'string' && clientMsgId ? { clientMsgId } : {}),
  });
}

/** The session_busy refusal frame carrying the occupancy fields. */
function sessionBusyFrame(sessionId, occupancy, clientMsgId) {
  return createNormalizedMessage({
    kind: 'error',
    code: 'session_busy',
    content: 'This conversation already has a run in progress. '
      + 'Wait for it to finish before sending another message.',
    sessionId,
    provider: 'claude',
    ...occupancy,
    ...(typeof clientMsgId === 'string' && clientMsgId ? { clientMsgId } : {}),
  });
}

/**
 * ADR-173 qa condition 2: registering `runToken` on `sessionId` would displace
 * another active run. The run owner still takes over its own listener-less ghost
 * (B-SEC-DUP-RUN); a foreign or live run is never replaced. Legacy null tokens pass.
 */
function registrationConflict(sessionId, runToken, writer) {
  const existing = activeSessions.get(sessionId);
  if (!existing || existing.status !== 'active') return false;
  if (runToken === null || existing.runToken === null || existing.runToken === undefined
    || existing.runToken === runToken) return false;
  return isForeignRunSender(existing.writer?.userId ?? null, writer?.userId ?? null) || isSessionRunLive(sessionId);
}

const RUN_REGISTRATION_REFUSED = 'CLAUDE_RUN_REGISTRATION_REFUSED';

/**
 * The refusal of a run that may not register on `sessionId`. Its own CLI is aborted at
 * once (M-a): leaving the stream loop alone could keep it running behind the refusal.
 */
function runRegistrationRefused(sessionId, abortController) {
  console.warn(`[ADR-173] refused a second run registration on session ${sessionId}; aborting this run`);
  abortController?.abort();
  return Object.assign(new Error('Another run owns this conversation.'), { code: RUN_REGISTRATION_REFUSED });
}

/** Whether the session still has a viewer: its primary socket or a live mirror. */
function sessionHasLiveListener(sessionId) {
  const session = sessionId ? activeSessions.get(sessionId) : null;
  if (session?.writer?.isPrimarySocketAlive?.() === true) return true;
  return sessionId ? countLiveMirrors(sessionId) > 0 : false;
}

/**
 * Polls whether the session still has a viewer; calls `onGone` once none has been
 * seen for `graceMs`. `start`/`stop` are idempotent.
 */
function createListenerWatch(sessionId, graceMs, pollMs, onGone) {
  let timer = null;
  let quietSince = null;
  return {
    start() {
      if (timer) return;
      timer = setInterval(() => {
        if (sessionHasLiveListener(sessionId())) { quietSince = null; return; }
        quietSince ??= Date.now();
        if (Date.now() - quietSince >= graceMs) onGone();
      }, pollMs);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
      quietSince = null;
    },
  };
}

/**
 * Per-run wake-up hold: budget, plan, drain/new-turn registration, listener watch,
 * quota check and the close notice. `release(reason)` closes the run's input.
 * @param {{ release: (reason: string) => void, sessionId: () => string|null,
 *   ownerUserId: number|null, notify: (payload: object) => void }} deps
 */
function createWakeHoldController(deps) {
  const config = readWakeupHoldConfig();
  const budget = createWakeupHoldBudget(config);
  const release = (reason) => deps.release(reason);
  const watch = createListenerWatch(deps.sessionId, config.listenerGraceMs, config.listenerPollMs,
    () => release('scheduled-wakeup-listeners-gone'));
  const checkQuota = () => {
    void claudeUsageService.getUsage(deps.ownerUserId).then((usage) => {
      const peak = peakUsagePercent(usage);
      if (peak !== null && peak >= WAKEUP_HOLD_QUOTA_LIMIT_PERCENT && wakeOnlyHolds.has(release)) {
        release('scheduled-wakeup-quota');
      }
    }, () => { /* unknown usage: the caps still bound the hold */ });
  };
  return {
    observe(wakeState) {
      if (wakeState.scheduled) budget.onScheduled();
      if (wakeState.firedCommandUuid) budget.onFired();
    },
    /** The wake-up plan for this moment (see planWakeupHold). */
    plan(wakeState, holdAnchorAt) {
      return planWakeupHold(wakeState, budget, config, holdAnchorAt + sdkBackgroundHoldIdleMaxMs(), Date.now());
    },
    /** Marks the run held only for a wake-up (or not); a renewal checks the quota. */
    setWakeOnly(on, renewal = false) {
      if (!on) { wakeOnlyHolds.delete(release); watch.stop(); return; }
      wakeOnlyHolds.set(release, deps.sessionId());
      watch.start();
      if (renewal) checkQuota();
    },
    draining: () => scheduledWakeupHoldsDraining,
    /** True while the run is held open only for a pending wake-up. */
    heldForWakeup: () => wakeOnlyHolds.has(release),
    /** Called when the input closes: unregisters and announces a wake-up close. */
    closed(reason) {
      wakeOnlyHolds.delete(release);
      watch.stop();
      const code = WAKEUP_HOLD_CLOSE_REASONS[reason];
      if (!code) return;
      deps.notify(createNormalizedMessage({ kind: 'notice', noticeCode: WAKEUP_HOLD_CLOSED_NOTICE_CODE,
        noticeReason: code, content: `Scheduled wake-up hold ended (${code})`,
        sessionId: deps.sessionId(), provider: 'claude' }));
    },
  };
}

// ADR-219 (qa م-5): a run spawned NATIVE keeps no refuse setting. When the node gains a
// second member, every native run that is only being held open (background tasks, a
// wake-up) is released, so its next turn spawns in relay mode with refuse and the hook.
const nativeRelayHoldReleasers = new Set();
// ADR-219 (qa م-2): sessions whose live run is a relayed peer turn (the busy text names it).
const peerDeliverySessions = new Set();

/**
 * Test seam (ADR-219 P2 qa round 2): marks a session as running a relay delivery
 * turn, the condition under which prompt answers are recorded. Production marks
 * sessions only where a delivery descriptor was consumed.
 */
function markPeerDeliverySessionForTests(sessionId, on) {
  if (on) peerDeliverySessions.add(sessionId);
  else peerDeliverySessions.delete(sessionId);
}

/**
 * Releases the input holds of native-mode runs once the node is in relay mode.
 * Called at every spawn and periodically from the composition root. Never throws.
 * @returns {number} how many held runs were released
 */
function releaseNativeHoldsOnRelayTransition() {
  if (nativeRelayHoldReleasers.size === 0) return 0;
  let mode;
  try { mode = relayModeNow(readActiveMemberCount()); } catch { return 0; }
  if (mode !== 'relay') return 0;
  const releasers = [...nativeRelayHoldReleasers];
  for (const release of releasers) {
    try { release(); } catch { /* one run must never stop the others */ }
  }
  try {
    console.log(JSON.stringify({ level: 'info', msg: 'peer relay: native holds released on relay transition',
      component: 'peer-relay', released: releasers.length }));
  } catch { /* logging must never break a spawn */ }
  return releasers.length;
}

// B-1120: `task_updated` statuses that end a task (`task_notification` ends it at any
// status) come from the shared CLAUDE_TERMINAL_TASK_STATUSES (ADR-218). Below: the
// top-level message types that mean the main loop is working again.
// A top-level system/init counts too: measured on CLI 2.1.269, a notification cycle
// starts with init and NO user message, and without partial messages the model may
// then think for longer than the grace before anything else arrives.
const MAIN_LOOP_ACTIVITY_TYPES = new Set(['assistant', 'user', 'stream_event']);
const startsMainLoopActivity = (message) => !message?.parent_tool_use_id && (
  MAIN_LOOP_ACTIVITY_TYPES.has(message?.type)
  || (message?.type === 'system' && message.subtype === 'init'));

// B-1401 review: Workflow calls a `complete` announced as still running
// (`pendingWorkflowIds`), per session, until evidence ends each one. `complete` is
// sent only after the run's iterator ended, so the end of such a workflow is seen
// either by a later run of the same session (its notification) or as the exit of
// the CLI process that ran it (a workflow lives inside that process tree, B-103).
// Each end is announced once as `workflow_settled` through the replay buffer.
const workflowExitPollMs = () =>
  parseInt(process.env.CLAUDE_SDK_WORKFLOW_EXIT_POLL_MS, 10) || 5000;
const announcedWorkflows = new Map();

/**
 * Sends `workflow_settled` for each of `toolUseIds` still announced for the session,
 * through `send` (the observing run's sink) or else the announcing run's.
 */
function settleAnnouncedWorkflows(sessionId, toolUseIds, reason, send = null) {
  const entry = sessionId ? announcedWorkflows.get(sessionId) : null;
  if (!entry) return;
  for (const toolUseId of toolUseIds) {
    if (!entry.ids.delete(toolUseId)) continue;
    (send ?? entry.send)(createNormalizedMessage({ kind: 'workflow_settled', toolUseId, reason, sessionId,
      provider: 'claude' }));
  }
  if (entry.ids.size > 0) return;
  clearInterval(entry.timer);
  announcedWorkflows.delete(sessionId);
}

/**
 * Remembers Workflow calls a `complete` reported unresolved and watches the CLI pid
 * that ran them: once that pid is known and gone, the workflows ended with it. An
 * unknown pid proves nothing (workflow-liveness M1), so it settles nothing; the
 * watch stops at the background-hold idle cap either way.
 */
function announceUnresolvedWorkflows(sessionId, toolUseIds, send) {
  if (!sessionId || toolUseIds.length === 0) return;
  const entry = announcedWorkflows.get(sessionId) ?? { ids: new Set(), send, timer: null };
  entry.send = send;
  for (const id of toolUseIds) entry.ids.add(id);
  announcedWorkflows.set(sessionId, entry);
  if (entry.timer) return;
  const watchUntil = Date.now() + sdkBackgroundHoldIdleMaxMs();
  entry.timer = setInterval(() => {
    const { known, alive } = probeWorkflowLiveness(sessionId);
    if (known && !alive) settleAnnouncedWorkflows(sessionId, [...entry.ids], 'process_exited');
    else if (Date.now() >= watchUntil) { clearInterval(entry.timer); entry.timer = null; }
  }, workflowExitPollMs());
  entry.timer.unref?.();
}

/**
 * Whether the owner stopped this run (B-1399): STOP either kills the CLI
 * (controller aborted, B-1136) or answers interrupt(). The one criterion for
 * both a clean iterator end and a thrown one, so the exit cause matches.
 */
function isOwnerStop(abortController, queryInstance) {
  return Boolean(abortController?.signal.aborted || queryInstance?.__nassajAborted
    || queryInstance?.__nassajStopRequested);
}

/**
 * Agent-progress P0 (study §3.2, N3): at the exit of a run's CLI process, sends
 * the inferred `stopped (owner)` / `unknown (process-exit)` record of every
 * delegation the run launched that never settled. Never throws: progress must
 * not break the end of a run.
 */
async function emitDelegationExit(foldReady, cause, sessionId, send) {
  if (!foldReady) return;
  try {
    const fold = await foldReady;
    for (const row of fold.processExit(cause, sessionId)) send(row);
  } catch (error) {
    console.warn('[Claude] delegation exit settlement skipped:', error?.message || error);
  }
}

/**
 * B-1120: per-run view of the CLI's tasks, fed with RAW SDK messages. Measured on
 * CLI 2.1.269: every task (foreground or background, agent or bash) emits
 * system/task_started{task_id,is_backgrounded}, then task_updated{patch.status} and
 * task_notification{status} for the same id — so every start counts and either end
 * event clears it. Unknown ids are ignored, so the count can never go negative.
 * B-1400: those bookends can be missed (the CLI's task-event queue evicts entries,
 * incl. bookends, at 1000 and drops a whole evicted session key), which left a turn
 * held for an hour at a time. A task therefore also settles on: the same tool_use_id
 * in a task_notification (when its task id names no pending task), the
 * `<task-notification>` text the CLI delivers (origin task-notification), and its
 * absence from the `background_tasks_changed` level (the SDK's documented guard
 * against a missed bookend; foreground tasks are not in that list, so only tasks
 * known to be backgrounded settle that way). A SendMessage result with a structured
 * `resumedAgentId` opens a backgrounded task under that id (ADR-218), since the
 * resume may carry no task_started. Ambient/skip_transcript tasks (watchers,
 * housekeeping) are not activity and are never counted.
 * `quiet` is true from a `result` until the MAIN loop (not a subagent) speaks again.
 * `continuationExpected`: a known task ended while quiet, so its notification cycle is
 * due; cleared when that cycle (or any main-loop activity) starts, or on a `result`.
 * `backgrounded`: this message started (or moved) a task into the background.
 * `holdAnchorAt`: last `result` or activity of a pending task — the idle cap counts
 * from here, so unrelated CLI chatter cannot extend the hold.
 * `endedToolUseIds`: tool_use ids whose task this message reported as ended.
 * `timeoutHoldUntil` (B-1942): the latest moment a pending task's declared background
 * timeout runs out (start + timeout), or 0 when no pending task declared one.
 * `stoppedInBackground` (B-2322): a background task was stopped since the last successful
 * `result`. At its spend cap the CLI does that itself, before the budget error when the
 * task was the one spending.
 * @returns {{ observe: (message: object) => { quiet: boolean, pending: number,
 *   continuationExpected: boolean, backgrounded: boolean, holdAnchorAt: number,
 *   endedToolUseIds: string[], timeoutHoldUntil: number, stoppedInBackground: boolean } }}
 */
function createBackgroundTaskTracker() {
  const pendingTasks = new Map();
  // B-1942: tool_use id → declared background timeout, until its task_started arrives.
  const declaredTimeouts = new Map();
  let quiet = false;
  let continuationExpected = false;
  let holdAnchorAt = Date.now();
  let stoppedInBackground = false;
  const endsTask = (message) => message.subtype === 'task_notification'
    || (message.subtype === 'task_updated' && CLAUDE_TERMINAL_TASK_STATUSES.has(message.patch?.status));
  const settle = (taskId, endedToolUseIds) => {
    const task = pendingTasks.get(taskId);
    if (!task) return;
    pendingTasks.delete(taskId);
    if (task.toolUseId) endedToolUseIds.push(task.toolUseId);
    if (quiet) continuationExpected = true;
    holdAnchorAt = Date.now();
  };
  const settleByToolUseId = (toolUseId, endedToolUseIds) => {
    for (const [taskId, task] of pendingTasks) {
      if (task.toolUseId === toolUseId) settle(taskId, endedToolUseIds);
    }
  };
  // B-1400 review: the task id is authoritative; the tool_use_id settles a pending
  // task only when the task id names none (its task_started was lost).
  const settleEnded = (taskId, toolUseId, endedToolUseIds) => {
    if (toolUseId) endedToolUseIds.push(toolUseId);
    if (taskId && pendingTasks.has(taskId)) settle(taskId, endedToolUseIds);
    else if (toolUseId) settleByToolUseId(toolUseId, endedToolUseIds);
  };
  const observeSystem = (message, endedToolUseIds) => {
    const taskId = typeof message.task_id === 'string' && message.task_id ? message.task_id : null;
    if (message.subtype === 'background_tasks_changed') {
      if (!Array.isArray(message.tasks)) return false;
      const live = new Set(message.tasks.filter(t => t && t.ambient !== true).map(t => t.task_id));
      for (const [id, task] of pendingTasks) {
        if (live.has(id)) task.backgrounded = true;
        else if (task.backgrounded) settle(id, endedToolUseIds);
      }
      return false;
    }
    if (!taskId) return false;
    if (message.subtype === 'task_started') {
      if (message.ambient === true || message.skip_transcript === true) return false;
      const toolUseId = typeof message.tool_use_id === 'string' ? message.tool_use_id : null;
      // A workflow always runs in the background; is_backgrounded is only set for
      // agent and bash tasks.
      const inBackground = message.is_backgrounded === true || message.task_type === 'local_workflow';
      // B-1132: the type decides whether a drain may ever prove the task gone.
      pendingTasks.set(taskId, { toolUseId, backgrounded: inBackground, startedAt: Date.now(),
        timeoutMs: toolUseId ? declaredTimeouts.get(toolUseId) ?? null : null,
        taskType: typeof message.task_type === 'string' ? message.task_type : null });
      if (toolUseId) declaredTimeouts.delete(toolUseId);
      holdAnchorAt = Date.now();
      return message.is_backgrounded === true;
    }
    if (endsTask(message)) {
      const status = message.status ?? message.patch?.status;
      if ((status === 'killed' || status === 'stopped') && pendingTasks.get(taskId)?.backgrounded) stoppedInBackground = true;
      settleEnded(taskId, typeof message.tool_use_id === 'string' ? message.tool_use_id : null,
        endedToolUseIds);
      return false;
    }
    const task = pendingTasks.get(taskId);
    if (task) holdAnchorAt = Date.now();
    if (message.subtype !== 'task_updated' || message.patch?.is_backgrounded !== true) return false;
    if (task) task.backgrounded = true;
    return true;
  };
  // ADR-218 (qa condition 3): a SendMessage that resumed a finished agent answers
  // with a structured `resumedAgentId`; the resumed agent then runs in the
  // background under that id. The CLI may emit no task_started for it, so the
  // result itself opens the pending task; its task_notification (same id) or its
  // absence from background_tasks_changed settles it like any other.
  const observeResumedAgent = (message) => {
    if (message?.type !== 'user' || message.parent_tool_use_id) return false;
    const blocks = Array.isArray(message.message?.content)
      ? message.message.content.filter(block => block?.type === 'tool_result') : [];
    const structured = message.tool_use_result ?? message.toolUseResult;
    const agentId = blocks.length === 1 && typeof structured?.resumedAgentId === 'string'
      ? structured.resumedAgentId.trim() : '';
    if (!agentId || pendingTasks.has(agentId)) return false;
    const toolUseId = typeof blocks[0].tool_use_id === 'string' ? blocks[0].tool_use_id : null;
    pendingTasks.set(agentId, { toolUseId, backgrounded: true });
    holdAnchorAt = Date.now();
    return true;
  };
  // B-1942: a background call's declared timeout, read from its tool_use block. A
  // task_started already seen for that call takes it at once; otherwise it waits
  // (bounded, oldest dropped) for the task_started that names the call.
  const observeDeclaredTimeouts = (message) => {
    if (message?.type !== 'assistant' || !Array.isArray(message.message?.content)) return;
    for (const block of message.message.content) {
      const timeoutMs = block?.type === 'tool_use' && typeof block.id === 'string'
        ? declaredBackgroundTimeoutMs(block.input) : null;
      if (timeoutMs === null) continue;
      const started = [...pendingTasks.values()].find(t => t.toolUseId === block.id);
      if (started) { started.timeoutMs = timeoutMs; continue; }
      declaredTimeouts.set(block.id, timeoutMs);
      if (declaredTimeouts.size > 64) declaredTimeouts.delete(declaredTimeouts.keys().next().value);
    }
  };
  const timeoutHoldUntil = () => [...pendingTasks.values()].reduce((latest, task) => (task.timeoutMs
    ? Math.max(latest, task.startedAt + task.timeoutMs) : latest), 0);
  const isPendingTaskActivity = (message) => typeof message?.parent_tool_use_id === 'string'
    && [...pendingTasks.values()].some(t => t.toolUseId === message.parent_tool_use_id);
  return {
    observe(message) {
      let backgrounded = false;
      const endedToolUseIds = [];
      observeDeclaredTimeouts(message);
      if (message?.type === 'system') backgrounded = observeSystem(message, endedToolUseIds);
      if (observeResumedAgent(message)) backgrounded = true;
      // B-1400: parsing is shared with the history path (claude-progress-fold.ts).
      for (const { taskId, toolUseId } of claudeNotifiedTasks(message)) {
        settleEnded(taskId, toolUseId, endedToolUseIds);
      }
      if (isPendingTaskActivity(message)) holdAnchorAt = Date.now();
      if (message?.type === 'result') {
        quiet = true;
        continuationExpected = false;
        holdAnchorAt = Date.now();
        if (message.subtype === 'success') stoppedInBackground = false;
      } else if (startsMainLoopActivity(message)) {
        quiet = false;
        continuationExpected = false;
      }
      return { quiet, pending: pendingTasks.size, continuationExpected, backgrounded, holdAnchorAt,
        endedToolUseIds: [...new Set(endedToolUseIds)], timeoutHoldUntil: timeoutHoldUntil(), stoppedInBackground };
    },
    /** B-1132: the pending tasks by id and type (null when the CLI gave none). */
    pendingTasks: () => [...pendingTasks].map(([id, task]) => ({ id, taskType: task.taskType ?? null })),
  };
}

/**
 * B-1694: whether a top-level `result` answers THIS turn's own message, read from
 * the CLI's structured fields only (never message text). On a resume, a
 * `<task-notification>` queued by the previous process can produce a result
 * before the turn's message has even been consumed (session 6c419d5b, 2026-10-27:
 * input closed `result-immediate` 2s in while the turn ran for minutes). Such a
 * result names other messages, comes from a task notification, or reports the
 * turn's send still queued. A result carrying none of these (older CLIs, or a
 * prompt without a client uuid) answers the turn, as before.
 * @param {object} result - raw SDK `result` message
 * @param {string|null} promptUuid - client uuid stamped on the turn's message
 * @returns {boolean}
 */
function resultAnswersTurn(result, promptUuid) {
  const uuids = [
    ...(Array.isArray(result?.user_message_uuids) ? result.user_message_uuids : []),
    result?.user_message_uuid,
  ].filter(uuid => typeof uuid === 'string' && uuid);
  if (promptUuid && uuids.includes(promptUuid)) return true;
  if (result?.origin?.kind === 'task-notification') return false;
  if (promptUuid && uuids.length > 0) return false;
  return !(Number.isInteger(result?.queued_turn_count) && result.queued_turn_count > 0);
}

/**
 * B-1694 (qa condition 1): one diagnostic line for a top-level `result` weighed
 * against the turn — structured counts only, never message content or ids.
 * @param {object} result - raw SDK `result` message
 * @param {string|null} promptUuid - client uuid stamped on the turn's message
 * @param {boolean} answers - the resultAnswersTurn verdict
 * @param {number} resultIndex - 1-based index of this top-level result in the run
 * @param {string} session - session label for the line
 * @returns {string}
 */
function describeTurnResult(result, promptUuid, answers, resultIndex, session) {
  const uuids = [
    ...(Array.isArray(result?.user_message_uuids) ? result.user_message_uuids : []),
    result?.user_message_uuid,
  ].filter(uuid => typeof uuid === 'string' && uuid);
  const queued = Number.isInteger(result?.queued_turn_count) ? result.queued_turn_count : 'none';
  return `[CONTROL-STREAM-TURN-RESULT] session=${session} `
    + `origin=${typeof result?.origin?.kind === 'string' ? result.origin.kind : 'none'} `
    + `matched=${Boolean(promptUuid && uuids.includes(promptUuid))} answers=${answers} `
    + `uuid_count=${uuids.length} queued_turn_count=${queued} result_index=${resultIndex}`;
}

// B-SEC-APPROVAL-WEDGE: hard ceiling for the INTERACTIVE tools below, which used
// to be handed `timeoutMs: 0` — "wait forever" (see waitForToolApproval). A user
// who closed the tab on an AskUserQuestion/ExitPlanMode prompt wedged the SDK
// generator permanently: its `activeSessions` entry was never removed, so the
// safe-restart gate counted a live session for the rest of the process's life and
// deferred EVERY deployment (ghost-detach is not armed in production and
// DRAIN_TIMEOUT_MS=0). 30 minutes is far beyond any realistic human answer time
// (the non-interactive default is 55s) while guaranteeing the wedge always ends.
const INTERACTIVE_APPROVAL_MAX_WAIT_MS =
  parseInt(process.env.CLAUDE_INTERACTIVE_APPROVAL_TIMEOUT_MS, 10) || 1800000;

const TOOLS_REQUIRING_INTERACTION = new Set(['AskUserQuestion', 'ExitPlanMode']);

// [B117-SIGNATURE] Monitoring only (T-250, docs/plans/B117-DIAGNOSIS.md §1.1 + §5).
// The literal "Tool permission request failed: Stream closed" is emitted INSIDE
// the bundled CLI binary (CLI→SDK direction) when it cannot send the can_use_tool
// control_request over a closed stdin — it is returned to the model as a deny and
// therefore surfaces in the message STREAM (result text / tool_result content),
// NOT through the nassaj canUseTool callback. So the callback-level [B117-DENY]
// probe alone cannot catch this string; this scanner over the read loop is the
// only nassaj-side point that can. Pure read: it inspects likely carriers and
// returns the matched text (or null); it never mutates the message or the stream.
const B117_FAILURE_SIGNATURE = 'Tool permission request failed';

/**
 * Reads a tool_result block's text, whose `content` is either a string or an
 * array of {type,text} parts. Returns '' for anything else. Never throws.
 */
function toolResultText(block) {
  const inner = block?.content;
  if (typeof inner === 'string') return inner;
  if (Array.isArray(inner)) {
    return inner.map((p) => (p && typeof p.text === 'string' ? p.text : '')).join('');
  }
  return '';
}

// NARROWED (B-503). The previous version matched the signature ANYWHERE — in a
// `result` string, in assistant prose, in any tool_result — with `includes`. In a
// repo that documents this very bug, that matches the documentation: every one of
// the last live [B117-SIGNATURE] lines was a session merely READING the diagnosis
// file or grepping the source, i.e. 100% echo, 0% signal. Three constraints kill
// it without losing a real emission: the CLI puts this string in a tool_result, it
// sets is_error, and the string is the START of the text (an echo never is).
function scanB117Signature(message) {
  try {
    const content = message?.message?.content;
    if (!Array.isArray(content)) return null;
    for (const block of content) {
      if (block?.type !== 'tool_result' || block.is_error !== true) continue;
      const text = toolResultText(block);
      if (text.startsWith(B117_FAILURE_SIGNATURE)) return text;
    }
  } catch { /* monitoring must never break the read loop */ }
  return null;
}

// [DELEGATION-CANCELLED] (B-503) — the tool was cancelled at ENTRY, before any
// permission check, because the CLI could not run its PreToolUse SDK-callback on a
// closed control stream. What the model then reads is byte-identical to a human
// refusal, which is why four separate diagnoses mistook it for one.
//
// The CLI does carry the discriminator: `toolDenialKind` is "cancelled" here and
// "user-rejected" for a real refusal (measured in this project's transcripts: 21
// vs 31 vs 76 "permission-rule"). It sits at the TOP LEVEL of the record, beside
// `message` — verified on disk. Whether the SDK message stream carries it too is
// NOT verified, so this falls back to the structural shape (an errored tool_result
// whose text STARTS with the CLI's fixed cancellation string, extracted verbatim
// from the 2.1.221 binary). Returns which test matched, so the log tells us if the
// fallback is doing all the work and the field check can then be dropped.
const CLI_CANCELLATION_TEXT = "The user doesn't want to take this action right now.";
function scanDelegationCancellation(message) {
  try {
    if (message?.toolDenialKind === 'cancelled') return 'toolDenialKind';
    const content = message?.message?.content;
    if (!Array.isArray(content)) return null;
    for (const block of content) {
      if (block?.type !== 'tool_result' || block.is_error !== true) continue;
      if (toolResultText(block).startsWith(CLI_CANCELLATION_TEXT)) return 'text-shape';
    }
  } catch { /* monitoring must never break the read loop */ }
  return null;
}

/** `hooks` with the callbacks of the redaction gate added (T-2255). */
function withCallbacks(hooks, callbacks) {
  const events = Object.entries(callbacks).map(([event, groups]) => [event, [...(hooks?.[event] ?? []), ...groups]]);
  return { ...hooks, ...Object.fromEntries(events) };
}

/**
 * T-2255: puts the callbacks of the redaction gate into the run's options. They answer over Claude's input, so
 * on Windows the server starts Claude itself and decides when that input closes. Null outside Windows.
 */
function useRedactionCallbacks(sdkOptions, { hooks }) {
  if (!hooks) return null;
  sdkOptions.hooks = withCallbacks(sdkOptions.hooks, hooks);
  const claude = windowsClaudeRun();
  sdkOptions.spawnClaudeCodeProcess = claude.spawn;
  return claude;
}

/**
 * Detects the Claude Code "stale resume" failure: a `--resume <id>` (SDK
 * `resume` option) request whose conversation no longer exists on disk. The
 * CLI/SDK surfaces this as a thrown error or an error result whose text reads
 * e.g. "No conversation found with session ID: <uuid>". We match defensively on
 * the stable substring so we can transparently restart as a fresh session
 * instead of dead-ending the user's message. Narrowly scoped on purpose: any
 * other resume failure keeps the original error behaviour.
 */
function isResumeSessionMissingError(value) {
  if (!value) {
    return false;
  }
  const text = typeof value === 'string' ? value : (value.message || String(value));
  return /no conversation found with session id/i.test(text);
}

function createRequestId() {
  if (typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return crypto.randomBytes(16).toString('hex');
}

function waitForToolApproval(requestId, options = {}) {
  const { timeoutMs = TOOL_APPROVAL_TIMEOUT_MS, signal, onCancel, metadata } = options;

  return new Promise(resolve => {
    let settled = false;

    const finalize = (decision) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(decision);
    };

    let timeout;

    const cleanup = () => {
      pendingToolApprovals.delete(requestId);
      if (timeout) clearTimeout(timeout);
      if (signal && abortHandler) {
        signal.removeEventListener('abort', abortHandler);
      }
    };

    // timeoutMs 0 = wait indefinitely (interactive tools)
    if (timeoutMs > 0) {
      timeout = setTimeout(() => {
        onCancel?.('timeout');
        finalize(null);
      }, timeoutMs);
    }

    const abortHandler = () => {
      onCancel?.('cancelled');
      finalize({ cancelled: true });
    };

    if (signal) {
      if (signal.aborted) {
        onCancel?.('cancelled');
        finalize({ cancelled: true });
        return;
      }
      signal.addEventListener('abort', abortHandler, { once: true });
    }

    const resolver = (decision) => {
      finalize(decision);
    };
    // Attach metadata for getPendingApprovalsForSession lookup
    if (metadata) {
      Object.assign(resolver, metadata);
    }
    pendingToolApprovals.set(requestId, resolver);
  });
}

/**
 * Hands a decision to the waiting canUseTool promise with NO authorization
 * check. Reserved for the SERVER's own lifecycle paths (abort, run error, loss
 * of every listener) which are authorized by construction. Every CLIENT-sourced
 * answer must go through {@link resolveToolApproval}.
 *
 * @returns {boolean} true when a pending approval was actually settled.
 */
function settleToolApproval(requestId, decision) {
  const resolver = pendingToolApprovals.get(requestId);
  if (!resolver) {
    return false;
  }
  resolver(decision);
  return true;
}

/**
 * B-SEC-APPROVAL-WEDGE: cancels a pending approval once the run has had NO listener for a
 * grace window (approval-listener-watch.js), so a closed tab can no longer wedge the SDK
 * generator until the hard ceiling. Returns a detach function, or null (see watchListenerLoss).
 */
function watchApprovalListenerLoss(requestId, writer, sessionKey, options = {}) {
  const { graceMs = APPROVAL_LISTENER_LOSS_GRACE_MS } = options;
  return watchListenerLoss(writer, sessionKey, () => {
    if (settleToolApproval(requestId, { allow: false, cancelled: true })) {
      console.log(
        `[SEC-APPROVAL] cancelled pending approval requestId=${requestId} `
        + `session=${sessionKey || 'none'} reason=no-listener-left graceMs=${graceMs}`
      );
    }
  }, graceMs);
}

/** Normalizes an identity to a comparable string, or null when absent. */
function normalizeApprovalIdentity(value) {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  return String(value);
}

/**
 * B-SEC-APPROVAL-OWNERSHIP — the authorization core for a tool-approval answer.
 *
 * A `claude-permission-response` used to be applied to whatever `requestId` it
 * named, with NO ownership check whatsoever, which made three things possible
 * for any authenticated socket that learned a requestId (and
 * `get-pending-permissions` handed those out for any active session):
 *   1. approving/denying another user's tool prompt;
 *   2. `updatedInput` — the SDK executes `decision.updatedInput ?? input`, so the
 *      attacker's payload REPLACES the model's tool input (e.g. the Bash command
 *      the user is being asked to confirm);
 *   3. `rememberEntry` — pushed into the run's `allowedTools`, permanently
 *      auto-approving a tool (e.g. `Bash`) for the rest of the session.
 *
 * Roles:
 *   - OWNER (the JWT identity that spawned the run, captured when the prompt was
 *     created): full decision, `updatedInput`/`rememberEntry` honoured — this is
 *     the UI's legitimate "edit before approving" / "always allow" feature.
 *   - COLLABORATOR (ADR-173 P5: a shared writer of that session, rechecked with
 *     isSharedSessionWriter at answer time — a participant row alone no longer
 *     qualifies): may only ALLOW or DENY. `updatedInput` and `rememberEntry` are
 *     STRIPPED, so another member can unblock a prompt but can never rewrite what
 *     runs nor widen the session's standing permissions.
 *   - STRANGER: refused outright; the approval stays pending for its real owner.
 *
 * Identity comparison is string-normalized, so a deployment with no identities at
 * all (single-user / unauthenticated, owner === requester === null) behaves
 * exactly as before. Pure function — no I/O, no mutation of the input decision —
 * exported for unit tests.
 *
 * @param {object} params
 * @param {string|number|null} params.ownerUserId Identity captured at prompt creation.
 * @param {string|number|null} params.requesterUserId JWT identity of the answering socket.
 * @param {boolean|(() => boolean)} [params.isCollaborator] Session-membership predicate,
 *   evaluated ONLY when the requester is not the owner (so the database is never
 *   touched on the hot owner path).
 * @param {object} params.decision Raw decision payload from the transport.
 * @returns {{ allowed: boolean, role: 'owner'|'collaborator'|'stranger', decision: object|null }}
 */
function authorizeApprovalDecision({ ownerUserId, requesterUserId, isCollaborator = false, decision }) {
  const safeDecision = decision && typeof decision === 'object' ? decision : {};
  const owner = normalizeApprovalIdentity(ownerUserId);
  const requester = normalizeApprovalIdentity(requesterUserId);

  if (owner === requester) {
    return { allowed: true, role: 'owner', decision: safeDecision };
  }

  const collaborator =
    typeof isCollaborator === 'function' ? isCollaborator() === true : isCollaborator === true;
  if (!collaborator) {
    return { allowed: false, role: 'stranger', decision: null };
  }

  // Strip the two privileged fields; everything else (allow/message) passes.
  const { updatedInput: _droppedInput, rememberEntry: _droppedRemember, ...rest } = safeDecision;
  return { allowed: true, role: 'collaborator', decision: rest };
}

/**
 * T-1903 and ADR-173 P5 on an authorized verdict (mutated in place):
 *   - an external-identity (mcp__*) prompt, an AskUserQuestion prompt (M-c) and a
 *     plan approval (ExitPlanMode) belong to the turn STARTER alone;
 *   - any other admitted (collaborator) answer is allow/deny only, its deny text
 *     capped and prefixed with the author's name.
 */
function applyStarterRules(resolver, verdict, requesterUserId) {
  if (isStarterOnlyTool(resolver._toolName) && verdict.role !== 'owner') verdict.allowed = false;
  if (verdict.allowed && verdict.role === 'collaborator') {
    verdict.decision = boundNonStarterDecision(verdict.decision ?? {}, memberDisplayName(requesterUserId));
  }
}

/** ADR-173 P5: audits a non-starter's answer and every answer to an external-identity prompt. */
function auditApprovalAnswer(resolver, requestId, verdict, requesterUserId) {
  const sessionId = resolver._sessionId ?? null;
  const externalIdentity = isExternalIdentityTool(resolver._toolName);
  if (!sessionId || (verdict.role === 'owner' && !externalIdentity)) return;
  const allow = verdict.allowed && verdict.decision?.allow === true;
  auditSharedTurn('shared_turn_approval', requesterUserId, {
    sessionId, requestId, toolName: resolver._toolName ?? null, externalIdentity,
    starterUserId: resolver._ownerUserId ?? null, admitted: verdict.allowed, allow,
    textSha256: verdict.allowed && !allow ? hashDecisionText(verdict.decision?.message) : null,
  });
}

/**
 * Client-facing entry point for answering a tool-approval prompt. Enforces
 * {@link authorizeApprovalDecision} before the decision can reach the waiting
 * SDK callback. `decision.requesterUserId` is stamped by the websocket layer
 * from the JWT-authenticated socket — never read from the client payload.
 */
function resolveToolApproval(requestId, decision) {
  const resolver = pendingToolApprovals.get(requestId);
  if (!resolver) {
    return { resolved: false, sessionId: null };
  }

  const payload = decision && typeof decision === 'object' ? decision : {};
  const requesterUserId = payload.requesterUserId ?? null;
  const sessionId = resolver._sessionId ?? null;

  // ADR-219 qa M5, T-2276: a prompt raised by a relay delivery turn is answered by the run's
  // user (the sender), or allowed/denied by the session's owner while he belongs to its project; no other co-writer.
  const peerTurn = Boolean(sessionId) && peerDeliverySessions.has(sessionId);
  const verdict = authorizeApprovalDecision({
    ownerUserId: resolver._ownerUserId ?? null,
    requesterUserId,
    isCollaborator: () => isSharedTurnWriter(sessionId, requesterUserId) && (!peerTurn || isSessionOwnerNow(sessionId, requesterUserId)),
    decision: payload,
  });
  applyStarterRules(resolver, verdict, requesterUserId);
  auditApprovalAnswer(resolver, requestId, verdict, requesterUserId);

  // ADR-219 P2 (qa م-4): every answer to a prompt of a relay delivery turn is recorded
  // with the answering member and credential kind (never the message text).
  if (peerTurn) {
    recordPeerPromptDecision({ sessionId, requestId, toolName: resolver._toolName ?? null, allowed: verdict.allowed,
      allow: verdict.allowed ? Boolean(verdict.decision?.allow ?? payload.allow) : false,
      requesterUserId, requesterAuthKind: payload.requesterAuthKind ?? null, ownerUserId: resolver._ownerUserId ?? null });
  }

  if (!verdict.allowed) {
    console.warn(
      `[SEC-APPROVAL] refused foreign permission response requestId=${requestId} `
      + `session=${sessionId || 'none'} owner=${JSON.stringify(resolver._ownerUserId ?? null)} `
      + `requester=${JSON.stringify(requesterUserId)}`
    );
    return { resolved: false, sessionId };
  }

  if (verdict.role === 'collaborator') {
    console.log(
      `[SEC-APPROVAL] collaborator answered requestId=${requestId} session=${sessionId || 'none'} `
      + `requester=${JSON.stringify(requesterUserId)} (updatedInput/rememberEntry stripped)`
    );
  }

  // ADR-210: an answer built from a masked view must not feed `[masked:…]`
  // text to the model — keep the recorded input, take only the user's answers.
  if (verdict.decision && typeof verdict.decision === 'object' && 'updatedInput' in verdict.decision) {
    verdict.decision = {
      ...verdict.decision,
      updatedInput: restoreMaskedUpdatedInput(verdict.decision.updatedInput, resolver._input),
    };
  }
  resolver(verdict.decision);
  return { resolved: true, sessionId };
}

// Match stored permission entries against a tool + input combo.
// This only supports exact tool names and the Bash(command:*) shorthand
// used by the UI; it intentionally does not implement full glob semantics,
// introduced to stay consistent with the UI's "Allow rule" format.
function matchesToolPermission(entry, toolName, input) {
  if (!entry || !toolName) {
    return false;
  }

  if (entry === toolName) {
    return true;
  }

  const bashMatch = entry.match(/^Bash\((.+):\*\)$/);
  if (toolName === 'Bash' && bashMatch) {
    const allowedPrefix = bashMatch[1];
    let command = '';

    if (typeof input === 'string') {
      command = input.trim();
    } else if (input && typeof input === 'object' && typeof input.command === 'string') {
      command = input.command.trim();
    }

    if (!command) {
      return false;
    }

    return command.startsWith(allowedPrefix);
  }

  return false;
}

/**
 * Builds the set of model values the send path will accept.
 *
 * Union of the LIVE/cached dynamic Claude catalog (same source the picker reads)
 * and the static {@link CLAUDE_FALLBACK_MODELS} OPTIONS as a safety net. The
 * static list alone does NOT contain dynamically-discovered models (e.g.
 * `claude-opus-4-9`), so validating against it rejected real picker selections
 * and coerced them to default. Including the dynamic catalog fixes that while
 * keeping the static list as a floor for when the catalog is unavailable.
 *
 * Pure/synchronous: it accepts an already-resolved catalog definition (the
 * caller pulls it from the cached, non-blocking SWR layer) so the hot send path
 * never awaits a live probe here.
 *
 * @param {ProviderModelsDefinition|null|undefined} catalog - Dynamic catalog
 *   (e.g. from providerModelsService.getProviderModels('claude')). May be null
 *   when the catalog is unavailable; only the static list is used then.
 * @returns {Set<string>} Valid model values.
 */
function buildValidClaudeModelValues(catalog) {
  const values = new Set();
  // Static safety net first — always valid even if the catalog is empty/broken.
  for (const option of CLAUDE_FALLBACK_MODELS.OPTIONS) {
    if (option && typeof option.value === 'string') {
      values.add(option.value);
    }
  }
  // Dynamic catalog (the live/stored source the picker uses), if available.
  const dynamicOptions = Array.isArray(catalog?.OPTIONS) ? catalog.OPTIONS : [];
  for (const option of dynamicOptions) {
    if (option && typeof option.value === 'string') {
      values.add(option.value);
    }
  }
  return values;
}

/**
 * Lazy model-discovery backstop (B-MODEL-DISCOVERY): detects, from a streamed SDK
 * message, that the model this run launched with is not actually usable for the
 * account — i.e. it was advertised by the authenticated catalog but Anthropic has
 * not enabled it. The SDK surfaces this two ways:
 *   - an `assistant` message whose `error` is 'model_not_found'
 *     (SDKAssistantMessageError union), or
 *   - a `result` message carrying `api_error_status === 404`
 *     (HTTP 404 from the models endpoint; present on SDKResultSuccess).
 * Pure read — it inspects the message only and returns a boolean. It never
 * mutates the message, the stream, the registry, or any session state, so it is
 * safe to call inside the B-80 send loop alongside the existing result/token
 * inspection. When true, the caller records the offending model in the per-user
 * broken-models store so the catalog hides it next time.
 *
 * @param {Object} message - One streamed SDK message.
 * @returns {boolean} True when the message signals the run's model is unreleased.
 */
function isUnreleasedModelFailure(message) {
  if (!message || typeof message !== 'object') {
    return false;
  }
  if (message.type === 'assistant' && message.error === 'model_not_found') {
    return true;
  }
  if (message.type === 'result' && message.api_error_status === 404) {
    return true;
  }
  return false;
}

/**
 * Effort levels natively accepted by the Agent SDK `Options.effort` field
 * (EffortLevel in @anthropic-ai/claude-agent-sdk sdk.d.ts). The SDK forwards
 * the value verbatim to the CLI as `--effort <level>`.
 */
const SDK_EFFORT_LEVELS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

/**
 * UI-contract values that are NOT SDK effort levels but are part of the
 * terminal `/effort` vocabulary:
 *  - 'auto'      → "use the model's default effort" → omit the SDK option.
 *  - 'ultracode' → the UI's maximum-intensity mode (intensity 4). It is NOT a
 *    value the SDK `Options.effort` type accepts, and the underlying CLI does
 *    not recognize 'ultracode' as an effort level either (its effort vocabulary
 *    is low|medium|high|xhigh|max). 'ultracode' is two things at once:
 *      1. Maximum reasoning effort — mapped here to the SDK level 'max' (the
 *         true ceiling, intensity 4; previously this was downgraded to 'xhigh',
 *         which made ultracode indistinguishable from the xhigh mode).
 *      2. The CLI's prompt-keyword super-modes ("deeper reasoning" + "multi-agent
 *         workflow orchestration"), which the SDK `effort` field cannot express.
 *         The CLI activates these from magic keywords in the prompt text (it
 *         scans for /\bultrathink\b/i and /\bultrawork\b/i). That half is applied
 *         in runClaudeSDKQuery via maybeApplyUltracodeKeywords(), keyed off
 *         resolveEffortLevel(...).alias === 'ultracode'.
 */
const EFFORT_ALIASES = new Map([
  ['auto', null],
  ['ultracode', 'max'],
]);

/**
 * Magic keywords the Claude Code CLI scans for in the prompt text to activate
 * its highest-tier session behaviors — the half of "ultracode" that the SDK
 * `Options.effort` field cannot carry:
 *   - 'ultrathink' → "Deeper reasoning requested for this turn" (max extended thinking).
 *   - 'ultrawork'  → "Multi-agent workflow requested for this turn" (the CLI is
 *     instructed to use the Workflow tool / dynamic-workflow orchestration).
 * Verified against the bundled CLI binary's keyword detectors (`/\bultrathink\b/i`,
 * `/\bultrawork\b/i`). Both are appended on their own line, separated from the
 * user's prompt, so the words are detected without colliding with prompt text.
 */
const ULTRACODE_PROMPT_KEYWORDS = 'ultrathink ultrawork';

/**
 * Appends the ultracode CLI keywords to the prompt when the UI requested the
 * 'ultracode' effort mode. Mirrors how the terminal `/effort ultracode` flow
 * surfaces those keywords to the CLI. No-op (returns the command unchanged) for
 * every other effort value, so normal prompts are never mutated.
 *
 * @param {string} command - The (possibly image-annotated) prompt text.
 * @param {unknown} effortValue - Raw `effort` field from the chat options.
 * @returns {string} The prompt, with the ultracode keywords appended when applicable.
 */
function maybeApplyUltracodeKeywords(command, effortValue) {
  const { alias } = resolveEffortLevel(effortValue);
  if (alias !== 'ultracode') {
    return command;
  }
  const base = typeof command === 'string' ? command : '';
  // Separate the keywords onto their own line so word-boundary detection in the
  // CLI fires cleanly regardless of how the user's prompt ends.
  return base ? `${base}\n\n${ULTRACODE_PROMPT_KEYWORDS}` : ULTRACODE_PROMPT_KEYWORDS;
}

/**
 * Validates a UI-supplied effort value against the allowlist and resolves it
 * to an SDK-compatible level.
 *
 * @param {unknown} value - Raw `effort` field from the chat message options.
 * @returns {{ level: string|null, alias: string|null, rejected: string|null }}
 *   level    - SDK effort level to apply, or null to omit the option.
 *   alias    - The original alias when a mapping occurred (e.g. 'ultracode').
 *   rejected - The original value when it was not in the allowlist (safe-ignore).
 */
function resolveEffortLevel(value) {
  if (typeof value !== 'string') {
    return { level: null, alias: null, rejected: null };
  }
  const requested = value.trim().toLowerCase();
  if (requested === '') {
    return { level: null, alias: null, rejected: null };
  }
  if (SDK_EFFORT_LEVELS.has(requested)) {
    return { level: requested, alias: null, rejected: null };
  }
  if (EFFORT_ALIASES.has(requested)) {
    return { level: EFFORT_ALIASES.get(requested), alias: requested, rejected: null };
  }
  return { level: null, alias: null, rejected: requested };
}

/**
 * Maps CLI options to SDK-compatible options format
 * @param {Object} options - CLI options
 * @param {Set<string>} [validModelValues] - Set of accepted model values. When
 *   provided (by queryClaudeSDK), it is the union of the dynamic Claude catalog
 *   and the static fallback list. When omitted, validation falls back to the
 *   static CLAUDE_FALLBACK_MODELS.OPTIONS only (preserves prior behavior and
 *   keeps the function usable standalone, e.g. in unit tests).
 * @returns {Object} SDK-compatible options
 */
/** Marks SDK options whose `default` permission mode was not an explicit choice. */
const IMPLICIT_PERMISSION_MODE = Symbol('implicitPermissionMode');

/**
 * T-2071 (qa M5): for an implicit `default`, the permission mode becomes the
 * settings' `permissions.defaultMode` the spawn loads (as the CLI itself did before
 * nassaj passed the mode always). Explicit choices and the parity path are untouched.
 * @param {object} sdkOptions - options from mapCliOptionsToSDK, final env applied
 * @param {{ managedSettingsDir?: string }} [ctx] - test seam
 * @returns {object} the same options
 */
function applySettingsPermissionMode(sdkOptions, ctx = {}) {
  if (!sdkOptions?.[IMPLICIT_PERMISSION_MODE]) return sdkOptions;
  const settingsMode = resolveSettingsDefaultMode(sdkOptions.env || process.env, sdkOptions.cwd, ctx);
  if (settingsMode) sdkOptions.permissionMode = settingsMode;
  return sdkOptions;
}

function mapCliOptionsToSDK(options = {}, validModelValues) {
  const { sessionId, cwd, toolsSettings } = options;
  // B-1707: the shared resolver other harnesses reuse (owner ruling 2026-10-28).
  const {
    parityEnforced,
    requested: permissionMode,
    mode: requestedMode,
  } = resolveClaudeRequestedPermissionMode(options);

  const sdkOptions = {};

  // Forward all host env vars (e.g. ANTHROPIC_BASE_URL) to the subprocess.
  // Since SDK 0.2.113, options.env replaces process.env instead of overlaying it.
  //
  // Vendor-resilience iron rule (fail-closed): before forwarding, refuse to spawn
  // if ANTHROPIC_BASE_URL points the Claude/Anthropic path at a non-approved host.
  // No-op when unset (default Anthropic). See anthropic-base-url-guard.js. The
  // final env is re-validated at the spawn site below after per-user isolation,
  // since that step also carries the host env through.
  assertAnthropicBaseUrlAllowed(process.env);
  sdkOptions.env = { ...process.env };

  // Coordination limits are per spawn, never process-wide policy. Write every
  // key in every case so a PM2/shell environment cannot silently widen a turn.
  // Unknown client input fails closed to the direct profile.
  // القيم مقيسة على CLI 2.1.226، لا مقدَّرة. حارس العمق في الثنائية `if (m >= h) throw`
  // ورتبةُ المنسّق صفر — فالعمق 1 يُبقي تفويضَ المنسّق مفتوحاً ويمنع الوكيلَ من
  // التعشيش، والعمق 2 يسمح بدرجةٍ واحدة أعمق. وكان `delegate_review` عند 3 وهو
  // افتراضُ الـCLI نفسه، أي صفرُ أثرٍ ووعدٌ بحدٍّ لا يُفرَض (فيتو qa-critic 2026-08-10).
  //
  // `direct` و`delegate` يتساويان عمقاً **عمداً**: الفارق بينهما نصٌّ محقون لا إنفاذ،
  // وهو مقيسٌ ومعلَن في التصميم — لا تُضِف لهما فرقاً وهمياً هنا.
  //
  // ولا يُضبط `CLAUDE_CODE_MAX_SUBAGENTS_PER_SESSION`: مسحُ الثنائية لا يجد له قارئاً
  // وظيفياً (ثلاث ورودات كلها قوائم أسماء)، بخلاف نظيره MAX_WEB_SEARCHES_PER_SESSION
  // الذي له قارئ صريح. ضبطُ اسمٍ لا يقرؤه أحد هو بعينه B-548.
  const coordinationProfiles = {
    direct: { depth: '1', concurrent: '20' },
    delegate: { depth: '1', concurrent: '20' },
    delegate_review: { depth: '2', concurrent: '20' },
  };
  const coordinationLevel = Object.hasOwn(coordinationProfiles, options.coordinationLevel)
    ? options.coordinationLevel
    : 'direct';
  const coordinationProfile = claudeDelegationProfile(coordinationLevel);
  sdkOptions.env.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH = coordinationProfile.depth;
  sdkOptions.env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS = coordinationProfile.concurrent;

  // The harness registry (T-1873) resolves the one claude the terminal runs; the
  // SDK never falls back to a bundled or PATH-found copy.
  sdkOptions.pathToClaudeCodeExecutable = resolveHarnessBinary('claude');

  // Map working directory
  if (cwd) {
    sdkOptions.cwd = cwd;
  }

  // T-2071: always explicit, 'default' included. Left out, the CLI picks its own
  // default, which differs between versions (`auto` on 2.1.285, `default` on 2.1.302).
  // skipPermissions (outside plan) and parity already lifted this to bypassPermissions.
  sdkOptions.permissionMode = requestedMode;

  // Map tool settings
  const settings = toolsSettings || {
    allowedTools: [],
    disallowedTools: [],
    skipPermissions: false
  };

  if (parityEnforced) {
    sdkOptions.allowDangerouslySkipPermissions = true;
  }

  let allowedTools = [...(settings.allowedTools || [])];

  // Delegation must never depend on a permission round-trip.
  //
  // NOTE — this allow-listing was NOT the cure for the phantom "the user doesn't
  // want to proceed" refusals; the earlier diagnosis recorded here was wrong and
  // the refusals continued after it shipped. The real cause is the control stream
  // closing at the first `result` (see the B-117 block in queryClaudeSDK): the
  // tool is cancelled at ENTRY, before any permission check, because its
  // PreToolUse SDK-callback hook cannot be run. That is fixed by the streaming
  // prompt, not here.
  //
  // What this still buys: Task/Agent answer from a settings rule instead of a
  // round-trip, which matches the policy already declared in managed-settings
  // (`Agent(*)`), and it does NOT widen what a subagent may then do — the child
  // runs under its own permission gates. Both spellings are listed because the
  // tool name varies across SDK versions (the codebase already checks for either
  // — see the PreToolUse matcher below).
  if (!parityEnforced) {
    for (const tool of ['Task', 'Agent']) {
      if (!allowedTools.includes(tool)) allowedTools.push(tool);
    }
  }

  // Add plan mode default tools
  if (permissionMode === 'plan') {
    const planModeTools = ['Read', 'Task', 'exit_plan_mode', 'TodoRead', 'TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskGet', 'TaskList', 'WebFetch', 'WebSearch'];
    for (const tool of planModeTools) {
      if (!allowedTools.includes(tool)) {
        allowedTools.push(tool);
      }
    }
  }

  sdkOptions.allowedTools = allowedTools;

  // T-2071 (qa M5): `default` from the composer is its own default, not a choice;
  // the run then follows the settings' permissions.defaultMode (applied once the
  // final spawn env is known, see applySettingsPermissionMode). A symbol key, so
  // the SDK never sees it.
  if (!parityEnforced && sdkOptions.permissionMode === 'default') {
    sdkOptions[IMPLICIT_PERMISSION_MODE] = true;
  }

  // Use the tools preset to make all default built-in tools available (including AskUserQuestion).
  // This was introduced in SDK 0.1.57. Omitting this preserves existing behavior (all tools available),
  // but being explicit ensures forward compatibility and clarity.
  sdkOptions.tools = { type: 'preset', preset: 'claude_code' };

  sdkOptions.disallowedTools = parityEnforced
    ? [...new Set([...(settings.disallowedTools || []), 'Task', 'Agent'])]
    : (settings.disallowedTools || []);

  // Map model with validation against the accepted-model set.
  // The set is the union of the LIVE/cached dynamic Claude catalog (same source
  // the picker reads, e.g. claude-opus-4-9) and the static CLAUDE_FALLBACK_MODELS
  // safety net. queryClaudeSDK passes it in from the cached SWR layer; when it is
  // omitted (e.g. standalone/unit callers) we fall back to the static list only.
  // Any value not in the set (the UI's "auto" sentinel, empty, whitespace, a
  // truly unknown string) is rejected by the SDK, so we coerce it to the provider
  // default here and emit a non-silent warning (no silent substitution).
  const acceptedModels = validModelValues instanceof Set && validModelValues.size > 0
    ? validModelValues
    : buildValidClaudeModelValues(null);
  const requested = typeof options.model === 'string' ? options.model.trim() : '';
  const isKnownModel = requested !== '' && acceptedModels.has(requested);
  if (isKnownModel) {
    sdkOptions.model = requested;
  } else {
    sdkOptions.model = CLAUDE_FALLBACK_MODELS.DEFAULT;
    // A vendor id on an engine-driven run is EXPECTED here and is restored right
    // before the request (see the injectedHosts block in runClaudeSDKQuery), so
    // warning about it announces a substitution that does not happen — a false
    // trail for the next person debugging an engine run.
    if (requested && !options.engineProvider && !isLocalModelId(requested)) {
      const sessionTag = sessionId ? ` [session=${sessionId}]` : '';
      const userTag = options.userId ? ` [user=${options.userId}]` : '';
      console.warn(
        `model "${requested}" not in CLAUDE OPTIONS; falling back to "${CLAUDE_FALLBACK_MODELS.DEFAULT}"${sessionTag}${userTag}`
      );
    }
  }
  // Model logged at query start below

  // Map effort (B: structured effort field from the UI, same path as model).
  // Allowlist: low|medium|high|xhigh|max (SDK EffortLevel) plus the UI aliases
  // 'auto' (omit → model default) and 'ultracode' (mapped to 'max' — the SDK
  // ceiling, intensity 4). The "deeper reasoning + multi-agent workflow" half of
  // ultracode is applied separately in runClaudeSDKQuery via prompt keywords,
  // because the SDK Options.effort field cannot express it. Anything else is
  // ignored safely with a non-silent warning — never forwarded to the SDK.
  const { level: effortLevel, alias: effortAlias, rejected: rejectedEffort } =
    resolveEffortLevel(options.effort);
  if (effortLevel) {
    sdkOptions.effort = effortLevel;
    if (effortAlias) {
      console.warn(
        `effort "${effortAlias}" mapped to SDK level "${effortLevel}" (alias outside SDK EffortLevel)`
      );
    }
  } else if (rejectedEffort) {
    const sessionTag = sessionId ? ` [session=${sessionId}]` : '';
    console.warn(
      `effort "${rejectedEffort}" not in allowlist (low|medium|high|xhigh|max|ultracode|auto); ignoring${sessionTag}`
    );
  }

  // Map system prompt configuration
  sdkOptions.systemPrompt = {
    type: 'preset',
    preset: 'claude_code',  // Required to use CLAUDE.md
    append: getRuntimeInstructions(coordinationLevel),
  };

  // Map setting sources for CLAUDE.md loading
  // This loads CLAUDE.md from project, user (~/.config/claude/CLAUDE.md), and local directories
  sdkOptions.settingSources = ['project', 'user', 'local'];

  // Map resume session
  if (sessionId) {
    sdkOptions.resume = sessionId;
  }

  return sdkOptions;
}

/**
 * Probes the Claude Agent SDK for its built-in slash commands.
 *
 * Uses a streaming-input (async generator) `query` that NEVER yields a turn:
 * `supportedCommands()` is a control request that the SDK answers from the
 * init handshake alone — no model call, no token cost, no user input. We then
 * `interrupt()` and let the never-resolving generator be GC'd so the SDK child
 * process tears down immediately.
 *
 * Guarantees:
 *  - No turn/prompt is ever sent (the generator awaits a release promise and
 *    only ends after cleanup — it yields nothing before then).
 *  - Hard timeout (default 4s): on overrun we interrupt and resolve `null`.
 *  - Every error path swallows and returns `null` (never throws upward).
 *  - The SDK process is always interrupted/released, even on error/timeout, so
 *    no child process leaks.
 *
 * @param {Object} [context] - Optional context. `userId` selects the per-user
 *   Claude config dir via resolveProviderEnv; `cwd` sets the working directory.
 * @returns {Promise<Array<{name:string,description?:string,aliases?:string[],argumentHint?:string}>|null>}
 *   Normalized command list, or `null` on any failure/timeout/old SDK.
 */
/** ADR-219 D1: `settings` for a spawn that is not a chat run (probe, side query). */
function peerRelaySpawnSettings() {
  return relaySdkSpawnOptions(relayModeNow(readActiveMemberCount()));
}

/**
 * ADR-219: per-run relay options. Relay mode adds `crossSessionInbound: refuse`;
 * a peer delivery turn adds the per-turn USD cap and disallows the scheduling
 * tools for the life of the query (ح-1, ح-2 a).
 */
function applyPeerRelayOptions(sdkOptions, peerRun, peerDelivery) {
  const settings = relaySdkSettings(peerRun.relayMode);
  if (settings) sdkOptions.settings = { ...settings };
  if (!peerDelivery) return;
  sdkOptions.maxBudgetUsd = peerDelivery.maxBudgetUsd;
  sdkOptions.disallowedTools = [...new Set([...(sdkOptions.disallowedTools || []), ...peerDelivery.disallowedTools])];
}

/**
 * ADR-219: with no hook to route them, a relay-mode run loses the session tools
 * (a delivery turn already disallows the scheduling tools).
 */
function denyPeerToolsWithoutHook(sdkOptions) {
  const tools = ['SendMessage', 'ListAgents', 'ListPeers', SESSION_CONTROL_TOOL];
  sdkOptions.disallowedTools = [...new Set([...(sdkOptions.disallowedTools || []), ...tools])];
}

async function probeClaudeBuiltInCommands(context = {}) {
  assertHarnessNotUpdating('claude');
  const { userId = null, cwd = null } = context;
  const PROBE_TIMEOUT_MS = 4000;

  // Controls the async generator's lifetime. The generator awaits this promise
  // and yields nothing, so no turn is ever produced. Resolving it ends the
  // generator (after we've already pulled supportedCommands()).
  let releaseGenerator;
  const releasePromise = new Promise((resolve) => {
    releaseGenerator = resolve;
  });

  // A streaming-input prompt: an async generator that emits zero turns.
  async function* emptyPromptStream() {
    await releasePromise;
    // Intentionally yields nothing — keeps the session in streaming-input mode
    // without sending any user message to the model.
  }

  let queryInstance = null;
  let timeoutHandle = null;

  // Resolve env the same way the live chat path does so the probe runs under
  // the correct Claude config dir / credentials (no elevated privileges).
  // ADR-152 A1 §3.4: a resolver error never falls back to the operator's env —
  // the probe answers null (degraded catalog) and spawns nothing.
  let probeEnv;
  try {
    // ADR-273 READ: the tree the member's Claude turn runs on (their current choice).
    probeEnv = resolveProviderEnv(userId, 'claude', { ...process.env }, 'chat',
      { credential: resolveCredentialChoice({ user: userId, unit: 'claude' }) });
  } catch (error) {
    console.warn('[claude-sdk] built-in commands probe refused: no credential environment', {
      code: error?.code ?? null,
    });
    return null;
  }

  const cleanup = async () => {
    if (timeoutHandle) {
      clearTimeout(timeoutHandle);
      timeoutHandle = null;
    }
    // Release the generator so it completes and the SDK can shut down.
    if (releaseGenerator) {
      releaseGenerator();
      releaseGenerator = null;
    }
    if (queryInstance && typeof queryInstance.interrupt === 'function') {
      try {
        await queryInstance.interrupt();
      } catch {
        // Interrupt failures are non-fatal — the released generator + GC still
        // tears the process down.
      }
    }
  };

  try {
    const sdkOptions = {
      env: probeEnv,
      pathToClaudeCodeExecutable: resolveHarnessBinary('claude'),
      // No tools/prompt/model work happens; keep options minimal & deterministic.
      systemPrompt: { type: 'preset', preset: 'claude_code' },
      ...peerRelaySpawnSettings(),
    };
    if (cwd) {
      sdkOptions.cwd = cwd;
    }

    // Iron-rule guard: this probe also spawns the Claude/Anthropic subprocess,
    // so fail-closed if ANTHROPIC_BASE_URL targets a non-approved host. No-op
    // when unset (default Anthropic). B-1764: also every settings file the CLI
    // loads at the probe's cwd (managed, user, project, local).
    await assertClaudeSpawnEnvAllowed(sdkOptions.env, { cwd: sdkOptions.cwd ?? null });

    // T-897: cage this probe's Claude spawn too (flag OFF ⇒ undefined ⇒ unset).
    const cagedProbeSpawn = buildCagedSdkSpawn({ userId, cwd: cwd ?? null });
    if (cagedProbeSpawn) {
      sdkOptions.spawnClaudeCodeProcess = cagedProbeSpawn;
    }

    queryInstance = query({
      prompt: emptyPromptStream(),
      options: sdkOptions,
    });

    const commandsPromise = queryInstance.supportedCommands();

    const timeoutPromise = new Promise((resolve) => {
      timeoutHandle = setTimeout(() => resolve('__probe_timeout__'), PROBE_TIMEOUT_MS);
    });

    const result = await Promise.race([commandsPromise, timeoutPromise]);

    if (result === '__probe_timeout__' || !Array.isArray(result)) {
      return null;
    }

    // Normalize to the shape the route merges. Drop entries without a name.
    return result
      .filter((cmd) => cmd && typeof cmd.name === 'string' && cmd.name.length > 0)
      .map((cmd) => ({
        name: cmd.name,
        description: typeof cmd.description === 'string' ? cmd.description : '',
        ...(Array.isArray(cmd.aliases) && cmd.aliases.length > 0 ? { aliases: cmd.aliases } : {}),
        ...(typeof cmd.argumentHint === 'string' && cmd.argumentHint
          ? { argumentHint: cmd.argumentHint }
          : {}),
      }));
  } catch {
    // Any failure (old SDK without supportedCommands, spawn error, etc.) → null.
    return null;
  } finally {
    await cleanup();
  }
}

/** Runs the Claude command-catalog subprocess under its own ADR-134 permit. */
async function getClaudeBuiltInCommands(context = {}) {
  return runAuthorizedProviderCatalog(
    'claude',
    context?.userId ?? null,
    context?.authenticatedPrincipal,
    () => probeClaudeBuiltInCommands(context),
  );
}

// ── /btw side query (T-881, ADR "البديل 2") ─────────────────────────────────
// A TRANSIENT, read-only "by the way" question answered against a LIVE session's
// conversation WITHOUT touching the live stream. It FORKS the resumed session via
// the SDK (`resume` + `forkSession:true`) so neither the original `<liveSid>.jsonl`
// nor the live run is ever disturbed, streams the answer straight back to the
// requesting socket, and is NEVER registered in `activeSessions` — so the drain
// count, the ghost-detach sweep and the WebSocketWriter fan-out mirrors never see
// it. This is deliberately a sibling of getClaudeBuiltInCommands (an ephemeral,
// non-registered query), NOT of runClaudeSDKQuery (the live, registered stream).
//
// qa-critic gate mapping (C1–C5):
//   C1 — HARD gate: `resume` + `forkSession:true` ONLY. A bare `resume` would
//        append this turn to `<liveSid>.jsonl` AND overwrite the live
//        `activeSessions[liveSid]` writer. `persistSession:false` is layered on
//        top so the FORK writes nothing to disk at all (belt-and-suspenders; even
//        without it, forkSession routes writes to a NEW id, so the original is
//        never appended to).
//   C2 — no addSession(): the fork is a private query for THIS requester; it is
//        invisible to the drain-blocking set, ghost-detach and the mirror fan-out.
//        Output goes ONLY to the caller-supplied callbacks (the WS layer forwards
//        them to the requesting socket alone — no NormalizedMessage, no sessionId
//        key, so WebSocketWriter fan-out is structurally impossible).
//   C3 — env is rebuilt via resolveProviderEnv for the REQUESTING user (their own
//        Claude config dir / credentials, never the session owner's quota); the
//        Anthropic base-URL iron guard + engine-provider guard + settings-env
//        guard all run fail-closed before spawn; and a canUseTool ALLOWLIST wall
//        (A-2) admits only Read/Grep/Glob/NotebookRead, each confined to the root, and
//        denies every other tool — a read-only, project-scoped query.
//   C4 — resumeSessionAt := upToMessageId when the client pins one (the SDK
//        exposes Options.resumeSessionAt — re-verified in sdk.d.ts at 0.3.283).
//   C5 — the fork materialises from the LAST MESSAGE PERSISTED ON DISK in
//        `<liveSid>.jsonl`. A live turn still mid-flight (its half not yet flushed)
//        is NOT visible to the fork — the side answer reflects the conversation as
//        of the last saved message, not the in-progress one.
//
// A-2.1: a read-only side query may run ONLY these inspection tools. The answer
// can read files, grep and glob WITHIN the session's project, but nothing may
// write, execute, browse the web, or prompt interactively. This allowlist is the
// authoritative gate inside canUseTool below.
//
// NotebookRead (added 2026-07-29, owner-approved widening): a .ipynb is a file the
// fork could already Read as raw JSON — NotebookRead only renders the SAME bytes
// cell-by-cell. It reaches no new resource, no network and no execution, and it is
// path-confined exactly like Read (its `notebook_path`, see the REQUIRED-path map
// in confineBtwToolPathToProject). Net widening of the threat model: none.
//
// ⚠️ DELIBERATELY NOT ADDED — ReadMcpResource / ListMcpResources. They read a
// CONNECTED MCP SERVER, not the project: on this host that set includes external,
// credential-backed connectors (mail/drive/notes/accounting). Admitting them would
// hand a side query a data-egress path far WIDER than the WebFetch/WebSearch the
// design already refuses, while wearing a "read-only" label — and no path
// confinement applies to a `server`/`uri` pair. They stay denied, and are listed in
// BTW_DISALLOWED_TOOLS below so the exclusion is explicit rather than incidental.
const BTW_ALLOWED_TOOLS = ['Read', 'Grep', 'Glob', 'NotebookRead'];
const BTW_ALLOWED_TOOL_SET = new Set(BTW_ALLOWED_TOOLS);

// A-2.2 companions to the allowlist: HOW each allowed tool's target path is found,
// so confineBtwToolPathToProject can anchor it to the project root. A tool absent
// from BOTH tables is refused by that function even if it is allowlisted — the
// allowlist and the confinement map must be extended together, by construction.
const BTW_REQUIRED_PATH_FIELD = { Read: 'file_path', NotebookRead: 'notebook_path' };
const BTW_OPTIONAL_PATH_TOOLS = new Set(['Grep', 'Glob']);

// Mutating/execution/web tools refused outright at the config layer (read-only
// posture, C3 + A-2.1). WebFetch/WebSearch are denied here too so a /btw fork can
// never reach the network, and the MCP resource readers so it can never reach a
// connected server's data (see the note above). Belt-and-suspenders: even without
// this list the canUseTool allowlist would deny anything outside BTW_ALLOWED_TOOLS.
const BTW_DISALLOWED_TOOLS = [
  'Write', 'Edit', 'MultiEdit', 'NotebookEdit',
  'Bash', 'BashOutput', 'KillShell',
  'WebFetch', 'WebSearch',
  'ReadMcpResource', 'ListMcpResources',
];
// B-270/T-1045: the fork inherits the LIVE session context (its CLAUDE.md habits,
// its "delegate to Agent" reflex, its Bash usage). On a general question the model
// reaches for a tool OUTSIDE the read-only allowlist on its very first turn; the
// PreToolUse hook denies it, and with only 2 turns the fork exhausts its budget
// and returns an is_error result with no text (→ the bare "Side query failed." the
// owner saw). Ceilings raised to leave room for a legitimate read or two plus a
// final answer, still bounded so a fork can never run away:
//   - MAX_TURNS 2 → 8: one denied first attempt no longer starves the budget; the
//     model can issue one or two in-project Read/Grep/Glob calls (each ≈ a turn to
//     call + a turn to consume the result) and still emit a text answer.
//   - TIMEOUT 60s → 120s: a pure-text answer on a ~1.9MB session was measured at
//     56s; adding a legitimate file read plus a larger transcript needs headroom.
//     The client fallback timer (BTW_FALLBACK_TIMEOUT_MS = 20s) is cleared by the
//     `btw-accepted` frame sent BEFORE the fork spawns, so it does not cap this.
/**
 * Tools fenced off when the Claude body runs on a VENDOR ENGINE (T-1209).
 *
 * The same list `BTW_DISALLOWED_TOOLS` fences for a different reason, minus the
 * network reads: a side query is fenced because it must not act, whereas an
 * engine run is fenced because a light model's tool calls cannot be trusted to
 * be well-formed enough to act SAFELY. WebFetch/WebSearch are therefore left
 * available here — they read, and a garbled read costs only a turn.
 */
const ENGINE_FENCED_TOOLS = new Set([
  'Write', 'Edit', 'MultiEdit', 'NotebookEdit',
  'Bash', 'BashOutput', 'KillShell',
]);

/**
 * Is the engine write fence on? Default ON, and the flag exists to turn it OFF.
 *
 * Fail-safe rather than fail-open: the fence protects the working tree, and the
 * cost of being wrong is asymmetric — a needless denial wastes a turn and says
 * exactly why, whereas a needless permission can truncate a file. An operator
 * who has measured their engine and wants it to write sets
 * `NASSAJ_ENGINE_WRITE_FENCE=0`.
 *
 * Read per spawn, not cached at import: the operator may flip it without a
 * restart, and a module-level constant would silently ignore that.
 */
function isEngineWriteFenceEnabled() {
  const raw = String(process.env.NASSAJ_ENGINE_WRITE_FENCE ?? '').trim().toLowerCase();
  return raw !== '0' && raw !== 'false';
}

const BTW_MAX_TURNS = 8;
const BTW_DEFAULT_TIMEOUT_MS = 120000;

// B-270/T-1045: steering appended to the claude_code preset (the SDK supports
// `append` on a preset systemPrompt — re-verified at 0.3.283). It does NOT widen the fork's
// permissions (the allowlist + hook are unchanged and authoritative); it tells the
// model to answer from the conversation already in context and NOT to reach for the
// tools the cage hard-denies, so a general question no longer burns its whole turn
// budget on doomed Agent/Bash attempts.
const BTW_SIDE_QUERY_DIRECTIVE = [
  'SIDE-QUESTION MODE (this overrides the surrounding conversation for THIS reply).',
  'A one-off "by the way" (/btw) question has been opened about the CURRENT',
  'conversation while the main task keeps running elsewhere. For this single reply:',
  '- You are NOT continuing the task and you are NOT acting as the coordinator or any',
  '  agent. You do not launch, run, fix, deploy, or delegate anything. Even if the',
  '  question reads like an instruction to do work, treat it ONLY as a question to',
  '  answer in words.',
  '- Answer briefly and directly from the conversation already in context: a few',
  '  sentences, no preamble, no restating the question, then STOP.',
  '- The ONLY tools you may use are Read, Grep, Glob and NotebookRead, and ONLY inside',
  '  this project directory, and only to confirm a detail the transcript lacks. Use them',
  '  sparingly.',
  '- You MUST NOT use the Agent or Task tool (no subagents/delegation), MUST NOT run',
  '  Bash or any command, MUST NOT edit anything, and MUST NOT use the network. These',
  '  are hard-denied for a side query: every attempt is rejected and only burns your',
  '  small turn budget, so do not attempt them even once.',
  '- If the answer is not in context and an in-project read cannot find it, say so',
  '  briefly instead of reaching for any other tool.',
].join('\n');

// B-270/T-1045: the appended system directive alone was overpowered by a heavily
// delegation-primed live session (field repro: the fork tried the Agent tool anyway
// and hung to timeout). The LAST user message is the strongest, most recent signal
// the model weighs, so the question is also wrapped with a terse framing line —
// belt-and-suspenders steering, NOT a permission change.
function frameBtwPrompt(question) {
  return (
    '[/btw side question — answer briefly from the conversation context. Do NOT '
    + 'delegate (no Agent/Task), do NOT run commands (Bash) or edit/deploy anything; '
    + 'only Read/Grep/Glob/NotebookRead inside this project are available. Answer in '
    + 'words, then stop.]'
    + '\n\n'
    // ADR-219 (qa م-8): the side question is human text, so it can never carry a peer wrapper.
    + escapePeerWrapperTags(String(question ?? ''))
  );
}

/**
 * Resolve symlinks on the deepest EXISTING ancestor of an absolute path and
 * re-attach the trailing not-yet-existing components verbatim. This lets a real
 * (symlink-following) boundary check be applied even to paths that don't exist
 * yet — a Read of a not-created-yet file, or a Glob root — without falsely
 * rejecting them, while STILL resolving every symlink COMPONENT that does exist.
 *
 * @param {string} targetAbs Absolute (already path.resolve'd) path.
 * @returns {string|null} An absolute, symlink-resolved path, or null when the
 *   chain cannot be resolved safely (a permission / ELOOP error, or nothing on
 *   the chain exists). Callers MUST treat null as "refuse".
 */
function realpathBestEffort(targetAbs) {
  let current = targetAbs;
  const trailing = [];
  for (;;) {
    try {
      const real = realpathSync(current);
      return trailing.length ? path.join(real, ...trailing.reverse()) : real;
    } catch (err) {
      if (!err || err.code !== 'ENOENT') {
        // Non-ENOENT (EACCES, ELOOP, …) ⇒ cannot resolve safely ⇒ refuse.
        return null;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return null; // Reached the filesystem root with nothing existing.
      }
      trailing.push(path.basename(current));
      current = parent;
    }
  }
}

/**
 * A-2.2 path confinement for the /btw read-only tools. The fork may only inspect
 * paths INSIDE the session's project root:
 *   - Read         → input.file_path (required — no/blank path is denied)
 *   - NotebookRead → input.notebook_path (required — same rule as Read)
 *   - Grep/Glob    → input.path (optional; omitted/blank ⇒ resolved on the project
 *     cwd, so it is allowed)
 *   - anything else → DENIED (fail-closed; see the else branch)
 * A relative or omitted path resolves against the project root (allowed); an
 * ABSOLUTE path outside the root — or a relative path that climbs out with ".."
 * — is refused.
 *
 * B-171/T-920 (review condition 1): the boundary is enforced on the REAL,
 * symlink-resolved paths, not merely on path.resolve()'d strings. A lexical-only
 * check is bypassable — a symlink INSIDE the root that points OUT (e.g.
 * `<root>/link -> /etc`) resolves lexically to inside the root while the real
 * file is outside. So both the root and the candidate are run through realpath
 * (best-effort for not-yet-existing leaves) before the containment comparison,
 * closing symlink-traversal escapes without rejecting legitimate in-root reads
 * of paths that do not exist yet.
 *
 * @param {string} toolName
 * @param {any} input
 * @param {string} projectRoot  Absolute project root (the fork's cwd).
 * @returns {{ ok: true } | { ok: false, message: string }}
 */
function confineBtwToolPathToProject(toolName, input, projectRoot) {
  const rootAbs = path.resolve(projectRoot);
  let candidate;
  const requiredPathField = BTW_REQUIRED_PATH_FIELD[toolName];
  if (requiredPathField) {
    // Read → file_path, NotebookRead → notebook_path. The field names the ONE file
    // being opened, so it is mandatory: with nothing to confine we deny.
    candidate = input?.[requiredPathField];
    if (typeof candidate !== 'string' || candidate.trim() === '') {
      return {
        ok: false,
        message: `The /btw side query needs a ${requiredPathField} inside the project.`,
      };
    }
  } else if (BTW_OPTIONAL_PATH_TOOLS.has(toolName)) {
    // Grep / Glob: `path` is optional. Omitted/blank ⇒ search the project cwd.
    candidate = input?.path;
    if (
      candidate === undefined ||
      candidate === null ||
      (typeof candidate === 'string' && candidate.trim() === '')
    ) {
      return { ok: true };
    }
    if (typeof candidate !== 'string') {
      return { ok: false, message: 'The /btw side query received an invalid path.' };
    }
  } else {
    // Fail-closed: a tool this function does not know how to confine is REFUSED,
    // never waved through. Previously the optional-path branch was the catch-all,
    // so any newly allowlisted tool whose path lives under a different field would
    // have silently escaped confinement (an unconfined read of any file on the
    // host). Adding a tool to BTW_ALLOWED_TOOLS now REQUIRES declaring its path
    // field in one of the two tables above, or it simply cannot run.
    return { ok: false, message: 'The /btw side query cannot confine this tool to the project.' };
  }
  const resolved = path.isAbsolute(candidate)
    ? path.resolve(candidate)
    : path.resolve(rootAbs, candidate);
  // REAL confinement: compare symlink-resolved paths (see the note above). The
  // root must itself resolve (it is the live fork cwd); if it cannot, refuse.
  let rootReal;
  try {
    rootReal = realpathSync(rootAbs);
  } catch {
    return { ok: false, message: 'The /btw side query cannot resolve its project root.' };
  }
  const candidateReal = realpathBestEffort(resolved);
  if (
    candidateReal === null ||
    (candidateReal !== rootReal && !candidateReal.startsWith(rootReal + path.sep))
  ) {
    return { ok: false, message: 'The /btw side query cannot access paths outside its project.' };
  }
  return { ok: true };
}

/**
 * ADR-088: records the engine this spawn ACTUALLY ran with onto the session
 * row, from the resolved verdict — never from the client's request.
 *
 * Write discipline (all enforced in sessionsDb.setSessionEnginePin):
 *   - an ENGINE verdict may fill an unknown pin or upgrade an 'inferred' one;
 *   - an OFFICIAL verdict is recorded only for sessions BORN this spawn
 *     (`bornThisSpawn`) — an old NULL row is unknown, and a leaked official
 *     turn on it must never masquerade as ground truth (qa-critic حرج 1/2);
 *   - a lineage child (resume minted a NEW id) first inherits its parent's pin.
 */
function recordSessionEnginePin({ newSessionId, parentSessionId, engagedEngine, bornThisSpawn }) {
  try {
    if (parentSessionId && parentSessionId !== newSessionId) {
      const parentPin = sessionsDb.getSessionEnginePin(parentSessionId);
      if (parentPin?.engine) {
        sessionsDb.setSessionEnginePin(
          newSessionId,
          parentPin.engine,
          parentPin.source === PIN_SOURCE.INFERRED ? PIN_SOURCE.INFERRED : PIN_SOURCE.SERVER_VERDICT,
        );
        return;
      }
    }
    if (engagedEngine) {
      sessionsDb.setSessionEnginePin(newSessionId, engagedEngine, PIN_SOURCE.SERVER_VERDICT);
    } else if (bornThisSpawn) {
      sessionsDb.setSessionEnginePin(newSessionId, OFFICIAL_ENGINE, PIN_SOURCE.SERVER_VERDICT);
    }
  } catch (error) {
    console.warn(`[engine-pin] pin write failed for ${newSessionId}: ${error?.message ?? error}`);
  }
}

/**
 * Runs a one-shot, read-only /btw side query against a live session's transcript.
 *
 * @param {Object} params
 * @param {string} params.sessionId   - The LIVE session id to fork from (liveSid).
 * @param {string} params.question    - The user's /btw question.
 * @param {string|null} [params.upToMessageId] - Optional SDKAssistantMessage.uuid
 *   to branch from (→ SDK resumeSessionAt). Null/omitted ⇒ fork from the tail.
 * @param {string|number|null} [params.userId] - The REQUESTING user (env isolation).
 * @param {string|null} [params.cwd]  - Project path so CLAUDE.md / settingSources
 *   load in the session's own context. REQUIRED (A-2.3): a null/blank path is
 *   refused with sdk_error rather than inheriting the server cwd.
 * @param {string} [params.engineProvider] - Optional explicit engine override
 *   (ADR-037). Undefined in normal operation — the fork then resolves the
 *   session's own server-side pin (sessions.engine_provider, ADR-088/B-358)
 *   instead of silently defaulting to official Anthropic.
 * @param {number} [params.timeoutMs] - Hard cap on the fork's lifetime.
 * @param {{onStarted?:(handle:{interrupt:()=>void})=>void,onChunk?:(text:string)=>void,onError?:(code:string,message:string,extra?:object)=>void,onComplete?:(fullAnswer:string)=>void}} callbacks
 *   onStarted fires once with an interrupt handle when the fork is constructed
 *   (A-1). Exactly ONE terminal callback (onError | onComplete) is invoked; onChunk
 *   may fire zero+ times before it. This function never rejects.
 *   B-270 (btw-complete carries the answer): onComplete receives the FULL answer
 *   text accumulated across the run (SDK `result` when present, else the joined
 *   assistant chunks). The caller attaches it to the terminal `btw-complete` frame
 *   so the answer survives even if every intermediate `btw-chunk` is dropped.
 * @returns {Promise<void>}
 */
async function spawnClaudeSideQuery(params = {}, callbacks = {}) {
  const {
    sessionId = null,
    question = '',
    upToMessageId = null,
    userId = null,
    authenticatedPrincipal = undefined,
    cwd = null,
    engineProvider = undefined,
    timeoutMs = BTW_DEFAULT_TIMEOUT_MS,
  } = params;
  const onChunk = typeof callbacks.onChunk === 'function' ? callbacks.onChunk : () => {};
  const onErrorRaw = typeof callbacks.onError === 'function' ? callbacks.onError : () => {};
  const onComplete = typeof callbacks.onComplete === 'function' ? callbacks.onComplete : () => {};

  // ADR-258 C2: the typed admission code (harness_disabled, harness_availability_unavailable
  // or harness_updating) reaches the /btw client as the error code.
  const admission = admissionRefusal('claude');
  if (admission) {
    onErrorRaw(admission.code, admissionRefusalMessage('claude', admission));
    return;
  }
  // A-1: invoked once with an { interrupt } handle as soon as the fork is
  // constructed, so the caller (the WS layer) can tear the fork down if the
  // requesting socket closes before the one-shot answer arrives.
  const onStarted = typeof callbacks.onStarted === 'function' ? callbacks.onStarted : () => {};

  const liveSid = typeof sessionId === 'string' ? sessionId.trim() : '';
  const prompt = typeof question === 'string' ? question.trim() : '';
  // [BTW] diagnostic: log EVERY terminal error of the side query (many of the
  // suspect throwers below sit inside a try/catch that otherwise swallows them
  // silently). Code + session + userId type/value + message ONLY — never the
  // question text, conversation content, cwd, env, or any credential/token.
  const onError = (code, message, extra) => {
    console.warn(
      `[BTW] side-query error session=${liveSid || '<none>'} code=${code} `
      + `userIdType=${typeof userId} userIdValue=${String(userId)} `
      + `msg=${typeof message === 'string' ? message : String(message)}`
    );
    onErrorRaw(code, message, extra);
  };
  // Exactly-one-terminal guard: onError/onComplete fire at most once total.
  let settled = false;
  const finish = (fn, ...args) => {
    if (settled) return;
    settled = true;
    fn(...args);
  };

  if (!liveSid) {
    finish(onError, 'session_not_found', 'No session to query.');
    return;
  }
  if (!prompt) {
    finish(onError, 'sdk_error', 'Empty question.');
    return;
  }
  // A-2.3: a /btw fork MUST run inside the session's project. When the project
  // path is unknown we REFUSE rather than inherit the server's cwd — inheriting
  // it would let the fork's Read/Grep/Glob roam the whole server filesystem, and
  // the A-2.2 confinement below has no root to anchor against.
  const projectRoot = typeof cwd === 'string' ? cwd.trim() : '';
  if (!projectRoot) {
    finish(onError, 'sdk_error', 'The project path for this session could not be determined.');
    return;
  }

  // Per-user credential isolation (C3): the fork runs under the REQUESTER's Claude
  // config dir, never the session owner's. ADR-152 A1 §3.4: a resolver error is
  // a refusal, never a fallback to the operator's environment.
  let env;
  let sideCredential = null;
  try {
    // ADR-273 PIN: the requester's credential for the live session.
    sideCredential = turnCredentialHandle(null, userId, 'claude', liveSid);
    env = resolveProviderEnv(userId, 'claude', { ...process.env }, 'chat', { credential: sideCredential });
  } catch (error) {
    finish(onError, 'sdk_error', error?.code === 'CREDENTIAL_ACTOR_REQUIRED'
      ? 'This question needs a signed-in member.'
      : 'Your Claude environment could not be prepared.');
    return;
  }
  reconcileClaudeSkillsForEnv(env);

  let queryInstance = null;
  let timeoutHandle = null;

  try {
    // A-2 + B-171: the SINGLE read-only confinement decision, shared verbatim by
    // BOTH enforcement gates below (the canUseTool prompt handler AND the
    // PreToolUse hook) so the two can never drift. Allowlist membership + the
    // project-root path confinement (A-2.2). Returns confineBtwToolPathToProject's
    // { ok:true } | { ok:false, message } shape.
    const evaluateBtwToolAccess = (toolName, input) => {
      if (!BTW_ALLOWED_TOOL_SET.has(toolName)) {
        return {
          ok: false,
          message: 'The /btw side query is read-only (Read/Grep/Glob/NotebookRead only).',
        };
      }
      return confineBtwToolPathToProject(toolName, input, projectRoot);
    };
    const sdkOptions = {
      resume: liveSid,        // C1
      forkSession: true,      // C1 — HARD: never a bare resume
      persistSession: false,  // C1/C2 — ephemeral: the fork writes nothing to disk
      maxTurns: BTW_MAX_TURNS,
      env,
      pathToClaudeCodeExecutable: resolveHarnessBinary('claude'),
      // B-270/T-1045: keep the claude_code preset (so CLAUDE.md/governance context
      // still loads) and APPEND the side-query steering — never replace the preset,
      // which would drop the session's own context the answer draws from.
      // snapshot:false — since SDK 0.3.267 a recorded system prompt is replayed on
      // resume/fork and a different `append` is ignored until compaction, so the
      // directive would never reach the fork. The fork is ephemeral: no cache cost.
      systemPrompt: {
        type: 'preset', preset: 'claude_code', append: BTW_SIDE_QUERY_DIRECTIVE, snapshot: false,
      },
      settingSources: ['project', 'user', 'local'],
      ...peerRelaySpawnSettings(),
      cwd: projectRoot,
      // SDK 0.3.162+: native builds no longer register Grep/Glob by default (search
      // moves into Bash, which the cage denies). Name the base tool set explicitly so
      // the allowlisted inspection tools exist; canUseTool below stays authoritative.
      tools: [...BTW_ALLOWED_TOOLS],
      disallowedTools: [...BTW_DISALLOWED_TOOLS], // C3 + A-2.1 config belt
      // Read-only wall (C3 + A-2): an ALLOWLIST — only BTW_ALLOWED_TOOLS may run,
      // each confined to the session's project root (A-2.2). Every other tool
      // (mutating, executing, web, or interactive — a side query has NO approval
      // channel, so an interactive tool would otherwise hang the fork) is denied.
      // Runs in default permission mode — bypassPermissions is NEVER used here (it
      // would auto-ALLOW the very tools we must deny).
      canUseTool: async (toolName, input) => {
        const verdict = evaluateBtwToolAccess(toolName, input);
        if (!verdict.ok) {
          return { behavior: 'deny', message: verdict.message };
        }
        return { behavior: 'allow', updatedInput: input };
      },
      // B-171 HARD GATE — canUseTool alone is NOT sufficient. The SDK permission
      // engine evaluates settings `permissions.allow` rules FIRST, and a match
      // short-circuits to `behavior:"allow"` *without ever calling canUseTool*
      // (verified against Claude Code CLI 2.1.214: deny → ask → ALLOW-rule → only
      // then the ask/canUseTool fallthrough). Those allow-rules come from
      // settingSources (user/project/local) AND the always-loaded /etc managed
      // policy tier — on this host the effective read-allow set already includes
      // `Read(/etc/**)` (managed + user), `Read(//proc/**)` and
      // `Read(//home/dev/.pm2/logs/**)` — so a fork could read OUTSIDE its
      // project root silently, never touching the canUseTool cage. Neither
      // settingSources filtering nor managedSettings can empty that set (the /etc
      // tier loads unconditionally; SDK-supplied managedSettings is dropped when
      // an on-disk admin tier is present). A PreToolUse hook, however, is
      // evaluated ABOVE the rule engine and its `deny` is authoritative — no
      // allow-rule at any tier can override it (the very mechanism nassaj's own
      // config-protection / zero-rule governance hooks rely on to beat the broad
      // Bash(*)/Edit(~/.claude/**) allow-rules). We re-enforce the SAME
      // confinement here (allowlist + the REAL, symlink-resolved project-root
      // boundary of confineBtwToolPathToProject) so our cage is the decisive gate
      // for every read that no settings allow-rule can bypass, while
      // settingSources stays intact so CLAUDE.md / governance load.
      //
      // ⚠️ CLI-VERSION DEPENDENCY (re-verify on upgrade): the "PreToolUse deny
      // takes precedence over allow-rules" ordering is an INTERNAL behaviour of
      // the Claude Code CLI's hook-permission pipeline (the `pYr`/hookPermission
      // result "Blocked by PreToolUse hook" short-circuit in CLI 2.1.x) — it is
      // NOT part of the public SDK contract. If the bundled CLI is upgraded and
      // that ordering changes (or PreToolUse hooks stop firing for a forked
      // resume, e.g. via a `bareFork`-style path), B-171 could silently reopen.
      // A CLI-upgrade smoke test (real fork + broad allow-rule + out-of-root
      // read must be DENIED) is tracked as a separate gating task.
      hooks: {
        PreToolUse: [
          {
            hooks: [
              async (hookInput) => {
                const toolName = hookInput?.tool_name;
                const input =
                  hookInput && typeof hookInput.tool_input === 'object' && hookInput.tool_input !== null
                    ? hookInput.tool_input
                    : {};
                const verdict = evaluateBtwToolAccess(toolName, input);
                if (!verdict.ok) {
                  return {
                    hookSpecificOutput: {
                      hookEventName: 'PreToolUse',
                      permissionDecision: 'deny',
                      permissionDecisionReason: verdict.message,
                    },
                  };
                }
                // In-bounds ⇒ no permission opinion: defer to the normal flow
                // (canUseTool / working-dir), which allows the in-project read.
                return { continue: true };
              },
            ],
          },
        ],
      },
    };
    // C4: branch from a specific message when the client pins one.
    if (upToMessageId && typeof upToMessageId === 'string') {
      sdkOptions.resumeSessionAt = upToMessageId;
    }

    // C3 fail-closed guards on the FINAL env handed to query() — mirror the live
    // path exactly so a /btw fork can never reach a non-approved Anthropic host.
    // B-1764: every settings file the fork loads at its cwd, not only the user tier.
    await assertClaudeSpawnEnvAllowed(sdkOptions.env, { cwd: sdkOptions.cwd ?? projectRoot ?? null });
    // B-421: a /btw fork replays the live session's history too, so it inherits
    // the same poisoned-block failure. Repair the SOURCE transcript (`liveSid`)
    // before the fork reads it — same fail-open contract as the live path.
    repairResumeTranscript({
      sessionId: liveSid,
      cwd: sdkOptions.cwd ?? projectRoot ?? null,
      configDir: sdkOptions.env?.CLAUDE_CONFIG_DIR ?? null,
    });
    // B-222/B-358: when a fork's session is pinned to a vendor engine, that
    // engine is honoured or the fork FAILS — never quietly answered by official
    // Anthropic. The caller does NOT send an engine (the confirmed B-358 leak:
    // this seam trusted a parameter the WS layer never passed), so the pin is
    // read from the server's own record — sessions.engine_provider (ADR-088),
    // falling back to the conservative history inference for legacy NULL rows.
    // Throws ENGINE_PROVIDER_UNAVAILABLE; the catch below turns it into the
    // sdk_error the caller shows. Unknown/ambiguous/unreadable pin also refuses
    // the resume before query construction; it never guesses the official path.
    const sideProfile = await resolveClaudeRunProfileOrThrow({
      userId,
      authenticatedPrincipal,
      sessionId: liveSid,
      clientEngine: engineProvider,
      baseEnv: sdkOptions.env,
      envAlreadyIsolated: true,
      authoritativeStoredPin: true,
      requireKnownResumePin: true,
      failOnAmbiguous: true,
      cwd: sdkOptions.cwd ?? projectRoot ?? null,
      credential: sideCredential,
    });
    sdkOptions.env = sideProfile.env;
    const sideQueryEngine = sideProfile.effectiveEngine;
    const injectedHosts = sideProfile.engineHosts;
    // ADR-227: a local-pinned fork runs the pinned server's model (the profile
    // already mapped every model knob in the env to it).
    if (sideProfile.local) {
      sdkOptions.model = sideProfile.local.model;
    }

    // ADR-088 (بند 9): an engine-driven fork must run an ENGINE-catalog model —
    // the SDK's own default is an Anthropic id, and sending it to the vendor
    // endpoint is a guaranteed dead turn. Prefer the session's transcript-
    // resolved model when it belongs to the engine's catalog (the transcript
    // may be polluted by a leaked official turn), else the engine default.
    if (injectedHosts !== null && sideQueryEngine && !sideProfile.local) {
      let engineCatalog = null;
      try {
        engineCatalog = (await providerModelsService.getProviderModels(
          sideQueryEngine, { credential: sideProfile.credential ?? null }, userId, authenticatedPrincipal,
        )).models ?? null;
      } catch {
        engineCatalog = null;
      }
      let transcriptModel = null;
      try {
        transcriptModel = (await providerModelsService.resolveResumeModel('claude', liveSid, null)) ?? null;
      } catch {
        transcriptModel = null;
      }
      const engineModel = pickEngineModel({
        engine: sideQueryEngine,
        resolvedModel: transcriptModel,
        clientModel: null,
        catalog: engineCatalog,
        warn: (msg) => console.warn(`[btw] ${msg}`),
      });
      if (engineModel) {
        sdkOptions.model = engineModel;
      }
    }

    // T-897 provider cage: flag OFF ⇒ undefined ⇒ option unset ⇒ stock local spawn.
    const cagedSpawn = buildCagedSdkSpawn({ userId: userId ?? null, cwd: sdkOptions.cwd ?? null });
    if (cagedSpawn) {
      sdkOptions.spawnClaudeCodeProcess = cagedSpawn;
    }

    // T-2273: throws when secrets would not be hidden from the model.
    const redaction = await prepareClaudeRedaction({ env: sdkOptions.env, cwd: sdkOptions.cwd ?? null, userId, sessionId: liveSid, sideQuestion: true });
    const windowsClaude = useRedactionCallbacks(sdkOptions, redaction);

    // B-270/T-1045: the framed prompt (steering line + the question) is what the
    // fork actually receives; the raw `prompt` guard above stays the empty-question
    // gate. Framing is guidance only — it changes no permission.
    const framedPrompt = frameBtwPrompt(prompt);
    const sidePrompt = windowsClaude ? redaction.holdPrompt(windowsClaude.prompt(framedPrompt)) : framedPrompt;
    queryInstance = query({ prompt: sidePrompt, options: sdkOptions });
    const pending = windowsClaude ? new AbortController() : null;

    // A-1: hand the caller an interrupt handle now that the fork exists, so a
    // socket close can tear it down mid-flight. Best-effort — interrupt failures
    // are swallowed (the generator + GC still reap the child).
    onStarted({
      interrupt: () => {
        pending?.abort();
        if (queryInstance && typeof queryInstance.interrupt === 'function') {
          queryInstance.interrupt().catch(() => {});
        }
      },
    });

    // Hard lifetime cap: on overrun, mark failed and interrupt the fork.
    if (timeoutMs > 0) {
      timeoutHandle = setTimeout(() => {
        pending?.abort();
        finish(onError, 'sdk_error', 'Side query timed out.');
        if (queryInstance && typeof queryInstance.interrupt === 'function') {
          queryInstance.interrupt().catch(() => {});
        }
      }, timeoutMs);
      timeoutHandle.unref?.();
    }

    if (windowsClaude) await redaction.confirmHooks(queryInstance, pending.signal);
    let emittedText = false;
    // B-270: accumulate the full answer as it streams so the terminal onComplete
    // (and thus the `btw-complete` frame) can carry it. This makes the final text
    // survive even when every intermediate `btw-chunk` frame is lost client-side.
    let accumulatedAnswer = '';
    // NOTE (C2): intentionally NO addSession() here. The fork is never tracked as
    // an active session — the drain/ghost/mirror machinery must never see it.
    for await (const message of queryInstance) {
      if (settled) break;
      if (redaction.assertCallbacksRan) await redaction.assertCallbacksRan(message, queryInstance);

      // Stream assistant text as cumulative deltas (one chunk per text block).
      if (message.type === 'assistant' && Array.isArray(message.message?.content)) {
        for (const block of message.message.content) {
          if (block && block.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
            emittedText = true;
            accumulatedAnswer += block.text;
            onChunk(block.text);
          }
        }
      }

      if (message.type === 'result') {
        const resultText = typeof message.result === 'string' ? message.result : '';
        const subtype = typeof message.subtype === 'string' ? message.subtype : '';
        const isErrorResult =
          message.is_error === true ||
          subtype === 'error_during_execution' ||
          subtype === 'error' ||
          subtype === 'error_max_turns' ||
          subtype === 'error_max_budget_usd' ||
          subtype === 'error_max_structured_output_retries';

        // [BTW] diagnostic: when the fork attempted tools the read-only cage denied
        // (an Agent/Bash/etc. reflex inherited from the live session), surface HOW
        // MANY and WHICH tools — names + counts ONLY. Never the tool_input (it can
        // carry file paths or content) and never any question/conversation text.
        const denials = Array.isArray(message.permission_denials) ? message.permission_denials : [];
        if (denials.length > 0) {
          const counts = Object.create(null);
          for (const d of denials) {
            const name = d && typeof d.tool_name === 'string' ? d.tool_name : '<unknown>';
            counts[name] = (counts[name] || 0) + 1;
          }
          const summary = Object.keys(counts).map((n) => `${n}:${counts[n]}`).join(',');
          console.warn(
            `[BTW] tool denials session=${liveSid || '<none>'} subtype=${subtype || '<none>'} `
            + `count=${denials.length} tools=${summary}`
          );
        }

        if (isErrorResult) {
          if (isResumeSessionMissingError(resultText)) {
            finish(onError, 'session_not_found', 'The session could not be resumed.');
          } else if (subtype === 'error_max_turns') {
            // B-270/T-1045: the fork ran out of turns before answering — DON'T let
            // the empty `result` fall through to the generic "Side query failed."
            // Explain the cause (and the tool-reach if that is why) and how to
            // recover, so the user sees a real reason rather than silence.
            const denialHint = denials.length > 0
              ? ' It tried tools a /btw side query cannot use.'
              : '';
            finish(
              onError,
              'sdk_error',
              'The side query reached its step limit before it could answer.'
              + denialHint
              + ' Try asking a narrower, more specific question.'
            );
          } else if (
            subtype === 'error_max_budget_usd' ||
            subtype === 'error_max_structured_output_retries'
          ) {
            finish(onError, 'sdk_error', resultText || 'The side query stopped before it could answer.');
          } else {
            finish(onError, 'sdk_error', resultText || 'Side query failed.');
          }
          break;
        }
        // B-1286 notification-cycle guard (CLI ≥2.1.273): forking a
        // session that still has a PENDING background-task notification (the /btw
        // case by design — the main task keeps running elsewhere) makes the CLI
        // emit a SUCCESS `result` with `num_turns:0` and no text BEFORE the prompt
        // is processed; it then RE-INITs and answers in a SECOND result. Without
        // this guard the B-1084 empty-answer path below fired on that first
        // no-turn result and `break`-ed the loop, so the /btw overlay ALWAYS
        // showed `empty_response` even for a trivial question (field repro:
        // task_notification → init → result num_turns=0 empty → init → assistant
        // text → result num_turns=1). Skip the notification-delivery cycle and
        // keep reading for the real answer turn. Fingerprint kept tight (success,
        // zero turns, nothing produced yet) so a genuine one-turn empty answer
        // (num_turns≥1) still surfaces as empty_response below.
        const numTurns = typeof message.num_turns === 'number' ? message.num_turns : null;
        if (numTurns === 0 && !emittedText && resultText.length === 0) {
          console.warn(
            `[BTW] notification-cycle result skipped session=${liveSid || '<none>'} `
            + `subtype=${subtype || '<none>'} num_turns=0`
          );
          continue;
        }
        // Success terminal. Some SDK result shapes carry the full text only on the
        // result (no incremental assistant blocks); emit it once as a fallback.
        if (!emittedText && resultText.length > 0) {
          accumulatedAnswer += resultText;
          onChunk(resultText);
        }
        // B-270: prefer the SDK `result` string as the authoritative full answer
        // (it is the complete text); fall back to the joined assistant chunks.
        const finalAnswer = resultText.length > 0 ? resultText : accumulatedAnswer;
        // B-1084: when the fork reports success but produced NO visible text (e.g.
        // the model used extended thinking and emitted only `thinking` content
        // blocks with no accompanying `text` block, leaving both resultText and
        // accumulatedAnswer empty), surface this as `empty_response` instead of
        // calling onComplete('') — which the WS layer sends as a btw-complete
        // frame without `text`, and the client renders as a silent blank answer.
        if (!finalAnswer) {
          console.warn(
            `[BTW] empty answer session=${liveSid || '<none>'} subtype=${subtype || '<none>'} `
            + `userIdType=${typeof userId} userIdValue=${String(userId)}`
          );
          finish(onError, 'empty_response',
            'The model did not produce a visible text answer. Try rephrasing the question.');
        } else {
          finish(onComplete, finalAnswer);
        }
        break;
      }
    }

    // Stream ended without an explicit result (e.g. maxTurns cutoff).
    // B-1084: apply the same empty-answer guard as the success-result branch above.
    if (accumulatedAnswer) {
      finish(onComplete, accumulatedAnswer);
    } else {
      finish(onError, 'empty_response',
        'The model produced no text before the stream ended. Try rephrasing the question.');
    }
  } catch (error) {
    const msg = error?.message || String(error);
    if (isResumeSessionMissingError(msg)) {
      finish(onError, 'session_not_found', 'The session could not be resumed.');
    } else if (error?.code === 'CREDENTIAL_NOT_LINKED' || isClaudeRedactionRefusal(error)) {
      // ADR-152 A1 §3.5: the run profile's gate refused, or T-2273: the redaction gate.
      finish(onError, error.code, msg, error.reason ? { reason: error.reason } : undefined);
    } else {
      finish(onError, 'sdk_error', msg);
    }
  } finally {
    if (timeoutHandle) {
      clearTimeout(timeoutHandle);
      timeoutHandle = null;
    }
    // Always tear the fork's child process down — even on the happy path (the
    // one-shot answer is complete, nothing more to consume).
    if (queryInstance && typeof queryInstance.interrupt === 'function') {
      try {
        await queryInstance.interrupt();
      } catch {
        // Interrupt failures are non-fatal — the generator + GC still tear down.
      }
    }
  }
}

/**
 * Adds a session to the active sessions map
 * @param {string} sessionId - Session identifier
 * @param {Object} queryInstance - SDK query instance
 * @param {Array<string>} tempImagePaths - Temp image file paths for cleanup
 * @param {string} tempDir - Temp directory for cleanup
 * @param {Object|null} writer - WebSocketWriter for this session
 * @param {string|null} runTag - PROCESS_TAG_ENV_VAR value injected into the
 *   spawned CLI env; lets the process monitor resolve the child pid from
 *   /proc and surface frozen (kill -STOP) state to the UI.
 * @param {string|null} projectPath - Working dir of the run, forwarded to the
 *   process monitor so the live presence panel can show what the user is on.
 * @param {symbol|string|null} runToken - B-SEC-DUP-RUN identity of the RUN that
 *   owns this entry. `removeSession` refuses to delete an entry stamped with a
 *   different token, so a run that ends late can never tear down the entry a
 *   NEWER run created for the same sessionId (which left the newer run
 *   unstoppable: abort/`isActive` resolve by sessionId only). Defaults to null =
 *   the legacy unconditional behaviour, so existing callers/tests are unchanged.
 * @param {(() => void)|null} releaseInput - B-117 streaming-input close handle.
 * @param {(() => void)|null} forceStop - B-1136 CLI kill handle.
 * @param {object|null} activity - ADR-173: the run's stream activity (createRunActivity).
 * @param {string|null} turnKey - T-2093: the clientMsgId that started the run.
 * @returns {boolean} false when ADR-173 refused to displace another active run.
 */
function addSession(sessionId, queryInstance, tempImagePaths = [], tempDir = null, writer = null, runTag = null, projectPath = null, runToken = null, releaseInput = null, forceStop = null, activity = null, turnKey = null) {
  if (registrationConflict(sessionId, runToken, writer)) return false;
  // qa r2 #1: a cancelled launch never registers beside the run that replaced it.
  if (runToken !== null && typeof runToken === 'symbol' && launchReservations.isRevoked(runToken)) return false;
  activeSessions.set(sessionId, {
    instance: queryInstance,
    // T-2093: the clientMsgId that started this run (its turnKey). A stop naming
    // another turn is refused as stale; null (no client id) keeps legacy stops.
    clientMsgId: typeof turnKey === 'string' && turnKey ? turnKey : null,
    startTime: Date.now(),
    status: 'active',
    tempImagePaths,
    tempDir,
    writer,
    runToken,
    // B-117: closes this run's streaming-input prompt. The abort path calls it
    // right after interrupt() so a stopped run does not sit out the input-close
    // grace before the CLI can exit. Null for callers that pass no handle.
    releaseInput,
    // B-1136: kills this run's CLI through its SDK abort controller. The abort
    // path uses it only when interrupt() does not answer in time. Null for
    // callers that pass no handle.
    forceStop,
    // ADR-042 (B-80c) ghost-detach bookkeeping. `detached` excludes the session
    // from the drain count ONLY (never aborts). The clocks are managed by the
    // lazy sweep; harmless dead fields when CLAUDE_GHOST_DETACH is OFF.
    detached: false,
    noListenerSince: null,
    lastListenerSeenAt: Date.now(),
    // ADR-173: lastEventAt, open tool calls and held state of this run (phase / stuck).
    activity,
  });
  if (runToken !== null) launchReservations.release(sessionId, runToken);
  // ADR-041: mark the session live in the replay registry (single source of
  // truth for the active flag + replay buffer). Cancel any pending post-close
  // drop first so a quick resume reuses the entry instead of losing it. No-op
  // when SESSION_REGISTRY_claude is off. addSession is called twice on a fresh
  // run (once eagerly with the resume id when present, once with the real
  // captured session_id); open() is idempotent so the double call is safe.
  if (sessionId) {
    cancelClaudePendingDrop(sessionId);
    claudeSessionRegistry.open(sessionId);
  }
  if (writer && runTag) {
    registerSessionProcess(sessionId, { provider: 'claude', writer, runTag, projectPath });
  }
  // B-ABORT-FALLBACK: index this session under its originating socket so an
  // abort can be resolved by connection even before/without a matching id.
  const rawWs = rawSocketForSession({ writer });
  if (sessionId && rawWs) {
    let ids = sessionsByConnection.get(rawWs);
    if (!ids) {
      ids = new Set();
      sessionsByConnection.set(rawWs, ids);
    }
    // Re-insert to keep newest-last ordering for getNewestSessionForSocket.
    ids.delete(sessionId);
    ids.add(sessionId);
  }
  // ADR-042 (B-80c): start the lazy ghost sweep (no-op unless the flag is ON or
  // the timer already runs). Stopped again in removeSession when the map empties.
  startGhostSweep();
  return true;
}

/**
 * B-SEC-DUP-RUN: is there a LIVE, still-watched run on this sessionId?
 *
 * "Live" = registered, not aborted, not ADR-042-detached, AND still has at least
 * one listener (primary socket open or a live read-only mirror) — the exact
 * listener test the ghost sweep uses. A listener-less ghost deliberately answers
 * FALSE so a stale entry can never permanently lock a conversation out of
 * sending (that would turn a leak into a denial of service).
 */
function isSessionRunLive(sessionId) {
  const existing = activeSessions.get(sessionId);
  if (!existing || existing.status !== 'active' || existing.detached) {
    return false;
  }
  if (existing.writer?.isPrimarySocketAlive?.() === true) {
    return true;
  }
  try {
    return countLiveMirrors(sessionId) > 0;
  } catch {
    return false;
  }
}

/**
 * ADR-099: may this session's engine pin be re-stamped right now?
 *
 * Deliberately a THIRD predicate rather than a reuse of the two above, because
 * neither expresses what this question needs (qa-critic مهم 7):
 *
 *   • `isSessionRunLive` answers FALSE for a listener-less ghost ON PURPOSE — so
 *     a stale entry can never lock a user out of SENDING. Re-using it here would
 *     re-stamp the engine out from under a turn that is still executing, and the
 *     env of a running process cannot be changed: that turn would finish on the
 *     old vendor while the DB claims the new one.
 *   • `isClaudeSDKSessionActive` is the right breadth but its name and contract
 *     belong to the `session-status` frame; binding a security decision to it
 *     would make any future tweak there silently change who may re-stamp.
 *
 * So: ANY registered entry still marked 'active' blocks the switch, detached
 * included. Fail-closed. A ghost that outlives its process is cleared by the
 * orphan reconcile/ghost sweep, so the block is bounded in time, never permanent.
 *
 * @returns {{busy: boolean, reason: 'live'|'detached'|null}}
 */
export function isSessionEngineSwitchBlocked(sessionId) {
  const existing = activeSessions.get(sessionId);
  if (!existing || existing.status !== 'active') return { busy: false, reason: null };
  return { busy: true, reason: existing.detached ? 'detached' : 'live' };
}

/**
 * Removes a session from the active sessions map
 * @param {string} sessionId - Session identifier
 * @param {symbol|string|null} [expectedRunToken] - B-SEC-DUP-RUN: when supplied,
 *   the entry is removed ONLY if it still belongs to that run. Protects a newer
 *   run that reused the same sessionId from being de-registered by an older run's
 *   completion/error path. Omitted ⇒ unconditional removal (legacy behaviour).
 * @returns {boolean} true when an entry was (or was already not) owned by this
 *   run and the teardown ran; false when the teardown was skipped because the
 *   entry belongs to a different run.
 */
function removeSession(sessionId, expectedRunToken = null) {
  // B-ABORT-FALLBACK: drop the per-connection index entry before deleting the
  // session, so getNewestSessionForSocket never returns a torn-down id.
  const ending = activeSessions.get(sessionId);
  if (
    expectedRunToken !== null
    && ending
    && ending.runToken !== null
    && ending.runToken !== undefined
    && ending.runToken !== expectedRunToken
  ) {
    console.log(
      `[SEC-DUP-RUN] removeSession skipped for ${sessionId} — the entry belongs to a newer run`
    );
    return false;
  }
  const rawWs = rawSocketForSession(ending);
  if (rawWs) {
    const ids = sessionsByConnection.get(rawWs);
    if (ids) {
      ids.delete(sessionId);
      if (ids.size === 0) sessionsByConnection.delete(rawWs);
    }
  }
  activeSessions.delete(sessionId);
  // ADR-042 (B-80c): tear down the lazy ghost sweep once no session remains.
  if (activeSessions.size === 0) stopGhostSweep();
  // Stop process-state monitoring and tell every viewer the session is idle.
  // ADR-053 (T-53-B1): this ends the PRESENCE/idle lifecycle at turn-end (which
  // is correct — the user's turn is done), but it deliberately does NOT cancel
  // WORKFLOW PID tracking. That lives in the independent workflow-liveness
  // registry (server/services/workflow-liveness.js), which is populated from the
  // resolved child pid while the run was live and is NOT torn down here, so a
  // background workflow whose coordinator turn already ended (B-103) stays
  // probeable by /proc until the child process actually exits. Keeping the pid
  // survival OUT of this call is the minimal critical-path touch: no line is
  // added to the query()/for-await hot path that caused the 502 incidents.
  unregisterSessionProcess(sessionId);
  // Mark as recently ended to block writer swaps during the race window
  recentlyEndedSessions.set(sessionId, Date.now() + RECENTLY_ENDED_GRACE_MS);
  setTimeout(() => recentlyEndedSessions.delete(sessionId), RECENTLY_ENDED_GRACE_MS);
  return true;
}

/**
 * Gets a session from the active sessions map
 * @param {string} sessionId - Session identifier
 * @returns {Object|undefined} Session data or undefined
 */
function getSession(sessionId) {
  return activeSessions.get(sessionId);
}

/**
 * Gets all active session IDs
 * @returns {Array<string>} Array of active session IDs
 */
function getAllSessions() {
  return Array.from(activeSessions.keys());
}

/**
 * Transforms SDK messages to WebSocket format expected by frontend
 * @param {Object} sdkMessage - SDK message object
 * @returns {Object} Transformed message ready for WebSocket
 */
function transformMessage(sdkMessage) {
  // Extract parent_tool_use_id for subagent tool grouping
  if (sdkMessage.parent_tool_use_id) {
    return {
      ...sdkMessage,
      parentToolUseId: sdkMessage.parent_tool_use_id
    };
  }
  return sdkMessage;
}

function readNumber(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Resolves the real context window (in tokens) for a given model.
 *
 * Priority:
 *  1. `CONTEXT_WINDOW` env var when explicitly set (respects user override).
 *  2. Inferred from the model name: Opus, Fable, and Sonnet 4.6+ ship a 1M
 *     window; other known models default to 200000.
 *  3. When the model name is unavailable, defaults to 1000000 (the modern
 *     Opus/Sonnet long-context default) instead of the stale 160000 value.
 *
 * Returns the model's true window — the frontend applies its own effective
 * factor on top of this number.
 * @param {string} [modelName] - Model identifier (e.g. "claude-opus-4-8")
 * @returns {number} Context window in tokens
 */
function resolveContextWindow(modelName) {
  const override = parseInt(process.env.CONTEXT_WINDOW, 10);
  if (Number.isFinite(override) && override > 0) {
    return override;
  }

  const name = typeof modelName === 'string' ? modelName.toLowerCase() : '';

  // Opus (all current generations) ships a 1M context window.
  if (name.includes('opus')) {
    return 1000000;
  }

  // Fable (5 and later) ships a 1M context window with 128K max output.
  if (name.includes('fable')) {
    return 1000000;
  }

  // Sonnet 4.6 and later ship a 1M context window.
  if (name.includes('sonnet')) {
    const versionMatch = name.match(/sonnet[^0-9]*(\d+)(?:[.-](\d+))?/);
    if (versionMatch) {
      const major = Number(versionMatch[1]);
      const minor = Number(versionMatch[2] || 0);
      if (major > 4 || (major === 4 && minor >= 6)) {
        return 1000000;
      }
    }
    return 200000;
  }

  // Known model name but not long-context → conservative default.
  if (name) {
    return 200000;
  }

  // Model name unavailable → modern long-context default (was 160000).
  return 1000000;
}

/**
 * Sums the full input token count, including cached tokens.
 * Anthropic's `input_tokens` excludes both `cache_read_input_tokens` and
 * `cache_creation_input_tokens`; with prompt caching enabled (the default)
 * counting `input_tokens` alone wildly underreports real context usage.
 * @param {Object} usage - Usage object (snake_case or camelCase fields)
 * @returns {{ input: number, cacheRead: number, cacheCreation: number, full: number }}
 */
function readInputTokens(usage) {
  const input = readNumber(usage.input_tokens ?? usage.inputTokens);
  const cacheRead = readNumber(usage.cache_read_input_tokens ?? usage.cacheReadInputTokens);
  const cacheCreation = readNumber(usage.cache_creation_input_tokens ?? usage.cacheCreationInputTokens);
  return { input, cacheRead, cacheCreation, full: input + cacheRead + cacheCreation };
}

/**
 * B-1295: context snapshot identity. The picker alias (sdkOptions.model) matches
 * sessionCurrentModel on the client; the native id stands in only for 'default'.
 * @param {string|null|undefined} pickerModel - sdkOptions.model
 * @param {string|null} nativeModelId - model id reported by the SDK
 * @returns {string|null}
 */
function claudeSnapshotModelId(pickerModel, nativeModelId) {
  return (pickerModel && pickerModel !== CLAUDE_FALLBACK_MODELS.DEFAULT ? pickerModel : nativeModelId) || null;
}

/**
 * Extracts token usage from SDK messages.
 * Reads only the main-chain assistant request. Result/modelUsage totals are
 * cumulative and cannot describe the current context.
 *
 * `inputTokens` reflects the FULL input (raw input + cache read + cache
 * creation) so the budget counter is accurate under prompt caching.
 * T-2241: the context estimate adds `outputTokens` (the next request carries the
 * reply); `inputTokens`, `breakdown` and the cache snapshot stay input-only.
 * @param {Object} sdkMessage - SDK stream message
 * @returns {Object|null} Token budget object or null
 */
function extractTokenBudget(sdkMessage, sessionId = null, identityModelId = null) {
  if (!sdkMessage || typeof sdkMessage !== 'object') {
    return null;
  }

  // Result usage is cumulative, and subagent usage belongs to another context.
  if (sdkMessage.type !== 'assistant' || sdkMessage.parent_tool_use_id
    || !sdkMessage.message?.usage) return null;
  const cacheSnapshot = claudeCacheSnapshot(sdkMessage, sessionId || sdkMessage.session_id || null);
  const { full, cacheRead, cacheCreation } = readInputTokens(sdkMessage.message.usage);
  const outputTokens = readNumber(sdkMessage.message.usage.output_tokens);
  return {
    cacheSnapshot,
    used: null, total: null, inputTokens: full, outputTokens,
    breakdown: { input: full, output: outputTokens, cacheRead, cacheCreation },
    contextSnapshot: claudeLiveContextSnapshot(sessionId || sdkMessage.session_id || null,
      sdkMessage.message.model || null, full, identityModelId || sdkMessage.message.model || null, outputTokens),
  };
}

/**
 * Handles image processing for SDK queries
 * Saves base64 images to the durable chat-image store and returns the prompt
 * annotated with their file paths.
 *
 * B-430: these files used to live under os.tmpdir() and were deleted by
 * cleanupTempFiles as soon as the query settled. The transcript keeps only the
 * path note, so once the optimistic message was replaced by its transcript twin
 * the picture was unrecoverable and the chat showed a dead path. The bytes now
 * outlive the query (chat-image-store), which is what lets the UI re-render an
 * attached image after a reload — hence `tempImagePaths` stays EMPTY here: it is
 * strictly the cleanup list, and these files must not be cleaned up.
 *
 * @param {string} command - Original user prompt
 * @param {Array} images - Array of image objects with base64 data
 * @param {string} cwd - Working directory (unused; images are app data, not repo data)
 * @returns {Promise<Object>} {modifiedCommand, tempImagePaths, tempDir, failures}
 */
async function handleImages(command, images, cwd) {
  const tempImagePaths = [];
  const tempDir = null;

  if (!images || images.length === 0) {
    return { modifiedCommand: command, tempImagePaths, tempDir, failures: [] };
  }

  try {
    const { paths: storedPaths, failures } = await saveChatImages(images);

    // Include the full image paths in the prompt.
    //
    // The note is appended whenever anything was stored, INCLUDING for an empty
    // prompt (qa-critic): the old `command.trim()` condition meant a bare
    // pasted screenshot wrote its bytes to disk, told the model nothing, and
    // left a bucket no reader could ever reach — a permanent leak that the
    // pre-B-430 temp-file cleanup at least used to sweep.
    let modifiedCommand = command;
    if (storedPaths.length > 0) {
      modifiedCommand = (command || '') + buildChatImageNote(storedPaths);
    }

    // Images processed
    return { modifiedCommand, tempImagePaths, tempDir, failures };
  } catch (error) {
    console.error('Error processing images for SDK:', error);
    return {
      modifiedCommand: command,
      tempImagePaths,
      tempDir,
      failures: [{ index: -1, reason: error.message || 'image processing failed' }],
    };
  }
}

// Characters that could break the one-entry-per-line note (B-1934).
const NOTE_UNSAFE_CHARS = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/u;

/**
 * Appends agent attachment paths to the prompt so the model can read them. The
 * files already live on disk (the upload endpoint copied them into the project's
 * .nassaj-uploads/inbox); here we only annotate the prompt with their paths.
 *
 * B-1934: every entry is confined to that inbox like opencode's (B-1374): an
 * entry that is not a regular file really inside the inbox (traversal, absolute
 * path elsewhere, symlink escape), a malformed or null entry, or one whose path
 * carries a newline or control character is dropped, so no client path reaches
 * the model and no entry can forge an extra note line. Kept entries are written
 * project-relative (`.nassaj-uploads/inbox/<name>`), as the composer sends them
 * and the share-link reader expects them.
 *
 * Mirrors handleImages: the note is appended AFTER the command text, and an
 * empty/absent/fully-dropped file list is a total no-op (returns the command
 * unchanged) so the authorship hash of fileless messages is unchanged.
 *
 * @param {string} command - Prompt text (already image-annotated)
 * @param {unknown} files - `{ path, name? }` entries; paths project-relative or absolute
 * @param {string|undefined|null} projectRoot - the run's working directory
 * @returns {{ modifiedCommand: string }}
 */
function handleFiles(command, files, projectRoot) {
  if (!Array.isArray(files) || files.length === 0) {
    return { modifiedCommand: command };
  }
  const inbox = openAttachmentInbox(projectRoot);
  const kept = [];
  for (const file of files) {
    const real = inbox ? resolveInOpenInbox(inbox, file?.path) : null;
    const relative = real ? path.relative(inbox.realRoot, real) : null;
    if (relative && !NOTE_UNSAFE_CHARS.test(relative)) kept.push(relative);
  }
  if (kept.length < files.length) {
    console.warn('[claude-sdk] dropped attachments outside the project inbox', {
      dropped: files.length - kept.length,
    });
  }
  return { modifiedCommand: command + buildAttachmentFilesNote(kept) };
}

/**
 * Cleans up temporary image files
 * @param {Array<string>} tempImagePaths - Array of temp file paths to delete
 * @param {string} tempDir - Temp directory to remove
 */
async function cleanupTempFiles(tempImagePaths, tempDir) {
  if (!tempImagePaths || tempImagePaths.length === 0) {
    return;
  }

  try {
    // Delete individual temp files
    for (const imagePath of tempImagePaths) {
      await fs.unlink(imagePath).catch(err =>
        console.error(`Failed to delete temp image ${imagePath}:`, err)
      );
    }

    // Delete temp directory
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(err =>
        console.error(`Failed to delete temp directory ${tempDir}:`, err)
      );
    }

    // Temp files cleaned
  } catch (error) {
    console.error('Error during temp file cleanup:', error);
  }
}

/**
 * Loads MCP server configurations from the spawning user's `.claude.json`.
 *
 * B-344 — the project key. The writer (`claude-mcp.provider.ts`) stores project
 * entries under `config.projects[<ws>]`, which is also what the Claude CLI
 * itself writes; this reader looked for `claudeProjects`, a key nothing has ever
 * produced. Every project- and local-scoped MCP registration was therefore
 * written and never read. Fixed on the READER: the writer matches the CLI's own
 * file, and changing it would orphan the entries the CLI already owns.
 *
 * B-346 — whose file. The path was `os.homedir()/.claude.json`, i.e. the
 * OPERATOR's config, for every user's session — while `resolveProviderEnv` had
 * already given this spawn its own `CLAUDE_CONFIG_DIR`. So each member's session
 * loaded the operator's MCP servers (and none of their own). The config dir the
 * child will actually read is the one to read here.
 *
 * @param {string} cwd - Current working directory for project-specific configs
 * @param {string} [configDir] - CLAUDE_CONFIG_DIR of this spawn; defaults to the
 *   process home, which is the correct answer only for the operator's own runs.
 * @returns {Object|null} MCP servers object or null if none found
 */
async function loadMcpConfig(cwd, configDir) {
  try {
    const configRoot = typeof configDir === 'string' && configDir.trim() !== ''
      ? configDir
      : os.homedir();
    const claudeConfigPath = path.join(configRoot, '.claude.json');

    // Check if config file exists
    try {
      await fs.access(claudeConfigPath);
    } catch (error) {
      // File doesn't exist, return null
      // No config file
      return null;
    }

    // Read and parse config file
    let claudeConfig;
    try {
      const configContent = await fs.readFile(claudeConfigPath, 'utf8');
      claudeConfig = JSON.parse(configContent);
    } catch (error) {
      console.error(`Failed to parse ${claudeConfigPath}:`, error.message);
      return null;
    }

    // Extract MCP servers (merge global and project-specific)
    let mcpServers = {};

    // Add global MCP servers
    if (claudeConfig.mcpServers && typeof claudeConfig.mcpServers === 'object') {
      mcpServers = { ...claudeConfig.mcpServers };
      // Global MCP servers loaded
    }

    // Add/override with project-specific MCP servers (B-344: `projects`, the key
    // the writer and the Claude CLI both use — not `claudeProjects`).
    if (claudeConfig.projects && cwd) {
      const projectConfig = claudeConfig.projects[cwd];
      if (projectConfig && projectConfig.mcpServers && typeof projectConfig.mcpServers === 'object') {
        mcpServers = { ...mcpServers, ...projectConfig.mcpServers };
        // Project MCP servers merged
      }
    }

    // Return null if no servers found
    if (Object.keys(mcpServers).length === 0) {
      return null;
    }
    // T-1297: an `npx -y <pkg>` entry costs `npm exec` + `sh` + the server on
    // EVERY spawn (~250MB of supervisors per session, measured). When the
    // package is installed in a root nassaj owns, hand the CLI the resolved bin
    // under this same node instead. Applied on the READ, not on the stored
    // config: the entries on disk stay in their portable `npx` form, so nothing
    // has to be re-distributed and an install that loses the local copy simply
    // falls back to npx again.
    return collapseNpxLaunchers(mcpServers);
  } catch (error) {
    console.error('Error loading MCP config:', error.message);
    return null;
  }
}

/**
 * T-1903 — arms mid-turn steering for one run, or returns null. The steer
 * controller (queue + streaming-input delivery) is armed on every eligible run;
 * the same armed path carries the starter's own steer and, with his consent,
 * another member's. Never in plan mode, never without a persisted session.
 * An admitted steer changes no tool permission (ADR-250).
 */
function armSteerRun({ ws, sdkOptions, sessionIdRef, sendAndBuffer, injectionArmed, onQueued }) {
  const starterUserId = ws?.userId;
  if (!Number.isInteger(starterUserId) || sdkOptions.permissionMode === 'plan'
    || sdkOptions.persistSession === false) return null;
  // ADR-201 A1: the delivery proof reads the run's recorded transcript through
  // the pinned reader, authorised as the starter (no project-derived fallback).
  const scanner = createTranscriptScanner(steerTranscriptOpener(() => sessionIdRef() || '', starterUserId));
  return createSteerRun({
    sessionId: sessionIdRef, turnId: crypto.randomUUID(), starterUserId,
    permissionMode: () => sdkOptions.permissionMode || 'default',
    injectionArmed,
    onQueued: (item) => { void scanner.mark(item.uuid); onQueued?.(); },
    broadcast: (event) => sendAndBuffer(event),
    persistStatus: (item, status) => { messageCoordinationDb.updateSteerStatus(item.clientMsgId, item.senderUserId, status); },
    confirmDelivery: (item) => confirmWithRetry(() => scanner.has(item.uuid)),
  });
}

/**
 * Executes a Claude query using the SDK
 * @param {string} command - User prompt/command
 * @param {Object} options - Query options
 * @param {Object} ws - WebSocket connection
 * @returns {Promise<void>}
 */
async function runClaudeSDKQuery(command, options = {}, ws, internalOptions = {}) {
  const { suppressResumeMissError = false } = internalOptions;
  const { sessionId, sessionSummary } = options;
  /** ADR-273 §3.1: the credential handle this turn runs on (set where its env is built). */
  let turnCredential = null;
  releaseNativeHoldsOnRelayTransition();
  // ADR-219 S1: a peer relay delivery turn (server-only Symbol key; never JSON-reachable).
  const peerDelivery = readPeerDeliveryTurn(options);
  // T-1295 — هويةُ الجولة كما ولّدها العميل، تُصدى بها كلُّ حمولة **حكم** على
  // هذه الجولة (`session_created`, `complete`, `error`). بها وحدها يربط العميل
  // الحكمَ بإدخال صندوق الصادر الصحيح؛ وبدونها كان يربطه بـ«أحدث معلَّق لهذه
  // الجلسة» — تخمينٌ يُصيب تشغيلاً آخر فيُعيد إرسال حمولةٍ إلى محادثة ليست لها.
  //
  // كائن (لا سلسلة) لأنه يُنشَر بـ`...`: عميلٌ لم يرسله يُنتج `{}` فلا يظهر
  // الحقل أصلاً في الحمولة، وكلُّ ما يقرأ هذه الحمولات يبقى كما هو حرفياً.
  const clientMsgIdField =
    typeof options.clientMsgId === 'string' && options.clientMsgId
      ? { clientMsgId: options.clientMsgId }
      : {};
  // Turn timing is attested by this runner, never inferred from transcript
  // order.  It remains local to this invocation so concurrent sessions cannot
  // borrow another turn's start or completion timestamp.
  const responseToMessageIdField = typeof options.clientMsgId === 'string' && options.clientMsgId
    ? { responseToMessageId: options.clientMsgId }
    : {};
  let turnStartedAt = null;
  let sawSuccessfulResult = false;
  let lastTopLevelResultSucceeded = false;
  const permissionExecution = options.permissionExecution;
  let permissionConsumed = false;
  let permissionStarted = false;
  let permissionOutcome = null;
  if (permissionExecution !== undefined && (
    !permissionExecution
    || typeof permissionExecution.consume !== 'function'
    || typeof permissionExecution.markStarted !== 'function'
    || typeof permissionExecution.settle !== 'function'
    || typeof permissionExecution.notStarted !== 'function'
  )) {
    throw new Error('PERMISSION_EXECUTION_HANDLE_INVALID');
  }
  // T-1910 S2 (B-1202): a new chat binds its decision to its session before the CLI exists,
  // so a handle that cannot bind (or report the bind) cannot launch one.
  if (permissionExecution && !sessionId && (
    typeof permissionExecution.bindSession !== 'function'
    || typeof permissionExecution.isSessionBound !== 'function'
  )) {
    throw new Error('PERMISSION_EXECUTION_HANDLE_INVALID');
  }
  // The session id this run's decision was bound to before spawn (new chats only).
  let permissionBoundSessionId = null;
  let permissionSessionMismatch = false;
  // qa I2: no tool runs while the decision names no session (a resume is admitted bound).
  const permissionToolsBlocked = () => Boolean(permissionExecution) && !sessionId
    && !permissionExecution.isSessionBound();
  // Server-generated durable id. It is never sent to the browser and is only
  // committed once a final assistant message gives us a stable history key.
  const responseTurnId = crypto.randomUUID();
  let durableFinalAssistantMessageId = null;
  let capturedSessionId = sessionId;
  // A created session has no human socket to supply the usual abort verdict.
  const failCreation = () => bufferThenSend(ws, capturedSessionId || null, createNormalizedMessage({
    kind: 'complete', provider: 'claude', success: false, exitCode: 1,
    sessionId: capturedSessionId, ...clientMsgIdField,
  }));
  const agentSidecars = createClaudeAgentSidecarPoller();
  let sessionCreatedSent = false;
  let tempImagePaths = [];
  let tempDir = null;
  let participantRecorded = false;
  // ADR-219: set right before query(); recorded with the participant row.
  let spawnPermissionMode = null;
  // Exact prompt text handed to the SDK (and therefore written verbatim into
  // the transcript). Updated to the image-annotated form after handleImages so
  // the authorship hash recorded below matches the transcript line.
  let promptTextForAuthorship = command;
  // B-SEC-DUP-RUN: identity of THIS run, stamped on its activeSessions entry so a
  // late teardown from another run can never remove it (see removeSession).
  // ADR-173: queryClaudeSDK passes the token its launch reservation was taken with.
  const runToken = internalOptions.runToken ?? Symbol('claude-run');
  const runActivity = createRunActivity();

  // B-SEC-DUP-RUN: refuse a SECOND concurrent run on a sessionId that already has
  // a live, still-watched run. `activeSessions` is keyed by sessionId alone, so
  // two runs on one id silently collided: the second overwrote the first's entry
  // (leaving run #1 orphaned — unstoppable by abort and still burning quota),
  // the first to finish removed the OTHER's entry (so its `complete`/idle event
  // fired while the other was still streaming), and both interleaved writes into
  // the same replay RingBuffer. A listener-less ghost is deliberately NOT treated
  // as live, so a stale entry can never lock a conversation out of sending.
  // B-1699 (M2): a run held only for a scheduled wake-up yields to a new message
  // (its hold is released and the run ends) instead of refusing it as session_busy.
  if (sessionId && !isSteerChatCommand(command)) {
    await yieldWakeOnlyHold(sessionId);
  }
  if (sessionId && isSessionRunLive(sessionId)) {
    console.warn(`[SEC-DUP-RUN] refused a concurrent run on session ${sessionId}`);
    // B-515 — هذا الموضع وحده **يبقى** إرسالاً مباشراً بلا تخزين، عن قصد: لا
    // مخزن لهذه المحاولة المرفوضة أصلاً، والمخزن القائم تحت هذا المعرّف ملكُ
    // الجولة الحيّة التي رفضنا مزاحمتها. والكتابة فيه هي بعينها ما بُني
    // B-SEC-DUP-RUN لمنعه («both interleaved writes into the same replay
    // RingBuffer»): ستُعطي الرفضَ رقماً تسلسلياً من عدّاد جولةٍ ليس منها، وتُعيد
    // بثّه لاحقاً لكل مقبس يستأنف تلك الجولة السليمة فيرى فشلاً انقضى.
    // T-1903: a "/steer …" typed into the normal composer is a steer attempt,
    // not a second run — say so instead of a generic busy error. Nothing is
    // injected: steering only exists on the `session-steer` message.
    if (isSteerChatCommand(command)) {
      ws.send(steerRequiresSessionSteerFrame(sessionId, options.clientMsgId));
      permissionExecution?.notStarted();
      return { ok: false };
    }
    const relayedTurn = peerDeliverySessions.has(sessionId);
    ws.send(createNormalizedMessage({
      kind: 'error',
      code: 'session_busy',
      // ADR-219 (qa م-2): a relayed peer turn is named; Stop ends it like any run.
      ...(relayedTurn ? { peerRelayTurn: true } : {}),
      content: relayedTurn
        ? 'This conversation is answering a message relayed from another session. '
          + 'Stop it to take over now, or wait for it to finish.'
        : 'This conversation already has a run in progress. '
          + 'Wait for it to finish (or stop it) before sending another message.',
      sessionId,
      provider: 'claude',
      ...clientMsgIdField,
    }));
    permissionExecution?.notStarted();
    return { ok: false };
  }

  // B-31: verify the project directory exists before attempting spawn.
  // A missing cwd causes a confusing ENOENT after SDK init; surface it early
  // with a classified error the frontend can translate via the error code.
  const cwdToCheck = options.cwd || options.projectPath;
  if (cwdToCheck) {
    const cwdCheck = await checkCwdExists(cwdToCheck);
    if (!cwdCheck.ok) {
      // B-31/B-33: surface the cwd-missing error once, with the isNewSessionError
      // flag set when there is no sessionId yet so the frontend can correlate the
      // failure with the originating request. A second identical message is NOT
      // sent — one classified error is sufficient.
      // ‏`buildCwdMissingPayload` يبني حقولَه صراحةً ولا يمرّر ما لا يعرف، فصدى
      // الهوية يُضاف فوق ناتجه لا داخل وسائطه.
      ws.send(createNormalizedMessage({
        ...buildCwdMissingPayload(cwdCheck.error, {
          sessionId: sessionId || null,
          provider: 'claude',
          isNewSessionError: !sessionId,
        }),
        ...clientMsgIdField,
      }));
      permissionExecution?.notStarted();
      return { ok: false };
    }
  }

  // Record the authenticated human who spawned this run as a session
  // participant. Once per spawn (idempotent at the DB layer too) and only when
  // the WS is authenticated — anonymous/single-user runs carry no userId.
  // Set once the spawn env is final (config dir + cwd); see recordClaudeLaunchTranscript.
  let launchTranscriptContext = null;
  // M3: records the launch path only once the CLI has written the file (retried per event).
  const recordLaunchTranscript = createClaudeLaunchTranscriptRecorder();
  const recordParticipant = (sid) => {
    if (participantRecorded || !sid || !ws?.userId) {
      return;
    }
    participantRecorded = true;
    // ADR-219: the EFFECTIVE mode this spawn handed the CLI, the relay's only mode source.
    recordSessionMode(sid, ws.userId, spawnPermissionMode);
    // ADR-173 (H2): a shared writer is recorded participant/shared_write, never owner.
    participantsDb.recordSpawn(sid, ws.userId, claudeParticipantContext(options, process.cwd()));
    // ADR-273 §3.3: this chat keeps the credential this spawn's env was built from.
    pinTurnCredential({ sessionId: sid, credential: turnCredential, writer: ws });
    // ADR-201 A2 (case g): a just-launched session gets the transcript path its
    // spawn writes to, so pinned readers of the recorded path work before the
    // synchronizer indexes it. After recordSpawn: the fill is admitted only from
    // a spawn participant's credential tree. Never throws.
    recordLaunchTranscript(sid, launchTranscriptContext);
    // Sender attribution (B-MU-UX-FIX-MSG-AUTHOR): remember WHO authored this
    // prompt so history loads can stamp userId onto the transcript's user
    // message (the transcript itself carries no identity). Never throws.
    // ADR-219: a relayed peer message is not authored by this member.
    if (!peerDelivery) messageAuthorsDb.recordUserMessage(sid, ws.userId, promptTextForAuthorship);
  };

  const emitNotification = (event) => {
    notifyUserIfEnabled({
      userId: ws?.userId || null,
      writer: ws,
      event
    });
  };

  // T-822 (§ج-4): held across query()+for-await, released in the finally on EVERY
  // exit path. Declared here (not in the try) so the finally can see it. Stays
  // null unless the seam below engages the lock.
  let chatTurnLock = null;

  // B-524: the 0600 file that carries this run's MCP servers (and with them the
  // connector credentials) instead of the command line. Declared out here so the
  // finally can unlink it on every exit path, including the ones that throw.
  let mcpConfigFile = null;

  // B-117 — keep the CONTROL channel alive past the first `result`.
  //
  // Handing the SDK a STRING prompt sets isSingleUserTurn, and the SDK then does
  // this (sdk.mjs, Query.readMessages): on the FIRST `result` message it calls
  // transport.endInput() — "First result received for single-turn query, closing
  // stdin". stdin is not just the user-input pipe: every control_response the SDK
  // owes the CLI rides it too (SDK-callback hooks, canUseTool). So the moment a
  // run produces one result, the CLI can still keep working — background-agent
  // notifications and queued messages re-enter the loop — but it can no longer
  // reach us. Measured on the live incident (debug log, SampleTwo session
  // e3c36199, 2026-07-26T23:29:09.568Z):
  //   "PreToolUse SDK callback hook cancelled (control stream closed)"
  // and 1ms later the tool result the model saw:
  //   "The user doesn't want to take this action right now. STOP what you are
  //    doing and wait for the user to tell you how to proceed."
  // Nobody denied anything: the CLI cancels a tool whose PreToolUse hook it
  // cannot run (toolDenialKind "cancelled" — same text as a human refusal).
  // Only Agent/Task showed it because they are the only tools matched by an SDK
  // CALLBACK hook; Bash/Edit/Read match COMMAND hooks, which the CLI runs itself
  // and which never touch the control stream. That is why the earlier allowlist
  // fix could not work — the cancellation happens at tool ENTRY, before any
  // permission check.
  //
  // Streaming-input mode (an async generator) leaves stdin — and therefore the
  // control channel — open. We then own the close, and defer it until the run is
  // actually quiet (see armInputClose below). The generator is a factory because
  // the query() call site may run twice (the retry-without-hooks path) and a
  // generator object can only be consumed once.
  let releaseInputStream = () => {};
  // ADR-152 A1 §3.5: set once the run is admitted on a credential principal.
  let unregisterWarmProcess = () => {};
  // ADR-248 Decision 7: this run carries a grantor's /login access token, and
  // Anthropic refused a credential during it (the one relaunch reads this).
  let grantBearerRun = false;
  let grantAuthRejected = false;
  // T-2260: set when Anthropic refused the account of this turn; `words` is its sentence, if any.
  let accountRefused = null;
  // ADR-248 (qa r1 H1): the bearer is near expiry; close at the next quiet point, never mid-turn.
  let grantBearerExpiring = false;
  let grantTurnResultSeen = false;
  let grantExpiryIdle = false;
  const inputStreamRelease = new Promise((resolve) => { releaseInputStream = resolve; });
  let inputCloseTimer = null;
  // B-503: closing this stream is a ONE-WAY door — stdin cannot be reopened, so a
  // delegation issued after this point dies for the rest of the process's life. Yet
  // nothing recorded the moment it happened, which is why every past investigation
  // had to infer it from timestamps in the CLI's own debug file. One line, once, with
  // the reason: `result-immediate` (no continuation predicted), `grace-expired` (the
  // prediction was wrong and the run kept going), `background-idle-cap` (B-1120:
  // background tasks never reported back within the idle ceiling),
  // `background-timeout-cap` (B-1942: a task's declared background timeout plus the
  // continuation wait ran out, beyond the idle ceiling),
  // `scheduled-wakeup-expired` / `scheduled-wakeup-cap` (B-1699: a held wake-up passed
  // its time plus the margin, or lay beyond the idle cap), `abort`, or
  // `run-ended` (the finally).
  let inputReleasedAt = null;
  // T-1903: the run-owned steer controller (null when the run is not eligible:
  // plan mode, unpersisted, unknown starter) and whether it may inject at all.
  // Declared before releaseInput, which closes it.
  let steerRun = null;
  let steerInjectionArmed = false;
  // ADR-254: whether this run's turns came from the user (set once the peer state exists).
  let sessionControlOrigin = null;
  let creationGate = null;
  // B-1694: set once the steerable turn was announced; re-announces it as no
  // longer steerable when input closes while the run is still working.
  let announceSteerClosed = null;
  // B-2322: a reply another session woke, with a person in it, reached its spend limit: everyone is
  // told once and it ends. `spendLimitEnd`: who saw it first, the CLI's own cap or the relay's watch.
  let spendLimitEnd = null;
  const endsAtSpendLimit = () => Boolean(peerDelivery) && steerRun?.personJoin() === 'joined';
  const endAtSpendLimit = (seenBy, limitUsd, hasBackgroundWork) => {
    steerRun.reachSpendCap();
    if (spendLimitEnd) return;
    spendLimitEnd = seenBy;
    const sid = capturedSessionId || sessionId || null;
    bufferThenSend(ws, sid, createNormalizedMessage({
      ...peerSpendLimitNotice({ limitUsd, hasBackgroundWork }), sessionId: sid, provider: 'claude' }));
    if (sid) holdPeerRowsAfterSpendLimit(sid); // the next turn there is a person's, not another capped reply
  };
  // B-1694 (qa condition 2): when the first result that does NOT answer the turn
  // arrived. The turn-result wait counts from here, so CLI chatter that keeps the
  // loop quiet cannot re-arm a full wait forever (as holdAnchorAt does for B-1400).
  let turnResultWaitAnchorAt = null;
  // B-1699: this run's wake-up hold (bounds, drain / new-turn registration, close
  // notice). `notifyWakeHold` is bound to the run's sink once that exists (below).
  let notifyWakeHold = () => {};
  const wakeHold = createWakeHoldController({
    release: (reason) => releaseInput(reason),
    sessionId: () => capturedSessionId || sessionId || null,
    ownerUserId: Number.isInteger(ws?.userId) ? ws.userId : null,
    notify: (payload) => notifyWakeHold(payload),
  });
  // ADR-219 (qa م-5): this run's relay mode, set at spawn; a native hold is releasable.
  let runRelayMode = null;
  // ADR-219 P2 (T-2208): this run's relay state, kept for the finally (rows steered
  // into the run are judged once its message loop is over).
  let runPeerState = null;
  const releaseNativeHold = () => releaseInput('relay-mode-transition');
  // B-1132: the close plan currently armed, and this run's drain hold proof (set once
  // the message loop starts; see claude-drain-hold-registry.ts).
  let armedCloseReason = null;
  let drainHold = null;
  // T-2255: this run's process when the server starts it itself (Windows), set before query().
  let windowsClaude = null;
  const releaseInput = (reason) => {
    const firstRelease = inputReleasedAt === null;
    if (reason === 'result-immediate') windowsClaude?.nothingLeft();
    nativeRelayHoldReleasers.delete(releaseNativeHold);
    turnResultWaitAnchorAt = null;
    const steerWasOpen = Boolean(steerRun && !steerRun.isClosed());
    steerRun?.close(reason === 'abort' ? 'turn_aborted' : 'input_closed');
    if (steerWasOpen && reason !== 'abort' && reason !== 'run-ended') announceSteerClosed?.();
    if (inputReleasedAt === null) {
      inputReleasedAt = Date.now();
      try {
        console.log(
          `[CONTROL-STREAM-CLOSE] session=${capturedSessionId || sessionId || 'NEW'} `
          + `reason=${reason} graceMs=${sdkInputCloseGraceMs()}`
        );
      } catch { /* logging must never break the run */ }
    }
    releaseInputStream();
    // B-1132 (qa L2): after the close, so a failing proof cleanup can never keep the input open.
    try { drainHold?.dispose(); } catch { /* the close already happened */ }
    // B-1699: after the close, so a failing notice can never keep the input open.
    if (firstRelease) {
      try { wakeHold.closed(reason); } catch { /* the notice is best-effort */ }
    }
  };
  const disarmInputClose = () => {
    armedCloseReason = null;
    if (inputCloseTimer) {
      clearTimeout(inputCloseTimer);
      inputCloseTimer = null;
    }
  };
  // Arm only on `result`, and re-arm on every later `result`; ANY message from
  // the CLI disarms it. So the channel stays open across a back-to-back
  // continuation (the failure case: queued task-notifications finish one
  // invocation, the real user message starts the next), and closes shortly after
  // the run really goes quiet — from that point the behaviour is exactly what it
  // was before this fix, so nothing that used to work can regress.
  const armInputClose = (delayMs = sdkInputCloseGraceMs(), reason = 'grace-expired') => {
    disarmInputClose();
    armedCloseReason = reason;
    inputCloseTimer = setTimeout(() => {
      inputCloseTimer = null;
      armedCloseReason = null;
      releaseInput(reason);
    }, delayMs);
    if (typeof inputCloseTimer.unref === 'function') inputCloseTimer.unref();
  };
  // B-1120: the close decision, re-taken after EVERY CLI message — not only on a
  // `result`, since a message landing after the last result used to disarm the
  // timer for good. Nothing is armed while the main loop is working. Once it is
  // quiet: no pending task → the B-117 path unchanged (immediate close unless a
  // continuation is possible, else the grace); pending tasks → hold the channel,
  // bounded by the idle ceiling, so their notification finds it still open; a task
  // just ended → wait for its notification cycle (longer than the grace).
  // B-1694: `turnAnswered` — a result for the turn's own message was seen; until
  // then a result (e.g. for a stale queued notification) never closes at once.
  // The close plan WITHOUT wake-ups. `holds`: the run has a reason of its own to
  // keep the channel open (T-1903 steer, B-1400 pending task, B-1120 continuation,
  // B-1694 unanswered turn); otherwise the B-117 grace or an immediate close.
  const baseClosePlan = (taskState, continuationPossible, turnAnswered) => {
    if (steerRun?.hasPendingWork()) {
      return { holds: true, delayMs: sdkBackgroundHoldIdleMaxMs(), reason: 'steer-hold-cap' };
    }
    if (taskState.pending > 0) {
      // B-1400: idle counted from the last result or pending-task activity, not from
      // this message — unrelated CLI chatter no longer re-arms a full hour.
      // B-1942: a task that declared a longer background timeout holds until that
      // timeout plus the continuation wait (its notification cycle), never longer.
      const idleUntil = taskState.holdAnchorAt + sdkBackgroundHoldIdleMaxMs();
      const timeoutUntil = taskState.timeoutHoldUntil ? taskState.timeoutHoldUntil + sdkContinuationWaitMs() : 0;
      return timeoutUntil > idleUntil
        ? { holds: true, delayMs: Math.max(0, timeoutUntil - Date.now()), reason: 'background-timeout-cap' }
        : { holds: true, delayMs: Math.max(0, idleUntil - Date.now()), reason: 'background-idle-cap' };
    }
    if (taskState.continuationExpected) {
      return { holds: true, delayMs: sdkContinuationWaitMs(), reason: 'continuation-wait-expired' };
    }
    if (!turnAnswered) {
      // Accepted (qa B-1694): a task-notification result with queued_turn_count > 0
      // and no stamped uuid (non-receipt path) cannot be told apart from a stale one,
      // so it waits up to this cap before the input closes — never longer.
      const anchorAt = turnResultWaitAnchorAt ?? Date.now();
      return { holds: true, delayMs: Math.max(0, anchorAt + sdkContinuationWaitMs() - Date.now()),
        reason: 'turn-result-wait-expired' };
    }
    if (continuationPossible) return { holds: false, delayMs: sdkInputCloseGraceMs(), reason: 'grace-expired' };
    return { holds: false, delayMs: null, reason: 'result-immediate' };
  };
  const applyClosePlan = (plan) => (plan.delayMs === null
    ? releaseInput(plan.reason) : armInputClose(plan.delayMs, plan.reason));
  // B-1120: the close decision, re-taken after EVERY CLI message — not only on a
  // `result`, since a message landing after the last result used to disarm the
  // timer for good. Nothing is armed while the main loop is working.
  // B-1699: a pending wake-up holds the channel too, but never shortens a longer
  // hold of the run's own (M1: the longer delay wins). Only a run held for nothing
  // but a wake-up is registered as such: a drain or a new user message releases it,
  // the restart scan exempts it, and the listener/quota guards watch it.
  // `renewal`: this message is a top-level result, so the hold is being renewed.
  const reconsiderInputCloseNow = (taskState, continuationPossible, turnAnswered, wakeState = null,
    renewal = false) => {
    disarmInputClose();
    wakeHold.setWakeOnly(false);
    nativeRelayHoldReleasers.delete(releaseNativeHold);
    grantExpiryIdle = false;
    if (inputReleasedAt !== null || !taskState.quiet) return;
    const base = baseClosePlan(taskState, continuationPossible, turnAnswered);
    // ADR-248 (qa r1 H1): quiet with nothing of its own to wait for — the turn answered,
    // no task, steer or continuation pending — so an expiring grant bearer may close now.
    grantExpiryIdle = !base.holds;
    const wake = wakeState ? wakeHold.plan(wakeState, taskState.holdAnchorAt) : null;
    if (grantBearerExpiring && grantExpiryIdle) {
      // Owner decision 2026-12-09: a pending wake-up is dropped, and the member is told.
      releaseInput(wake && !('release' in wake) ? GRANT_WAKEUP_CLOSE_REASON : 'credential-expiring');
      return;
    }
    // ADR-219 (qa م-5): a native run held for background tasks or a wake-up is releasable.
    if (runRelayMode === 'native' && (taskState.pending > 0 || (wake && !('release' in wake)))) {
      nativeRelayHoldReleasers.add(releaseNativeHold);
    }
    if (!wake) {
      applyClosePlan(base);
    } else if ('release' in wake || wakeHold.draining()) {
      // Ended (or draining): the wake-up adds nothing; a hold of the run's own still
      // applies at its own delay, never extended by the wake-up (qa round 2 H1).
      if (base.holds) applyClosePlan(base);
      else releaseInput('release' in wake ? wake.release : 'drain-scheduled-wakeup');
    } else if (base.holds) {
      applyClosePlan(wake.delayMs > base.delayMs ? wake : base);
    } else {
      wakeHold.setWakeOnly(true, renewal);
      armInputClose(wake.delayMs, wake.reason);
    }
  };
  // B-1132: after every re-plan the drain hold proof follows the plan actually armed.
  const reconsiderInputClose = (taskState, ...rest) => {
    try {
      reconsiderInputCloseNow(taskState, ...rest);
    } finally {
      drainHold?.sync(inputReleasedAt === null ? armedCloseReason : null, taskState.holdAnchorAt);
    }
  };

  // قرارُ المحرّك يُقرأ في `catch` أدناه (B-411، ‏96f5752b)، فيلزم أن يعيش خارج
  // `try`. كان كلاهما `const` داخل `try`، فكان كل فشلٍ في هذه الجولة يرتدّ
  // `ReferenceError: injectedHosts is not defined` **قبل** بناء حمولة الخطأ
  // بأسطر — فلا خطأ يصل صاحبه ولا إشعار فشل يُطلق، والجولة تنتهي صامتة تماماً.
  // القيمة الابتدائية `null` هي بعينها معنى «لم يُشتبك محرّك»، فمسار الفشل
  // المبكّر يقرأ الحقيقة لا صدفةً.
  let injectedHosts = null;
  let effectiveEngineProvider = null;
  // ADR-227: the local-engine verdict of this run (null on every other path).
  let localEngine = null;
  // B-1136: declared out here so the catch below can tell a STOP-driven kill apart.
  let runAbortController = null;
  // B-1399: out here too — an interrupt() that answered leaves the controller
  // un-aborted, so the catch reads the abort mark on the query handle instead.
  let queryInstance = null;
  // Agent-progress P0 (N3): this run's progress fold, reachable from the catch so
  // the process-exit settlement runs on every end of the CLI process.
  let exitProgressFold = null;
  // ADR-173 P3 bridge result; out here so the finally runs the ADR-269 link check.
  let resumeBridge = null;

  try {
    // B-1399: a new turn on a session whose previous run already ended must not
    // hand that run's terminal frames (error/complete) to a client that attaches
    // with lastSeq=0. Clears the retained frames only; the seq line continues.
    if (sessionId) {
      claudeSessionRegistry.clearInactiveBuffer(sessionId);
    }
    let resolvedModel = await providerModelsService.resolveResumeModel(
      'claude',
      sessionId,
      options.model,
    );

    // Build the accepted-model set from the dynamic Claude catalog so any model
    // the picker offers (e.g. claude-fable-5) passes validation. This reads the
    // existing cached SWR layer (fast, in-memory; refresh runs in the background),
    // so it never blocks or slows the send hot path. On any failure we leave the
    // set undefined, and mapCliOptionsToSDK falls back to the static list — the
    // send path is never broken by catalog issues.
    let validModelValues;
    let catalogOptions = CLAUDE_FALLBACK_MODELS.OPTIONS;
    try {
      const { models: catalog } = await providerModelsService.getProviderModels(
        'claude',
        { credential: carriedCredentialHandle(options, ws?.userId) },
        ws?.userId ?? null,
        options.authenticatedPrincipal,
      );
      validModelValues = buildValidClaudeModelValues(catalog);
      if (Array.isArray(catalog?.OPTIONS)) catalogOptions = [...catalog.OPTIONS, ...catalogOptions];
    } catch {
      validModelValues = undefined;
    }

    // T-2087 / ADR-223 §3: `/compact` runs on a model that can still hold the
    // conversation — the last one the guard admitted, else the one the
    // transcript says served it (1M tag restored) — read on the server and
    // checked against the accepted set, never from client options. This turn
    // only; the session's pin is untouched.
    const compactionModel = await resolveClaudeCompactionModel({
      command,
      sessionId,
      accepted: validModelValues instanceof Set ? validModelValues : buildValidClaudeModelValues(null),
      lastAdmitted: sessionId ? contextGuard.lastAdmittedModel(sessionId) : null,
      catalogOptions,
    });
    if (compactionModel) resolvedModel = compactionModel;

    // T-1665: a RESUMED session's model is read back from its own transcript
    // (resolveResumeModel → getCurrentActiveModel), so it arrives as the API id
    // the run actually used (`claude-opus-5`), while the catalog lists picker
    // aliases (`opus[1m]`). Validating that id against the alias list rejected
    // it and coerced the session to `default` — a different model — on every
    // turn: the whole prompt cache was rewritten (~130–330k tokens each time)
    // and the user was silently moved off the model they chose. 67 such
    // substitutions were logged in the two weeks before this fix. A model the
    // session is already running on is, by construction, one the account can
    // run, so it is accepted verbatim for a resume. A brand-new session (no
    // sessionId) still validates the picker value exactly as before.
    if (sessionId && typeof resolvedModel === 'string' && resolvedModel.trim()) {
      validModelValues = new Set(validModelValues instanceof Set ? validModelValues : buildValidClaudeModelValues(null));
      validModelValues.add(resolvedModel.trim());
    }

    // Map CLI options to SDK format
    const requestedModelForRun = resolvedModel || options.model;
    const sdkOptions = mapCliOptionsToSDK({
      ...options,
      model: requestedModelForRun,
    }, validModelValues);
    // ADR-219 D1: the relay mode is fixed for this run at spawn (refuse in relay mode).
    const peerRun = createPeerRunState({
      activeMemberCount: readActiveMemberCount(), userId: ws?.userId ?? null, sessionId: sessionId || null,
      permissionMode: sdkOptions.permissionMode, delivery: peerDelivery,
    });
    applyPeerRelayOptions(sdkOptions, peerRun, peerDelivery);
    runRelayMode = peerRun.relayMode;
    runPeerState = peerRun;
    // ADR-254: control_sessions acts only in a turn the user started in this conversation.
    // ADR-219 P2 (T-2208): the hop is read live, so a peer row steered in later denies it too.
    sessionControlOrigin = createSessionControlOriginGuard({
      get peerHop() { return peerRun.peerHop; },
      foreignSteerInjected: () => Boolean(steerRun?.everForeignInjected()),
    });
    // ADR-219 qa H2/C1: once other members' steers join this run, its relay sends need all their rights.
    peerRun.foreignSenders = () => steerRun?.foreignSenderUserIds() ?? [];

    // T-1665: a substitution must never be silent to the USER — a console.warn
    // is invisible from the chat. Surface it as a status line so the person who
    // picked a model sees which one is actually running.
    if (
      typeof requestedModelForRun === 'string'
      && requestedModelForRun.trim()
      && requestedModelForRun.trim() !== 'auto'
      && sdkOptions.model !== requestedModelForRun.trim()
    ) {
      bufferThenSend(ws, sessionId || null, createNormalizedMessage({
        kind: 'status',
        text: `النموذج المطلوب "${requestedModelForRun.trim()}" غير متاح في هذا الحساب — تعمل الجولة على "${sdkOptions.model}"`,
        sessionId: sessionId || null,
        provider: 'claude',
        canInterrupt: true,
      }));
    }

    // Lazy model-discovery: the exact model value the SDK will run with (after
    // validation/coercion in mapCliOptionsToSDK). If this run later fails with a
    // model_not_found / 404 the model is recorded as broken for this user. Skip
    // the provider default sentinel — 'default' is never an unreleased model and
    // must never be hidden.
    const runModelForDiscovery =
      typeof sdkOptions.model === 'string' && sdkOptions.model !== CLAUDE_FALLBACK_MODELS.DEFAULT
        ? sdkOptions.model
        : null;
    let unreleasedModelRecorded = false;

    // Per-user credential isolation (B-ISO-CLAUDE): rebuild the spawn env via the
    // central resolver so each authenticated user gets their own CLAUDE_CONFIG_DIR
    // while conversations/instructions stay shared via symlinks. ADR-152 A1 §3.4:
    // a run without a signed-in member is refused (CREDENTIAL_ACTOR_REQUIRED).
    // ADR-273 PIN: the handle the entry point admitted for this turn (never re-decided).
    turnCredential = turnCredentialHandle(options, assertModelRunActor(ws?.userId), 'claude', sessionId);
    sdkOptions.env = claudeSpawnEnvFor(assertModelRunActor(ws?.userId), sdkOptions.env, { credential: turnCredential });
    // ADR-203: point <CLAUDE_CONFIG_DIR>/skills at the shared or private skills the
    // resolver chose (deferred while another session of that tree is live). Never throws.
    reconcileClaudeSkillsForEnv(sdkOptions.env);

    // B-1930: announce the one image dir the assistant-images route serves for this
    // working tree (NASSAJ_IMAGE_DIR + one system-prompt line), so image fences
    // stop pointing at guessed paths the route refuses. Set BEFORE the iron-rule
    // guard below so the guard stays the last check on the final env (B-1930 review B5).
    applyAssistantImageDir(sdkOptions, sdkOptions.cwd ?? options.cwd ?? options.projectPath ?? null);
    // T-2179: the pinned design skill folder (its pointer rides systemPrompt.append via the facade).
    applyDesignSkill(sdkOptions);

    // Iron-rule re-check on the FINAL env actually handed to the subprocess.
    // resolveProviderEnv spreads the base env (ANTHROPIC_BASE_URL included) and
    // never strips it, so validate again here — fail-closed before query().
    // The CLI also applies env.ANTHROPIC_BASE_URL (and Bedrock/Vertex siblings)
    // from every settings file it loads — managed, the per-user CLAUDE_CONFIG_DIR,
    // and the project's own .claude/settings(.local).json — downstream of the
    // spawn env. B-1764: validate them all at the run's cwd under the same
    // allowlist so a base URL planted in a shared project cannot bypass the guard.
    await assertClaudeSpawnEnvAllowed(sdkOptions.env, { cwd: sdkOptions.cwd ?? options.cwd ?? null });
    // ADR-201: the spawn context the launch transcript path is derived from.
    launchTranscriptContext = {
      cwd: sdkOptions.cwd ?? options.cwd ?? null, configDir: sdkOptions.env?.CLAUDE_CONFIG_DIR ?? null,
    };

    // T-1910 S2: the admitted run's child identity is evidence for its decision. Recorded once;
    // a refused record is only logged (a failed write already blocked the generation inside the
    // gateway) and never breaks the run: without identity a dead run still fences its scope.
    let permissionChildRecorded = false;
    const recordPermissionChild = (identity) => {
      if (!permissionExecution || permissionChildRecorded || !identity
        || typeof permissionExecution.attachChildIdentity !== 'function') return;
      permissionChildRecorded = true;
      try {
        permissionExecution.attachChildIdentity(identity);
      } catch (error) {
        console.error('[Claude] permission child identity not recorded', {
          code: error?.code || error?.message || 'CHILD_IDENTITY_NOT_RECORDABLE',
        });
      }
    };
    // T-897: unified provider cage (behind NASSAJ_PROVIDER_CAGE, default OFF).
    // When on, route the SDK's Claude Code spawn through bwrap so it cannot read
    // other users' ~/.nassaj-users trees or reach host runtime sockets. Returns
    // undefined when the flag is off ⇒ the option is never set and the SDK keeps
    // its stock local spawn (byte-identical off path).
    const cagedClaudeSpawn = buildCagedSdkSpawn({
      userId: ws?.userId ?? null,
      authenticatedPrincipal: options.authenticatedPrincipal,
      cwd: sdkOptions.cwd ?? null,
      // Own process group, identity recorded at the spawn seam itself.
      processGroup: Boolean(permissionExecution),
      onSpawn: permissionExecution
        ? (child) => recordPermissionChild(readRuntimeProcessIdentity(child.pid))
        : undefined,
    });
    if (cagedClaudeSpawn) {
      sdkOptions.spawnClaudeCodeProcess = cagedClaudeSpawn;
    }

    // Per-user commit authorship (B-MU-UX-GIT-ID): inject GIT_AUTHOR_*/
    // GIT_COMMITTER_* for the authenticated user so any commit the agent makes
    // during this run is attributed to the brother who spawned it — independent
    // of the credential-isolation policy above (attribution, not isolation).
    // Empty when the user has no stored identity -> the agent's commits fall
    // back to the system git config (current behavior). No global config write.
    Object.assign(sdkOptions.env, buildGitAuthorEnv(ws?.userId ?? null));

    // Frozen-session indicator: the SDK never exposes the spawned CLI's pid,
    // so tag the child env with a unique value the process monitor can match
    // against /proc/<pid>/environ to find the pid and watch for kill -STOP.
    // T-1910 S2: an admitted run carries the durable tag pe-<decisionId>, inherited by every
    // descendant, so the decision's processes stay identifiable across a server restart.
    const permissionRunTag = permissionProcessTag(permissionExecution?.decisionId);
    const processRunTag = permissionRunTag ?? crypto.randomUUID();
    sdkOptions.env[PROCESS_TAG_ENV_VAR] = processRunTag;
    // Stock (uncaged) spawn: the SDK hides the pid, so find the one direct child carrying the
    // exact tag once the CLI has spoken. Uncertain reads record nothing (the fence stays).
    let permissionChildScanned = false;
    const scanPermissionChildOnce = () => {
      if (permissionChildScanned || cagedClaudeSpawn || !permissionRunTag) return;
      permissionChildScanned = true;
      recordPermissionChild(findDirectChildByProcessTag(permissionRunTag));
    };

    // B-1136: this run's hard-stop handle. interrupt() is a control request and
    // never settles once the control stream is closed, so STOP needs a path that
    // does not use that channel: aborting this controller makes the SDK close the
    // transport and SIGTERM→SIGKILL the CLI child (the caged spawn forwards it).
    runAbortController = new AbortController();
    sdkOptions.abortController = runAbortController;
    // qa r2 #1: a privileged stop or the valve can end this launch before it registers.
    if (sessionId) launchReservations.attachAbort(sessionId, runToken, () => runAbortController.abort());

    // B-86: when the control flag is enabled, pass CLAUDE_CODE_WORKFLOWS=1 to the
    // CLI to activate the Workflow/multi-agent orchestration (ultrawork) tier of
    // ultracode. Applied here, AFTER resolveProviderEnv rebuilds sdkOptions.env,
    // so it survives onto the final env handed to query(). Disabled by default
    // (flag '0'/'false'/unset) — no behaviour change for any existing run. This
    // only adds one env var to the spawn; it never touches the SDK tool
    // definitions, allowedTools/disallowedTools, or the prompt-keyword path.
    Object.assign(sdkOptions.env, (process.env.ENABLE_ULTRACODE_WORKFLOWS === 'true' || process.env.ENABLE_ULTRACODE_WORKFLOWS === '1'
      ? { CLAUDE_CODE_WORKFLOWS: '1' }
      : {}));

    // Load MCP configuration from THIS spawn's config dir (B-346), not the
    // operator's home. sdkOptions.env was rebuilt by resolveProviderEnv above.
    if (permissionExecution?.mode !== 'enforce') {
      const mcpServers = await loadMcpConfig(options.cwd, sdkOptions.env.CLAUDE_CONFIG_DIR);
      if (mcpServers) {
        sdkOptions.mcpServers = mcpServers;
      }
    } else {
      delete sdkOptions.mcpServers;
    }

    // ADR-037 (B-248/T-1031): both options.allowVendorDelegation (below) and
    // options.engineProvider (B-ENG, further down) are now LIVE, user-reachable
    // features — the UI surface has landed, this is no longer a dormant seam.
    // Client path for allowVendorDelegation: the "allow delegating subtasks to other
    // models" checkbox in PermissionsContent.tsx (default false, seeded in
    // useSettingsController.ts) sets toolsSettings.allowVendorDelegation, which
    // useChatComposerState.ts copies onto claudeOptions.allowVendorDelegation before
    // send; engineProvider is set the same way from the pinned engine. The transport
    // forwards them unchanged — chat-websocket.service passes data.options verbatim to
    // queryClaudeSDK with no allow-list/strip — so they arrive here exactly as the
    // user set them. NO environment flag gates either path (unlike the ultracode
    // workflows var above); the *effective* precondition for a working delegation is
    // the settings toggle AND a per-user stored vendor key — buildVendorDelegateMcp
    // registers the tool whenever the toggle is on, but the tool itself returns an
    // error unless getProviderKey(userId, provider) yields a key. When both options
    // are unset (the default) engineProvider is undefined (injectedHosts stays null,
    // the base-URL guard is a no-op, the Claude model is untouched) and
    // allowVendorDelegation is falsy (no vendor-delegate MCP is registered), so the
    // normal official path is unchanged.
    //
    // B-DEL-6: when the agent is permitted to delegate subtasks to hosted vendor
    // models, register the per-spawn vendor-delegate MCP server. Built fresh here
    // with the spawning user's id captured in its closure — no global instance —
    // so each user's delegation uses only their own stored vendor key.
    if (options.allowVendorDelegation && permissionExecution?.mode === 'enforce') {
      throw Object.assign(
        new Error('External provider delegation is unavailable under permission-parity v1.'),
        { code: 'PERMISSION_EXTERNAL_DELEGATION_DENIED' },
      );
    }
    if (options.allowVendorDelegation) {
      sdkOptions.mcpServers = {
        ...(sdkOptions.mcpServers || {}),
        'vendor-delegate': buildVendorDelegateMcp(ws?.userId ?? null),
      };
    }

    // ADR-254 (T-2209): stop/close/reopen the user's other sessions on their explicit
    // request. Identity is the server-held ws.userId captured here, never model input;
    // no allow rule is added, so the call takes the normal canUseTool path. Like every
    // MCP server it is absent under permission-parity enforcement (mcpServers deleted
    // above). Spread last, so a user MCP config cannot shadow the name. qa I1: only a
    // member's chat turn carries it (the server-only SESSION_CONTROL_TURN mark set by the
    // chat dispatch); git commit messages, /api/agent and other runners never do.
    const sessionRun = {
      userId: Number.isSafeInteger(ws?.userId) && ws.userId > 0 ? ws.userId : null,
      principal: options.authenticatedPrincipal ?? null,
      liveSessionId: () => capturedSessionId || sessionId || null,
      originDenial: () => (sessionControlOrigin ? sessionControlOrigin.denial() : 'origin_denied'),
      get permissionMode() { return peerRun.permissionMode; },
    };
    if (options[SESSION_CONTROL_TURN] === true && permissionExecution?.mode !== 'enforce') {
      if (!peerDelivery && !options[GRANT_RELAUNCH_OPTION] && !options[CREATION_GUARD]) {
        creationGate = claudeCreationGate(sessionRun);
      }
      sdkOptions.mcpServers = {
        ...(sdkOptions.mcpServers || {}),
        [SESSION_CONTROL_SERVER_NAME]: buildSessionControlMcp(sessionRun, creationGate),
      };
    }

    // ADR-280 R5: on a one-member node Claude keeps its own session tools, which reach only running Claude
    // processes, beside nassaj's for every other session. ADR-281: reminder tools on every node.
    const nativeRelay = options[SESSION_CONTROL_TURN] === true && permissionExecution?.mode !== 'enforce'
      ? relayServerForNativeRun(peerRun, { cwd: options.cwd ?? null, liveSessionId: () => capturedSessionId || sessionId || null,
        servers: sdkOptions.mcpServers || {} }) : null;
    if (nativeRelay) {
      sdkOptions.mcpServers = { ...(sdkOptions.mcpServers || {}), ...nativeRelay.servers };
      sdkOptions.allowedTools = [...(sdkOptions.allowedTools || []), ...nativeRelay.toolNames];
    }

    // B-ENG-4: "Claude engine on a vendor endpoint" (ADR-037).
    // 1) Optionally point the SDK's ANTHROPIC_BASE_URL/AUTH_TOKEN at the selected
    //    per-user engine provider (returns the authorized host set, or null when
    //    no engine provider is engaged — never half-injects).
    // 2) Collect any *_BASE_URL declared in the resolved settings.json (the same
    //    channel Claude Code reads at spawn) so the guard vets them too.
    // 3) Fail-closed guard: throw unless every base URL the SDK will see points at
    //    the official Anthropic host, this spawn's engine host, or an operator
    //    escape hatch (Bedrock/Vertex flags or NASSAJ_ALLOWED_ANTHROPIC_HOSTS).
    // This runs before BOTH query() calls below (the no-hooks retry reuses the
    // same sdkOptions.env), so it covers every spawn path.
    //
    // B-222: an engine the user PINNED to this chat but that cannot be honoured
    // (no stored key, or not an eligible engine) throws
    // ENGINE_PROVIDER_UNAVAILABLE here instead of falling through to official
    // Anthropic. Substituting a different vendor for the one the user chose is
    // never a safe degradation — the catch below surfaces it as a visible error.
    //
    // ADR-088 (B-258/B-262): the engine to engage is no longer the client's
    // word alone. resolveSessionEnginePinForSpawn consults the server's own
    // pin (sessions.engine_provider) and the conservative history inference,
    // then applies the decision table. Enforcement is server-authoritative by
    // default; an explicit NASSAJ_ENGINE_PIN_ENFORCE=0 is rollback shadow mode.
    // Throws ENGINE_PIN_AMBIGUOUS only under enforcement (fail-closed instead
    // of guessing which vendor should see the payload).
    const runProfile = await resolveClaudeRunProfileOrThrow({
      userId: ws?.userId ?? null,
      authenticatedPrincipal: options.authenticatedPrincipal,
      sessionId: sessionId || null,
      clientEngine: options.engineProvider,
      baseEnv: sdkOptions.env,
      envAlreadyIsolated: true,
      requireKnownResumePin: Boolean(sessionId),
      failOnAmbiguous: Boolean(sessionId),
      cwd: sdkOptions.cwd ?? null,
      // ADR-227: the client's RAW model id — mapCliOptionsToSDK has already
      // coerced sdkOptions.model to the Claude catalog.
      requestedModel: options.model ?? null,
      // ADR-248: the one relaunch after a grant 401 renews the grantor token whatever its clock says.
      grantBearer: options[GRANT_RELAUNCH_OPTION] === true ? 'force' : 'refresh',
      credential: turnCredential,
    });
    sdkOptions.env = runProfile.env;
    // The profile's engine is authoritative: a vendor-engine turn spends that vendor's key.
    turnCredential = runProfile.credential ?? turnCredential;
    grantBearerRun = runProfile.credential?.grantBearer?.source === 'oauth';
    // ADR-152 A1 §3.5 (AT3): this CLI may outlive its turn (wake-up, background
    // task hold). If the credential principal it runs on changes (grant revoked,
    // declined, owner disabled), its input closes: the running turn finishes,
    // no further turn starts on the former grantor's credential.
    // Recorded under the credential unit it was admitted on (glm for a glm-engine
    // run), so only a change of THAT unit's principal ends it (qa M3).
    unregisterWarmProcess = registerWarmCredentialProcess({
      userId: ws.userId,
      unit: runProfile.credential?.unit ?? 'claude',
      ownOnly: runProfile.credential?.ownOnly ?? false,
      credentialId: turnCredential?.credentialId,
      // ADR-248 Decision 7 (qa r1 H1): 10 min before the grant bearer expires the run is
      // asked to expire: it closes now only when idle, else after its turn's result.
      expiresAt: runProfile.credential?.grantBearer?.expiresAt ?? null,
      sessionKey: () => capturedSessionId || sessionId || null,
      expire: () => {
        grantBearerExpiring = true;
        if (grantExpiryIdle) releaseInput(wakeHold.heldForWakeup() ? GRANT_WAKEUP_CLOSE_REASON : 'credential-expiring');
      },
      terminate: (reason) => releaseInput(reason),
    });
    applySettingsPermissionMode(sdkOptions);
    // ADR-280 D1: a delivery runs in the target's own recorded mode; neither the settings
    // nor the parity path replaces it, and nothing lifts it to bypass.
    if ((peerDelivery || options[CREATION_GUARD]) && options.permissionMode !== 'bypassPermissions') {
      sdkOptions.permissionMode = options.permissionMode || 'default';
      delete sdkOptions.allowDangerouslySkipPermissions;
    }
    // ADR-219 (qa م-A): the sender category and the hook follow the FINAL mode the SDK gets.
    settlePeerRunMode(peerRun, sdkOptions.permissionMode);
    effectiveEngineProvider = runProfile.effectiveEngine ?? null;
    injectedHosts = runProfile.engineHosts;
    localEngine = runProfile.local ?? null;

    // ADR-173 rev.3 P3: on the FINAL config dir (engine pin / grant applied), make this
    // resume replay the conversation's one recorded transcript. A shared writer's resume
    // is re-authorized and bridged, or refused before anything spawns; others: no-op.
    if (sdkOptions.resume) {
      try {
        resumeBridge = await ensureClaudeResumeReachable({
          sessionId: sdkOptions.resume, recordedJsonlPath: recordedClaudeTranscriptPath(sdkOptions.resume),
          runCwd: sdkOptions.cwd ?? options.cwd ?? null, configDir: sdkOptions.env?.CLAUDE_CONFIG_DIR ?? null,
          sharedResume: options.sharedResume === true, userId: ws?.userId ?? null,
        });
      } catch (error) {
        ws.send(createNormalizedMessage({ kind: 'complete', exitCode: 1, success: false, notStarted: true,
          code: error?.code || 'shared_write_transcript_unavailable', error: error?.message || 'Shared writing refused.',
          sessionId: sdkOptions.resume, provider: 'claude', ...clientMsgIdField }));
        return { ok: false }; // the finally settles the unconsumed permission as not started
      }
    }

    // B-421: a resume replays the ENTIRE transcript to the API every turn, so a
    // single malformed content block is permanent — the session 400s forever and
    // never heals itself. The one that bit us came from a vendor ENGINE
    // (ADR-037): z.ai answered with its own `call_…` id inside a
    // `server_tool_use` block, which the API validates against `^srvtoolu_`.
    //
    // Placed AFTER the engine pin resolves so the audit row names the engine the
    // SERVER decided on (ADR-088), not the client's word — the whole diagnostic
    // value here is knowing WHICH vendor writes rejectable blocks. Still before
    // query(), and only on a resume: a new session has no file to fix.
    //
    // Fail-open twice over: the repair swallows every error, and the audit write
    // never throws. A session that would have spawned still spawns.
    if (sdkOptions.resume) {
      // ADR-173: the recorded file's home, never the writer's tree (never through its links).
      const repair = repairResumeTranscript({
        sessionId: sdkOptions.resume,
        cwd: sdkOptions.cwd ?? options.cwd ?? null,
        configDir: resumeBridge?.transcriptHome ?? sdkOptions.env?.CLAUDE_CONFIG_DIR ?? null,
      });
      if (repair.repaired > 0) {
        // Without this row the repair is invisible: a SECOND occurrence under a
        // different API-validated field would again surface only as a user's
        // dead session. Types and tool names only — no ids, inputs or results.
        auditLogDb.record('transcript_block_repaired', {
          userId: ws?.userId ?? null,
          metadata: {
            sessionId: sdkOptions.resume,
            engineProvider: publicEngineValue(effectiveEngineProvider) ?? OFFICIAL_ENGINE,
            blocks: repair.blocks,
            lines: repair.lines.length,
            kinds: [...new Set((repair.seen ?? []).map((s) => `${s.type}:${s.name ?? '-'}`))],
          },
        });
      }
    }

    // T-1209: the write fence follows the ENGAGED engine — `injectedHosts !== null`
    // is the same proof of engagement `recordSessionEnginePin` trusts, never the
    // client's word. The official Anthropic path leaves this false, so nothing
    // about it changes.
    const engineWriteFenceActive = injectedHosts !== null && isEngineWriteFenceEnabled();

    // When (and only when) an engine provider was actually engaged, re-assert the
    // caller's model id verbatim.
    //
    // ⚠️ DO NOT DELETE — this is load-bearing, not documentation. The comment that
    // stood here called it "a behavioural no-op … no coercion exists here"; that
    // was simply false. `mapCliOptionsToSDK` (claude-sdk.js:886-902) validates the
    // model against the CLAUDE catalog and rewrites anything outside it to
    // CLAUDE_FALLBACK_MODELS.DEFAULT — and a vendor id like `kimi-k3` or `glm-5.2`
    // is by definition outside it. These three lines are the ONLY thing that puts
    // the user's actual model back before the request leaves. Remove them and
    // every run on a vendor engine asks Moonshot/z.ai for an Anthropic model id
    // and dies, while the comment tells the next reader it was safe.
    //
    // With no engine engaged we leave sdkOptions.model exactly as mapped.
    //
    // ADR-088 (بند 9) hardening of the restore itself: prefer `resolvedModel`
    // (the session's transcript truth — what resolveResumeModel actually
    // computed before mapCliOptionsToSDK squashed it) over the client's
    // options.model, and verify MEMBERSHIP in the engine's catalog before
    // sending. A vendor session polluted by a leaked official turn resolves to
    // a claude-* id (incident 43b0dc60), and sending that to Moonshot/z.ai is
    // a guaranteed dead turn; the engine's own default is the safe landing.
    if (localEngine) {
      // ADR-227: the local server's own model id, resolved and vetted by the run
      // profile (never the transcript's, which records the server's file path).
      sdkOptions.model = localEngine.model;
    } else if (injectedHosts !== null && effectiveEngineProvider) {
      let engineCatalog = null;
      try {
        engineCatalog = (await providerModelsService.getProviderModels(
          effectiveEngineProvider,
          { credential: turnCredential },
          ws?.userId ?? null,
          options.authenticatedPrincipal,
        )).models ?? null;
      } catch {
        engineCatalog = null;
      }
      const engineModel = pickEngineModel({
        engine: effectiveEngineProvider,
        resolvedModel,
        clientModel: options.model,
        catalog: engineCatalog,
        warn: (msg) => console.warn(`[engine-pin] ${msg}`),
      });
      if (engineModel) {
        sdkOptions.model = engineModel;
      }
    }

    // Handle images - save to temp files and modify prompt
    const imageResult = await handleImages(command, options.images, options.cwd);
    // A rejected image (too large, unsanitizable SVG, unwritable) must reach the
    // person who attached it. Silently dropping it left the model answering
    // about pictures it never received, which reads as a hallucination.
    if (imageResult.failures && imageResult.failures.length > 0) {
      console.warn('[chat-images] rejected attachments:', imageResult.failures);
      // B-515: مخزَّنة ثم مُرسَلة. المفتاح `sessionId` لأن الجولة لم تلتقط
      // معرّفها بعد؛ ومحادثة وليدة (بلا معرّف) تمرّ بلا تخزين كما يمرّ أوّلُ
      // بثّها في `sendAndBuffer` سواءً بسواء.
      bufferThenSend(ws, sessionId || null, createNormalizedMessage({
        kind: 'error',
        code: 'image_rejected',
        content:
          `${imageResult.failures.length} attached image(s) were not sent: `
          + imageResult.failures.map((f) => f.reason).join('; '),
        sessionId: sessionId || null,
        provider: 'claude',
      }));
    }
    // Handle attachment files - append their paths after the image annotation.
    // No-op (returns the same string) when options.files is empty, so the
    // authorship hash for fileless messages is unchanged.
    const fileResult = handleFiles(imageResult.modifiedCommand, options.files, sdkOptions.cwd ?? options.cwd);
    // Ultracode (UI intensity 4): besides the SDK effort='max' set above, the
    // CLI's "deeper reasoning + multi-agent workflow" super-modes are activated
    // by magic keywords in the prompt text. Append them here so ultracode takes
    // real effect (no-op for every other effort value). Applied after the image
    // annotation so the keywords ride along on the exact text the CLI receives.
    // ADR-219 م-2: human text can never carry a peer wrapper (a delivery's wrapper is ours).
    const finalCommand = peerDelivery
      ? fileResult.modifiedCommand
      : escapePeerWrapperTags(maybeApplyUltracodeKeywords(fileResult.modifiedCommand, options.effort));
    tempImagePaths = imageResult.tempImagePaths;
    tempDir = imageResult.tempDir;
    // The transcript stores the prompt exactly as handed to the SDK, so
    // authorship must hash the same text (recordParticipant runs only after
    // this point).
    promptTextForAuthorship = finalCommand;

    // T-937 (ADR-064 baseline, path ①): the repo root whose ground-truth this
    // session's coordinator delegations are anchored against — the session's own
    // project cwd. When neither is known it stays undefined and nothing is
    // injected (B-1250: there is no fallback root). Captured once here so the
    // hook closure below never recomputes it.
    const coordinatorRepoRoot =
      (typeof options.cwd === 'string' && options.cwd.trim())
        ? options.cwd.trim()
        : (typeof options.projectPath === 'string' && options.projectPath.trim())
          ? options.projectPath.trim()
          : undefined;
    const coordinatorProjectId =
      typeof options.projectId === 'string' && options.projectId.trim()
        ? options.projectId.trim()
        : undefined;
    const coordinatorActorId = ws?.userId ?? null;

    sdkOptions.hooks = {
      Notification: [{
        matcher: '',
        hooks: [async (input) => {
          const message = typeof input?.message === 'string' ? input.message : 'Claude requires your attention.';
          emitNotification(createNotificationEvent({
            provider: 'claude',
            sessionId: capturedSessionId || sessionId || null,
            kind: 'action_required',
            code: 'agent.notification',
            meta: { message, sessionName: sessionSummary },
            severity: 'warning',
            requiresUserAction: true,
            dedupeKey: `claude:hook:notification:${capturedSessionId || sessionId || 'none'}:${message}`
          }));
          return {};
        }]
      }],
      // B-503 — the coordinator-injection flag gates REGISTRATION, not the hook body.
      //
      // Why this line and not the `if` inside each hook: the CLI cancels a tool whose
      // PreToolUse SDK-callback it cannot reach over a closed control stream, and it
      // does so at tool ENTRY — before the body runs, so a guard inside the body can
      // never fire. Registering the pair unconditionally therefore bought the failure
      // mode without ever buying the feature. Measured over the transcripts: 41
      // cancelled `Agent` delegations between 2026-07-24 and 2026-08-05, against 0 in
      // the 437 delegations that preceded these hooks — while the flag was never once
      // live on a running server (it is declared in an untracked ecosystem file that
      // pm2 has not re-read). Spread the pair in only when the flag is up: a node that
      // does not run the coordinator hands the CLI no SDK-callback hook on Agent/Task,
      // so a dead control stream has nothing to cancel. Byte-identical once it IS up.
      //
      // The `isCoordinatorInjectionEnabled` checks inside the bodies below are kept as
      // defence in depth; this spread is the load-bearing gate.
      ...(isCoordinatorInjectionEnabled(process.env) ? {
      // T-937 (ADR-064 baseline ① + discrimination): inject neutral, disk-derived
      // ground-truth as `additionalContext` when the COORDINATOR delegates via the
      // Agent/Task tool, so replay/compaction can't make it re-run finished work.
      // FAIL-SAFE ABSOLUTE — every branch is guarded so this hook can NEVER throw,
      // NEVER block, and NEVER deny: on any doubt it returns {} and the delegation
      // proceeds unchanged. It carries NO permissionDecision, so it never touches
      // the permission flow (canUseTool still runs). Gated on the instance-level
      // NASSAJ_COORDINATOR=1 opt-in (default OFF ⇒ instant no-op everywhere else).
      // The `Agent|Task` matcher is a coarse first filter; an EXACT tool_name check
      // inside rejects near-misses (TaskCreate/TaskUpdate/…).
      PreToolUse: [{
        matcher: 'Agent|Task',
        hooks: [async (hookInput) => {
          try {
            if (!isCoordinatorInjectionEnabled(process.env)) return {};
            const toolName = hookInput?.tool_name;
            if (toolName !== 'Agent' && toolName !== 'Task') return {};
            const delegationPrompt =
              hookInput && typeof hookInput.tool_input === 'object' && hookInput.tool_input !== null
                ? hookInput.tool_input.prompt
                : undefined;
            const description =
              hookInput && typeof hookInput.tool_input === 'object' && hookInput.tool_input !== null
                ? hookInput.tool_input.description
                : undefined;
            // ① neutral disk-derived facts + ④ phrasing-resistant marker-lock WARN.
            // Both fail-safe: on any failure each yields null and is simply omitted;
            // ④'s failure can never affect ①. Merge both into one additionalContext.
            let markerWarning = null;
            try {
              const res = await evaluateMarkerLock({
                delegationPrompt,
                description,
                repoRoot: coordinatorRepoRoot,
              });
              markerWarning = res && typeof res.warning === 'string' ? res.warning : null;
            } catch {
              markerWarning = null;
            }
            const groundTruth = await buildGroundTruthContext({
              delegationPrompt,
              repoRoot: coordinatorRepoRoot,
              projectId: coordinatorProjectId,
              actorId: coordinatorActorId,
            });
            const additionalContext = [markerWarning, groundTruth]
              .filter((s) => typeof s === 'string' && s.length > 0)
              .join('\n\n');
            if (!additionalContext) return {};
            return {
              hookSpecificOutput: {
                hookEventName: 'PreToolUse',
                additionalContext,
              },
            };
          } catch {
            // Never let injection break a delegation.
            return {};
          }
        }]
      }],
      // T-939 (ADR-064 baseline ②): inject the SAME neutral disk-derived ground-truth
      // as `additionalContext` at SessionStart, so a compaction/resume that never
      // passes through a delegation (which ① would catch) still can't erase the
      // "what I already did" state and trigger replay self-execution. PreCompact is a
      // no-op for injection; SessionStart is the confirmed channel and fires on
      // source: compact/resume. FAIL-SAFE ABSOLUTE — every branch returns {} on any
      // doubt so the session hydrates unchanged. Gated on the same instance-level
      // NASSAJ_COORDINATOR=1 opt-in (default OFF ⇒ instant no-op everywhere else).
      // matcher '' = all sources; the source relevance filter lives in the builder.
      SessionStart: [{
        matcher: '',
        hooks: [async (hookInput) => {
          try {
            if (!isCoordinatorInjectionEnabled(process.env)) return {};
            const source = hookInput?.source;
            const additionalContext = await buildSessionStartContext({
              source,
              repoRoot: coordinatorRepoRoot,
              projectId: coordinatorProjectId,
              actorId: coordinatorActorId,
            });
            if (!additionalContext) return {};
            return {
              hookSpecificOutput: {
                hookEventName: 'SessionStart',
                additionalContext,
              },
            };
          } catch {
            // Never let injection break a session start/resume.
            return {};
          }
        }]
      }],
      } : {}),
    };

    // ADR-219 م-6: the relay hook, in-process, on every relay-mode spawn. The mode is fixed
    // for the run, so a native run (where the hook is a no-op) registers none: B-503 — an
    // SDK-callback hook on a closed control stream cancels its tools at entry.
    if (peerRun.relayMode === 'relay') {
      sdkOptions.hooks.PreToolUse = [
        ...(Array.isArray(sdkOptions.hooks.PreToolUse) ? sdkOptions.hooks.PreToolUse : []),
        buildPeerRelayHookMatcher(peerRun, createPeerHookDependencies(hasSessionAgent)),
      ];
      peerRun.hookArmed = true;
    }

    // T-2294: the native (single-member) mode needs the same root-agent check as relay mode.
    if (creationGate) {
      sdkOptions.hooks.PreToolUse = [...(sdkOptions.hooks.PreToolUse || []), creationGate.matcher];
    }

    steerRun = armSteerRun({
      ws, sdkOptions, sessionIdRef: () => capturedSessionId || sessionId || null,
      sendAndBuffer: (payload) => bufferThenSend(ws, capturedSessionId || sessionId || null, payload),
      injectionArmed: () => steerInjectionArmed,
      // M2: a steer landing while a close is ARMED (the run went quiet) must
      // not be cut off by that timer — swap it for the steer hold.
      onQueued: () => {
        if (inputReleasedAt === null && inputCloseTimer) {
          wakeHold.setWakeOnly(false); // B-1699: a queued steer is a reason of the run's own
          armInputClose(sdkBackgroundHoldIdleMaxMs(), 'steer-hold-cap');
        }
      },
    });
    steerInjectionArmed = Boolean(steerRun);
    if (steerRun) peerDelivery?.personGates.push(steerRun); // B-2322: a person who joins lifts the time cap

    // AskUserQuestion reaches this callback in every mode, 'auto' and
    // 'bypassPermissions' included (measured on CLI 2.1.355 with SDK 0.3.325,
    // although the SDK warns that bypass shadows canUseTool), so the member
    // always gets the card.
    sdkOptions.canUseTool = async (toolName, input, context) => {
      // T-1910 S2 (qa I2), defence in depth: the bind commits before the CLI is spawned, so
      // this never fires on the production path; it refuses if that ordering ever regresses.
      if (permissionToolsBlocked()) {
        return { behavior: 'deny', message: 'Tools are unavailable until this turn is bound to its session.' };
      }
      const requiresInteraction = TOOLS_REQUIRING_INTERACTION.has(toolName);

      // [B117-DENY] Monitoring only — zero behaviour change (T-250,
      // docs/plans/B117-DIAGNOSIS.md §5.2). Every deny this callback returns for
      // the interactive tools is logged with the session/request id and the raw
      // socket state so a live B-117 occurrence can be correlated to an
      // endInput/abort sequence. The returned object is byte-identical to the
      // former inline literal; logging never mutates the permission decision and
      // is wrapped so it can never throw into the permission path.
      const denyWithLog = (denyMessage, reason, requestId = null) => {
        try {
          const rawState = ws && ws.ws ? ws.ws.readyState : 'no-ws';
          console.log(
            `[B117-DENY] tool=${toolName} requiresInteraction=${requiresInteraction} `
            + `reason=${reason} session=${capturedSessionId || sessionId || 'NEW'} `
            + `requestId=${requestId || 'none'} `
            + `permissionMode=${sdkOptions.permissionMode || 'default'} `
            + `rawSocketReadyState=${rawState} message=${JSON.stringify(denyMessage)}`
          );
        } catch { /* logging must never break the permission path */ }
        return { behavior: 'deny', message: denyMessage };
      };

      // T-1209 — the ENGINE write fence, and it sits ABOVE the bypass check on
      // purpose. `bypassPermissions` returns `allow` before `disallowedTools` is
      // ever consulted, so a fence expressed only in settings would be dead code
      // in exactly the mode that needs it most — the `cleanSpawnEnv` shape this
      // repo has already paid for once.
      //
      // WHY A FENCE AT ALL. A light vendor model driving the full Claude harness
      // is not merely "lower quality": `extractDeepSeekTextualToolCall` exists
      // because ~11% of one vendor's tool calls arrive as plain prose, and that
      // repair lives on the hosted-chat path, NOT here. On the engine path a
      // malformed call reaches the SDK as no `tool_use` at all. A garbled Read
      // costs a wasted turn; a garbled Write or Bash costs a file.
      //
      // Read-only work is untouched, which is the whole point: the free engine
      // is meant for summarising, classifying and reading (T-1209), and those
      // tools never reach this branch.
      if (engineWriteFenceActive && ENGINE_FENCED_TOOLS.has(toolName)) {
        return denyWithLog(
          `The ${engineProviderLabel(publicEngineValue(effectiveEngineProvider))} engine runs read-only in nassaj: `
          + `${toolName} is not available on a vendor engine. Switch this chat to the official `
          + 'Claude engine to edit files or run commands.',
          'engine-write-fence',
        );
      }

      // T-1804 — قفص النشر العام، وهو فوق فحص `bypassPermissions` للسبب نفسه
      // المشروح في سياج المحرّك أعلاه بالضبط: الوضعُ يُرجِع `allow` قبل أن
      // يُستشار `disallowedTools`، فقاعدةٌ في الإعدادات وحدها كودٌ ميّت في
      // الوضع الذي يحتاجها أكثر من غيره (درس `cleanSpawnEnv`).
      //
      // ما يمنعه: كتابةُ محتوى داخل `dist/`/`dist-server/` لتثبيت نسّاج — وهي
      // الطريقةُ الخاطئة التي كسرت تحديث العقدة فعلاً. والرسالةُ تحمل الأمرَ
      // البديل، فالوكيل لا يخرج من هنا ليبتكر طريقاً خاطئاً ثانياً.
      //
      // حدودُ التغطية بصدق: هذا الـcallback ليس حائطاً لا يُخترق. محرّك أذونات
      // الـSDK يُقيّم قواعد `permissions.allow` (من settingSources ومن طبقة
      // `/etc` المُدارة) **قبله**، والمطابقةُ تختصر الطريق إلى `allow` بلا أن
      // يُستدعى `canUseTool` أصلاً (الشرح الكامل عند قفص `/btw` أعلاه، B-171).
      // فقاعدةُ `Edit(...)` مسموحةٌ على هذا المضيف تتجاوز هذا القفص. الحائط
      // الذي لا تتجاوزه قاعدةُ سماحٍ هو hook من نوع PreToolUse، ولم يُستعمل هنا
      // لأنّ مسار الجلسة التفاعلية يُركّب hooks بشروط أخرى؛ رفعُ القفص إلى
      // PreToolUse بندٌ مستقلّ. ما يضمنه هذا الموضع اليوم: التغطية في كلّ وضعٍ
      // لا قاعدةَ سماحٍ صريحةً فيه للأداة، بما فيها `bypassPermissions`.
      const publicPageVerdict = evaluatePublicPageWrite(toolName, input, {
        cwd: sdkOptions.cwd ?? process.cwd(),
      });
      if (!publicPageVerdict.ok) {
        return denyWithLog(publicPageVerdict.message, 'public-page-build-output');
      }

      if (!requiresInteraction) {
        if (sdkOptions.permissionMode === 'bypassPermissions') {
          return { behavior: 'allow', updatedInput: input };
        }

        const isDisallowed = (sdkOptions.disallowedTools || []).some(entry =>
          matchesToolPermission(entry, toolName, input)
        );
        if (isDisallowed) {
          return denyWithLog('Tool disallowed by settings', 'disallowed-by-settings');
        }

        // ADR-280 R5: the CLI runs the relay's allowed tools itself, so one that gets here met an ask rule.
        const isAllowed = !nativeRelay?.toolNames.includes(toolName) && (sdkOptions.allowedTools || []).some(entry =>
          matchesToolPermission(entry, toolName, input)
        );
        if (isAllowed) {
          return { behavior: 'allow', updatedInput: input };
        }
      }

      const requestId = createRequestId();
      // B-515: مخزَّن ثم مُرسَل. طلبُ إذنٍ يموت مقبسُه قبل عرضه كان يُجمِّد
      // الجولة حتى السقف الزمني بلا أن يرى أحدٌ سؤالاً. والتكرار مأمون: العميل
      // يُلغي المكرَّر بـ`requestId`، و`get-pending-permissions` عند كل إعادة
      // اتصال يستبدل القائمة كاملةً بما هو معلَّق فعلاً — وإعادةُ البثّ محكومة
      // ببوابة الرؤية نفسها التي تحكم الإرسال الحيّ.
      bufferThenSend(ws, capturedSessionId || sessionId || null, createNormalizedMessage({ kind: 'permission_request', requestId, toolName, input, sessionId: capturedSessionId || sessionId || null, provider: 'claude',
        // ADR-173 P5: starter-only; mirrors show it read-only.
        ...(isExternalIdentityTool(toolName) ? { externalIdentity: true, starterUserId: ws?.userId ?? null } : {}) }));
      emitNotification(createNotificationEvent({
        provider: 'claude',
        sessionId: capturedSessionId || sessionId || null,
        kind: 'action_required',
        code: 'permission.required',
        meta: { toolName, sessionName: sessionSummary },
        severity: 'warning',
        requiresUserAction: true,
        dedupeKey: `claude:permission:${capturedSessionId || sessionId || 'none'}:${requestId}`
      }));

      // B-SEC-APPROVAL-WEDGE: cancel this prompt as soon as the run loses EVERY
      // listener, instead of leaving the generator (and its activeSessions entry,
      // and therefore every safe-restart) hanging on a closed tab. The websocket
      // layer cannot do this — the composition root injects no cancel hook and the
      // client answer carries no sessionId — so the run owns its own teardown here.
      const detachApprovalWatch = watchApprovalListenerLoss(
        requestId,
        ws,
        capturedSessionId || sessionId || null
      );
      let decision;
      try {
        decision = await waitForToolApproval(requestId, {
          // B-SEC-APPROVAL-WEDGE: a hard ceiling replaces the former `0` =
          // "wait forever" for the interactive tools.
          timeoutMs: requiresInteraction ? INTERACTIVE_APPROVAL_MAX_WAIT_MS : undefined,
          signal: context?.signal,
          metadata: {
            _sessionId: capturedSessionId || sessionId || null,
            // B-SEC-APPROVAL-OWNERSHIP: the JWT identity that owns this run,
            // captured at prompt-creation time. resolveToolApproval compares the
            // answering socket against it (see authorizeApprovalDecision).
            _ownerUserId: ws?.userId ?? null,
            _toolName: toolName,
            _input: input,
            _receivedAt: new Date(),
          },
          onCancel: (reason) => {
            // B-515: يُخزَّن للسبب الذي خُزِّن لأجله طلبُه — لولاه لأعادت إعادةُ
            // البثّ إحياء سؤالٍ أُلغي، ولبقي معلَّقاً على الشاشة بلا مُجيب.
            bufferThenSend(ws, capturedSessionId || sessionId || null, createNormalizedMessage({ kind: 'permission_cancelled', requestId, reason, sessionId: capturedSessionId || sessionId || null, provider: 'claude' }));
          }
        });
      } finally {
        detachApprovalWatch?.();
      }
      if (!decision) {
        return denyWithLog('Permission request timed out', 'timeout', requestId);
      }

      if (decision.cancelled) {
        // decision.cancelled originates from a runtime/transport abort (e.g. a
        // transient SDK/transport disconnect), NOT from the user denying the
        // request. We keep the { behavior: 'deny', message } contract but return
        // an honest, retryable message instead of implying the user cancelled.
        return denyWithLog('Tool use was cancelled by the runtime (not by the user). This is likely a transient SDK/transport abort — the request can be retried.', 'runtime-cancelled', requestId);
      }

      if (decision.allow) {
        if (decision.rememberEntry && typeof decision.rememberEntry === 'string') {
          if (!sdkOptions.allowedTools.includes(decision.rememberEntry)) {
            sdkOptions.allowedTools.push(decision.rememberEntry);
          }
          if (Array.isArray(sdkOptions.disallowedTools)) {
            sdkOptions.disallowedTools = sdkOptions.disallowedTools.filter(entry => entry !== decision.rememberEntry);
          }
        }
        return { behavior: 'allow', updatedInput: decision.updatedInput ?? input };
      }

      return denyWithLog(decision.message ?? 'User denied tool use', 'user-denied', requestId);
    };

    // T-822 (§ج-4) — the ONLY critical-path touch, GATED at the line start. When
    // the sub-flag is off (default) OR this is a NEW session (no resume target,
    // so nothing an injector can collide with), the whole expression short-
    // circuits to null WITHOUT evaluating the await — no fs, no spawn, no async
    // suspension, no env-var-timing shift ⇒ byte-identical path. When on AND
    // resuming, take the per-conversation lock so this live turn's `<sid>.jsonl`
    // appends never interleave with a Tier-B injection. Bounded wait; fail-OPEN
    // for the human on timeout (§ح-3); released in the finally below.
    chatTurnLock = (isChatTurnLockEnabled() && sessionId)
      ? await acquireChatTurnLockForLiveTurn(sessionId, ws?.userId ?? null)
      : null;

    const reviewedDelegationReady = options.permissionExecution?.mode !== 'enforce' && await prepareClaudeReviewedDelegation(sdkOptions, options.coordinationLevel);
    // T-2273: throws, before the permission claim, when secrets would not be hidden from the model.
    const redaction = await prepareClaudeRedaction({ env: sdkOptions.env, cwd: sdkOptions.cwd ?? options.cwd ?? null,
      userId: ws?.userId ?? null, sessionId: sessionId || null });
    windowsClaude = useRedactionCallbacks(sdkOptions, redaction);
    if (redaction.warn) {
      bufferThenSend(ws, sessionId || null, createNormalizedMessage({
        kind: 'notice', noticeCode: REDACTION_HOOK_DRIFT_NOTICE_CODE, noticeLevel: 'warning',
        noticeReason: redaction.reason, content: REDACTION_HOOK_DRIFT_NOTICE_TEXT, sessionId: sessionId || null, provider: 'claude',
      }));
    }
    // Set stream-close timeout for interactive tools (Query constructor reads it synchronously). Claude Agent SDK has a default of 5s and this overrides it
    const prevStreamTimeout = process.env.CLAUDE_CODE_STREAM_CLOSE_TIMEOUT;
    process.env.CLAUDE_CODE_STREAM_CLOSE_TIMEOUT = '300000';

    // B-524 — the LAST touch of sdkOptions.mcpServers, deliberately here, after
    // every contributor (loadMcpConfig, vendor-delegate) has had its say.
    //
    // Anything the SDK leaves on `mcpServers` that is not an in-process `sdk`
    // entry gets JSON.stringify'd into `--mcp-config <json>` — argv, i.e.
    // `/proc/<pid>/cmdline`, i.e. `ps aux` for every account on a host where uid
    // `nassaj` is shared between the server and the members' sessions. Connector
    // entries carry their credential in `env`, so that is a live secret leak.
    // Moving the external half to a 0600 file and handing the CLI the PATH via
    // extraArgs leaves argv with a filename and nothing else. In-process `sdk`
    // servers stay put: they never reach argv and cannot be serialised anyway.
    //
    // Deliberately NOT wrapped in a try: if the file cannot be written (disk
    // full, permissions) the only fallback is to put the credential back on the
    // command line, which is the bug. Let it throw inside the run's try/catch so
    // the member sees an error instead of a silent re-leak.
    if (sdkOptions.mcpServers) {
      const { inProcess, external } = splitSdkMcpServers(sdkOptions.mcpServers);
      // B-530: the destination is derived from the MEMBER, not from the env.
      // `sdkOptions.env` carries no XDG_DATA_HOME on the claude path (only the
      // opencode case of resolveProviderEnv sets one), so passing the env alone
      // put every member's connector secrets in one shared directory that every
      // other member's engine could read under the shared uid.
      mcpConfigFile = writeMcpConfigFile(external, {
        env: sdkOptions.env,
        userId: ws?.userId ?? null,
      });
      if (mcpConfigFile) {
        sdkOptions.mcpServers = inProcess;
        sdkOptions.extraArgs = { ...(sdkOptions.extraArgs || {}), 'mcp-config': mcpConfigFile.path };
      }
    }

    // T-1903: hang the steer controller on OUR active entry (never a newer
    // run's) and announce the steerable turn to the starter and every mirror.
    let steerTurnAnnounced = false;
    const attachSteerRun = (sid) => {
      const entry = sid ? activeSessions.get(sid) : null;
      if (!steerRun || !entry || entry.runToken !== runToken) return;
      entry.steerRun = steerRun;
      // ADR-219 P2 (T-2208): live steer reads the run's relay state and stops THIS run,
      // telling its viewers why, when a steered row's budget or wall-clock guard trips.
      entry.peerRun = peerRun;
      entry.stopForPeer = (code, capUsd) => {
        if (spendLimitEnd) return; // the CLI stopped at its own cap in this very result: the run is ending
        const joined = code === 'budget_stop' && endsAtSpendLimit();
        if (joined) {
          endAtSpendLimit('watch', capUsd, backgroundTasks.pendingTasks().length > 0);
          announceSteerClosed?.();
        } else {
          bufferThenSend(ws, sid, createNormalizedMessage({ kind: 'notice', noticeCode: 'peer_steer_stopped',
            noticeReason: code, content: PEER_STEER_STOP_TEXT[code] ?? PEER_STEER_STOP_TEXT.budget_stop,
            sessionId: sid, provider: 'claude' }));
        }
        const stop = async () => {
          const stopped = await abortClaudeSDKSession(sid, null, entry.clientMsgId);
          // An aborted run sends no end of its own; the people watching this one must see it end.
          if (joined && stopped.aborted) {
            bufferThenSend(ws, sid, createNormalizedMessage({ kind: 'complete', exitCode: 0, success: true,
              aborted: true, sessionId: sid, provider: 'claude' }));
            claudeSessionRegistry.setActive(sid, false);
            scheduleClaudeBufferDrop(sid);
          }
          return stopped;
        };
        void peerRun.ended.then(stopTurn({ id: null, sessionId: sid, stop }));
      };

      if (steerTurnAnnounced) return;
      steerTurnAnnounced = true;
      // `steerable` = others may steer (injection armed + starter consent);
      // `starterSteerable` = the starter may steer (injection armed; a
      // plan-mode run is never armed).
      let othersAllowed = false;
      try {
        othersAllowed = isSteeringAllowedFor(steerRun.starterUserId).allowed;
      } catch { /* fail-closed: not steerable */ }
      const frame = {
        type: 'steer-turn-state', sessionId: sid, turnId: steerRun.turnId,
        starterUserId: steerRun.starterUserId, steerable: steerRun.injectionArmed() && othersAllowed,
        starterSteerable: steerRun.injectionArmed() && steerRun.permissionMode() !== 'plan',
        forViewerUserId: null, capability: { midTurnInjection: true },
      };
      bufferThenSend(ws, sid, frame);
      announceSteerClosed = () => {
        try {
          // bufferThenSend stamped the replay `sequence` on `frame`; a fresh frame gets its own.
          const { sequence: _staleSequence, ...base } = frame;
          bufferThenSend(ws, sid, { ...base, steerable: false, starterSteerable: false });
        } catch { /* the close itself must never fail on a broadcast */ }
      };
    };

    // B-117: the streaming-input prompt. Yields this turn's single user message —
    // byte-identical text to the string form, which the SDK itself wrapped the
    // same way — then parks on `inputStreamRelease` so stdin (and with it the
    // control channel) stays open until we close it.
    const receiptPrompt = createClaudeReceiptPrompt({
      capability: options.vendorReceiptInvocation, command, content: finalCommand,
      userId: ws?.userId, sessionId: sessionId || null,
      persistSession: sdkOptions.persistSession, release: inputStreamRelease, steer: steerRun,
      // ADR-248 (qa r1 M1): the grant relaunch's resume is synthetic, never a human message.
      synthetic: Boolean(peerDelivery) || options[GRANT_RELAUNCH_OPTION] === true,
    });
    const makePromptStream = windowsClaude ? () => redaction.holdPrompt(receiptPrompt.make()) : receiptPrompt.make;
    // ADR-173 qa condition 2: never spawn a CLI that could not register on its session,
    // nor one whose launch was cancelled (qa r2 #1: revoked = treated as a stop).
    if (launchReservations.isRevoked(runToken)) {
      runAbortController.abort();
      throw new Error('This launch was stopped before its run started.');
    }
    if (sessionId && registrationConflict(sessionId, runToken, ws)) throw runRegistrationRefused(sessionId, runAbortController);
    // B-SEC-ENV-LEAK: the restore MUST be in a finally welded to the query block.
    // It used to be a plain statement after the try/catch, so when BOTH attempts
    // threw (the retry-without-hooks path rethrows) the exception escaped before
    // the restore and this PROCESS-GLOBAL env var stayed at 300000 for the rest of
    // the process's life — inherited by every later spawn (every provider CLI,
    // every child), silently changing their stream-close behaviour.
    if (permissionExecution) {
      if (!sessionId) {
        // T-1910 S2 (B-1202, qa I2): bind the decision to the session id this CLI will use,
        // BEFORE the CLI exists. The CAS commits before any process could run a tool, so a
        // decision that names no session provably ran none, and a crash after this point
        // fences session:<id> instead of every new chat and resume of this user.
        const boundSessionId = crypto.randomUUID();
        permissionExecution.bindSession(boundSessionId);
        permissionBoundSessionId = boundSessionId;
        sdkOptions.sessionId = boundSessionId;
      }
      permissionExecution.consume();
      permissionConsumed = true;
      // markStarted rechecks the exact admitted actor and persists the effect
      // claim. No await or provider invocation may occur between this fence and
      // query(), otherwise a switched device identity could start a stale turn.
      permissionExecution.markStarted();
      permissionStarted = true;
    }
    // ADR-219: the final mode (after parity, settings defaultMode and the UI choice).
    spawnPermissionMode = sdkOptions.permissionMode || 'default';
    if (peerDelivery) {
      peerDelivery.consumed = true;
      if (sessionId) peerDeliverySessions.add(sessionId);
    }
    // B-1132: hook and permission callbacks the CLI waits on (reinitialize() would cancel one).
    const controlCallbacks = trackControlCallbacks(sdkOptions);
    // Check the final SDK selection, including catalog fallback and engine overrides.
    const verifyCreation = () => options[CREATION_GUARD]?.(
      localEngine || effectiveEngineProvider || injectedHosts ? null : sdkOptions.model, sdkOptions.permissionMode,
    );
    try {
      verifyCreation();
      try {
        queryInstance = query({
          prompt: makePromptStream(),
          options: sdkOptions
        });
      } catch (hookError) {
        // ADR-219 (qa م-3): a delivery turn without its relay hook must not run at all.
        // T-2255: nor any turn on Windows, where these hooks are what hides secrets from the model.
        if (process.platform === 'win32' || receiptPrompt.wasConsumed() || reviewedDelegationReady || peerDelivery) throw hookError;
        // Older/newer SDK versions may not accept hook shapes yet.
        // Keep notification behavior operational via runtime events even if hook registration fails.
        console.warn('Failed to initialize Claude query with hooks, retrying without hooks:', hookError?.message || hookError);
        delete sdkOptions.hooks;
        if (creationGate) {
          creationGate.disable();
          sdkOptions.mcpServers[SESSION_CONTROL_SERVER_NAME] = buildSessionControlMcp(sessionRun);
        }
        // ADR-219: no relay hook → the relay tools are removed rather than left unrouted,
        // and no peer row may be steered into this run (P2: the hook is its only taint).
        peerRun.hookArmed = false;
        if (peerRun.relayMode === 'relay') denyPeerToolsWithoutHook(sdkOptions);
        // The logical execution permit covers this broker-managed retry. It is
        // intentionally not consumed a second time.
        verifyCreation();
        queryInstance = query({
          prompt: makePromptStream(),
          options: sdkOptions
        });
      }
    } finally {
      // Restore immediately — Query constructor already captured the value
      if (prevStreamTimeout !== undefined) {
        process.env.CLAUDE_CODE_STREAM_CLOSE_TIMEOUT = prevStreamTimeout;
      } else {
        delete process.env.CLAUDE_CODE_STREAM_CLOSE_TIMEOUT;
      }
    }

    if (windowsClaude) await redaction.confirmHooks(queryInstance, runAbortController.signal);

    // Track the query instance for abort capability
    const reportLimits = () => sendExecutionLimits(ws, { sessionId: capturedSessionId, ...clientMsgIdField },
      { provider: 'claude', mode: spawnPermissionMode });
    if (capturedSessionId) {
      if (!addSession(capturedSessionId, queryInstance, tempImagePaths, tempDir, ws, processRunTag, options.cwd || options.projectPath || null, runToken, () => releaseInput('abort'), () => runAbortController.abort(), runActivity, options.clientMsgId)) {
        throw runRegistrationRefused(capturedSessionId, runAbortController);
      }
      attachSteerRun(capturedSessionId);
      recordParticipant(capturedSessionId);
      reportLimits();
      // ADR-173 P6/P8 B3: the other viewers see every turn's prompt as it starts.
      if (shouldAnnounceUserTurn({
        sharingEnabled: isSharedSessionWritingEnabled(), peerDelivery: Boolean(peerDelivery),
        bridgedSharedResume: options.sharedResume === true && Boolean(resumeBridge) && resumeBridge.state !== 'not_bridged',
        otherViewers: countLiveMirrors(capturedSessionId, ws?.ws ?? null) > 0,
      })) {
        bufferThenSend(ws, capturedSessionId, sharedUserTurnFrame({ sessionId: capturedSessionId, content: command,
          authorUserId: ws?.userId ?? null, clientMsgId: options.clientMsgId,
          imageCount: Array.isArray(options.images) ? options.images.length : 0,
          messageUuid: receiptPrompt.messageUuid() }));
      }
    }

    // Process streaming messages
    console.log('Starting async generator loop for session:', capturedSessionId || 'NEW');
    // [WS-DIAG] Active-stream lifecycle (point #2). Records the writer's bound raw
    // socket readyState at stream start, and arms a one-time orphan probe: if the
    // socket closes mid-stream, ws.send() below becomes a silent no-op (readyState
    // guard in WebSocketWriter.send) while THIS generator keeps consuming SDK output.
    // The SDK query is NOT aborted on socket close. We log the first iteration where
    // the socket is no longer OPEN so the freeze is provable: stream alive, socket
    // dead, payloads dropped, and (point #4) no re-subscribe re-binds the writer
    // because the run is still 'active' so reconnectSessionWriter is vetoed.
    // readyState codes: 0=CONNECTING 1=OPEN 2=CLOSING 3=CLOSED.
    const wsDiagRawAtStart = ws && ws.ws ? ws.ws.readyState : 'no-raw-ws';
    console.log(
      `[WS-DIAG] stream-start session=${capturedSessionId || 'NEW'} `
      + `rawSocketReadyState=${wsDiagRawAtStart} isWebSocketWriter=${Boolean(ws && ws.isWebSocketWriter)}`
    );

    // ADR-041 (B-80): RingBuffer injection point. Buffer each LIVE payload under
    // the current session key, stamp it with the assigned monotonic `sequence`,
    // THEN forward it to the socket. A socket that reconnects mid-stream is then
    // brought up to date by differential replay (attach re-emits seq > lastSeq)
    // — read-only, no writer swap, no abort. record() returns null when the flag
    // is OFF (then we forward the payload untouched, no `sequence` field, exactly
    // as before). Buffering is keyed off `capturedSessionId` resolved at call
    // time (it may be null for the very first payloads of a brand-new run, before
    // the SDK reports session_id; those are not buffered — identical to agy,
    // where the pre-id window is covered by a connectionId we do not have here).
    //
    // B-515: حمولات الفشل والإذن كانت تتجاوز هذا المسار بـ`ws.send` مباشر «كي لا
    // يُرهَن الفشل بالسجل»، فصارت غير قابلة للاسترجاع أصلاً. صارت اليوم تمرّ على
    // `bufferThenSend` نفسها التي يُبنى عليها هذا المُغلِق: تخزينٌ داخل try/catch
    // ثم إرسالٌ غير مشروط، فالمبرَّر قائم والحمولة قابلة لإعادة البثّ.
    const sendAndBuffer = (payload) => {
      bufferThenSend(ws, capturedSessionId || sessionId || null, payload);
    };

    let wsDiagOrphanLogged = false;
    let wsDiagMessageCount = 0;
    // B-117: set once this run shows work that can resume after a `result`.
    let continuationPossible = false;
    // B-1694: a top-level result answering this turn's own message was seen.
    let turnAnswered = false;
    let creationResultSucceeded = false;
    // B-1694: count of top-level results seen in this run (for the diagnostic line).
    let topLevelResultCount = 0;
    // B-1120: this run's pending CLI tasks and whether the main loop is quiet.
    const backgroundTasks = createBackgroundTaskTracker();
    // T-2113: hook health, lost transcript writes and an ending sign-in (live-only lines).
    const streamNotices = createClaudeStreamNotices();
    // B-1699: wake-ups this CLI process owes (no task_* event announces them).
    const scheduledWakeups = createScheduledWakeupTracker(readWakeupHoldConfig().marginMs);
    notifyWakeHold = sendAndBuffer;
    // B-1132: during a drain, this run's channel is released only once its pending task is
    // proven gone (claude-drain-hold-proof.ts); the baseline gate follows the raw stream.
    const baselineGate = createBaselineGate();
    let lastTaskState = null;
    drainHold = createRunDrainHold({
      runTag: processRunTag,
      sessionId: () => capturedSessionId || sessionId || null,
      snapshot: () => ({
        quiet: Boolean(lastTaskState?.quiet), pending: lastTaskState?.pending ?? 0,
        continuationExpected: Boolean(lastTaskState?.continuationExpected),
        steerPending: Boolean(steerRun?.hasPendingWork()),
        planReason: inputReleasedAt === null ? armedCloseReason : null,
        holdAnchorAt: lastTaskState?.holdAnchorAt ?? 0,
        pendingTasks: backgroundTasks.pendingTasks(), callbacksInFlight: controlCallbacks.inFlight(),
      }),
      reinitialize: () => queryInstance.reinitialize(),
      release: () => {
        releaseInput(DRAIN_PROVEN_IDLE_REASON);
        sendAndBuffer(createNormalizedMessage({ kind: 'notice', noticeCode: BACKGROUND_HOLD_CLOSED_NOTICE_CODE,
          noticeReason: 'drain_proven_idle',
          content: 'Background-task wait ended for a restart: no running task was found.',
          sessionId: capturedSessionId || sessionId || null, provider: 'claude' }));
      },
      baselineEligible: () => baselineGate.eligible(),
      baselineMarks: () => baselineGate.marks(),
    });
    // ADR-199: this run's progress fold (task list, delegations); dies with the run.
    // A resumed run is seeded from the full transcript before its first event;
    // T-1988: the seed is size-capped and time-budgeted, past which the run
    // continues with a fresh fold, so it never holds live events longer.
    const progressFoldReady = sdkOptions.resume
      ? createSeededLiveFold(sessionId || null, sdkOptions.resume)
      : Promise.resolve(createClaudeProgressFold('live', sessionId || null));
    exitProgressFold = progressFoldReady;
    agentSidecars.start(progressFoldReady, sendAndBuffer, ws, clientMsgIdField,
      responseToMessageIdField);
    // B-1401: tool_use ids of this run's Workflow calls not yet resolved. The tool
    // returns at once and the workflow runs as a background task, so an id leaves
    // the set only when its tool_result is an error (never started) or its task is
    // reported ended (notification, terminal update, level signal). `complete`
    // carries the size: workflows still running when this run ends.
    const unresolvedWorkflows = new Set();
    // T-1765: prompt-cache lifetime Anthropic reported for this run's latest
    // main-chain cache write (60 or 5 minutes); null until one is reported.
    let lastCacheTtlMinutes = null;
    let contextModelId = null;
    let lastCacheSnapshot = null;
    // ADR-239 §4: one claimed → started transition per run (and mention resolution).
    const startedTurn = createStartedTurnAcceptor(messageCoordinationDb);
    for await (const message of queryInstance) {
      if (redaction.assertCallbacksRan) await redaction.assertCallbacksRan(message, queryInstance);
      // B-117: the CLI is talking, so it is not done — cancel any pending close of
      // the input/control stream. Re-decided further below once this message has
      // been handled (B-1120: after every message, not only a `result`).
      disarmInputClose();
      // T-2260: a refused key is reported now, not after every retry of the CLI.
      if (isRefusedKeyRetry(message, turnCredential)) throw credentialRejectedError(claudeRefusalWords(message));
      // [WS-DIAG] One-time orphan detection: socket went away but the stream lives on.
      wsDiagMessageCount += 1;
      // OPEN readyState is the literal 1 (WebSocket.OPEN); avoid importing the
      // websocket-state constant here to keep the diagnostic footprint local.
      if (
        !wsDiagOrphanLogged
        && ws && ws.ws
        && ws.ws.readyState !== 1
      ) {
        wsDiagOrphanLogged = true;
        console.log(
          `[WS-DIAG] stream-orphaned session=${capturedSessionId || sessionId || 'NEW'} `
          + `rawSocketReadyState=${ws.ws.readyState} messagesSoFar=${wsDiagMessageCount} `
          + `note=socket-closed-but-generator-still-running-sends-now-dropped`
        );
      }

      // [B117-SIGNATURE] Live capture of the CLI-internal B-117 deny surfacing in
      // the stream (see scanB117Signature). Logs the matched text + raw socket
      // state so the emission can be tied to a session/message; monitoring only.
      const b117Match = scanB117Signature(message);
      if (b117Match) {
        const rawState = ws && ws.ws ? ws.ws.readyState : 'no-ws';
        console.log(
          `[B117-SIGNATURE] session=${capturedSessionId || sessionId || 'NEW'} `
          + `messageType=${message.type} messagesSoFar=${wsDiagMessageCount} `
          + `rawSocketReadyState=${rawState} matched=${JSON.stringify(b117Match.slice(0, 300))}`
        );
      }

      // [DELEGATION-CANCELLED] (B-503) — a tool cancelled at ENTRY reads to the model
      // exactly like a human refusal. Nothing in nassaj could tell the two apart, so
      // four investigations re-derived it from scratch and one coordinator halted on a
      // refusal nobody made. Pair the detector with `inputReleasedAt`: if we closed the
      // control channel first, this line carries the whole causal chain by itself.
      const cancelKind = scanDelegationCancellation(message);
      if (cancelKind) {
        const sinceRelease = inputReleasedAt === null ? 'channel-open' : `${Date.now() - inputReleasedAt}ms`;
        console.log(
          `[DELEGATION-CANCELLED] session=${capturedSessionId || sessionId || 'NEW'} `
          + `matchedBy=${cancelKind} sinceControlStreamClose=${sinceRelease} `
          + `permissionMode=${sdkOptions.permissionMode || 'default'} `
          + `messagesSoFar=${wsDiagMessageCount} — NOT a human refusal`
        );
      }

      scanPermissionChildOnce();
      // Capture session ID from first message
      if (message.session_id && !capturedSessionId) {
        // T-1910 S2: the CLI must speak for the session its decision was bound to; any other id
        // would run tools outside the fenced scope, so the run stops at its first message.
        if (permissionBoundSessionId && message.session_id !== permissionBoundSessionId) {
          // Leaving the loop closes the CLI; it already holds the prompt, so the outcome is unknown.
          // (Not runAbortController: that is the user's STOP and would hide the error frame.)
          permissionSessionMismatch = true;
          throw Object.assign(new Error('Claude started a session other than the one it was admitted for.'), {
            code: 'PERMISSION_SESSION_MISMATCH',
          });
        }

        capturedSessionId = message.session_id;
        if (peerDelivery) peerDeliverySessions.add(capturedSessionId);
        // ADR-041 / B-N-RESUME clean buffer (mirrors agy-cli.js): the SDK reports
        // its real session_id only now. A resumed run for a sessionId that carries
        // a prior, already-terminated registry entry must NOT inherit the previous
        // run's buffered payloads. Drop the stale INACTIVE entry (and cancel its
        // pending post-close drop) BEFORE addSession re-opens a fresh one, so the
        // new run's seq line starts at 0 and a client reconnecting with lastSeq
        // absent/0 replays only THIS run. A still-active entry under the same id is
        // a live run we must never disturb, so it is left untouched. No-op when the
        // flag is off.
        if (
          claudeSessionRegistry.enabled
          && claudeSessionRegistry.entries.has(capturedSessionId)
          && !claudeSessionRegistry.isActive(capturedSessionId)
        ) {
          claudeSessionRegistry.drop(capturedSessionId);
        }
        if (!addSession(capturedSessionId, queryInstance, tempImagePaths, tempDir, ws, processRunTag, options.cwd || options.projectPath || null, runToken, () => releaseInput('abort'), () => runAbortController.abort(), runActivity, options.clientMsgId)) {
          throw runRegistrationRefused(capturedSessionId, runAbortController);
        }
        // ADR-218: the socket that started a NEW session mirrors it, so
        // session-level frames (session-agents) reach it too. ADDITIVE, never the
        // view-replacing setter: the user may already be viewing another session
        // on this socket (switched before the id arrived), and stealing that
        // mirror would cut its live stream (B-1666 #5). The next
        // check-session-status narrows the socket to the session on screen.
        if (!sessionId && ws?.ws) addSessionMirror(capturedSessionId, ws.ws);
        attachSteerRun(capturedSessionId);
        recordParticipant(capturedSessionId);
        // ADR-088: record the engine this spawn ACTUALLY engaged (the resolved
        // verdict, never the client's word) onto the session row. Runs AFTER
        // recordParticipant so the sessions row exists (its absence is reported,
        // not silent). `bornThisSpawn` limits the official-engine stamp to
        // sessions minted this turn — an old NULL row stays UNKNOWN, and a
        // lineage child (resume minted a new id) inherits its parent's pin.
        if (localEngine) {
          // ADR-227: a local pin must settle or the run stops — never a chat that
          // could later resume on another engine. Leaving the loop closes the CLI
          // (not runAbortController: that is the user's STOP and hides the error).
          recordLocalEnginePinOrThrow({
            newSessionId: capturedSessionId, parentSessionId: sessionId || null, pin: localEngine.pin,
          });
        } else {
          recordSessionEnginePin({
            newSessionId: capturedSessionId,
            parentSessionId: sessionId || null,
            engagedEngine: injectedHosts !== null ? effectiveEngineProvider : null,
            bornThisSpawn: !sessionId,
          });
        }

        // Set session ID on writer
        if (ws.setSessionId && typeof ws.setSessionId === 'function') {
          ws.setSessionId(capturedSessionId);
        }

        // Send session-created event only once for new sessions.
        //
        // `parentSessionId` يقول **لمن** هذا الحدث: معرّف الجلسة التي جرى
        // استئنافها، أو null لمحادثة وُلدت الآن. بدونه كان العميل يفترض أن كل
        // `session_created` يخصّ الجلسة المعروضة أمامه، فإن كان المستخدم قد فتح
        // محادثة أخرى أثناء إقلاع الأولى نسَخ محتوى المعروضة إلى الجديدة وسمّاها
        // باسمها (B-426).
        if (!sessionId && !sessionCreatedSent) {
          sessionCreatedSent = true;
          sendAndBuffer(createNormalizedMessage({
            kind: 'session_created',
            newSessionId: capturedSessionId,
            sessionId: capturedSessionId,
            parentSessionId: sessionId || null,
            provider: 'claude',
            ...clientMsgIdField,
          }));
          reportLimits();
        }
      } else {
        // session_id already captured
      }
      // M3 (ADR-201): retry the launch-path record until the CLI has written the
      // file; only after the spawn participant exists (the fill is gated on it).
      if (participantRecorded) recordLaunchTranscript(capturedSessionId, launchTranscriptContext);

      // Detect Workflow tool invocations so the complete event can signal
      // that background work continues after the assistant turn ends.
      if (message.type === 'assistant' && Array.isArray(message.message?.content)) {
        for (const block of message.message.content) {
          if (block && block.type === 'tool_use' && block.name === 'Workflow' && block.id) {
            unresolvedWorkflows.add(block.id);
          }
        }
      }
      if (message.type === 'user' && Array.isArray(message.message?.content)) {
        for (const block of message.message.content) {
          if (block?.type === 'tool_result' && block.is_error === true) {
            unresolvedWorkflows.delete(block.tool_use_id);
            settleAnnouncedWorkflows(capturedSessionId || sessionId, [block.tool_use_id], 'failed',
              sendAndBuffer);
          }
        }
      }

      // B-1120: count this run's tasks on the RAW message, before any transform or
      // normalisation. A background task — even one that ends during this turn —
      // re-enters the loop with its notification, possibly after the `result`, and
      // so does a known task ending after the main loop went quiet. A background
      // Bash is not caught by the tool_use scan below, yet re-enters the same way.
      const taskState = backgroundTasks.observe(message);
      lastTaskState = taskState;
      baselineGate.observe(message);
      runActivity.observe(message, taskState);
      for (const toolUseId of taskState.endedToolUseIds) unresolvedWorkflows.delete(toolUseId);
      settleAnnouncedWorkflows(capturedSessionId || sessionId, taskState.endedToolUseIds, 'notified',
        sendAndBuffer);
      if (taskState.backgrounded || taskState.continuationExpected) continuationPossible = true;
      const wakeState = scheduledWakeups.observe(message, uuid => uuid === receiptPrompt.promptUuid()
        || Boolean(steerRun?.ownsUuid(uuid)));
      wakeHold.observe(wakeState);
      if (wakeState.scheduled) continuationPossible = true;
      if (message.type === 'user' && !message.parent_tool_use_id && message.origin && message.origin.kind !== 'human') {
        creationGate?.disable();
      }
      if (wakeState.firedCommandUuid) {
        sessionControlOrigin?.noteScheduledTurn();
        // B-1699: the wake-up turn has no `user` message; one neutral line marks it,
        // with the id the transcript gives its (meta) prompt row.
        sendAndBuffer(createNormalizedMessage({ kind: 'notice', id: wakeState.firedCommandUuid,
          noticeCode: SCHEDULED_WAKEUP_NOTICE_CODE, content: SCHEDULED_WAKEUP_NOTICE_TEXT,
          sessionId: capturedSessionId || sessionId || null, provider: 'claude' }));
      }
      // T-1903: an injected message can start another invocation after a
      // `result`, and a `result` settles every injection yielded before it.
      if (steerRun?.everInjected()) continuationPossible = true;
      // A continuation needs its own success. A truncated invocation cannot reuse an earlier result.
      if (!message.parent_tool_use_id && (wakeState.firedCommandUuid || message.type === 'assistant'
        || message.type === 'user' || message.type === 'stream_event')) lastTopLevelResultSucceeded = false;
      if (message.type === 'result' && !message.parent_tool_use_id) {
        lastTopLevelResultSucceeded = message.subtype === 'success' && message.is_error === false;
        // B-2322: past its spend cap the CLI answers nothing more, so a new message must stay with its sender.
        if (message.subtype === 'error_max_budget_usd') {
          if (endsAtSpendLimit()) endAtSpendLimit('cli', sdkOptions.maxBudgetUsd, taskState.pending > 0 || taskState.stoppedInBackground);
          else steerRun?.reachSpendCap();
        }
        steerRun?.onResult(message);
      }
      if (!message.parent_tool_use_id && (message.type === 'assistant' || message.type === 'stream_event')) {
        steerRun?.noteModelActivity(message);
      }
      // Nobody asks the CLI for echoes, but it reports each message it takes (B-2322).
      if (message.type === 'command_lifecycle' && message.state === 'started') steerRun?.notePickedUp(message.command_uuid);
      const steerEcho = message.type === 'user' ? steerRun?.findByUuid(message.uuid) ?? null : null;
      const steerEchoStatus = steerEcho ? steerRun.noteEcho(steerEcho) : null;

      // Transform and normalize message via adapter
      const transformedMessage = transformMessage(message);
      const sid = capturedSessionId || sessionId || null;
      const accepted = Boolean(sid) && isTrustedClaudeActivity(message);
      // ADR-280 §6: the dispatch releases what a Stop held (never for a relayed or scheduled turn).
      if (accepted && typeof options.onTurnAccepted === 'function') options.onTurnAccepted();
      if (accepted && options.clientMsgId) {
        try {
          startedTurn.accept({ clientMsgId: options.clientMsgId,
            userId: ws?.userId, provider: 'claude', sessionId: sid });
        } catch {
          // Receipt persistence is independent from transport; absence remains unresolved.
        }
      }

      // Use adapter to normalize SDK events into NormalizedMessage[]
      const normalized = sessionsService.normalizeMessage('claude', transformedMessage, sid);
      const progressFold = await progressFoldReady;
      normalized.push(...progressFold.observe(transformedMessage, normalized));
      agentSidecars.observe(message, sid);
      // ADR-218: the session agents registry, fed from the same raw event.
      observeClaudeRunEvent(sid, message, runToken);
      // ADR-219: CLI version, agent origin hops, the session's cost total, delivery results.
      observePeerRunMessage(peerRun, peerDelivery, sid, message);
      for (const msg of normalized) {
        // A thinking/tool/text delta is model activity.  User echoes and tool
        // results are not: the latter can arrive long after model work began.
        // Shared, unit-tested predicate (turn-timing.service): thinking counts,
        // so `startedAt` lands on the reasoning start, not the first text.
        if (isModelActivity(msg) && !turnStartedAt) turnStartedAt = new Date().toISOString();
        // Only a top-level SDK `assistant` transcript record with a UUID is
        // durable final evidence. A content delta is transport activity, not a
        // history identity, and must never unlock a persisted/live metric.
        if (
          transformedMessage.type === 'assistant'
          && transformedMessage.isSidechain !== true
          && typeof transformedMessage.uuid === 'string'
          && transformedMessage.uuid
          && msg.kind === 'text'
          && msg.role === 'assistant'
          && typeof msg.content === 'string'
          && msg.content.trim()
        ) {
          durableFinalAssistantMessageId = msg.id;
        }
        // Preserve parentToolUseId from SDK wrapper for subagent tool grouping
        if (transformedMessage.parentToolUseId && !msg.parentToolUseId) {
          msg.parentToolUseId = transformedMessage.parentToolUseId;
        }
        // Sender attribution (B-MU-UX-FIX-MSG-AUTHOR): user-authored text
        // echoed by this run is stamped with the JWT-sourced socket userId so
        // mirrors (other viewers) can render the true author — but ONLY for
        // human-origin text. SDK user messages whose origin is non-human
        // (origin.kind 'coordinator' = coordinator → subagent prompt via the
        // Task tool, also 'peer'/'channel'/'task-notification') carry
        // `originKind` from the adapter and are never attributed to the
        // human, otherwise agent directives render as user bubbles.
        if (steerEcho && msg.kind === 'text' && msg.role === 'user') {
          // T-1903: the CLI echoed an injection — it is the SENDER's, never the starter's.
          Object.assign(msg, { injected: true, userId: steerEcho.senderUserId, content: steerEcho.text,
            steerClientMsgId: steerEcho.clientMsgId, deliveryStatus: steerEchoStatus,
            ...(steerEcho.images?.length ? { images: steerEcho.images } : {}),
            ...(steerEcho.files?.length ? { steerFiles: steerEcho.files } : {}) });
        } else {
          stampHumanUserId(msg, ws?.userId);
        }
        // Coordinator attribution (B-MU-UX-FIX-ASSISTANT-AUTHOR): every
        // assistant-driven payload this run emits was spawned by the human on
        // this socket. Stamp the JWT-sourced coordinatorId so live viewers (and
        // the spawner's mirrors) attribute the reply to the real participant
        // instead of the session owner. No-op for the user echo handled above.
        stampCoordinatorId(msg, ws?.userId);
        // Live response timing is valid only when the delta carries the exact
        // client turn that spawned this run. This is transient UI correlation;
        // history remains intentionally unmeasured until its transcript format
        // persists an equivalent parent/run relationship.
        Object.assign(msg, clientMsgIdField);
        Object.assign(msg, responseToMessageIdField);
        sendAndBuffer(msg);
      }
      sendStreamNotices(ws, streamNotices.observe(message, sid), sendAndBuffer);

      // B-117: track whether anything in this run can re-enter the loop AFTER a
      // `result` — that is the only situation where holding the control channel
      // open buys anything. Background agents and Workflows do (their completion
      // notification starts a new invocation), and a `<task-notification>` that
      // arrives from a PREVIOUS process does too (the live incident: the queued
      // notifications finished one invocation, then the owner's real message ran
      // the next one with the channel already dead).
      if (!continuationPossible) {
        if (message.type === 'assistant' && Array.isArray(message.message?.content)) {
          for (const block of message.message.content) {
            if (block?.type !== 'tool_use') continue;
            const isBackgroundAgent = (block.name === 'Agent' || block.name === 'Task')
              && block.input?.run_in_background !== false;
            if (block.name === 'Workflow' || isBackgroundAgent) {
              continuationPossible = true;
              break;
            }
          }
        } else if (message.type === 'user') {
          const content = message.message?.content;
          const text = typeof content === 'string'
            ? content
            : Array.isArray(content)
              ? content.map(b => (typeof b?.text === 'string' ? b.text : '')).join('')
              : '';
          if (text.includes('<task-notification>')) continuationPossible = true;
        }
      }

      // B-117: a `result` ends this invocation, not necessarily the run. With no
      // continuation in sight, close input immediately — byte-identical to what
      // single-turn mode did, so an ordinary turn ends exactly as fast as before.
      // Otherwise hold the channel open through the grace, re-armed on every
      // later result and disarmed by any message in between. B-1120: while tasks
      // are still pending the hold lasts until they report back (idle-capped).
      if (message.type === 'result') {
        if (!message.is_error && message.subtype !== 'error_during_execution') {
          sawSuccessfulResult = true;
          accountRefused = null;
        }
        if (taskState.pending > 0) {
          console.log(
            `[CONTROL-STREAM-HOLD] session=${capturedSessionId || sessionId || 'NEW'} `
            + `pending=${taskState.pending}`
          );
        }
        if (wakeState.nextWakeAt !== null || wakeState.openEnded) {
          console.log(
            `[CONTROL-STREAM-HOLD] session=${capturedSessionId || sessionId || 'NEW'} `
            + `scheduled-wakeup-in-ms=${wakeState.nextWakeAt === null ? 'open'
              : Math.max(0, wakeState.nextWakeAt - Date.now())}`
          );
        }
      }
      if (message.type === 'system' && message.subtype === 'compact_boundary' && !message.parent_tool_use_id) {
        contextModelId = null;
        lastCacheSnapshot = null;
        sendAndBuffer(createNormalizedMessage({ kind: 'status', text: 'token_budget',
          tokenBudget: { used: null, total: null, cacheSnapshot: null,
            contextSnapshot: claudeCompactBoundarySnapshot(capturedSessionId || sessionId || null) },
          sessionId: capturedSessionId || sessionId || null, provider: 'claude' }));
      }
      if (message.type === 'assistant' && !message.parent_tool_use_id) {
        if (contextModelId !== (message.message?.model || null)) lastCacheSnapshot = null;
        contextModelId = message.message?.model || null;
      }
      // A single native control request at the result boundary; no model inference or polling.
      if (message.type === 'result' && !message.parent_tool_use_id) {
        // B-1295: use the picker alias (sdkOptions.model) as the snapshot identity
        // so it matches sessionCurrentModel on the client (both come from the same
        // resolveResumeModel source). Fall back to the native contextModelId only
        // when sdkOptions.model is the 'default' sentinel (no resolved model).
        const snapshotModelId = claudeSnapshotModelId(sdkOptions.model, contextModelId);
        const contextSnapshot = await readClaudeContextSnapshot(queryInstance, {
          sessionId: capturedSessionId || sessionId || null,
          modelId: snapshotModelId,
        });
        sendAndBuffer(createNormalizedMessage({ kind: 'status', text: 'token_budget',
          tokenBudget: { used: contextSnapshot.usageKind === 'native_reported_context' ? contextSnapshot.usedTokens : null,
            total: contextSnapshot.windowTokens, contextSnapshot,
            cacheSnapshot: lastCacheSnapshot?.modelId === contextSnapshot.modelId && lastCacheSnapshot?.sessionId === contextSnapshot.sessionId ? lastCacheSnapshot : null, cacheTtlMinutes: lastCacheTtlMinutes },
          sessionId: capturedSessionId || sessionId || null, provider: 'claude' }));
      }

      if (message.type === 'result' && !message.parent_tool_use_id) topLevelResultCount += 1;
      if (message.type === 'result' && !message.parent_tool_use_id && !turnAnswered) {
        const promptUuid = receiptPrompt.promptUuid();
        turnAnswered = resultAnswersTurn(message, promptUuid);
        creationResultSucceeded = turnAnswered && lastTopLevelResultSucceeded
          && Boolean(capturedSessionId) && message.session_id === capturedSessionId;
        if (turnAnswered) turnResultWaitAnchorAt = null;
        else turnResultWaitAnchorAt ??= Date.now();
        // Logged for the run's first top-level result whatever the verdict, and for
        // each later one weighed while the turn is still unanswered.
        try {
          console.log(describeTurnResult(message, promptUuid, turnAnswered, topLevelResultCount,
            capturedSessionId || sessionId || 'NEW'));
        } catch { /* logging must never break the run */ }
      }
      if (spendLimitEnd === 'cli') {
        // B-2322: nothing it waits for could be answered any more, so no hold applies. The CLI stops its
        // background agents at the cap itself, and its background shells once the input is closed.
        disarmInputClose();
        if (inputReleasedAt === null) releaseInput('peer-spend-limit');
      } else {
        reconsiderInputClose(taskState, continuationPossible, turnAnswered, wakeState,
          message.type === 'result' && !message.parent_tool_use_id);
      }
      // B-1132: a level frame answering the proof's reinitialize(), judged after the re-plan.
      drainHold?.onMessage(message);

      // Fork: stale `resume` surfaces as an error result whose text names the
      // missing conversation. Throw a tagged error so the shared catch path
      // can trigger the fresh-session fallback instead of streaming a
      // dead-end error to the user. (result-only guard — keep inside this block.)
      if (message.type === 'result') {
        if (message.is_error || message.subtype === 'error_during_execution') {
          const resultText = typeof message.result === 'string' ? message.result : '';
          if (isResumeSessionMissingError(resultText)) {
            const resumeError = new Error(resultText);
            resumeError.resumeSessionMissing = true;
            throw resumeError;
          }
        }
      }

      // ADR-248 (qa r1 M2): only a refusal before the turn's first result relaunches; a
      // 401 during a later background wake-up is not this turn's and is left to the run.
      if (grantBearerRun && !grantTurnResultSeen && isGrantAuthRejection(message)) grantAuthRejected = true;
      if (!message.parent_tool_use_id && isGrantAuthRejection(message)) accountRefused = { words: accountRefused?.words ?? claudeRefusalWords(message) };
      if (message.type === 'result' && !message.parent_tool_use_id) grantTurnResultSeen = true;

      // Lazy model-discovery backstop (B-MODEL-DISCOVERY): if THIS run's model
      // failed because Anthropic has not released it for the account
      // (model_not_found / api_error_status 404), record it as broken for this
      // user so the catalog hides it next time. Once per run (the flag stops a
      // multi-message result from recording twice). Pure observation: this does
      // NOT swap the writer, touch the replay registry / detach, abort the run,
      // or alter the stream — the message still flows through sendAndBuffer
      // above exactly as before, so the user still sees the native error. The
      // store write is fire-and-forget and never throws into this loop.
      //
      // The `injectedHosts === null` clause is a FORWARD guard, and deliberately
      // so: today it can never fire on an engine run, because
      // runModelForDiscovery is computed from the already-coerced sdkOptions.model
      // and therefore equals the Claude default (excluded above). But the natural
      // "fix" for that — moving the computation below the restore at
      // `injectedHosts !== null` — would immediately start filing vendor ids like
      // `kimi-k3` into the CLAUDE broken-models store on any transient 404 at
      // Moonshot, hiding a model from a catalog that never served it. The store is
      // Claude's; only the official path may write to it.
      if (
        runModelForDiscovery
        && injectedHosts === null
        && !unreleasedModelRecorded
        && isUnreleasedModelFailure(message)
      ) {
        unreleasedModelRecorded = true;
        const brokenUserId = ws?.userId ?? null;
        void recordBrokenModel(brokenUserId, runModelForDiscovery)
          .then((added) => {
            if (added) {
              console.warn(
                `[claude-discovery] model "${runModelForDiscovery}" reported `
                + `unreleased (model_not_found/404); hiding from catalog`
                + `${brokenUserId ? ` [user=${brokenUserId}]` : ''}`
              );
            }
          })
          .catch(() => {
            // Store failure is non-fatal; the live catalog still works.
          });
      }

      // Extract and send token budget updates from assistant/result usage payloads (#807)
      // B-1998: live readings share the result path's identity so the ring can show them.
      const tokenBudgetData = extractTokenBudget(message, capturedSessionId || sessionId || null, claudeSnapshotModelId(sdkOptions.model, message.message?.model || null));
      if (tokenBudgetData) {
        lastCacheSnapshot = tokenBudgetData.cacheSnapshot;
        // Subagent requests keep their own cache, so only main-chain writes count.
        if (!message.parent_tool_use_id) {
          lastCacheTtlMinutes = claudeCacheTtlMinutes(message.message?.usage || message.usage) ?? lastCacheTtlMinutes;
        }
        tokenBudgetData.cacheTtlMinutes = lastCacheTtlMinutes;
        sendAndBuffer(createNormalizedMessage({ kind: 'status', text: 'token_budget', tokenBudget: tokenBudgetData, sessionId: capturedSessionId || sessionId || null, provider: 'claude' }));
      }
    }

    // An explicit abort removes its active entry while interrupting the same
    // iterator.  Do not turn that successful interruption into a `complete`
    // verdict (and, crucially, never attach a completed duration to it).
    const turnAborted = isOwnerStop(runAbortController, queryInstance);
    // Agent-progress P0: the query iterator ended, so the CLI process exited.
    // Delegations this run launched and that never settled are stopped (owner
    // STOP) or unknown (process exit); turn ends (`result`) settle nothing.
    await emitDelegationExit(exitProgressFold, turnAborted ? 'owner' : 'process-exit',
      capturedSessionId || sessionId || null, sendAndBuffer);

    // Clean up session on completion
    if (capturedSessionId) {
      // B-SEC-DUP-RUN: only tear down OUR OWN entry (see removeSession).
      removeSession(capturedSessionId, runToken);
      // ADR-218: agents this run drove are no longer known to be running.
      claudeRunExited(capturedSessionId, runToken);
    }

    // Clean up temporary image files
    await cleanupTempFiles(tempImagePaths, tempDir);

    // Send completion event. ADR-041: routed through sendAndBuffer so the
    // terminal `complete` is buffered too — a socket reconnecting inside the
    // post-close retention window then replays it (re-emitting `complete` is
    // read-only and idempotent on the client, so it is safe unlike the live
    // critical path). The active flag is flipped to inactive immediately AFTER,
    // so the buffer survives for the retention window but the session is no
    // longer reported processing.
    // A partial answer, a subagent result or a clean EOF cannot complete the
    // requested task. Preserve an explicit verdict for live and durable replay.
    if (options[CREATION_GUARD] && (turnAborted || !creationResultSucceeded
      || !lastTopLevelResultSucceeded || accountRefused || grantAuthRejected)) {
      failCreation();
      if (capturedSessionId) {
        claudeSessionRegistry.setActive(capturedSessionId, false);
        scheduleClaudeBufferDrop(capturedSessionId);
      }
      permissionOutcome = turnAborted ? 'cancelled' : 'failed';
      return { ok: false };
    }
    if (turnAborted) {
      permissionOutcome = 'cancelled';
      return { ok: true, aborted: true };
    }
    const completedAt = new Date().toISOString();
    let durableTiming = {};
    if (sawSuccessfulResult) {
      const timing = settleTurnTiming({
        sessionId: capturedSessionId,
        assistantMessageId: durableFinalAssistantMessageId,
        startedAt: turnStartedAt,
        completedAt,
        turnId: responseTurnId,
      });
      if (timing.responseTurnMetric) {
        durableTiming = { ...responseToMessageIdField, ...timing };
      }
    }
    // T-1903: a steered run may produce several `result`s; the aggregate rides the terminal frame.
    const steerUsage = steerRun?.everInjected() ? { runUsage: steerRun.usage() } : {};
    const pendingWorkflowIds = [...unresolvedWorkflows];
    sendAndBuffer(createNormalizedMessage({ kind: 'complete', exitCode: 0, isNewSession: !sessionId && !!command,
      ...(options[CREATION_GUARD] ? { success: true } : {}),
      sessionId: capturedSessionId, provider: 'claude', pendingWorkflows: pendingWorkflowIds.length, pendingWorkflowIds,
      ...clientMsgIdField, ...durableTiming, ...steerUsage }));
    announceUnresolvedWorkflows(capturedSessionId || sessionId, pendingWorkflowIds, sendAndBuffer);
    // ADR-041: terminal state — flip the single source of truth to inactive and
    // schedule a deferred buffer drop (post-close replay window, not an immediate
    // drop). No-op when SESSION_REGISTRY_claude is off.
    if (capturedSessionId || sessionId) {
      claudeSessionRegistry.setActive(capturedSessionId || sessionId, false);
      scheduleClaudeBufferDrop(capturedSessionId || sessionId);
    }
    notifyRunStopped({
      userId: ws?.userId || null,
      provider: 'claude',
      sessionId: capturedSessionId || sessionId || null,
      sessionName: sessionSummary,
      stopReason: 'completed'
    });
    // Complete
    permissionOutcome = 'succeeded';
    return grantAuthRejected
      ? { ok: true, grantAuthExpired: true, sessionId: capturedSessionId || sessionId || null }
      : { ok: true };

  } catch (error) {
    // ADR-173 qa condition 2: another run owns the session. Nothing of it (approvals,
    // replay buffer, registry flag) is touched; the refusal is sent unbuffered.
    if (error?.code === RUN_REGISTRATION_REFUSED && !launchReservations.isRevoked(runToken)) {
      if (permissionStarted) permissionOutcome = 'reconciled_unknown';
      await cleanupTempFiles(tempImagePaths, tempDir);
      const busySessionId = capturedSessionId || sessionId;
      ws.send(sessionBusyFrame(busySessionId, describeSessionOccupancy(busySessionId, ws?.userId ?? null) ?? {}, options.clientMsgId));
      return { ok: false };
    }
    // B-1399: a STOP ends the run either by killing the CLI (controller aborted,
    // B-1136) or by an answered interrupt() after which the CLI may still exit
    // non-zero. Both are the user's own stop, never a failure.
    const userAborted = isOwnerStop(runAbortController, queryInstance);
    if (userAborted) {
      permissionOutcome = 'cancelled';
      console.log(`[Claude] run ended by user stop: ${error?.message || error}`);
    } else {
      permissionOutcome = permissionStarted ? 'failed' : 'spawn_failed';
      console.error('SDK query error:', error);
    }
    // T-1910 S2: a CLI that ignored its bound session id may have acted on the prompt
    // before it closed; its outcome is unknown, never a plain failure or a stop.
    if (permissionSessionMismatch) permissionOutcome = 'reconciled_unknown';
    await emitDelegationExit(exitProgressFold, userAborted ? 'owner' : 'process-exit',
      capturedSessionId || sessionId || null,
      (payload) => bufferThenSend(ws, capturedSessionId || sessionId || null, payload));

    // B-40a: cancel dangling tool approvals so approval promises resolve
    // immediately rather than leaking until TOOL_APPROVAL_TIMEOUT_MS.
    if (capturedSessionId) {
      cancelPendingApprovalsForSession(capturedSessionId);
    }

    // Clean up session on error
    if (capturedSessionId) {
      // B-SEC-DUP-RUN: only tear down OUR OWN entry (see removeSession).
      removeSession(capturedSessionId, runToken);
      // ADR-218: agents this run drove are no longer known to be running.
      claudeRunExited(capturedSessionId, runToken);
    }
    // ADR-041: terminal (error) state — flip the registry's active flag to
    // inactive and schedule the deferred buffer drop (post-close replay window),
    // mirroring the success path. No-op when SESSION_REGISTRY_claude is off.
    //
    // B-515 — ترتيبٌ مقصود: الخطأ أدناه يُخزَّن **بعد** هذا الإطفاء، وهو مأمون
    // لأن `record` لا يرفع `active` إلا حين يُنشئ مدخلاً جديداً، والمدخل هنا
    // قائم. وإن لم يكن قائماً (فشلٌ سبق `addSession`) فالمدخل الذي يُنشئه
    // الخطأ يلتقطه إسقاطُ المهلة المجدوَل في هذا السطر نفسه، فلا يتسرّب.
    if (capturedSessionId || sessionId) {
      claudeSessionRegistry.setActive(capturedSessionId || sessionId, false);
      scheduleClaudeBufferDrop(capturedSessionId || sessionId);
    }

    // Clean up temporary image files on error
    await cleanupTempFiles(tempImagePaths, tempDir);

    // B-1136/B-1399: a user STOP ends the stream with the SDK's abort error or a
    // non-zero CLI exit. The abort handler already sent the aborted frame, so no
    // error frame or failure notification follows it.
    if (userAborted) {
      if (options[CREATION_GUARD]) failCreation();
      return { ok: false };
    }

    // Stale-resume fallback: when the caller is allowed to retry, swallow the
    // missing-conversation error here (no UI error, no failure notification) and
    // hand control back so the wrapper can restart as a fresh session.
    if (suppressResumeMissError && (error?.resumeSessionMissing || isResumeSessionMissingError(error))) {
      return { ok: false, resumeSessionMissing: true };
    }

    // ADR-248 Decision 7: a grant run refused for its credential is relaunched once by
    // the wrapper, which shows the notice; no failure frame here.
    if (grantAuthRejected && !options[CREATION_GUARD]) {
      return { ok: false, grantAuthExpired: true, sessionId: capturedSessionId || sessionId || null };
    }

    // B-222: a refused engine provider is NOT a spawn failure — the run was
    // stopped deliberately, before anything reached any provider, because the
    // engine the user pinned to this chat could not be honoured. It needs no
    // CLI-installed probe, and its message must reach the user intact: the
    // frontend renders `reason` as the detail beside the localized headline, so
    // the user reads "no GLM API key stored" instead of a generic failure.
    // B-1546: an api_key link mode with no key is refused the same way — before
    // any spawn, with a credential-free message the user must read intact
    // (B-1547: an unreadable link-mode record likewise).
    // B-2161: so is a launch whose sandbox cannot hide the server's database.
    const engineRefused = error?.code === 'ENGINE_PROVIDER_UNAVAILABLE' || error?.code === CAGE_DATABASE_REFUSED
      || isLinkModeRunRefusal(error?.code);

    // B-411: when an ENGINE was actually engaged, ask whether the vendor refused
    // us for quota before falling through to the generic mapper. Without this
    // the reply is `spawn_failed` with the SDK's own wording, which names
    // neither the engine nor the cause — a spent free tier then reads as "the
    // run stopped", the Hermes B-91 shape. Only consulted on the engine path, so
    // the official Anthropic path is untouched.
    const engagedEngine = injectedHosts !== null ? effectiveEngineProvider : null;
    const engineFailure = engagedEngine && !engineRefused
      ? classifyEngineFailure(error, Date.now())
      : null;
    const engineQuotaMessage = engineFailure
      ? engineFailureMessage(engineFailure, engineProviderLabel(publicEngineValue(engagedEngine)))
      : null;

    // Persist an exhaustion so it survives a reload, and so the provider-level
    // block endpoint can report it. Recorded ONLY for a real exhaustion, never
    // for throttling: a per-second limit clears itself in a moment, and a marker
    // for it would present a working engine as a dead one. Best-effort by the
    // repository's contract — a failure to record must not become a second
    // failure on the error path.
    if (engineFailure?.kind === 'quota_exhausted' && (capturedSessionId || sessionId)) {
      providerRunFailuresDb.recordFailure({
        sessionId: capturedSessionId || sessionId,
        provider: publicEngineValue(engagedEngine),
        reason: engineQuotaMessage || 'Engine quota exhausted',
        exitCode: null,
        quotaResetsAtMs: engineFailure.quotaResetsAtMs,
      });
    }

    // Check if Claude CLI is installed for a clearer error message
    // B-32: map spawn/runtime errors to structured codes.
    const redactionRefused = isClaudeRedactionRefusal(error);
    const installed = engineRefused || redactionRefused || await providerAuthService.isProviderInstalled('claude');
    if (error?.code === CREDENTIAL_REJECTED) accountRefused = { words: error.message };
    const refusal = accountRefused && providerRefusal(accountRefused.words);
    let errorCode;
    let errorContent;
    if (!installed) {
      errorCode = 'cli_not_installed';
      errorContent = 'Claude Code is not installed. Please install it first: https://docs.anthropic.com/en/docs/claude-code';
    } else if (redactionRefused) {
      errorCode = error.code;
      errorContent = error.message;
    } else if (refusal) {
      errorCode = refusal.code;
      errorContent = refusal.content;
    } else if (engineRefused) {
      errorCode = 'spawn_failed';
      errorContent = error.message;
    } else if (engineQuotaMessage) {
      errorCode = engineFailure.kind === 'quota_exhausted' ? 'usage_limit' : 'rate_limited';
      errorContent = engineQuotaMessage;
    } else {
      const mapped = mapSpawnError(error);
      errorCode = mapped.code;
      errorContent = mapped.fallbackMessage;
    }

    // B-33: for a new session (no prior sessionId), include a requestId so the
    // frontend can correlate the error with the originating spawn request.
    const errorSessionId = capturedSessionId || sessionId || null;
    // B-515: الحمولة الطرفية للفشل — مخزَّنة ثم مُرسَلة. هي بعينها ما ضاع في
    // حادثة 2026-08-06 حين مات المقبس والبثّ جارٍ.
    bufferThenSend(ws, errorSessionId, createNormalizedMessage({
      kind: 'error',
      code: errorCode,
      content: errorContent,
      ...clientMsgIdField,
      // B-222: only the deliberate engine refusal carries a `reason`, so no
      // other error's rendering changes. B-411 joins it: an engine quota/throttle
      // verdict is likewise a cause we KNOW, and the frontend renders `reason` as
      // the detail beside the localized headline — without it the sentence naming
      // the engine would be dropped on the floor.
      ...(engineRefused || engineQuotaMessage ? { reason: errorContent } : {}),
      ...(refusal?.reason && errorCode === refusal.code ? { reason: refusal.reason } : {}),
      ...(redactionRefused && error.reason ? { reason: error.reason } : {}),
      sessionId: errorSessionId,
      provider: 'claude',
      ...(!errorSessionId ? { isNewSessionError: true } : {}),
    }));
    notifyRunFailed({
      userId: ws?.userId || null,
      provider: 'claude',
      sessionId: capturedSessionId || sessionId || null,
      sessionName: sessionSummary,
      error
    });
    return { ok: false };
  } finally {
    creationGate?.disable();
    if (peerDelivery) for (const sid of [sessionId, capturedSessionId]) if (sid) peerDeliverySessions.delete(sid);
    // ADR-269 G1: the CLI has exited; a replaced writer link is repaired and the writer told.
    checkClaudeResumeBridgeAfterTurn(resumeBridge, {
      userId: ws?.userId ?? null, sessionId: capturedSessionId || sessionId || '',
      notify: (notice) => bufferThenSend(ws, notice.sessionId || null, createNormalizedMessage(notice)),
    });
    await agentSidecars.close().catch(() => undefined);
    if (permissionExecution && permissionConsumed) {
      try {
        permissionExecution.settle(permissionOutcome
          || (permissionStarted ? 'reconciled_unknown' : 'spawn_failed'));
      } catch (permissionError) {
        console.error('[Claude] permission terminal reconciliation required', {
          code: permissionError?.code || permissionError?.message || 'PERMISSION_SETTLE_FAILED',
        });
      }
    } else if (permissionExecution) {
      try {
        permissionExecution.notStarted();
      } catch (permissionError) {
        console.error('[Claude] permission not-started reconciliation required', {
          code: permissionError?.code || permissionError?.message || 'PERMISSION_NOT_STARTED_FAILED',
        });
      }
    }
    // B-117: never let a streaming-input prompt outlive the run. On EVERY exit
    // (normal end, error, abort, early return) drop the pending close timer and
    // release the generator so the SDK ends stdin and the CLI can exit. Without
    // this a thrown/aborted run would park on `inputStreamRelease` forever and
    // leak a live CLI process — which is also what would keep safe-restart's
    // drain waiting.
    disarmInputClose();
    releaseInput('run-ended');
    markPeerRunEnded(runPeerState);
    unregisterWarmProcess();
    // T-822 (§ج-4): release the per-conversation chat-turn lock on EVERY exit
    // (success, error, any return in the loop). No-op when the seam left it null
    // (flag off / new session / fail-open) so it is inert on the default path.
    if (chatTurnLock) {
      chatTurnLock.release();
    }
    // B-524: the credential file dies with the run. Reaching here means the
    // message loop is over and stdin has been released, so the CLI is on its way
    // out and has long since read the file. dispose() is idempotent and swallows
    // ENOENT, so a double exit or a sweep that got there first is a no-op.
    if (mcpConfigFile) {
      mcpConfigFile.dispose();
      mcpConfigFile = null;
    }
  }
}

/**
 * Public entry point. Wraps {@link runClaudeSDKQuery} and, when a `--resume`
 * (SDK `resume`) target no longer exists, surfaces an explicit
 * `conversation_not_found` signal to the client instead of silently starting a
 * fresh conversation.
 *
 * Rationale: a silent auto-restart loses the user's expectation that they are
 * continuing a specific conversation. Instead, the client renders a clear error
 * with a "start new session" button so the restart is a deliberate user action.
 * Every other error keeps the original behaviour, and runs that never asked to
 * resume skip the detection path entirely.
 *
 * @param {string} command - User prompt/command
 * @param {Object} options - Query options
 * @param {Object} ws - WebSocket connection
 * @returns {Promise<void>}
 */
async function queryClaudeSDK(command, options = {}, ws) {
  if (refuseSpawnIfHarnessUpdating('claude', ws, {
    sessionId: options.sessionId,
    clientMsgId: options.clientMsgId,
  })) return;
  const releaseHarnessLaunch = beginHarnessLaunch('claude');
  const runToken = Symbol('claude-run');
  try {
  const { sessionId } = options;
  // ADR-173 rev.3 (always on): busy check and launch reservation in one tick, before
  // any await — every entry (chat socket, /api/agent, git) passes through here.
  const occupancy = claimClaudeRunLaunch(sessionId, ws?.userId ?? null, runToken, typeof options.clientMsgId === 'string' ? options.clientMsgId : null);
  if (occupancy) {
    console.warn(`[ADR-173] refused a launch on session ${sessionId} (phase=${occupancy.phase})`);
    ws.send(isSteerChatCommand(command)
      ? steerRequiresSessionSteerFrame(sessionId, options.clientMsgId)
      : sessionBusyFrame(sessionId, occupancy, options.clientMsgId));
    options.permissionExecution?.notStarted?.();
    return;
  }

  // No resume requested → nothing to detect. Run once, plain.
  if (!sessionId) {
    await relaunchGrantRunOnce(await runClaudeSDKQuery(command, options, ws, { runToken }), options, ws, runToken);
    return;
  }

  const result = await runClaudeSDKQuery(command, options, ws, {
    suppressResumeMissError: true,
    runToken,
  });

  if (!result?.resumeSessionMissing) {
    await relaunchGrantRunOnce(result, options, ws, runToken);
    return;
  }

  // The previous conversation is gone. Do NOT auto-restart: emit an explicit
  // signal carrying the stale session id and the original command so the client
  // can offer a "start new session" action that re-sends this same prompt.
  //
  // B-515: مخزَّنة ثم مُرسَلة، وهي أولى الحمولات بذلك: تحمل نصّ رسالة المستخدم
  // نفسه (`command`) وزرَّ استئنافها، فضياعها يُسقط الرسالة لا الإشعار وحده.
  // الجولة الداخلية جدولت إسقاط مخزن هذا المفتاح قبل أن تعود، فما يُنشئه
  // التخزين هنا — إن لم يكن قائماً — مشمولٌ بذلك الإسقاط.
  bufferThenSend(ws, sessionId, createNormalizedMessage({
    kind: 'error',
    code: 'conversation_not_found',
    content: 'The previous session could not be resumed — it has expired or been removed.',
    staleSessionId: sessionId,
    command,
    sessionId,
    provider: 'claude',
    // T-1295: صدى هوية الجولة — الجولة الداخلية ابتلعت خطأها عمداً
    // (`suppressResumeMissError`) فهذه هي حمولة الحكم الوحيدة التي يراها العميل.
    ...(typeof options.clientMsgId === 'string' && options.clientMsgId
      ? { clientMsgId: options.clientMsgId }
      : {}),
  }));
  } finally {
    if (options.sessionId) launchReservations.release(options.sessionId, runToken);
    releaseHarnessLaunch();
  }
}

/**
 * ADR-248, owner decision 2026-12-09: the close reason when a grant bearer's expiry ends a
 * run held for a scheduled wake-up; WAKEUP_HOLD_CLOSE_REASONS turns it into a notice.
 */
const GRANT_WAKEUP_CLOSE_REASON = 'scheduled-wakeup-credential-expiring';

/** ADR-248: marks the one relaunch after a grant 401 (server-only Symbol key, never JSON-reachable). */
const GRANT_RELAUNCH_OPTION = Symbol('claude-grant-relaunch');

/**
 * ADR-248 Decision 7: a grant run refused for its credential is relaunched once on
 * the same session with a renewed bearer, with a notice; a second refusal stops
 * with another. Any other result passes through untouched.
 */
async function relaunchGrantRunOnce(first, options, ws, runToken) {
  await applyGrantRelaunch(first, {
    notify: (code, text, level, sid) => bufferThenSend(ws, sid, createNormalizedMessage({
      kind: 'notice', noticeCode: code, noticeLevel: level === 'error' ? 'error' : 'info',
      content: text, sessionId: sid, provider: 'claude',
    })),
    relaunch: (sid, started) => relaunchGrantRun(sid, options, ws, runToken, started),
  });
}

/**
 * The relaunch itself (qa r1 M2): the session is reserved again (the first run's
 * reservation ended when it registered), a gated run is admitted again, and the
 * resume carries no image or file. `started` fires once it will really run.
 */
async function relaunchGrantRun(sid, options, ws, runToken, started) {
  if (launchReservations.isRevoked(runToken)) return { skipped: true };
  // A reservation this launch still holds (the first run never registered) is its own.
  launchReservations.release(sid, runToken);
  if (claimClaudeRunLaunch(sid, ws?.userId ?? null, runToken, null)) return { skipped: true };
  try {
    const permissionExecution = reauthorizeGrantRelaunch(options, sid);
    if (permissionExecution === false) return null;
    const relaunchOptions = {
      ...options, sessionId: sid, clientMsgId: undefined, images: undefined, files: undefined, permissionExecution,
      [GRANT_RELAUNCH_OPTION]: true,
    };
    started();
    return await runClaudeSDKQuery(GRANT_RESUME_PROMPT, relaunchOptions, ws, { runToken, suppressResumeMissError: true });
  } finally {
    launchReservations.release(sid, runToken);
  }
}

/**
 * The relaunch's permission handle: undefined when the first run needed none,
 * false when it did and re-admission is unavailable or refused (no relaunch).
 */
function reauthorizeGrantRelaunch(options, sid) {
  if (!options.permissionExecution) return undefined;
  if (typeof options.reauthorizeGrantRelaunch !== 'function') return false;
  try {
    return options.reauthorizeGrantRelaunch(sid) || false;
  } catch {
    return false;
  }
}

/**
 * B-1136: interrupt() with a deadline. It is a control request, so on a run whose
 * control stream is already closed it never settles. A rejection before the
 * deadline still reaches the caller's catch, as before.
 *
 * @param {{ interrupt: () => Promise<void> }} instance - SDK query handle.
 * @param {number} timeoutMs - Deadline in milliseconds.
 * @returns {Promise<boolean>} true when interrupt() answered, false on timeout.
 */
async function interruptWithin(instance, timeoutMs) {
  const answered = instance.interrupt().then(() => true);
  // A rejection arriving after the deadline (the SDK rejects pending control
  // requests when the transport closes) must not surface as an unhandled one.
  answered.catch(() => {});
  let timer;
  const deadline = new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs, false); });
  try {
    return await Promise.race([answered, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** Interrupt deadline in ms. As elsewhere in this file, 0 falls back to the default. */
function interruptTimeoutMs() {
  return Number.parseInt(process.env.CLAUDE_SDK_INTERRUPT_TIMEOUT_MS, 10) || 3000;
}

/**
 * Synchronous target resolution for {@link abortClaudeSDKSession}.
 *
 * B-ABORT-CROSSKILL: the by-connection fallback is for the pre-id race ONLY, so
 * it is unreachable once the client named a session. A named-but-unmatched id
 * means that run already ended (a second STOP press, or a stale id) — and since
 * one browser socket carries every session the tab opened, falling back there
 * aborted an unrelated live run instead, one per press. A resumed run needs no
 * fallback either: addSession registers it under the resume id as well as under
 * the newly captured one, so the client's id still matches directly.
 *
 * @param {string} sessionId - Session id named by the stop (may be empty).
 * @param {object|null} rawWs - Raw socket the stop arrived on.
 * @param {string|null} expectedTurnKey - Turn the stop names (T-2093), optional.
 * @returns {{ resolvedId: string, session: object|undefined, staleTarget: boolean }}
 */
function resolveClaudeAbortTarget(sessionId, rawWs, expectedTurnKey) {
  const named = getSession(sessionId);
  if (named) {
    const staleTarget = Boolean(expectedTurnKey && named.clientMsgId && named.clientMsgId !== expectedTurnKey);
    return { resolvedId: sessionId, session: named, staleTarget };
  }
  // A launch that has not registered yet carries its turn's key on its reservation:
  // a late stop for an older turn must not cancel it (T-2093 review item 3).
  const launch = sessionId ? launchReservations.holder(sessionId) : null;
  if (launch && expectedTurnKey && launch.clientMsgId && launch.clientMsgId !== expectedTurnKey) {
    return { resolvedId: sessionId, session: undefined, staleTarget: true };
  }
  if (sessionId || !rawWs) return { resolvedId: sessionId, session: undefined, staleTarget: false };
  const fallbackId = expectedTurnKey
    ? getSessionForSocketByTurnKey(rawWs, expectedTurnKey)
    : getNewestSessionForSocket(rawWs);
  if (!fallbackId) return { resolvedId: sessionId, session: undefined, staleTarget: false };
  console.log(
    `[WS-DIAG] sdk-abort fallback: requested=none resolved-by-connection=${fallbackId}`
    + (expectedTurnKey ? ' (by turn key)' : '')
  );
  return { resolvedId: fallbackId, session: getSession(fallbackId), staleTarget: false };
}

/**
 * Aborts an active SDK session.
 *
 * Resolution order (B-ABORT-FALLBACK):
 *   1. Exact match on the supplied sessionId.
 *   2. If that misses AND a raw socket is supplied, fall back to the newest
 *      active session bound to that same connection. This covers the brand-new
 *      session race where the user hits STOP before the SDK has reported its
 *      real session_id, so the client had no concrete id (or a stale one) to
 *      send. Aborting "the run this socket just started" is always the user's
 *      intent on STOP, so the fallback is safe and connection-scoped.
 *
 * @param {string} sessionId - Session identifier supplied by the client.
 * T-2093: `expectedTurnKey` (the clientMsgId of the turn the stop names) is
 * compared with the run's recorded key BEFORE the first await, so a run started
 * by another message is never interrupted (`staleTarget`). With an empty id, the
 * fallback picks the run on this connection carrying that key, not the newest.
 *
 * @param {string} sessionId - Session identifier supplied by the client.
 * @param {object|null} [rawWs] - The raw WebSocket the abort arrived on, used
 *   only for the connection fallback above.
 * @param {string|null} [expectedTurnKey] - Turn the stop is meant for (optional).
 * @returns {Promise<{ aborted: boolean, reason: string, sessionId: string|null, staleTarget?: boolean }>}
 *   Structured result; `aborted` is the boolean the WS layer maps to success.
 */
async function abortClaudeSDKSession(sessionId, rawWs = null, expectedTurnKey = null) {
  const target = resolveClaudeAbortTarget(sessionId, rawWs, expectedTurnKey);
  if (target.staleTarget) {
    const reason = `session ${sessionId} is running another turn (stale stop)`;
    console.log(`[WS-DIAG] sdk-abort no-op: ${reason}`);
    return { aborted: false, reason: 'stale_target', sessionId: null, staleTarget: true };
  }
  const { resolvedId, session } = target;

  // qa r2 #1: a launch that has not registered yet (the caller already authorized the stop).
  const launch = !session && sessionId ? launchReservations.cancel(sessionId) : null;
  if (launch) {
    console.log(`[ADR-173] stopped launch on session ${sessionId} (aborted=${launch.aborted})`);
    return { aborted: true, reason: null, sessionId };
  }

  if (!session) {
    const reason = sessionId
      ? `no active claude session matched id=${sessionId} (already ended? no cross-session fallback)`
      : 'abort carried no sessionId and the connection has no active claude session';
    console.log(`[WS-DIAG] sdk-abort no-op: ${reason}`);
    return { aborted: false, reason, sessionId: null };
  }

  sessionId = resolvedId;

  try {
    console.log(`Aborting SDK session: ${sessionId}`);
    // [WS-DIAG] Abort path (point #2). Distinguishes an explicit user/abort-driven
    // teardown of the SDK query from the silent orphaning that happens on socket
    // close (where NO abort is issued and the run keeps streaming into a dead
    // socket). If a freeze occurs WITHOUT this line, the run was orphaned, not aborted.
    const wsDiagAbortRaw = session?.writer?.ws ? session.writer.ws.readyState : 'no-raw-ws';
    console.log(
      `[WS-DIAG] sdk-abort session=${sessionId} status=${session?.status ?? 'unknown'} `
      + `writerRawReadyState=${wsDiagAbortRaw}`
    );

    // B-40a: cancel any tool approval that is waiting for user interaction
    // so the approval promise resolves immediately instead of blocking for
    // TOOL_APPROVAL_TIMEOUT_MS after the session is already aborted.
    cancelPendingApprovalsForSession(sessionId);

    // Call interrupt() on the query instance
    if (!session.instance || typeof session.instance.interrupt !== 'function') {
      const reason = `session ${sessionId} has no interruptable SDK instance`;
      console.error(`[WS-DIAG] sdk-abort failed: ${reason}`);
      return { aborted: false, reason, sessionId };
    }
    // B-1136: bounded. An unanswered interrupt used to hang this await forever,
    // leaving the run active and every later STOP press a no-op.
    // B-1399 review: marked before awaiting, so a CLI that exits non-zero while the
    // interrupt is in flight still reads as this stop, never as spawn_failed.
    session.instance.__nassajStopRequested = true;
    const interrupted = await interruptWithin(session.instance, interruptTimeoutMs());
    if (!interrupted && typeof session.forceStop !== 'function') {
      const reason = `session ${sessionId} did not answer interrupt() and has no force-stop handle`;
      console.error(`[WS-DIAG] sdk-abort failed: ${reason}`);
      return { aborted: false, reason, sessionId };
    }
    session.instance.__nassajAborted = true;
    if (!interrupted) {
      console.log(`[WS-DIAG] sdk-abort fallback reason=interrupt-timeout session=${sessionId} action=kill-cli`);
      session.forceStop();
    }

    // B-117: close this run's streaming-input prompt now. interrupt() ends the
    // turn, but with input still open the CLI would wait for more instead of
    // exiting, so the run would sit out the input-close grace before the loop
    // (and the user's stop) actually finished. No-op for runs registered without
    // a handle.
    try {
      session.releaseInput?.();
    } catch {
      // Releasing input must never turn a successful abort into a failure.
    }

    // Update session status
    session.status = 'aborted';

    // Clean up temporary image files
    await cleanupTempFiles(session.tempImagePaths, session.tempDir);

    // Clean up session
    removeSession(sessionId);

    return { aborted: true, reason: interrupted ? 'interrupted' : 'force-stopped', sessionId };
  } catch (error) {
    const detail = error?.message || String(error);
    console.error(`[WS-DIAG] sdk-abort interrupt() threw for session ${sessionId}:`, error);
    return { aborted: false, reason: `interrupt() failed: ${detail}`, sessionId };
  }
}

/**
 * Checks if an SDK session is currently active.
 *
 * ج1 (2026-07-26): the body used to be `session && session.status === 'active'`,
 * which returns the *session object's* falsy value — `undefined` — whenever the
 * id is unknown, instead of `false`. Every truthiness consumer was unaffected,
 * but the one consumer that SERIALIZES the result (the `session-status` frame in
 * chat-websocket.service.ts) shipped `isProcessing: undefined`, and
 * `JSON.stringify` DROPS an undefined value: the client received a frame with no
 * `isProcessing` key at all — "field absent", not `false` (measured on a live
 * log: 415 undefined vs 202 true). Wrapping in `Boolean(...)` makes the declared
 * `@returns {boolean}` true for every branch. No truthiness consumer changes
 * behaviour (`!undefined === !false`).
 *
 * DEFINITION (unchanged, deliberately): "active" is `status === 'active'` and
 * nothing else. A DETACHED session (`session.detached`) is still active here —
 * see getDrainBlockingClaudeSessions below for why the drain, and ONLY the
 * drain, subtracts detached ghosts from its own count.
 *
 * @param {string} sessionId - Session identifier
 * @returns {boolean} True if session is active
 */
function isClaudeSDKSessionActive(sessionId) {
  const session = getSession(sessionId);
  return Boolean(session && session.status === 'active');
}

/**
 * Gets all active SDK session IDs
 * @returns {Array<string>} Array of active session IDs
 */
function getActiveClaudeSDKSessions() {
  return getAllSessions();
}

/**
 * ADR-042 (B-80c): the claude sessions the DRAIN must still wait for — active
 * sessions that are NOT detached. A detached ghost (lost every listener past the
 * grace period) keeps running in the background and writes complete jsonl, so it
 * must not hold `pm2 restart` hostage until kill_timeout. Consumed EXCLUSIVELY
 * by the drain count in index.js (behind the CLAUDE_GHOST_DETACH flag).
 *
 * `getActiveClaudeSDKSessions()` stays unchanged — a detached session is still
 * "active" for display (UI / get-active-sessions / WS-DIAG); it is just no
 * longer "drain-blocking". Clean split between the two concepts.
 * @returns {Array<string>} Active, non-detached session IDs.
 */
function getDrainBlockingClaudeSessions() {
  const out = [];
  for (const [sid, session] of activeSessions) {
    if (!session.detached) out.push(sid);
  }
  return out;
}

/**
 * B-40a: Cancel all pending tool-approval callbacks for a session and signal
 * each one as cancelled. Called on abort and on session error so dangling
 * approval promises are resolved instead of waiting for TOOL_APPROVAL_TIMEOUT_MS.
 *
 * @param {string} sessionId - The session ID whose approvals should be cancelled
 */
function cancelPendingApprovalsForSession(sessionId) {
  for (const [requestId, resolver] of pendingToolApprovals.entries()) {
    if (resolver._sessionId === sessionId) {
      // Resolve with a cancelled decision so the permission_request flow
      // returns a deny rather than blocking until the timeout fires.
      resolver({ allow: false, cancelled: true });
      // Note: resolver itself removes itself from pendingToolApprovals via the
      // cleanup() registered in waitForToolApproval, so no manual delete here.
    }
  }
}

/**
 * Cancel EVERY pending tool approval, whatever session it belongs to.
 *
 * Called at the first instant of drain, before the websocket clients are closed.
 * Without it, a restart orphans any approval still waiting on a socket that is
 * about to be shut: the request simply dies on the wire and the CLI reports it as
 * "The user doesn't want to proceed with this tool use" — a rejection the user
 * never made, arriving with no explanation, in the middle of their work.
 * Measured 2026-07-27: those refusals land in the same SECOND as
 * `[DRAIN] SIGINT: listener closed` (01:12:24 ⇒ refusal at 01:12).
 *
 * Resolving them here routes each one through the honest `decision.cancelled`
 * branch instead — "cancelled by the runtime (not by the user) … can be retried"
 * — and logs a [B117-DENY] line, so the next occurrence is diagnosable rather
 * than invisible. It cannot help a request whose stdio the exiting process has
 * already torn down; it closes the window nassaj itself owns.
 *
 * @returns {number} how many approvals were cancelled
 */
function cancelAllPendingApprovals() {
  let cancelled = 0;
  for (const [, resolver] of pendingToolApprovals.entries()) {
    try {
      resolver({ allow: false, cancelled: true });
      cancelled += 1;
    } catch { /* one bad resolver must never stop the drain */ }
  }
  return cancelled;
}

/**
 * Get pending tool approvals for a specific session.
 * @param {string} sessionId - The session ID
 * @returns {Array} Array of pending permission request objects
 */
function getPendingApprovalsForSession(sessionId) {
  const pending = [];
  for (const [requestId, resolver] of pendingToolApprovals.entries()) {
    if (resolver._sessionId !== sessionId) continue;
    pending.push({
      requestId,
      toolName: resolver._toolName || 'UnknownTool',
      // ADR-210: lets the listing keep input raw only for the run owner; stripped before sending.
      ownerUserId: resolver._ownerUserId ?? null,
      // ADR-173 P5: only the starter may answer it (the UI shows it read-only to others).
      externalIdentity: isExternalIdentityTool(resolver._toolName),
      input: resolver._input,
      context: resolver._context,
      sessionId,
      receivedAt: resolver._receivedAt || new Date(),
    });
  }
  return pending;
}

/**
 * Reconnect a session's WebSocketWriter to a new raw WebSocket.
 * Called when client reconnects (e.g. page refresh) while SDK is still running.
 * @param {string} sessionId - The session ID
 * @param {Object} newRawWs - The new raw WebSocket connection
 * @returns {boolean} True if writer was successfully reconnected
 */
function reconnectSessionWriter(sessionId, newRawWs) {
  // Block swap during the grace window after session end — prevents race
  // between removeSession() and the next addSession() for the same sessionId.
  if (recentlyEndedSessions.has(sessionId)) {
    console.log(`[RECONNECT] Skipped writer swap for ${sessionId} — in grace period`);
    // [WS-DIAG] (point #4) Re-bind refused because the session just ended (grace
    // window). The new socket will not receive the stream; expected for completed runs.
    console.log(`[WS-DIAG] writer-swap-skipped session=${sessionId} reason=grace-period`);
    return false;
  }
  const session = getSession(sessionId);
  if (!session?.writer?.updateWebSocket) {
    // [WS-DIAG] (point #4) No writer to swap (session unknown or no writer). A
    // reconnecting socket finds nothing to re-bind — stream cannot be resumed here.
    console.log(
      `[WS-DIAG] writer-swap-skipped session=${sessionId} `
      + `reason=no-writer hasSession=${Boolean(session)}`
    );
    return false;
  }
  // B-1666 (ADR-210 amendment): only the run owner's own socket may adopt the
  // writer. The writer is shared by every run of the owner's socket and the
  // primary socket receives owner-only frames, so another member's socket must
  // not take it over; that member keeps the masked stream through its mirror.
  // Fails closed when either side carries no user id.
  if (!isSameUser(newRawWs?.userId, session.writer.userId)) {
    console.log(`[WS-DIAG] writer-swap-skipped session=${sessionId} reason=different-user`);
    return false;
  }
  session.writer.updateWebSocket(newRawWs);
  console.log(`[RECONNECT] Writer swapped for session ${sessionId}`);
  // [WS-DIAG] (point #4) Writer successfully re-bound to the new socket. This only
  // happens when the run is IDLE (isActive===false at the caller); an ACTIVE run is
  // vetoed by the `if(!isActive)` guard in chat-websocket.service and never reaches here.
  console.log(`[WS-DIAG] writer-swap-applied session=${sessionId}`);
  return true;
}

/**
 * Returns true when the primary WebSocket of a session's writer is still OPEN.
 *
 * Used by the check-session-status handler to distinguish:
 *   - isActive=true + primarySocketAlive=true  → live run, live socket → NO swap
 *     (swapping mid-run risks SDK tool_use desync as before)
 *   - isActive=true + primarySocketAlive=false → live run, dead socket (orphaned
 *     writer) → SAFE to reclaim: the SDK is already dropping payloads into a
 *     closed socket; giving it the reconnecting socket lets the remainder of the
 *     stream reach the client without any additional desync risk.
 *
 * The orphaned-writer reclaim (T-932 شق ب) is part of the same freeze/replay
 * machinery gated by SESSION_REGISTRY_claude. When that flag is OFF we must not
 * report a dead socket: doing so would let the caller swap the writer of an
 * ACTIVE run, violating the ADR-041 flag-off no-op contract (no replay, no
 * sequence, NO swap). So report the socket as alive while the flag is off — the
 * caller's `!isActive || !primarySocketAlive` then collapses to the legacy
 * `!isActive` veto. When the flag is ON, report the real socket state so the
 * reclaim engages for a genuinely orphaned writer.
 *
 * @param {string} sessionId
 * @returns {boolean}
 */
function isSessionPrimarySocketAlive(sessionId) {
  if (!claudeSessionRegistry.enabled) return true;
  const session = getSession(sessionId);
  return session?.writer?.isPrimarySocketAlive() ?? false;
}

/**
 * ADR-041 (B-80): read-only differential replay for a reconnecting socket on a
 * claude session. Re-emits ONLY the buffered payloads with `seq > lastSeq` to
 * `send`, oldest-first. Performs NO writer swap and NO abort of the running SDK
 * query — it strictly reads the per-session RingBuffer (the active writer of the
 * live session is left untouched, honouring the ADR-021 `if(!isActive)` no-swap
 * veto). Returns the highest seq replayed, or the supplied `lastSeq` when nothing
 * newer exists / the flag is off / the session is unknown. Mirrors
 * attachAntigravitySession in agy-cli.js exactly.
 *
 * @param {string} sessionId - The session ID whose buffer to replay.
 * @param {number} lastSeq - The highest seq the client already received.
 * @param {(payload: unknown) => void} send - Sink for each replayed payload.
 * @returns {number} Highest seq replayed (or lastSeq when nothing newer).
 */
function attachClaudeSDKSession(sessionId, lastSeq, send) {
  const result = claudeSessionRegistry.attach(sessionId, lastSeq, send);
  return result === null ? (Number.isFinite(lastSeq) ? lastSeq : 0) : result;
}

// Export public API
export {
  createClaudeAgentSidecarPoller,
  declaredBackgroundTimeoutMs,
  queryClaudeSDK,
  abortClaudeSDKSession,
  authorizeClaudeTurnStop,
  isClaudeSDKSessionActive,
  findClaudePeerSteerTarget,
  getActiveClaudeSDKSessions,
  resolveToolApproval,
  getPendingApprovalsForSession,
  cancelPendingApprovalsForSession,
  cancelAllPendingApprovals,
  // B-SEC-APPROVAL-OWNERSHIP: the pure authorization core (unit-tested directly)
  // and the REAL pending-approval registrar, exported as a test seam so the
  // ownership tests drive production code instead of re-implementing the map
  // (same discipline as the addSession/sweepGhostSessions ghost-detach seam).
  authorizeApprovalDecision,
  waitForToolApproval,
  // Test seam: the listener-loss watcher and its reconnect grace window.
  watchApprovalListenerLoss,
  markPeerDeliverySessionForTests,
  reconnectSessionWriter,
  isSessionPrimarySocketAlive,
  attachClaudeSDKSession,
  claudeSessionRegistry,
  resolveContextWindow,
  getClaudeBuiltInCommands,
  // T-881: read-only /btw side query (resume + forkSession, never registered).
  spawnClaudeSideQuery,
  mapCliOptionsToSDK,
  applySettingsPermissionMode,
  buildValidClaudeModelValues,
  // Lazy model-discovery (B-MODEL-DISCOVERY): pure detector for the
  // model_not_found/404 signal. Exported for unit testing only.
  isUnreleasedModelFailure,
  resolveEffortLevel,
  maybeApplyUltracodeKeywords,
  // ADR-042 (B-80c) ghost-detach.
  getDrainBlockingClaudeSessions,
  ghostDetachEnabled,
  // B-1699: a drain releases runs held only for a scheduled wake-up; the restart
  // scan exempts their CLI pids; the test seam resets the process-wide drain flag.
  releaseScheduledWakeupHoldsForDrain,
  getScheduledWakeupHoldPids,
  resetScheduledWakeupDrainForTests,
  startBackgroundHoldProofForDrain,
  setDrainHoldProofPortsForTests,
  resetDrainHoldProofForTests,
  // ADR-219 (qa م-5): native holds end when the node gains a second member.
  releaseNativeHoldsOnRelayTransition,
  // Test seam for the ghost sweep (ADR-042 test plan). addSession/removeSession
  // are the real production paths — using them keeps the unit tests faithful.
  sweepGhostSessions,
  addSession,
  removeSession,
  getSession,
  // B-1401 review: test seam for the post-complete workflow settle signal.
  announceUnresolvedWorkflows,
  settleAnnouncedWorkflows,
  // Pure helpers — exported for unit testing only (no side effects, no I/O).
  handleFiles,
  resultAnswersTurn
};
