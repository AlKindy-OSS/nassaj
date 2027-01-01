import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';

import { sessionsDb } from '@/modules/database/index.js';
import {
  findOpenCodeDatabaseForSession,
  resolveOpenCodeDatabasePathForUser,
} from '@/modules/providers/list/opencode/opencode-home.js';
import { resolveVendorTranscriptForRead } from '@/modules/providers/shared/vendor/vendor-transcript.js';
import { boundProgressPlan, boundProgressSubagent } from '@/shared/progress-normalize.js';
import type { FetchHistoryResult, LLMProvider, NormalizedMessage } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

import { copyVendorHistoryReceipts } from '../shared/vendor/vendor-receipt-identity.js';
import {
  isTranscriptHandle, openSessionTranscript, type SessionTranscriptHandle,
} from '../shared/session-transcript.js';
import { isVendorTranscriptProvider, transcriptSpecOf } from '../shared/session-transcript-specs.js';
import { copyClaudeHistoryReceipts } from '../list/claude/claude-receipt-identity.js';
import { copyCodexHistoryIdentities } from '../list/codex/codex-receipt-identity.js';
import { isHiddenHistoryProvider } from '../../../../shared/retiredProviders.js';

import { isSessionAccessibleByUser } from './session-access.js';

export const LIGHT_HISTORY_SCHEMA = 1 as const;
export const LIGHT_HISTORY_FEATURE_FLAG = 'NASSAJ_LIGHT_HISTORY_ENABLED' as const;
const CACHE_TTL_MS = 15_000;
const CACHE_MAX_ENTRIES = 48;
const CACHE_MAX_BYTES = 32 * 1024 * 1024;
const MESSAGE_TEXT_MAX_BYTES = 512 * 1024;
const LIGHT_RESPONSE_MAX_BYTES = 8 * 1024 * 1024;
const SMALL_NESTED_MAX_BYTES = 64 * 1024;
const SCALAR_METADATA_MAX_BYTES = 16 * 1024;

export type HistoryPayloadMode = 'full' | 'light';
export type DeferredPayload = { fields: string[] };
export type HistoryResponse = FetchHistoryResult & {
  historySchema: typeof LIGHT_HISTORY_SCHEMA;
  payloadMode: HistoryPayloadMode;
  revision: string;
  messages: Array<NormalizedMessage & { deferredPayload?: DeferredPayload }>;
};

type SessionSource = {
  provider: LLMProvider;
  projectPath: string | null;
  jsonlPath: string | null;
  updatedAt: string;
};

type CacheEntry = { expiresAt: number; bytes: number; result: FetchHistoryResult };
const cache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<{ result: FetchHistoryResult; fingerprint: string }>>();
let cachedBytes = 0;

/** The rollout is deliberately opt-in until the compatible client is active. */
export function isLightHistoryEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[LIGHT_HISTORY_FEATURE_FLAG] === '1';
}

function utf8Bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

function looksLikeStandaloneDataUri(value: string): boolean {
  const comma = value.indexOf(',');
  if (comma < 5 || comma > 160) return false;
  const header = value.slice(0, comma).trim().toLowerCase();
  return header.startsWith('data:') && header.endsWith(';base64');
}

function copySmallKnownValue(value: unknown): unknown | undefined {
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string') {
    if (looksLikeStandaloneDataUri(value) || Buffer.byteLength(value, 'utf8') > SMALL_NESTED_MAX_BYTES) return undefined;
    return value;
  }
  if (!Array.isArray(value) && (typeof value !== 'object' || value === null)) return undefined;
  try {
    if (utf8Bytes(value) > SMALL_NESTED_MAX_BYTES) return undefined;
    const encoded = JSON.stringify(value);
    if (encoded.includes('"data:') && encoded.includes(';base64,')) return undefined;
    return JSON.parse(encoded) as unknown;
  } catch {
    return undefined;
  }
}

