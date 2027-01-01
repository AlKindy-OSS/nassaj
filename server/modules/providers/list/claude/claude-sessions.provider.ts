import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';

import type { IProviderSessions } from '@/shared/interfaces.js';
import type { AnyRecord, FetchHistoryOptions, FetchHistoryResult, NormalizedMessage } from '@/shared/types.js';
import { createNormalizedMessage, generateMessageId, readObjectRecord } from '@/shared/utils.js';

import { claudeParentToolUseId, claudeToolUseProgress } from './claude-progress.js';
import { createClaudeChildToolsProgress, createClaudeProgressFold } from './claude-progress-fold.js';
import { messageCoordinationDb, sessionsDb } from '@/modules/database/index.js';
import {
  findLatestStoppedNotificationMs,
  reconcileWorkflowMessages,
} from '@/modules/providers/list/claude/workflow-reconcile.service.js';
import { reconcileAgentMessages } from '@/modules/providers/list/claude/agent-reconcile.service.js';

import type { HistoryReadLease } from '../../services/history-budget.service.js';

import type { SessionTranscriptHandle } from '../../shared/session-transcript-reader.js';

import { claudeHistorySource, type ClaudeHistorySource } from './claude-history-source.js';
import { detectClaudeSkillLoad } from './claude-skill-load.js';
import {
  isScheduledWakeupRow,
  SCHEDULED_WAKEUP_NOTICE_CODE,
  SCHEDULED_WAKEUP_NOTICE_TEXT,
} from './claude-scheduled-wakeup.js';
import { createClaudeRawIdentityCollector, markSteerCandidate, readQueuedSteerPrompt } from './claude-receipt-identity.js';
// eslint-disable-next-line boundaries/dependencies -- ADR-219: the pure proof-row reader leaf (no service graph in history parsing).
import { readPeerProofRef } from '../../../peer-relay/peer-wire.js';

const PROVIDER = 'claude';

type ClaudeToolResult = {
  content: unknown;
  isError: boolean;
  subagentTools?: unknown;
  subagentModel?: string;
  toolUseResult?: unknown;
  subagentEffort?: string;
};

type ClaudeAgentTranscript = {
  tools: AnyRecord[];
  model?: string;
  effort?: string;
};

type ClaudeHistoryResult =
  | AnyRecord[]
  | {
    messages?: AnyRecord[];
    total?: number;
    hasMore?: boolean;
    readFailed?: true;
  };

type ClaudeHistoryMessagesResult =
  | AnyRecord[]
  | {
    messages: AnyRecord[];
    total: number;
    hasMore: boolean;
    offset?: number;
    limit?: number | null;
    readFailed?: true;
  };

/**
 * B-1629: true when a raw row's `message` is a conversation turn. Transcript
 * rows and SDK events carry it under `type: 'user' | 'assistant'`. Claude Code
 * 2.1.300+ also writes the API request it sends as `api-request-blob` rows: a
 * `message` with a role but no uuid and no timestamp. Normalizing those as
 * turns minted a fresh id and the read time on every history load, so earlier
 * prompts reappeared below each reply. A row without `type` stays accepted.
 */
export function isClaudeConversationRow(raw: AnyRecord): boolean {
  return raw.type === undefined || raw.type === 'user' || raw.type === 'assistant';
}

/**
 * Lists the subagent transcript file names of a session (`agent-*.jsonl`).
 *
 * Returns an empty array when the directory does not exist yet — a session with
 * no spawned subagents simply has no such folder, and that must not be treated
 * as an error.
 */
async function readAgentFileNames(source: ClaudeHistorySource): Promise<string[]> {
  try {
    return await source.agentFileNames();
  } catch (error) {
    const fileError = error as NodeJS.ErrnoException;
    if (fileError.code !== 'ENOENT') {
      console.warn('Error reading subagents directory:', fileError.message);
    }
    return [];
  }
}

