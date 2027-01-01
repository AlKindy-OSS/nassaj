/**
 * Message normalization utilities.
 * Converts NormalizedMessage[] from the session store into ChatMessage[] for the UI.
 */

import { readSteerFileRefs } from '../../../../shared/session-steer.contract';
import type { SteerFileRef } from '../../../../shared/session-steer.contract';
import { isTerminalSubagentState, preferSubagentRecord } from '../../../../shared/subagent-states';
import type { NormalizedMessage } from '../../../stores/useSessionStore';
import type {
  ChatMessage, ProgressPlan, ProgressSubagent, SubagentChildTool, TurnCheckpointEvent,
} from '../types/types';
import { parseLatestDeclaredProgress, type DeclaredProgress } from './declaredProgress';
import { decodeHtmlEntities, unescapeWithMathProtection, formatUsageLimitText } from '../utils/chatFormatting';
import { stripChatImageNote } from '../utils/chatImageNote';
import { readServerErrorCode } from '../utils/serverErrorMessage';
import { readExcerptRefs } from '../../session-excerpt/excerptRefs';
import { userMessageImages } from '../utils/userMessageImages';
import { isAsyncLaunchAck, isAsyncLaunchAckResult } from '../utils/asyncLaunchAck';
import { classifyToolResult } from '../utils/toolResultClassification';

/** A steer row's file refs, strictly read; undefined when there are none. */
function steerFilesOrUndefined(value: unknown): SteerFileRef[] | undefined {
  const files = readSteerFileRefs(value);
  return files.length > 0 ? files : undefined;
}

function formatToolResultContent(content: unknown): string {
  const text =
    content == null ? '' : typeof content === 'string' ? content : (JSON.stringify(content) ?? '');
  const toolUseErrorMatch = /^<tool_use_error>([\s\S]*)<\/tool_use_error>$/.exec(text.trim());
  return toolUseErrorMatch ? toolUseErrorMatch[1] : text;
}

/**
 * The UI tool result for a raw one: content flattened to text and the error flag
 * decided by the single classifier (B-1857), so no view styles a non-failure as an error.
 */
function toChatToolResult(content: unknown, isError: unknown, toolUseResult: unknown) {
  const outcome = classifyToolResult(content, Boolean(isError));
  return {
    content: formatToolResultContent(outcome.content),
    isError: outcome.isError,
    ...(outcome.exitCode === undefined ? {} : { exitCode: outcome.exitCode }),
    toolUseResult,
  };
}

const MAX_RESPONSE_TURN_DURATION_MS = 30 * 24 * 60 * 60 * 1_000;

/**
 * Copy the canonical duration from the persisted response-turn metric attached
 * to the exact final assistant row. Timestamps are audit metadata only: the UI
 * must never derive a duration from them.
 */
export function attachTurnDurations(messages: ChatMessage[]): ChatMessage[] {
  return messages.map((message) => {
    const isPrimaryAssistantText =
      message.type === 'assistant'
      && !message.isThinking
      && !message.isToolUse
      && !message.isInteractivePrompt
      && !message.isTaskNotification
      && String(message.content || '').trim();
    if (!isPrimaryAssistantText) return message;
    const durationMs = message.responseTurnMetric?.durationMs;
    if (
      typeof durationMs !== 'number'
      || !Number.isSafeInteger(durationMs)
      || durationMs < 0
      || durationMs > MAX_RESPONSE_TURN_DURATION_MS
    ) return message;
    return { ...message, turnDurationMs: durationMs };
  });
}

/**
 * Container tool names of adapters that do not yet emit the neutral `subagent`
 * field (ADR-199 P3-P5: history rows of the codex, agy and opencode adapters
 * still name their delegation `Task`/`Agent`). DOCUMENTED EXCEPTION to the
 * ADR-199 no-tool-names rule: used ONLY to RENDER such rows as containers, never
 * for progress; progress reads `subagent` alone. Delete once those adapters
 * stamp `subagent` on both paths.
 */
const LEGACY_CONTAINER_TOOLS: ReadonlySet<string> = new Set(['Task', 'Agent']);

/**
 * The call's record, settled by a resolved, non-background result whose result
 * row is outside the loaded window (only an inline result survives), as before
 * the neutral fields existed.
 */
function resolvedCall(
  call: ProgressSubagent | undefined, resolved: boolean, isError: boolean,
): ProgressSubagent | undefined {
  if (!call || !resolved || (call.state !== 'started' && call.state !== 'running')) return call;
  return { ...call, state: isError ? 'failed' : 'completed' };
}

/** `record` carrying `winner`'s state and inferred cause (a measured winner drops the cause). */
function withLifecycle(record: ProgressSubagent, winner: ProgressSubagent): ProgressSubagent {
  const { inferredCause: _previousCause, ...rest } = record;
  return { ...rest, state: winner.state, ...(winner.inferredCause ? { inferredCause: winner.inferredCause } : {}) };
}

