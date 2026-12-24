import readline from 'node:readline';
import type { Readable } from 'node:stream';

import { providerRunFailuresDb } from '@/modules/database/index.js';
import type { ProviderRunFailureRow } from '@/modules/database/index.js';
import type { IProviderSessions } from '@/shared/interfaces.js';
import type {
  AnyRecord,
  FetchHistoryOptions,
  FetchHistoryResult,
  NormalizedMessage,
} from '@/shared/types.js';
import { createNormalizedMessage, readObjectRecord } from '@/shared/utils.js';
import { readResponseModel } from '@/modules/providers/shared/response-model.js';
import {
  historyTranscript, pinnedReadStream, releaseHistoryTranscript, type SessionTranscriptHandle,
} from '@/modules/providers/shared/session-transcript-reader.js';

import { carriesHookText } from '../../../../../shared/hookContext.js';
// eslint-disable-next-line boundaries/dependencies -- ADR-280: the wrapper's format as a pure leaf; the relay barrel loads this module's callers.
import { readTrailingPeerWrapperRef } from '../../../peer-relay/peer-wire.js';

import { completeAgyRecords } from './agy-full-transcript.js';
import {
  agyBrainOfTranscript,
  agyChecklistPlan,
  buildAgyTurnProgressRows,
  lastAgyTurnBaseline,
  readAgyChildTools,
  readAgyTaskFile,
  shownAgySubagents,
  summarizeAgyProgressStep,
  type AgyProgressStep,
} from './agy-progress.js';
import { taggedText } from './agy-tagged-text.js';
import { agyTranscriptMessageId } from './agy-transcript-identity.js';
import { extractAgyUserRequest } from './agy-user-request.js';

const PROVIDER = 'antigravity' as const;

type AgyTranscriptLine = {
  step_index: number;
  source: 'USER_EXPLICIT' | 'SYSTEM' | 'MODEL';
  type:
    | 'USER_INPUT'
    | 'CONVERSATION_HISTORY'
    | 'PLANNER_RESPONSE'
    | 'RUN_COMMAND'
    | 'SYSTEM_MESSAGE';
  status: 'DONE' | 'RUNNING';
  created_at: string;
  content?: string;
  thinking?: string;
  model?: string;
  truncated_fields?: string[];
};

/**
 * Pulls the task result body out of a SYSTEM_MESSAGE transcript line.
 *
 * SYSTEM_MESSAGE entries occasionally carry sub-task output wrapped in
 * `<TASK_RESULT>` or `<RESULT>` tags. When neither tag exists we return the
 * cleaned content directly so tool_result still surfaces useful text.
 */
function extractSystemResult(rawContent: string | undefined): string {
  if (!rawContent) {
    return '';
  }

  return taggedText(rawContent, 'TASK_RESULT') ?? taggedText(rawContent, 'RESULT') ?? rawContent.trim();
}

/**
 * Converts one agy transcript line into zero or more normalized messages.
 *
 * - USER_INPUT becomes a single text turn from the user.
 * - PLANNER_RESPONSE may emit both a thinking message and an assistant text turn.
 * - RUN_COMMAND is surfaced as a Task tool_use so the UI can render a sub-agent badge.
 * - SYSTEM_MESSAGE is rendered as a tool_result; CONVERSATION_HISTORY is skipped.
 */