async function parseAgentTools(
  source: ClaudeHistorySource, fileName: string, lease?: HistoryReadLease,
): Promise<ClaudeAgentTranscript> {
  const tools: AnyRecord[] = [];
  let model: string | undefined;
  let effort: string | undefined;
  const progress = createClaudeChildToolsProgress();

  try {
    const fileStream = await source.agent(fileName);
    if (!fileStream) return { tools };
    const rl = readline.createInterface({
      input: fileStream,
      crlfDelay: Infinity,
    });

    for await (const line of rl) {
      if (!line.trim()) {
        continue;
      }

      try {
        const entry = (lease ? lease.parse(line) : JSON.parse(line)) as AnyRecord;
        if (!isClaudeConversationRow(entry)) continue;
        const candidateModel = entry.message?.model ?? entry.model;
        const candidateEffort = entry.message?.effort
          ?? entry.message?.reasoning_effort ?? entry.effort ?? entry.reasoning_effort;
        if (typeof candidateModel === 'string' && candidateModel) model = candidateModel;
        if (typeof candidateEffort === 'string' && candidateEffort) effort = candidateEffort;

        if (entry.message?.role === 'assistant' && Array.isArray(entry.message?.content)) {
          for (const part of entry.message.content as AnyRecord[]) {
            if (part.type === 'tool_use') {
              const item: AnyRecord = {
                toolId: part.id,
                toolName: part.name,
                toolInput: part.input,
                timestamp: entry.timestamp,
              };
              tools.push(item);
              progress.toolUse(item);
            }
          }
        }

        if (entry.message?.role === 'user' && Array.isArray(entry.message?.content)) {
          for (const part of entry.message.content as AnyRecord[]) {
            if (part.type !== 'tool_result') {
              continue;
            }

            const tool = tools.find((candidate) => candidate.toolId === part.tool_use_id);
            if (!tool) {
              continue;
            }

            tool.toolResult = {
              content: typeof part.content === 'string'
                ? part.content
                : Array.isArray(part.content)
                  ? part.content
                    .map((contentPart: AnyRecord) => contentPart?.text || '')
                    .join('\n')
                  : (lease ? lease.stringify(part.content) : JSON.stringify(part.content)),
              isError: Boolean(part.is_error),
            };
            progress.toolResult(entry, tool, Boolean(part.is_error));
          }
        }
      } catch {
        // Skip malformed lines that can happen during concurrent writes.
      }
    }
    progress.finish();
  } catch (error) {
    lease?.check();
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`Error parsing agent file ${fileName}:`, message);
  }

  return { tools, model, effort };
}

/**
 * ADR-199: child tool items of a delegation name the delegating tool_use, like
 * live child rows (`parentToolUseId`); the first delegation that owns them wins.
 */
function stampChildParent(message: AnyRecord, agentTools: AnyRecord[]): void {
  const content = message.message?.content;
  const part = Array.isArray(content) ? content.find((p: AnyRecord) => p?.type === 'tool_result') : null;
  const parentToolUseId = typeof part?.tool_use_id === 'string' ? part.tool_use_id : null;
  if (!parentToolUseId) return;
  for (const tool of agentTools) tool.parentToolUseId ??= parentToolUseId;
}