const SAFE_SCALAR_FIELDS = [
  'id', 'sessionId', 'timestamp', 'provider', 'kind', 'role', 'userId', 'coordinatorId',
  'clientMsgId', 'displayClientMsgId', 'responseToMessageId', 'sameClientMsgIdRetryable', 'isFinalAnswer',
  'coordinationLevel', 'originKind', 'originAgentId', 'originSessionId', 'wfId',
  'agentsDone', 'agentsTotal', 'toolName', 'toolId', 'isError', 'elapsedMs', 'tokens',
  'canInterrupt', 'requestId', 'reason', 'newSessionId', 'parentSessionId', 'status',
  'summary', 'sequence', 'rowid', 'isTaskNotification', 'taskStatus', 'model',
  'transcriptMessageId', 'commandName', 'commandMessage', 'commandArgs',
  'isLocalCommand', 'isLocalCommandStdout', 'isCompactSummary', 'isSkillLoad', 'skillName',
  'imagesOmitted', 'isSynthetic', 'peerDeliveryId',
  'injected', 'steerClientMsgId', 'deliveryStatus', 'queuedAt',
  'code', 'staleSessionId', 'command', 'exitCode', 'actualSessionId',
  'parentToolUseId', 'isFinal', 'forked',
] as const;

/** ADR-199 progress fields: re-bounded by the shared mapper, then copied inline. */
const PROGRESS_FIELDS = { plan: boundProgressPlan, subagent: boundProgressSubagent } as const;

/**
 * Copies the bounded `plan`/`subagent` of a message into `projected`; a value
 * that fails validation or the nested byte cap is deferred instead.
 */
function projectProgressFields(
  message: NormalizedMessage, projected: Record<string, unknown>, deferred: Set<string>,
): void {
  for (const [field, bound] of Object.entries(PROGRESS_FIELDS)) {
    if (message[field] === undefined) continue;
    const copy = copySmallKnownValue(bound(message[field]) ?? undefined);
    if (copy !== undefined && copy !== null) projected[field] = copy;
    else deferred.add(field);
  }
}

const HEAVY_FIELDS = new Set([
  'images', 'input', 'context', 'toolInput', 'toolUseResult', 'subagentTools', 'tokenBudget',
]);

/**
 * Schema-aware, pure projection used only after provider normalization and
 * server-owned attribution stamping. Unknown nested provider payloads are not
 * copied. Text is inspected only for an exact standalone data URI shape; prose
 * that merely mentions `data:` is never pattern-stripped.
 */