/**
 * Latest lifecycle of the subagent a container delegates to (ADR-199): the
 * result row, else the call; a `status` row (live update or settlement) then
 * merges in. Study §3.2 (P0): a terminal state is never reopened, and an
 * inferred `unknown`/`stopped (owner)` never replaces a measured outcome.
 */
function effectiveSubagent(
  call: ProgressSubagent | undefined,
  result: ProgressSubagent | undefined,
  resolved: boolean,
  isError: boolean,
  settlement?: ProgressSubagent,
): ProgressSubagent | undefined {
  const latest = result ?? resolvedCall(call, resolved, isError);
  if (!settlement || !latest) return latest;
  const { state: _state, inferredCause: _cause, tools, ...fields } = settlement;
  return withLifecycle({
    ...latest,
    ...fields,
    ...(tools ? { tools: mergeSubagentTools(latest.tools, tools) } : {}),
  }, preferSubagentRecord(latest, settlement));
}

/** Merge event deltas without losing earlier child tools or their later status. */
function mergeSubagentTools(
  previous: ProgressSubagent['tools'],
  updates: ProgressSubagent['tools'],
): ProgressSubagent['tools'] {
  const merged = new Map<string, NonNullable<ProgressSubagent['tools']>[number]>();
  for (const tool of [...(previous ?? []), ...(updates ?? [])]) {
    const key = tool.id || `legacy:${tool.name}`;
    const existing = merged.get(key);
    const existingSettled = existing && ['done', 'success', 'completed', 'failed', 'error', 'stopped', 'unknown']
      .includes(existing.status ?? '');
    merged.set(key, existing
      ? { ...existing, ...tool, ...(existingSettled && tool.status === 'running'
        ? { status: existing.status }
        : {}) }
      : tool);
  }
  return [...merged.values()];
}

/**
 * Latest lifecycle update per subagent id from text-less `status` rows. Running
 * snapshots carry live tools/model/effort; terminal snapshots also settle state.
 * The rows themselves are control events and are never rendered.
 */
function collectSubagentSettlements(messages: NormalizedMessage[]): Map<string, ProgressSubagent> {
  const byId = new Map<string, ProgressSubagent>();
  for (const msg of messages) {
    if (msg.kind !== 'status' || !msg.subagent?.id) continue;
    const previous = byId.get(msg.subagent.id);
    const next = msg.subagent;
    byId.set(next.id, withLifecycle({
      ...previous,
      ...next,
      ...(previous?.tools || next.tools
        ? { tools: mergeSubagentTools(previous?.tools, next.tools) }
        : {}),
    }, preferSubagentRecord(previous, next)));
  }
  return byId;
}

/** Bounds on subagents carried from status rows (text labels only). */
const MAX_TURN_SUBAGENTS = 50;
const MAX_SUBAGENT_LABEL = 120;

/** Progress data of one status row, held until its carrier row is known. */
interface HeldTurnProgress {
  /** `converted.length` when the status row was met. */
  at: number;
  plan?: ProgressPlan;
  subagent?: ProgressSubagent;
}

/**
 * A status row's progress data: its plan, and its subagent when no delegating
 * call carries that id (a subagent known only from status rows). A subagent
 * whose call exists is a settlement, applied to that call instead.
 */
function heldTurnProgress(msg: NormalizedMessage, toolUseIds: Set<string>, at: number): HeldTurnProgress | null {
  const sub = msg.subagent;
  const orphan = sub && typeof sub.id === 'string' && sub.id && !toolUseIds.has(sub.id)
    ? { ...sub, label: typeof sub.label === 'string' ? sub.label.slice(0, MAX_SUBAGENT_LABEL) : '' }
    : undefined;
  if (!msg.plan && !orphan) return null;
  return { at, ...(msg.plan ? { plan: msg.plan } : {}), ...(orphan ? { subagent: orphan } : {}) };
}

/**
 * Carrier of held data met at `at`: the reply row just before it, else (the
 * status row sorted ahead of the reply, e.g. a live reply stamped after the
 * transcript time) the first reply row after it. A genuine human prompt ends
 * the search, so data never crosses into another turn.
 */
function turnCarrierIndex(converted: ChatMessage[], at: number): number {
  const isPrompt = (m: ChatMessage) => m.type === 'user' && !m.isToolUse && !m.originKind;
  const before = converted[at - 1];
  if (before && !isPrompt(before)) return at - 1;
  for (let j = at; j < converted.length; j++) {
    if (isPrompt(converted[j])) return -1;
    if (converted[j].type !== 'user') return j;
  }
  return -1;
}

/**
 * Hand each held plan / subagent to its carrier row, in transcript order: a
 * later plan replaces an earlier one, a subagent replaces its own id.
 */