function mapAgyLineToNormalized(
  line: AgyTranscriptLine,
  sessionId: string,
): NormalizedMessage[] {
  const ts = line.created_at || new Date().toISOString();
  const baseId = agyTranscriptMessageId(sessionId,line.step_index);
  if (!baseId) return [];

  if (line.type === 'CONVERSATION_HISTORY') {
    return [];
  }

  if (line.type === 'USER_INPUT') {
    const text = extractAgyUserRequest(line);
    const peerProofRef = line.source === 'USER_EXPLICIT' ? readTrailingPeerWrapperRef(text) : null;
    if (!text) {
      return [];
    }

    return [
      createNormalizedMessage({
        id: baseId,
        sessionId,
        timestamp: ts,
        provider: PROVIDER,
        kind: 'text',
        role: 'user',
        content: text,
        // ADR-280: a relayed message is not the member's words; the relay checks the ref.
        ...(peerProofRef ? { peerProofRef } : {}),
      }),
    ];
  }

  if (line.type === 'PLANNER_RESPONSE') {
    const messages: NormalizedMessage[] = [];

    const thinking = typeof line.thinking === 'string' ? line.thinking.trim() : '';
    if (thinking) {
      messages.push(
        createNormalizedMessage({
          id: `${baseId}_thinking`,
          sessionId,
          timestamp: ts,
          provider: PROVIDER,
          kind: 'thinking',
          role: 'assistant',
          content: thinking,
        }),
      );
    }

    const content = typeof line.content === 'string' ? line.content.trim() : '';
    if (content) {
      messages.push(
        createNormalizedMessage({
          id: baseId,
          sessionId,
          timestamp: ts,
          provider: PROVIDER,
          kind: 'text',
          role: 'assistant',
          model: readResponseModel(line.model),
          content,
        }),
      );
    }

    return messages;
  }

  if (line.type === 'RUN_COMMAND') {
    const description = typeof line.content === 'string' ? line.content.trim() : '';
    return [
      createNormalizedMessage({
        id: baseId,
        sessionId,
        timestamp: ts,
        provider: PROVIDER,
        kind: 'tool_use',
        toolName: 'Task',
        toolInput: { description },
        toolId: baseId,
      }),
    ];
  }

  if (line.type === 'SYSTEM_MESSAGE') {
    // What the member's own hooks told the model (ADR-275 S13) is not part of the conversation.
    if (carriesHookText(line.content ?? '')) return [];
    const content = extractSystemResult(line.content);
    if (!content) {
      return [];
    }

    return [
      createNormalizedMessage({
        id: baseId,
        sessionId,
        timestamp: ts,
        provider: PROVIDER,
        kind: 'tool_result',
        toolId: baseId,
        content,
      }),
    ];
  }

  return [];
}

/** Parsed steps of a transcript stream; one malformed line never hides the others. */
async function readAgyRecords(input: Readable): Promise<AnyRecord[]> {
  const records: AnyRecord[] = [];
  for await (const rawLine of readline.createInterface({ input, crlfDelay: Infinity })) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    try {
      const record = readObjectRecord(JSON.parse(trimmed));
      if (record) records.push(record);
    } catch {
      continue;
    }
  }
  return records;
}

/**
 * Normalized messages of a pinned transcript.jsonl, with the long texts agy cut
 * there restored from its full copy (B-2131). Progress steps come from the
 * original records, so live and history progress rows stay the same.
 */
async function readAgyTranscript(
  transcript: SessionTranscriptHandle,
  sessionId: string,
  steps: AgyProgressStep[] = [],
): Promise<NormalizedMessage[]> {
  try {
    const records = await readAgyRecords(pinnedReadStream(transcript.fd));
    for (const record of records) {
      const step = summarizeAgyProgressStep(record);
      if (step) steps.push(step);
    }
    const completed = transcript.root
      ? await completeAgyRecords(records, { root: transcript.root, cutPath: transcript.realpath })
      : records;
    return completed.flatMap((record) => mapAgyLineToNormalized(record as AgyTranscriptLine, sessionId));
  } catch {
    return [];
  }
}

/**
 * ADR-199 P5: progress rows of the conversation's LAST turn only. task.md is
 * overwritten per brain, so it is read from the brain this transcript lives in
 * and never stamped on an earlier turn.
 */
async function readLastTurnProgress(
  transcriptPath: string,
  sessionId: string,
  steps: readonly AgyProgressStep[],
): Promise<NormalizedMessage[]> {
  const brain = agyBrainOfTranscript(transcriptPath);
  if (!brain || steps.length === 0) return [];
  const taskText = await readAgyTaskFile(brain.brainRoot, brain.brainUUID);
  const afterStepIndex = lastAgyTurnBaseline(steps);
  const childTools = await readAgyChildTools(brain.brainRoot, shownAgySubagents(steps, afterStepIndex));
  return buildAgyTurnProgressRows({
    steps,
    afterStepIndex,
    brainUUID: brain.brainUUID,
    sessionId,
    plan: taskText ? agyChecklistPlan(taskText) : null,
    childTools,
  });
}