async function getSessionMessages(
  sessionId: string,
  limit: number | null,
  offset: number,
  identity?: ReturnType<typeof createClaudeRawIdentityCollector>,
  lease?: HistoryReadLease,
  transcript?: SessionTranscriptHandle | null,
): Promise<ClaudeHistoryMessagesResult> {
  let source: ClaudeHistorySource | null = null;
  try {
    // ADR-201 A1: only the lease or a pinned, contained, id-bound transcript is read.
    source = await claudeHistorySource(sessionId, lease, transcript);
    if (!source) {
      return { messages: [], total: 0, hasMore: false, readFailed: true };
    }

    // Claude writes subagent transcripts into a per-session `subagents`
    // subdirectory NEXT TO the main transcript, not into the project directory
    // itself: `<projectDir>/<sessionId>/subagents/agent-<id>.jsonl` (B-30). The
    // history source derives it from the pinned transcript's realpath.
    const sessionDir = path.join(path.dirname(source.mainFile), path.basename(source.mainFile, '.jsonl'));
    const agentFiles = await readAgentFileNames(source);

    const messages: AnyRecord[] = [];
    const agentToolsCache = new Map<string, ClaudeAgentTranscript>();

    const rl = readline.createInterface({
      input: source.main(),
      crlfDelay: Infinity,
    });

    for await (const line of rl) {
      if (!line.trim()) {
        continue;
      }

      try {
        const entry = (lease ? lease.parse(line) : JSON.parse(line)) as AnyRecord;
        identity?.observe(entry);
        if (entry.sessionId === sessionId) {
          messages.push(entry);
        }
      } catch {
        identity?.reject();
        // Skip malformed JSONL lines that can happen during concurrent writes.
      }
    }

    const agentIds = new Set<string>();
    for (const message of messages) {
      const agentId = message.toolUseResult?.agentId;
      if (agentId) {
        agentIds.add(String(agentId));
      }
    }

    for (const agentId of agentIds) {
      const agentFileName = `agent-${agentId}.jsonl`;
      if (!agentFiles.includes(agentFileName)) {
        continue;
      }

      // B-1564/ADR-201: an agent file is opened only through the pinned
      // subagents directory (or the lease's scoped open for bounded reads).
      const transcript = await parseAgentTools(source, agentFileName, lease);
      agentToolsCache.set(agentId, transcript);
    }

    for (const message of messages) {
      const agentId = message.toolUseResult?.agentId;
      if (!agentId) {
        continue;
      }

      const agentTools = agentToolsCache.get(String(agentId));
      if (agentTools) {
        const result = message.toolUseResult as AnyRecord | undefined;
        const toolId = message.message?.content?.find((part: AnyRecord) =>
          part?.type === 'tool_result')?.tool_use_id;
        if (result?.agentId === agentId && toolId) {
          message.subagentTools = agentTools.tools;
          message.subagentModel = agentTools.model;
          message.subagentEffort = agentTools.effort;
          stampChildParent(message, agentTools.tools);
        }
      }
    }

    // ADR-048: derive a background-workflow completion correction when this
    // session carries a `run.stopped` notification that was emitted before the
    // orphaned workflow finished writing its results on disk. Read-only,
    // fail-safe, behind the WORKFLOW_RECONCILE flag (no-op when OFF). Reuses the
    // already-parsed `messages` (to find the stopped row) and the `subagentsDir`
    // computed above (its parent is the session dir holding `subagents/`), so no
    // new disk walk or path coupling is introduced. Derived rows are appended,
    // never written to the SDK-owned transcript.
    const stoppedAtMs = findLatestStoppedNotificationMs(messages);
    const reconcileMessages = await reconcileWorkflowMessages(
      sessionId,
      sessionDir,
      stoppedAtMs,
      { historyLease: lease, journals: source.workflows() },
    );
    for (const reconcileMessage of reconcileMessages) {
      messages.push(reconcileMessage as unknown as AnyRecord);
    }

    // T-873(2): recover `Agent` task-notifications the harness enqueued to this
    // transcript but never handed to the conversation (measured: 100% of
    // `killed` and 24% of `completed` notifications in this project were lost in
    // that in-memory hop). Purely a fold over the `messages` array already
    // parsed above — no extra disk read, no path coupling. Read-only, behind the
    // AGENT_RECONCILE flag (no-op when OFF), and strictly informational: the
    // derived card states the fact and never resumes anything.
    const agentMessages = reconcileAgentMessages(sessionId, messages);
    for (const agentMessage of agentMessages) {
      messages.push(agentMessage as unknown as AnyRecord);
    }

    const sortedMessages = messages.sort(
      (a, b) => new Date(a.timestamp || 0).getTime() - new Date(b.timestamp || 0).getTime(),
    );
    const total = sortedMessages.length;

    if (limit === null) {
      return sortedMessages;
    }

    const startIndex = Math.max(0, total - offset - limit);
    const endIndex = total - offset;
    const paginatedMessages = sortedMessages.slice(startIndex, endIndex);
    const hasMore = startIndex > 0;

    return {
      messages: paginatedMessages,
      total,
      hasMore,
      offset,
      limit,
    };
  } catch (error) {
    lease?.check();
    console.error(`Error reading messages for session ${sessionId}:`, error);
    return { messages: [], total: 0, hasMore: false, readFailed: true };
  } finally {
    await source?.close();
  }
}

/**
 * Claude writes a mix of truly internal transcript rows and "UI-hidden" local
 * command artifacts into the same JSONL stream.
 *
 * Important distinction:
 * - system reminders / caveats / interruption banners should stay hidden
 * - local command payloads (`<command-name>...`) and stdout wrappers
 *   (`<local-command-stdout>...`) should be remapped into normal chat messages
 *   instead of being discarded as internal content
 */
const INTERNAL_CONTENT_PREFIXES = [
  '<system-reminder>',
  'Caveat:',
  '[Request interrupted',
] as const;

function isInternalContent(content: string): boolean {
  return INTERNAL_CONTENT_PREFIXES.some((prefix) => content.startsWith(prefix));
}

/**
 * Claude wraps local slash-command metadata in lightweight XML-like tags inside
 * a plain string payload. We intentionally parse only the small tag surface we
 * care about instead of introducing a generic XML parser for untrusted history.
 */
