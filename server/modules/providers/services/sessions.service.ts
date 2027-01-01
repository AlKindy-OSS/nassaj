import path from 'node:path';

import {
  hashMessageAuthorContent,
  findOwningProject,
  type DeletionContext,
  getConnection,
  isProjectMembershipEnforced,
  messageAuthorsDb,
  messageCoordinationDb,
  participantsDb,
  projectsDb,
  responseTurnMetricsDb,
  revokeSharesBySession,
  sessionsDb,
  type MessageAuthorRow,
  type MessageCoordinationRow,
  type SteerIngressRow,
} from '@/modules/database/index.js';
import { providerRegistry } from '@/modules/providers/provider.registry.js';
import {
  historyRevision,
  isLightHistoryEnabled,
  LIGHT_HISTORY_SCHEMA,
  loadStableHistorySnapshot,
  openUnleasedTranscript,
  projectLightHistory,
  type HistoryPayloadMode,
  type HistoryResponse,
} from '@/modules/providers/services/session-history-light.service.js';
import { applySubagentLiveness } from '@/shared/subagent-liveness.js';
import type {
  FetchHistoryOptions,
  FetchHistoryResult,
  LLMProvider,
  NormalizedMessage,
} from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';
// eslint-disable-next-line boundaries/no-unknown -- ADR-210: display masking is a leaf service shared by every viewer egress.
import { displayHistoryRevision, isDisplayMaskingEnabled, maskMessagesForSession, restoreMaskedLabel } from '@/services/display-secret-mask.js';
// eslint-disable-next-line boundaries/no-unknown -- B-1668: the one display-title pipeline shared by every viewer egress.
import { displaySessionTitle, titleTextBeforeMask } from '@/services/session-title-text.js';

import { projectVendorHistoryReceipts } from '../shared/vendor/vendor-receipt-identity.js';
import { isTranscriptHandle, openSessionTranscript } from '../shared/session-transcript.js';
import { isRetryableRefusal, removeSessionTranscript } from '../shared/session-transcript-removal.js';
import { RetentionSkipError, retentionStoreClassOf, type FileTimes } from '../shared/retention-policy.js';
import { listClaudeConfigDirsReadOnly } from '../list/claude/claude-home.js';
import { removeClaudeResumeBridgeLinks } from '../list/claude/claude-resume-bridge.js';
import { applyClaudeSteerInjections, projectClaudeHistoryReceipts } from '../list/claude/claude-receipt-identity.js';
// eslint-disable-next-line boundaries/dependencies -- ADR-219: the peer history-marker leaf (relay repository only).
import { projectPeerDeliveryMarkers } from '../../peer-relay/peer-history.js';
import { recoverCodexTranscriptPath } from '../list/codex/codex-transcript-recovery.js';
import { bindRestoredCodexReceipt, projectCodexHistoryIdentities, copyCodexHistoryIdentities } from '../list/codex/codex-receipt-identity.js';
import { applyCodexSteerInjections } from '../list/codex/codex-steer-history.js';
import { withCoordinationDirective } from '../../../../shared/coordinationDirectives.js';
import { runtimeInstructionsPrefix, stripRuntimeInstructionsPrefix } from '../../../../shared/documentSharingInstructions.js';
import { SUBAGENT_SESSION_TIMEOUT_MS } from '../../../../shared/subagent-states.js';
import { PROVIDER_REMOVED_CODE, isHiddenHistoryProvider } from '../../../../shared/retiredProviders.js';

import { HISTORY_LIMITS, HistoryReadLease, HistoryBudgetError, historyAdmission } from './history-budget.service.js';
import { HistoryHttpSink } from './history-response.service.js';
import { canPermanentlyDeleteSession, isSessionAccessibleByUser, type SessionAccessMode } from './session-access.js';
import { probeSessionLiveness } from './session-activity.service.js';
import { removeOpenCodeSession } from './opencode-session-delete.js';
import {
  assertHardDeleteReady, assertSessionDeleteConfirmed, assertSessionsIdle, assertStillDeletable, assertTranscriptRemoval,
  assertTranscriptRemovalSupported,
  mapDeleteTransactionError, type DeleteConfirmation,
} from './session-hard-delete.service.js';

export { canPermanentlyDeleteSession, isSessionAccessibleByUser, type SessionAccessMode };

type ArchivedSessionListItem = {
  sessionId: string;
  provider: LLMProvider;
  projectId: string | null;
  projectPath: string | null;
  projectDisplayName: string;
  sessionTitle: string;
  createdAt: string | null;
  updatedAt: string | null;
  lastActivity: string | null;
  isProjectArchived: boolean;
};


/**
 * Resolves a session row and authorizes the caller in one step, or throws.
 *
 * A refusal is surfaced with the SAME 404 contract as a missing session — never
 * a distinguishable 403 — so another user's session existence is never disclosed
 * through sessionId enumeration (the B-105/B-PRIV non-disclosure guarantee).
 *
 * Exported so route modules that must authorize a session WITHOUT loading its
 * content (participants, agents, active-model pinning) share this one gate
 * instead of re-deriving it.
 */
/** ADR-219: maps transcript proof rows to server `peerDeliveryId` markers and strips the internal ref. */
function projectPeerHistory(result: FetchHistoryResult, sessionId: string): FetchHistoryResult {
  return { ...result, messages: projectPeerDeliveryMarkers(result.messages, sessionId) };
}

export function assertSessionAccessible(
  sessionId: string,
  requesterUserId: number | null,
  mode: SessionAccessMode,
): NonNullable<ReturnType<typeof sessionsDb.getSessionById>> {
  const session = sessionsDb.getSessionById(sessionId);
  if (!session || !isSessionAccessibleByUser(sessionId, session.project_path, requesterUserId, mode)) {
    throw new AppError(`Session "${sessionId}" was not found.`, {
      code: 'SESSION_NOT_FOUND',
      statusCode: 404,
    });
  }

  return session;
}

/**
 * Gate for permanently deleting a session (B-1647).
 *
 * A caller who cannot even READ the session gets the usual non-disclosing 404.
 * A caller who can read it but lacks the permanent-delete mandate (creator,
 * project owner, or platform owner/admin — see canPermanentlyDeleteSession)
 * gets 403 `session_delete_forbidden`: existence is already known to them, and
 * the UI needs a reason it can explain. Archive is unaffected by this gate.
 */
export function assertSessionPermanentlyDeletable(
  sessionId: string,
  requesterUserId: number | null,
): NonNullable<ReturnType<typeof sessionsDb.getSessionById>> {
  const session = assertSessionAccessible(sessionId, requesterUserId, 'read');
  if (!canPermanentlyDeleteSession(sessionId, session.project_path, requesterUserId)) {
    throw new AppError('Only the conversation creator, the project owner, or an admin can delete it permanently.', {
      code: 'session_delete_forbidden',
      statusCode: 403,
    });
  }
  return session;
}