export function projectLightHistory(result: FetchHistoryResult): FetchHistoryResult {
  let remainingBytes = LIGHT_RESPONSE_MAX_BYTES;
  const messages = result.messages.map((message) => {
    const projected: Record<string, unknown> = {};
    const deferred = new Set<string>();

    for (const field of SAFE_SCALAR_FIELDS) {
      const value = message[field];
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || value === null) {
        if (typeof value === 'string' && Buffer.byteLength(value, 'utf8') > SCALAR_METADATA_MAX_BYTES) {
          deferred.add(field);
        } else {
          projected[field] = value;
        }
      }
    }

    // `displayText` is the actual renderable body for Claude local-command
    // transcript rows, not optional decoration; keep it under the same text
    // budget as content instead of silently blanking those rows until full.
    for (const field of ['content', 'text', 'displayText'] as const) {
      const value = message[field];
      if (typeof value !== 'string') continue;
      const bytes = Buffer.byteLength(value, 'utf8');
      if (looksLikeStandaloneDataUri(value) || bytes > MESSAGE_TEXT_MAX_BYTES || bytes > remainingBytes) {
        deferred.add(field);
      } else {
        projected[field] = value;
        remainingBytes -= bytes;
      }
    }

    const responseTurnMetric = copySmallKnownValue(message.responseTurnMetric);
    if (responseTurnMetric !== undefined) projected.responseTurnMetric = responseTurnMetric;
    else if (message.responseTurnMetric !== undefined) deferred.add('responseTurnMetric');
    projectProgressFields(message, projected, deferred);

    if (message.toolResult && typeof message.toolResult === 'object') {
      const toolResult: Record<string, unknown> = {};
      if (typeof message.toolResult.isError === 'boolean') toolResult.isError = message.toolResult.isError;
      const content = message.toolResult.content;
      if (typeof content === 'string' && !looksLikeStandaloneDataUri(content)
          && Buffer.byteLength(content, 'utf8') <= MESSAGE_TEXT_MAX_BYTES
          && Buffer.byteLength(content, 'utf8') <= remainingBytes) {
        toolResult.content = content;
        remainingBytes -= Buffer.byteLength(content, 'utf8');
      } else if (content !== undefined) {
        deferred.add('toolResult.content');
      }
      if (message.toolResult.toolUseResult !== undefined) deferred.add('toolResult.toolUseResult');
      projected.toolResult = toolResult;
    }

    for (const field of HEAVY_FIELDS) {
      if (message[field] !== undefined) deferred.add(field);
    }
    for (const field of Object.keys(message)) {
      if (!(field in projected) && field !== 'content' && field !== 'text' && field !== 'toolResult'
          && field !== 'responseTurnMetric' && field !== 'deferredPayload' && !HEAVY_FIELDS.has(field)) {
        const value = message[field];
        if (value !== undefined) deferred.add(field);
      }
    }
    if (deferred.size > 0) projected.deferredPayload = { fields: [...deferred].sort() };
    return projected as NormalizedMessage;
  });

  const tokenUsage = copySmallKnownValue(result.tokenUsage);
  const projectedResult: FetchHistoryResult = {
    messages,
    total: result.total,
    hasMore: result.hasMore,
    offset: result.offset,
    limit: result.limit,
    ...(result.nextCursor !== undefined ? { nextCursor: result.nextCursor } : {}),
    ...(tokenUsage !== undefined ? { tokenUsage } : {}),
    ...(result.responseTurnDurationTotalMs !== undefined
      ? { responseTurnDurationTotalMs: result.responseTurnDurationTotalMs } : {}),
  };
  if (utf8Bytes(projectedResult) > LIGHT_RESPONSE_MAX_BYTES) {
    throw new AppError('Lightweight session history exceeded its response budget.', {
      code: 'LIGHT_HISTORY_PAYLOAD_TOO_LARGE', statusCode: 413,
    });
  }
  return projectedResult;
}

async function statFingerprint(filePath: string): Promise<string | null> {
  try {
    const stat = await fsp.stat(filePath, { bigint: true });
    return `file:${stat.ino}:${stat.size}:${stat.mtimeNs}`;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    // N1: a denied name is only a cache key here (the reader refused it as
    // `unreadable` and reads nothing); it must not fail the history request.
    if (code === 'EACCES' || code === 'EPERM') return 'denied';
    throw error;
  }
}

/** Pinned transcript (ADR-201): fingerprint from fstat of the descriptor actually read. */
type PinnedTranscript = { fd: import('node:fs/promises').FileHandle; realpath: string };

/** B-2131: some histories also read a file beside the transcript, which can arrive later (agy's full copy). */
async function companionFingerprint(provider: string, transcriptFile: string): Promise<string> {
  const name = transcriptSpecOf(provider)?.companionFile;
  if (!name) return '';
  const companion = path.join(path.dirname(transcriptFile), name);
  // The reader ignores a companion it cannot open, so here it must not fail the history either.
  const state = await fsp.lstat(companion, { bigint: true }).then(
    (stat) => `file:${stat.ino}:${stat.size}:${stat.mtimeNs}`,
    (error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? 'missing' : 'unreadable'),
  );
  return `|${name}=${state}`;
}

async function pinnedFingerprint(provider: string, transcript: PinnedTranscript): Promise<string> {
  const stat = await transcript.fd.stat({ bigint: true });
  return `${path.basename(transcript.realpath)}=file:${stat.ino}:${stat.size}:${stat.mtimeNs}`
    + await companionFingerprint(provider, transcript.realpath);
}

