import type { ReactNode } from 'react';

import type { DeclaredProgress } from '../hooks/declaredProgress';
import type { Project, ProjectSession, LLMProvider } from '../../../types/app';
import type { NormalizedMessage } from '../../../stores/useSessionStore';
import type { SessionExcerptCardRef } from '../../../../shared/session-excerpt.contract';
import type { SteerFileRef } from '../../../../shared/session-steer.contract';

/** ADR-199 provider-neutral plan snapshot, as the server emits it. */
export type ProgressPlan = NonNullable<NormalizedMessage['plan']>;
/** ADR-199 provider-neutral subagent lifecycle record, as the server emits it. */
export type ProgressSubagent = NonNullable<NormalizedMessage['subagent']>;

export type Provider = LLMProvider;

export type PermissionMode = 'default' | 'acceptEdits' | 'auto' | 'bypassPermissions' | 'plan';

export interface ChatImage {
  data: string;
  name: string;
}

export interface ChatFile {
  name: string;
  path: string;
  relPath?: string;
  size?: number;
  mimeType?: string;
}

export interface ToolResult {
  content?: unknown;
  isError?: boolean;
  /** B-1857: non-zero exit that printed output; rendered with a muted badge, not as an error. */
  exitCode?: number;
  timestamp?: string | number | Date;
  toolUseResult?: unknown;
  [key: string]: unknown;
}

export interface SubagentChildTool {
  toolId: string;
  toolName: string;
  toolInput: unknown;
  toolResult?: ToolResult | null;
  timestamp: Date;
  /** ADR-199: plan snapshot carried by this child call or its result. */
  plan?: ProgressPlan;
}

/** T-2095: the live per-turn checkpoint outcome a chip renders under a reply. */
export interface TurnCheckpointEvent {
  turnSeq: number | null;
  /** `running` is client-side only; the server emits captured/failed/skipped. */
  status: 'captured' | 'failed' | 'skipped' | 'running';
  reason?: string;
  counts: { added: number; modified: number; deleted: number };
  withheldCount: number;
}