/** Bounded source lookup with the existing read/restamp predicate and non-disclosing denial. */
export function assertHistorySourceAccessible(sessionId: string, requesterUserId: number | null, mode: SessionAccessMode) {
  const session = sessionsDb.getHistorySource(sessionId);
  if (!session || !isSessionAccessibleByUser(sessionId, session.project_path, requesterUserId, mode)) {
    throw new HistoryBudgetError('SESSION_NOT_FOUND');
  }
  if (session.sourceOversized) throw new HistoryBudgetError('HISTORY_BUDGET_EXCEEDED');
  return session;
}

/**
 * Whether the server ever recorded this message id (B-2278). `absent` is definite: every turn
 * claims its id in this ledger before it starts, so the same frame may be sent again; if both
 * copies arrive, the second claim is refused while the first one runs or has ended (only a
 * `not_started` row can be claimed again). Any existing row, whoever owns it, answers
 * `recorded`, which never permits a resend.
 */
export function readMessageLedger(userId: number | null, clientMsgId: string) {
  if (userId === null) throw new AppError('Authentication required.', { code: 'UNAUTHORIZED', statusCode: 401 });
  return { clientMsgId, status: messageCoordinationDb.isRecorded(clientMsgId) ? 'recorded' as const : 'absent' as const };
}

/** Resolves delivery evidence without inferring completion or matching prompt text. */
export function readMessageDelivery(
  sessionId: string, userId: number | null, clientMsgId: string, provider: string,
) {
  if (userId === null) throw new AppError('Authentication required.', { code: 'UNAUTHORIZED', statusCode: 401 });
  assertSessionAccessible(sessionId, userId, 'read');
  const identity = { clientMsgId, sessionId, provider };
  const row = messageCoordinationDb.readDelivery({ ...identity, userId });
  // A steer never gets a verdict: its delivery status decides, whatever its lifecycle says (B-2278).
  let accepted = row?.steerStatus
    ? row.steerStatus === 'queued' || row.steerStatus === 'delivered'
    : Boolean(row?.acceptedAt) || row?.lifecycleStatus === 'started';
  if (!accepted && row?.lifecycleStatus === 'terminal' && row.verdictJson) {
    try {
      const verdict = JSON.parse(row.verdictJson) as Record<string, unknown> | null;
      accepted = !!verdict && !Array.isArray(verdict) && verdict.kind === 'complete'
        && verdict.clientMsgId === clientMsgId && verdict.provider === provider
        && verdict.sessionId === sessionId
        && (verdict.actualSessionId === undefined || verdict.actualSessionId === sessionId)
        && (verdict.success === undefined || verdict.success === true)
        && (verdict.exitCode === undefined || verdict.exitCode === 0)
        && (verdict.notStarted === undefined || verdict.notStarted === false)
        && !verdict.code && !verdict.error && verdict.sameClientMsgIdRetryable !== true;
    } catch { /* Missing or corrupt evidence remains unknown. */ }
  }
  if (!accepted || !row) return { ...identity, status: 'unknown' as const };
  return { ...identity, status: 'accepted' as const, receipt: {
    ...identity, content: row.content, createdAt: row.createdAt, source: 'ingress_receipt' as const,
  } };
}

/** 409 for a transcript removal that may succeed on retry; the row is kept (B-1596). */
function transcriptRetryError(): AppError {
  return new AppError('The conversation file could not be removed safely right now. Please try again.', {
    code: 'TRANSCRIPT_REMOVAL_RETRY', statusCode: 409,
  });
}

/**
 * ADR-229: the classified answer for a conversation of a removed harness. It is
 * a failed read (`readFailed`, so the client never renders it as an empty
 * conversation) carrying `unavailableReason: provider_removed`; no transcript
 * content, and a fixed revision so nothing about the transcript is disclosed.
 */
function providerRemovedHistory(payloadMode: HistoryPayloadMode, limit: number | null, offset: number): HistoryResponse {
  return {
    messages: [], total: 0, hasMore: false, offset, limit, nextCursor: null,
    readFailed: true, unavailableReason: PROVIDER_REMOVED_CODE,
    historySchema: LIGHT_HISTORY_SCHEMA, payloadMode, revision: PROVIDER_REMOVED_CODE,
  };
}

/**
 * Archive rows need a stable project label even when the owning project is not
 * part of the active sidebar payload. This lightweight resolver keeps the
 * archive API self-contained while still matching the project's stored display
 * name when one exists.
 */
function resolveProjectDisplayName(
  projectPath: string | null,
  customProjectName: string | null | undefined,
): string {
  const trimmedCustomName = typeof customProjectName === 'string' ? customProjectName.trim() : '';
  if (trimmedCustomName.length > 0) {
    return trimmedCustomName;
  }

  if (!projectPath) {
    return 'Unknown Project';
  }

  return path.basename(projectPath) || projectPath;
}

/**
 * Stamps sender identity onto messages loaded from provider history
 * (B-MU-UX-FIX-MSG-AUTHOR + B-MU-UX-FIX-ASSISTANT-AUTHOR).
 *
 * The run path records one message_authors row per sent prompt (sidecar
 * attribution — the transcript itself is written by the provider CLI/SDK and
 * carries no identity). This pass walks the transcript in order and:
 *
 * 1. user messages — each kind:'text' role:'user' message is matched back to a
 *    recorded row by content hash; when the same text was recorded more than
 *    once (e.g. two users sent identical prompts) the row closest in time wins
 *    and is consumed so the next identical message maps to the next row. The
 *    matched author is stamped as `userId`.
 * 2. assistant messages — every assistant-authored message inherits the
 *    coordinator of the most recent preceding attributed user prompt as
 *    `coordinatorId`. A run's assistant output always follows the prompt that
 *    spawned it in transcript order, so the running "current coordinator"
 *    correctly attributes the reply without a second sidecar table.
 *
 * Messages with no resolvable author (recorded before attribution existed,
 * provider-rewritten prompts, or assistant output before the first attributed
 * prompt) keep no userId/coordinatorId — clients fall back to the session owner.
 *
 * Mutates `messages` in place; never throws (attribution is best-effort and
 * must not break history loading).
 */