async function sourceFingerprint(
  sessionId: string,
  requesterUserId: number | null,
  source: SessionSource,
  transcript?: PinnedTranscript,
): Promise<string> {
  if (transcript) return pinnedFingerprint(source.provider, transcript);
  const sqliteBacked = source.provider === 'opencode';
  let filePath = sqliteBacked ? null : source.jsonlPath;
  if (!filePath && source.provider === 'opencode') {
    // B-1669: follow the DB that holds the session, so the revision tracks it.
    filePath = findOpenCodeDatabaseForSession(sessionId) ?? resolveOpenCodeDatabasePathForUser(requesterUserId);
  }
  if (!filePath && ['kimi', 'deepseek', 'glm', 'hermes', 'qwen'].includes(source.provider)) {
    filePath = await resolveVendorTranscriptForRead(
      source.provider,
      sessionId,
      source.projectPath ?? undefined,
      source.jsonlPath,
    );
  }
  if (filePath) {
    const files = sqliteBacked ? [filePath, `${filePath}-wal`, `${filePath}-shm`] : [filePath];
    const fingerprints = await Promise.all(files.map(async (candidate) =>
      `${path.basename(candidate)}=${await statFingerprint(candidate) ?? 'missing'}`));
    if (!fingerprints[0].endsWith('=missing')) {
      return fingerprints.join('|') + await companionFingerprint(source.provider, filePath);
    }
  }
  return `metadata:${source.provider}:${source.updatedAt}`;
}

function cloneResult(result: FetchHistoryResult): FetchHistoryResult {
  return copyCodexHistoryIdentities(result, copyClaudeHistoryReceipts(result, copyVendorHistoryReceipts(result, structuredClone(result))));
}

function evictExpired(now = Date.now()): void {
  for (const [key, entry] of cache) {
    if (entry.expiresAt > now) continue;
    cache.delete(key);
    cachedBytes -= entry.bytes;
  }
}

function putCache(key: string, result: FetchHistoryResult): void {
  const bytes = utf8Bytes(result);
  if (bytes > CACHE_MAX_BYTES) return;
  evictExpired();
  while (cache.size >= CACHE_MAX_ENTRIES || cachedBytes + bytes > CACHE_MAX_BYTES) {
    const oldest = cache.keys().next().value as string | undefined;
    if (!oldest) break;
    const removed = cache.get(oldest);
    cache.delete(oldest);
    cachedBytes -= removed?.bytes ?? 0;
  }
  cache.set(key, { expiresAt: Date.now() + CACHE_TTL_MS, bytes, result: cloneResult(result) });
  cachedBytes += bytes;
}

/** Loads one normalized snapshot, coalescing identical reads and rejecting torn sources. */
export async function loadStableHistorySnapshot(input: {
  sessionId: string;
  requesterUserId: number | null;
  source: SessionSource;
  pageKey: string;
  historyLease?: import('./history-budget.service.js').HistoryReadLease;
  /** Unleased reads: the pinned transcript the provider reads (ADR-201 A1). */
  transcript?: PinnedTranscript;
  /** ADR-205: 'coalesce-only' joins in-flight reads but never writes the cache. */
  snapshotCache?: 'default' | 'coalesce-only';
  /** A sender's private recovery never enters either shared map. */
  privateRevision?: string;
  load: () => Promise<FetchHistoryResult>;
}): Promise<{ result: FetchHistoryResult; revision: string }> {
  if (input.historyLease || input.privateRevision) {
    const before = await sourceFingerprint(input.sessionId, input.requesterUserId, input.source, input.transcript);
    const result = await input.load();
    input.historyLease?.check();
    const after = await sourceFingerprint(input.sessionId, input.requesterUserId, input.source, input.transcript);
    if (before !== after) {
      input.historyLease?.fail('HISTORY_REVISION_CHANGED');
      throw new AppError('Session history revision changed.', { code: 'HISTORY_REVISION_CHANGED', statusCode: 409 });
    }
    return { result, revision: historyRevision(input.privateRevision ? before + ':' + input.privateRevision : before) };
  }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const before = await sourceFingerprint(input.sessionId, input.requesterUserId, input.source, input.transcript);
    const key = `${input.source.provider}:${input.sessionId}:${input.pageKey}:${before}`;
    evictExpired();
    const hit = cache.get(key);
    if (hit) {
      return { result: cloneResult(hit.result), revision: historyRevision(before) };
    }
    let pending = inflight.get(key);
    if (!pending) {
      pending = (async () => {
        const result = await input.load();
        const after = await sourceFingerprint(input.sessionId, input.requesterUserId, input.source, input.transcript);
        return { result, fingerprint: after };
      })();
      inflight.set(key, pending);
      void pending.finally(() => inflight.delete(key)).catch(() => undefined);
    }
    const loaded = await pending;
    if (loaded.fingerprint === before) {
      // Each awaiter decides for itself: a member that coalesced onto a guest
      // load still caches; a failed read is never cached (ADR-205).
      if (input.snapshotCache !== 'coalesce-only' && !loaded.result.readFailed) putCache(key, loaded.result);
      return { result: cloneResult(loaded.result), revision: historyRevision(before) };
    }
  }
  throw new AppError('Session history changed while it was being read.', {
    code: 'HISTORY_REVISION_CHANGED', statusCode: 409,
  });
}