/**
 * Renders a recorded run failure as the `kind:'error'` row the chat already
 * knows how to draw (useChatMessages maps it to a `type:'error'` bubble), so the
 * cause reads identically whether it arrived live or came back with the history.
 *
 * The id is derived from the session rather than random: `fetchHistory` runs on
 * every load and a fresh id each time would present the same failure as a new
 * message to any consumer keyed by id.
 *
 * Content is agy's own sentence, verbatim and untranslated. It is the provider's
 * report of its own state — rewording it would put nassaj's paraphrase where the
 * evidence should be, and the reset countdown inside it is the actionable part.
 */
function buildFailureMessage(
  sessionId: string,
  failure: ProviderRunFailureRow
): NormalizedMessage {
  return createNormalizedMessage({
    id: `${sessionId}_run_failure`,
    sessionId,
    timestamp: new Date(failure.failedAtMs ?? Date.now()).toISOString(),
    provider: PROVIDER,
    kind: 'error',
    content: failure.reason,
  });
}

export class AntigravitySessionsProvider implements IProviderSessions {
  /**
   * agy currently has no realtime streaming integration with the app.
   *
   * History is loaded only from on-disk transcript files via `fetchHistory`, so
   * the live normalizer returns no messages until a streaming bridge is wired up.
   */
  normalizeMessage(_raw: unknown, _sessionId: string | null): NormalizedMessage[] {
    return [];
  }

  /**
   * Loads a normalized message history from the agy transcript file on disk.
   *
   * The session row in the DB is the authoritative source for the transcript
   * path. We never construct the path from the session id alone so callers that
   * point us at a renamed brain directory still resolve correctly.
   */
  async fetchHistory(
    sessionId: string,
    options: FetchHistoryOptions = {},
  ): Promise<FetchHistoryResult> {
    const { limit = null, offset = 0 } = options;

    // T-1191: the last run's failure, if it failed. Read BEFORE the transcript
    // early-return: a run that died on `Individual quota reached` may have
    // produced no transcript at all, and that is precisely the conversation the
    // user opens wondering why it is empty.
    const failure = providerRunFailuresDb.getFailure(sessionId);

    // ADR-201 A1: only a pinned, contained brain transcript whose brain dir is
    // this session id is read; no stored path is opened by name.
    const pinned = await historyTranscript(sessionId, 'antigravity', options.transcript);
    if (!pinned) {
      const only = failure ? [buildFailureMessage(sessionId, failure)] : [];
      return { messages: only, total: only.length, hasMore: false, offset: 0, limit: null, readFailed: true };
    }

    let normalized: NormalizedMessage[];
    try {
      const steps: AgyProgressStep[] = [];
      const { transcript } = pinned;
      normalized = await readAgyTranscript(transcript, sessionId, steps);
      normalized = [...normalized, ...await readLastTurnProgress(transcript.realpath, sessionId, steps)];
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[AntigravityProvider] Failed to load session ${sessionId}:`, message);
      const only = failure ? [buildFailureMessage(sessionId, failure)] : [];
      return { messages: only, total: only.length, hasMore: false, offset: 0, limit: null, readFailed: true };
    } finally {
      await releaseHistoryTranscript(pinned);
    }

    // Appended, never interleaved: the marker describes the LAST run, so it
    // belongs after every step the transcript holds. It is cleared by the next
    // successful run, so it can only ever describe the conversation's current
    // tail rather than an old stumble resurfacing under newer replies.
    if (failure) {
      normalized = [...normalized, buildFailureMessage(sessionId, failure)];
    }

    const start = Math.max(0, offset);
    const pageLimit = limit === null ? null : Math.max(0, limit);
    const messages = pageLimit === null
      ? normalized.slice(start)
      : normalized.slice(start, start + pageLimit);

    let total = 0;
    for (const msg of normalized) {
      if (msg.kind !== 'tool_result') {
        total += 1;
      }
    }

    return {
      messages,
      total,
      hasMore: pageLimit === null ? false : start + pageLimit < normalized.length,
      offset: start,
      limit: pageLimit,
    };
  }
}
