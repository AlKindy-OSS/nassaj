/* eslint-disable boundaries/dependencies -- realtime composition uses dependency-light leaf seams and partial module mocks. */
import { splitImageDataUrl } from '../../../../shared/image-data-url.js';
import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';

import type { WebSocket } from 'ws';

import { assertRealtimePrincipalCurrent } from '@/modules/account-wallet/index.js';
import type { ContextGuardPort } from '@/modules/context-guard/types.js';
import type { ExcerptGateResult, SessionExcerptCore } from '@/modules/session-excerpt/index.js';
import type {
  TrustedLegacySessionAttestation,
  TrustedShadowAuthorization,
  UniversalConversationShadowHook,
} from '@/modules/conversations/index.js';
import type {
  CanonicalLaunchContext,
  PermissionExecutionHandle,
  PermissionGatewayResult,
} from '@/modules/execution-permissions/index.js';
// Runtime-only leaf import avoids evaluating the database-backed public barrel in partial mocks.
import { runPermissionExecutionAdapter } from '@/modules/execution-permissions/adapter.js';
import {
  admissionFailurePayload,
  reportAdmissionFailure,
} from '@/modules/execution-permissions/admission-failure.js';
// Namespace import (not `import { projectsDb, sessionsDb }`): the realtime
// visibility gate below reads `sessionsDb`, but some unit tests module-mock this
// barrel with only the subset they exercise. A namespace binding tolerates a
// member a mock omits (it is only dereferenced on the gate's own code path),
// whereas a static named import would fail ESM linking against such a mock.
import * as databaseModule from '@/modules/database/index.js';
import { createTurnMonitor } from '@/modules/websocket/services/maintenance-runtime.js';
// ADR-239: imported from its file (not the barrel) so stubs of the database barrel keep the real acceptor.
import {
  createStartedTurnAcceptor, mentionOriginForPrincipal,
} from '@/modules/database/repositories/started-turn.db.js';
import { sourceTreeKeys } from '@/modules/database/repositories/session-source-tree.js';
import {
  armFencedRun,
  canAccessProjectPath,
  isProjectMembershipEnforced,
  releaseFencedRun,
} from '@/modules/database/repositories/project-access.js';
import { canControlChat, projectPathWriteState, registerLaunchFolder } from '@/modules/projects/services/project-path-write.service.js';
import { createRunFence, type FencedWriter, type RunFence } from '@/modules/websocket/services/run-fence.js';
import {
  personNoteGuardRefusal, type PersonNoteGuardPort,
} from '@/modules/websocket/services/person-note-guard.js';
import {
  toNumericUserId,
  transparentWriterWith,
  transparentWriterWithSend,
} from '@/modules/websocket/services/writer-proxy.js';
import { sendOpenSessionsCount } from '@/modules/websocket/services/open-sessions.service.js';
import {
  presenceConnect,
  presenceDisconnect,
} from '@/modules/websocket/services/presence.service.js';
import { connectedClients, WS_OPEN_STATE } from '@/modules/websocket/services/websocket-state.service.js';
import { resolveQuestionRequest } from '@/modules/websocket/services/session-outcome.service.js';
// Namespace import (not named imports) for the SAME reason as the database
// barrel above: several unit tests module-mock this service with only the
// members they exercise (`setSocketViewMirror` + `WebSocketWriter`). A static named
// import of a member such member-mocks omit fails ESM linking outright, whereas
// a namespace binding is only dereferenced on the code path that uses it (the
// socket-close mirror cleanup guards its call). The class is additionally
// imported as a TYPE so the dependency signatures below stay unchanged.
import * as websocketWriterService from '@/modules/websocket/services/websocket-writer.service.js';
import type { WebSocketWriter } from '@/modules/websocket/services/websocket-writer.service.js';
import type {
  AnyRecord,
  AuthenticatedWebSocketRequest,
  LLMProvider,
  RealtimeClientConnection,
} from '@/shared/types.js';
import {
  createNormalizedMessage,
  parseIncomingJsonObject,
  validateWorkspacePath,
  readCodexCompletionProof,
} from '@/shared/utils.js';
import { recordAdmittedProjectPath } from '@/shared/user-revocation-epoch.js';
import { PEER_DELIVERY_TURN } from '@/shared/peer-delivery-key.js';
import { unwrapWriter } from '@/shared/writer-target.js';
import {
  bindSessionWorkspace,
  resolveSessionWorkspaceForLaunch,
} from '@/modules/session-workspaces/index.js';
import * as sessionWorkspacesModule from '@/modules/session-workspaces/index.js';
import { auditSharedTurn, decideTurnStop } from '@/modules/providers/list/claude/claude-shared-turn-authority.js';
import { isSharedSessionWritingEnabled } from '@/modules/providers/list/claude/shared-session-writing-flag.js';
import { isTurnCheckpointFrame, withTurnCheckpoint } from '@/modules/turn-checkpoints/index.js';
import { availabilityRefusalOfRunProvider } from '@/modules/harness-availability/index.js';
import {
  AGY_BRAIN_ID_PATTERN,
  AGY_SPAWN_KEY_PATTERN,
} from '@/modules/providers/list/antigravity/agy-session-ids.js';
import { CREATION_GUARD, SESSION_CONTROL_TURN, type StopOutcome } from '@/modules/session-control/index.js';
import { createSessionHandoverGate } from '@/modules/websocket/services/session-handover.js';
import { activeTurnRegistry, type ActiveTurnRegistry } from '@/modules/websocket/services/active-turn-registry.js';
import { pendingTurnStarts, type PendingTurnStart, type PendingTurnStarts } from '@/modules/websocket/services/pending-turn-starts.js';
import { controlCommandLru, type ControlCommandLru } from '@/modules/websocket/services/control-command-lru.js';
import {
  executeTurnScopedAbort,
  executeTurnScopedApproval,
  readControlCommandId,
  readTurnKey,
  type ControlReceipt,
  type TurnAbortOutcome,
} from '@/modules/websocket/services/turn-scoped-control.js';
import {
  describeSteerTurnForViewer, handleSessionSteerWithImages, resolveSteerFiles,
} from '@/modules/session-steer/index.js';

import { escapePeerWrapperTags } from '../../peer-relay/peer-wire.js';
// eslint-disable-next-line boundaries/no-unknown -- steer files obey the upload endpoint's size limit.
import { readAttachmentLimit } from '../../../services/attachment-limits.js';
import { CREDENTIAL_HANDLE, STORED_CREDENTIAL_REQUEST, credentialTurnRefusalOf } from '../../../services/isolation/credential-handle-key.js';
import type { CredentialHandle } from '../../../services/isolation/credential-choice.js';
import { storedCredentialRequest } from '../../../services/isolation/multi-credentials-flag.js';
import { pinTurnCredential } from '../../../services/isolation/session-credential-pin.js';
// eslint-disable-next-line boundaries/no-unknown -- steer images reuse the normal prompt's chat-image store.
import { buildChatImageNote, chatImageRefsFromPaths, saveChatImages } from '../../../services/chat-image-store.js';
// eslint-disable-next-line boundaries/no-unknown -- ADR-210: display masking is a leaf service shared by every viewer egress.
import { createBtwDisplaySink, createDisplayReplaySink, maskPendingPermissionsFor } from '../../../services/display-secret-mask.js';
// eslint-disable-next-line boundaries/no-unknown -- identical policy for HTTP uploads and socket input.
import { BYTES_PER_MB, readImageLimits } from '../../../services/image-limits.js';
import { reportWriterLeaseRefusal, withLocalUpdateWriterLease } from '../../../services/update-writer-lease.js';
// Top-level shared/ (compiled into dist-server/shared/) — the single source of
// truth for globally disabled providers (T-864). Relative on purpose: the `@/`
// alias maps to server/* only.
import { isProviderGloballyDisabled } from '../../../../shared/disabledProviders.js';
import { declaredCapabilitiesOf, sharedWritingOf } from '../../../../shared/harness-capabilities.contract.js';
import {
  PROVIDER_REMOVED_CODE,
  PROVIDER_REMOVED_MESSAGE,
  isRetiredProvider,
  retiredProviderOfCommandType,
} from '../../../../shared/retiredProviders.js';
import {
  normalizeCoordinationLevel,
  resolveTurnOptions,
  type CoordinationLevel,
} from '../../../../shared/coordinationDirectives.js';

type ChatIncomingMessage = AnyRecord & {
  type?: string;
  command?: string;
  options?: AnyRecord;
  provider?: string;
  sessionId?: string;
  requestId?: string;
  allow?: unknown;
  updatedInput?: unknown;
  message?: unknown;
  rememberEntry?: unknown;
  lastSeq?: unknown;
  /** T-2093: idempotency key of a stop or approval command. */
  commandId?: unknown;
  /** T-2093: the turn (its starting clientMsgId) a stop is meant for. */
  targetTurnKey?: unknown;
};

const DEFAULT_PROVIDER: LLMProvider = 'claude';
const CHAT_IMAGE_MIME = /^image\/(?:png|jpe?g|gif|webp|svg\+xml)$/u;

type AttachmentIdentity =
  | { kind: 'none' }
  | { kind: 'invalid' }
  | { kind: 'images'; fingerprint: string; dataUrls: string[] };

/** Validate and fingerprint the ordered image bytes received from the upload API. */
export function readAttachmentIdentity(images: unknown): AttachmentIdentity {
  if (images === undefined || (Array.isArray(images) && images.length === 0)) return { kind: 'none' };
  const { imageMaxCount, imageMaxMb, imageMaxTotalBytes } = readImageLimits();
  if (!Array.isArray(images) || images.length > imageMaxCount) return { kind: 'invalid' };
  const maxBytes = imageMaxMb * BYTES_PER_MB;
  let total = 0;
  const digests: string[] = [], dataUrls: string[] = [];
  for (const image of images) {
    if (!image || typeof image !== 'object' || Array.isArray(image)) return { kind: 'invalid' };
    const data = (image as AnyRecord).data;
    if (typeof data !== 'string' || data.length > Math.ceil(maxBytes / 3) * 4 + 64) {
      return { kind: 'invalid' };
    }
    const parsed = splitImageDataUrl(data);
    if (!parsed || !CHAT_IMAGE_MIME.test(parsed.mimeType)) return { kind: 'invalid' };
    const bytes = Buffer.from(parsed.base64Data, 'base64');
    total += bytes.length;
    if (bytes.length === 0 || bytes.length > maxBytes || total > imageMaxTotalBytes
      || bytes.toString('base64') !== parsed.base64Data) return { kind: 'invalid' };
    digests.push(createHash('sha256').update(bytes).digest('hex'));
    dataUrls.push(data);
  }
  return {
    kind: 'images',
    fingerprint: createHash('sha256').update(JSON.stringify(digests)).digest('hex'),
    dataUrls,
  };
}

// T-881 (A-4): a per-USER concurrent /btw cap, shared across ALL of a user's
// sockets/tabs and layered ABOVE the per-socket single-flight guard. It stops one
// user from opening many tabs to spawn many simultaneous read-only forks (each a
// real Claude child process). The counter is incremented only once all gates pass
// and the fork is about to spawn, and released in every terminal path (success,
// error, timeout, interrupt, socket close) — see releaseBtw below.
const BTW_MAX_INFLIGHT_PER_USER = 2;
// Correlation ids should normally be UUIDs. 128 UTF-8 bytes leaves room for
// prefixed/custom clients without allowing an attacker-controlled echo payload.
const BTW_MAX_ID_BYTES = 128;
// A side question is a prompt, not an attachment. 32 KiB accommodates long code
// excerpts while bounding the App Server/SDK prompt and diagnostic path.
const BTW_MAX_QUESTION_BYTES = 32 * 1024;
const btwInFlightByUser = new Map<string, number>();

/** Run owner recorded on a pending approval listing entry (ADR-210). */
function approvalOwnerOf(entry: Record<string, unknown>): unknown {
  return entry.ownerUserId;
}

/** Drops the owner id the listing carries for masking; clients never receive it. */
function withoutApprovalOwner(entry: unknown): unknown {
  if (!entry || typeof entry !== 'object' || !('ownerUserId' in entry)) return entry;
  const { ownerUserId: _owner, ...rest } = entry as Record<string, unknown>;
  return rest;
}

/** True for a replayed permission prompt whose run `viewerUserId` owns (ADR-210). */
function ownedApprovalPredicate(
  pending: readonly unknown[], viewerUserId: string | number | null,
): (frame: Record<string, unknown>) => boolean {
  const owned = new Set<string>();
  for (const entry of pending) {
    const row = entry as Record<string, unknown> | null;
    if (row && viewerUserId !== null && row.ownerUserId !== null && row.ownerUserId !== undefined
      && String(row.ownerUserId) === String(viewerUserId) && typeof row.requestId === 'string') owned.add(row.requestId);
  }
  return (frame) => typeof frame.requestId === 'string' && owned.has(frame.requestId);
}

/**
 * Stores a steer's images through the same chat-image store and path note a
 * normal prompt uses, plus the store refs the steer bubble shows (B-1697);
 * null (refuse the steer) when any image is rejected.
 */
async function storeSteerImages(images: unknown[]) {
  // saveChatImages vets every element itself (data URL, size, type, count).
  const { paths, failures } = await saveChatImages(images as Parameters<typeof saveChatImages>[0]);
  if (failures.length > 0) {
    console.warn('[session-steer] rejected image attachments', { failures });
    return null;
  }
  const note = buildChatImageNote(paths);
  return note ? { note, images: chatImageRefsFromPaths(paths) } : null;
}

/**
 * Resolves a steer's file refs inside the inbox of the session's OWN project
 * (the stored session row, never a client path), bounded by the upload limit.
 */
function resolveSessionSteerFiles(sessionId: string, files: unknown[]) {
  const projectRoot = databaseModule.sessionsDb.getSessionById(sessionId)?.project_path?.trim() || null;
  const resolved = resolveSteerFiles(projectRoot, files, readAttachmentLimit().maxBytes);
  if (!resolved) console.warn('[session-steer] rejected file attachments', { count: files.length });
  return resolved;
}

function btwUserKey(userId: string | number | null): string {
  return userId === null || userId === undefined ? '__anon__' : String(userId);
}
function btwUserInFlight(userId: string | number | null): number {
  return btwInFlightByUser.get(btwUserKey(userId)) ?? 0;
}
function acquireBtwUserSlot(userId: string | number | null): void {
  const key = btwUserKey(userId);
  btwInFlightByUser.set(key, (btwInFlightByUser.get(key) ?? 0) + 1);
}
function releaseBtwUserSlot(userId: string | number | null): void {
  const key = btwUserKey(userId);
  const next = (btwInFlightByUser.get(key) ?? 0) - 1;
  if (next <= 0) {
    btwInFlightByUser.delete(key);
  } else {
    btwInFlightByUser.set(key, next);
  }
}

// T-1090: the SAME shape of cap for `/btw` FORKS, kept on its own counter rather
// than sharing the side-query one. A fork spends no model quota — it copies a
// transcript — so it must not consume a query slot (nor be blocked by one), but
// it does write a file as large as the source (41 MB is a production-shaped synthetic transcripts size
// here), so a user with many tabs still cannot pile up unbounded copies.
const BTW_MAX_FORKS_PER_USER = 2;
const btwForksByUser = new Map<string, number>();

function btwUserForks(userId: string | number | null): number {
  return btwForksByUser.get(btwUserKey(userId)) ?? 0;
}
function acquireBtwForkSlot(userId: string | number | null): void {
  const key = btwUserKey(userId);
  btwForksByUser.set(key, (btwForksByUser.get(key) ?? 0) + 1);
}
function releaseBtwForkSlot(userId: string | number | null): void {
  const key = btwUserKey(userId);
  const next = (btwForksByUser.get(key) ?? 0) - 1;
  if (next <= 0) {
    btwForksByUser.delete(key);
  } else {
    btwForksByUser.set(key, next);
  }
}

/**
 * Test-only: clears the module-level per-user /btw in-flight counters between
 * unit tests. A unit test that leaves a fork "in flight" (a never-resolving spy)
 * would otherwise leak a per-user slot into the next test. Never used in prod.
 */
export function __resetBtwFloodStateForTests(): void {
  btwInFlightByUser.clear();
  btwForksByUser.clear();
}

/**
 * B-213: the run liveness ledger port (providers module, wired at the composition root).
 * `isAlive`: a CLI that outlived the previous server is still writing this session's reply.
 * `stop`: one SIGINT to that CLI, after the ledger's own stop-right check (stored starter).
 */
export type OrphanRunPort = {
  isAlive(sessionId: string): boolean;
  stop(sessionId: string, requesterUserId: number | null): 'not_found' | 'unstoppable' | 'forbidden' | 'signalled' | 'failed';
};

export type ChatWebSocketDependencies = {
  /** B-213: a reply that outlived a restart (display + STOP). Absent = today's behaviour. */
  orphanRuns?: OrphanRunPort;
  /**
   * ADR-219 P2 (T-2208): a member (or their agent, qa M3) is stopping a turn; the relay
   * parks that session's peer messages until the next interactive human turn there.
   * Returns the undo the caller runs when the stop stopped nothing (qa L2).
   */
  parkPeerDeliveries?: (sessionId: string) => (() => void) | void;
  /**
   * ADR-280 §6: the provider accepted a turn a signed-in member sent into an existing session;
   * what a Stop before `turnStartedAtMs` held for it is released. Called once per turn.
   */
  releasePeerDeliveries?: (sessionId: string, principal: unknown, turnStartedAtMs: number) => void;
  /** ADR-249: the excerpt resolver; absent = the production resolver, loaded on first use. */
  sessionExcerpts?: SessionExcerptCore;
  /**
   * ADR-243 §4: the person-note classifier (notes module, composition root).
   * Absent while the flag is on = every person-addressed send is refused.
   */
  personNoteGuard?: PersonNoteGuardPort;
  /** Source-update reader lease retained for the full provider process lifetime. */
  acquireWriterLease?: (kind: string) => Promise<{ release(): void }>;
  /** Server-authoritative permission admission. Production composition supplies this. */
  authorizeProviderExecution: (
    authenticatedPrincipal: unknown,
    context: CanonicalLaunchContext,
  ) => PermissionGatewayResult;
  /** Phase-0 observer only; it never dispatches or changes client payloads. */
  universalConversationShadow?: UniversalConversationShadowHook;
  /**
   * Core-issued authorization. The callback must resolve client locators
   * through authoritative project/session state and fail closed on any
   * unknown, mismatched, or non-writable scope.
   */
  authorizeUniversalConversationShadow?: (input: {
    principalId: string | number | null;
    clientMsgId: string;
    requestedProvider: string;
    requestedLegacySessionId: string | null;
    requestedProjectPath: string | null;
  }) => TrustedShadowAuthorization | null;
  /**
   * Separately verifies an emitted `session_created` physical reference. The
   * adapter payload is only a candidate; it is never link authority by itself.
   */
  attestUniversalConversationLegacySession?: (input: {
    authorization: TrustedShadowAuthorization;
    provider: string;
    legacySessionId: string;
  }) => TrustedLegacySessionAttestation | null;
  queryClaudeSDK: (command: string, options: unknown, writer: WebSocketWriter) => Promise<unknown>;
  queryCodex: (command: string, options: unknown, writer: WebSocketWriter) => Promise<unknown>;
  spawnAntigravity: (command: string, options: unknown, writer: WebSocketWriter) => Promise<unknown>;
  spawnOpenCode: (command: string, options: unknown, writer: WebSocketWriter) => Promise<unknown>;
  spawnGlm: (command: string, options: unknown, writer: WebSocketWriter) => Promise<unknown>;
  /**
   * Server-owned mechanical coordinator for hosted, toolless harnesses. It is
   * optional so an unarmed deployment fails closed without changing direct
   * dispatch. Internal planner/worker/reviewer output never reaches this writer.
   */
  hostedTurnSupervisor?: {
    enabled(input: {
      provider: 'kimi' | 'deepseek' | 'glm' | 'claude';
      mode: 'chat' | 'agent';
    }): boolean;
    supports(input: {
      provider: 'kimi' | 'deepseek' | 'glm' | 'claude';
      mode: 'chat' | 'agent';
      coordinationLevel: CoordinationLevel;
      model?: string;
    }): boolean;
    execute(input: {
      provider: 'kimi' | 'deepseek' | 'glm' | 'claude';
      mode: 'chat' | 'agent';
      coordinationLevel: CoordinationLevel;
      model?: string;
      prompt: string;
      userId: number;
      credential?: CredentialHandle | null;
      clientMsgId: string;
      vendorReceiptInvocation?: object;
      sessionId: string | null;
      projectPath?: string;
      onSession: (sessionId: string, isNew: boolean) => void;
    }): Promise<{ text: string; model: string; sessionId: string; isNewSession: boolean }>;
    cancel(input: {
      provider: 'kimi' | 'deepseek' | 'glm' | 'claude';
      sessionId: string;
      userId: number | null;
      /** T-2093: when set, cancels only the turn started by this clientMsgId. */
      clientMsgId?: string;
    }): boolean;
  };
  /** Server-owned ephemeral CLI supervisor. Unsupported legacy CLI cells are
   * rejected before dispatch; they never fall back to textual coordination. */
  cliTurnSupervisor?: {
    enabledCell(input: { provider: string; mode: string; model?: string }): boolean;
    supports(input: {
      provider: string; mode: string; coordinationLevel: CoordinationLevel; model?: string;
    }): boolean;
    execute(input: {
      provider: 'codex' | 'opencode'; mode: 'chat'; coordinationLevel: CoordinationLevel; model?: string;
      prompt: string; userId: number; credential?: CredentialHandle | null;
      clientMsgId: string; sessionId: string | null;
      projectPath?: string; onSession: (sessionId: string, isNew: boolean) => void;
    }): Promise<{ text: string; model: string; sessionId: string; isNewSession: boolean }>;
    cancel(input: {
      provider: 'codex' | 'opencode'; sessionId: string; userId: number | null;
      /** T-2093: when set, cancels only the turn started by this clientMsgId. */
      clientMsgId?: string;
    }): boolean;
  };
  /** T-2086/ADR-224: the dsh ACP runtime. OPTIONAL: absent = a dsh turn is refused. */
  spawnDsh?: (command: string, options: unknown, writer: WebSocketWriter) => Promise<unknown>;
  /** An empty id aborts the newest dsh run on `rawWs` (Claude's abort-race rule). */
  abortDshSession?: (
    sessionId: string,
    rawWs?: unknown,
    /** T-2093: only the run this turn key started; another turn is `staleTarget`. */
    expectedTurnKey?: string | null,
  ) => boolean | { aborted: boolean; staleTarget?: boolean };
  isDshSessionActive?: (sessionId: string) => boolean;
  /**
   * Owner-only, once-only answer to a parity-harness question (dsh, OpenCode — ADR-226); false when
   * not one. An answer carrying updatedInput is a reject for OpenCode (a rewritten call, M11).
   */
  resolveParityPermission?: (requestId: string, decision: {
    allow: boolean; updatedInput?: unknown; requesterUserId: unknown; requesterAuthKind: string | null;
  }) => boolean;
  /** ADR-275 S12: the open prompts of the harnesses that mirror Claude (one session's, or all). */
  pendingParityPermissions?: (sessionId?: string) => Array<{ requestId: string; sessionId: string | null }>;
  /**
   * ADR-152 A1 §3.5: the pre-spawn credential gate (credential-gate.js
   * `admitCredentialTurn`), wired by the composition root. Throws
   * CREDENTIAL_NOT_LINKED when the member has no credential and no usable grant;
   * the turn is then refused with a typed frame before anything starts.
   * Required: a composition root that does not wire it gets every turn refused
   * (`credential_gate_unavailable`), never an ungated run (qa M1).
   * ADR-273 P1-L2: returns the admission the launcher consumes; called again at
   * dequeue with `admitted` (the entry admission) to re-admit a waiting turn.
   */
  admitCredentialTurn: (input: {
    actor: unknown; provider: string; mode: 'chat' | 'agent'; model: string | null;
    clientEngine: string | null; sessionId: string | null; admitted?: unknown;
    /** ADR-273 M5: the credential a scheduled message stored (server-only key). */
    requestedCredentialId?: string | null;
    /** True for that stored one: a lost one follows the loss rule instead of being refused. */
    storedRequest?: boolean;
  }) => unknown;
  /**
   * T-1801 M5 (ADR-236): audits the redaction warnings of an admitted turn
   * (services/model-redaction/session-warning.ts). Optional; never throws.
   */
  auditRunRedactionWarning?: (input: {
    userId: unknown; provider: string; sessionId: string | null;
  }) => void;
  /**
   * Resolves the authoritative provider for an existing session from the
   * database. Returns null when the session is unknown (e.g. a brand-new
   * conversation that has not been persisted yet).
   */
  getSessionProvider: (sessionId: string) => LLMProvider | null;
  /**
   * T-2087 / ADR-223: refuses a turn whose pinned model cannot hold the
   * conversation, before anything starts. Optional: an unwired guard or a
   * guard failure lets the turn through (it never refuses on absence).
   */
  contextGuard?: ContextGuardPort;
  /**
   * T-881: runs a read-only /btw side query by FORKING the resumed live session
   * (resume + forkSession) — never registered in activeSessions, never fanned out
   * to mirrors. Streams the answer through the callbacks; the WS layer forwards
   * them to the requesting socket ALONE. Never rejects; invokes exactly one of
   * onError | onComplete.
   */
  spawnClaudeSideQuery: (
    params: {
      sessionId: string;
      question: string;
      upToMessageId: string | null;
      userId: string | number | null;
      authenticatedPrincipal: unknown;
      cwd: string | null;
    },
    callbacks: {
      // A-1: fired once with an interrupt handle when the fork is constructed, so
      // the socket-close handler can tear the fork down mid-flight.
      onStarted?: (handle: { interrupt: () => void }) => void;
      onChunk: (text: string) => void;
      /** `extra` goes into the frame: T-2273 `reason`, which setting stopped the start. */
      onError: (code: string, message: string, extra?: Readonly<{ reason?: string }>) => void;
      // B-270: carries the FULL accumulated answer so the terminal `btw-complete`
      // frame holds the whole text (survives dropped intermediate `btw-chunk`s).
      onComplete: (fullAnswer: string) => void;
    }
  ) => Promise<void>;
  spawnCodexSideQuery?: ChatWebSocketDependencies['spawnClaudeSideQuery'];
  /**
   * T-1090: promotes a finished `/btw` exchange into a REAL session by branching
   * the source transcript on disk and appending the question + the answer the
   * user already read. Injected (not imported) so this module's import graph
   * stays free of the sessions watcher/synchronizer, which several WS unit tests
   * would otherwise load for real. Rejects with a `SessionForkError`-shaped
   * error carrying `.code`; the handler maps it to a `btw-fork-error` frame.
   */
  forkSessionFromSideQuery: (params: {
    sessionId: string;
    question: string;
    answer: string;
    userId: number | null;
    upToMessageId: string | null;
    // T-1091: 'full' carries the whole conversation (the CLI's behaviour),
    // 'fresh' carries only the exchange. Always sent explicitly by this layer.
    mode: 'full' | 'fresh';
  }) => Promise<{
    sessionId: string;
    title: string;
    projectPath: string | null;
    mode?: 'full' | 'fresh';
  }>;
  /**
   * Creates a real Claude session from the persisted transcript prefix ending at
   * one selected assistant message. No client-supplied text is appended.
   */
  forkSessionAtMessage?: (params: {
    sessionId: string;
    upToMessageId: string;
    userId: number | null;
    requestId?: string;
    authenticatedPrincipal?: unknown;
    retryRegistrationOnly?: boolean;
    expectedForkedSessionId?: string;
  }) => Promise<{
    sessionId: string;
    title: string;
    projectPath: string | null;
  }>;
  abortClaudeSDKSession: (
    sessionId: string,
    rawWs?: unknown,
    /** T-2093: the turn the stop names; a different running turn is not touched. */
    expectedTurnKey?: string | null,
  ) => Promise<boolean | {
    aborted: boolean; reason: string; sessionId: string | null; staleTarget?: boolean;
  }>;
  /** ADR-173 P5: the Claude run's stop right for a member other than its starter. */
  authorizeClaudeTurnStop?: (
    sessionId: string,
    userId: number | null,
  ) => { allowed: boolean; role: string | null; stuck: boolean; starterUserId: unknown };
  /** T-2093: which turn runs in which session (defaults to the process registry). */
  activeTurnRegistry?: ActiveTurnRegistry;
  /** T-2093: control-command idempotency cache (defaults to the process cache). */
  controlCommandLru?: ControlCommandLru<unknown>;
  /** T-2095: the turn checkpoint wrapper (defaults to withTurnCheckpoint; tests inject a seam). */
  turnCheckpoint?: typeof withTurnCheckpoint;
  /** T-2095: turns in their pre-start window (defaults to the process registry). */
  pendingTurnStarts?: PendingTurnStarts;
  /** With an empty id, `rawWs` and `expectedTurnKey` name a new chat that has no session id yet (B-2114). */
  abortCodexSession: (
    sessionId: string, rawWs?: unknown, expectedTurnKey?: string | null,
  ) => boolean | { aborted: boolean; staleTarget?: boolean };
  abortAntigravitySession: (sessionId: string) => boolean;
  abortOpenCodeSession: (sessionId: string) => boolean;
  abortGlmSession: (sessionId: string) => boolean;
  /** Active-run ownership bridge. Tokens are opaque and rechecked pre-abort. */
  getProviderRunsOwnedByWriter?: (
    writer: WebSocketWriter,
    rawWs: RealtimeClientConnection,
  ) => Array<{ sessionId: string; provider: string; token: unknown }>;
  /** T-1854: the writer currently holding a session's process registration. */
  getProviderRunWriter?: (sessionId: string) => unknown;
  isProviderRunOwnershipCurrent?: (
    run: { sessionId: string; provider: string; token: unknown },
    writer: WebSocketWriter,
    rawWs: RealtimeClientConnection,
  ) => boolean;
  /** B-1327: every live monitor registration launched by one user. */
  getProviderRunsOwnedByUser?: (
    userId: number,
  ) => Array<{ sessionId: string; provider: string; token: unknown; writer: unknown }>;
  /** B-1327: true while a user-scoped token is still the live registration. */
  isProviderRunRegistrationCurrent?: (
    run: { sessionId: string; provider: string; token: unknown },
  ) => boolean;
  resolveToolApproval: (
    requestId: string,
    payload: {
      allow: boolean;
      updatedInput?: unknown;
      message?: string;
      rememberEntry?: unknown;
      /**
       * B-SEC-APPROVAL-OWNERSHIP: the JWT-authenticated identity of the socket
       * that answered the prompt, stamped by the server (NEVER read from the
       * client payload). claude-sdk compares it against the owner captured when
       * the approval was created and refuses / downgrades a foreign answer.
       * Optional so every existing injection site keeps compiling; the single
       * production caller (below) always supplies it.
       */
      requesterUserId?: string | number | null;
      /** ADR-219 P2: the answering socket's authentication kind (server-stamped), for the relay's decision record. */
      requesterAuthKind?: string | null;
    }
  ) => void | { resolved: boolean; sessionId: string | null };
  isClaudeSDKSessionActive: (sessionId: string) => boolean;
  isCodexSessionActive: (sessionId: string) => boolean;
  isAntigravitySessionActive: (sessionId: string) => boolean;
  isOpenCodeSessionActive: (sessionId: string) => boolean;
  isGlmSessionActive: (sessionId: string) => boolean;
  reconnectSessionWriter: (sessionId: string, ws: WebSocket) => boolean;
  /**
   * Returns true when the session's primary WebSocket is still OPEN (socket alive).
   * Used alongside isClaudeSDKSessionActive to detect an orphaned-but-active writer
   * (run still streaming but primary socket is dead) so a reconnecting socket can
   * safely claim the writer without SDK desync risk.
   */
  isPrimarySocketAlive: (sessionId: string) => boolean;
  /**
   * ADR-218: unicasts the session's agents snapshot (`session-agents`) to a
   * viewer that just passed the check-session-status visibility gate; also the
   * lazy rebuild trigger for a session first opened by a mirror. Optional:
   * legacy callers/tests that do not wire it simply get no snapshot.
   */
  sendSessionAgentsSnapshot?: (sessionId: string, send: (frame: unknown) => void) => Promise<void>;
  /**
   * B-N-ATTACH (PHASE-SR-0): read-only differential replay for agy. Re-emits the
   * buffered payloads with `seq > lastSeq` via `send`, oldest-first, and returns
   * the highest seq replayed. It performs NO writer swap and NO session abort —
   * it strictly reads the per-session RingBuffer. No-op (returns lastSeq) when the
   * SESSION_REGISTRY_agy flag is off.
   */
  attachAntigravitySession: (
    sessionId: string,
    lastSeq: number,
    send: (payload: unknown) => void
  ) => number;
  /**
   * ADR-041 (B-80): read-only differential replay for claude — same contract as
   * attachAntigravitySession, on a separate SESSION_REGISTRY_claude-gated
   * registry instance. Re-emits buffered payloads with `seq > lastSeq` via
   * `send`, oldest-first, and returns the highest seq replayed. It performs NO
   * writer swap and NO session abort (the `if(!isActive)` no-swap veto stays
   * intact); it strictly reads the per-session RingBuffer. No-op (returns
   * lastSeq) when the SESSION_REGISTRY_claude flag is off.
   */
  attachClaudeSDKSession: (
    sessionId: string,
    lastSeq: number,
    send: (payload: unknown) => void
  ) => number;
  /** Pending permission prompts of a session (ADR-250: no starter-only prompts exist). */
  getPendingApprovalsForSession: (sessionId: string) => unknown[];
  getActiveClaudeSDKSessions: () => unknown;
  getActiveCodexSessions: () => unknown;
  getActiveAntigravitySessions: () => unknown;
  getActiveOpenCodeSessions: () => unknown;
  getActiveGlmSessions: () => unknown;
};