/**
 * Pinned transcript for an unleased history read (ADR-201 A1). `undefined` when
 * the provider's history is not a recorded file (cursor, opencode) or a vendor
 * row records no path (its legacy-hash lookup then applies); `null` when the
 * recorded transcript was refused — the provider then reads nothing.
 */
export async function openUnleasedTranscript(
  sessionId: string, requesterUserId: number | null, provider: string,
): Promise<SessionTranscriptHandle | null | undefined> {
  if (!transcriptSpecOf(provider)) return undefined;
  const opened = await openSessionTranscript(sessionId, requesterUserId, 'history');
  if (isTranscriptHandle(opened)) return opened;
  return opened.reason === 'no_transcript' && isVendorTranscriptProvider(provider) ? undefined : null;
}

export type HistoryRevisionPeek =
  | { readFailed: true }
  | { readFailed?: undefined; revision: string; kind: 'file' | 'metadata'; bytes: number | null };

/** Size in bytes of the first file named by a fingerprint, when it records one. */
function fingerprintBytes(fingerprint: string): number | null {
  const match = /=file:\d+:(\d+):/.exec(fingerprint);
  return match ? Number(match[1]) : null;
}

/**
 * ADR-205 D3: the history revision `fetchHistory` would report right now,
 * without parsing. It opens the transcript with the same unleased call and
 * fingerprints the same pinned handle, so peek and fetch hash the same string
 * by construction. A refused transcript reports `readFailed`.
 * @throws AppError 404 when the session is missing or unreadable for the requester.
 */
export async function peekHistoryRevision(sessionId: string, requesterUserId: number | null): Promise<HistoryRevisionPeek> {
  const session = sessionsDb.getSessionById(sessionId);
  if (!session || !isSessionAccessibleByUser(sessionId, session.project_path, requesterUserId, 'read')) {
    throw new AppError(`Session "${sessionId}" was not found.`, { code: 'SESSION_NOT_FOUND', statusCode: 404 });
  }
  // ADR-229: a removed harness's conversation is never read; same answer as fetchHistory's failed read.
  if (isHiddenHistoryProvider(session.provider)) return { readFailed: true };
  const provider = session.provider as LLMProvider;
  const transcript = await openUnleasedTranscript(sessionId, requesterUserId, provider);
  if (transcript === null) return { readFailed: true };
  try {
    const fingerprint = await sourceFingerprint(sessionId, requesterUserId, {
      provider, projectPath: session.project_path, updatedAt: session.updated_at,
      // Opening may have found the file of a row that had no path yet (T-2260).
      jsonlPath: session.jsonl_path ?? sessionsDb.getHistorySource(sessionId)?.jsonl_path ?? null,
    }, transcript);
    const kind = fingerprint.startsWith('metadata:') ? 'metadata' : 'file';
    return { revision: historyRevision(fingerprint), kind, bytes: fingerprintBytes(fingerprint) };
  } finally {
    await transcript?.fd.close().catch(() => undefined);
  }
}

export function historyRevision(fingerprint: string): string {
  return crypto.createHash('sha256').update(`history-v1:${fingerprint}`).digest('base64url');
}

/** Test-only reset; no production caller should flush the shared snapshot cache. */
export function resetHistorySnapshotCacheForTests(): void {
  cache.clear();
  inflight.clear();
  cachedBytes = 0;
}