function stampMessageAuthors(sessionId: string, messages: NormalizedMessage[], lease?: HistoryReadLease): void {
  let authorRows: MessageAuthorRow[];
  try {
    authorRows = messageAuthorsDb.listBySession(sessionId, lease);
  } catch (error) {
    if (error instanceof HistoryBudgetError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    console.error('Failed to load message authors for history stamping', { sessionId, error: message });
    return;
  }
  if (authorRows.length === 0) {
    return;
  }
  applyMessageAuthorAttribution(messages, authorRows);
}

/**
 * Fail-closed variant of stampMessageAuthors for public share snapshots
 * (ADR-196). The best-effort stamper swallows an author-table failure, which
 * would make every human row look unattributed; a share must instead refuse.
 * Mutates `messages` in place, so pass detached copies.
 *
 * @throws AppError 409 AUTHOR_UNVERIFIABLE when the author rows cannot be read.
 */
export function stampMessageAuthorsStrict(sessionId: string, messages: NormalizedMessage[]): void {
  let authorRows: MessageAuthorRow[];
  try {
    authorRows = messageAuthorsDb.listBySession(sessionId);
  } catch {
    throw new AppError('Message authorship could not be verified.', {
      code: 'AUTHOR_UNVERIFIABLE',
      statusCode: 409,
    });
  }
  if (authorRows.length > 0) applyMessageAuthorAttribution(messages, authorRows);
}

let runtimePrefixChargeCache: number | undefined;

/**
 * Length charged per row for the outbound runtime prefix the transcript may carry:
 * the FULL prefix (sharing + public-page + quick-reply blocks), not the sharing block
 * alone (T-2027). Built with a full place so the public-page block takes its longest
 * form; paths are budgeted at 256 chars each (real hosts are far shorter) and the
 * origin at 64, keeping the per-row charge close to the bytes actually retained.
 * Built on first use, never at module load (the memory-c0 harness evaluates this
 * module with its imports stripped).
 */
function runtimePrefixChargeChars(): number {
  runtimePrefixChargeCache ??= runtimeInstructionsPrefix(
    {
      publisherPath: `/${'p'.repeat(255)}`,
      contentRoot: `/${'r'.repeat(255)}`,
      origin: `https://${'o'.repeat(56)}`,
    },
    // T-2179: plus the longest design-skill block a host can emit.
    { quickReplies: true, designSkillDir: `/${'d'.repeat(255)}` },
  ).length;
  return runtimePrefixChargeCache;
}

/** Re-attaches immutable turn policy without modifying provider transcripts. */
export function applyMessageCoordination(
  messages: NormalizedMessage[],
  rows: MessageCoordinationRow[],
  lease?: HistoryReadLease,
): void {
  const prepared = new Map<MessageCoordinationRow, string[]>();
  if (lease) for (const row of rows) {
    // ADR-249: a row with excerpts also retains its delivered text (its variants are built from it).
    const bytes = 4 * (row.canonicalContent.length + 2 * (row.deliveredContent?.length ?? 0))
      + 2 * runtimePrefixChargeChars();
    lease.charge('retainedBytes', 4096 + bytes);
    lease.charge('copyBytes', 2048 + bytes, lease.limits.jobBytes);
    prepared.set(row, coordinationTranscriptVariants(row));
  }
  const remaining = [...rows];
  for (const message of messages) {
    if (message.kind !== 'text' || message.role !== 'user' || message.originKind) continue;
    const actual = message.content ?? '';
    const matchingIndices: number[] = [];
    remaining.forEach((candidate, index) => {
      if (candidate.provider !== message.provider) return false;
      if (message.userId != null && message.userId !== candidate.userId) return false;
      // T-1804: تُقصّ بادئةُ التعليمات بنيويّاً (بوسميها المُرسَيين في الصدر)
      // ثمّ يُطابَق المتبقّي **مطابقةً تامّة**. المطابقةُ على النصّ الكامل لم تعد
      // تصلح: كتلةُ النشر تحمل مسارَ ناشرٍ يختلف بين الأجهزة وبين تثبيتين على
      // الجهاز الواحد، فرسالةٌ مخزّنةٌ قد تحمل مساراً لم يعد قائماً. ولا نصَّ
      // مستخدمٍ يُحذف: المقصوصُ وسمان حرفيّان، والباقي يُقارن حرفاً بحرف.
      const body = stripRuntimeInstructionsPrefix(actual);
      if (
        actual === (candidate.deliveredContent || candidate.canonicalContent)
        || (prepared.get(candidate) ?? coordinationTranscriptVariants(candidate)).includes(body)
      ) matchingIndices.push(index);
    });
    if (matchingIndices.length === 0) continue;
    const messageTime = Date.parse(message.timestamp);
    const bestIndex = matchingIndices.reduce((best, index) => {
      if (!Number.isFinite(messageTime)) return best;
      const bestTime = Date.parse(remaining[best].createdAt);
      const candidateTime = Date.parse(remaining[index].createdAt);
      const bestDelta = Number.isFinite(bestTime) ? Math.abs(bestTime - messageTime) : Number.POSITIVE_INFINITY;
      const candidateDelta = Number.isFinite(candidateTime)
        ? Math.abs(candidateTime - messageTime)
        : Number.POSITIVE_INFINITY;
      return candidateDelta < bestDelta ? index : best;
    }, matchingIndices[0]);
    const candidate = remaining.splice(bestIndex, 1)[0];
    message.userId ??= candidate.userId;
    message.coordinationLevel = candidate.coordinationLevel;
    // Exact equality against the stored canonical message, never pattern stripping.
    if (message.content !== candidate.canonicalContent) {
      if (candidate.deliveredContent) bindRestoredCodexReceipt(message, candidate);
      message.content = candidate.canonicalContent;
    }
    // ADR-249 §11: only an ingress-proven row carries its excerpt cards.
    if (candidate.deliveredContent && candidate.excerptRefs?.length) {
      message.excerptRefs = candidate.excerptRefs.map(ref => ({ ...ref }));
    }
  }
}

/**
 * الأشكالُ المتوقَّعة **بعد** قصّ بادئة التعليمات: نصُّ المستخدم بتوجيه التنسيق
 * أو بدونه. ما قبل T-1804 وما بعده يؤولان إلى الشكل نفسه هنا، فالسجلّ القديم
 * يعمل بلا قائمةِ أشكالٍ تاريخيّةٍ تُصان يدويّاً.
 */
function coordinationTranscriptVariants(row: MessageCoordinationRow): string[] {
  // ADR-249 §8: the transcript holds the delivered text (wrappers + typed) when excerpts were attached.
  return [withCoordinationDirective(row.deliveredContent || row.canonicalContent, row.coordinationLevel)];
}

/** B-2038: each steerable harness proves its own steer rows (Claude by native uuid, Codex by payload hash). */
const STEER_HISTORY_MATCHERS: Readonly<Record<string, (messages: NormalizedMessage[], rows: ReturnType<typeof messageCoordinationDb.listSteerBySession>) => NormalizedMessage[]>> = Object.freeze({
  claude: applyClaudeSteerInjections,
  codex: applyCodexSteerInjections,
});

/**
 * Load one set of steer rows for both delivery matching and private recovery.
 * A read budget violation must propagate even when enrichment is optional.
 */
function readSteerRows(provider: LLMProvider, sessionId: string, lease?: HistoryReadLease): SteerIngressRow[] {
  if (!Object.hasOwn(STEER_HISTORY_MATCHERS, provider)) return [];
  try {
    return messageCoordinationDb.listSteerBySession(sessionId, lease).filter(row => row.provider === provider);
  } catch (error) {
    if (error instanceof HistoryBudgetError) throw error;
    console.error('Failed to load steer injections for history stamping', { sessionId });
    return [];
  }
}

/** Author attribution precedes injection matching so a steer never becomes the reply's coordinator. */
function stampHistoryMessages(provider: LLMProvider, sessionId: string, messages: NormalizedMessage[],
  rows: SteerIngressRow[], lease?: HistoryReadLease) {
  stampMessageAuthors(sessionId, messages, lease);
  stampMessageCoordination(sessionId, messages, lease);
  return Object.hasOwn(STEER_HISTORY_MATCHERS, provider) ? STEER_HISTORY_MATCHERS[provider](messages, rows) : messages;
}

/**
 * B-2321: a reply can end before the harness reads a person's message. The ordinary
 * matchers must see the whole transcript before deciding what is missing, even if
 * the native proof lives on another page. Never add a fallback to a shared read.
 */
function ownSteerRecovery(provider: LLMProvider, sessionId: string, viewer: number | null,
  rows: SteerIngressRow[], lease?: HistoryReadLease) {
  const own = rows.filter(row => row.userId === viewer && Number.isFinite(Date.parse(row.createdAt))
    && (row.deliveryStatus === 'rejected' || row.deliveryStatus === 'unconfirmed'));
  if (!own.length) return;
  const privateRevision = historyRevision(JSON.stringify([viewer, own.map(row => [row.clientMsgId, row.deliveryStatus])]));
  const recoverSteers = (messages: NormalizedMessage[]) => {
    // The matcher sees all rows before paging. Charge once, including the maximum possible insertions.
    lease?.chargeNormalizedRows(messages.length + own.length);
    const stamped = stampHistoryMessages(provider, sessionId, messages, rows, lease);
    const matched = new Set(stamped.map(message => message.steerClientMsgId));
    const missing = own.filter(row => !matched.has(row.clientMsgId))
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    if (!missing.length) return stamped;
    const merged: NormalizedMessage[] = [];
    let index = 0;
    const insertUntil = (time: number) => {
      while (index < missing.length && Date.parse(missing[index].createdAt) < time) {
        const row = missing[index++];
        merged.push({ id: 'steer-recovery-' + row.clientMsgId, provider, sessionId, kind: 'text', role: 'user',
          timestamp: row.createdAt, queuedAt: row.createdAt, userId: row.userId, content: row.text,
          injected: true, steerClientMsgId: row.clientMsgId, deliveryStatus: row.deliveryStatus,
          ...(row.images?.length ? { images: row.images } : {}), ...(row.files?.length ? { steerFiles: row.files } : {}) });
      }
    };
    for (const message of stamped) {
      insertUntil(Date.parse(message.timestamp));
      merged.push(message);
    }
    insertUntil(Infinity);
    return merged;
  };
  return { privateRevision, recoverSteers };
}

function stampMessageCoordination(sessionId: string, messages: NormalizedMessage[], lease?: HistoryReadLease): void {
  try {
    applyMessageCoordination(messages, messageCoordinationDb.listBySession(sessionId, lease), lease);
  } catch (error) {
    if (error instanceof HistoryBudgetError) throw error;
    console.error('Failed to load message coordination for history stamping', {
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Adds only durable, attested timing to assistant messages already selected by
 * the provider pagination.  This runs after the session read gate, and never
 * exposes the internal turn id or any metric for a message outside this page.
 */
export function applyResponseTurnMetrics(
  messages: NormalizedMessage[],
  rows: Array<{ assistantMessageId: string; startedAt: string; completedAt: string; durationMs: number }>,
): void {
  const byMessageId = new Map(rows.map((row) => [row.assistantMessageId, row]));
  const stamp = (message: NormalizedMessage, metric: {
    assistantMessageId: string; startedAt: string; completedAt: string; durationMs: number;
  }) => {
    message.responseTurnMetric = {
      durationMs: metric.durationMs,
      startedAt: metric.startedAt,
      completedAt: metric.completedAt,
    };
  };

  for (const message of messages) {
    const metric = byMessageId.get(message.id);
    if (metric) stamp(message, metric);
  }
}

/**
 * Agent-progress P0 (N3): settles delegations from the session's liveness at
 * response time, on this request's copy of the (possibly cached) snapshot, and
 * removes the server-internal owner-stop hint. Claude has no session timeout:
 * its CLI exits at the background idle cap first (N6).
 */
function overlaySubagentLiveness(sessionId: string, provider: LLMProvider, result: FetchHistoryResult): void {
  const ownerStoppedIds = result.subagentOwnerStops;
  delete result.subagentOwnerStops;
  const alive = probeSessionLiveness(sessionId, provider);
  // The probes see only runs this server spawned: a session run from an external
  // terminal reads "not alive" while its agent works. Without spawn evidence the
  // process state is unobserved, so only the session timeout may settle (C2).
  if (alive === false && !spawnedHere(sessionId)) {
    applySubagentLiveness(result.messages, { alive: true, timeoutMs: SUBAGENT_SESSION_TIMEOUT_MS });
    return;
  }
  applySubagentLiveness(result.messages, {
    alive,
    timeoutMs: provider === 'claude' ? null : SUBAGENT_SESSION_TIMEOUT_MS,
    ownerStoppedIds,
  });
}

function spawnedHere(sessionId: string): boolean {
  try {
    return participantsDb.hasAnySpawn(sessionId);
  } catch (error) {
    console.error('Failed to read session spawn evidence', {
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

function stampResponseTurnMetrics(sessionId: string, messages: NormalizedMessage[], lease?: HistoryReadLease): void {
  const assistantIds = messages
    .filter((message) => message.kind === 'text' && message.role === 'assistant')
    .map((message) => message.id);
  let rows;
  try {
    rows = responseTurnMetricsDb.listForMessages(sessionId, assistantIds, lease);
  } catch (error) {
    console.error('Failed to load response timing for history', {
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
    return;
  }
  applyResponseTurnMetrics(messages, rows);
}

/**
 * Pure transcript-walk that applies user/coordinator attribution given the
 * session's recorded author rows. Separated from the DB read so it can be unit
 * tested in isolation. Mutates `messages` in place. See stampMessageAuthors for
 * the full attribution contract.
 */
export function applyMessageAuthorAttribution(
  messages: NormalizedMessage[],
  authorRows: MessageAuthorRow[],
): void {
  const candidatesByHash = new Map<string, MessageAuthorRow[]>();
  for (const row of authorRows) {
    const list = candidatesByHash.get(row.contentHash);
    if (list) {
      list.push(row);
    } else {
      candidatesByHash.set(row.contentHash, [row]);
    }
  }

  // Coordinator carried forward in transcript order: assistant output is
  // attributed to whoever spawned the most recent attributed user prompt.
  let currentCoordinator: number | null = null;

  for (const message of messages) {
    if (message.kind === 'text' && message.role === 'user') {
      if (message.originKind) {
        // Machine-routed prompt (coordinator → subagent, peer, channel…):
        // never attribute it to a human — even if its text coincidentally
        // hash-matches a recorded human prompt — and never adopt it as the
        // running coordinator for subsequent assistant output.
        continue;
      }
      if (message.userId != null) {
        // Already attributed (live-stamped echo) — adopt it as the coordinator
        // for any assistant output that follows.
        currentCoordinator = message.userId;
        continue;
      }
      const content = typeof message.content === 'string' ? message.content : '';
      if (!content.trim()) {
        continue;
      }

      const candidates = candidatesByHash.get(hashMessageAuthorContent(content));
      if (!candidates || candidates.length === 0) {
        continue;
      }

      // Closest recorded timestamp wins when several rows share the hash.
      let bestIndex = 0;
      const messageTime = Date.parse(message.timestamp);
      if (candidates.length > 1 && Number.isFinite(messageTime)) {
        let bestDelta = Number.POSITIVE_INFINITY;
        for (let index = 0; index < candidates.length; index++) {
          const rowTime = Date.parse(candidates[index].createdAt);
          const delta = Number.isFinite(rowTime)
            ? Math.abs(rowTime - messageTime)
            : Number.POSITIVE_INFINITY;
          if (delta < bestDelta) {
            bestDelta = delta;
            bestIndex = index;
          }
        }
      }

      message.userId = candidates[bestIndex].userId;
      currentCoordinator = candidates[bestIndex].userId;
      // Consume the matched row (but always keep the last one) so repeated
      // identical texts map one-to-one while a lone row still covers transcript
      // echoes of the same prompt.
      if (candidates.length > 1) {
        candidates.splice(bestIndex, 1);
      }
      continue;
    }

    // Assistant-authored output: inherit the active coordinator. Only stamp when
    // known and not already present, so a future live-stamped coordinatorId
    // (should one ever reach this path) is never overwritten.
    if (message.role !== 'user' && currentCoordinator != null && message.coordinatorId == null) {
      message.coordinatorId = currentCoordinator;
    }
  }
}

/**
 * Application service for provider-backed session message operations.
 *
 * Callers pass a provider id and this service resolves the concrete provider
 * class, keeping normalization/history call sites decoupled from implementation
 * file layout.
 */
type HardDeleteOptions = {
  deletedFromDisk?: boolean;
  confirmation?: DeleteConfirmation;
  request?: { ipAddress?: string | null; userAgent?: string | null };
  assertCurrent?: (notStarted: boolean) => void;
  markEffectStarted?: () => void;
};
type DeletableSession = NonNullable<ReturnType<typeof sessionsDb.getSessionById>>;
type ExternalRemovalOptions = Pick<HardDeleteOptions, 'assertCurrent' | 'markEffectStarted'> & {
  /** ADR-259 F5: a policy delete never settles a file-class row whose transcript was not removed. */
  requireTranscriptRemoval?: boolean;
};
type ExternalRemoval = { removed: boolean; opencode: string | null };

/**
 * ADR-259 D3: a policy delete's re-check of the eligibility rules. Called with no argument
 * for the database rules, with the admitted transcript's times (null: unreadable) right
 * before its irreversible removal. Throws to leave the conversation.
 */
export type PolicyDeleteCheck = (file?: FileTimes | null) => void;

/**
 * ADR-241 D4 pre-flight, in order, before any irreversible effect: transcript kept
 * (400) -> readiness (503) -> typed confirmation (409) -> busy (409).
 */
function preflightHardDelete(session: DeletableSession, options: HardDeleteOptions): void {
  assertTranscriptRemoval(options.deletedFromDisk);
  assertHardDeleteReady();
  assertTranscriptRemovalSupported([session]);
  assertSessionDeleteConfirmed(session, options.confirmation ?? { kind: 'phrase', value: null });
  assertSessionsIdle([session.session_id]);
}

/** Records that an irreversible removal happened; accounting never interrupts settlement. */
function markRemoved(options: ExternalRemovalOptions): void {
  try {
    options.markEffectStarted?.();
  } catch {
    // Effect accounting must never interrupt the mandatory row settlement.
  }
}

/**
 * B-1596 file-first removal of the transcript and (D11) of the OpenCode session, then
 * the DB transaction (purge, tombstone, delete, audit). A security refusal keeps the
 * file and still settles the row (user deletes); a retryable one keeps the row (409).
 */
async function removeExternalArtifacts(
  session: DeletableSession, options: ExternalRemovalOptions, check?: PolicyDeleteCheck,
): Promise<ExternalRemoval> {
  let removed = false;
  if (session.jsonl_path) {
    options.assertCurrent?.(true);
    assertStillDeletable([session.session_id]);
    const removal = await removeSessionTranscript(session, 'session-delete', undefined, check);
    if (!removal.removed && isRetryableRefusal(removal.reason)) throw transcriptRetryError();
    if (!removal.removed && options.requireTranscriptRemoval) throw new RetentionSkipError('noStore');
    removed = removal.removed;
  }
  let opencode: string | null = null;
  if (session.provider === 'opencode') {
    options.assertCurrent?.(true);
    assertStillDeletable([session.session_id]);
    if (!removed) check?.();
    const outcome = await removeOpenCodeSession(session.session_id);
    opencode = `${outcome.state}:${outcome.children}`;
    removed = removed || outcome.state === 'deleted';
  }
  if (removed) markRemoved(options);
  return { removed, opencode };
}

/**
 * Deletes the row once the external removals settled: share revocation, then the one
 * delete point (purge, tombstone, audit) and the Claude bridge links. Once a removal
 * committed, deleting the row is mandatory bounded settlement of that same operation.
 */
function settleSessionRow(session: DeletableSession, external: ExternalRemoval, context: DeletionContext): void {
  const sessionId = session.session_id;
  revokeSharesBySession(getConnection(), sessionId, 'session_deleted');
  let deleted: boolean;
  try {
    deleted = sessionsDb.deleteSessionById(sessionId, {
      ...context,
      transcript: session.jsonl_path ? (external.removed ? 'removed' : 'kept_for_safety') : 'none',
      opencode: external.opencode ?? undefined,
    });
  } catch (error) {
    throw mapDeleteTransactionError(error);
  }
  if (!deleted) {
    throw new AppError(`Session "${sessionId}" was not found.`, { code: 'SESSION_NOT_FOUND', statusCode: 404 });
  }
  // ADR-173 (qa condition 6): drop shared writers' bridge links to this transcript.
  if (session.provider === 'claude') {
    removeClaudeResumeBridgeLinks({
      sessionId, recordedJsonlPath: session.jsonl_path, configDirs: listClaudeConfigDirsReadOnly(),
    });
  }
}

async function hardDeleteSession(session: DeletableSession, requesterUserId: number | null, options: HardDeleteOptions) {
  preflightHardDelete(session, options);
  const external = await removeExternalArtifacts(session, options);
  // A revocation here suppresses the HTTP result at the route boundary; it must
  // not leave a dangling DB row once a removal committed.
  if (!external.removed) options.assertCurrent?.(true);
  settleSessionRow(session, external, {
    reason: 'user_session', actorUserId: requesterUserId, projectId: null, request: options.request,
  });
  options.assertCurrent?.(false);
  return { sessionId: session.session_id, action: 'deleted' as const, deletedFromDisk: external.removed };
}

/** ADR-259 D3: a harness without a proven store removal, or a file row without a path, is never deleted. */
function assertPolicyStore(session: DeletableSession): void {
  const storeClass = retentionStoreClassOf(session.provider);
  if (storeClass === 'blocked') throw new RetentionSkipError('storeBlocked');
  if (storeClass === 'file' && !(session.jsonl_path ?? '').trim()) throw new RetentionSkipError('noStore');
}

/**
 * ADR-259 D3: the policy entry to the hard delete. No user mandate (the actor is the
 * system) and no typed phrase; the same readiness and idle pre-flight; `check` re-runs
 * D2 before the first irreversible effect (with the file's times for rule 6) and again
 * before the row delete when nothing was removed.
 */
async function policyDeleteSession(session: DeletableSession, check: PolicyDeleteCheck, retentionDays: number) {
  assertPolicyStore(session);
  assertHardDeleteReady();
  assertSessionsIdle([session.session_id]);
  check();
  const requireTranscriptRemoval = retentionStoreClassOf(session.provider) === 'file';
  const external = await removeExternalArtifacts(session, { requireTranscriptRemoval }, check);
  if (!external.removed) check();
  settleSessionRow(session, external, { reason: 'retention_policy', actorUserId: null, projectId: null, retentionDays });
  return { sessionId: session.session_id, provider: session.provider, deletedFromDisk: external.removed };
}

export const sessionsService = {
  /**
   * Lists provider ids that can load session history and normalize live messages.
   */
  listProviderIds(): LLMProvider[] {
    return providerRegistry.listProviders().map((provider) => provider.id);
  },

  /**
   * Normalizes one provider-native event into frontend session message events.
   */
  normalizeMessage(
    providerName: string,
    raw: unknown,
    sessionId: string | null,
  ): NormalizedMessage[] {
    return providerRegistry.resolveProvider(providerName).sessions.normalizeMessage(raw, sessionId);
  },

  /**
   * Fetches persisted history by session id.
   *
   * Provider and provider-specific lookup hints are resolved from the indexed
   * session metadata in the database.
   *
   * Ownership is enforced fail-closed (B-105): `requesterUserId` is the
   * authenticated caller resolved by the route from req.user. Unless that user
   * is an owner/participant of — or a recorded message author in — the session,
   * the read is refused. To avoid disclosing the existence of another user's
   * session (sessionId enumeration), an authorization failure is surfaced with
   * the SAME 404 contract as a missing session rather than a distinguishable
   * 403 — matching the existing B-PRIV pattern on the token-usage route.
   *
   * `requesterUserId` is required by the type, but `null` is accepted as the
   * explicit "no authenticated identity" value (anonymous / unresolved) and is
   * treated as having access to nothing — it never widens access.
   *
   * Access is granted when the caller is a participant / message author of the
   * session OR can see the project the session lives in (B-111): the storage is
   * physically shared, so a session listable in the sidebar because its project
   * is public or shared with the caller must also be readable. Project
   * visibility is resolved through the SAME predicate the list layer uses
   * (projectsDb.getVisibleProjectPaths → isProjectPathVisibleToUser), so the
   * content gate and the list gate cannot diverge. The earlier B-105 IDOR fix is
   * preserved: a session in a PRIVATE project the caller is not a member of
   * satisfies neither branch and still returns 404.
   */
  usesBoundedHistory(sessionId: string): boolean {
    // T-1632 / B-1025: the bounded reader (HISTORY_LIMITS tokens=20000,
    // sourceBytes=4MiB) rejects most real Claude sessions with 413, so it stays
    // opt-in until its limits are accepted; default routing is the full reader.
    if (process.env.NASSAJ_BOUNDED_HISTORY !== '1') return false;
    const source = sessionsDb.getHistorySource(sessionId);
    // ADR-229: a hidden conversation is classified by fetchHistory, never by the bounded reader.
    if (isHiddenHistoryProvider(source?.provider)) return false;
    return Boolean(source?.sourceOversized) || source?.provider === 'claude' || source?.provider === 'codex';
  },

  /** Keep history owned through a trusted consumer; only a reserved detached value may escape. */
  async withHistoryLeaseCallback(sessionId: string, requesterUserId: number | null,
    options: Pick<FetchHistoryOptions, 'limit' | 'offset' | 'cursor'> & {
      payloadMode?: HistoryPayloadMode; revision?: string; access?: 'read' | 'restamp';
      assertCurrent?: (notStarted: boolean) => void; displayMask?: boolean; includeOwnSteers?: boolean;
    }, signal: AbortSignal, consume: (payload: HistoryResponse, lease: HistoryReadLease) => Promise<void> | void): Promise<void> {
    let release: (() => void) | undefined, lease: HistoryReadLease | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let payload: HistoryResponse | undefined;
    let primaryFailed = false;
    try {
      let session = assertHistorySourceAccessible(sessionId, requesterUserId, options.access ?? 'read');
      if (!session.jsonl_path && await recoverCodexTranscriptPath(sessionId)) {
        session = assertHistorySourceAccessible(sessionId, requesterUserId, options.access ?? 'read');
      }
      const authorize = () => {
        options.assertCurrent?.(true);
        const fresh = assertHistorySourceAccessible(sessionId, requesterUserId, options.access ?? 'read');
        if (fresh.provider !== session.provider || fresh.jsonl_path !== session.jsonl_path) throw new HistoryBudgetError('HISTORY_REVISION_CHANGED');
      };
      if (!session.jsonl_path || !['claude', 'codex'].includes(session.provider)) throw new HistoryBudgetError('HISTORY_SOURCE_UNAVAILABLE');
      release = await historyAdmission.acquire({ session: sessionId, user: String(requesterUserId), provider: session.provider }, signal);
      authorize();
      const deadline = new AbortController();
      timer = setTimeout(() => deadline.abort(new HistoryBudgetError('HISTORY_TIMEOUT')), HISTORY_LIMITS.executionMs);
      lease = new HistoryReadLease(AbortSignal.any([signal, deadline.signal]));
      // ADR-201 A1: the lease adopts only a contained, pinned, id-bound transcript.
      const transcript = await openSessionTranscript(sessionId,
        { userId: requesterUserId, access: options.access ?? 'read' }, 'history-lease');
      if (!isTranscriptHandle(transcript)) throw new HistoryBudgetError('HISTORY_SOURCE_UNAVAILABLE');
      await lease.adopt(transcript);
      authorize();
      payload = await this.fetchHistory(sessionId, requesterUserId, { ...options, historyLease: lease });
      await lease.verify(); authorize(); lease.reserveDto(payload); lease.check();
      await consume(payload, lease);
    } catch (error) {
      primaryFailed = true; throw error;
    } finally {
      payload = undefined;
      if (timer) clearTimeout(timer);
      try {
        if (lease && release) await historyAdmission.closeAndRelease(lease, release);
        else { await lease?.close(); release?.(); }
      } catch (cleanupError) {
        if (!primaryFailed) throw cleanupError;
        // Preserve even a thrown undefined/null; never inspect or log either untrusted error.
        try {
          console.error('History cleanup failed after primary failure', {
            event: 'history_cleanup_failed', quarantined: historyAdmission.quarantined,
          });
        } catch { /* Logging must not replace the original rejection. */ }
      }
    }
  },

  /** Own native history through response completion; the body never outlives its read lease. */
  async withHistoryLease(sessionId: string, requesterUserId: number | null,
    options: Pick<FetchHistoryOptions, 'limit' | 'offset' | 'cursor'> & {
      payloadMode?: HistoryPayloadMode; revision?: string;
      assertCurrent?: (notStarted: boolean) => void; displayMask?: boolean; includeOwnSteers?: boolean;
    }, sink: HistoryHttpSink): Promise<void> {
    if (!HistoryHttpSink.isConcrete(sink)) throw new HistoryBudgetError('HISTORY_SOURCE_INVALID');
    try {
      await this.withHistoryLeaseCallback(sessionId, requesterUserId, options, sink.signal, async (payload, lease) => {
        let body: Buffer | undefined = Buffer.from(JSON.stringify(payload));
        try {
          lease.charge('responseBytes', body.length); lease.check();
          await sink.write(body, lease.signal); await sink.complete();
        } catch (error) {
          await sink.sendFailure(error);
        } finally { body = undefined; }
      });
    } catch (error) { await sink.sendFailure(error); }
  },

  async fetchHistory(
    sessionId: string,
    requesterUserId: number | null,
    options: Pick<FetchHistoryOptions, 'limit' | 'offset' | 'cursor' | 'snapshotCache'> & {
      payloadMode?: HistoryPayloadMode;
      revision?: string;
      historyLease?: HistoryReadLease;
      assertCurrent?: (notStarted: boolean) => void;
      /** Only the signed-in chat route opts in, never shares, exports, or provider reads. */
      includeOwnSteers?: boolean;
      /** ADR-210: mask secrets for a viewer; the revision then folds in the mask version. */
      displayMask?: boolean;
    } = {},
  ): Promise<HistoryResponse> {
    options.assertCurrent?.(true);
    const session = options.historyLease ? sessionsDb.getHistorySource(sessionId) : sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    // Fail-closed authorization gate. A null requester is the explicit
    // "no identity" value and is refused outright; for an authenticated caller,
    // access requires either session participation/authorship OR visibility of
    // the owning project (both predicates are themselves fail-closed for a
    // non-integer id). A refusal is surfaced with the SAME 404 contract as a
    // missing session so another user's session existence is not disclosed.
    // Routed through the shared predicate so this READ gate and the mutation
    // gates below stay one implementation.
    if (!isSessionAccessibleByUser(sessionId, session.project_path, requesterUserId, 'read')) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const payloadMode = options.payloadMode ?? 'full';
    // ADR-229: a conversation of a removed harness is classified, never read.
    // After the read gate (an unauthorized caller still gets today's 404), before
    // any transcript, cache or provider reader is touched.
    if (isHiddenHistoryProvider(session.provider)) {
      return providerRemovedHistory(payloadMode, options.limit ?? null, options.offset ?? 0);
    }
    if (payloadMode === 'light' && !isLightHistoryEnabled()) {
      throw new AppError('Lightweight session history is not enabled.', {
        code: 'LIGHT_HISTORY_DISABLED', statusCode: 409,
      });
    }

    const provider = session.provider as LLMProvider;
    const chatRows = options.includeOwnSteers ? readSteerRows(provider, sessionId, options.historyLease) : undefined;
    const recovery = chatRows
      ? ownSteerRecovery(provider, sessionId, requesterUserId, chatRows, options.historyLease) : undefined;
    const limit = options.limit ?? null;
    const offset = options.offset ?? 0;
    // ADR-201 A1: the unleased path reads only a pinned, contained, id-bound transcript.
    const transcript = options.historyLease ? undefined : await openUnleasedTranscript(sessionId, requesterUserId, provider);
    let snapshot: Awaited<ReturnType<typeof loadStableHistorySnapshot>>;
    try {
      snapshot = await loadStableHistorySnapshot({
        sessionId,
        requesterUserId,
        source: {
          provider,
          projectPath: session.project_path,
          // Opening may have found the file of a row that had no path yet (T-2260).
          jsonlPath: session.jsonl_path ?? sessionsDb.getHistorySource(sessionId)?.jsonl_path ?? null,
          updatedAt: session.updated_at,
        },
        pageKey: JSON.stringify([limit, offset, options.cursor ?? null]),
        historyLease: options.historyLease,
        transcript: transcript ?? undefined,
        snapshotCache: options.snapshotCache,
        privateRevision: recovery?.privateRevision,
        load: async () => {
          const loaded = await providerRegistry.resolveHistorySessions(provider).fetchHistory(sessionId, {
            limit,
            offset,
            cursor: options.cursor,
            recoverSteers: recovery?.recoverSteers,
            historyLease: options.historyLease,
            transcript,
            projectPath: session.project_path ?? '',
          });
  
          // ADR-205: a refused transcript is a failed read, never an empty conversation.
          if (transcript === null) loaded.readFailed = true;
          // Cache only the final normalized/stamped snapshot. Permission was
          // checked above before either cache or inflight state was touched.
          if (!recovery) options.historyLease?.chargeNormalizedRows(loaded.messages.length);
          options.historyLease?.reserveDto(loaded);
          if (!recovery) {
            loaded.messages = stampHistoryMessages(provider, sessionId, loaded.messages,
              chatRows ?? readSteerRows(provider, sessionId, options.historyLease), options.historyLease);
          }
          stampResponseTurnMetrics(sessionId, loaded.messages, options.historyLease);
          loaded.responseTurnDurationTotalMs = responseTurnMetricsDb.sumSessionDuration(sessionId, options.historyLease);
          return loaded;
        },
      });
    } finally {
      await transcript?.fd.close().catch(() => undefined);
    }
    const { result } = snapshot;
    overlaySubagentLiveness(sessionId, provider, result);
    const displayMask = options.displayMask === true && isDisplayMaskingEnabled();
    const revision = displayMask ? displayHistoryRevision(snapshot.revision) : snapshot.revision;
    options.assertCurrent?.(true);

    if (options.revision !== undefined && options.revision !== revision) {
      throw new AppError('Session history revision changed.', {
        code: 'HISTORY_REVISION_CHANGED', statusCode: 409,
      });
    }

    options.historyLease?.check();
    options.historyLease?.reserveDto(result);
    const ownedResult = provider === 'claude'
      ? projectPeerHistory(projectClaudeHistoryReceipts(result, sessionId, requesterUserId, undefined, options.historyLease), sessionId)
      : provider === 'codex' ? projectPeerHistory(result, sessionId)
        : projectPeerHistory(projectVendorHistoryReceipts(result, provider, sessionId, requesterUserId), sessionId);
    let payload = payloadMode === 'light' ? projectLightHistory(ownedResult) : ownedResult;
    if (provider === 'codex') payload = projectCodexHistoryIdentities(
      copyCodexHistoryIdentities(result, payload), sessionId, requesterUserId, options.historyLease, messageCoordinationDb.readCodexVerdicts);
    if (displayMask) payload = { ...payload, messages: maskMessagesForSession(payload.messages, sessionId) };
    options.assertCurrent?.(true);
    return {
      ...payload,
      ...(result.readFailed ? { readFailed: true as const } : {}),
      historySchema: LIGHT_HISTORY_SCHEMA,
      payloadMode,
      revision,
    };
  },

  /**
   * Returns archived sessions with enough project metadata for the sidebar to
   * group, filter, open, and restore them without a per-row follow-up query.
   *
   * Scoped to the caller (B-IDOR-ARCHIVED). The underlying repository query has
   * no user predicate, so this listing used to return EVERY archived session on
   * the server — sessionId, project_path and custom_name included, private
   * projects included. Beyond the direct metadata leak that also handed out the
   * sessionIds that the rest of the session API treats as unguessable, turning
   * every "secret id" route into an enumerable one. The rows are therefore
   * filtered through the same read predicate the sidebar and search layers use,
   * with the visibility answer memoized per project_path so a project with many
   * archived sessions costs one query, not one per row.
   *
   * `requesterUserId` is required by the type; `null` is the explicit "no
   * identity" value and yields an EMPTY list — it never widens access.
   */
  listArchivedSessions(requesterUserId: number | null): ArchivedSessionListItem[] {
    if (requesterUserId === null) {
      return [];
    }

    const archivedSessions = sessionsDb.getArchivedSessions();
    const projectCache = new Map<string, ReturnType<typeof projectsDb.getProjectPath>>();
    const visibilityByProjectPath = new Map<string, boolean>();
    const enforced = isProjectMembershipEnforced();
    const isVisibleToRequester = (session: { session_id: string; project_path: string | null }): boolean => {
      try {
        const owner = enforced ? findOwningProject(session.project_path ?? '') : undefined;
        if (enforced && owner === null) {
          return participantsDb.isParticipant(session.session_id, requesterUserId);
        }
        if (!enforced && participantsDb.isParticipant(session.session_id, requesterUserId)) {
          return true;
        }
        const key = session.project_path ?? '';
        if (!visibilityByProjectPath.has(key)) {
          visibilityByProjectPath.set(
            key, projectsDb.isProjectPathVisibleToUser(session.project_path, requesterUserId),
          );
        }
        return visibilityByProjectPath.get(key) === true;
      } catch {
        return false;
      }
    };

    return archivedSessions.filter(isVisibleToRequester).map((session) => {
      const projectPath = session.project_path?.trim() ? session.project_path : null;
      let project = null;

      if (projectPath) {
        if (!projectCache.has(projectPath)) {
          projectCache.set(projectPath, projectsDb.getProjectPath(projectPath));
        }
        project = projectCache.get(projectPath) ?? null;
      }

      return {
        sessionId: session.session_id,
        provider: session.provider as LLMProvider,
        projectId: project?.project_id ?? null,
        projectPath,
        projectDisplayName: resolveProjectDisplayName(projectPath, project?.custom_project_name),
        // B-1668: the same display title as the sidebar row.
        sessionTitle: displaySessionTitle(session.custom_name) || session.session_id,
        createdAt: session.created_at ?? null,
        updatedAt: session.updated_at ?? null,
        lastActivity: session.updated_at ?? session.created_at ?? null,
        isProjectArchived: Boolean(project?.isArchived),
      };
    });
  },

  /**
   * Archives or permanently deletes one persisted session row by id.
   *
   * Soft-delete mirrors the project behavior by toggling `isArchived` so the
   * row disappears from active lists but remains restorable. Force-delete
   * optionally removes the transcript file before deleting the database row,
   * only through the confined primitive (B-1596): a refused file stays.
   *
   * Authorization (B-IDOR-SESSION): this is the most destructive session
   * operation — it unlinks `jsonl_path` from disk and drops the row — and it ran
   * with NO ownership check at all, so any authenticated caller could destroy any
   * conversation by id. Archiving requires the 'write' mandate (session participant
   * or writable project); a refusal is a 404, identical to a missing session.
   * `force` (permanent delete) additionally requires the permanent-delete mandate
   * (B-1647): a reader without it receives 403 session_delete_forbidden.
   * `requesterUserId` sits in the second position to match fetchHistory so the
   * gate cannot be lost to an argument-order slip.
   */
  /**
   * ADR-259 D3: deletes one conversation for the retention sweep through the same hard
   * delete as a user (purge, tombstone, audit `session_retention_expired`), with
   * confirmation by policy: no user mandate, no typed phrase. `check` is the sweep's
   * re-check of D2 and throws a RetentionSkipError to leave the conversation.
   */
  async deleteSessionByPolicy(sessionId: string, check: PolicyDeleteCheck, meta: { retentionDays: number }) {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) throw new RetentionSkipError('gone');
    return policyDeleteSession(session, check, meta.retentionDays);
  },

  async deleteOrArchiveSessionById(
    sessionId: string,
    requesterUserId: number | null,
    options: {
      force?: boolean;
      deletedFromDisk?: boolean;
      confirmation?: DeleteConfirmation;
      request?: { ipAddress?: string | null; userAgent?: string | null };
      assertCurrent?: (notStarted: boolean) => void;
      markEffectStarted?: () => void;
    } = {},
  ): Promise<{ sessionId: string; action: 'archived' | 'deleted'; deletedFromDisk: boolean }> {
    // B-1647: archive keeps the 'write' mandate; destruction needs the narrower one.
    const session = options.force
      ? assertSessionPermanentlyDeletable(sessionId, requesterUserId)
      : assertSessionAccessible(sessionId, requesterUserId, 'write');

    if (!options.force) {
      options.assertCurrent?.(true);
      sessionsDb.updateSessionIsArchived(sessionId, true);
      // ADR-196: an archived session keeps no public share alive.
      revokeSharesBySession(getConnection(), sessionId, 'session_archived');
      return {
        sessionId,
        action: 'archived',
        deletedFromDisk: false,
      };
    }
    return hardDeleteSession(session, requesterUserId, options);
  },

  /**
   * Restores one archived session back into the active sidebar lists.
   *
   * Authorization (B-IDOR-SESSION): un-archiving is a state mutation on someone
   * else's conversation, so it takes the 'write' mandate — not visibility.
   */
  restoreSessionById(
    sessionId: string,
    requesterUserId: number | null,
  ): { sessionId: string; isArchived: false } {
    assertSessionAccessible(sessionId, requesterUserId, 'write');

    sessionsDb.updateSessionIsArchived(sessionId, false);
    return { sessionId, isArchived: false };
  },

  /**
   * Renames one session by id without requiring the caller to pass provider.
   *
   * Authorization (B-IDOR-SESSION): the title is shown to every viewer of the
   * session, so renaming is a mutation of shared state and takes the 'write'
   * mandate. `requesterUserId` precedes `summary` so the gate occupies the same
   * argument slot as in every other session method.
   */
  renameSessionById(
    sessionId: string,
    requesterUserId: number | null,
    summary: string,
  ): { sessionId: string; summary: string } {
    assertSessionAccessible(sessionId, requesterUserId, 'write');

    // ADR-210: a title edited from its masked form keeps the stored raw values.
    // B-1668: the user edited the DISPLAY title, whose injected blocks were
    // already removed, so the markers are matched against that same text.
    const stored = sessionsDb.getSessionById(sessionId)?.custom_name ?? null;
    const title = restoreMaskedLabel(summary, titleTextBeforeMask(stored));
    sessionsDb.updateSessionCustomName(sessionId, title);
    return { sessionId, summary: displaySessionTitle(title) };
  },
};