/**
 * Normalizes potentially invalid provider names coming from websocket payloads.
 */
function readProvider(value: unknown): LLMProvider | null {
  if (
    value === 'claude'
    || value === 'cursor'
    || value === 'codex'
    || value === 'antigravity'
    || value === 'opencode'
    || value === 'hermes'
    || value === 'kimi'
    || value === 'deepseek'
    || value === 'glm'
    || value === 'qwen'
    || value === 'dsh'
  ) {
    return value;
  }

  return null;
}

/**
 * Resolves the authoritative provider for a session-scoped CONTROL message
 * (currently `abort-session`). Mirrors {@link dispatchProviderCommand}'s resume
 * routing: an existing session's persisted provider (the database source of
 * truth) wins over the client-declared provider, which on a control message may
 * carry the user's CURRENT global picker selection rather than THIS session's
 * provider (T-874(3)). Aborting through the wrong provider's handler silently
 * no-ops, leaving the run alive.
 *
 * Falls back to the client-declared provider for a brand-new or unpersisted
 * session — an empty or unknown id — which preserves the Claude empty-sessionId
 * abort-race handling (route to Claude and let it resolve the newest active run
 * on the connection).
 *
 * Exported for unit tests.
 */
export function resolveSessionControlProvider(
  sessionId: string,
  requestedProvider: LLMProvider | null,
  getSessionProvider: (sessionId: string) => LLMProvider | null
): LLMProvider | null {
  const trimmed = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!trimmed) {
    return requestedProvider;
  }
  return getSessionProvider(trimmed) ?? requestedProvider;
}

/**
 * Typed pre-start refusal for a provider retired as a body (T-1853, T-1953).
 * Nothing is spawned and no session state is written (`notStarted`).
 */
/**
 * ADR-258 C1: the availability refusal of a turn, or null. A GLM turn is a
 * hosted turn with no harness binary unless it is a carrier run (agent mode with
 * the OpenCode carrier armed), which launches OpenCode and is checked as such.
 * The check has no other bypass: supervised and revived runs are checked too.
 */
function harnessAvailabilityFrame(targetProvider: string, data: ChatIncomingMessage) {
  const carrierRun = isAgentModeRequested(data) && isOpenCodeCarrierEnabled();
  const hostedWithoutHarness = hostedProvider(targetProvider) && !carrierRun;
  const refusal = availabilityRefusalOfRunProvider(targetProvider, { hostedWithoutHarness });
  if (!refusal) return null;
  return createNormalizedMessage({
    kind: 'complete', provider: targetProvider as LLMProvider, exitCode: 1, success: false,
    code: refusal.code, retryable: refusal.retryable, notStarted: true,
    ...clientMsgIdEcho(data),
  });
}

function retiredProviderRefusal(provider: LLMProvider, data: ChatIncomingMessage) {
  return createNormalizedMessage({
    kind: 'complete',
    provider,
    exitCode: 1,
    success: false,
    code: PROVIDER_REMOVED_CODE,
    error: PROVIDER_REMOVED_MESSAGE,
    notStarted: true,
    ...clientMsgIdEcho(data),
  });
}

/**
 * Maps each chat command message type to the provider its payload was authored
 * for by the client. Used as the *default* routing target before the database
 * provider (the source of truth for resumed sessions) is consulted.
 */
const COMMAND_TYPE_TO_PROVIDER: Record<string, LLMProvider> = {
  'claude-command': 'claude',
  'cursor-command': 'cursor',
  'codex-command': 'codex',
  'antigravity-command': 'antigravity',
  'deepseek-command': 'deepseek',
  'glm-command': 'glm',
  'opencode-command': 'opencode',
  'dsh-command': 'dsh',
};

/**
 * Reads the resume session id carried by a chat command payload. The client
 * places it on `options.sessionId` for every provider and additionally on the
 * top-level `sessionId` for the CLI providers, so we accept either form.
 */
function readResumeSessionId(data: ChatIncomingMessage): string | null {
  const options = (data.options ?? {}) as { sessionId?: unknown };
  const fromOptions = typeof options.sessionId === 'string' ? options.sessionId.trim() : '';
  if (fromOptions) {
    return fromOptions;
  }

  const fromTop = typeof data.sessionId === 'string' ? data.sessionId.trim() : '';
  return fromTop || null;
}

/**
 * B-PRIV / B-1411 spawn guard. A run is started against `options.cwd` (a
 * project path) and is a WRITE (it edits files and runs commands); see
 * {@link isProjectPathWritableByUser} for the rule. Returns true when the spawn
 * may proceed.
 */
function isSpawnProjectWritable(
  data: ChatIncomingMessage,
  userId: string | number | null
): boolean {
  return isProjectPathWritableByUser(readSpawnFolder(data), userId);
}

/** The folder a spawn names; the server folder when it names none. */
function readSpawnFolder(data: ChatIncomingMessage): string {
  const cwd = (data.options as { cwd?: unknown } | undefined)?.cwd;
  return typeof cwd === 'string' && cwd.trim() ? cwd.trim() : process.cwd();
}

/**
 * Launch gate of a folder, shared by chat spawn, the `/shell` PTY, REST agent runs, scheduled
 * turns and the live sweeps: whoever was not added to the project holding the folder may start
 * nothing in it, in both modes (ADR-282). An unregistered location stays open (creation flow).
 */
export function isProjectPathWritableByUser(
  projectPath: string,
  userId: string | number | null
): boolean {
  return projectPathWriteState(projectPath, toNumericUserId(userId), 'launch') !== 'refused';
}

/**
 * ADR-282: may `userId` continue this chat? Judged by the folder RECORDED for the chat, never by
 * the one the client names. An id with no row yet is left to the later workspace checks.
 */
export function isChatContinuableByUser(sessionId: string, userId: string | number | null): boolean {
  try {
    const session = databaseModule.sessionsDb.getSessionById(sessionId);
    return !session || canControlChat(sessionId, session.project_path, toNumericUserId(userId), 'launch');
  } catch {
    return false;
  }
}

/** Code the client turns into "ask to be added to this project" in the reader's language. */
export const PROJECT_WRITE_REQUIRED_CODE = 'project_write_required';

/**
 * Refusal fields for a folder: names the reason only to someone who may see the project. In mode
 * 'members' the refused folder belongs to, or holds, a project hidden from the caller, so never.
 */
export function projectWriteRefusal(
  projectPath: string,
  userId: string | number | null,
): { code?: string; error: string } {
  return !isProjectMembershipEnforced() && isProjectPathVisibleToUser(projectPath, userId)
    ? { code: PROJECT_WRITE_REQUIRED_CODE, error: 'Only people added to this project can write in it.' }
    : { error: 'Project not found' };
}

/**
 * Path-based form of the B-PRIV spawn guard, shared with the `/shell` PTY
 * handler (B-36): given a raw project path and the JWT-authenticated user id,
 * returns true when a run/terminal may be started inside that path. Unregistered
 * rooted paths are allowed (creation/first-run flow); a KNOWN private
 * project is only visible to its members.
 */
export function isProjectPathVisibleToUser(
  projectPath: string,
  userId: string | number | null
): boolean {
  const trimmedPath = typeof projectPath === 'string' ? projectPath.trim() : '';
  if (!trimmedPath) {
    return !isProjectMembershipEnforced();
  }

  // ADR-172 (qa #4): under enforcement a sub-directory, `..` form or symlink
  // into a registered project is gated by THAT project, not treated as an
  // unregistered creation path.
  if (isProjectMembershipEnforced()) {
    return canAccessProjectPath(trimmedPath, toNumericUserId(userId));
  }

  const projectRow = databaseModule.projectsDb.getProjectPath(trimmedPath);
  if (!projectRow) {
    // Path not yet registered as a project — creation/first-run flow.
    return true;
  }

  return databaseModule.projectsDb.isProjectVisibleToUser(
    projectRow.project_id,
    toNumericUserId(userId)
  );
}

type SharedWorkspaceAttestationInput = {
  logicalProjectPath: string;
  cwd: string;
  sessionId: string | null;
  clientProjectPath: string;
  principalId: string | number | null;
};

/** Re-attest a declared shared cwd immediately before provider dispatch. */
async function attestSharedSessionWorkspace(input: SharedWorkspaceAttestationInput): Promise<void> {
  const validation = await validateWorkspacePath(input.logicalProjectPath);
  if (!validation.valid || !validation.resolvedPath) {
    const error = new Error(validation.error ?? 'workspace path is unsafe') as NodeJS.ErrnoException;
    error.code = 'SESSION_WORKSPACE_PATH_UNSAFE';
    throw error;
  }
  let physicalPath: string;
  try {
    physicalPath = fs.realpathSync(input.logicalProjectPath);
  } catch (cause) {
    const error = new Error('shared workspace path is missing') as NodeJS.ErrnoException;
    error.code = 'ENOENT';
    error.cause = cause;
    throw error;
  }
  if (physicalPath !== validation.resolvedPath
      || physicalPath !== input.logicalProjectPath
      || physicalPath !== input.cwd) {
    const error = new Error('shared workspace canonical path changed') as NodeJS.ErrnoException;
    error.code = 'SESSION_WORKSPACE_PATH_UNSAFE';
    throw error;
  }
  if (input.clientProjectPath
      && fs.realpathSync(input.clientProjectPath) !== physicalPath) {
    const error = new Error('shared workspace client path mismatch') as NodeJS.ErrnoException;
    error.code = 'SESSION_WORKSPACE_PATH_UNSAFE';
    throw error;
  }

  const userId = toNumericUserId(input.principalId);
  const project = databaseModule.projectsDb.getProjectPath(physicalPath);
  if (userId == null || !project) {
    const error = new Error('shared workspace is not a registered writable project') as NodeJS.ErrnoException;
    error.code = 'SESSION_WORKSPACE_FORBIDDEN';
    throw error;
  }
  // ADR-282: taking part in a chat never grants write; the project decides.
  const authorized = databaseModule.projectsDb.isProjectWritableByUser(project.project_id, userId) === true;
  if (!authorized) {
    const error = new Error('shared workspace is not writable by this user') as NodeJS.ErrnoException;
    error.code = 'SESSION_WORKSPACE_FORBIDDEN';
    throw error;
  }
}

/**
 * WRITE authorization gate for the session-scoped CONTROL messages that MUTATE
 * somebody's live run — `abort-session` today.
 *
 * `isSessionVisibleToUser` (B-137) is a READ predicate: it returns true for every
 * PUBLIC project to any authenticated team member, which is correct for
 * mirroring/attaching a stream but far too weak for killing a run. Gating an
 * abort on it alone let any authenticated user stop any teammate's work (and,
 * before this gate existed, ANY user's run — the abort handlers took a raw
 * client-supplied sessionId with no check at all).
 *
 * Layered exactly like the REST write gate (B-138 `isProjectWritableByUser`):
 *   1. the READ gate must pass first (a session in a project the user cannot see
 *      is refused with the same 404-equivalent, never disclosed);
 *   2. then MEMBERSHIP decides (ADR-282). A registered project uses its write
 *      rule; having started or joined the chat grants nothing. A chat outside
 *      every registered project requires an attribution='spawn' participant
 *      row; authorship/provenance grants read but never control.
 *
 * The only connection-scoped exception is an EMPTY sessionId: the claude abort
 * path resolves it against the newest
 *     active run on THIS SOCKET (the brand-new-session STOP race), so it is
 *     connection-scoped by construction; every other provider does an exact map
 *     lookup that an empty id can never match. Unknown ids, missing consent and
 * database errors fail closed.
 *
 * Exported for unit tests.
 */
export function isSessionWritableByUser(
  sessionId: string,
  userId: string | number | null
): boolean {
  if (!sessionId) {
    return true;
  }

  // (1) Read gate first — never disclose, never widen.
  if (!isSessionVisibleToUser(sessionId, userId)) {
    return false;
  }

  let session: ReturnType<typeof databaseModule.sessionsDb.getSessionById>;
  try {
    session = databaseModule.sessionsDb.getSessionById(sessionId);
  } catch {
    return false;
  }
  if (!session) {
    return false;
  }
  const projectPath = session.project_path ?? '';

  // ADR-172 (qa #4/#5): under enforcement the owning project (longest
  // registered ancestor) decides, and session participation grants nothing.
  if (isProjectMembershipEnforced()) {
    try {
      if (!databaseModule.findOwningProject(projectPath.trim())) {
        const numericUserId = toNumericUserId(userId);
        return numericUserId !== null
          && databaseModule.participantsDb.hasSpawnConsent(sessionId, numericUserId);
      }
      return canAccessProjectPath(projectPath.trim(), toNumericUserId(userId));
    } catch {
      return false;
    }
  }

  return canControlChat(sessionId, projectPath, toNumericUserId(userId), 'write');
}

/** `userId` alone is recorded as having started this chat, and still sees it, added to its project or not. */
export function isOwnVisibleSession(sessionId: string, userId: unknown): boolean {
  const numericUserId = toNumericUserId(userId as string | number | null);
  if (!sessionId || numericUserId === null) return false;
  try {
    return databaseModule.participantsDb.resolveStrictSpawnOwnerUserId(sessionId) === numericUserId
      && isSessionVisibleToUser(sessionId, numericUserId);
  } catch {
    return false;
  }
}

/**
 * The gate of a Stop (ADR-282 section 8): whoever may write in the chat, and whoever started it
 * even after leaving its project, because a run there, such as a relayed one, is in their own
 * chat. ADR-173 P5 still decides on a Claude turn another member started.
 */
function mayRequestStop(sessionId: string, userId: string | number | null): boolean {
  return isSessionWritableByUser(sessionId, userId) || isOwnVisibleSession(sessionId, userId);
}

/**
 * Explicit project membership: creator or project_members row; ADR-172 access under
 * enforcement; B-1902: the ACTIVE platform owner in either mode (admin gains nothing, ADR-089).
 */
function hasExplicitProjectMembership(
  project: { project_id: string; created_by?: number | null },
  userId: number,
): boolean {
  if (project.created_by === userId) return true;
  if (databaseModule.projectMembersDb.getRole(project.project_id, userId) !== null) return true;
  // A sub-folder nobody claimed follows the project around it (ADR-282).
  if (databaseModule.isAddedToProject?.(project.project_id, userId)) return true;
  if (isProjectMembershipEnforced()) return databaseModule.canAccessProject(project.project_id, userId);
  return databaseModule.userIsActivePlatformOwner(userId);
}

/**
 * ADR-173 authority: may `userId` write into a conversation another member may
 * have created? A conjunction with the send gate (never wider): a numeric
 * active user, a session row on a registered project, `isSessionWritableByUser`,
 * and explicit project membership. The participant arm alone is insufficient.
 * Used by the launch resolver and the overlay git reads. Fails closed.
 */
export function isSharedSessionWriter(sessionId: string, userId: string | number | null): boolean {
  const numericUserId = toNumericUserId(userId);
  if (!sessionId || numericUserId === null) return false;
  try {
    if (!databaseModule.userDb.getUserById(numericUserId)) return false;
    const projectPath = databaseModule.sessionsDb.getSessionById(sessionId)?.project_path?.trim() ?? '';
    const project = projectPath ? databaseModule.projectsDb.getProjectPath(projectPath) : null;
    if (!project || !isSessionWritableByUser(sessionId, numericUserId)) return false;
    return hasExplicitProjectMembership(project, numericUserId);
  } catch {
    return false;
  }
}

export { isSharedSessionWritingEnabled };

type SessionWorkspaceAccess = 'owner' | 'session_writer';

/** Resolver access for a launch: 'session_writer' only for a Claude resume by a shared writer (v1). */
function sessionWorkspaceAccessFor(
  provider: string,
  resumeSessionId: string | null | undefined,
  userId: number | null,
): SessionWorkspaceAccess {
  return provider === 'claude' && resumeSessionId && isSharedSessionWritingEnabled()
    && isSharedSessionWriter(resumeSessionId, userId)
    ? 'session_writer'
    : 'owner';
}

type ResumedCreator = 'self' | 'other' | 'unknown';

/** The one member whose own tree (`~/.nassaj-users/<n>/`) holds `jsonlPath`, else null (shared/operator, cross-member). */
function transcriptTreeMemberId(jsonlPath: string | null | undefined): number | null {
  const members = [...sourceTreeKeys(jsonlPath)].filter((key) => key.startsWith('member:'));
  if (members.length !== 1) return null;
  const id = Number(members[0].slice('member:'.length));
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/**
 * ADR-173 R3 (qa condition 4): who created a resumed shared-cwd conversation, relative
 * to the sender. In order: its owner row (strict or inferred); the sender's own spawn
 * row (he spawned it here; the owner row is gone); the member whose own tree holds the
 * recorded `jsonl_path` (as allowedFillTrees maps trees to users; a credential grant
 * never makes a grantee the creator). Otherwise not inferable.
 */
function resumedSessionCreator(sessionId: string, userId: number): ResumedCreator {
  try {
    const owner = databaseModule.participantsDb.getOwnersBySessionIds([sessionId])[0];
    if (owner) return owner.userId === userId ? 'self' : 'other';
    if (databaseModule.participantsDb.hasSpawnConsent?.(sessionId, userId) === true) return 'self';
    const member = transcriptTreeMemberId(databaseModule.sessionsDb.getSessionById(sessionId)?.jsonl_path);
    if (member !== null) return member === userId ? 'self' : 'other';
  } catch {
    /* unknown: never ownership */
  }
  return 'unknown';
}

type ResumeIdentity = { sharedResume: boolean; sharedParticipant: boolean };

/**
 * Whether this launch resumes a conversation another user created (qa condition 4):
 * the overlay manifest owner decides for an overlay, {@link resumedSessionCreator} for a
 * shared cwd. `sharedResume` (bridge) needs a shared writer and a determinable other
 * creator. `sharedParticipant`: the sender is recorded participant/shared_write, never
 * owner, whenever he is not the conversation's creator (R3, qa r2 #2) — a shared writer
 * or not, whatever the flag — so a non-creator never earns a spawn row or ownership.
 */
function resumeIdentityFor(
  sessionWorkspace: { isolation: string; sharedWriter?: boolean } | null,
  access: SessionWorkspaceAccess,
  resumeSessionId: string | null | undefined,
  userId: number | null,
): ResumeIdentity {
  if (!sessionWorkspace || !resumeSessionId || userId === null) return { sharedResume: false, sharedParticipant: false };
  if (sessionWorkspace.isolation === 'overlay') {
    const shared = access === 'session_writer' && sessionWorkspace.sharedWriter === true;
    return { sharedResume: shared, sharedParticipant: shared };
  }
  const creator = resumedSessionCreator(resumeSessionId, userId);
  const sharedResume = access === 'session_writer' && creator === 'other';
  return { sharedResume, sharedParticipant: creator !== 'self' };
}

function requiresCodexGrant(provider: unknown): boolean {
  return declaredCapabilitiesOf(provider)?.sharedResumeGrant === 'codex_transcript';
}

/**
 * ADR-272: another member's Codex chat this registered project writer may continue. `jsonlPath` is
 * null while no record of it is known (B-2147): the member has the right, the chat cannot be resumed yet.
 */
function codexSharedChat(sessionId: string | null, userId: number | null) {
  if (!sessionId || userId === null || !isSharedSessionWritingEnabled()) return null;
  try {
    const ownerId = databaseModule.participantsDb.resolveStrictSpawnOwnerUserId(sessionId);
    if (!ownerId || ownerId === userId || !isSharedSessionWriter(sessionId, userId)) return null;
    const row = databaseModule.sessionsDb.getSessionById(sessionId);
    if (!row || !requiresCodexGrant(row.provider) || row.session_id !== sessionId || !row.project_path) return null;
    const project = databaseModule.projectsDb.getProjectPath(row.project_path);
    if (!project || !databaseModule.projectsDb.isProjectWritableByUser(project.project_id, userId)) return null;
    return Object.freeze({ sessionId, userId, ownerId, projectPath: row.project_path, jsonlPath: row.jsonl_path || null });
  } catch {
    return null;
  }
}

/** Capture only trusted facts. Re-resolve the creator's binding and the writer's authority at hand-off. */
function codexSharedAuthority(
  grant: NonNullable<ReturnType<typeof codexSharedChat>>,
  workspace: ReturnType<typeof resolveSessionWorkspaceForLaunch> | null,
) {
  return () => {
    const { sessionId, userId, ownerId, projectPath, jsonlPath } = grant;
    const fresh = codexSharedChat(sessionId, userId);
    if (!workspace || fresh?.ownerId !== ownerId || fresh.projectPath !== projectPath || fresh.jsonlPath !== jsonlPath) {
      throw new Error('Shared conversation authorization changed.');
    }
    const ownerBinding = resolveSessionWorkspaceForLaunch({
      sessionId, projectPath, principalId: ownerId, access: 'owner',
      legacyEligible: Boolean(databaseModule.sessionWorkspaceModesDb.readLegacyEligibility(sessionId, projectPath, 'codex')),
    });
    if (workspace.logicalProjectPath !== projectPath || ownerBinding.cwd !== workspace.cwd
      || ownerBinding.isolation !== workspace.isolation || ownerBinding.generation !== workspace.generation) {
      throw new Error('Shared conversation workspace changed.');
    }
    return grant;
  };
}

/** Providers whose conversation a member can fork into one of his own (forkSessionAtMessage). */
const FORKABLE_PROVIDERS: ReadonlySet<string> = new Set(['claude', 'codex']);

/**
 * ADR-173 rev.3 P6 (decision 8): the pre-start refusal of a resume by a member other
 * than the conversation's creator on a provider without shared writing (and of a
 * supervised Claude turn, v1). No determinable creator keeps today's behaviour.
 * Returns the frame fields, or null when this rule does not refuse.
 */
export function sharedWritingUnsupportedRefusal(input: {
  provider: LLMProvider;
  resumeSessionId: string | null;
  userId: number | null;
  supervisedClaude: boolean;
  codexAuthorized?: boolean;
  /** B-2147: the member may continue it, but its record is not known. */
  codexRecordMissing?: boolean;
}): Parameters<typeof createNormalizedMessage>[0] | null {
  const { provider, resumeSessionId, userId } = input;
  // ADR-173 v1: the matrix (shared/harness-capabilities.contract.ts) names the harnesses whose
  // conversation only its creator may continue; the composer reads the same cell.
  const unsupported = sharedWritingOf(provider) === 'creator_only'
    || (provider === 'claude' && input.supervisedClaude)
    || (requiresCodexGrant(provider) && !input.codexAuthorized);
  if (!unsupported || !resumeSessionId || userId === null) return null;
  let creator: { userId: number; username: string } | undefined;
  try {
    creator = databaseModule.participantsDb.getOwnersBySessionIds([resumeSessionId])[0];
  } catch {
    creator = undefined;
  }
  if (!creator || creator.userId === userId) return null;
  return {
    kind: 'complete', provider, exitCode: 1, success: false, notStarted: true,
    code: input.codexRecordMissing ? 'shared_write_transcript_unavailable' : 'shared_writing_unsupported',
    ...(provider === 'dsh' ? { legacyCode: 'dsh_shared_session_unsupported' } : {}),
    error: input.codexRecordMissing ? 'The record of this conversation is not available.'
      : 'Only the member who started this conversation can continue it here.',
    creatorName: creator.username ?? null,
    canFork: FORKABLE_PROVIDERS.has(provider),
  };
}

/**
 * B-137 content-visibility gate for the realtime session paths that take a
 * client-supplied sessionId and expose a session's LIVE stream to the requesting
 * socket — the `check-session-status` mirror/attach/reconnect handler and the
 * `get-active-sessions` listing. Unlike the spawn guard there is no cwd on these
 * paths, so the session is resolved to its project_path (the sessions table) and
 * the SAME project-visibility predicate the spawn guard uses
 * (`isProjectPathVisibleToUser`) is applied: a public project's live session
 * stays visible to the team (the legitimate refreshed-tab / second-viewer case
 * the mirror exists for), while a private project's session is only
 * mirrored/attached/listed for a member (ADR-052).
 *
 * Under membership enforcement an existing projectless/unregistered session is
 * visible only to a consent-bearing spawn participant or recorded message
 * author. Unknown session ids and database errors fail closed.
 */
export function isSessionVisibleToUser(
  sessionId: string,
  userId: string | number | null
): boolean {
  if (!sessionId) {
    return true;
  }

  let session: ReturnType<typeof databaseModule.sessionsDb.getSessionById>;
  try {
    session = databaseModule.sessionsDb.getSessionById(sessionId);
  } catch {
    return false;
  }

  if (!session) return false;
  const projectPath = session.project_path ?? '';

  if (isProjectMembershipEnforced()) {
    try {
      if (!databaseModule.findOwningProject(projectPath)) {
        const numericUserId = toNumericUserId(userId);
        return numericUserId !== null && (
          databaseModule.participantsDb.isParticipant(sessionId, numericUserId)
          || databaseModule.messageAuthorsDb.isAuthor(sessionId, numericUserId)
        );
      }
    } catch {
      return false;
    }
  }

  return isProjectPathVisibleToUser(projectPath, userId);
}

/**
 * Dispatches a chat command to the handler that owns the resolved provider.
 *
 * Routing is provider-driven, not message-type-driven: when a command carries a
 * resume session id, the persisted provider for that session (looked up in the
 * database) overrides the message type chosen by the client. This prevents a
 * stale client provider selection from resuming, say, an antigravity session
 * through the Claude SDK — which would fail with "No conversation found".
 *
 * Globally disabled providers (T-864, shared/disabledProviders.ts) are refused
 * here — defence in depth behind the UI filtering. The check runs on the
 * RESOLVED target provider so it also covers a resume of a historical session
 * that belongs to a now-disabled provider (its transcript stays readable over
 * the REST history path; only new runs are blocked).
 *
 * Exported for unit tests.
 */

/**
 * GL-8 (ADR-062): reads the fleet flag that gates the GLM OpenCode carrier. The
 * SINGLE SOURCE OF TRUTH lives in server/opencode-cli.js (isOpenCodeCarrierEnabled);
 * this websocket module cannot import that CLI directly (it stays decoupled behind
 * dependency injection), so the identical predicate is duplicated here as a tiny
 * pure reader kept byte-aligned with the launcher's normalization. Default OFF: an
 * unset / blank / non-truthy flag NEVER enables the carrier, so a GLM `agent` turn
 * is not eligible and falls through to the unchanged (disabled/chat) path.
 *
 * Exported for unit tests.
 */
export function isOpenCodeCarrierEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env?.NASSAJ_OPENCODE_CARRIER;
  if (typeof raw !== 'string') {
    return false;
  }
  const normalized = raw.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on';
}