export interface ChatMessage {
  /** Untranslated server classification; rendered only through the safe formatter. */
  serverError?: { code?: unknown; error?: unknown; reason?: unknown };
  type: string;
  /**
   * The immutable UUID of this row in the provider transcript. Unlike a UI
   * message key, this is safe to send back to the server to pin a fork.
   */
  transcriptMessageId?: string;
  content?: string;
  displayText?: string;
  /**
   * Authenticated author (users.id) of a user message — same id as the
   * participants API. Absent = author unknown; renderers must fall back to a
   * neutral avatar, never the viewing user's.
   */
  userId?: number;
  /** ADR-173 P6: live author name of a colleague's prompt (see NormalizedMessage.authorName). */
  authorName?: string;
  /** ADR-173 P6: images a colleague's live prompt carried (count only). */
  sharedImageCount?: number;
  /**
   * Coordinator attribution for an `assistant` message (server commit 9c61b60):
   * the users.id of the participant who launched the run that produced this
   * reply — same id space as the participants API. Stamped live and on
   * reloaded history. `null`/absent = unknown coordinator (legacy rows); the
   * renderer falls back to the session owner. User messages never carry it
   * (they use `userId`).
   */
  coordinatorId?: number | null;
  /**
   * Machine origin discriminator for a `type:'user'` message (server commit
   * 91b8b39). Absent = genuine human input (userId present).
   * Present = programmatic / machine-authored row with no userId:
   *   'coordinator' — coordinator prompting a sub-agent (Task/Agent tool).
   *   'peer'        — inter-agent peer message.
   *   'channel'     — broadcast channel injection.
   *   'task-notification' — automated task status update.
   * Rule: type:'user' + originKind present ⇒ machine-authored; absent ⇒ human.
   */
  originKind?: 'coordinator' | 'peer' | 'channel' | 'task-notification' | string;
  /**
   * T-1903 (ADR-190): true only on a VERIFIED mid-turn steer injection — a
   * `type:'user'` row stamped by the server (history replay or live
   * steer-queued/steer-delivered), never derived from text. `userId` is the
   * STEERING member (not the turn starter); the renderer shows a distinct
   * "Steer from <name>" bubble (SteerBubble) instead of the normal blue one.
   */
  injected?: boolean;
  /** Present alongside `injected`: 'queued' until the starter's run consumes it. */
  deliveryStatus?: 'queued' | 'delivered' | 'unconfirmed' | 'rejected';
  /** The steering member's own clientMsgId — correlates with session-steer-result. */
  steerClientMsgId?: string;
  /**
   * T-1904 e2e — the sender's display name carried DIRECTLY on a live
   * `steer-queued`-sourced row (ChatInterface's synthetic insertion), so the
   * bubble shows the right name/avatar-initial immediately instead of a "?"
   * while waiting on the participants roster fetch to resolve `userId`. A
   * reloaded/history row has no need for this (the roster is loaded by then)
   * and omits it; renderers must prefer it over the roster lookup when present.
   */
  steerSenderDisplayName?: string;
  /** Inbox names and sizes of the non-image files a steer carried (never paths). */
  steerFiles?: SteerFileRef[];
  /**
   * ADR-219 S1: server provenance marker on a `type:'user'` row the CLI framed
   * as non-user input (a cross-session delivery). Never rendered as the user.
   */
  isSynthetic?: boolean;
  /**
   * ADR-219 S1: the peer message id of the delivery turn that produced this
   * live row (from the server's `peer:<id>:<n>` clientMsgId). Display only, and
   * only shown when the peer store holds that id addressed to this session.
   */
  peerDeliveryId?: string;
  /**
   * The model that produced this assistant message, verbatim from the provider
   * (B-352). Present on assistant rows whenever any harness names the model,
   * live and on history alike; absent on user rows and on providers that expose
   * no per-turn model. Absent means "unknown", never "the session's
   * model": one conversation can hold turns from several models.
   */
  model?: string;
  /** Coordination level sealed to this user turn at send time. */
  coordinationLevel?: 'direct' | 'delegate' | 'delegate_review';
  timestamp: string | number | Date;
  /** Persisted server metric attached only to the durable final reply. */
  responseTurnMetric?: {
    /** Canonical duration; the client must not derive it from timestamps. */
    durationMs: number;
    startedAt: string;
    completedAt: string;
  };
  /** Exact user message that started this live run; absent on unlinked history. */
  responseToMessageId?: string;
  /** Duration from first model activity through final assistant completion. */
  turnDurationMs?: number;
  /** Prevents latency matching across session branches. */
  sessionId?: string;
  images?: ChatImage[];
  /** Images deliberately omitted by history safety limits. */
  imagesOmitted?: number;
  /** ADR-249: collapsed cards of the sessions this user message carried. */
  excerptRefs?: SessionExcerptCardRef[];
  deferredPayload?: { schema?: number; revision?: string; fields: string[] };
  files?: ChatFile[];
  reasoning?: string;
  isThinking?: boolean;
  isStreaming?: boolean;
  isInteractivePrompt?: boolean;
  isToolUse?: boolean;
  toolName?: string;
  toolInput?: unknown;
  toolResult?: ToolResult | null;
  toolId?: string;
  toolCallId?: string;
  commandName?: string;
  commandMessage?: string;
  commandArgs?: string;
  isLocalCommand?: boolean;
  isLocalCommandStdout?: boolean;
  isCompactSummary?: boolean;
  /** A skill body Claude injected after a Skill tool call; rendered as a compact expandable line. */
  isSkillLoad?: boolean;
  skillName?: string;
  /**
   * T-1862: stamped on the locally-added "Context compaction started." row
   * (runPassthroughCompaction / the `compact` command-output case). Marks a
   * fresh progress scope for useRunProgress and the ClaudeStatus elapsed
   * anchor, even though it is an `assistant` row, not a genuine human
   * `type:'user'` prompt — /compact starts a new run without one, so without
   * this marker both scans fall through to the PREVIOUS turn's last user
   * message and show its stale subagent/elapsed instead of the compaction's.
   */
  isCompactionBoundary?: boolean;
  isSubagentContainer?: boolean;
  /** ADR-199: plan snapshot of this tool call or its result, or a turn-end snapshot carried here. */
  plan?: ProgressPlan;
  /**
   * ADR-199: latest lifecycle of the subagent this row delegates to (the result
   * row's state wins over the call's `started`).
   */
  subagent?: ProgressSubagent;
  /**
   * ADR-199: subagents known only from status rows of this reply (no
   * delegating call in the transcript), carried here so progress counts them.
   */
  turnSubagents?: ProgressSubagent[];
  subagentState?: {
    childTools: SubagentChildTool[];
    currentToolIndex: number;
    isComplete: boolean;
    /** Latest self-reported progress line of the sub-agent (declared, not computed). */
    progress?: DeclaredProgress;
  };
  /**
   * B-1665: an orphaned tool result that only acknowledges a background
   * sub-agent launch; rendered as a one-line chip, not a raw text dump.
   */
  backgroundAgentAck?: boolean;
  /** Provider that produced this row (history and live), when the store knows it. */
  provider?: LLMProvider;
  /** B-1624: a neutral server notice row (`kind: 'notice'`), rendered as a muted line. */
  isNotice?: boolean;
  /** T-2095: a turn checkpoint chip row (`kind: 'turn_checkpoint'`). */
  turnCheckpoint?: TurnCheckpointEvent;
  /** B-1699: a known notice the client renders translated (e.g. `scheduled_wakeup`). */
  noticeCode?: string;
  /** B-1699: why a scheduled wake-up hold closed (`scheduled_wakeup_closed`). */
  noticeReason?: string;
  /** T-2113: notice tone; absent = neutral muted line. */
  noticeLevel?: 'warning' | 'error';
  /** B-2322: the limit in USD a `peer_spend_limit` notice speaks of. */
  spendLimitUsd?: number;
  /** T-2113: what a `session_writes_lost` notice says was not saved. */
  lostWrites?: string[];
  /** T-2113: ISO end of the Claude sign-in on a `credential_expiring` notice. */
  credentialExpiresAt?: string;
  /** T-2113: the only user a notice is meant for (the run owner); absent = everyone. */
  audienceUserId?: number | string;
  /** Owner-only detail row of the shared notice with this id (a hook failure's server text). */
  noticeDetailOf?: string;
  /** Owner-only detail folded into this shared notice, and the one user who may see it. */
  noticeDetail?: string;
  noticeDetailAudience?: number | string;
  /** Server error code of an error row (structured or flat), when the server sent one. */
  errorCode?: string | null;
  /** Conversation the server could not resume; the row offers "start new session". */
  staleSessionId?: string;
  /** B-1969: a client-side failure the user must act on; "Hide errors" never hides it. */
  actionableError?: boolean;
  /** Task notification fields (B-94). */
  isTaskNotification?: boolean;
  taskStatus?: string;
  /**
   * Workflow id extracted from the task-id field of a task notification, or
   * from a task_reconcile synthetic row. Used to match a reconcile card to its
   * paired stopped card so the UI can replace it in-place.
   */
  wfId?: string;
  /** True only on task_reconcile-derived cards; never on original notifications. */
  isReconcile?: boolean;
  [key: string]: unknown;
}