function extractTaggedContent(content: string, tagName: string): string | null {
  const escapedTagName = tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`<${escapedTagName}>([\\s\\S]*?)<\\/${escapedTagName}>`).exec(content);
  return match ? match[1] : null;
}

type ClaudeLocalCommandPayload = {
  commandName: string;
  commandMessage: string;
  commandArgs: string;
};

/**
 * Converts Claude's hidden local command wrapper into structured metadata.
 *
 * The three tags often coexist in one string payload. Returning `null` lets the
 * normal text path continue untouched for unrelated messages.
 */
function parseLocalCommandPayload(content: string): ClaudeLocalCommandPayload | null {
  const commandName = extractTaggedContent(content, 'command-name');
  const commandMessage = extractTaggedContent(content, 'command-message');
  const commandArgs = extractTaggedContent(content, 'command-args');

  if (commandName === null && commandMessage === null && commandArgs === null) {
    return null;
  }

  return {
    commandName: commandName ?? '',
    commandMessage: commandMessage ?? '',
    commandArgs: commandArgs ?? '',
  };
}

/**
 * Produces the short user-visible command string that should appear in chat.
 *
 * We prefer the slash-prefixed command name because that most closely matches
 * what the user actually typed, and only fall back to the message body when the
 * command name is unavailable in older transcript variants.
 */
function buildLocalCommandDisplayText(payload: ClaudeLocalCommandPayload): string {
  const commandName = payload.commandName.trim();
  const commandMessage = payload.commandMessage.trim();
  const commandArgs = payload.commandArgs.trim();
  const baseCommand = commandName || commandMessage;

  if (!baseCommand) {
    return '';
  }

  return commandArgs ? `${baseCommand} ${commandArgs}` : baseCommand;
}

/**
 * Claude local-command stdout may contain ANSI styling codes because it was
 * captured from the terminal. The web chat should receive readable plain text.
 */