/**
 * GL-8: true when a command explicitly requests the governed AGENT mode
 * (`options.mode === 'agent'`). Absent/any-other value is the default CHAT mode,
 * so an untouched client payload keeps today's exact routing.
 */
function isAgentModeRequested(data: ChatIncomingMessage): boolean {
  const options = (data.options ?? {}) as { mode?: unknown };
  return options.mode === 'agent';
}

function hostedProvider(provider: string): provider is 'kimi' | 'deepseek' | 'glm' {
  return provider === 'kimi' || provider === 'deepseek' || provider === 'glm';
}

function mechanicallyCoordinatedCliProvider(provider: string): provider is 'codex' | 'opencode' {
  return provider === 'codex' || provider === 'opencode';
}

export function abortCliSupervisedTurn(
  supervisor: ChatWebSocketDependencies['cliTurnSupervisor'],
  provider: string | null,
  sessionId: string,
  userId: number | null,
  clientMsgId?: string,
): boolean {
  return Boolean(
    supervisor && provider && mechanicallyCoordinatedCliProvider(provider) && sessionId
    && supervisor.cancel({ provider, sessionId, userId, ...(clientMsgId ? { clientMsgId } : {}) }),
  );
}

/** Shared abort bridge: supervised HTTP turns are asked first; a false result
 * lets the caller preserve the legacy hosted-session abort path. */
export function abortHostedSupervisedTurn(
  supervisor: ChatWebSocketDependencies['hostedTurnSupervisor'],
  provider: string | null,
  sessionId: string,
  userId: number | null,
  clientMsgId?: string,
): boolean {
  return Boolean(
    supervisor
    && provider
    && (hostedProvider(provider) || provider === 'claude')
    && sessionId
    && supervisor.cancel({ provider, sessionId, userId, ...(clientMsgId ? { clientMsgId } : {}) }),
  );
}

export type OwnedProviderRun = { sessionId: string; provider: string; token: unknown };

/**
 * Authorization close frames. B-1327: such a close no longer cancels provider
 * work by itself — logout, account switch and token expiry leave runs alive for
 * reattachment; only administrative revocation (user-run-revocation.service)
 * stops them.
 */
export function isIdentityRevocationClose(code: number, reason: Buffer): boolean {
  return code === 4401 && reason?.toString() === 'identity_revoked';
}

/** Registrations (process monitor + supervised runs) this writer/socket owns. */
function listOwnedProviderRuns(
  writer: WebSocketWriter,
  rawWs: RealtimeClientConnection,
  dependencies: ChatWebSocketDependencies,
): OwnedProviderRun[] {
  return [
    ...(dependencies.getProviderRunsOwnedByWriter?.(writer, rawWs) ?? []),
    ...(writer.getRevocableRuns?.(rawWs) ?? []),
  ];
}

/** Rechecks an opaque ownership token immediately before an abort side effect. */
function isOwnedProviderRunCurrent(
  writer: WebSocketWriter,
  rawWs: RealtimeClientConnection,
  dependencies: ChatWebSocketDependencies,
  run: OwnedProviderRun,
): boolean {
  return writer.isRevocableRunCurrent?.(run, rawWs) === true
    || dependencies.isProviderRunOwnershipCurrent?.(run, writer, rawWs) === true;
}

/**
 * Hands one owned run to its provider's abort bridge. The result is the
 * bridge's own verdict (true = a live run was signalled), never assumed.
 */
export function requestProviderAbort(
  dependencies: ChatWebSocketDependencies,
  run: OwnedProviderRun,
  userId: number | null,
  rawWs: RealtimeClientConnection,
): boolean | Promise<boolean> {
  if (abortHostedSupervisedTurn(dependencies.hostedTurnSupervisor, run.provider, run.sessionId, userId)) return true;
  if (abortCliSupervisedTurn(dependencies.cliTurnSupervisor, run.provider, run.sessionId, userId)) return true;
  switch (run.provider) {
    case 'claude':
      return Promise.resolve()
        .then(() => dependencies.abortClaudeSDKSession(run.sessionId, rawWs))
        .then((result) => (typeof result === 'boolean' ? result : result?.aborted === true))
        .catch((error: unknown) => {
          console.error('[ERROR] Failed to abort Claude run', {
            sessionId: run.sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
          return false;
        });
    case 'codex': return dependencies.abortCodexSession(run.sessionId) === true;
    case 'agy':
    case 'antigravity': return dependencies.abortAntigravitySession(run.sessionId) === true;
    case 'opencode': return dependencies.abortOpenCodeSession(run.sessionId) === true;
    case 'glm': return dependencies.abortGlmSession(run.sessionId) === true;
    case 'dsh': return dependencies.abortDshSession?.(run.sessionId) === true;
    default:
      console.warn('[WARN] No abort bridge for provider run', {
        provider: run.provider,
        sessionId: run.sessionId,
      });
      return false;
  }
}

/**
 * T-1854 (qa M4): aborts the provider run registered under `sessionId` only
 * when THIS writer (the run fence) owns that registration. false = nothing
 * owned yet (the provider has not registered) — the fence retries later.
 */
export function abortProviderRun(
  writer: WebSocketWriter,
  dependencies: ChatWebSocketDependencies,
  sessionId: string,
): boolean | Promise<boolean> {
  const rawWs = writer.ws;
  const run = listOwnedProviderRuns(writer, rawWs, dependencies).find((candidate) => (
    candidate.sessionId === sessionId && isOwnedProviderRunCurrent(writer, rawWs, dependencies, candidate)
  ));
  if (!run) return false;
  return requestProviderAbort(dependencies, run, toNumericUserId(writer.userId), rawWs);
}

/** Providers that may declare a spawn-key -> durable-id handover (allow-list). */
const SESSION_HANDOVER_RULES = Object.freeze({
  antigravity: Object.freeze({ spawnKey: AGY_SPAWN_KEY_PATTERN, durableId: AGY_BRAIN_ID_PATTERN }),
});

type SessionWorkspaceBindingInput = {
  downstreamWriter: WebSocketWriter;
  sessionWorkspace: ReturnType<typeof resolveSessionWorkspaceForLaunch>;
  logicalProjectPath: string;
  launchKey: string | null;
  principalId: string | number | null;
  principalUserId: number | null;
  targetProvider: LLMProvider;
  echo: Record<string, string>;
  /** Present only for providers on the handover allow-list. */
  brainDirForUser: ((userId: number | null) => string) | null;
};

/**
 * Loads the brain-dir resolver only for handover providers: its isolation
 * imports must not ride along into every launch (or every mocked harness).
 */
async function loadHandoverBrainDirResolver(
  provider: string,
): Promise<((userId: number | null) => string) | null> {
  if (!Object.hasOwn(SESSION_HANDOVER_RULES, provider)) return null;
  try {
    const { getAgyBrainDir } = await import('@/modules/providers/list/antigravity/agy-brain-dir.js');
    return getAgyBrainDir;
  } catch (error) {
    // Fail closed: without a resolver every handover is refused and the
    // provider keeps its launch id, which stays resumable.
    console.error('Session handover brain-dir resolver unavailable', {
      provider,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * Binds the provider's first announced session id to this launch's workspace
 * (overlay alias + ledger row, or a shared ledger row) before the client sees
 * it. A second, different identity is refused unless it arrives as the
 * announcement of an ACCEPTED declared handover (`requestSessionHandover`).
 */
function withSessionWorkspaceBinding(input: SessionWorkspaceBindingInput): WebSocketWriter {
  const { downstreamWriter, sessionWorkspace, targetProvider } = input;
  const workspaceModesRepository = databaseModule.sessionWorkspaceModesDb;
  let workspaceBindFailed = false;
  let boundProviderSessionId: string | null = null;
  let boundGeneration: string | null = null;
  const handover = createSessionHandoverGate({
    provider: targetProvider,
    isolation: sessionWorkspace.isolation === 'overlay' ? 'overlay' : 'legacy_shared',
    logicalProjectPath: sessionWorkspace.logicalProjectPath,
    launchKey: input.launchKey,
    principalId: input.principalId,
    principalUserId: input.principalUserId,
    launchStartedAtMs: Date.now(),
    boundSessionId: () => (workspaceBindFailed ? null : boundProviderSessionId),
    rules: SESSION_HANDOVER_RULES,
    brainDirForUser: input.brainDirForUser ?? (() => {
      throw new Error('provider has no handover brain store');
    }),
    rekeyLedger: (ledger) => workspaceModesRepository.rekeyForHandover(ledger),
    rebindWorkspace: typeof sessionWorkspacesModule.rebindSessionWorkspace === 'function'
      ? (rebind) => sessionWorkspacesModule.rebindSessionWorkspace(rebind)
      : undefined,
  });

  const annotate = (frame: Record<string, unknown>, generation: string | null) => (
    sessionWorkspace.isolation === 'legacy_shared'
      ? { ...frame, workspaceIsolation: 'legacy_shared' }
      : { ...frame, workspaceGeneration: generation }
  );

  const bindFirst = (frame: Record<string, unknown>, sessionId: string): Record<string, unknown> => {
    if (sessionWorkspace.isolation === 'legacy_shared') {
      workspaceModesRepository.markShared(sessionId, sessionWorkspace.logicalProjectPath, targetProvider);
    } else {
      const boundWorkspace = bindSessionWorkspace({
        projectPath: input.logicalProjectPath,
        launchKey: input.launchKey!,
        sessionId,
        principalId: input.principalId,
      });
      workspaceModesRepository.markOverlay(sessionId, boundWorkspace.logicalProjectPath, targetProvider);
      boundGeneration = boundWorkspace.generation;
    }
    boundProviderSessionId = sessionId;
    return annotate(frame, boundGeneration);
  };

  /** null = drop the frame (an already-announced identity). */
  const sessionCreatedFrame = (
    frame: Record<string, unknown>,
    sessionId: string,
  ): Record<string, unknown> | null => {
    if (!boundProviderSessionId) return bindFirst(frame, sessionId);
    const accepted = handover.accepted();
    if (accepted && accepted.to === sessionId) {
      // The handover announcement goes out exactly once; replays are dropped.
      if (accepted.forwarded) return null;
      accepted.forwarded = true;
      return annotate({ ...frame, parentSessionId: accepted.from }, accepted.generation ?? boundGeneration);
    }
    if (sessionId === boundProviderSessionId || sessionId === accepted?.from) return null;
    throw new Error('provider emitted conflicting session identities for one launch');
  };

  return transparentWriterWith(downstreamWriter, {
    send: (payload: unknown): void => {
      if (workspaceBindFailed) return;
      let forwardedPayload = payload;
      try {
        if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
          const frame = payload as Record<string, unknown>;
          const emittedSessionId = typeof frame.sessionId === 'string'
            ? frame.sessionId
            : (typeof frame.newSessionId === 'string' ? frame.newSessionId : '');
          if (frame.kind === 'session_created' && emittedSessionId) {
            const next = sessionCreatedFrame(frame, emittedSessionId);
            if (!next) return;
            forwardedPayload = next;
          }
        }
        downstreamWriter.send(forwardedPayload);
      } catch (error) {
        workspaceBindFailed = true;
        console.error('Failed to bind provider session to its isolated workspace', {
          provider: targetProvider,
          error: error instanceof Error ? error.message : String(error),
        });
        downstreamWriter.send(createNormalizedMessage({
          kind: 'complete', provider: targetProvider, exitCode: 1, success: false,
          code: 'session_workspace_bind_failed', notStarted: false,
          error: 'The provider session could not be bound to its isolated workspace.',
          ...input.echo,
        }));
      }
    },
    /**
     * Synchronous verdict for a provider's declared identity swap. On
     * acceptance the workspace binding already follows `to`; the provider then
     * adopts its records and announces `to` (see sessionCreatedFrame).
     */
    requestSessionHandover: (request: { from?: unknown; to?: unknown; spawnStartedAtMs?: unknown }) => {
      if (workspaceBindFailed) return { accepted: false, reason: 'workspace_bind_failed' };
      const verdict = handover.request(request);
      const accepted = handover.accepted();
      if (verdict.accepted && accepted) boundProviderSessionId = accepted.to;
      return verdict;
    },
  });
}

/**
 * Reads the per-turn coordination request from the same options envelope as
 * composer mode. Absence uses the product default (`delegate`); an explicit
 * unknown value still fails closed to `direct`.
 */
function readCoordinationLevel(data: ChatIncomingMessage): CoordinationLevel {
  const options = (data.options ?? {}) as { coordinationLevel?: unknown };
  return normalizeCoordinationLevel(options.coordinationLevel);
}

function withCoordinationMetadata(
  monitor: ReturnType<typeof createTurnMonitor>,
  writer: WebSocketWriter,
  data: ChatIncomingMessage,
  principalId: string | number | null,
  knownSessionId: string | null,
  provider: string,
  coordinationLevel: CoordinationLevel,
): WebSocketWriter {
  const options = (data.options ?? {}) as { clientMsgId?: unknown };
  const clientMsgId = normalizeBoundedOptionalText(options.clientMsgId, 128);
  const userId = toNumericUserId(principalId);
  let boundSessionId: string | null = null;
  // ADR-239 §4: the per-turn claimed → started transition (and mention resolution).
  const startedTurn = createStartedTurnAcceptor(databaseModule.messageCoordinationDb);
  const bind = (sessionId: string | null): void => {
    if (boundSessionId || !sessionId || !clientMsgId || userId == null) return;
    if (databaseModule.messageCoordinationDb?.bindSession(clientMsgId, userId, sessionId, provider) === true) {
      boundSessionId = sessionId;
    }
  };
  return transparentWriterWithSend(writer, (payload: unknown): void => {
    if (!payload || typeof payload !== 'object') {
      writer.send(payload);
      return;
    }
    const event = payload as Record<string, unknown>;
    const matchesTurn = (!Object.hasOwn(event, 'clientMsgId') || event.clientMsgId === clientMsgId)
      && (!Object.hasOwn(event, 'provider') || event.provider === provider)
      && (!knownSessionId || !event.sessionId || event.sessionId === knownSessionId)
      && (!boundSessionId || !event.sessionId || event.sessionId === boundSessionId)
      && (!event.actualSessionId || event.actualSessionId === (boundSessionId ?? knownSessionId))
      && (!event.newSessionId || !event.sessionId || event.newSessionId === event.sessionId);
    const isTerminalEvent = event.kind === 'complete' || event.kind === 'error';
    if (matchesTurn) monitor.observe(event, clientMsgId);
    const provesNotStarted = event.notStarted === true || event.code === 'session_busy';
    const enriched = {
      ...event,
      ...(Object.hasOwn(event, 'coordinationLevel') ? {} : { coordinationLevel }),
      ...(event.code === 'session_busy' && event.notStarted !== true ? { notStarted: true } : {}),
      ...(isTerminalEvent ? { sameClientMsgIdRetryable: provesNotStarted } : {}),
    };
    try {
      if (matchesTurn) bind(knownSessionId);
      if (matchesTurn && event.kind === 'session_created') {
        bind(normalizeBoundedOptionalText(event.sessionId ?? event.newSessionId, 256));
      }
      if (matchesTurn && clientMsgId && userId != null) {
        // Claude acceptance comes from raw trusted SDK model frames, never synthetic normalized text.
        if (provider !== 'claude' && boundSessionId && isModelActivityFrame(event)) {
          startedTurn.accept({ clientMsgId, userId, provider, sessionId: boundSessionId });
        }
        if (isTerminalEvent && (boundSessionId || provesNotStarted || !knownSessionId)) {
          const durableVerdict = clientMsgId && !Object.hasOwn(enriched, 'clientMsgId')
            ? { ...enriched, clientMsgId }
            : enriched;
          const codexUserProof = provider === 'codex' && event.kind === 'complete' ? readCodexCompletionProof(event) : undefined;
          databaseModule.messageCoordinationDb?.recordVerdict?.(
            { clientMsgId, userId, provider, sessionId: boundSessionId ?? knownSessionId },
            provesNotStarted ? 'not_started' : 'terminal',
            codexUserProof ? { ...durableVerdict, codexUserProof } : durableVerdict,
          );
          startedTurn.settle();
        }
      }
    } catch (error) {
      // B-726/B-727: coordination metadata is a replay sidecar, never the
      // transport itself. A legacy DB missing its newly-added lifecycle columns
      // must not swallow model activity or the terminal complete/error frame;
      // otherwise process teardown invents a false silent-stop error.
      console.error('Failed to persist message coordination metadata', {
        clientMsgId,
        eventKind: event.kind,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      const { codexUserProof: _privateCodexProof, ...publicEvent } = enriched as typeof enriched & { codexUserProof?: unknown };
      writer.send(publicEvent);
    }
  });
}

/**
 * ADR-280 §6: the one step that tells the relay a member's turn was accepted, for every
 * provider; null when there is nothing to release (a new session, or no person behind the
 * turn: a scheduled message, the agent API, a relayed delivery). Runs once; never throws.
 */
function peerReleaseStep(
  dependencies: ChatWebSocketDependencies, sessionId: string | null, principal: unknown,
): (() => void) | null {
  const release = dependencies.releasePeerDeliveries;
  if (!release || !sessionId || mentionOriginForPrincipal(principal) === null) return null;
  const turnStartedAtMs = Date.now();
  let done = false;
  return () => {
    if (done) return;
    done = true;
    try {
      release(sessionId, principal, turnStartedAtMs);
    } catch (error) {
      console.error('peer_release_failed', { sessionId, error: error instanceof Error ? error.name : 'unknown' });
    }
  };
}

/** Runs `onAccepted` at the turn's first model activity frame. */
function withAcceptedTurn(writer: WebSocketWriter, onAccepted: () => void): WebSocketWriter {
  return transparentWriterWithSend(writer, (payload: unknown): void => {
    if (payload && typeof payload === 'object' && isModelActivityFrame(payload)) onAccepted();
    writer.send(payload);
  });
}

/**
 * T-1295 — صدى هوية الجولة التي ولّدها العميل (`options.clientMsgId`).
 *
 * يُنشَر بـ`...` على حمولات **الرفض قبل الإقلاع** الصادرة من هذه الطبقة: مزوّد
 * مُعطَّل، ومشروع غير مرئي. هاتان الحمولتان `kind:'complete'` بـ`success:false`،
 * ولولا الصدى لبقي إدخال صندوق الصادر معلَّقاً إلى الأبد — الرسالة رُفضت ولن
 * يصل عنها حكمٌ آخر أبداً.
 *
 * كائن لا سلسلة: عميلٌ لم يُرسل الحقل يُنتج `{}`، فالحمولة تبقى كما هي حرفياً.
 */
function clientMsgIdEcho(data: ChatIncomingMessage): Record<string, string> {
  const options = (data.options ?? {}) as { clientMsgId?: unknown };
  return typeof options.clientMsgId === 'string' && options.clientMsgId
    ? { clientMsgId: options.clientMsgId }
    : {};
}

/** Capture only bounded command identifiers, never the socket's mutable writer identity. */
/**
 * B-1298(b): the only provider error codes allowed to reach the client from a
 * rejected run. An allowlist guarantees no provider message, URL or key can ever be
 * echoed through this field — an unknown value is dropped rather than forwarded.
 */
const CLIENT_SAFE_PROVIDER_ERROR_CODES: ReadonlySet<string> = new Set([
  'provider_auth_failed',
  'provider_context_overflow',
]);

/** Extracts a client-safe provider error code from a rejected run, else null. */
function readProviderErrorCode(error: unknown): string | null {
  if (!error || typeof error !== 'object' || !('providerErrorCode' in error)) return null;
  const code = (error as { providerErrorCode?: unknown }).providerErrorCode;
  return typeof code === 'string' && CLIENT_SAFE_PROVIDER_ERROR_CODES.has(code) ? code : null;
}

function readFailedCommandIdentity(data: ChatIncomingMessage): Record<string, string> | null {
  const type = data.type;
  if (typeof type !== 'string' || !Object.hasOwn(COMMAND_TYPE_TO_PROVIDER, type)) return null;
  if (!data.options || typeof data.options !== 'object' || Array.isArray(data.options)
    || (data.command !== undefined && typeof data.command !== 'string')) return null;
  const id = data.options.clientMsgId;
  if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(id)) return null;
  const sessionId = readResumeSessionId(data);
  if (sessionId && !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/.test(sessionId)) return null;
  return {
    clientMsgId: id,
    provider: COMMAND_TYPE_TO_PROVIDER[type],
    ...(sessionId ? { sessionId } : {}),
  };
}

/**
 * ‏B-553/م1 — الحمولات التي يُبنى عليها حكمُ صندوق الصادر، ولا شيء غيرها.
 *
 * ‏`session_created` قبولٌ مؤكَّد (الجولة بدأت والرسالة في سجلّها)، و`complete`
 * و`error` حكمان نهائيان. أما نشاط النموذج الحي (نص/تفكير/نداء أداة) فهو دليل
 * الاستجابة الأول: يحتاجه العميل لربط زمن أول استجابة بالرسالة التي أطلقت هذه
 * الجولة، لا بالتخمين من ترتيب السجل. لا نوسم صدى المستخدم ولا `tool_result`؛
 * فهما ليسا بداية استجابة من النموذج.
 */
const OUTBOX_VERDICT_KINDS: ReadonlySet<string> = new Set([
  'session_created',
  'complete',
  'error',
]);

/**
 * Whether a live frame proves that the model has started this turn.
 *
 * Codex does not emit `stream_delta`: its first observable output can be an
 * `item` normalized as assistant `text`, `thinking`, or `tool_use`.  Limiting
 * the turn identity to deltas made the browser fall back to transcript order
 * and associate historical replies with the latest prompt.  Keep this check
 * deliberately allow-listed: a user echo and a tool result must never start a
 * response timer.
 */
export function isModelActivityFrame(payload: { kind?: unknown; role?: unknown }): boolean {
  const kind = String(payload.kind ?? '');
  if (kind === 'stream_delta' || kind === 'thinking' || kind === 'tool_use') {
    return true;
  }
  if (kind === 'text') {
    return payload.role === 'assistant';
  }

  // Legacy/raw provider frames that have not crossed a sessions adapter yet.
  // They are named assistant artifacts, unlike a `tool_result` or user echo.
  return kind === 'agent_message' || kind === 'commentary' || kind === 'reasoning' || kind === 'tool';
}

// B-553/م1: per-run writer wrappers (clientMsgId echo and friends) use
// transparentWriterWithSend from writer-proxy.ts — one Proxy definition.
export function withClientMsgIdEcho(writer: WebSocketWriter, data: ChatIncomingMessage): WebSocketWriter {
  const echo = clientMsgIdEcho(data);
  if (!echo.clientMsgId) {
    return writer;
  }
  return transparentWriterWithSend(writer, (payload: unknown): void => {
    if (
      payload
      && typeof payload === 'object'
      && (
        OUTBOX_VERDICT_KINDS.has(String((payload as { kind?: unknown }).kind))
        || isModelActivityFrame(payload as { kind?: unknown; role?: unknown })
      )
      && !(payload as { clientMsgId?: unknown }).clientMsgId
    ) {
      writer.send({ ...(payload as Record<string, unknown>), ...echo });
      return;
    }
    writer.send(payload);
  });
}

/** True for a frame proving the send never started (e.g. refused as session_busy). */
function isNotStartedFrame(frame: Record<string, unknown>): boolean {
  return frame.notStarted === true || frame.code === 'session_busy';
}

function frameSessionId(frame: Record<string, unknown>): string | null {
  const id = frame.sessionId ?? frame.newSessionId;
  return typeof id === 'string' && id ? id : null;
}

/**
 * T-2093 (ADR-TURN-SCOPED-CONTROL): stamps `turnKey` (the clientMsgId that
 * started this turn) on every frame of the run, mirrors included through the
 * normal fan-out, and keeps the active-turn registry entry for the session.
 * The entry is added on the turn's first accepted frame and only while the
 * session has none (never overwritten: a busy send or a steer cannot take it),
 * and removed by this same turn alone —
 * on its `complete` or when the dispatch ends (`release`). A send without a
 * clientMsgId is returned untouched.
 */
export function withTurnKey(
  writer: WebSocketWriter,
  data: ChatIncomingMessage,
  principalId: string | number | null,
  registry: ActiveTurnRegistry,
): { writer: WebSocketWriter; release(): void } {
  const options = (data.options ?? {}) as { clientMsgId?: unknown };
  const turnKey = readTurnKey(options.clientMsgId);
  if (!turnKey) return { writer, release: () => undefined };
  const starterUserId = toNumericUserId(principalId);
  const turn = { sessionId: null as string | null, ended: false };
  const register = (sessionId: string | null): void => {
    if (turn.ended || turn.sessionId || !sessionId) return;
    if (registry.register({ sessionId, turnKey, starterUserId, writer })) turn.sessionId = sessionId;
  };
  const release = (): void => {
    turn.ended = true;
    if (turn.sessionId) registry.release(turn.sessionId, turnKey);
  };
  // No eager registration for a resumed session: the entry is added on the
  // turn's first accepted frame, so a send refused as session_busy never holds it.
  const stamped = transparentWriterWithSend(writer, (payload: unknown): void => {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      writer.send(payload);
      return;
    }
    const frame = payload as Record<string, unknown>;
    if (!isNotStartedFrame(frame)) register(frameSessionId(frame));
    writer.send(Object.hasOwn(frame, 'turnKey') ? frame : { ...frame, turnKey });
    if (frame.kind === 'complete' && turn.sessionId && frameSessionId(frame) === turn.sessionId) release();
  });
  return { writer: stamped, release };
}

function normalizeBoundedOptionalText(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) return null;
  const normalized = value.trim();
  return normalized || null;
}

function readOwnEnumerableDataValue(payload: object, field: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(payload, field);
  return descriptor?.enumerable && 'value' in descriptor ? descriptor.value : undefined;
}

function shadowErrorCode(error: unknown): string {
  try {
    if (!error || typeof error !== 'object') return 'SHADOW_ACCEPT_FAILED';
    const descriptor = Object.getOwnPropertyDescriptor(error, 'code');
    const code = descriptor && 'value' in descriptor ? descriptor.value : null;
    return typeof code === 'string'
      && code.length > 0
      && code.length <= 128
      && /^[A-Z0-9_:-]+$/.test(code)
      ? code
      : 'SHADOW_ACCEPT_FAILED';
  } catch {
    return 'SHADOW_ACCEPT_FAILED';
  }
}

function readOwnBoundedString(value: object, field: string, maxLength: number): string | undefined {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, field);
    return descriptor && 'value' in descriptor
      && typeof descriptor.value === 'string'
      && descriptor.value.length <= maxLength
      ? descriptor.value
      : undefined;
  } catch {
    return undefined;
  }
}

function readOwnMethod<T extends (...args: never[]) => unknown>(
  value: object,
  field: string,
): T | null {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, field);
    return descriptor && 'value' in descriptor && typeof descriptor.value === 'function'
      ? descriptor.value.bind(value) as T
      : null;
  } catch {
    return null;
  }
}