function attachTurnProgress(converted: ChatMessage[], held: HeldTurnProgress[]): void {
  for (const item of held) {
    const index = turnCarrierIndex(converted, item.at);
    if (index < 0) continue;
    const carrier = { ...converted[index] };
    if (item.plan) carrier.plan = item.plan;
    if (item.subagent) {
      const others = (carrier.turnSubagents ?? []).filter((s) => s.id !== item.subagent!.id);
      if (others.length < MAX_TURN_SUBAGENTS) carrier.turnSubagents = [...others, item.subagent];
    }
    converted[index] = carrier;
  }
}

/** Plan snapshot of a call: its result row's snapshot wins (ADR-199 Addendum A). */
function rowPlan(call: NormalizedMessage, result: NormalizedMessage | null | undefined): ProgressPlan | undefined {
  return result?.plan ?? call.plan;
}

/**
 * True for a sub-agent's own prose row: text/thinking/stream_delta carrying
 * `parentToolUseId` (the id of the delegating `Task`/`Agent` tool_use).
 *
 * The SDK streams the delegated prompt as an `SDKUserMessage` with
 * `parent_tool_use_id` set; the server copies it onto the normalized row as
 * `kind:'text', role:'user'` (claude-sdk.js transformMessage + ~L3736), often
 * with the socket's `userId` stamped because the SDK leaves `origin` unset.
 * Rendered verbatim it became a human bubble — and, being the last `type:'user'`
 * row, the new turn boundary for useRunProgress (agents=[]) and the anchor of
 * `runStartedAt` in ChatInterface (timer restart). The prompt is already shown
 * by the container's input and the reply by its tool_result, so the row is
 * folded away here; the sub-agent's tool rows fold via the pre-pass above.
 */
function isSubagentProse(msg: NormalizedMessage): boolean {
  if (!msg.parentToolUseId) return false;
  return msg.kind === 'text' || msg.kind === 'thinking' || msg.kind === 'stream_delta';
}

/**
 * Latest self-reported progress line per sub-agent container (keyed by the
 * parent tool id). Only the sub-agent's own ASSISTANT prose counts: the
 * delegated prompt arrives as a `role:'user'` row and may quote the format as an
 * example. The prose itself stays folded away — only the parsed values survive.
 */
function collectSubagentProgress(messages: NormalizedMessage[]): Map<string, DeclaredProgress> {
  const byParent = new Map<string, DeclaredProgress>();
  for (const msg of messages) {
    if (!isSubagentProse(msg) || msg.role === 'user' || msg.kind === 'thinking') continue;
    const parsed = parseLatestDeclaredProgress(msg.content || '');
    if (parsed && msg.parentToolUseId) byParent.set(msg.parentToolUseId, parsed);
  }
  return byParent;
}

/**
 * Convert NormalizedMessage[] from the session store into ChatMessage[]
 * that the existing UI components expect.
 *
 * Truly internal/system content is already filtered server-side. Some Claude
 * transcript artifacts such as local slash commands and compact summaries are
 * intentionally preserved and annotated so they can render like normal chat.
 */
const TURN_CHECKPOINT_STATUSES = new Set(['captured', 'failed', 'skipped', 'running']);

/** T-2095: the chip fields of a live `turn_checkpoint` frame, missing counts as zero. */
function turnCheckpointOf(msg: NormalizedMessage): TurnCheckpointEvent | null {
  if (!TURN_CHECKPOINT_STATUSES.has(String(msg.status))) return null;
  const counts = msg.counts ?? { added: 0, modified: 0, deleted: 0 };
  return {
    turnSeq: typeof msg.turnSeq === 'number' ? msg.turnSeq : null,
    status: msg.status as TurnCheckpointEvent['status'],
    ...(msg.reason ? { reason: msg.reason } : {}),
    counts: { added: counts.added ?? 0, modified: counts.modified ?? 0, deleted: counts.deleted ?? 0 },
    withheldCount: typeof msg.withheldCount === 'number' ? msg.withheldCount : 0,
  };
}