function stripAnsiFormatting(text: string): string {
  return text.replace(/\u001B\[[0-9;?]*[ -/]*[@-~]/g, '');
}

/** T-1903: uuids this session's ingress recorded as injections (empty on any failure). */
function readSteerUuids(sessionId: string, lease?: HistoryReadLease): ReadonlySet<string> {
  try {
    return new Set(messageCoordinationDb.listSteerBySession(sessionId, lease).map(row => row.uuid));
  } catch {
    return new Set();
  }
}

/**
 * Normalizes one raw row and tags T-1903 steer candidates: a `queued_command`
 * attachment we injected becomes a user text row, and a user line carrying one
 * of our uuids is tagged. Verification happens later against the ingress row.
 */
function normalizeWithSteer(provider: ClaudeSessionsProvider, raw: AnyRecord, sessionId: string,
  steerUuids: ReadonlySet<string>, lease?: HistoryReadLease): NormalizedMessage[] {
  if (steerUuids.size === 0) return provider.normalizeMessage(raw, sessionId, lease);
  const queued = readQueuedSteerPrompt(raw, steerUuids);
  if (queued) {
    const message = createNormalizedMessage({ id: `${queued.uuid}_steer`, sessionId, provider: PROVIDER,
      timestamp: raw.timestamp || new Date().toISOString(), kind: 'text', role: 'user', content: queued.text });
    markSteerCandidate(message, queued.uuid);
    return [message];
  }
  const messages = provider.normalizeMessage(raw, sessionId, lease);
  if (raw.type === 'user' && typeof raw.uuid === 'string' && steerUuids.has(raw.uuid)) {
    for (const message of messages) markSteerCandidate(message, raw.uuid);
  }
  return messages;
}

/**
 * T-1970 D1: true when a raw Claude row belongs to a subagent thread, not the
 * main conversation: a sidechain transcript row, a row stamped with a subagent
 * id, or an SDK event nested under a delegating Task/Agent tool_use. Main-thread
 * JSONL rows carry none of these keys.
 */
function isClaudeSubagentRow(raw: AnyRecord): boolean {
  return raw.isSidechain === true
    || (typeof raw.agentId === 'string' && raw.agentId.length > 0)
    || (typeof raw.parent_tool_use_id === 'string' && raw.parent_tool_use_id.length > 0)
    || (typeof raw.parentToolUseId === 'string' && raw.parentToolUseId.length > 0);
}

/**
 * Carries the neutral provenance markers of a raw row onto its normalized rows.
 * Additive only: no renderer reads `isSidechain`/`isSynthetic`, so the chat UI
 * is unchanged; consumers that must exclude non-conversation rows (public share
 * snapshots) can now see them.
 */
function stampProvenance(raw: AnyRecord, messages: NormalizedMessage[]): NormalizedMessage[] {
  const sidechain = isClaudeSubagentRow(raw);
  const synthetic = raw.isSynthetic === true;
  // ADR-219: the delivery proof row's ref (internal; the history projection maps and strips it).
  const peerProofRef = readPeerProofRef(raw);
  if (peerProofRef) for (const message of messages) message.peerProofRef = peerProofRef;
  if (!sidechain && !synthetic) return messages;
  // ADR-199: a row emitted inside a delegation names its parent on both paths.
  const parentToolUseId = claudeParentToolUseId(raw);
  for (const message of messages) {
    if (sidechain) message.isSidechain = true;
    if (synthetic) message.isSynthetic = true;
    if (parentToolUseId && !message.parentToolUseId) message.parentToolUseId = parentToolUseId;
  }
  return messages;
}

export class ClaudeSessionsProvider implements IProviderSessions {
  /**
   * Normalizes one Claude JSONL entry or live SDK stream event into the shared
   * message shape consumed by REST and WebSocket clients, tagging subagent and
   * synthetic rows with neutral provenance markers.
   */
  normalizeMessage(rawMessage: unknown, sessionId: string | null, lease?: HistoryReadLease): NormalizedMessage[] {
    const raw = readObjectRecord(rawMessage);
    if (!raw) {
      return [];
    }
    return stampProvenance(raw, this.normalizeRow(raw, sessionId, lease));
  }

  /** Maps one raw row to normalized messages; see normalizeMessage. */
  private normalizeRow(raw: AnyRecord, sessionId: string | null, lease?: HistoryReadLease): NormalizedMessage[] {

    // THE DERIVED-ROW PASS-THROUGH. getSessionMessages injects rows that are
    // ALREADY in NormalizedMessage shape (workflow-reconcile's ADR-048
    // correction, and T-873(2)'s undelivered-`Agent` card) into the same raw
    // history stream that fetchHistory re-normalizes. Such a row carries no
    // `type` and no `message`, so it matches NO branch below and would be
    // dropped as an unrecognized entry — silently turning the whole feature into
    // dead code. Every derived `kind` MUST therefore be named here.
    //
    // Collision safety: `kind` is a field this codebase adds; it never appears on
    // a raw Claude JSONL row or SDK stream event (verified across the corpus), so
    // this guard cannot swallow a genuine transcript row.
    if (
      raw.kind === 'task_reconcile'
      || raw.kind === 'workflow_reconciled'
      || raw.kind === 'task_notification'
    ) {
      return [raw as unknown as NormalizedMessage];
    }

    if (raw.type === 'content_block_delta' && raw.delta?.text) {
      return [createNormalizedMessage({ kind: 'stream_delta', content: raw.delta.text, sessionId, provider: PROVIDER })];
    }
    if (raw.type === 'content_block_stop') {
      return [createNormalizedMessage({ kind: 'stream_end', sessionId, provider: PROVIDER })];
    }

    const messages: NormalizedMessage[] = [];
    const ts = raw.timestamp || new Date().toISOString();
    const baseId = raw.uuid || generateMessageId('claude');

    // B-1629: only conversation rows carry turns; other row types keep their own branches.
    const conversation = isClaudeConversationRow(raw);
    const skillLoad = conversation && raw.message?.content ? detectClaudeSkillLoad(raw) : null;
    if (skillLoad) {
      // Not a human turn: an assistant-side row so user-turn scans skip it.
      return [createNormalizedMessage({
        id: baseId,
        sessionId,
        timestamp: ts,
        provider: PROVIDER,
        kind: 'text',
        role: 'assistant',
        content: skillLoad.body,
        isSkillLoad: true,
        skillName: skillLoad.name,
      })];
    }

    if (isScheduledWakeupRow(raw)) {
      // B-1699: the prompt of a scheduled wake-up turn is not the human's message;
      // it reads as the same neutral line the live run sends (same id).
      return [createNormalizedMessage({
        id: baseId,
        sessionId,
        timestamp: ts,
        provider: PROVIDER,
        kind: 'notice',
        noticeCode: SCHEDULED_WAKEUP_NOTICE_CODE,
        content: SCHEDULED_WAKEUP_NOTICE_TEXT,
      })];
    }

    if (conversation && raw.message?.role === 'user' && raw.message?.content && raw.isMeta !== true) {
      /**
       * Provenance of the user-role message (SDKMessageOrigin): absent or
       * 'human' means keyboard input from the user; any other kind
       * (coordinator → subagent prompts via the Task tool, peer, channel,
       * task-notification) is machine-routed and must not be displayed or
       * attributed as the human's own message. Present on both live SDK
       * stream events and persisted JSONL transcript rows.
       */
      const rawOriginKind = (raw.origin as AnyRecord | undefined)?.kind;
      const originKind = typeof rawOriginKind === 'string' && rawOriginKind !== 'human'
        ? rawOriginKind
        : undefined;

      if (Array.isArray(raw.message.content)) {
        for (let partIndex = 0; partIndex < raw.message.content.length; partIndex++) {
          const part = raw.message.content[partIndex];
          if (part.type === 'tool_result') {
            messages.push(createNormalizedMessage({
              id: `${baseId}_tr_${part.tool_use_id}`,
              sessionId,
              timestamp: ts,
              provider: PROVIDER,
              kind: 'tool_result',
              toolId: part.tool_use_id,
              content: typeof part.content === 'string' ? part.content : (lease ? lease.stringify(part.content) : JSON.stringify(part.content)),
              isError: Boolean(part.is_error),
              subagentTools: raw.subagentTools,
              subagentModel: raw.subagentModel,
              toolUseResult: raw.toolUseResult,
            }));
          } else if (part.type === 'text') {
            const text = part.text || '';
            if (text && !isInternalContent(text)) {
              messages.push(createNormalizedMessage({
                id: `${baseId}_text_${partIndex}`,
                sessionId,
                timestamp: ts,
                provider: PROVIDER,
                kind: 'text',
                role: 'user',
                content: text,
              }));
            }
          }
        }

        if (messages.length === 0) {
          const textParts = raw.message.content
            .filter((part: AnyRecord) => part.type === 'text')
            .map((part: AnyRecord) => part.text)
            .filter(Boolean)
            .join('\n');
          if (textParts && !isInternalContent(textParts)) {
            messages.push(createNormalizedMessage({
              id: `${baseId}_text`,
              sessionId,
              timestamp: ts,
              provider: PROVIDER,
              kind: 'text',
              role: 'user',
              content: textParts,
            }));
          }
        }
      } else if (typeof raw.message.content === 'string') {
        const text = raw.message.content;

        /**
         * Claude stores compact summaries as synthetic "user" rows so the CLI
         * can resume the next session turn with the summary in-context.
         *
         * For the web UI this is much more useful as assistant-authored summary
         * text; otherwise it is both filtered by the generic internal-prefix
         * check and visually mislabeled as a user message.
         */
        if (raw.isCompactSummary === true && text.trim()) {
          messages.push(createNormalizedMessage({
            id: baseId,
            sessionId,
            timestamp: ts,
            provider: PROVIDER,
            kind: 'text',
            role: 'assistant',
            content: text,
            isCompactSummary: true,
          }));
          return messages;
        }

        /**
         * Local slash commands are serialized as tagged text even though they
         * are semantically a user action. Expose the parsed fields to the
         * frontend and emit a plain user-visible command string so the command
         * no longer disappears from history.
         */
        const localCommandPayload = parseLocalCommandPayload(text);
        if (localCommandPayload) {
          const displayText = buildLocalCommandDisplayText(localCommandPayload);
          if (displayText) {
            messages.push(createNormalizedMessage({
              id: baseId,
              sessionId,
              timestamp: ts,
              provider: PROVIDER,
              kind: 'text',
              role: 'user',
              content: displayText,
              commandName: localCommandPayload.commandName,
              commandMessage: localCommandPayload.commandMessage,
              commandArgs: localCommandPayload.commandArgs,
              isLocalCommand: true,
            }));
          }
          return messages;
        }

        /**
         * Local command stdout is also written as a "user" row in Claude's
         * transcript, but it is terminal output produced in response to the
         * command. Re-label it as assistant text so the chat transcript matches
         * the actual conversational flow seen by the user.
         */
        const localCommandStdout = extractTaggedContent(text, 'local-command-stdout');
        if (localCommandStdout !== null) {
          const stdoutText = stripAnsiFormatting(localCommandStdout).trim();
          if (stdoutText) {
            messages.push(createNormalizedMessage({
              id: baseId,
              sessionId,
              timestamp: ts,
              provider: PROVIDER,
              kind: 'text',
              role: 'assistant',
              content: stdoutText,
              isLocalCommandStdout: true,
            }));
          }
          return messages;
        }

        if (text && !isInternalContent(text)) {
          messages.push(createNormalizedMessage({
            id: baseId,
            sessionId,
            timestamp: ts,
            provider: PROVIDER,
            kind: 'text',
            role: 'user',
            content: text,
          }));
        }
      }
      // Mark non-human user text with its origin kind so downstream consumers
      // (live userId stamping, history attribution, frontend rendering) can
      // distinguish coordinator/peer-routed prompts from the human's own input.
      if (originKind) {
        for (const message of messages) {
          if (message.kind === 'text' && message.role === 'user') {
            message.originKind = originKind;
          }
        }
      }
      return messages;
    }

    if (raw.type === 'thinking' && raw.message?.content) {
      messages.push(createNormalizedMessage({
        id: baseId,
        sessionId,
        timestamp: ts,
        provider: PROVIDER,
        kind: 'thinking',
        content: raw.message.content,
      }));
      return messages;
    }

    if (raw.type === 'tool_use' && raw.toolName) {
      messages.push(createNormalizedMessage({
        id: baseId,
        sessionId,
        timestamp: ts,
        provider: PROVIDER,
        kind: 'tool_use',
        toolName: raw.toolName,
        toolInput: raw.toolInput,
        toolId: raw.toolCallId || baseId,
        ...claudeToolUseProgress(raw.toolName, raw.toolCallId || baseId, raw.toolInput, claudeParentToolUseId(raw), raw.model ?? raw.message?.model),
      }));
      return messages;
    }

    if (raw.type === 'tool_result') {
      messages.push(createNormalizedMessage({
        id: baseId,
        sessionId,
        timestamp: ts,
        provider: PROVIDER,
        kind: 'tool_result',
        toolId: raw.toolCallId || '',
        content: raw.output || '',
        isError: false,
      }));
      return messages;
    }

    if (conversation && raw.message?.role === 'assistant' && raw.message?.content) {
      /**
       * B-352: the model that produced THIS turn, verbatim. The SDK writes it on
       * every assistant entry (live event and JSONL row alike) and it changes
       * within a single session whenever the engine axis is re-stamped, so it is
       * per-message attribution, not a session property. `<synthetic>` is the
       * SDK's placeholder for tool-only/interrupted turns — it names no model
       * and must not be shown.
       */
      const turnModel =
        typeof raw.message.model === 'string' &&
        raw.message.model.length > 0 &&
        raw.message.model !== '<synthetic>'
          ? raw.message.model
          : undefined;
      const transcriptMessageId =
        typeof raw.uuid === 'string'
        && raw.uuid.length > 0
        && raw.type === 'assistant'
        && raw.isSidechain !== true
          ? raw.uuid
          : undefined;

      if (Array.isArray(raw.message.content)) {
        let partIndex = 0;
        for (const part of raw.message.content) {
          if (part.type === 'text' && part.text) {
            messages.push(createNormalizedMessage({
              id: `${baseId}_${partIndex}`,
              sessionId,
              timestamp: ts,
              provider: PROVIDER,
              kind: 'text',
              role: 'assistant',
              content: part.text,
              model: turnModel,
              transcriptMessageId,
            }));
          } else if (part.type === 'tool_use') {
            messages.push(createNormalizedMessage({
              id: `${baseId}_${partIndex}`,
              sessionId,
              timestamp: ts,
              provider: PROVIDER,
              kind: 'tool_use',
              toolName: part.name,
              toolInput: part.input,
              toolId: part.id,
              ...claudeToolUseProgress(part.name, part.id, part.input, claudeParentToolUseId(raw), raw.message?.model),
            }));
          } else if (part.type === 'thinking' && part.thinking) {
            messages.push(createNormalizedMessage({
              id: `${baseId}_${partIndex}`,
              sessionId,
              timestamp: ts,
              provider: PROVIDER,
              kind: 'thinking',
              content: part.thinking,
              model: turnModel,
            }));
          }
          partIndex++;
        }
      } else if (typeof raw.message.content === 'string') {
        messages.push(createNormalizedMessage({
          id: baseId,
          sessionId,
          timestamp: ts,
          provider: PROVIDER,
          kind: 'text',
          role: 'assistant',
          content: raw.message.content,
          model: turnModel,
          transcriptMessageId,
        }));
      }
      return messages;
    }

    return messages;
  }

  /**
   * Loads Claude JSONL history for a project/session and returns normalized
   * messages, preserving the existing pagination behavior from projects.js.
   */
  async fetchHistory(
    sessionId: string,
    options: FetchHistoryOptions = {},
  ): Promise<FetchHistoryResult> {
    const { limit = null, offset = 0 } = options;

    const identity = createClaudeRawIdentityCollector(sessionId);
    let result: ClaudeHistoryResult;
    try {
      // Load full history first so `total` reflects frontend-normalized messages,
      // not raw JSONL records.
      result = await getSessionMessages(sessionId, null, 0, identity, options.historyLease, options.transcript);
    } catch (error) {
      options.historyLease?.check();
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[ClaudeProvider] Failed to load session ${sessionId}:`, message);
      return { messages: [], total: 0, hasMore: false, offset: 0, limit: null, readFailed: true };
    }

    options.historyLease?.check();
    if (!Array.isArray(result) && result.readFailed) return { messages: [], total: 0, hasMore: false, offset: 0, limit: null, readFailed: true };
    const rawMessages = Array.isArray(result) ? result : (result.messages || []);

    const toolResultMap = new Map<string, ClaudeToolResult>();
    for (const raw of rawMessages) {
      if (isClaudeConversationRow(raw) && raw.message?.role === 'user' && Array.isArray(raw.message?.content)) {
        for (const part of raw.message.content) {
          if (part.type === 'tool_result' && part.tool_use_id) {
            toolResultMap.set(part.tool_use_id, {
              content: part.content,
              isError: Boolean(part.is_error),
              subagentTools: raw.subagentTools,
              subagentModel: raw.subagentModel,
              toolUseResult: raw.toolUseResult,
            });
          }
        }
      }
    }

    const steerUuids = readSteerUuids(sessionId, options.historyLease);
    // ADR-199 Addendum A §5: the progress fold runs over the FULL transcript,
    // before any paging, so every page sees the same snapshots.
    const progress = createClaudeProgressFold('history', sessionId);
    const normalized: NormalizedMessage[] = [];
    for (const raw of rawMessages) {
      options.historyLease?.reserveDto(raw);
      const rows = normalizeWithSteer(this, raw, sessionId, steerUuids, options.historyLease);
      const settled = progress.observe(raw, rows);
      normalized.push(...rows, ...settled);
    }
    progress.endTurn();

    for (const msg of normalized) {
      if (msg.kind === 'tool_use' && msg.toolId && toolResultMap.has(msg.toolId)) {
        const toolResult = toolResultMap.get(msg.toolId);
        if (!toolResult) {
          continue;
        }

        msg.toolResult = {
          content: typeof toolResult.content === 'string'
            ? toolResult.content
            : (options.historyLease ? options.historyLease.stringify(toolResult.content) : JSON.stringify(toolResult.content)),
          isError: toolResult.isError,
          toolUseResult: toolResult.toolUseResult,
        };
        msg.subagentTools = toolResult.subagentTools;
        if (msg.subagent && typeof toolResult.subagentModel === 'string') {
          msg.subagent = {
            ...msg.subagent,
            model: toolResult.subagentModel,
            modelInherited: false,
          };
        }
      }
    }

    options.historyLease?.check();
    const displayRows = options.recoverSteers?.(normalized) ?? normalized;
    const totalNormalized = displayRows.length;
    let total = 0;
    for (const msg of displayRows) {
      if (msg.kind !== 'tool_result') {
        total += 1;
      }
    }
    const normalizedOffset = Math.max(0, offset);
    const normalizedLimit = limit === null ? null : Math.max(0, limit);
    const messages = normalizedLimit === null
      ? displayRows
      : displayRows.slice(
          Math.max(0, totalNormalized - normalizedOffset - normalizedLimit),
          Math.max(0, totalNormalized - normalizedOffset),
        );
    const hasMore = normalizedLimit === null
      ? false
      : Math.max(0, totalNormalized - normalizedOffset - normalizedLimit) > 0;

    return identity.attach({
      messages,
      total,
      hasMore,
      offset: normalizedOffset,
      limit: normalizedLimit,
      ...(progress.ownerStoppedIds.size > 0 ? { subagentOwnerStops: [...progress.ownerStoppedIds] } : {}),
    }, raw => this.normalizeMessage(raw, sessionId, options.historyLease));
  }
}