type ActiveShadowObservation = {
  shadow: UniversalConversationShadowHook;
  principalId: string | number | null;
  conversationId?: string;
  runId?: string;
  markLegacyDispatchStarted: (() => void) | null;
  finishLegacyDispatch: (() => void) | null;
  recordLegacyFailure: ((code: string) => void) | null;
};

const activeShadowByWriter = new WeakMap<object, ActiveShadowObservation>();

function recordShadowFailureSafely(
  shadow: UniversalConversationShadowHook,
  input: Parameters<UniversalConversationShadowHook['recordHookFailure']>[0],
): void {
  try {
    shadow.recordHookFailure(input);
  } catch {
    // Metrics are subordinate to the legacy path; even an injected faulty
    // metrics implementation cannot turn a successful dispatch into a failure.
  }
}

async function runLegacyProviderCallWithShadow(
  writer: WebSocketWriter,
  call: () => Promise<unknown>,
): Promise<void> {
  // T-1854 (I4): last check before the provider owns the turn. The revoked
  // fence already sent its single terminal frame, so nothing more is emitted.
  if ((writer as FencedWriter).runFenceRevoked === true) return;
  const active = activeShadowByWriter.get(writer);
  if (active?.markLegacyDispatchStarted) {
    try {
      active.markLegacyDispatchStarted();
    } catch {
      recordShadowFailureSafely(active.shadow, {
        principalId: active.principalId,
        phase: 'observe',
        code: 'SHADOW_DISPATCH_MARK_FAILED',
        conversationId: active.conversationId,
        runId: active.runId,
      });
    }
  }
  try {
    await call();
  } catch (error) {
    if (active?.recordLegacyFailure) {
      try {
        active.recordLegacyFailure('LEGACY_PROVIDER_THROW_WITHOUT_VERDICT');
      } catch {
        recordShadowFailureSafely(active.shadow, {
          principalId: active.principalId,
          phase: 'observe',
          code: 'SHADOW_PROVIDER_FAILURE_RECORDING_FAILED',
          conversationId: active.conversationId,
          runId: active.runId,
        });
      }
    }
    throw error;
  } finally {
    if (active?.finishLegacyDispatch) {
      try {
        active.finishLegacyDispatch();
      } catch {
        recordShadowFailureSafely(active.shadow, {
          principalId: active.principalId,
          phase: 'observe',
          code: 'SHADOW_DISPATCH_FINISH_FAILED',
          conversationId: active.conversationId,
          runId: active.runId,
        });
      }
    }
  }
}

/**
 * Starts the optional Phase-0 shadow acceptance before legacy dispatch and
 * observes only safe response envelopes. Every failure is isolated: the exact
 * writer supplied by the legacy path is returned when shadow recording fails.
 */
export function withUniversalConversationShadow(
  messageType: string,
  data: ChatIncomingMessage,
  writer: WebSocketWriter,
  principalId: string | number | null,
  dependencies: ChatWebSocketDependencies,
): WebSocketWriter {
  const shadow = dependencies.universalConversationShadow;
  if (!shadow) return writer;
  try {
    if (!shadow.isEnabled()) return writer;
  } catch {
    recordShadowFailureSafely(shadow, {
      principalId,
      phase: 'accept',
      code: 'SHADOW_ENABLEMENT_CHECK_FAILED',
    });
    return writer;
  }

  const requestedProvider = COMMAND_TYPE_TO_PROVIDER[messageType];
  if (!requestedProvider) return writer;
  const legacySessionId = readResumeSessionId(data);
  const selectedProvider = legacySessionId
    ? dependencies.getSessionProvider(legacySessionId) ?? requestedProvider
    : requestedProvider;
  const options = (data.options ?? {}) as {
    clientMsgId?: unknown;
    cwd?: unknown;
    model?: unknown;
  };
  const clientMsgId = normalizeBoundedOptionalText(options.clientMsgId, 128);
  if (!clientMsgId) {
    recordShadowFailureSafely(shadow, {
      principalId,
      phase: 'accept',
      code: 'MISSING_CLIENT_MSG_ID',
    });
    return writer;
  }
  let authorization: TrustedShadowAuthorization | null = null;
  try {
    authorization = dependencies.authorizeUniversalConversationShadow?.({
      principalId,
      clientMsgId,
      requestedProvider: selectedProvider,
      requestedLegacySessionId: legacySessionId,
      requestedProjectPath: normalizeBoundedOptionalText(options.cwd, 8_192),
    }) ?? null;
  } catch {
    recordShadowFailureSafely(shadow, {
      principalId,
      phase: 'accept',
      code: 'SHADOW_AUTHORIZER_FAILED',
    });
    return writer;
  }
  if (!authorization) {
    recordShadowFailureSafely(shadow, {
      principalId,
      phase: 'accept',
      code: 'UNVERIFIED_SHADOW_AUTHORIZATION',
    });
    return writer;
  }

  try {
    const handle = shadow.beginLegacyTurn({
      principalId,
      clientMsgId,
      requestedProvider: selectedProvider,
      requestedModel: normalizeBoundedOptionalText(options.model, 128),
      command: data.command ?? '',
      authorization,
    });
    if (!handle || typeof handle !== 'object') return writer;
    const observeLegacyPayload = readOwnMethod<(
      payload: unknown,
      attestation?: TrustedLegacySessionAttestation | null,
      context?: { preInspectionFailed?: boolean },
    ) => void>(handle, 'observeLegacyPayload');
    if (!observeLegacyPayload) return writer;
    const active: ActiveShadowObservation = {
      shadow,
      principalId,
      conversationId: readOwnBoundedString(handle, 'conversationId', 128),
      runId: readOwnBoundedString(handle, 'runId', 128),
      markLegacyDispatchStarted: readOwnMethod<() => void>(handle, 'markLegacyDispatchStarted'),
      finishLegacyDispatch: readOwnMethod<() => void>(handle, 'finishLegacyDispatch'),
      recordLegacyFailure: readOwnMethod<(code: string) => void>(handle, 'recordLegacyFailure'),
    };

    const observed = transparentWriterWithSend(writer, (payload: unknown): void => {
      // T-2095: the live-only checkpoint frame follows the turn's terminal frame
      // and is not conversation output, so it is never shadow evidence.
      if (isTurnCheckpointFrame(payload)) {
        writer.send(payload);
        return;
      }
      let attestation: TrustedLegacySessionAttestation | null = null;
      let preInspectionFailed = false;
      try {
        if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
          const kind = normalizeBoundedOptionalText(
            readOwnEnumerableDataValue(payload, 'kind'),
            64,
          );
          const emittedSessionId = normalizeBoundedOptionalText(
            readOwnEnumerableDataValue(payload, 'sessionId'),
            512,
          ) ?? normalizeBoundedOptionalText(
            readOwnEnumerableDataValue(payload, 'newSessionId'),
            512,
          );
          if (authorization.kind === 'resume' && kind === 'session_created' && emittedSessionId) {
            try {
              attestation = dependencies.attestUniversalConversationLegacySession?.({
                authorization,
                provider: selectedProvider,
                legacySessionId: emittedSessionId,
              }) ?? null;
            } catch {
              recordShadowFailureSafely(shadow, {
                principalId,
                phase: 'observe',
                code: 'SHADOW_ATTESTER_FAILED',
                conversationId: active.conversationId,
                runId: active.runId,
              });
            }
          }
        }
      } catch {
        preInspectionFailed = true;
        recordShadowFailureSafely(shadow, {
          principalId,
          phase: 'observe',
          code: 'SHADOW_PRE_INSPECTION_FAILED',
          conversationId: active.conversationId,
          runId: active.runId,
        });
      }
      try {
        observeLegacyPayload(payload, attestation, { preInspectionFailed });
      } catch {
        recordShadowFailureSafely(shadow, {
          principalId,
          phase: 'observe',
          code: 'SHADOW_OBSERVER_FAILED',
          conversationId: active.conversationId,
          runId: active.runId,
        });
      } finally {
        writer.send(payload);
      }
    });
    activeShadowByWriter.set(observed, active);
    return observed;
  } catch (error) {
    const code = shadowErrorCode(error);
    recordShadowFailureSafely(shadow, {
      principalId,
      phase: 'accept',
      code,
    });
    console.warn('[universal-conversation-shadow] acceptance isolated from legacy dispatch', {
      code,
    });
    return writer;
  }
}

/** A refusal the credential gate (or its absence) produced for one turn. */
type CredentialRefusal = { code: string; payload: Record<string, unknown> | null; message: string };

/** The inputs of one turn's credential admission (entry and dequeue use the same). */
type CredentialTurn = {
  provider: string; mode: 'chat' | 'agent'; model: string | null; sessionId: string | null;
  requestedCredentialId?: string | null;
  storedRequest?: boolean;
};

/**
 * The credential this turn asks for, or null, and whether it was stored earlier: the one a scheduled message stored (ADR-273 M5, a
 * server-only Symbol key a client's JSON cannot set), else the client's `credentialId` (§3.3,
 * ignored while NASSAJ_MULTI_CREDENTIALS is off).
 */
function credentialRequestOf(data: ChatIncomingMessage): Pick<CredentialTurn, 'requestedCredentialId' | 'storedRequest'> {
  const options = data.options as Record<PropertyKey, unknown> | undefined;
  const stored = options?.[STORED_CREDENTIAL_REQUEST];
  return typeof stored === 'string' && stored
    ? { requestedCredentialId: stored, storedRequest: true }
    : { requestedCredentialId: storedCredentialRequest(options?.credentialId), storedRequest: false };
}

/** The typed refusal a credential decision threw; any other error propagates. */
function credentialRefusalOf(error: unknown): CredentialRefusal {
  const refusal = credentialTurnRefusalOf(error);
  if (!refusal) throw error;
  return { code: refusal.code, payload: refusal.credential, message: refusal.message };
}

/** The client's engine for the gate (a Claude turn), or null. */
function clientEngineOf(data: ChatIncomingMessage): string | null {
  const engine = (data.options as { engineProvider?: unknown } | undefined)?.engineProvider;
  return typeof engine === 'string' ? engine : null;
}

/**
 * Runs the credential gate for one turn: the refusal to send, or the admission
 * the launcher consumes (ADR-273 P1-L2). An unwired gate refuses (fail closed,
 * qa M1); any error other than a typed credential refusal propagates.
 */
function admitChatCredentialTurn(
  dependencies: ChatWebSocketDependencies,
  data: ChatIncomingMessage,
  principalId: string | number | null,
  turn: CredentialTurn,
): { refusal: CredentialRefusal | null; admission: unknown } {
  if (typeof dependencies.admitCredentialTurn !== 'function') {
    console.error('[chat-websocket] credential gate is not wired; refusing the turn');
    return {
      admission: null,
      refusal: {
        code: 'credential_gate_unavailable',
        payload: null,
        message: 'This server cannot check your provider account right now, so nothing was started.',
      },
    };
  }
  try {
    const admission = dependencies.admitCredentialTurn({ actor: principalId, ...turn, clientEngine: clientEngineOf(data) });
    dependencies.auditRunRedactionWarning?.({ userId: principalId, provider: turn.provider, sessionId: turn.sessionId });
    return { refusal: null, admission };
  } catch (error) {
    return { refusal: credentialRefusalOf(error), admission: null };
  }
}

/** The refusal of one turn's credential gate, or null when it is admitted. */
function credentialTurnRefusal(
  dependencies: ChatWebSocketDependencies,
  data: ChatIncomingMessage,
  principalId: string | number | null,
  turn: CredentialTurn,
): CredentialRefusal | null {
  return admitChatCredentialTurn(dependencies, data, principalId, turn).refusal;
}

/**
 * Re-admits a waiting turn at dequeue against its entry admission (ADR-273
 * P1-L2): the handle the launcher consumes, or the refusal. Nothing admitted at
 * entry (a stub gate) has nothing to re-admit.
 */
function readmitChatCredentialTurn(
  dependencies: ChatWebSocketDependencies,
  data: ChatIncomingMessage,
  principalId: string | number | null,
  turn: CredentialTurn,
  admitted: unknown,
): { refusal: CredentialRefusal | null; admission: unknown } {
  if (!admitted) return { refusal: null, admission: admitted };
  try {
    return {
      refusal: null,
      admission: dependencies.admitCredentialTurn({ actor: principalId, ...turn, clientEngine: clientEngineOf(data), admitted }),
    };
  } catch (error) {
    return { refusal: credentialRefusalOf(error), admission: null };
  }
}

/** The admitted handle a launcher's options carry, or null (a stub gate admits nothing). */
const credentialHandleOf = (options: Record<PropertyKey, unknown>): CredentialHandle | null =>
  (options[CREDENTIAL_HANDLE] as CredentialHandle | undefined) ?? null;

/**
 * ADR-273 §3.3: pins a supervised chat, at the first report of its id, to the credential its roles
 * run on. A handle of another unit (a Claude turn on a vendor engine) or an own-only one (a free
 * model) is not what this chat runs on.
 */
function pinSupervisedTurn(
  writer: WebSocketWriter, sessionId: string, provider: string, credential: CredentialHandle | null,
): void {
  const handle = credential as (CredentialHandle & { ownOnly?: boolean }) | null;
  if (handle?.unit === provider && !handle.ownOnly) pinTurnCredential({ sessionId, credential: handle, writer });
}

/** The launcher's options carrying the turn's admitted credential handle (ADR-273 P1-L2). */
function withCredentialHandle<T extends object>(options: T, credential: unknown): T {
  if (!credential || (options as Record<PropertyKey, unknown>)[CREDENTIAL_HANDLE] === credential) return options;
  return Object.freeze({ ...options, [CREDENTIAL_HANDLE]: credential });
}

/**
 * The compaction model is computed on the server from the session's own
 * transcript (ADR-223 §3); a client-sent value is dropped before any provider.
 */
function stripClientCompactionModel(data: ChatIncomingMessage): void {
  const options = data.options as Record<string, unknown> | undefined;
  if (options && 'compactionModel' in options) delete options.compactionModel;
}