export function normalizedToChatMessages(messages: NormalizedMessage[]): ChatMessage[] {
  const converted: ChatMessage[] = [];

  // First pass: collect tool results for attachment
  const toolResultMap = new Map<string, NormalizedMessage>();
  const toolUseIds = new Set<string>();
  for (const msg of messages) {
    if (msg.kind === 'tool_use' && msg.toolId) {
      toolUseIds.add(msg.toolId);
    }

    if (msg.kind === 'tool_result' && msg.toolId) {
      toolResultMap.set(msg.toolId, msg);
    }
  }

  // Pre-pass (B-63 live counter): fold *live* sub-agent tool rows into their
  // container. The SDK streams a sub-agent's tool_use/tool_result blocks during
  // a delegation run (no flag needed — "enough for a heartbeat counter", see
  // @anthropic-ai/claude-agent-sdk sdk.d.ts ~L1525), each stamped with
  // `parent_tool_use_id` = the id of the parent `Task`/`Agent` tool_use block.
  // The server (claude-sdk.js transformMessage → parentToolUseId, copied onto
  // every normalized row) forwards it; the client appends it verbatim. That id
  // equals the container row's `toolId`, which the live normalizer derives from
  // the same tool_use block id (`part.id`, claude-sessions.provider.ts ~L567).
  //
  // Without this, each live child arrives as an independent top-level tool_use
  // row, renders orphaned, and is never seen by useRunProgress (which only
  // descends into `subagentState.childTools`). Here we group those children by
  // their parent id into the same SubagentChildTool shape the history path
  // builds, so the container branch below can merge them and useRunProgress can
  // count the sub-agent's plan live. The map is order-independent: a child
  // that arrives before its container is still attached when the container is
  // converted, because both passes run over the full `messages` array.
  const liveChildMap = new Map<string, SubagentChildTool[]>();
  for (const msg of messages) {
    if (msg.kind !== 'tool_use' || !msg.parentToolUseId || !msg.toolId) continue;
    const tr = msg.toolResult || toolResultMap.get(msg.toolId) || null;
    const child: SubagentChildTool = {
      toolId: msg.toolId,
      toolName: msg.toolName || '',
      toolInput: msg.toolInput,
      toolResult: tr ? toChatToolResult(tr.content, tr.isError, (tr as any).toolUseResult) : null,
      timestamp: new Date(msg.timestamp || Date.now()),
    };
    const childPlan = rowPlan(msg, msg.toolId ? toolResultMap.get(msg.toolId) : null);
    if (childPlan) child.plan = childPlan;
    const bucket = liveChildMap.get(msg.parentToolUseId);
    if (bucket) bucket.push(child);
    else liveChildMap.set(msg.parentToolUseId, [child]);
  }

  const declaredProgressMap = collectSubagentProgress(messages);
  const settlements = collectSubagentSettlements(messages);
  const turnProgress: HeldTurnProgress[] = [];

  for (const msg of messages) {
    if (isSubagentProse(msg)) continue;

    const sharedMetadata = {
      // Server-attested transcript UUID — distinct from the UI message id and
      // the only identifier accepted by the message-fork endpoint.
      transcriptMessageId: msg.transcriptMessageId,
      displayText: msg.displayText,
      commandName: msg.commandName,
      commandMessage: msg.commandMessage,
      commandArgs: msg.commandArgs,
      isLocalCommand: msg.isLocalCommand,
      isLocalCommandStdout: msg.isLocalCommandStdout,
      isCompactSummary: msg.isCompactSummary,
      isSkillLoad: msg.isSkillLoad,
      skillName: msg.skillName,
      isCompactionBoundary: msg.isCompactionBoundary,
      // Per-message coordinator attribution (server commit 9c61b60). Carried on
      // every converted row via the shared spread; only assistant rows ever
      // hold a value (user rows use `userId`), and MessageComponent resolves it
      // against the participant roster, falling back to the session owner when
      // null/absent.
      coordinatorId: msg.coordinatorId,
      // Machine-origin discriminator (server commit 91b8b39). Present only on
      // kind:'text' role:'user' rows that were written programmatically (no
      // userId). MessageComponent uses this to render coordinator-to-subagent
      // prompts distinctly from human input.
      originKind: msg.originKind,
      // T-1903 (ADR-190): verified mid-turn steer injection markers, carried
      // through untouched so MessageComponent can render the distinct bubble.
      injected: msg.injected,
      deliveryStatus: msg.deliveryStatus,
      steerClientMsgId: msg.steerClientMsgId,
      steerSenderDisplayName: msg.steerSenderDisplayName,
      steerFiles: steerFilesOrUndefined(msg.steerFiles),
      // ADR-219 S1: provenance of a relayed delivery (row marker + live turn id).
      isSynthetic: msg.isSynthetic,
      // Trusted only from the server's own marker, never from a clientMsgId a client could craft.
      peerDeliveryId: typeof msg.peerDeliveryId === 'string' ? msg.peerDeliveryId : undefined,
      // Per-turn model attribution (B-352). Only assistant rows carry it; the
      // footer badge renders it so the reader can see WHICH model answered,
      // which the session-level chip cannot say once a conversation changes
      // model mid-way.
      model: msg.model,
      provider: msg.provider,
      coordinationLevel: msg.coordinationLevel,
      responseTurnMetric: msg.responseTurnMetric,
      responseToMessageId: msg.responseToMessageId,
      sessionId: msg.sessionId,
      imagesOmitted: msg.imagesOmitted,
      excerptRefs: msg.role === 'user' ? readExcerptRefs(msg.excerptRefs) : undefined,
      deferredPayload: msg.deferredPayload,
    };

    switch (msg.kind) {
      case 'text': {
        const content = msg.content || '';
        const hasUserImagePayload = msg.role === 'user' && (
          (Array.isArray(msg.images) && msg.images.length > 0)
          || (typeof msg.imagesOmitted === 'number' && msg.imagesOmitted > 0)
        );
        // Image-only prompts are valid user messages. Codex history can carry
        // their bytes (or an explicit omission count) without any text, so the
        // ordinary empty-text filter must not erase the entire bubble.
        if (!content.trim() && !hasUserImagePayload) continue;

        if (msg.role === 'user') {
          // Parse task notifications (B-94 / C1-C2 fix, validated 184/184 on real
          // SDK transcripts). Real notifications observed in the wild:
          //   - "stopped": <task-id> + <tool-use-id> + <status> + <summary>.
          //   - "completed": <task-id> + <tool-use-id> AND <output-file> together,
          //     followed (after </summary>) by a <result>…</result> block (whose
          //     body contains unbalanced "<") and a <usage>…</usage> block.
          // The previous regex required exactly one optional inner block AND a
          // closing </task-notification> anchor, so it failed every completed
          // notification (only ~6.5% matched). This pattern allows any number of
          // inner <tag>…</tag> blocks between <task-id> and <status> (lazily, so a
          // bare notification with <status> immediately after <task-id> still
          // matches) and drops the trailing anchor so the <result>/<usage> blocks
          // never have to parse. Defined fresh per message (no /g flag → no
          // lastIndex carry-over across rows). Capture groups: [1]=task-id,
          // [2]=status, [3]=summary.
          const taskNotifRegex =
            /<task-notification>\s*<task-id>([^<]*)<\/task-id>\s*(?:<[a-z-]+>[^<]*<\/[a-z-]+>\s*)*?<status>([^<]*)<\/status>\s*<summary>([^<]*)<\/summary>/;
          const taskNotifMatch = taskNotifRegex.exec(content);
          if (taskNotifMatch) {
            // Extract wfId so reconcile cards can match (B-94 / C2). The real
            // task-id is NOT the workflow id (it is the per-task SDK id, e.g.
            // "wyb0qkwy5"); the workflow id lives in the summary as
            // `resumeFromRunId: "wf_…"`. Read it from the full content: prefer the
            // explicit resumeFromRunId, then fall back to any bare wf_<hex> token.
            const wfMatch =
              /resumeFromRunId:\s*"(wf_[^"]+)"/.exec(content)
              || /\b(wf_[0-9a-f]+(?:-[0-9a-f]+)?)\b/.exec(content);
            const wfId = wfMatch ? wfMatch[1] : undefined;
            converted.push({
              id: msg.id,
              type: 'assistant',
              content: taskNotifMatch[3]?.trim() || 'Background task finished',
              timestamp: msg.timestamp,
              isTaskNotification: true,
              taskStatus: taskNotifMatch[2]?.trim() || 'completed',
              wfId,
              ...sharedMetadata,
            });
          } else {
            // B-430: the transcript keeps only the appended path note, so the
            // attached pictures are re-derived from it and served back from the
            // durable store — without this a reloaded message shows a dead path
            // where its image used to be.
            const attachedImages = userMessageImages(content, msg.images);
            converted.push({
              id: msg.id,
              type: 'user',
              // The note itself is stripped from the bubble: it leaks the bucket
              // capability into screenshots and copies, and the image rendered
              // below says the same thing better.
              content: stripChatImageNote(unescapeWithMathProtection(decodeHtmlEntities(content))),
              images: attachedImages.length > 0 ? attachedImages : undefined,
              files: msg.files,
              timestamp: msg.timestamp,
              // Real author (users.id). Absent = unknown author; the renderer
              // must not attribute the message to the viewing user.
              userId: msg.userId,
              // ADR-173 P6: a live colleague prompt (user_turn) names its author.
              authorName: msg.authorName,
              sharedImageCount: msg.sharedImageCount,
              ...sharedMetadata,
            });
          }
        } else {
          let text = decodeHtmlEntities(content);
          text = unescapeWithMathProtection(text);
          text = formatUsageLimitText(text);
          converted.push({
            id: msg.id,
            type: 'assistant',
            content: text,
            timestamp: msg.timestamp,
            ...sharedMetadata,
          });
        }
        break;
      }

      case 'tool_use': {
        // Live sub-agent child tool (carries parentToolUseId): already folded
        // into its container's childTools in the pre-pass. Do NOT also emit it as
        // a flat top-level row, or it renders orphaned and double-counts (B-63).
        if (msg.parentToolUseId) {
          break;
        }

        const tr = msg.toolResult || (msg.toolId ? toolResultMap.get(msg.toolId) : null);
        const resultRow = msg.toolId ? toolResultMap.get(msg.toolId) : undefined;
        // Sub-agent container: the coordinator delegating a run (ADR-199). The
        // neutral `subagent` field decides; LEGACY_CONTAINER_TOOLS only keeps
        // not-yet-migrated adapters rendering as containers (see its comment).
        const isSubagentContainer = Boolean(msg.subagent)
          || LEGACY_CONTAINER_TOOLS.has(msg.toolName || '');

        // Build child tools from subagentTools (history aggregate) and merge the
        // live children folded in the pre-pass (B-63). Dedup by toolId — the same
        // tool can appear in both once a run finishes and its children are also
        // aggregated onto the container — keeping the history copy as canonical.
        const childTools: SubagentChildTool[] = [];
        const seenChildIds = new Set<string>();
        if (isSubagentContainer && msg.subagentTools && Array.isArray(msg.subagentTools)) {
          for (const tool of msg.subagentTools as any[]) {
            childTools.push({
              toolId: tool.toolId,
              toolName: tool.toolName,
              toolInput: tool.toolInput,
              toolResult: tool.toolResult
                ? { ...tool.toolResult, ...toChatToolResult(
                  tool.toolResult.content, tool.toolResult.isError, tool.toolResult.toolUseResult,
                ) }
                : null,
              timestamp: new Date(tool.timestamp || Date.now()),
              ...(tool.plan ? { plan: tool.plan } : {}),
            });
            if (tool.toolId) seenChildIds.add(tool.toolId);
          }
        }
        if (isSubagentContainer && msg.toolId) {
          const liveChildren = liveChildMap.get(msg.toolId);
          if (liveChildren) {
            for (const child of liveChildren) {
              if (child.toolId && seenChildIds.has(child.toolId)) continue;
              childTools.push(child);
              if (child.toolId) seenChildIds.add(child.toolId);
            }
          }
        }

        const declaredProgress = msg.toolId ? declaredProgressMap.get(msg.toolId) : undefined;
        const toolResult = tr ? toChatToolResult(tr.content, tr.isError, (tr as any).toolUseResult) : null;

        const settlement = msg.toolId ? settlements.get(msg.toolId) : undefined;
        const settled = isTerminalSubagentState(settlement?.state);
        // A background launch ack is not completion (B-63/T-143); its later
        // settlement row is (ADR-199 P1c).
        const resolvedByResult = Boolean(toolResult) && !isAsyncLaunchAck(toolResult?.toolUseResult);
        // Only a real result resolves the call; a settlement merges in after, so an
        // inferred end is never mistaken for a measured completion (P0).
        const subagent = effectiveSubagent(
          msg.subagent, resultRow?.subagent, resolvedByResult, Boolean(toolResult?.isError), settlement,
        );
        // History carries the server's inferred end on the launch-ack row itself,
        // with no separate settlement row (C1).
        const isComplete = resolvedByResult || settled || isTerminalSubagentState(subagent?.state);
        const plan = rowPlan(msg, resultRow);

        converted.push({
          id: msg.id,
          type: 'assistant',
          content: '',
          timestamp: msg.timestamp,
          isToolUse: true,
          toolName: msg.toolName,
          // B-1665: a deferred input (light history) stays empty — not '""', which
          // was truthy and rendered fake defaults ("Agent: Running task", "$ ").
          toolInput: msg.toolInput == null
            ? ''
            : typeof msg.toolInput === 'string' ? msg.toolInput : JSON.stringify(msg.toolInput, null, 2),
          toolId: msg.toolId,
          toolResult,
          isSubagentContainer,
          ...(plan ? { plan } : {}),
          ...(subagent ? { subagent } : {}),
          subagentState: isSubagentContainer
            ? {
                childTools,
                currentToolIndex: childTools.length > 0 ? childTools.length - 1 : -1,
                // A background-launch acknowledgment is not real completion
                // (B-63/T-143) — keep the container "running" so the live
                // agent-working signal survives for the rest of the turn.
                isComplete,
                ...(declaredProgress ? { progress: declaredProgress } : {}),
              }
            : undefined,
          ...sharedMetadata,
        });
        break;
      }

      case 'thinking':
        if (msg.content?.trim()) {
          converted.push({
            id: msg.id,
            type: 'assistant',
            content: unescapeWithMathProtection(msg.content),
            timestamp: msg.timestamp,
            isThinking: true,
            ...sharedMetadata,
          });
        }
        break;

      case 'error':
        converted.push({
          id: msg.id,
          type: 'error',
          content: '',
          serverError: { code: msg.code, error: msg.error, ...(msg.reason ? { reason: msg.reason } : {}) },
          timestamp: msg.timestamp,
          // Carry the stale-resume signal so the renderer can offer an explicit
          // "start new session" action instead of a plain error bubble.
          errorCode: readServerErrorCode(msg),
          staleSessionId: msg.staleSessionId,
          failedCommand: msg.command,
          ...sharedMetadata,
        });
        break;

      // T-2095: what this turn changed — one chip row under the reply.
      case 'turn_checkpoint': {
        const checkpoint = turnCheckpointOf(msg);
        if (checkpoint) {
          converted.push({
            id: msg.id,
            type: 'assistant',
            content: '',
            timestamp: msg.timestamp,
            sessionId: msg.sessionId,
            turnCheckpoint: checkpoint,
          });
        }
        break;
      }

      // B-1624: a neutral notice (e.g. a Codex user stop) — a muted line, not
      // an error bubble.
      case 'notice':
        if (msg.content) {
          // T-2113: a newer sign-in warning replaces the earlier one (one per result).
          if (msg.noticeCode === 'credential_expiring') {
            const earlier = converted.findIndex(row => row.noticeCode === 'credential_expiring');
            if (earlier !== -1) converted.splice(earlier, 1);
          }
          // An owner-only detail folds into its shared line (viewers and replay never get it).
          const shared = msg.noticeDetailOf ? converted.find(row => row.id === msg.noticeDetailOf) : undefined;
          if (shared) {
            shared.noticeDetail = msg.content;
            shared.noticeDetailAudience = msg.audienceUserId;
            break;
          }
          converted.push({
            id: msg.id,
            type: 'assistant',
            content: msg.content,
            timestamp: msg.timestamp,
            isNotice: true,
            ...(msg.noticeCode ? { noticeCode: msg.noticeCode } : {}),
            ...(msg.noticeReason ? { noticeReason: msg.noticeReason } : {}),
            ...(msg.noticeLevel ? { noticeLevel: msg.noticeLevel } : {}),
            ...(typeof msg.spendLimitUsd === 'number' ? { spendLimitUsd: msg.spendLimitUsd } : {}),
            ...(Array.isArray(msg.lostWrites) ? { lostWrites: msg.lostWrites } : {}),
            ...(msg.credentialExpiresAt ? { credentialExpiresAt: msg.credentialExpiresAt } : {}),
            ...(msg.audienceUserId !== undefined ? { audienceUserId: msg.audienceUserId } : {}),
            ...(msg.noticeDetailOf ? { noticeDetailOf: msg.noticeDetailOf } : {}),
            ...sharedMetadata,
          });
        }
        break;

      case 'interactive_prompt':
        converted.push({
          id: msg.id,
          type: 'assistant',
          content: msg.content || '',
          timestamp: msg.timestamp,
          isInteractivePrompt: true,
          ...sharedMetadata,
        });
        break;

      case 'task_notification':
        converted.push({
          id: msg.id,
          type: 'assistant',
          content: msg.summary || 'Background task update',
          timestamp: msg.timestamp,
          isTaskNotification: true,
          taskStatus: msg.status || 'completed',
          wfId: msg.wfId,
          ...sharedMetadata,
        });
        break;

      // Synthetic reconcile row injected from a REST/WS reconcile result (B-94).
      // The row carries isTaskNotification:true so it flows through the existing
      // card path in MessageComponent with no further changes needed there.
      //
      // C5: the backend distinguishes two terminal outcomes via `taskStatus`:
      //   'completed' — every agent in the workflow finished.
      //   'settled'   — the workflow quiesced but some agents never completed.
      // Reflect that in both the headline copy and the card's taskStatus (do NOT
      // hardcode 'completed'); fall back to 'completed' for legacy rows that omit
      // it. The (done/total) counts are appended when present.
      case 'task_reconcile': {
        const reconcileStatus =
          (msg as NormalizedMessage & { taskStatus?: string }).taskStatus === 'settled'
            ? 'settled'
            : 'completed';
        const hasCounts = msg.agentsDone != null && msg.agentsTotal != null;
        const reconcileContent =
          reconcileStatus === 'settled'
            ? (hasCounts
                ? `هدأ في الخلفية (${msg.agentsDone}/${msg.agentsTotal} — بعض الوكلاء لم يُكملوا)`
                : (msg.summary || 'هدأ في الخلفية — بعض الوكلاء لم يُكملوا'))
            : (hasCounts
                ? `اكتمل في الخلفية (${msg.agentsDone}/${msg.agentsTotal})`
                : (msg.summary || 'اكتمل في الخلفية'));
        converted.push({
          id: msg.id,
          type: 'assistant',
          content: reconcileContent,
          timestamp: msg.timestamp,
          isTaskNotification: true,
          taskStatus: reconcileStatus,
          wfId: msg.wfId,
          isReconcile: true,
          ...sharedMetadata,
        });
        break;
      }

      case 'stream_delta':
        if (msg.content) {
          converted.push({
            id: msg.id,
            type: 'assistant',
            content: msg.content,
            timestamp: msg.timestamp,
            isStreaming: true,
            ...sharedMetadata,
          });
        }
        break;

      // A text-less `status` row may carry a turn-end plan snapshot or a
      // subagent with no delegating call in the transcript (ADR-199). It is
      // never rendered: its data rides a reply row (see attachTurnProgress).
      case 'status': {
        const held = heldTurnProgress(msg, toolUseIds, converted.length);
        if (held) turnProgress.push(held);
        break;
      }

      // stream_end, complete, permission_*, session_created
      // are control events — not rendered as messages
      case 'stream_end':
      case 'complete':
      case 'permission_request':
      case 'permission_cancelled':
      case 'session_created':
        // Skip — these are handled by useChatRealtimeHandlers
        break;

      // tool_result is handled via attachment to tool_use above
      case 'tool_result': {
        if (msg.toolId && toolUseIds.has(msg.toolId)) {
          break;
        }

        const content = formatToolResultContent(msg.content || '');
        if (!content.trim()) {
          break;
        }

        // Orphaned result: its tool_use fell outside the loaded window (page
        // cut, realtime cap, or mid-run reattach). Render it as a collapsed
        // generic tool block — never as plain assistant prose, which dumps
        // raw line-numbered file content into the transcript.
        converted.push({
          id: msg.id,
          type: 'assistant',
          content: '',
          timestamp: msg.timestamp,
          isToolUse: true,
          toolName: 'ToolResult',
          toolInput: '',
          toolId: msg.toolId,
          ...(isAsyncLaunchAckResult({ content, toolUseResult: (msg as { toolUseResult?: unknown }).toolUseResult })
            ? { backgroundAgentAck: true }
            : {}),
          toolResult: toChatToolResult(content, msg.isError, (msg as any).toolUseResult),
          ...(msg.plan ? { plan: msg.plan } : {}),
          ...(msg.subagent ? { subagent: msg.subagent } : {}),
          ...sharedMetadata,
        });
        break;
      }

      default:
        break;
    }
  }

  attachTurnProgress(converted, turnProgress);
  const timed = attachTurnDurations(converted);

  // ── Reconcile pass (B-94 / C3) ─────────────────────────────────────────────
  // A task_reconcile card replaces the stopped notification for the same
  // workflow (isTaskNotification + same wfId + taskStatus:'stopped'); the
  // reconcile card lands at the stopped card's position and the standalone
  // reconcile row is removed. If a workflow has a reconcile card but no stopped
  // card, the reconcile card stays where it is (timestamp order is already
  // correct because computeMerged sorts the source rows chronologically).
  //
  // The previous implementation collected (recIdx, stoppedIdx) pairs and spliced
  // them out back-to-front, but each pair was computed against the ORIGINAL
  // indices: once one splice shifted the array, the remaining stale indices
  // corrupted the order of two interleaved workflows (architect-verified failing
  // case [recA, stopB, recB, stopA]). This is a single O(n) rebuild instead:
  //   1. Map<wfId, reconcileCard> keeping the LAST reconcile per wfId (dedup).
  //   2. The subset of those wfIds that actually have a stopped card.
  //   3. One left-to-right pass over `converted`:
  //        - a stopped card whose wfId is in that subset → emit the (last)
  //          reconcile card in its place, once, and drop the stopped card;
  //        - any reconcile card whose wfId is in that subset → drop (it has been
  //          / will be emitted at the stopped slot);
  //        - a superseded duplicate reconcile (same wfId, no stopped card) → drop
  //          so only the last survives;
  //        - everything else → keep verbatim.
  // Handles: interleaved workflows, two reconcile cards for one wfId (collapse to
  // one), and a reconcile with no stopped card (stays appended).
  const reconcileByWf = new Map<string, ChatMessage>();
  for (const m of timed) {
    if (m.isReconcile && m.wfId) reconcileByWf.set(m.wfId, m);
  }
  if (reconcileByWf.size === 0) return timed;

  const stoppedWfIds = new Set<string>();
  for (const m of timed) {
    if (
      m.isTaskNotification
      && !m.isReconcile
      && m.wfId
      && m.taskStatus === 'stopped'
      && reconcileByWf.has(m.wfId)
    ) {
      stoppedWfIds.add(m.wfId);
    }
  }

  const rebuilt: ChatMessage[] = [];
  const placed = new Set<string>();
  for (const m of timed) {
    if (
      m.isTaskNotification
      && !m.isReconcile
      && m.wfId
      && m.taskStatus === 'stopped'
      && stoppedWfIds.has(m.wfId)
    ) {
      // Stopped card with a reconcile: emit the canonical reconcile card here once.
      if (!placed.has(m.wfId)) {
        rebuilt.push(reconcileByWf.get(m.wfId)!);
        placed.add(m.wfId);
      }
      continue;
    }
    if (m.isReconcile && m.wfId) {
      // Reconcile card that belongs at a stopped slot → drop its standalone copy.
      if (stoppedWfIds.has(m.wfId)) continue;
      // Superseded duplicate reconcile (no stopped card) → keep only the last.
      if (reconcileByWf.get(m.wfId) !== m) continue;
    }
    rebuilt.push(m);
  }

  return rebuilt;
}