export interface ClaudeSettings {
  allowedTools: string[];
  disallowedTools: string[];
  skipPermissions: boolean;
  projectSortOrder: string;
  lastUpdated?: string;
  [key: string]: unknown;
}

export interface ClaudePermissionSuggestion {
  toolName: string;
  entry: string;
  isAllowed: boolean;
}

export interface PermissionGrantResult {
  success: boolean;
  alreadyAllowed?: boolean;
  updatedSettings?: ClaudeSettings;
}

export interface PendingPermissionRequest {
  /** Issuing harness, when present on a live prompt or restored row. */
  provider?: string;
  requestId: string;
  toolName: string;
  input?: unknown;
  context?: unknown;
  sessionId?: string | null;
  receivedAt?: Date;
  /**
   * ADR-173 P5: a connector (mcp__*) prompt acts under the starter's own
   * identity — only the starter may answer it; other members see it read-only.
   */
  externalIdentity?: boolean;
  /** ADR-173 P5: users.id of the turn's starter, sent with external-identity prompts. */
  starterUserId?: number | null;
}

export interface QuestionOption {
  label: string;
  description?: string;
}

export interface Question {
  question: string;
  header?: string;
  options: QuestionOption[];
  multiSelect?: boolean;
}

export type SessionNavigationOptions = {
  replace?: boolean;
};

export interface ChatInterfaceProps {
  /** Header portal keeps conversation metrics owned by the mounted chat. */
  sessionHeaderTarget?: HTMLElement | null;
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
  ws: WebSocket | null;
  sendMessage: (message: unknown) => { ok: boolean; reason?: string } | void;
  latestMessage: any;
  onFileOpen?: (filePath: string, diffInfo?: any) => void;
  onInputFocusChange?: (focused: boolean) => void;
  onSessionActive?: (sessionId?: string | null) => void;
  onSessionInactive?: (sessionId?: string | null) => void;
  onSessionProcessing?: (sessionId?: string | null) => void;
  onSessionNotProcessing?: (sessionId?: string | null) => void;
  processingSessions?: Set<string>;
  onNavigateToSession?: (targetSessionId: string, options?: SessionNavigationOptions) => void;
  onShowSettings?: () => void;
  autoExpandTools?: boolean;
  showRawParameters?: boolean;
  showThinking?: boolean;
  showToolCalls?: boolean;
  hideErrors?: boolean;
  autoScrollToBottom?: boolean;
  externalMessageUpdate?: number;
  newSessionTrigger?: number;
  /** One line above the model picker of a new chat (ADR-281: opened from a reminder). */
  newChatNotice?: ReactNode;
  /** يُستدعى من تنبيه خمول الجلسة (ساعة بلا رسائل) ليبدأ محادثة جديدة. */
  onNewSession?: () => void;
  /** Immediately mirror a close/reopen into the app's selected-session state. */
  onSelectedSessionClosedChange?: (sessionId: string, closed: boolean) => void;
}