/** The guard's refusal for this turn, or null; a guard failure never refuses. */
async function contextGuardRefusal(
  dependencies: ChatWebSocketDependencies,
  provider: string,
  sessionId: string | null,
  command: string,
): Promise<Awaited<ReturnType<ContextGuardPort['checkTurn']>>> {
  if (!dependencies.contextGuard || !sessionId) return null;
  try {
    return await dependencies.contextGuard.checkTurn({ provider, sessionId, command });
  } catch (error) {
    console.warn('[chat-websocket] context guard failed; admitting the turn', {
      sessionId, error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * ADR-249 M3: whether this clientMsgId already stored delivered excerpt text, so a
 * retry without `excerptInclude` still resends it. A lookup failure is false
 * (the plain path must not depend on the excerpt tables).
 */
function hasStoredExcerptAttempt(clientMsgId: string | null, principalId: string | number | null): boolean {
  const userId = toNumericUserId(principalId);
  if (!clientMsgId || userId === null) return false;
  try {
    return Boolean(databaseModule.messageCoordinationDb.findDelivered(clientMsgId, userId)?.deliveredContent);
  } catch {
    return false;
  }
}

/**
 * ADR-249: the excerpt step of one send. Inert (no import) unless the client
 * sent `options.excerptInclude` or the clientMsgId names a stored excerpt
 * attempt. The requester's project is the resumed session's recorded path, or
 * the start path of a new conversation.
 */
async function sessionExcerptStep(
  dependencies: ChatWebSocketDependencies,
  data: ChatIncomingMessage,
  authenticatedPrincipal: unknown,
  principalId: string | number | null,
  resumeSessionId: string | null,
  clientMsgId: string | null,
): Promise<ExcerptGateResult> {
  if ((data.options as { excerptInclude?: unknown } | undefined)?.excerptInclude === undefined
    && !hasStoredExcerptAttempt(clientMsgId, principalId)) return { kind: 'plain' };
  const excerptModule = await import('@/modules/session-excerpt/index.js');
  const requesterProjectPath = resumeSessionId
    ? (databaseModule.sessionsDb?.getSessionById?.(resumeSessionId)?.project_path ?? '')
    : (typeof data.options?.cwd === 'string' ? data.options.cwd.trim() : '');
  return excerptModule.prepareExcerptDelivery(dependencies.sessionExcerpts ?? excerptModule.createSessionExcerptService(), {
    command: typeof data.command === 'string' ? data.command : '',
    options: data.options,
    interactive: mentionOriginForPrincipal(authenticatedPrincipal) !== null,
    principal: authenticatedPrincipal,
    senderUserId: toNumericUserId(principalId),
    requesterSessionId: resumeSessionId,
    requesterProjectPath,
    clientMsgId,
    findDelivered: (id, userId) => databaseModule.messageCoordinationDb.findDelivered(id, userId),
  });
}

export async function dispatchProviderCommand(
  messageType: string,
  data: ChatIncomingMessage,
  writer: WebSocketWriter,
  dependencies: ChatWebSocketDependencies,
  principalId: string | number | null = null,
  authenticatedPrincipal: unknown = null,
): Promise<void> {
  // T-1854 (qa M4): the run fence, once armed, is released on every exit —
  // return, refusal, provider throw or falsy result — never left registered.
  const fenceSlot: { fence: RunFence | null } = { fence: null };
  // T-2093: every frame of this turn carries its turnKey; the registry entry is
  // released on every exit, like the fence.
  const turn = withTurnKey(writer, data, principalId, dependencies.activeTurnRegistry ?? activeTurnRegistry);
  try {
    await dispatchFencedProviderCommand(
      messageType, data, turn.writer, dependencies, principalId, authenticatedPrincipal, fenceSlot,
    );
  } finally {
    fenceSlot.fence?.finish();
    turn.release();
  }
}

async function dispatchFencedProviderCommand(
  messageType: string,
  data: ChatIncomingMessage,
  writer: WebSocketWriter,
  dependencies: ChatWebSocketDependencies,
  principalId: string | number | null,
  authenticatedPrincipal: unknown,
  fenceSlot: { fence: RunFence | null },
): Promise<void> {
  // ADR-249 §8: the typed text stays the ingress key; `command` becomes the delivered
  // text at the single replacement point below, together with data.command.
  const typedCommand = typeof data.command === 'string' ? data.command : '';
  let command = typedCommand;
  const invalidCommand = data.command !== undefined && typeof data.command !== 'string';
  const requestedProvider = COMMAND_TYPE_TO_PROVIDER[messageType] ?? null;

  // ADR-243 §4 (M2): the FIRST check — a text addressed to a person is a note,
  // never a provider turn. Sender socket only (notStarted), nothing claimed.
  const noteSessionId = readResumeSessionId(data);
  const noteRefusal = personNoteGuardRefusal({
    port: dependencies.personNoteGuard, command, principal: authenticatedPrincipal, principalId,
    sessionId: noteSessionId,
  });
  if (noteRefusal) {
    console.log('chat_note_guard_refused', { code: noteRefusal.code });
    const frame = {
      kind: 'complete' as const, exitCode: 1, success: false, notStarted: true, ...noteRefusal, ...clientMsgIdEcho(data),
      // qa r1 M1: the target session of the send, so the client routes the refusal to its view.
      ...(noteSessionId ? { sessionId: noteSessionId } : {}),
    };
    writer.send(requestedProvider ? createNormalizedMessage({ ...frame, provider: requestedProvider }) : frame);
    return;
  }

  // B-553/م1: من هنا فصاعداً كلُّ ما يخرج إلى العميل يحمل هوية هذه الجولة —
  // فيصير حكمُ صندوق الصادر واصلاً على المزوّدات التسعة التي لا تصدي بنفسها.
  writer = withClientMsgIdEcho(writer, data);

  // Only existing (resumed) sessions can be re-routed; a fresh conversation has
  // no persisted provider yet, so we honour the client's chosen handler.
  const resumeSessionId = readResumeSessionId(data);
  const persistedProvider = resumeSessionId
    ? dependencies.getSessionProvider(resumeSessionId)
    : null;
  const targetProvider = persistedProvider ?? requestedProvider;

  // T-1853/T-1953: a stale client type or a persisted row may still name a
  // provider retired as a body — refuse with a typed frame, never spawn. This is
  // the BODY axis only: an engine run arrives as `claude-command` on a session
  // persisted under `claude`, so a `kimi` engine stamp never matches here.
  const retiredProvider = retiredProviderOfCommandType(messageType)
    ?? (isRetiredProvider(persistedProvider) ? persistedProvider : null);
  if (retiredProvider) {
    writer.send(retiredProviderRefusal(retiredProvider as LLMProvider, data));
    return;
  }

  // ADR-258 C1: the owner's harness switch, before options, supervisor or writer registration.
  const availabilityFrame = targetProvider ? harnessAvailabilityFrame(targetProvider, data) : null;
  if (availabilityFrame) {
    writer.send(availabilityFrame);
    return;
  }

  if (!targetProvider) {
    writer.send({
      kind: 'complete',
      exitCode: 1,
      success: false,
      error: `Message type "${messageType}" has no provider runtime handler.`,
      ...clientMsgIdEcho(data),
      notStarted: true,
    });
    return;
  }

  // ADR-282: every resume (chat, scheduled turn, relayed delivery) is judged by the chat's OWN
  // recorded project, so naming another folder does not get a removed person back in.
  if (resumeSessionId && !isChatContinuableByUser(resumeSessionId, principalId)) {
    writer.send(createNormalizedMessage({
      kind: 'complete', provider: targetProvider, exitCode: 1, success: false, notStarted: true,
      ...projectWriteRefusal(databaseModule.sessionsDb.getSessionById(resumeSessionId)?.project_path ?? '', principalId),
      ...clientMsgIdEcho(data),
    }));
    return;
  }

  if (persistedProvider && persistedProvider !== requestedProvider) {
    console.log(
      `[INFO] Re-routing resumed session ${resumeSessionId} from `
      + `${requestedProvider} to persisted provider ${persistedProvider}`
      + (data.options?.effort ? ` (effort=${data.options.effort} will be dropped)` : '')
    );
  }

  // GL-8 (ADR-062): a GOVERNED agent run for glm is the ADR-062 revival
  // of this id AS an agent environment and is therefore NOT subject to the T-864
  // "plain API vendor" global disable — that disable blocks only its toolless
  // CHAT surface. The bypass is kept as NARROW as the actually-available agent
  // launcher, so nothing is re-enabled by accident:
  //   • glm : only when the OpenCode carrier fleet flag is armed
  //     (NASSAJ_OPENCODE_CARRIER). Flag OFF ⇒ no bypass ⇒ glm stays refused, which
  //     is exactly "flag OFF does not enable glm".
  // Chat mode (no `mode`), and any agent request whose path is unavailable, keep
  // the existing disable/refuse behavior.
  //
  // 2026-07-26 (owner decision, the GLM fold): `glm` is back in DISABLED_PROVIDERS
  // — not as "a vendor we switched off" but because it is not an agent SYSTEM at
  // all: no CLI, no tools, no sessions of its own. It is now reached only as an
  // OpenCode model (`glm/*`), so nothing NEW arrives here under the `glm` id. This
  // bypass survives for the sessions that predate the fold: a historical GLM agent
  // session keeps running through its carrier instead of dying with its card,
  // while a GLM chat turn (the tool-less raw-HTTP `spawnGlm` body) is refused.
  const agentRequested = isAgentModeRequested(data);
  const glmCarrierRun =
    agentRequested
    && targetProvider === 'glm'
    && isOpenCodeCarrierEnabled();
  // Use the persisted provider before choosing a default. Legacy direct launchers
  // still own their own effort vocabulary (including explicit DSH 'off').
  const requestedLevel = targetProvider === 'dsh' ? data.options?.coordinationLevel : readCoordinationLevel(data);
  const resolved = resolveTurnOptions(targetProvider, { coordinationLevel: requestedLevel });
  if (!resolved.ok) {
    writer.send(createNormalizedMessage({
      kind: 'complete', provider: targetProvider, exitCode: 1, success: false,
      // B-2029: the code alone; the client renders `serverError.<code>` in the UI language.
      code: 'dsh_coordination_unsupported', notStarted: true,
      ...clientMsgIdEcho(data),
    }));
    return;
  }
  const immutableCoordinationLevel = resolved.options.coordinationLevel;
  const hostedMode = agentRequested ? 'agent' : 'chat';
  const requestedModel = typeof data.options?.model === 'string' && data.options.model.trim()
    ? data.options.model.trim()
    : undefined;
  const hostedSupervisorCellEnabled =
    (hostedProvider(targetProvider) || targetProvider === 'claude')
    && dependencies.hostedTurnSupervisor?.enabled({
      provider: targetProvider, mode: hostedMode,
    }) === true;
  const requestsHostedSupervision = hostedSupervisorCellEnabled;
  const hostedSupervisionSupported = requestsHostedSupervision
    && dependencies.hostedTurnSupervisor?.supports({
      provider: targetProvider,
      mode: hostedMode,
      coordinationLevel: immutableCoordinationLevel,
      model: requestedModel,
    }) === true;
  const cliSupervisionSupported = mechanicallyCoordinatedCliProvider(targetProvider)
    && dependencies.cliTurnSupervisor?.supports({
      provider: targetProvider,
      mode: hostedMode,
      coordinationLevel: immutableCoordinationLevel,
      model: requestedModel,
    }) === true;
  const cliCellEnabled = dependencies.cliTurnSupervisor?.enabledCell({
    provider: targetProvider, mode: hostedMode, model: requestedModel,
  }) === true;

  // An independent creation must cross the provider's final exact-model and
  // permission checks. A supervised cell cannot carry the server-only guard.
  const creation = typeof (data.options as Record<PropertyKey, unknown> | undefined)?.[CREATION_GUARD] === 'function';
  if (creation && (requestsHostedSupervision || cliCellEnabled || cliSupervisionSupported)) {
    writer.send(createNormalizedMessage({
      kind: 'complete', provider: targetProvider, exitCode: 1, success: false,
      code: 'provider_unsupported', notStarted: true, ...clientMsgIdEcho(data),
    }));
    return;
  }

  // An OFF cell is completely inert and preserves the legacy provider path.
  // Once armed, every advertised coordination level (including direct) is
  // mechanical; an unsupported armed request is refused before provider start.
  if (requestsHostedSupervision && !hostedSupervisionSupported) {
    writer.send(createNormalizedMessage({
      kind: 'complete',
      provider: targetProvider,
      exitCode: 1,
      success: false,
      code: 'hosted_turn_supervisor_unsupported',
      error:
        `Mechanical coordination is unavailable for ${targetProvider} `
        + `${hostedMode}/${immutableCoordinationLevel}; no textual fallback was used.`,
      ...clientMsgIdEcho(data),
      notStarted: true,
    }));
    return;
  }

  if (cliCellEnabled && !cliSupervisionSupported) {
    writer.send(createNormalizedMessage({
      kind: 'complete', provider: targetProvider, exitCode: 1, success: false,
      code: 'cli_turn_supervisor_unsupported', notStarted: true,
      error:
        `Mechanical coordination is unavailable for ${targetProvider} `
        + `${hostedMode}/${immutableCoordinationLevel}; no textual fallback was used.`,
      ...clientMsgIdEcho(data),
    }));
    return;
  }

  const isRevivedAgentRun = glmCarrierRun || hostedSupervisionSupported;

  const needsCodexGrant = requiresCodexGrant(targetProvider);
  const codexChat = needsCodexGrant && !cliSupervisionSupported && !hostedSupervisionSupported && !agentRequested
    ? codexSharedChat(resumeSessionId, toNumericUserId(principalId)) : null;
  const codexGrant = codexChat?.jsonlPath ? codexChat : null;
  const sharedRefusal = sharedWritingUnsupportedRefusal({
    codexAuthorized: Boolean(codexGrant),
    codexRecordMissing: codexChat !== null && codexGrant === null,
    provider: targetProvider, resumeSessionId, userId: toNumericUserId(principalId),
    supervisedClaude: hostedSupervisionSupported,
  });
  if (sharedRefusal) {
    writer.send(createNormalizedMessage({ ...sharedRefusal, ...clientMsgIdEcho(data) }));
    return;
  }

  if (isProviderGloballyDisabled(targetProvider) && !isRevivedAgentRun) {
    console.log(`[INFO] Refusing dispatch for globally disabled provider "${targetProvider}"`);
    writer.send(
      createNormalizedMessage({
        kind: 'complete',
        provider: targetProvider,
        exitCode: 1,
        success: false,
        error:
          `Provider "${targetProvider}" is disabled on this deployment. `
          + 'Existing sessions remain readable, but new runs are rejected.',
        ...clientMsgIdEcho(data),
        // B-577 (بند أمني): رفضٌ قبل أن تبدأ جولةٌ أصلاً. بلا هذا العلَم يكتب
        // **المُحاوِل المرفوض** شارةَ خطأ على محادثةٍ سليمة يراها أصحابها —
        // والحالة صارت مشتركة، فتُبثّ الكذبة إلى الأعضاء الشرعيين.
        notStarted: true,
      })
    );
    return;
  }

  // ADR-152 A1 §3.5 (AT1): a member with no credential and no usable grant is
  // refused here, once, with a typed frame — nothing is claimed or started.
  const credentialTurn: CredentialTurn = {
    provider: glmCarrierRun ? 'opencode' : targetProvider,
    mode: hostedMode,
    model: requestedModel ?? null,
    sessionId: resumeSessionId,
    ...credentialRequestOf(data),
  };
  const { refusal: credentialRefusal, admission: admittedCredential } = admitChatCredentialTurn(
    dependencies, data, principalId, credentialTurn,
  );
  if (credentialRefusal) {
    writer.send(createNormalizedMessage({
      kind: 'complete', provider: targetProvider, exitCode: 1, success: false,
      code: credentialRefusal.code,
      ...(credentialRefusal.payload ? { credential: credentialRefusal.payload } : {}),
      error: credentialRefusal.message, ...clientMsgIdEcho(data), notStarted: true,
    }));
    return;
  }

  stripClientCompactionModel(data);

  // Shadow acceptance occurs only after this layer's preflight gates pass.
  const ingressOptions = (data.options ?? {}) as { clientMsgId?: unknown; images?: unknown };
  const ingressClientMsgId = normalizeBoundedOptionalText(ingressOptions.clientMsgId, 128);
  const ingressUserId = toNumericUserId(principalId);
  if (ingressOptions.clientMsgId !== undefined && !ingressClientMsgId) {
    writer.send(createNormalizedMessage({
      kind: 'complete', provider: targetProvider, exitCode: 1, success: false,
      code: 'invalid_client_msg_id',
      notStarted: true,
      error: 'The turn identity is invalid and cannot be claimed safely.',
      ...clientMsgIdEcho(data),
    }));
    return;
  }
  if (invalidCommand) {
    writer.send(createNormalizedMessage({
      kind: 'complete', provider: targetProvider, exitCode: 1, success: false,
      code: 'invalid_turn_content', notStarted: true,
      error: 'The message content is invalid and cannot be dispatched safely.',
      ...clientMsgIdEcho(data),
    }));
    return;
  }
  const attachmentIdentity = readAttachmentIdentity(ingressOptions.images);
  if (attachmentIdentity.kind === 'invalid') {
    writer.send(createNormalizedMessage({
      kind: 'complete', provider: targetProvider, exitCode: 1, success: false,
      code: 'invalid_image_attachments', notStarted: true,
      error: 'The image attachments are invalid and cannot be dispatched safely.',
      ...clientMsgIdEcho(data),
    }));
    return;
  }
  if (!command.trim() && attachmentIdentity.kind === 'none') {
    writer.send(createNormalizedMessage({
      kind: 'complete', provider: targetProvider, exitCode: 1, success: false,
      code: 'empty_turn', notStarted: true,
      error: 'A message or a valid image attachment is required.',
      ...clientMsgIdEcho(data),
    }));
    return;
  }
  // ADR-249 §7: excerpts resolve here, before the claim, under the human sender.
  const excerpt = await sessionExcerptStep(dependencies, data, authenticatedPrincipal, principalId,
    resumeSessionId, ingressClientMsgId);
  if (excerpt.kind === 'refused') {
    writer.send(createNormalizedMessage({
      kind: 'complete', provider: targetProvider, exitCode: 1, success: false,
      code: excerpt.code, notStarted: true,
      error: 'The pasted session excerpt could not be attached, so nothing was sent.',
      ...clientMsgIdEcho(data),
    }));
    return;
  }
  const excerptRefs = excerpt.kind === 'delivered' ? excerpt.refs : null;
  // Only the relay can supply this symbol. Genuine mid-turn steers have a separate path.
  // All chat harnesses, including supervised runs, share this boundary before receipts.
  if (excerpt.kind === 'delivered') command = excerpt.delivered;
  if (!Object.hasOwn(ingressOptions, PEER_DELIVERY_TURN)) command = escapePeerWrapperTags(command);
  // ADR-249 §8: the receipt capability and the provider must see the same bytes.
  if (command !== typedCommand) data.command = command;
  if (targetProvider === 'codex' && attachmentIdentity.kind === 'images'
    && !(await import('@/modules/providers/index.js')).codexReceiptPayloadHash(command, attachmentIdentity.dataUrls)) {
    writer.send(createNormalizedMessage({
      kind: 'complete', provider: targetProvider, exitCode: 1, success: false,
      code: 'codex_image_receipt_unsupported', notStarted: true,
      error: 'These images exceed the supported Codex delivery-proof format or size.',
      ...clientMsgIdEcho(data),
    }));
    return;
  }
  // T-2087 / ADR-223: a pinned model too small for the conversation is refused
  // before supervision or spawn; ADR-249: it measures the delivered text.
  const contextRefusal = await contextGuardRefusal(dependencies, targetProvider, resumeSessionId, command);
  if (contextRefusal) {
    writer.send(createNormalizedMessage({
      kind: 'complete', provider: targetProvider, exitCode: 1, success: false,
      code: contextRefusal.code, contextGuard: contextRefusal.payload,
      error: 'The conversation is larger than the selected model can hold, so nothing was sent.',
      ...clientMsgIdEcho(data), notStarted: true,
    }));
    return;
  }
  if (ingressClientMsgId && ingressUserId != null && databaseModule.messageCoordinationDb?.claim) {
    let claim:
      | { action: 'dispatch' }
      | { action: 'fingerprint_mismatch' }
      | { action: 'ambiguous_started' }
      | { action: 'replay_verdict'; verdict: Record<string, unknown> };
    try {
      claim = databaseModule.messageCoordinationDb.claim({
        sessionId: resumeSessionId,
        clientMsgId: ingressClientMsgId,
        userId: ingressUserId,
        provider: targetProvider,
        canonicalContent: typedCommand,
        ...(excerptRefs || command !== typedCommand ? { deliveredContent: command, excerptRefs: excerptRefs ?? [] } : {}),
        coordinationLevel: immutableCoordinationLevel,
        // ADR-239 C1: 'interactive' only for an allow-listed human authentication kind.
        ...(mentionOriginForPrincipal(authenticatedPrincipal) ? { mentionOrigin: 'interactive' as const } : {}),
        ...(attachmentIdentity.kind === 'images'
          ? { attachmentFingerprint: attachmentIdentity.fingerprint }
          : {}),
      });
    } catch (error) {
      console.error('Coordination ingress claim failed', {
        clientMsgId: ingressClientMsgId,
        error: error instanceof Error ? error.message : String(error),
      });
      writer.send(createNormalizedMessage({
        kind: 'complete', provider: targetProvider, exitCode: 1, success: false,
        code: 'coordination_ingress_unavailable', notStarted: true,
        error: 'The turn could not be claimed safely. Please retry with a new message id.',
        ...clientMsgIdEcho(data),
      }));
      return;
    }
    if (claim.action === 'replay_verdict') {
      const { codexUserProof: _privateCodexProof, ...publicVerdict } = claim.verdict;
      writer.send(publicVerdict);
      return;
    }
    const durableSupervisorReplayCandidate = claim.action === 'ambiguous_started'
      && (
        (hostedSupervisionSupported
          && (hostedProvider(targetProvider) || targetProvider === 'claude'))
        || (cliSupervisionSupported && mechanicallyCoordinatedCliProvider(targetProvider))
      );
    if (claim.action !== 'dispatch' && !durableSupervisorReplayCandidate) {
      writer.send(createNormalizedMessage({
        kind: 'complete', provider: targetProvider, exitCode: 1, success: false,
        code: claim.action === 'fingerprint_mismatch'
          ? 'client_msg_id_fingerprint_mismatch'
          : 'client_msg_id_already_started',
        sameClientMsgIdRetryable: false,
        error: claim.action === 'fingerprint_mismatch'
          ? 'This message id is already bound to a different turn payload.'
          : 'This message id may already be running; it will not be dispatched twice.',
        ...clientMsgIdEcho(data),
      }));
      return;
    }
  }

  const monitor = createTurnMonitor(targetProvider, resumeSessionId);
  writer = withCoordinationMetadata(
    monitor,
    writer,
    data,
    principalId,
    resumeSessionId,
    targetProvider,
    immutableCoordinationLevel,
  );
  // Claude's acceptance comes from its raw stream (`onTurnAccepted` below): an error text it
  // prints is an ordinary assistant frame here.
  const onTurnAccepted = peerReleaseStep(dependencies, resumeSessionId, authenticatedPrincipal);
  if (onTurnAccepted && declaredCapabilitiesOf(targetProvider)?.relay.receive !== 'native') writer = withAcceptedTurn(writer, onTurnAccepted);

  // Every local provider launch crosses this boundary. The database migration
  // ledger is the only authority that can admit an unbound pre-cutover session
  // to the shared repository; post-cutover sessions fail closed.
  const clientProjectPath = typeof data.options?.cwd === 'string'
    ? data.options.cwd.trim()
    : '';
  const resumedSession = resumeSessionId
    ? databaseModule.sessionsDb?.getSessionById?.(resumeSessionId)
    : null;
  const logicalProjectPath = resumeSessionId
    ? (resumedSession?.project_path ?? '')
    : clientProjectPath;
  const workspaceModesRepository = databaseModule.sessionWorkspaceModesDb;
  const legacyEligibility = resumeSessionId && resumedSession?.project_path
    ? workspaceModesRepository.readLegacyEligibility(
      resumeSessionId, resumedSession.project_path, resumedSession.provider,
    )
    : null;
  let sessionWorkspace: ReturnType<typeof resolveSessionWorkspaceForLaunch> | null = null;
  const workspaceAccess = codexGrant ? 'session_writer' : sessionWorkspaceAccessFor(targetProvider, resumeSessionId, ingressUserId);
  if (resumeSessionId && !logicalProjectPath) {
    writer.send(createNormalizedMessage({
      kind: 'complete', provider: targetProvider, exitCode: 1, success: false,
      code: 'session_workspace_unavailable', notStarted: true,
      error: 'The resumed session has no trusted project workspace.',
      ...clientMsgIdEcho(data),
    }));
    return;
  }
  if (!resumeSessionId && logicalProjectPath) registerLaunchFolder(logicalProjectPath, ingressUserId);
  if (logicalProjectPath) {
    try {
      sessionWorkspace = resolveSessionWorkspaceForLaunch({
        projectPath: logicalProjectPath,
        sessionId: resumeSessionId,
        launchKey: ingressClientMsgId,
        principalId,
        legacyEligible: Boolean(legacyEligibility),
        access: workspaceAccess,
      });

      if (resumeSessionId && sessionWorkspace.isolation === 'overlay') {
        // Self-heal a ledger write interrupted after the atomic filesystem bind.
        workspaceModesRepository.markOverlay(
          resumeSessionId, sessionWorkspace.logicalProjectPath, resumedSession?.provider ?? targetProvider,
        );
      }

      if (sessionWorkspace.isolation === 'legacy_shared') {
        await attestSharedSessionWorkspace({
          logicalProjectPath: sessionWorkspace.logicalProjectPath,
          cwd: sessionWorkspace.cwd,
          sessionId: resumeSessionId,
          clientProjectPath,
          principalId,
        });
      }
    } catch (error) {
      const errorCode = error && typeof error === 'object' && 'code' in error
        ? String(error.code)
        : '';
      const errorMessage = error instanceof Error ? error.message : String(error);
      const classified = errorCode === 'ENOENT'
        ? {
          code: 'session_workspace_missing',
          message: 'The project workspace no longer exists. Restore or remove the project before retrying.',
        }
        : errorCode === 'SESSION_WORKSPACE_PATH_UNSAFE'
          || /canonical physical path|client path mismatch/.test(errorMessage)
          ? {
            code: 'session_workspace_path_unsafe',
            message: 'The project workspace path is unsafe or changed during validation.',
          }
          : errorCode === 'SESSION_WORKSPACE_FORBIDDEN'
            ? {
              code: 'session_workspace_forbidden',
              message: 'This shared project workspace is not registered or writable by this user.',
            }
            : {
              code: 'session_workspace_unavailable',
              message: 'The session workspace binding is unavailable or inconsistent.',
            };
      console.error('Session workspace isolation failed before provider launch', {
        provider: targetProvider,
        resumed: Boolean(resumeSessionId),
        classification: classified.code,
        error: errorMessage,
      });
      writer.send(createNormalizedMessage({
        kind: 'complete', provider: targetProvider, exitCode: 1, success: false,
        code: classified.code, notStarted: true,
        error: classified.message,
        ...clientMsgIdEcho(data),
      }));
      return;
    }

    if (sessionWorkspace && !resumeSessionId
        && (sessionWorkspace.isolation === 'legacy_shared' || ingressClientMsgId)) {
      writer = withSessionWorkspaceBinding({
        downstreamWriter: writer,
        sessionWorkspace,
        logicalProjectPath,
        launchKey: ingressClientMsgId,
        principalId,
        principalUserId: ingressUserId,
        targetProvider,
        echo: clientMsgIdEcho(data),
        brainDirForUser: await loadHandoverBrainDirResolver(targetProvider),
      });
    }
  }
  writer = withUniversalConversationShadow(
    messageType,
    data,
    writer,
    principalId,
    dependencies,
  );
  // T-1854 (qa M1): the run fence is the OUTERMOST wrapper, so a dropped frame
  // leaves no trace in any inner layer (shadow, workspace bind, coordination,
  // clientMsgId echo). Created only under enforcement: flag off = today (I6).
  if (isProjectMembershipEnforced()) {
    const innerWriter = writer;
    const fence = createRunFence({
      inner: innerWriter,
      provider: targetProvider,
      knownSessionId: resumeSessionId,
      echo: clientMsgIdEcho(data),
      abortRun: (fencedWriter, sessionId) => abortProviderRun(fencedWriter, dependencies, sessionId),
      sessionOwnedElsewhere: (fencedWriter, sessionId) => {
        const owner = dependencies.getProviderRunWriter?.(sessionId) ?? null;
        return owner !== null && owner !== fencedWriter;
      },
    });
    fenceSlot.fence = fence;
    writer = fence.writer;
    const shadow = activeShadowByWriter.get(innerWriter);
    if (shadow) activeShadowByWriter.set(writer, shadow);
  }
  const runFence = fenceSlot.fence;
  // ADR-233 (B-1826b): a late registration with no session row and no cwd is
  // judged by the project this turn was admitted for. Recorded on the per-run
  // writer only, never on the socket's: withCoordinationMetadata always wraps
  // (withClientMsgIdEcho and the run fence may wrap too), so `writer` is a
  // per-run wrapper here; the guard below keeps it that way.
  if (logicalProjectPath && writer !== unwrapWriter(writer)) {
    recordAdmittedProjectPath(writer, logicalProjectPath);
  }

  // T-1315 (الموجة الثانية، قرار المالك 2026-08-17): مستوى التنسيق يصل **كل**
  // المحرّكات لا Claude وحده. يُضيَّق مرّةً واحدة هنا fail-closed ثم يُمرَّر على
  // كل فرع، فلا يبقى فرعٌ منسيّ يُرسل بلا مستوى بصمت — وهو بالضبط ما كان يحدث
  // قبل هذه الموجة (‏grep على `coordinationLevel` كان يجد ملفّين خادميّين فقط).
  //
  // درجةُ الإنفاذ تتفاوت بين المحرّكات (ميكانيكي/نصّي)، وهي معلَنة للمستخدم في
  // واصف القدرات؛ أمّا **التوصيل** فموحّد: كل مُشعِل يستلم القيمة ويقرّر قناته.
  const vendorReceiptInvocation = data.options?.receiptPayload
    ? (await import('@/modules/providers/index.js')).createVendorReceiptInvocation(data, ingressUserId, ingressClientMsgId)
    : undefined;
  const dispatchOptions = Object.freeze({
    ...(data.options ?? {}),
    ...(sessionWorkspace ? {
      cwd: sessionWorkspace.cwd,
      projectPath: sessionWorkspace.logicalProjectPath,
      nassajWorkspaceIsolation: sessionWorkspace.isolation,
    } : {}),
    coordinationLevel: immutableCoordinationLevel,
    authenticatedPrincipal,
    // Always server-written, after the client's options.
    onTurnAccepted: onTurnAccepted ?? undefined,
    vendorReceiptInvocation,
    // ADR-173 (qa condition 1, R3): always server-written, after the client's options.
    ...(needsCodexGrant
      ? { sharedResume: Boolean(codexGrant), sharedParticipant: Boolean(codexGrant) }
      : resumeIdentityFor(sessionWorkspace, workspaceAccess, resumeSessionId, ingressUserId)),
    authorizeCodexSharedResume: codexGrant ? codexSharedAuthority(codexGrant, sessionWorkspace) : undefined,
  });

  const permissionOptionsFor = (
    provider: LLMProvider,
    body: string,
    engine: string,
    purpose: CanonicalLaunchContext['purpose'],
  ): Record<string, unknown> | null => {
    const project = logicalProjectPath
      ? databaseModule.projectsDb?.getProjectPath?.(logicalProjectPath)
      : null;
    const projectId = typeof project?.project_id === 'string' ? project.project_id : '';
    const workspacePath = sessionWorkspace?.cwd
      ?? (typeof data.options?.cwd === 'string' ? data.options.cwd : '');
    if (ingressUserId == null || !projectId || !workspacePath) {
      writer.send(createNormalizedMessage({
        kind: 'complete', provider, exitCode: 1, success: false,
        code: 'permission_launch_context_invalid', notStarted: true,
        error: 'The provider launch context could not be authenticated.',
        ...clientMsgIdEcho(data),
      }));
      return null;
    }
    // T-1854 (C2): every launch branch (hosted, cli, legacy, claude, codex)
    // crosses this point, and the fence uses the SAME projectId as the gate.
    if (runFence && !runFence.arm(projectId, ingressUserId)) {
      writer.send(createNormalizedMessage({
        kind: 'complete', provider, exitCode: 1, success: false,
        code: 'project_access_changed', notStarted: true,
        error: 'Project access changed before the run could start.',
        ...clientMsgIdEcho(data),
      }));
      return null;
    }
    let permission: PermissionGatewayResult;
    try {
      permission = dependencies.authorizeProviderExecution(authenticatedPrincipal, {
        launchId: ingressClientMsgId ?? `server:${randomUUID()}`,
        principalId: `user:${ingressUserId}`,
        sessionId: resumeSessionId,
        projectId,
        workspacePath,
        provider,
        body,
        engine,
        entrypoint: 'ws.chat',
        purpose,
      });
    } catch (error) {
      const failure = reportAdmissionFailure({
        entrypoint: 'ws.chat', sessionId: resumeSessionId, userId: ingressUserId, provider, purpose,
      }, error);
      if (failure.code === 'permission_admission_unavailable') monitor.permission(false);
      writer.send(createNormalizedMessage({
        kind: 'complete', provider, exitCode: 1, success: false,
        ...admissionFailurePayload(failure),
        notStarted: true, error: 'Permission admission failed closed.',
        ...clientMsgIdEcho(data),
      }));
      return null;
    }
    if (permission.kind === 'denied') {
      writer.send(createNormalizedMessage({
        kind: 'complete', provider, exitCode: 1, success: false,
        code: 'permission_denied', reasonCodes: permission.reasonCodes,
        notStarted: true, error: 'The requested permission profile is unavailable.',
        ...clientMsgIdEcho(data),
      }));
      return null;
    }
    monitor.permission(true);
    // ADR-248 Decision 7: the one automatic relaunch after a grant 401 is a new launch,
    // so it crosses this gateway again under a server launch id; denied → no relaunch.
    const reauthorizeGrantRelaunch = (relaunchSessionId: string) => {
      const again = dependencies.authorizeProviderExecution(authenticatedPrincipal, {
        launchId: `server:${randomUUID()}`, principalId: `user:${ingressUserId}`, sessionId: relaunchSessionId,
        projectId, workspacePath, provider, body, engine, entrypoint: 'ws.chat', purpose,
      });
      return again.kind === 'denied' ? null : again.execution;
    };
    return Object.freeze({
      ...dispatchOptions,
      permissionExecution: permission.execution,
      reauthorizeGrantRelaunch,
    });
  };

  // T-2095: a checkpoint before and after every turn, for every provider path
  // (admitted adapters and the direct SDK paths below). Capture never blocks
  // or fails the turn (skips carry a reason). The pre-turn capture is a window
  // with no provider session yet: a stop in it marks the pending start, and the
  // provider is never called; a revocation in it ends the turn silently (the
  // fence already sent its terminal frame).
  const startRegistry = dependencies.pendingTurnStarts ?? pendingTurnStarts;
  // ADR-273 P1-L2: the turn is re-admitted at dequeue (the start point below),
  // and `run` gets the handle it was re-admitted on; a refusal starts nothing.
  const runCheckpointedTurn = <T>(
    provider: LLMProvider,
    run: (credential: unknown) => Promise<T>,
  ): Promise<T | undefined> => {
    const pending = startRegistry.begin({
      sessionId: resumeSessionId || null,
      turnKey: ingressClientMsgId,
      starterUserId: ingressUserId,
      connection: (writer as { ws?: unknown }).ws ?? null,
      projectPath: logicalProjectPath || null,
    });
    const checkpoint = dependencies.turnCheckpoint ?? withTurnCheckpoint;
    return checkpoint<T | undefined>({
      sessionWorkspace, principalId, provider, clientMsgId: ingressClientMsgId, writer,
    }, async () => {
      startRegistry.end(pending);
      if ((writer as FencedWriter).runFenceRevoked === true) return undefined;
      if (pending.stopped) {
        writer.send(stoppedBeforeStartFrame(provider, resumeSessionId, data));
        return undefined;
      }
      const dequeued = readmitChatCredentialTurn(dependencies, data, principalId, credentialTurn, admittedCredential);
      if (dequeued.refusal) {
        writer.send(createNormalizedMessage({
          kind: 'complete', provider, exitCode: 1, success: false, code: dequeued.refusal.code,
          ...(dequeued.refusal.payload ? { credential: dequeued.refusal.payload } : {}),
          error: dequeued.refusal.message, ...clientMsgIdEcho(data), notStarted: true,
        }));
        return undefined;
      }
      return run(dequeued.admission);
    }).finally(() => startRegistry.end(pending));
  };

  const runAdmittedAdapter = async <T>(
    provider: LLMProvider,
    body: string,
    engine: string,
    purpose: CanonicalLaunchContext['purpose'],
    adapter: (options: Record<string, unknown>) => Promise<T>,
  ): Promise<{ admitted: boolean; value?: T }> => {
    const options = permissionOptionsFor(provider, body, engine, purpose);
    if (!options) return { admitted: false };
    const execution = options.permissionExecution as PermissionExecutionHandle | undefined;
    // T-1854 (I4): revoked between admission and hand-off — never start it.
    if ((writer as FencedWriter).runFenceRevoked === true) {
      try { execution?.notStarted?.(); } catch { /* the gateway reconciles an unused lease */ }
      return { admitted: false };
    }
    const checkpointed = () => runCheckpointedTurn(provider, (credential) =>
      adapter(withCredentialHandle(options, credential)));
    if (!execution) return { admitted: true, value: await checkpointed() };
    const value = await runPermissionExecutionAdapter(execution, checkpointed);
    return { admitted: true, value };
  };

  const runAdmittedLegacyProvider = (
    provider: LLMProvider,
    body: string,
    engine: string,
    adapter: (options: Record<string, unknown>) => Promise<unknown>,
  ) => runAdmittedAdapter(provider, body, engine, 'spawn', options =>
    runLegacyProviderCallWithShadow(writer, () => adapter(options)));

  if (
    hostedSupervisionSupported
    && (hostedProvider(targetProvider) || targetProvider === 'claude')
  ) {
    if (!ingressClientMsgId || ingressUserId == null) {
      writer.send(createNormalizedMessage({
        kind: 'complete', provider: targetProvider, exitCode: 1, success: false,
        code: 'hosted_turn_identity_required', notStarted: true,
        error: 'Mechanical hosted coordination requires an authenticated durable turn identity.',
        ...clientMsgIdEcho(data),
      }));
      return;
    }
    const supervisedOwnership: {
      current: { sessionId: string; token: object } | null;
    } = { current: null };
    try {
      const admission = await runAdmittedAdapter(
        targetProvider,
        targetProvider,
        'hosted_supervisor',
        'external_agent_dispatch',
        (options) => dependencies.hostedTurnSupervisor!.execute({
        provider: targetProvider,
        mode: hostedMode,
        coordinationLevel: immutableCoordinationLevel,
        model: requestedModel,
        prompt: command,
        userId: ingressUserId,
        credential: credentialHandleOf(options),
        clientMsgId: ingressClientMsgId,
        vendorReceiptInvocation: dispatchOptions.vendorReceiptInvocation,
        sessionId: resumeSessionId,
        projectPath: sessionWorkspace?.cwd
          ?? (typeof data.options?.cwd === 'string' ? data.options.cwd : undefined),
        onSession(sessionId, isNew): void {
          if (!supervisedOwnership.current || supervisedOwnership.current.sessionId !== sessionId) {
            if (supervisedOwnership.current) {
              writer.releaseRevocableRun?.(
                supervisedOwnership.current.sessionId,
                supervisedOwnership.current.token,
              );
            }
            const token = writer.bindRevocableRun?.(sessionId, targetProvider, writer);
            if (token) {
              supervisedOwnership.current = { sessionId, token };
            }
          }
          pinSupervisedTurn(writer, sessionId, targetProvider, credentialHandleOf(options));
          if (isNew && typeof writer.setSessionId === 'function') writer.setSessionId(sessionId);
          if (isNew) {
            writer.send(createNormalizedMessage({
              kind: 'session_created', provider: targetProvider,
              sessionId, newSessionId: sessionId,
            }));
          }
        },
        }),
      );
      if (!admission.admitted || !admission.value) return;
      const supervised = admission.value;
      writer.send(createNormalizedMessage({
        kind: 'text', role: 'assistant', provider: targetProvider,
        sessionId: supervised.sessionId, model: supervised.model,
        content: supervised.text,
      }));
      writer.send(createNormalizedMessage({
        kind: 'complete', provider: targetProvider, sessionId: supervised.sessionId,
        model: supervised.model, exitCode: 0, success: true,
        isNewSession: supervised.isNewSession,
      }));
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error
        ? String(error.code)
        : 'HOSTED_TURN_SUPERVISOR_FAILED';
      writer.send(createNormalizedMessage({
        kind: 'complete', provider: targetProvider, exitCode: 1, success: false,
        code: code.toLowerCase(),
        error: 'The mechanically supervised hosted turn could not complete.',
        ...clientMsgIdEcho(data),
      }));
    } finally {
      if (supervisedOwnership.current) {
        writer.releaseRevocableRun?.(
          supervisedOwnership.current.sessionId,
          supervisedOwnership.current.token,
        );
      }
    }
    return;
  }

  if (cliSupervisionSupported && mechanicallyCoordinatedCliProvider(targetProvider)) {
    if (!ingressClientMsgId || ingressUserId == null) {
      writer.send(createNormalizedMessage({
        kind: 'complete', provider: targetProvider, exitCode: 1, success: false,
        code: 'cli_turn_identity_required', notStarted: true,
        error: 'Mechanical CLI coordination requires an authenticated durable turn identity.',
        ...clientMsgIdEcho(data),
      }));
      return;
    }
    const supervisedOwnership: {
      current: { sessionId: string; token: object } | null;
    } = { current: null };
    try {
      const admission = await runAdmittedAdapter(
        targetProvider,
        targetProvider,
        'cli_supervisor',
        'external_agent_dispatch',
        (options) => dependencies.cliTurnSupervisor!.execute({
        provider: targetProvider, mode: 'chat', coordinationLevel: immutableCoordinationLevel,
        model: requestedModel, prompt: command, userId: ingressUserId,
        credential: credentialHandleOf(options), clientMsgId: ingressClientMsgId, sessionId: resumeSessionId,
        projectPath: sessionWorkspace?.cwd
          ?? (typeof data.options?.cwd === 'string' ? data.options.cwd : undefined),
        onSession(sessionId, isNew): void {
          if (!supervisedOwnership.current || supervisedOwnership.current.sessionId !== sessionId) {
            if (supervisedOwnership.current) {
              writer.releaseRevocableRun?.(
                supervisedOwnership.current.sessionId,
                supervisedOwnership.current.token,
              );
            }
            const token = writer.bindRevocableRun?.(sessionId, targetProvider, writer);
            if (token) {
              supervisedOwnership.current = { sessionId, token };
            }
          }
          pinSupervisedTurn(writer, sessionId, targetProvider, credentialHandleOf(options));
          if (isNew && typeof writer.setSessionId === 'function') writer.setSessionId(sessionId);
          if (isNew) writer.send(createNormalizedMessage({
            kind: 'session_created', provider: targetProvider, sessionId, newSessionId: sessionId,
          }));
        },
        }),
      );
      if (!admission.admitted || !admission.value) return;
      const supervised = admission.value;
      writer.send(createNormalizedMessage({
        kind: 'text', role: 'assistant', provider: targetProvider,
        sessionId: supervised.sessionId, model: supervised.model, content: supervised.text,
      }));
      writer.send(createNormalizedMessage({
        kind: 'complete', provider: targetProvider, sessionId: supervised.sessionId,
        model: supervised.model, exitCode: 0, success: true,
        isNewSession: supervised.isNewSession,
      }));
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error
        ? String(error.code) : 'CLI_TURN_SUPERVISOR_FAILED';
      writer.send(createNormalizedMessage({
        kind: 'complete', provider: targetProvider, exitCode: 1, success: false,
        code: code.toLowerCase(), error: 'The mechanically supervised CLI turn could not complete.',
        ...clientMsgIdEcho(data),
      }));
    } finally {
      if (supervisedOwnership.current) {
        writer.releaseRevocableRun?.(
          supervisedOwnership.current.sessionId,
          supervisedOwnership.current.token,
        );
      }
    }
    return;
  }

  if (targetProvider === 'codex') {
    const codexOptions = permissionOptionsFor('codex', 'codex', 'sdk', 'sdk_turn');
    if (!codexOptions) return;
    // Same order as the admitted adapters: a revoked run never pays for a capture.
    if ((writer as FencedWriter).runFenceRevoked === true) return;
    const chatTurnOptions = !creation && mentionOriginForPrincipal(authenticatedPrincipal) !== null
      ? Object.freeze({ ...codexOptions, [SESSION_CONTROL_TURN]: true }) : codexOptions;
    await runCheckpointedTurn('codex', (credential) => runLegacyProviderCallWithShadow(writer, () =>
      dependencies.queryCodex(command, withCredentialHandle(chatTurnOptions, credential), writer)));
    return;
  }
  if (targetProvider === 'antigravity') {
    await runAdmittedLegacyProvider('antigravity', 'antigravity', 'cli', options =>
      dependencies.spawnAntigravity(command, options, writer));
    return;
  }
  if (targetProvider === 'opencode') {
    await runAdmittedLegacyProvider('opencode', 'opencode', 'cli', options =>
      dependencies.spawnOpenCode(command, options, writer));
    return;
  }
  if (targetProvider === 'glm') {
    // GL-8: agent mode + carrier armed → run GLM through the OpenCode carrier
    // (provider-prefixed `glm/<model>`, options.carrier=true so opencode-cli.js
    // takes its governed carrier path). Chat / flag-OFF keeps the unchanged path.
    if (glmCarrierRun) {
      const options = dispatchOptions as AnyRecord;
      const rawModel = typeof options.model === 'string' ? options.model.trim() : '';
      const carrierModel = rawModel
        ? (rawModel.startsWith('glm/') ? rawModel : `glm/${rawModel}`)
        : undefined;
      await runAdmittedLegacyProvider('glm', 'glm', 'opencode_carrier', admittedOptions =>
        dependencies.spawnOpenCode(
          command,
          { ...admittedOptions, carrier: true, ...(carrierModel ? { model: carrierModel } : {}) },
          writer,
        ));
    } else {
      await runAdmittedLegacyProvider('glm', 'glm', 'vendor_cli', options =>
        dependencies.spawnGlm(command, options, writer));
    }
    return;
  }
  if (targetProvider === 'dsh') {
    // T-2086/ADR-224: the ACP runtime; the ADR-134 permit encloses the turn.
    if (!dependencies.spawnDsh) {
      writer.send(createNormalizedMessage({
        kind: 'complete', provider: 'dsh', exitCode: 1, success: false,
        error: 'The DeepSeek Harness runtime is unavailable on this server.', notStarted: true,
        ...clientMsgIdEcho(data),
      }));
      return;
    }
    await runAdmittedLegacyProvider('dsh', 'dsh', 'acp', options =>
      dependencies.spawnDsh!(command, options, writer));
    return;
  }

  if (targetProvider === 'claude') {
    const claudeOptions = permissionOptionsFor('claude', 'claude', 'sdk', 'sdk_turn');
    if (!claudeOptions) return;
    // Same order as the admitted adapters: a revoked run never pays for a capture.
    if ((writer as FencedWriter).runFenceRevoked === true) return;
    // ADR-254 (qa I1): only a member's chat turn may carry the session-control tool.
    const chatTurnOptions = creation ? claudeOptions : Object.freeze({ ...claudeOptions, [SESSION_CONTROL_TURN]: true });
    await runCheckpointedTurn('claude', (credential) => runLegacyProviderCallWithShadow(writer, () =>
      dependencies.queryClaudeSDK(
        command,
        withCredentialHandle(chatTurnOptions, credential),
        writer,
      )));
    return;
  }

  writer.send(createNormalizedMessage({
    kind: 'complete',
    provider: targetProvider,
    exitCode: 1,
    success: false,
    error: `Provider "${targetProvider}" has no runtime handler on this deployment.`,
    ...clientMsgIdEcho(data),
    notStarted: true,
  }));
}

/**
 * Extracts the authenticated request user id in the formats currently produced
 * by platform and OSS auth code paths.
 *
 * Exported so the shell (PTY) path resolves the JWT-authenticated user id with
 * the exact same precedence as chat (B-MU-PTY-AUTH), keeping a single source of
 * truth for `request.user → userId` across both websocket routes.
 */
export function readRequestUserId(
  request: AuthenticatedWebSocketRequest | undefined
): string | number | null {
  const user = request?.user;
  if (!user) {
    return null;
  }

  if (typeof user.id === 'string' || typeof user.id === 'number') {
    return user.id;
  }

  if (typeof user.userId === 'string' || typeof user.userId === 'number') {
    return user.userId;
  }

  return null;
}

/**
 * T-2095: the final frame of a turn stopped during its pre-turn checkpoint,
 * before the provider started: the same aborted `complete` a stop produces,
 * echoing the turn's clientMsgId, marked `notStarted` (no provider ran).
 */
function stoppedBeforeStartFrame(
  provider: LLMProvider,
  sessionId: string | null | undefined,
  data: ChatIncomingMessage,
): ReturnType<typeof createNormalizedMessage> {
  return createNormalizedMessage({
    kind: 'complete', provider, exitCode: 0, success: true, aborted: true, notStarted: true,
    code: 'stopped_before_start', ...(sessionId ? { sessionId } : {}),
    ...clientMsgIdEcho(data),
  });
}

/** The 404-equivalent reply to a stop on a session the requester may not write. */
function abortRefusalFrame(sessionId: string, provider: ReturnType<typeof readProvider>): unknown {
  const refusal = {
    kind: 'complete',
    exitCode: 1,
    aborted: true,
    success: false,
    sessionId,
    abortFailed: true,
    error: 'Session not found',
    // B-577: ردٌّ على أمرِ إيقافٍ لجلسةٍ لا يملكها الطالب أو لا وجود
    // لها — ليس حكماً على جولة، فلا يكتب حالةً على محادثة أحد.
    notStarted: true,
  } as const;
  return provider ? createNormalizedMessage({ ...refusal, provider }) : refusal;
}

/** Today's `complete`/`aborted` frame for one stop, sent to the session's viewers. */
function abortCompleteFrame(
  outcome: Pick<TurnAbortOutcome, 'success' | 'resolvedSessionId' | 'abortReason' | 'provider' | 'code'>,
  sessionId: string,
  stoppedBy: TurnStoppedBy | null = null,
): unknown {
  const { success, provider } = outcome;
  const abortPayload = {
    kind: 'complete',
    exitCode: success ? 0 : 1,
    aborted: true,
    success,
    // Echo the session the abort resolved to so the client clears the
    // right run's spinner even when it sent an empty/stale id.
    sessionId: outcome.resolvedSessionId ?? sessionId,
    ...(success ? {} : { abortFailed: true, error: outcome.abortReason ?? 'abort failed' }),
    // B-213: an orphan-stop refusal carries a code the client maps to plain text.
    ...(!success && outcome.code ? { code: outcome.code } : {}),
    // ADR-173 P8 B4: every viewer (the starter included) reads who stopped it.
    ...(success && stoppedBy ? { stoppedBy } : {}),
  } as const;
  return provider ? createNormalizedMessage({ ...abortPayload, provider: provider as LLMProvider }) : abortPayload;
}

type AbortBridgeContext = {
  sessionId: string;
  userId: number | null;
  rawWs: unknown;
  expectedTurnKey: string | null;
};
type AbortBridgeResult = Pick<TurnAbortOutcome, 'success' | 'abortReason' | 'staleTarget' | 'notRunning'>
  & { resolvedSessionId?: string | null };
type AbortBridge = (
  dependencies: ChatWebSocketDependencies,
  context: AbortBridgeContext,
) => boolean | AbortBridgeResult | Promise<AbortBridgeResult>;

/**
 * Claude bridge. The SDK compares `expectedTurnKey` with the run's recorded
 * clientMsgId before its first await; an EMPTY id falls back only to the run on
 * this connection matching that key (or, for an old client, the newest run on
 * the connection — the brand-new-session race). B-ABORT-CROSSKILL: a named but
 * stale id never falls back.
 */
async function abortClaudeBridge(
  dependencies: ChatWebSocketDependencies,
  context: AbortBridgeContext,
): Promise<AbortBridgeResult> {
  const result = await dependencies.abortClaudeSDKSession(
    context.sessionId, context.rawWs ?? undefined, context.expectedTurnKey,
  );
  if (typeof result === 'boolean') {
    return { success: result, abortReason: null, staleTarget: false, notRunning: !result };
  }
  const staleTarget = result.staleTarget === true;
  return {
    success: result.aborted,
    abortReason: result.reason,
    staleTarget,
    notRunning: !result.aborted && !staleTarget && !result.sessionId,
    ...(result.sessionId ? { resolvedSessionId: result.sessionId } : {}),
  };
}

/**
 * dsh and Codex bridge (synchronous). An empty id picks a run on this socket: the one the
 * turn key started, or without a key the newest (Claude's abort-race rule); a
 * run of another turn is `staleTarget` and is not killed.
 */
function abortTurnScoped(
  abort: ChatWebSocketDependencies['abortCodexSession'] | undefined,
  context: AbortBridgeContext,
): boolean | AbortBridgeResult {
  const result = abort?.(context.sessionId, context.rawWs ?? undefined, context.expectedTurnKey) ?? false;
  if (typeof result === 'boolean') return result;
  const staleTarget = result.staleTarget === true;
  return {
    success: result.aborted, abortReason: staleTarget ? 'stale_target' : null,
    staleTarget, notRunning: !result.aborted && !staleTarget,
  };
}

/**
 * T-2093: one abort bridge per provider. Every bridge but Claude's is
 * synchronous, so the registry comparison and the kill happen in one tick.
 */
const PROVIDER_ABORT_BRIDGES: Readonly<Record<string, AbortBridge>> = Object.freeze({
  codex: (dependencies, context) => abortTurnScoped(dependencies.abortCodexSession, context),
  antigravity: (dependencies, { sessionId }) => dependencies.abortAntigravitySession(sessionId),
  opencode: (dependencies, { sessionId }) => dependencies.abortOpenCodeSession(sessionId),
  glm: (dependencies, { sessionId }) => dependencies.abortGlmSession(sessionId),
  dsh: (dependencies, context) => abortTurnScoped(dependencies.abortDshSession, context),
  claude: abortClaudeBridge,
});

/** Supervised turns (hosted HTTP, mechanical CLI) are asked before the bridges. */
function abortSupervisedTurn(
  dependencies: ChatWebSocketDependencies,
  provider: string | null,
  context: AbortBridgeContext,
): boolean {
  const clientMsgId = context.expectedTurnKey ?? undefined;
  const { sessionId, userId } = context;
  return abortHostedSupervisedTurn(dependencies.hostedTurnSupervisor, provider, sessionId, userId, clientMsgId)
    || abortCliSupervisedTurn(dependencies.cliTurnSupervisor, provider, sessionId, userId, clientMsgId);
}

/** ADR-173 P5: only a Claude turn has a stop right of its own beyond the abort write gate. */
const hasTurnStopRight = (provider: ReturnType<typeof readProvider>): boolean => provider === 'claude';

type TurnStopDependencies = Pick<ChatWebSocketDependencies,
  'getSessionProvider' | 'authorizeClaudeTurnStop' | 'pendingTurnStarts'>;

/** B-1985: the P5 stop right over a Claude turn still in its pre-turn checkpoint (never stuck). */
function decidePendingStartStop(sessionId: string, userId: number | null, pending: PendingTurnStart) {
  return decideTurnStop({ sessionId, requesterUserId: userId, starterUserId: pending.starterUserId, stuck: false });
}

/** B-1985: the verdict on a turn no run knows yet, audited like a running one; null when none is pending. */
function authorizePendingStartStop(dependencies: TurnStopDependencies, sessionId: string, userId: number | null) {
  const starts = dependencies.pendingTurnStarts ?? pendingTurnStarts;
  const request = { sessionId, turnKey: null, userId, connection: null };
  const pending = starts.find({ ...request, mayStop: (entry) => decidePendingStartStop(sessionId, userId, entry).allowed })
    ?? starts.find(request);
  if (!pending) return null;
  const { starterUserId } = pending;
  const { allowed, role } = decidePendingStartStop(sessionId, userId, pending);
  if (role !== 'starter') {
    auditSharedTurn('shared_turn_stop', userId, { sessionId, starterUserId, role, allowed, stuck: false });
  }
  return { allowed, role, stuck: false, starterUserId };
}

/**
 * ADR-173 rev.3 P5 (owner decision 2): after the abort write gate, a Claude turn is
 * stopped only by its starter, the project owner or a platform admin, or by another
 * shared writer once it is stuck (the run decides and audits). Returns the refusal
 * frame, or null when the stop may proceed (another provider, an empty id, no wiring).
 */
export function refuseForeignTurnStop(
  dependencies: TurnStopDependencies,
  sessionId: string,
  requestedProvider: ReturnType<typeof readProvider>,
  userId: string | number | null,
): ReturnType<typeof createNormalizedMessage> | null {
  return decideTurnStopRequest(dependencies, sessionId, requestedProvider, userId).refusal;
}

/** ADR-173 P8 B4: who stopped a turn they did not start, as every viewer reads it. */
export type TurnStoppedBy = { userId: number; name: string };

function stopperDisplayName(userId: number): string {
  try {
    const name = databaseModule.userDb.getUserById(userId)?.username;
    if (typeof name === 'string' && name) return name;
  } catch {
    /* fall through to the neutral label */
  }
  return `member ${userId}`;
}

/**
 * {@link refuseForeignTurnStop} with the attribution of an allowed stop: when the
 * requester is not the turn's starter, `stoppedBy` names them for the aborted
 * `complete` every viewer receives (P8 B4). The run decides, and audits, once.
 */
export function decideTurnStopRequest(
  dependencies: TurnStopDependencies,
  sessionId: string,
  requestedProvider: ReturnType<typeof readProvider>,
  userId: string | number | null,
): { refusal: ReturnType<typeof createNormalizedMessage> | null; stoppedBy: TurnStoppedBy | null } {
  if (!sessionId || !dependencies.authorizeClaudeTurnStop) return { refusal: null, stoppedBy: null };
  const provider = resolveSessionControlProvider(sessionId, requestedProvider, dependencies.getSessionProvider);
  if (!hasTurnStopRight(provider)) return { refusal: null, stoppedBy: null };
  const requester = toNumericUserId(userId);
  const running = dependencies.authorizeClaudeTurnStop(sessionId, requester);
  // An allowed verdict without a role = no run to judge; a start may still be pending.
  const pending = running.allowed && running.role === null && isSharedSessionWritingEnabled()
    ? authorizePendingStartStop(dependencies, sessionId, requester) : null;
  const verdict = pending ?? running;
  if (verdict.allowed) {
    const starter = toNumericUserId(verdict.starterUserId);
    const foreign = requester !== null && starter !== null && starter !== requester;
    return { refusal: null, stoppedBy: foreign ? { userId: requester, name: stopperDisplayName(requester) } : null };
  }
  return { stoppedBy: null, refusal: createNormalizedMessage({
    kind: 'complete', exitCode: 1, aborted: true, success: false, sessionId, provider: 'claude',
    abortFailed: true, code: 'turn_stop_forbidden', notStarted: true,
    error: 'Only the member who started this turn, the project owner or a platform admin can stop it; '
      + 'other members can stop it once it is stuck.',
    busyBy: verdict.starterUserId ?? null, stuck: verdict.stuck, canStop: false,
  }) };
}

/**
 * Stops the in-flight turn of `sessionId` through the provider that owns it —
 * the dispatch chain of the `abort-session` message, extracted so the server
 * can also stop a turn itself (ADR-172 م1: a removed member's in-flight turns).
 * Authorization is the CALLER's job. `rawWs` is only the claude no-id fallback.
 *
 * T-2093: with `expectedTurnKey`, a registry entry naming ANOTHER turn returns
 * `staleTarget` and kills nothing; no entry keeps today's session-wide stop.
 * The comparison and the bridge call share one tick (no await between them).
 */
export async function abortSessionTurn(
  dependencies: ChatWebSocketDependencies,
  sessionId: string,
  requestedProvider: ReturnType<typeof readProvider>,
  userId: number | null,
  rawWs: unknown = null,
  expectedTurnKey: string | null = null,
  options: { parkPeers?: boolean; orphanStop?: boolean } = {},
): Promise<TurnAbortOutcome & { provider: ReturnType<typeof resolveSessionControlProvider> }> {
  // ADR-219 P2 (T-2208): a member's Stop (a socket) or their agent's control_sessions stop
  // (qa M3) parks relayed messages; access-loss stops do not. The park lands BEFORE the
  // stop, so no relay pass can claim in between (qa M1), and is undone when nothing was
  // stopped (qa L2).
  const parkPeers = options.parkPeers ?? Boolean(rawWs);
  const park = (id: string | null | undefined): (() => void) | null => {
    if (!parkPeers || !id) return null;
    try { return dependencies.parkPeerDeliveries?.(id) ?? null; } catch { return null; /* never fails the stop */ }
  };
  const undo = park(sessionId);
  let outcome = await abortSessionTurnOnce(dependencies, sessionId, requestedProvider, userId, rawWs, expectedTurnKey);
  if (options.orphanStop && !outcome.success && outcome.notRunning) {
    outcome = { ...outcome, ...stopOrphanRun(dependencies, sessionId, userId) };
  }
  if (!outcome.success) {
    try { undo?.(); } catch { /* the stop's answer stands */ }
  } else if (outcome.resolvedSessionId && outcome.resolvedSessionId !== sessionId) {
    park(outcome.resolvedSessionId);
  }
  return outcome;
}

/** The part of an abort outcome the orphan stop decides (never the provider or the id). */
type OrphanStopOutcome = Partial<Pick<TurnAbortOutcome, 'success' | 'notRunning' | 'abortReason' | 'code'>>;

const ORPHAN_STOP_OUTCOMES: Readonly<Record<string, OrphanStopOutcome>> = Object.freeze({
  signalled: { success: true, notRunning: false, abortReason: null },
  forbidden: { success: false, notRunning: false, abortReason: 'turn_stop_forbidden', code: 'turn_stop_forbidden' },
  unstoppable: { success: false, notRunning: false, abortReason: 'orphan_run_unstoppable', code: 'orphan_run_unstoppable' },
  failed: { success: false, notRunning: false, abortReason: 'abort failed' },
});

/**
 * B-213 (owner decision D1): STOP on a reply that outlived a restart. Reached only when no
 * run of this process was stopped, for a NON-EMPTY id the caller named, and only after
 * `mayRequestStop` passes here again: the empty-id connection fallback can never
 * reach the ledger or a signal. The ledger checks the stop right from the stored starter
 * (ADR-173 P5), audits a non-starter, and sends one SIGINT to the CLI pid only.
 */
function stopOrphanRun(
  dependencies: ChatWebSocketDependencies,
  sessionId: string,
  userId: number | null,
): OrphanStopOutcome {
  if (!sessionId || !dependencies.orphanRuns || !mayRequestStop(sessionId, userId)) return {};
  let verdict: ReturnType<OrphanRunPort['stop']>;
  try {
    verdict = dependencies.orphanRuns.stop(sessionId, userId);
  } catch {
    verdict = 'failed';
  }
  return ORPHAN_STOP_OUTCOMES[verdict] ?? {};
}

/** B-213: the display half of the orphan port; a fault answers today's `false`. */
function isOrphanRunAliveFor(dependencies: ChatWebSocketDependencies, sessionId: string): boolean {
  if (!sessionId || !dependencies.orphanRuns) return false;
  try {
    return dependencies.orphanRuns.isAlive(sessionId) === true;
  } catch {
    return false;
  }
}

/** The stop itself, without the relay's park (see abortSessionTurn). */
async function abortSessionTurnOnce(
  dependencies: ChatWebSocketDependencies,
  sessionId: string,
  requestedProvider: ReturnType<typeof readProvider>,
  userId: number | null,
  rawWs: unknown,
  expectedTurnKey: string | null,
): Promise<TurnAbortOutcome & { provider: ReturnType<typeof resolveSessionControlProvider> }> {
  const provider = resolveSessionControlProvider(sessionId, requestedProvider, dependencies.getSessionProvider);
  const base = {
    provider, success: false, resolvedSessionId: sessionId || null, abortReason: null as string | null,
    staleTarget: false, notRunning: false,
  };
  const registry = dependencies.activeTurnRegistry ?? activeTurnRegistry;
  if (sessionId && expectedTurnKey && registry.verdict(sessionId, expectedTurnKey) === 'stale') {
    return { ...base, abortReason: 'stale_target', staleTarget: true };
  }
  // T-2095: a turn still in its pre-turn checkpoint has no provider session to
  // abort yet; marking it stopped keeps the provider from ever starting.
  const pendingStart = (dependencies.pendingTurnStarts ?? pendingTurnStarts).stop({
    sessionId, turnKey: expectedTurnKey, userId, connection: rawWs,
    mayStop: (entry) => !hasTurnStopRight(provider) || !isSharedSessionWritingEnabled()
      || decidePendingStartStop(sessionId, userId, entry).allowed,
  });
  if (pendingStart) {
    return { ...base, success: true, resolvedSessionId: pendingStart.sessionId ?? base.resolvedSessionId };
  }
  const context = { sessionId, userId, rawWs, expectedTurnKey };
  if (abortSupervisedTurn(dependencies, provider, context)) return { ...base, success: true };
  const bridge = provider ? PROVIDER_ABORT_BRIDGES[provider] : undefined;
  if (!bridge) return { ...base, abortReason: 'provider runtime unavailable', notRunning: true };
  const result = await bridge(dependencies, context);
  if (typeof result === 'boolean') return { ...base, success: result, notRunning: !result };
  return { ...base, ...result, resolvedSessionId: result.resolvedSessionId ?? base.resolvedSessionId };
}

/**
 * ADR-254 (T-2209): stops `sessionId`'s running turn for `userId` with no socket —
 * the agent `control_sessions` tool. The caller has passed the write gate. Same
 * stop right as abort-session (ADR-173 P5: starter, project owner or admin, any
 * writer once stuck), scoped to the turn the registry names now (T-2093: a newer
 * turn is never killed). An empty id is refused: it must never reach the
 * connection fallback. Viewers receive the aborted `complete` naming the stopper.
 */
export async function stopSessionTurnForUser(
  dependencies: ChatWebSocketDependencies,
  sessionId: string,
  userId: number,
  broadcast: (sessionId: string, serialized: string) => number = websocketWriterService.broadcastToSessionMirrors,
): Promise<StopOutcome> {
  if (!sessionId) return { stopped: false, code: 'stop_failed' };
  const decision = decideTurnStopRequest(dependencies, sessionId, null, userId);
  if (decision.refusal) return { stopped: false, code: 'stop_forbidden' };
  const registry = dependencies.activeTurnRegistry ?? activeTurnRegistry;
  const expectedTurnKey = registry.get(sessionId)?.turnKey ?? null;
  const outcome = await abortSessionTurn(dependencies, sessionId, null, userId, null, expectedTurnKey, {
    parkPeers: true, orphanStop: true,
  });
  if (outcome.staleTarget) return { stopped: false, code: 'turn_changed' };
  if (outcome.success) {
    try {
      broadcast(sessionId, JSON.stringify(abortCompleteFrame(outcome, sessionId, decision.stoppedBy)));
    } catch { /* the stop happened; a lost frame is not a failed stop */ }
    return { stopped: true, code: null };
  }
  if (outcome.abortReason === 'provider runtime unavailable') return { stopped: false, code: 'provider_runtime_unavailable' };
  return outcome.notRunning ? { stopped: false, code: 'not_running' } : { stopped: false, code: 'stop_failed' };
}

/**
 * Handles authenticated chat websocket messages used by the main chat panel.
 */
export function handleChatConnection(
  ws: WebSocket,
  request: AuthenticatedWebSocketRequest,
  dependencies: ChatWebSocketDependencies
): void {
  console.log('[INFO] Chat WebSocket connected');
  // [WS-DIAG] Socket birth marker — used to compute socket lifetime at close and
  // to correlate a reconnecting socket with a prior active stream. Diagnostic only.
  const wsDiagOpenedAt = Date.now();
  const wsDiagSocketId = `s${wsDiagOpenedAt.toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  console.log(
    `[WS-DIAG] open socket=${wsDiagSocketId} activeClaudeSessions=`
    + `${JSON.stringify(dependencies.getActiveClaudeSDKSessions())}`
  );
  connectedClients.add(ws);

  // Live presence (B-MU-UX-PRESENCE): register this authenticated socket as
  // "connected". The userId is read strictly from the JWT-authenticated request
  // (same precedence as the chat writer), never from client input.
  const presenceUserId = readRequestUserId(request);
  presenceConnect(ws, request.user, presenceUserId);

  // Stamp the JWT-derived identity on the shared socket so broadcasters (e.g.
  // the sessions watcher's `projects_updated`) can compute per-user fields like
  // `isMember` for each client (B-MU-UX-FIX-WSMEMBER).
  (ws as RealtimeClientConnection).userId = presenceUserId;

  // Open-sessions counter: push the initial server-wide count to this client
  // immediately; afterwards it only receives change broadcasts.
  sendOpenSessionsCount(ws as RealtimeClientConnection);

  const writer: WebSocketWriter = new websocketWriterService.WebSocketWriter(ws, presenceUserId);

  /**
   * Raw, UNICAST send to THIS socket: bypasses WebSocketWriter entirely, so a
   * payload carrying a `sessionId` is never fanned out to that session's mirrors.
   * Used for the /btw side channel (contract C2) and for attach-replay, where the
   * payloads belong to the requesting socket alone.
   */
  const sendRawToThisSocket = (payload: unknown): void => {
    if ((ws as { readyState?: number }).readyState === WS_OPEN_STATE) {
      ws.send(JSON.stringify(payload));
    }
  };

  // T-881 flood guard: at most ONE in-flight /btw side query per socket. The
  // second is refused with `busy` until the first reaches a terminal state.
  let btwInFlight = false;
  // A-1 teardown state for the socket's current in-flight /btw fork. `interrupt`
  // tears the fork down; `release` frees both flood slots (per-socket + per-user).
  // Both are null between queries. `btwSocketClosed` guards the race where the
  // socket closes before the fork's onStarted handle has arrived.
  let btwSocketClosed = false;
  let btwActiveInterrupt: (() => void) | null = null;
  let btwActiveRelease: (() => void) | null = null;
  // T-1090: one in-flight `/btw` FORK per socket (its own guard, so a fork and a
  // side query never block each other — they cost different resources).
  let btwForkInFlight = false;
  // ADR-249: this socket's excerpt-preview queue (one in flight), made on first use.
  let submitExcerptPreview: ((job: () => Promise<unknown>) => Promise<void>) | null = null;
  // /btw replies go to THIS requesting socket ALONE (contract C2): a raw send
  // that bypasses WebSocketWriter entirely, so there is no sessionId-keyed
  // fan-out to mirrors. btw payloads carry `btwId`, never `sessionId`.
  // ADR-210 (T-2036): btw text derives from the session transcript, so it is
  // masked like any other viewer egress (chunks through a stream masker).
  const sendBtwRaw = createBtwDisplaySink((payload: Record<string, unknown>): void => {
    sendRawToThisSocket(payload);
  });

  ws.on('message', async (rawMessage) => {
    if (!assertRealtimePrincipalCurrent(request.user)) {
      ws.close(4401, 'identity_revoked');
      return;
    }
    return withLocalUpdateWriterLease('websocket-message', async () => {
    let failedCommandIdentity: Record<string, string> | null = null;
    let providerDispatchEntered = false;
    try {
      const parsed = parseIncomingJsonObject(rawMessage);
      if (!parsed) {
        throw new Error('Invalid websocket payload');
      }

      const data = parsed as ChatIncomingMessage;
      failedCommandIdentity = readFailedCommandIdentity(data);
      const messageType = data.type;
      if (!messageType) {
        throw new Error('Message type is required');
      }

      const retiredCommandProvider = retiredProviderOfCommandType(messageType);
      if (retiredCommandProvider) {
        writer.send(retiredProviderRefusal(retiredCommandProvider as LLMProvider, data));
        return;
      }

      const isProviderEffectMessage = messageType in COMMAND_TYPE_TO_PROVIDER
        || messageType === 'btw-query';
      if (isProviderEffectMessage
        && request.user?.authenticationKind === 'platform_unverified') {
        if (messageType === 'btw-query') {
          sendRawToThisSocket({
            type: 'btw-error',
            btwId: typeof data.btwId === 'string' ? data.btwId : '',
            code: 'platform_actor_unverified',
            message: 'Platform provider effects require a verified actor.',
          });
        } else {
          writer.send(createNormalizedMessage({
            kind: 'complete',
            provider: COMMAND_TYPE_TO_PROVIDER[messageType],
            exitCode: 1,
            success: false,
            code: 'platform_actor_unverified',
            error: 'Platform provider effects require a verified actor.',
            notStarted: true,
            ...clientMsgIdEcho(data),
          }));
        }
        return;
      }

      // B-PRIV: refuse to start/resume a run inside a private project the
      // authenticated user is not a member of (404-equivalent over WS).
      const isSpawnMessage =
        messageType in COMMAND_TYPE_TO_PROVIDER;
      if (isSpawnMessage && !isSpawnProjectWritable(data, presenceUserId)) {
        writer.send(
          createNormalizedMessage({
            kind: 'complete',
            provider: COMMAND_TYPE_TO_PROVIDER[messageType],
            exitCode: 1,
            success: false,
            ...projectWriteRefusal(readSpawnFolder(data), presenceUserId),
            ...clientMsgIdEcho(data),
            // B-577 (بند أمني): رفضٌ قبل الإقلاع لا يُنتج حالةً على محادثة
            // لم تعمل — انظر الموضع الأول أعلاه.
            notStarted: true,
          })
        );
        return;
      }

      if (messageType in COMMAND_TYPE_TO_PROVIDER) {
        let lease: { release(): void } | null = null;
        try {
          lease = await dependencies.acquireWriterLease?.('provider-turn') ?? null;
          if (!isSpawnProjectWritable(data, presenceUserId)) {
            writer.send(createNormalizedMessage({
              kind: 'complete', provider: COMMAND_TYPE_TO_PROVIDER[messageType],
              exitCode: 1, success: false, ...projectWriteRefusal(readSpawnFolder(data), presenceUserId),
              notStarted: true, ...clientMsgIdEcho(data),
            }));
            return;
          }
          providerDispatchEntered = true;
          await dispatchProviderCommand(
            messageType,
            data,
            writer,
            dependencies,
            presenceUserId,
            request.user,
          );
        } catch (error) {
          if (error instanceof Error && error.message.startsWith('update_')) {
            writer.send(createNormalizedMessage({
              kind: 'complete', provider: COMMAND_TYPE_TO_PROVIDER[messageType],
              exitCode: 1, success: false, code: 'update_maintenance_active',
              error: 'Source update maintenance is active.', notStarted: true,
              ...clientMsgIdEcho(data),
            }));
            return;
          }
          throw error;
        } finally {
          lease?.release();
        }
        return;
      }

      if (messageType === 'abort-session') {
        const sessionId = typeof data.sessionId === 'string' ? data.sessionId : '';
        // B-SEC-ABORT-GUARD: the spawn guard above (`isSpawnMessage`) covers only
        // LAUNCH commands, so until now this handler killed whatever sessionId a
        // client typed — any user could abort any user's run. Aborting is a WRITE
        // on someone's live work, so it takes the write gate (visibility + the
        // B-105/B-138 membership predicates), not the read gate. An empty id is
        // deliberately still allowed: it resolves against the newest active run on
        // THIS socket (the brand-new-session STOP race) and can never match another
        // provider's map. Refusal echoes the same 404-equivalent shape a miss does.
        const requestedControlProvider = readProvider(data.provider);
        const refuseAbort = (refusedSessionId: string): void => {
          console.log(
            `[WS-SEC] abort-session refused socket=${wsDiagSocketId} `
            + `session=${refusedSessionId} user=${JSON.stringify(presenceUserId)} reason=not-writable`
          );
          writer.send(abortRefusalFrame(refusedSessionId, requestedControlProvider));
        };
        // T-2093 (ADR-TURN-SCOPED-CONTROL): a client that names its command gets
        // write check → LRU → turn-scoped stop and a receipt on THIS socket. A
        // message without `commandId` keeps the exact legacy path below.
        const abortCommandId = readControlCommandId(data.commandId);
        const requesterId = toNumericUserId(presenceUserId);
        if (abortCommandId && requesterId != null) {
          let turnStopDecision: ReturnType<typeof decideTurnStopRequest> | null = null;
          await executeTurnScopedAbort({
            userId: requesterId, commandId: abortCommandId, sessionId, targetTurnKey: readTurnKey(data.targetTurnKey),
          }, {
            lru: dependencies.controlCommandLru ?? controlCommandLru,
            registry: dependencies.activeTurnRegistry ?? activeTurnRegistry,
            connectionWriter: writer,
            isWritable: (candidate) => mayRequestStop(candidate, presenceUserId),
            // ADR-173 P5: the same stop right as the legacy path, checked before the LRU.
            authorizeStop: (target) => {
              turnStopDecision = decideTurnStopRequest(dependencies, target, requestedControlProvider, presenceUserId);
              if (turnStopDecision.refusal) writer.send(turnStopDecision.refusal);
              return !turnStopDecision.refusal;
            },
            abort: (target, expectedTurnKey) => abortSessionTurn(
              dependencies, target, requestedControlProvider, requesterId, ws, expectedTurnKey,
              // B-213: only a client-named id may reach the orphan stop, never a resolved empty one.
              { orphanStop: Boolean(sessionId) },
            ),
            sendTurnFrame: (target, outcome) => writer.send(
              abortCompleteFrame(outcome, target, turnStopDecision?.stoppedBy ?? null),
            ),
            sendRefusal: refuseAbort,
            sendReceipt: (receipt: ControlReceipt) => sendRawToThisSocket(receipt),
          });
          return;
        }
        if (sessionId && !mayRequestStop(sessionId, presenceUserId)) {
          refuseAbort(sessionId);
          return;
        }
        const stopDecision = decideTurnStopRequest(dependencies, sessionId, requestedControlProvider, presenceUserId);
        if (stopDecision.refusal) {
          writer.send(stopDecision.refusal);
          return;
        }
        // T-874(3): abort the session's OWN persisted provider, not the
        // client-declared one (which may be the current global picker selection).
        // Empty/unknown id falls back to the client provider, preserving Claude's
        // empty-sessionId abort-race fallback below.
        const outcome = await abortSessionTurn(
          dependencies,
          sessionId,
          requestedControlProvider,
          requesterId,
          ws,
          null,
          // B-213: the empty-id fallback above never reaches the orphan stop.
          { orphanStop: Boolean(sessionId) },
        );
        writer.send(abortCompleteFrame(outcome, sessionId, stopDecision.stoppedBy));
        return;
      }

      // T-1903 (ADR-190): mid-turn steer by a member who did not start the
      // running turn. Every check (write access, provider capability, starter
      // consent, turn authority, limits) lives in handleSessionSteer and fails
      // closed; the verdict goes to THIS socket only, while queue/delivery
      // events reach the starter and mirrors through the run's own writer.
      // ADR-249: read-only excerpt preview for the composer; this socket only.
      // One in-flight preview per socket; a newer request supersedes the older.
      if (messageType === 'session-excerpt-preview') {
        const excerptModule = await import('@/modules/session-excerpt/index.js');
        submitExcerptPreview ??= excerptModule.createExcerptPreviewQueue(sendRawToThisSocket);
        await submitExcerptPreview(() => excerptModule.handleSessionExcerptPreview(data as Record<string, unknown>, {
          senderUserId: toNumericUserId(presenceUserId),
          interactive: mentionOriginForPrincipal(request.user) !== null,
          getSessionProjectPath: (sessionId) => databaseModule.sessionsDb.getSessionById(sessionId)?.project_path ?? null,
          canReadSession: excerptModule.canSenderReadSession,
        }, dependencies.sessionExcerpts ?? excerptModule.createSessionExcerptService()));
        return;
      }

      if (messageType === 'session-steer') {
        const senderUserId = toNumericUserId(presenceUserId);
        sendRawToThisSocket(await handleSessionSteerWithImages(data, {
          senderUserId,
          interactive: mentionOriginForPrincipal(request.user) !== null,
          sessionOwner: (sessionId) => databaseModule.participantsDb.resolveStrictSpawnOwnerUserId(sessionId),
          isWritable: (sessionId, userId) => Boolean(sessionId) && isSessionWritableByUser(sessionId, userId),
          getSessionProvider: (sessionId) => {
            const provider = databaseModule.sessionsDb.getSessionById(sessionId)?.provider;
            return typeof provider === 'string' ? provider : null;
          },
          getDisplayName: (userId) => databaseModule.userDb.getUserById(userId)?.username ?? null,
        }, storeSteerImages, resolveSessionSteerFiles));
        return;
      }

      // T-881: /btw side query — a read-only "by the way" question answered
      // against a LIVE session by forking it, WITHOUT touching the live stream.
      // The design gate approved "البديل 2" (SDK fork); every gate is enforced
      // here (visibility, provider, flood) and in spawnClaudeSideQuery (fork
      // isolation, read-only tools, per-user env). Replies go to THIS socket ONLY.
      if (messageType === 'btw-query') {
        const btwId = typeof data.btwId === 'string' ? data.btwId : '';
        // Without a correlation id the client cannot match the reply — drop it.
        if (!btwId) {
          return;
        }
        if (Buffer.byteLength(btwId, 'utf8') > BTW_MAX_ID_BYTES) {
          // Do not reflect the attacker-controlled oversized id. The empty id
          // deliberately cannot be mistaken for a valid correlation token.
          sendBtwRaw({
            type: 'btw-error',
            btwId: '',
            code: 'invalid_request',
            message: `The /btw id exceeds ${BTW_MAX_ID_BYTES} UTF-8 bytes.`,
          });
          return;
        }
        const btwSessionId = typeof data.sessionId === 'string' ? data.sessionId.trim() : '';
        const question = typeof data.question === 'string' ? data.question : '';
        const upToMessageId =
          typeof data.upToMessageId === 'string' && data.upToMessageId.trim() !== ''
            ? data.upToMessageId.trim()
            : null;

        // [BTW] diagnostic: log EVERY /btw error emitted at the WS layer (gate
        // rejections here + fork errors forwarded from spawnClaudeSideQuery's
        // onError). Code + session + userId type/value + message ONLY — never the
        // question text, conversation content, or any credential/token/secret.
        const emitBtwError = (
          code: string,
          message: string,
          extra: Readonly<Record<string, unknown>> = {},
        ): void => {
          console.warn(
            `[BTW] ws emit-error session=${btwSessionId || '<none>'} code=${code} `
            + `userIdType=${typeof presenceUserId} userIdValue=${String(presenceUserId)} `
            + `msg=${message}`
          );
          sendBtwRaw({ type: 'btw-error', btwId, ...extra, code, message });
        };

        if (Buffer.byteLength(question, 'utf8') > BTW_MAX_QUESTION_BYTES) {
          emitBtwError(
            'invalid_request',
            `The /btw question exceeds ${BTW_MAX_QUESTION_BYTES} UTF-8 bytes.`
          );
          return;
        }

        // Flood guard (C: busy): one in-flight /btw per socket.
        if (btwInFlight) {
          emitBtwError('busy', 'Another /btw query is already running on this connection.');
          return;
        }
        if (!btwSessionId) {
          emitBtwError('session_not_found', 'No session was specified for the /btw query.');
          return;
        }
        // C3 content-visibility gate: a non-member never forks a private-project
        // session (same 404-equivalent the mirror/attach path returns). Checked
        // BEFORE any fork is spawned.
        if (!isSessionVisibleToUser(btwSessionId, presenceUserId)) {
          emitBtwError('not_visible', 'Session not found.');
          return;
        }
        // B-1647 (owner decision 2026-10-16): a /btw question forks and runs the
        // session's context, so it takes the SAME write gate as a composer send —
        // a read-only viewer may look at the conversation but not ask into it.
        if (!isSessionWritableByUser(btwSessionId, presenceUserId)) {
          emitBtwError('btw_forbidden', 'You need write access to this session to ask a side question.');
          return;
        }
        // Restricted to providers with a native, isolated thread-fork path.
        // An unknown session (no persisted row) is session_not_found; another session is
        // unsupported_provider. Neither spawns a fork.
        //
        // Engine axis (B-358): this caller does NOT resolve or pass an
        // engineProvider — a comment here used to claim the engine was "sealed
        // with the session" while nothing passed it, so every /btw on a
        // vendor-pinned session ran on official Anthropic. The fork now reads
        // the pin server-side itself (spawnClaudeSideQuery →
        // sessions.engine_provider, ADR-088); do not add a client-supplied
        // engine parameter back here.
        const sessionProvider = dependencies.getSessionProvider(btwSessionId);
        if (sessionProvider === null) {
          emitBtwError('session_not_found', 'Session not found.');
          return;
        }
        if (sessionProvider !== 'claude' && sessionProvider !== 'codex') {
          emitBtwError(
            'unsupported_provider',
            `/btw does not support "${sessionProvider}" sessions.`
          );
          return;
        }
        if (sessionProvider === 'codex' && typeof dependencies.spawnCodexSideQuery !== 'function') {
          emitBtwError('unsupported_provider', 'Codex /btw is not available on this server.');
          return;
        }
        // Fork cwd = the session's project path so CLAUDE.md / project settings
        // load in the session's own context. Best-effort lookup (null on any miss).
        let btwProjectPath: string | null = null;
        try {
          btwProjectPath = databaseModule.sessionsDb.getSessionById(btwSessionId)?.project_path ?? null;
        } catch {
          btwProjectPath = null;
        }
        // A-2.3 / A-3 gate: a /btw fork MUST run inside the session's project. If
        // the path is unknown we refuse (sdk_error) rather than let the fork
        // inherit the server cwd — the fork layer enforces the same, this is the
        // gate that must pass BEFORE the accept frame below.
        if (!btwProjectPath || btwProjectPath.trim() === '') {
          emitBtwError('sdk_error', 'The project path for this session could not be determined.');
          return;
        }
        // ADR-152 A1 §3.5: a /btw fork is a model run on the REQUESTER's
        // credential — refused before the accept frame when none is linked.
        const btwCredentialRefusal = credentialTurnRefusal(dependencies, data, presenceUserId, {
          provider: sessionProvider, mode: 'chat', model: null, sessionId: btwSessionId,
        });
        if (btwCredentialRefusal) {
          emitBtwError(btwCredentialRefusal.code, btwCredentialRefusal.message,
            btwCredentialRefusal.payload ? { credential: btwCredentialRefusal.payload } : {});
          return;
        }
        // A-4 per-user flood cap (busy): across ALL of this user's sockets.
        if (btwUserInFlight(presenceUserId) >= BTW_MAX_INFLIGHT_PER_USER) {
          emitBtwError('busy', 'You have too many /btw queries running. Try again shortly.');
          return;
        }

        // T-1854 (qa M3/M7): a /btw fork is a run too. Under enforcement it is
        // admitted into the fenced-run registry BEFORE its first await, and a
        // revocation interrupts it. An unregistered project is refused below.
        const btwProject = databaseModule.projectsDb?.getProjectPath?.(btwProjectPath);
        const btwProjectId = typeof btwProject?.project_id === 'string' ? btwProject.project_id : '';
        let btwRevoked = false;
        let btwOnRevoked: (() => void) | null = null;
        let btwFencedRun: ReturnType<typeof armFencedRun> = null;
        if (isProjectMembershipEnforced() && btwProjectId) {
          btwFencedRun = armFencedRun({
            projectId: btwProjectId,
            userId: toNumericUserId(presenceUserId),
            onRevoke: () => {
              btwRevoked = true;
              btwOnRevoked?.();
            },
          });
          if (!btwFencedRun) {
            emitBtwError('project_access_changed', 'Project access changed.');
            return;
          }
        }

        // A-3: every gate has passed — ACK acceptance to the requester BEFORE the
        // fork spawns, so the client can cancel its fallback timeout. Then reserve
        // both flood slots (per-socket + per-user).
        let btwWriterLease: { release(): void } | null = null;
        try {
          btwWriterLease = await dependencies.acquireWriterLease?.('provider-side-query') ?? null;
        } catch {
          releaseFencedRun(btwFencedRun);
          emitBtwError('update_maintenance_active', 'Source update maintenance is active.');
          return;
        }
        // qa M7: re-check after every await, before anything is accepted.
        if (btwRevoked) {
          btwWriterLease?.release();
          releaseFencedRun(btwFencedRun);
          emitBtwError('project_access_changed', 'Project access changed.');
          return;
        }
        let btwPermissionExecution: PermissionExecutionHandle | null = null;
        {
          const projectId = btwProjectId;
          if (presenceUserId == null || !projectId) {
            btwWriterLease?.release();
            releaseFencedRun(btwFencedRun);
            emitBtwError('permission_launch_context_invalid', 'Permission context is unavailable.');
            return;
          }
          try {
            const permission = dependencies.authorizeProviderExecution(request.user, {
              launchId: `btw:${btwId}`,
              principalId: `user:${presenceUserId}`,
              sessionId: btwSessionId,
              projectId,
              workspacePath: btwProjectPath,
              provider: sessionProvider,
              body: sessionProvider,
              engine: sessionProvider === 'codex' ? 'app_server' : 'sdk_side_query',
              entrypoint: 'ws.btw',
              purpose: 'sdk_turn',
              effectFootprint: 'external',
            });
            if (permission.kind === 'denied') {
              btwWriterLease?.release();
              releaseFencedRun(btwFencedRun);
              emitBtwError('permission_denied', 'The side-query permission is unavailable.');
              return;
            }
            btwPermissionExecution = permission.execution;
          } catch (error) {
            btwWriterLease?.release();
            releaseFencedRun(btwFencedRun);
            const failure = reportAdmissionFailure({
              entrypoint: 'ws.btw', sessionId: btwSessionId, userId: presenceUserId,
              provider: sessionProvider, purpose: 'sdk_turn',
            }, error);
            const { code: failureCode, ...failureExtra } = admissionFailurePayload(failure);
            emitBtwError(failureCode, 'Permission admission failed closed.', failureExtra);
            return;
          }
        }
        sendBtwRaw({ type: 'btw-accepted', btwId });
        // [BTW] diagnostic: request accepted — ALL pre-launch gates passed, logged
        // BEFORE the fork spawns so a silent pre-query() failure still leaves a
        // trail. Session + userId type/value ONLY (never the question/content).
        console.log(
          `[BTW] ws accepted session=${btwSessionId} `
          + `userIdType=${typeof presenceUserId} userIdValue=${String(presenceUserId)}`
        );
        btwInFlight = true;
        acquireBtwUserSlot(presenceUserId);
        let btwReleased = false;
        const releaseBtw = (): void => {
          if (btwReleased) {
            return;
          }
          btwReleased = true;
          btwInFlight = false;
          releaseBtwUserSlot(presenceUserId);
          btwWriterLease?.release();
          btwWriterLease = null;
          releaseFencedRun(btwFencedRun);
          btwActiveInterrupt = null;
          btwActiveRelease = null;
        };
        btwActiveRelease = releaseBtw;

        const spawnSideQuery = sessionProvider === 'codex'
          ? dependencies.spawnCodexSideQuery!
          : dependencies.spawnClaudeSideQuery;
        let btwPermissionStarted = false;
        let btwPermissionSettled = false;
        const settleBtwPermission = (
          outcome: 'succeeded' | 'failed' | 'spawn_failed' | 'reconciled_unknown',
        ): void => {
          if (!btwPermissionExecution || btwPermissionSettled) return;
          btwPermissionSettled = true;
          try {
            btwPermissionExecution.settle(outcome);
          } catch {
            // The gateway durably blocks the generation on terminal ambiguity.
          }
        };
        btwOnRevoked = () => {
          try {
            btwActiveInterrupt?.();
          } catch {
            /* best-effort teardown */
          }
          settleBtwPermission(btwPermissionStarted ? 'failed' : 'reconciled_unknown');
          releaseBtw();
          emitBtwError('project_access_changed', 'Project access changed.');
        };
        try {
          btwPermissionExecution?.consume();
        } catch {
          releaseBtw();
          emitBtwError('permission_permit_invalid', 'The side-query permit could not be consumed.');
          return;
        }
        void spawnSideQuery(
            {
              sessionId: btwSessionId,
              question,
              upToMessageId,
              userId: presenceUserId, // C3: the REQUESTER's creds, not the owner's
              authenticatedPrincipal: request.user,
              cwd: btwProjectPath,
            },
            {
              // A-1: remember the fork's interrupt handle so the close handler can
              // tear it down. If the socket already closed in the (tiny) window
              // before the fork materialised, interrupt it at once.
              onStarted: (handle: { interrupt: () => void }) => {
                if (btwPermissionExecution) {
                  try {
                    btwPermissionExecution.markStarted();
                    btwPermissionStarted = true;
                  } catch {
                    try { handle.interrupt(); } catch { /* best-effort */ }
                    settleBtwPermission('reconciled_unknown');
                    releaseBtw();
                    emitBtwError('permission_start_unrecorded', 'The side query was stopped safely.');
                    return;
                  }
                }
                // T-1854: a revocation that landed before the handle existed.
                if (btwSocketClosed || btwRevoked) {
                  try {
                    handle.interrupt();
                  } catch {
                    /* best-effort teardown */
                  }
                  return;
                }
                btwActiveInterrupt = handle.interrupt;
              },
              onChunk: (text: string) => {
                if (!btwRevoked) sendBtwRaw({ type: 'btw-chunk', btwId, text });
              },
              onError: (code, message, extra) => {
                settleBtwPermission(btwPermissionStarted ? 'failed' : 'reconciled_unknown');
                releaseBtw();
                if (!btwRevoked) emitBtwError(code, message, extra);
              },
              onComplete: (fullAnswer: string) => {
                settleBtwPermission('succeeded');
                releaseBtw();
                // T-1854 (I1): no content after revocation, not even the final answer.
                if (btwRevoked) return;
                // B-270: attach the full answer to the terminal frame. The client
                // adopts it as the source of truth, so the reply is correct even
                // if every intermediate `btw-chunk` frame was lost in transit.
                sendBtwRaw({
                  type: 'btw-complete',
                  btwId,
                  ...(typeof fullAnswer === 'string' && fullAnswer.length > 0
                    ? { text: fullAnswer }
                    : {}),
                });
              },
            }
          )
          // spawnClaudeSideQuery is contracted never to reject; this is a pure
          // safety net that only frees the slots (no double error emission).
          .catch(() => {
            settleBtwPermission(btwPermissionStarted ? 'failed' : 'reconciled_unknown');
            releaseBtw();
          });
        return;
      }

      // T-1090: promote a FINISHED /btw exchange into a real, continuable
      // session. `/btw` deliberately persists nothing (ADR-077 / C1), so once the
      // answer turns out to be worth following up on there is no thread to reply
      // into — this creates one: the source transcript is branched on disk (new
      // ids, new sessionId, `forkedFrom` provenance) and the question plus the
      // answer already shown are appended. No model call, no quota: the answer is
      // reused, never re-asked.
      //
      // The gate posture DIFFERS from `btw-query` on purpose. Asking is a READ of
      // a session, so it takes the visibility gate; forking CREATES a session
      // inside that session's project, so it takes the same WRITE gate
      // `abort-session` uses (visibility first, then B-105/B-138 membership) — a
      // read-only viewer of a public project must not be able to write new
      // conversations into it.
      if (messageType === 'btw-fork') {
        const btwId = typeof data.btwId === 'string' ? data.btwId : '';
        // Without a correlation id the client cannot match the reply — drop it.
        if (!btwId) {
          return;
        }
        if (Buffer.byteLength(btwId, 'utf8') > BTW_MAX_ID_BYTES) {
          sendBtwRaw({
            type: 'btw-fork-error',
            btwId: '',
            code: 'invalid_request',
            message: `The /btw id exceeds ${BTW_MAX_ID_BYTES} UTF-8 bytes.`,
          });
          return;
        }
        const forkSessionId = typeof data.sessionId === 'string' ? data.sessionId.trim() : '';
        const forkQuestion = typeof data.question === 'string' ? data.question.trim() : '';
        const forkAnswer = typeof data.answer === 'string' ? data.answer : '';
        const forkUpToMessageId =
          typeof data.upToMessageId === 'string' && data.upToMessageId.trim() !== ''
            ? data.upToMessageId.trim()
            : null;
        // T-1091: the branch shape the user picked. Anything unrecognised (an
        // older or hand-rolled client) falls back to 'full' — the behaviour that
        // shipped first and the one the CLI itself has.
        const forkMode: 'full' | 'fresh' = data.mode === 'fresh' ? 'fresh' : 'full';

        // Same discipline as the /btw diagnostics: code + session + userId only,
        // never the question, the answer, or any conversation content.
        const emitForkError = (code: string, message: string): void => {
          console.warn(
            `[BTW] ws fork-error session=${forkSessionId || '<none>'} code=${code} `
            + `userIdType=${typeof presenceUserId} userIdValue=${String(presenceUserId)} `
            + `msg=${message}`
          );
          sendBtwRaw({ type: 'btw-fork-error', btwId, code, message });
        };

        if (Buffer.byteLength(forkQuestion, 'utf8') > BTW_MAX_QUESTION_BYTES) {
          emitForkError(
            'invalid_request',
            `The /btw question exceeds ${BTW_MAX_QUESTION_BYTES} UTF-8 bytes.`
          );
          return;
        }

        if (btwForkInFlight) {
          emitForkError('busy', 'A fork is already running on this connection.');
          return;
        }
        if (!forkSessionId) {
          emitForkError('session_not_found', 'No session was specified for the fork.');
          return;
        }
        // The branch is only worth creating with BOTH halves of the exchange; an
        // empty answer would leave a dangling question at the tip of the branch.
        if (!forkQuestion || forkAnswer.trim() === '') {
          emitForkError('invalid_request', 'A fork needs both the side question and its answer.');
          return;
        }
        if (!isSessionWritableByUser(forkSessionId, presenceUserId)) {
          emitForkError('not_writable', 'You cannot create a session in this project.');
          return;
        }
        const forkProvider = dependencies.getSessionProvider(forkSessionId);
        if (forkProvider === null) {
          emitForkError('session_not_found', 'Session not found.');
          return;
        }
        if (forkProvider !== 'claude') {
          emitForkError(
            'unsupported_provider',
            `Forking a side question supports Claude sessions only (this session runs on "${forkProvider}").`
          );
          return;
        }
        if (btwUserForks(presenceUserId) >= BTW_MAX_FORKS_PER_USER) {
          emitForkError('busy', 'You have too many forks running. Try again shortly.');
          return;
        }
        // A composition root that never wired the fork service must say so
        // instead of throwing an opaque TypeError into the socket handler.
        if (typeof dependencies.forkSessionFromSideQuery !== 'function') {
          emitForkError('fork_failed', 'Forking is not available on this server.');
          return;
        }

        let forkWriterLease: { release(): void } | null = null;
        try {
          forkWriterLease = await dependencies.acquireWriterLease?.('provider-side-query') ?? null;
        } catch {
          emitForkError('update_maintenance_active', 'Source update maintenance is active.');
          return;
        }
        btwForkInFlight = true;
        acquireBtwForkSlot(presenceUserId);
        let forkReleased = false;
        const releaseFork = (): void => {
          if (forkReleased) {
            return;
          }
          forkReleased = true;
          btwForkInFlight = false;
          releaseBtwForkSlot(presenceUserId);
          forkWriterLease?.release();
          forkWriterLease = null;
        };

        void dependencies
          .forkSessionFromSideQuery({
            sessionId: forkSessionId,
            question: forkQuestion,
            answer: forkAnswer,
            userId: toNumericUserId(presenceUserId),
            upToMessageId: forkUpToMessageId,
            mode: forkMode,
          })
          .then((result) => {
            releaseFork();
            console.log(
              `[BTW] ws forked source=${forkSessionId} forked=${result.sessionId} `
              + `mode=${forkMode} `
              + `userIdType=${typeof presenceUserId} userIdValue=${String(presenceUserId)}`
            );
            // C2 unicast, and the id is deliberately NOT on a `sessionId` key:
            // every btw frame stays free of that field so no present or future
            // writer path can mistake it for a fan-out target.
            sendBtwRaw({
              type: 'btw-forked',
              btwId,
              forkedSessionId: result.sessionId,
              title: result.title,
              mode: forkMode,
            });
          })
          .catch((error: unknown) => {
            releaseFork();
            // Duck-typed on purpose: the service is INJECTED, so an `instanceof`
            // against this module's class would depend on module identity.
            const rawCode = (error as { code?: unknown })?.code;
            const code = typeof rawCode === 'string' && rawCode ? rawCode : 'fork_failed';
            const message =
              error instanceof Error && error.message
                ? error.message
                : 'The conversation could not be forked.';
            emitForkError(code, message);
          });
        return;
      }

      // Branch a normal conversation from the exact persisted assistant reply
      // chosen in the transcript. This is intentionally distinct from
      // `btw-fork`: there is no side-question exchange to append, so the branch
      // ends exactly at `upToMessageId` and can continue naturally in a new chat.
      if (messageType === 'message-fork') {
        const requestId = typeof data.requestId === 'string' ? data.requestId.trim() : '';
        // A reply without the caller's request id cannot safely be associated
        // with the clicked message, so do not create an unobservable branch.
        if (!requestId || requestId.length > 128 || !/^[a-zA-Z0-9_-]+$/.test(requestId)) {
          return;
        }
        const forkSessionId = typeof data.sessionId === 'string' ? data.sessionId.trim() : '';
        const upToMessageId =
          typeof data.upToMessageId === 'string' ? data.upToMessageId.trim() : '';
        const emitMessageForkError = (code: string, message: string, forkedSessionId?: string): void => {
          console.warn(
            `[MESSAGE-FORK] ws error session=${forkSessionId || '<none>'} code=${code} `
            + `userIdType=${typeof presenceUserId} userIdValue=${String(presenceUserId)}`,
          );
          sendRawToThisSocket({ type: 'message-fork-error', requestId, code, message,
            ...(forkedSessionId ? { forkedSessionId } : {}),
          });
        };

        if ((data.retryRegistrationOnly !== undefined && typeof data.retryRegistrationOnly !== 'boolean')
          || (data.retryRegistrationOnly === true && (typeof data.expectedForkedSessionId !== 'string'
            || !data.expectedForkedSessionId || data.expectedForkedSessionId.length > 256))
          || (data.expectedForkedSessionId !== undefined && data.retryRegistrationOnly !== true)) {
          emitMessageForkError('registration_evidence_expired', 'Invalid registration-only retry. No new fork was created.');
          return;
        }
        if (!forkSessionId) {
          emitMessageForkError('session_not_found', 'No session was specified for the fork.');
          return;
        }
        if (!upToMessageId || upToMessageId.length > 256 || forkSessionId.length > 256) {
          emitMessageForkError('message_not_found', 'No message was specified for the fork.');
          return;
        }
        // Creating a branch writes a new session in the source project: use the
        // same membership-aware gate as `btw-fork` and abort controls.
        if (!isSessionWritableByUser(forkSessionId, presenceUserId)) {
          emitMessageForkError('not_writable', 'You cannot create a session in this project.');
          return;
        }
        const forkProvider = dependencies.getSessionProvider(forkSessionId);
        if (forkProvider === null) {
          emitMessageForkError('session_not_found', 'Session not found.');
          return;
        }
        if (forkProvider !== 'claude' && forkProvider !== 'codex') {
          emitMessageForkError(
            'unsupported_provider',
            'This provider does not support continuing from a selected response.',
          );
          return;
        }
        // ADR-152 A1 §3.5: the branch continues on the caller's credential (a
        // Codex fork starts the app server on it) — refused when none is linked.
        const forkCredentialRefusal = credentialTurnRefusal(dependencies, data, presenceUserId, {
          provider: forkProvider, mode: 'chat', model: null, sessionId: forkSessionId,
        });
        if (forkCredentialRefusal) {
          sendRawToThisSocket({ type: 'message-fork-error', requestId, code: forkCredentialRefusal.code,
            message: forkCredentialRefusal.message,
            ...(forkCredentialRefusal.payload ? { credential: forkCredentialRefusal.payload } : {}) });
          return;
        }
        if (btwForkInFlight || btwUserForks(presenceUserId) >= BTW_MAX_FORKS_PER_USER) {
          emitMessageForkError('busy', 'A fork is already running. Try again shortly.');
          return;
        }
        if (typeof dependencies.forkSessionAtMessage !== 'function') {
          emitMessageForkError('fork_failed', 'Forking is not available on this server.');
          return;
        }

        let messageForkWriterLease: { release(): void } | null = null;
        try {
          messageForkWriterLease = await dependencies.acquireWriterLease?.('provider-side-query') ?? null;
        } catch {
          emitMessageForkError('update_maintenance_active', 'Source update maintenance is active.');
          return;
        }
        btwForkInFlight = true;
        acquireBtwForkSlot(presenceUserId);
        let released = false;
        const release = (): void => {
          if (released) return;
          released = true;
          btwForkInFlight = false;
          releaseBtwForkSlot(presenceUserId);
          messageForkWriterLease?.release();
          messageForkWriterLease = null;
        };
        void dependencies.forkSessionAtMessage({
          sessionId: forkSessionId,
          upToMessageId,
          userId: toNumericUserId(presenceUserId),
          requestId,
          authenticatedPrincipal: request.user,
          retryRegistrationOnly: data.retryRegistrationOnly === true,
          expectedForkedSessionId: typeof data.expectedForkedSessionId === 'string' ? data.expectedForkedSessionId : undefined,
        })
          .then((result) => {
            release();
            // The resulting id is deliberately named `forkedSessionId`: raw
            // unicast frames must never look like writer payloads to a session.
            sendRawToThisSocket({
              type: 'message-forked',
              requestId,
              forkedSessionId: result.sessionId,
              title: result.title,
            });
          })
          .catch((error: unknown) => {
            release();
            const rawCode = (error as { code?: unknown })?.code;
            const code = typeof rawCode === 'string' && rawCode ? rawCode : 'fork_failed';
            const message = error instanceof Error && error.message
              ? error.message
              : 'The conversation could not be forked.';
            const target = (error as { forkedSessionId?: unknown })?.forkedSessionId;
            emitMessageForkError(code, message,
              code === 'registration_failed' && typeof target === 'string' ? target : undefined);
          });
        return;
      }

      if (messageType === 'claude-permission-response') {
        if (typeof data.requestId === 'string' && data.requestId.length > 0) {
          const requestId = data.requestId;
          const resolveClaudeApproval = () => dependencies.resolveToolApproval(requestId, {
            allow: Boolean(data.allow),
            updatedInput: data.updatedInput,
            message: typeof data.message === 'string' ? data.message : undefined,
            rememberEntry: data.rememberEntry,
            // B-SEC-APPROVAL-OWNERSHIP: stamp the JWT-authenticated answerer.
            // The request itself carries no sessionId (the server owns the
            // requestId → session/owner mapping), so ownership CANNOT be checked
            // here; claude-sdk resolves the owner captured when the prompt was
            // created and refuses a foreign answer / strips its updatedInput and
            // rememberEntry. Never sourced from the client payload.
            requesterUserId: presenceUserId,
            requesterAuthKind: typeof request.user?.authenticationKind === 'string' ? request.user.authenticationKind : null,
          });
          // T-2086 / ADR-226: the same answer frame settles a dsh or OpenCode question
          // (owner-only, once) when no Claude prompt owns the requestId. Both the legacy
          // and the turn-scoped path (T-2093) resolve through this one function.
          const resolveApproval = () => {
            const claude = resolveClaudeApproval();
            if (claude?.resolved) return claude;
            const card = dependencies.pendingParityPermissions?.().find((entry) => entry.requestId === requestId);
            const parity = dependencies.resolveParityPermission?.(requestId, {
              allow: data.allow === true, updatedInput: data.updatedInput, requesterUserId: presenceUserId,
              requesterAuthKind: typeof request.user?.authenticationKind === 'string' ? request.user.authenticationKind : null,
            }) === true;
            return parity ? { resolved: true, sessionId: card?.sessionId ?? null } : claude;
          };
          const approvalCommandId = readControlCommandId(data.commandId);
          const approverId = toNumericUserId(presenceUserId);
          if (approvalCommandId && approverId != null) {
            // T-2093: idempotent answer with a sender-only receipt
            // (applied | already_resolved); the broadcast below is unchanged.
            await executeTurnScopedApproval({
              userId: approverId, commandId: approvalCommandId, requestId, allow: Boolean(data.allow),
            }, {
              lru: dependencies.controlCommandLru ?? controlCommandLru,
              resolve: resolveApproval,
              onResolved: (resolvedSessionId) => resolveQuestionRequest(resolvedSessionId, requestId),
              sendReceipt: (receipt: ControlReceipt) => sendRawToThisSocket(receipt),
            });
            return;
          }
          const result = resolveApproval();
          // لا نحذف الطلب لمجرد وصول جواب من العميل: resolver هو بوابة الملكية
          // والوجود. بعد نجاحه فقط نحسم requestId ونبث زوال آخر سؤال معلق.
          if (result?.resolved && result.sessionId) {
            resolveQuestionRequest(result.sessionId, requestId);
          }
        }
        return;
      }

      if (messageType === 'check-session-status') {
        const provider = readProvider(data.provider);
        const sessionId = typeof data.sessionId === 'string' ? data.sessionId : '';
        let isActive = false;

        // B-137: the mirror + attach-replay + writer-reconnect below all expose
        // this session's live stream (transcript, permission prompts, tool
        // output) to the requesting socket. Refuse them when the session's
        // project is not visible to this user — a private project they are not a
        // member of — returning the same 404-equivalent an unknown/inactive
        // session would: NO mirror registered, NO buffered payloads replayed, NO
        // writer swapped, and the activity is never even probed.
        if (sessionId && !isSessionVisibleToUser(sessionId, presenceUserId)) {
          writer.send({
            type: 'session-status',
            sessionId,
            provider,
            isProcessing: false,
          });
          return;
        }

        // B-SEC-REPLAY-UNICAST (ordering, part 1/2): the mirror used to be
        // registered HERE, before the attach-replay below. Because replay payloads
        // are buffered live payloads that carry their own `sessionId`,
        // `writer.send` opened a fan-out keyed by that id and every replayed
        // payload was broadcast to EVERY mirror of the session instead of the one
        // socket that asked for it — a reconnecting tab re-played the backlog into
        // all other viewers. The registration now happens AFTER the attach (below)
        // and the replay sink is a unicast raw send, so a replay can never fan out.
        // The whole handler body is synchronous, so no live payload can slip
        // through the (zero-await) window between the attach and the registration.

        if (provider === 'codex') {
          isActive = dependencies.isCodexSessionActive(sessionId);
        } else if (provider === 'antigravity') {
          isActive = dependencies.isAntigravitySessionActive(sessionId);
          // B-N-ATTACH: read-only differential replay. A reconnecting socket gets
          // only the buffered payloads it has not seen (seq > lastSeq) re-emitted
          // to ITS writer. This deliberately does NOT call reconnectSessionWriter
          // and never aborts the run — the active writer of the live session is
          // left untouched, honouring the documented `if(!isActive)` veto. No-op
          // when SESSION_REGISTRY_agy is off.
          const rawLastSeq = typeof data.lastSeq === 'number' ? data.lastSeq : Number(data.lastSeq);
          const lastSeq = Number.isFinite(rawLastSeq) ? rawLastSeq : 0;
          // B-SEC-REPLAY-UNICAST: unicast to the requesting socket (see note
          // above the provider branches) — `writer.send` would fan the
          // replay out to every mirror of this session.
          // ADR-210: replayed frames are masked like live ones; the attach is
          // synchronous, so `finish()` releases what this pass held back.
          const agyReplay = createDisplayReplaySink(sendRawToThisSocket, { sessionId, isRunActive: () => isActive });
          dependencies.attachAntigravitySession(sessionId, lastSeq, agyReplay);
          agyReplay.finish();
        } else if (provider === 'opencode') {
          isActive = dependencies.isOpenCodeSessionActive(sessionId);
        } else if (provider === 'dsh') {
          isActive = dependencies.isDshSessionActive?.(sessionId) ?? false;
        } else if (provider === 'claude') {
          isActive = dependencies.isClaudeSDKSessionActive(sessionId);
          // [WS-DIAG] Re-subscribe decision for a reconnecting socket (point #4).
          // Decision matrix for the writer reclaim below:
          //   isActive=true  + primarySocketAlive=true  → NO swap (live run, live
          //     socket: swapping mid-run risks tool_use desync as before).
          //   isActive=true  + primarySocketAlive=false → SWAP (orphaned writer:
          //     SDK is already dropping to a dead socket; reclaiming it lets the
          //     rest of the stream reach the reconnecting client safely). B-1666:
          //     the run owner's own sockets only — reconnectSessionWriter refuses
          //     another member, who keeps the masked stream through its mirror.
          //   isActive=false + any                      → SWAP (idle session).
          // The orphaned-writer reclaim (the `!primarySocketAlive` extension) is
          // gated the SAME way as the replay above: isPrimarySocketAlive reports
          // the socket as ALIVE when SESSION_REGISTRY_claude is off (or when the
          // dependency is not wired, e.g. legacy callers/tests), so the condition
          // collapses to the pre-T-932 `!isActive` no-swap veto and an active run
          // is NEVER swapped while the flag is off (ADR-041 no-op contract).
          const primarySocketAlive =
            typeof dependencies.isPrimarySocketAlive === 'function'
              ? dependencies.isPrimarySocketAlive(sessionId)
              : true;
          console.log(
            `[WS-DIAG] check-session-status claude socket=${wsDiagSocketId} `
            + `session=${sessionId} isActive=${isActive} `
            + `primarySocketAlive=${primarySocketAlive} mirrorRegistered=${Boolean(sessionId)} `
            + `writerSwapAttempted=${!isActive || !primarySocketAlive}`
          );
          // ADR-041 (B-80): read-only differential replay for claude, mirroring the
          // antigravity branch above. A reconnecting socket gets ONLY the buffered
          // payloads it has not seen (seq > lastSeq) re-emitted to ITS writer,
          // running BEFORE the writer-reclaim veto so an ACTIVE stream (the freeze
          // case) is caught up without any writer swap or run abort.
          // No-op when SESSION_REGISTRY_claude is off (returns lastSeq, sends
          // nothing). The mirror registration below (setSocketViewMirror) still
          // delivers FUTURE payloads; this replay closes the gap between socket
          // death and mirror registration.
          const rawLastSeq = typeof data.lastSeq === 'number' ? data.lastSeq : Number(data.lastSeq);
          const lastSeq = Number.isFinite(rawLastSeq) ? rawLastSeq : 0;
          // B-SEC-REPLAY-UNICAST: unicast to the requesting socket — the buffered
          // payloads carry their own sessionId, so `writer.send` fanned the whole
          // backlog out to every other viewer of this session.
          // ADR-210: replayed frames are masked like live ones; a replayed
          // permission prompt stays raw only for the user who owns that run.
          const claudeReplay = createDisplayReplaySink(sendRawToThisSocket, {
            sessionId,
            isRunActive: () => isActive,
            keepRaw: ownedApprovalPredicate(dependencies.getPendingApprovalsForSession(sessionId), presenceUserId),
          });
          dependencies.attachClaudeSDKSession(sessionId, lastSeq, claudeReplay);
          claudeReplay.finish();
          // Writer reclaim: swap only when safe.
          // Safe = session is idle (!isActive) OR session is active but its primary
          // socket is dead (orphaned writer — primarySocketAlive=false). When the
          // primary socket is still alive AND the run is live, swapping would
          // desynchronise the SDK from a live connection and abort tool_use.
          if (!isActive || !primarySocketAlive) {
            const swapped = dependencies.reconnectSessionWriter(sessionId, ws);
            console.log(
              `[WS-DIAG] reconnectSessionWriter claude socket=${wsDiagSocketId} `
              + `session=${sessionId} swapped=${swapped}`
            );
          }
        } else {
          // Unknown and removed providers must never
          // fall through to Claude's activity/reconnect machinery.
          isActive = false;
        }

        // B-SEC-REPLAY-UNICAST (ordering, part 2/2): register the read-only
        // mirror only AFTER the attach-replay has finished, so the differential
        // backlog this socket just asked for was delivered to it ALONE while
        // FUTURE live payloads still fan out to every viewer exactly as before.
        // Unchanged otherwise: same predicate (`sessionId` truthy), same
        // read-only semantics, never touches the active writer (no-swap veto).
        //
        // B-1666 #5 contract: check-session-status names the session now ON
        // SCREEN for this socket (the client sends it on every view change and
        // reconnect), so this socket's mirror moves to it instead of piling up.
        // Returning to an earlier session re-sends it: claude/agy replay
        // seq > lastSeq above, codex/opencode recover through the history path.
        if (sessionId) {
          websocketWriterService.setSocketViewMirror(sessionId, ws as RealtimeClientConnection);
          // ADR-218: this viewer passed the B-137 gate above; it gets the current
          // agents snapshot now and later ones through its mirror.
          void dependencies.sendSessionAgentsSnapshot?.(sessionId, sendRawToThisSocket);
        }

        // T-1903 (E2E): a viewer joining a LIVE run — even a brand-new session's
        // first turn — learns who started it and whether it may steer, unicast
        // and computed for this viewer, so it is never treated as the starter.
        // B-1388: the lookup is wrapped; a failure only skips this frame, never the status reply.
        // The frame still goes for a provider without an adapter: it names the starter for every
        // live run (capability false), which the client needs to never treat a viewer as starter.
        if (sessionId && isActive) {
          try {
            const launcher = dependencies.getProviderRunWriter?.(sessionId) as { userId?: unknown } | null;
            const persistedProvider = databaseModule.sessionsDb.getSessionById(sessionId)?.provider;
            sendRawToThisSocket(describeSteerTurnForViewer({
              sessionId, provider: typeof persistedProvider === 'string' ? persistedProvider : provider,
              viewerUserId: toNumericUserId(presenceUserId),
              runStarterUserId: toNumericUserId(launcher?.userId ?? null),
              isWritable: (id, userId) => isSessionWritableByUser(id, userId),
            }));
          } catch (error) {
            console.warn('[session-steer] steer-turn-state lookup failed', { error: error instanceof Error ? error.message : String(error) });
          }
        }

        // ج1 (2026-07-26): `isProcessing` MUST serialize as an explicit boolean.
        // The claude probe used to return `undefined` for an unknown session
        // (`session && session.status === 'active'`), and JSON.stringify DROPS an
        // undefined value — the client got a frame with NO `isProcessing` key and
        // could not distinguish "idle" from "field missing". The probe itself is
        // fixed at the source (claude-sdk.js isClaudeSDKSessionActive), and this
        // coercion pins the WIRE contract so a future provider probe that leaks a
        // non-boolean can never silently delete the field again.
        // B-213: a CLI that outlived the previous server is still writing this reply.
        // Display only, after the B-137 gate: `isActive` keeps driving every decision above.
        writer.send({
          type: 'session-status',
          sessionId,
          provider,
          isProcessing: Boolean(isActive) || isOrphanRunAliveFor(dependencies, sessionId),
        });
        return;
      }

      if (messageType === 'get-pending-permissions') {
        const sessionId = typeof data.sessionId === 'string' ? data.sessionId : '';
        // B-SEC-PENDING-VISIBILITY: this handler hands out a live approval's
        // requestId + toolName + full tool INPUT for any id whose run is active —
        // the exact material needed to hijack another user's tool approval (and a
        // disclosure of a private session's command/file arguments on its own).
        // Gate it with the SAME predicate `check-session-status` uses (B-137) so
        // the mirror path and the pending-prompt path cannot diverge; a hidden
        // session answers with silence, exactly as an inactive one does.
        if (sessionId && !isSessionVisibleToUser(sessionId, presenceUserId)) {
          console.log(
            `[WS-SEC] get-pending-permissions refused socket=${wsDiagSocketId} `
            + `session=${sessionId} user=${JSON.stringify(presenceUserId)} reason=not-visible`
          );
          return;
        }
        const claudeActive = Boolean(sessionId) && dependencies.isClaudeSDKSessionActive(sessionId);
        // ADR-275 S12: an OpenCode or dsh prompt survives a reconnect like Claude's.
        const parityActive = sessionId && !claudeActive
          && (dependencies.isOpenCodeSessionActive(sessionId) || dependencies.isDshSessionActive?.(sessionId) === true);
        if (claudeActive || parityActive) {
          const pending = claudeActive ? dependencies.getPendingApprovalsForSession(sessionId)
            : dependencies.pendingParityPermissions?.(sessionId) ?? [];
          // ADR-210: the run owner's own entries stay raw for this socket (their
          // edited input executes verbatim); every other viewer gets them masked.
          const listing = (rows: readonly unknown[], viewer: string | number | null) => ({
            type: 'pending-permissions-response',
            sessionId,
            data: maskPendingPermissionsFor(rows, viewer, sessionId, approvalOwnerOf).map(withoutApprovalOwner),
          });
          writer.sendViewerFrames(listing(pending, presenceUserId), listing(pending, null), sessionId);
        }
        return;
      }

      if (messageType === 'get-active-sessions') {
        // B-144: (a) never leak the ids of runs this user cannot see — filter
        // every provider's active-id list through the SAME visibility predicate
        // as check-session-status (a private-project run is dropped for a
        // non-member, an unknown/null-path run stays visible like presence);
        // (b) surface the glm provider that was silently omitted
        // from this listing.
        const visibleIds = (ids: unknown): string[] =>
          (Array.isArray(ids) ? ids : []).filter(
            (id): id is string =>
              typeof id === 'string' && isSessionVisibleToUser(id, presenceUserId)
          );

        writer.send({
          type: 'active-sessions',
          sessions: {
            claude: visibleIds(dependencies.getActiveClaudeSDKSessions()),
            codex: visibleIds(dependencies.getActiveCodexSessions()),
            antigravity: visibleIds(dependencies.getActiveAntigravitySessions()),
            opencode: visibleIds(dependencies.getActiveOpenCodeSessions()),
            glm: visibleIds(dependencies.getActiveGlmSessions()),
          },
        });
      }
    } catch (error) {
      // No raw exception text or mutable writer session can escape this callback.
      const disposition = providerDispatchEntered ? 'unknown' : 'not_started';
      const code = failedCommandIdentity
        ? (providerDispatchEntered ? 'message_dispatch_unconfirmed' : 'message_dispatch_not_started')
        : 'websocket_request_failed';
      // B-1298(b): a provider run may reject carrying a fixed, non-secret code
      // (auth failure / context overflow). Surface it as a SEPARATE field the
      // client can display, leaving `code` and the delivery disposition intact.
      const providerErrorCode = readProviderErrorCode(error);
      console.error('[ERROR] Chat WebSocket request failed', { code, providerErrorCode });
      // T-2260: the turn sent its own error and end; a second, vaguer error would hide the cause.
      if ((error as { turnEndReported?: unknown } | null)?.turnEndReported === true) return;
      sendRawToThisSocket({
        type: 'error', kind: 'error', code,
        ...(providerErrorCode ? { providerErrorCode } : {}),
        error: 'The request could not be completed.',
        ...(failedCommandIdentity ? {
          ...failedCommandIdentity,
          deliveryDisposition: disposition,
          sameClientMsgIdRetryable: !providerDispatchEntered,
          ...(!providerDispatchEntered ? { notStarted: true } : {}),
        } : {}),
      });
    }
    }).catch((frameError) => {
      // Same classification and the same server-side trace as every other
      // refusal surface; a pinned code hid which gate condition actually fired.
      // This catch also sees rejections of the wrapped message handler, so the
      // gate is only named when the gate actually refused. Either way the
      // message is refused and `notStarted` stays true: nothing was dispatched.
      const refusal = reportWriterLeaseRefusal('Chat WebSocket rejected: message', frameError);
      sendRawToThisSocket({ type: 'error', kind: 'error', code: refusal.code,
        error: refusal.gateDenial
          ? 'Update maintenance is active.'
          : 'The request could not be completed.',
        notStarted: true });
    });
  });

  ws.on('close', (code: number, reason: Buffer) => {
    console.log('[INFO] Chat client disconnected');
    // [WS-DIAG] Socket close forensics (point #1). The current production code
    // ignores (code, reason); capture them to distinguish:
    //   1006 = abnormal/no-close-frame (proxy/network drop, Cloudflare idle, keepalive terminate)
    //   1001 = going away (page reload / nav) — server graceful drain also uses 1001
    //   1000 = normal closure
    // `activeClaudeSessions` at close is the key signal: if it is non-empty, a run
    // was streaming when this socket died — the writer is now detached (its this.ws
    // points at this dead socket) and the run keeps consuming SDK output into a
    // no-op send until it completes or aborts. `writerSessionId` is the session this
    // socket's writer was bound to (the spawner of the run), null for a viewer/mirror.
    const wsDiagActiveClaude = dependencies.getActiveClaudeSDKSessions();
    const writerSessionId = writer.getSessionId();
    console.log(
      `[WS-DIAG] close socket=${wsDiagSocketId} code=${code} `
      + `reason=${JSON.stringify(reason?.toString() ?? '')} `
      + `lifetimeMs=${Date.now() - wsDiagOpenedAt} `
      + `writerSessionId=${JSON.stringify(writer.getSessionId())} `
      + `activeClaudeSessions=${JSON.stringify(wsDiagActiveClaude)} `
      + `hadActiveStreamAtClose=${Array.isArray(wsDiagActiveClaude) && wsDiagActiveClaude.length > 0}`
    );
    // B-1327: no transport close cancels provider work — not even a 4401
    // identity close (logout, account switch, token expiry). Administrative
    // revocation stops runs explicitly before closing (user-run-revocation).
    // T-881 (A-1): the requester is gone, so any in-flight /btw fork bound to this
    // socket is moot — interrupt it and free its flood slots (per-socket +
    // per-user). `btwSocketClosed` also covers the race where onStarted arrives
    // after close (it interrupts immediately then). Capture the handles before
    // calling: releaseBtw() nulls them, and the fork's own terminal callback will
    // call releaseBtw() again — the idempotency guard makes that a no-op.
    btwSocketClosed = true;
    const btwInterruptOnClose = btwActiveInterrupt;
    const btwReleaseOnClose = btwActiveRelease;
    if (btwInterruptOnClose) {
      try {
        btwInterruptOnClose();
      } catch {
        /* best-effort teardown */
      }
    }
    if (btwReleaseOnClose) {
      btwReleaseOnClose();
    }
    connectedClients.delete(ws);
    // B-SEC-MIRROR-LEAK: drop this socket from EVERY session it mirrors. Until
    // now `close` cleaned connectedClients + presence + /btw and never mentioned
    // the mirrors, and the only mirror cleanup was the lazy prune inside
    // `fanOutToMirrors` — which runs only if that same session broadcasts again.
    // So every page refresh left a permanent map entry pinning a dead WebSocket
    // (the measured ~7MB/h leak). Read-only w.r.t. the run: no writer swap, no
    // abort, no buffer touched.
    const removedMirrors =
      websocketWriterService.removeSessionMirrorsForSocket?.(ws as RealtimeClientConnection) ?? 0;
    if (removedMirrors > 0) {
      console.log(
        `[WS-DIAG] mirrors-unregistered socket=${wsDiagSocketId} count=${removedMirrors}`
      );
    }
    // Drop this socket from presence; the user stays "connected" while any of
    // their other tabs/devices keep a socket open (multi-tab dedupe).
    presenceDisconnect(ws);
  });

  // B-SEC-WS-ERROR: `ws` emits 'error' on the SOCKET object (protocol violation,
  // ECONNRESET, a failed send…). An EventEmitter with NO 'error' listener makes
  // Node THROW the error, which — with no process-level handler — killed the
  // whole server process and every other user's live session over one bad
  // socket. The shell (`shell-websocket.service.ts`) and terminal
  // (`terminal-websocket.service.ts`) handlers have always registered this
  // listener; chat was the only route missing it. Registration-only, mirroring
  // its peers: the socket's own 'close' (always emitted after 'error') keeps
  // owning the teardown, so no cleanup is duplicated here. The message differs
  // from the message-handler log above ('Chat WebSocket error') on purpose, so
  // the two failure classes stay distinguishable in the logs.
  ws.on('error', (error) => {
    console.error('[ERROR] Chat WebSocket socket error:', error);
  });
}
