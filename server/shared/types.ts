import type { IncomingMessage } from 'node:http';

//----------------- HTTP RESPONSE SHAPES ------------
/**
 * Canonical success envelope used by backend APIs that return a structured payload.
 *
 * Use this for route handlers that need a stable `success/data` shape so frontend
 * consumers can parse responses consistently across endpoints.
 */
export type ApiSuccessShape<TData = unknown> = {
  success: true;
  data: TData;
};

/**
 * Generic plain-object record used when parsing loosely typed JSON payloads.
 *
 * Use this only after runtime shape checks, not as a replacement for validated
 * domain models.
 */
export type AnyRecord = Record<string, any>;

// ---------------------------
//----------------- WEBSOCKET TRANSPORT TYPES ------------
/**
 * Minimal websocket client contract used by backend broadcaster services.
 *
 * Any transport object added to `connectedClients` must implement these two
 * members so shared services can safely send JSON strings and check whether the
 * socket is still open before broadcasting.
 */
export type RealtimeClientConnection = {
  readyState: number;
  send(data: string): void;
  close?(code?: number, reason?: string): void;
  // JWT-authenticated identity stamped on the socket at connect time
  // (chat-websocket.service). Lets broadcasters personalize per-user fields
  // (e.g. `isMember` in projects_updated) without re-authenticating. Never
  // sourced from client input; absent/null for unauthenticated sockets.
  userId?: string | number | null;
};

/**
 * Authenticated user payload attached to websocket upgrade requests.
 *
 * Platform and OSS auth flows currently use either `id` or `userId`; both are
 * represented here so websocket handlers can resolve a stable writer user id.
 */
export type AuthenticatedWebSocketUser = {
  id?: string | number;
  userId?: string | number;
  username?: string;
  authenticationKind?: 'session' | 'device_session' | 'platform_unverified';
  authorizationGeneration?: number;
  deviceSessionId?: string;
  slotId?: string;
  deviceGeneration?: number;
  [key: string]: unknown;
};

/**
 * HTTP upgrade request shape after websocket authentication succeeds.
 *
 * `verifyClient` populates `request.user` with the authenticated payload, and
 * downstream websocket handlers rely on this extended request type.
 */
export type AuthenticatedWebSocketRequest = IncomingMessage & {
  user?: AuthenticatedWebSocketUser;
};

// ---------------------------
//----------------- PROVIDER MESSAGE MODEL ------------
/** How one provider catalog read is made. */
export type ProviderCatalogReadOptions = {
  /**
   * The member asked for this read (B-2133): make one real attempt even while their breaker is
   * open. Its outcome counts as usual, so a failure leaves the breaker open for ordinary reads.
   */
  explicitRefresh?: boolean;
};

/**
 * Providers supported by the unified server runtime.
 *
 * Use this as the source of truth whenever a function or payload needs to identify
 * a specific LLM integration.
 */
export type LLMProvider =
  | 'claude'
  | 'codex'
  | 'cursor'
  | 'antigravity'
  | 'opencode'
  | 'kimi'
  | 'deepseek'
  | 'glm'
  // History-only (T-1953): the body is deleted; recorded conversations stay readable.
  | 'hermes'
  | 'qwen'
  | 'sakana'
  // T-2086/ADR-224: the DeepSeek Harness body (ACP runtime, Nassaj-owned transcript).
  | 'dsh';

/**
 * One selectable model row (matches the documentation `public/modelConstants.js` option shape).
 */
export type ProviderModelOption = {
  value: string;
  label: string;
  description?: string;
};

/**
 * Provider model catalog returned by `GET /api/providers/:provider/models`.
 */
export type ProviderModelsDefinition = {
  OPTIONS: ProviderModelOption[];
  DEFAULT: string;
  /**
   * Marks this catalog as a degraded/fallback result rather than a live fetch
   * from the provider (e.g. the provider's network/auth was unavailable and a
   * built-in fallback was served).
   *
   * Provider adapters that can fail gracefully set this so the provider-models
   * cache layer stores the result under a short TTL and re-attempts the live
   * fetch soon, instead of pinning a stale fallback for the normal long TTL.
   * Adapters that always return a live/authoritative catalog leave it unset.
   */
  degraded?: boolean;
};

/**
 * Cache metadata returned alongside one provider model catalog.
 *
 * `updatedAt` is when the current cached snapshot was last refreshed from the
 * provider itself. `expiresAt` is the backend cache expiry timestamp, and
 * `source` tells callers whether the current response came from in-memory cache,
 * persisted disk cache, or a fresh provider fetch.
 */
export type ProviderModelsCacheInfo = {
  updatedAt: string;
  expiresAt: string;
  source: 'memory' | 'disk' | 'fresh';
};

/**
 * Full provider model lookup result returned by the backend service layer.
 *
 * Use this shape when a caller needs both the selectable model catalog and the
 * cache metadata that explains how current the catalog is.
 *
 * `revalidating` is set to `true` only on the stale-while-revalidate path: an
 * expired entry was served instantly while a fresh fetch runs in the background.
 * Every other path (fresh live fetch, still-valid cache hit, or `bypassCache`)
 * leaves it unset. It mirrors the optional `degraded` flag on the catalog itself
 * so callers can tell "this list may change momentarily" apart from a final one.
 */
export type ProviderModelsResult = {
  models: ProviderModelsDefinition;
  cache: ProviderModelsCacheInfo;
  revalidating?: boolean;
};

// ---------------------------
//----------------- PROVIDER ACTIVE MODEL TYPES ------------
/**
 * Provider-neutral result for the model that is actively driving a session or
 * provider runtime at the time of lookup.
 *
 * `model` must always be populated. Provider adapters should use the
 * provider-specific lookup method requested by the caller, and only fall back
 * to the provider catalog `DEFAULT` value when the active model cannot be read.
 */
export type ProviderCurrentActiveModel = {
  model: string;
};

/**
 * Input payload used when one session needs to use a different model on its
 * next resumed turn.
 *
 * This is a backend-owned session override, not a claim that the provider has
 * already switched the currently running session in-place. Provider adapters
 * persist this request so the next CLI/SDK resume can inject the chosen model
 * using the provider-specific mechanism supported by that runtime.
 */
export type ProviderChangeActiveModelInput = {
  sessionId: string;
  model: string;
};

/**
 * Provider-neutral session model-change state.
 *
 * `supported` indicates whether the provider adapter supports the app's
 * session-scoped resume override flow. `changed` is the persisted boolean the
 * resume layer checks before forcing a model on the next resumed turn. When
 * `changed` is `false`, `model` is `null` and the runtime should use the
 * normal request/default model selection path.
 */
export type ProviderSessionActiveModelChange = {
  provider: LLMProvider;
  sessionId: string;
  supported: boolean;
  changed: boolean;
  model: string | null;
};

/**
 * Message/event variants emitted by provider adapters and normalized transports.
 *
 * Keep this union in sync with event kinds produced by provider session adapters.
 */
export type MessageKind =
  | 'text'
  | 'tool_use'
  | 'tool_result'
  | 'thinking'
  | 'stream_delta'
  | 'stream_end'
  | 'error'
  /**
   * B-1624: a neutral live-only line (no error colour, no sound, never touches
   * the spinner or the outbox). Like the `error` frame it replaced, it is not
   * persisted in the provider transcript and is dropped on history resync.
   * Unlike `status`, its text does not re-arm loading, so it may arrive after
   * the turn's `complete`.
   */
  | 'notice'
  | 'complete'
  | 'status'
  | 'permission_request'
  | 'permission_cancelled'
  /**
   * ADR-173 P6: a shared writer's prompt as a live frame, so the creator and every
   * other viewer of the session see it as it is sent (none existed before: viewers
   * saw the reply stream only). Masked (ADR-210) and buffered for replay like any
   * chat row; `authorUserId`/`authorName`/`clientMsgId` let the sender's own UI drop
   * its echo. Live-only: the transcript row stays the source of history.
   */
  | 'user_turn'
  | 'session_created'
  | 'interactive_prompt'
  | 'task_notification'
  /**
   * Derived background-workflow completion correction (ADR-048). Synthesized by
   * the workflow-reconcile service — NOT persisted to any transcript — when a
   * session's background `run.stopped` notification was emitted before the
   * orphaned workflow actually finished writing its `result` rows on disk.
   * Carries `isTaskNotification:true`/`taskStatus:'completed'` so it rides the
   * existing task-notification card path on the frontend.
   */
  | 'task_reconcile'
  /**
   * Optional read-only WebSocket fan-out variant of `task_reconcile` (ADR-048,
   * mirrors ADR-041 replay) telling live viewers a previously-stopped workflow
   * has been reconciled as complete. Idempotent; absence of this event never
   * changes correctness because the REST `task_reconcile` row is authoritative.
   */
  | 'workflow_reconciled'
  /**
   * Live signal (B-1401): a Workflow call a `complete` listed in
   * `pendingWorkflowIds` has ended. Carries `toolUseId` and `reason`
   * ('notified' | 'failed' | 'process_exited'); sent once per call.
   */
  | 'workflow_settled'
  /**
   * T-2095: live-only result of the turn's workspace checkpoint, sent after the
   * provider call returns (it may follow `complete`). Carries `turnSeq`,
   * `status` ('captured' | 'skipped' | 'failed'), an optional `reason`,
   * `counts` {added, modified, deleted} and `withheldCount`. Not persisted.
   */
  | 'turn_checkpoint';

/**
 * Provider-neutral message envelope used in REST responses and realtime channels.
 *
 * Every provider-specific message must be converted into this shape before being
 * emitted outside provider-specific modules.
 */
/** ADR-249: one attached session excerpt, as stored on the ingress row (no content). */
export type SessionExcerptRef = {
  sourceSessionId: string;
  title: string;
  turns: number;
  omitted: number;
};

export type NormalizedMessage = {
  id: string;
  sessionId: string;
  timestamp: string;
  provider: LLMProvider;
  kind: MessageKind;
  /**
   * Ephemeral browser turn identity echoed on live events by a runner that can
   * attest which submitted prompt owns the run. It is never inferred from
   * transcript order. Canonical history may expose it only after authenticated
   * requester-scoped receipt filtering; shared history caches must not contain it.
   */
  clientMsgId?: string;
  /**
   * Render-only pairing of a canonical user text row with the requester's
   * optimistic bubble (B-1078). Set from an exact requester-scoped receipt
   * identity match regardless of turn lifecycle or verdict; never proof that
   * the outbox may delete (that stays `clientMsgId`). Absent from shared caches.
   */
  displayClientMsgId?: string;
  /** Exact optimistic user row answered by this live run. */
  responseToMessageId?: string;
  /** Immutable server-recorded coordination policy for the user turn. */
  coordinationLevel?: 'direct' | 'delegate' | 'delegate_review';
  /**
   * ADR-249: sessions whose excerpt was attached before this user turn. Set only
   * on a row matched to its ingress record; `content` is then the typed text.
   */
  excerptRefs?: SessionExcerptRef[];
  /** Server verdict: whether transport retry may safely reuse clientMsgId. */
  sameClientMsgIdRetryable?: boolean;
  /** Durable server-attested metric; absent until persistence succeeds. */
  responseTurnMetric?: {
    durationMs: number;
    startedAt: string;
    completedAt: string;
  };
  /** Durable total for the whole conversation, emitted on terminal live frames.
   * Null when the conversation has no measurement at all — "unknown", not zero. */
  responseTurnDurationTotalMs?: number | null;
  /**
   * Provider-attested final-answer marker retained only while loading history.
   *
   * Codex sets it from the rollout `phase`. It is descriptive only: the timing
   * sidecar joins on the durable message id and never consults this flag, so
   * nothing may start depending on it for repair without wiring it first
   * (B-822 — the previous comment claimed a repair path that did not exist).
   */
  isFinalAnswer?: boolean;
  role?: 'user' | 'assistant';
  content?: string;
  /**
   * Authenticated sender of this message (users.id) — multi-user sessions.
   *
   * Present only on kind:'text' role:'user' messages whose author is known:
   * stamped from the JWT-authenticated socket on the live run path, and from
   * the message_authors sidecar table on history loads. Absent for messages
   * recorded before author tracking existed and for provider-internal user
   * rows — clients must treat a missing value as "author unknown" and fall
   * back (never assume the viewing user authored it).
   */
  userId?: number;
  /**
   * T-1903: a person's mid-turn message, proven by the queue or transcript.
   * B-2321: the sender's private history also shows unmatched failed queue
   * entries. Only deliveryStatus=delivered confirms delivery.
   */
  injected?: boolean;
  /** T-1903: delivery of an injected message ('delivered' once proven from the transcript). */
  deliveryStatus?: 'queued' | 'delivered' | 'unconfirmed' | 'rejected';
  /** T-1903: the sender's clientMsgId of an injected message (pairs the live bubble). */
  steerClientMsgId?: string;
  /**
   * B-1991: ISO send time of a verified injection (when the server accepted it).
   * The row's `timestamp` stays the transcript pickup time; the client shows this.
   */
  queuedAt?: string;
  /** Inbox names and sizes of the non-image files an injected message carried (never paths). */
  steerFiles?: Array<{ name: string; size: number }>;
  /**
   * Provenance of a kind:'text' role:'user' message that was NOT typed by a
   * human (mirrors SDKMessageOrigin.kind from the Claude Agent SDK):
   * - 'coordinator'       — coordinator → subagent prompt (Task/Agent tool)
   * - 'peer'              — message routed from a peer session
   * - 'channel'           — message injected from a channel
   * - 'task-notification' — background-task completion notification
   *
   * Absent = human keyboard input. All messages recorded before this field
   * existed are also absent and MUST keep being treated as human-authored
   * (no regression). When present, the message never carries `userId` and the
   * UI must render it as a machine-routed prompt (e.g. coordinator→agent
   * directive), never as a message the viewing user wrote.
   */
  originKind?: 'coordinator' | 'peer' | 'channel' | 'task-notification' | (string & {});
  /**
   * Coordinator attribution for assistant output in multi-user sessions
   * (B-MU-UX-FIX-ASSISTANT-AUTHOR). The users.id of the participant who spawned
   * the run that produced this assistant message — sourced from the
   * JWT-authenticated socket (ws.userId) on the live run path, and derived from
   * the message_authors sidecar (the author of the preceding user prompt) on
   * history loads.
   *
   * Present only on assistant-authored messages (role:'assistant') whose
   * coordinator is known. Absent (treated as null) for:
   * - user-authored messages (those carry `userId` instead),
   * - provider-internal/status events,
   * - assistant messages recorded before coordinator tracking existed or whose
   *   originating prompt was not attributed.
   * Clients MUST treat a missing/null value as "coordinator unknown" and fall
   * back to the session owner (never assume the viewing user spawned the run).
   */
  coordinatorId?: number | null;
  /**
   * The model identifier that produced this assistant message, verbatim from
   * the provider (B-352). Present on assistant-authored text/thinking rows on
   * both the live path and history loads; absent on user rows, on provider
   * events, and wherever the provider does not name a model.
   *
   * A session is NOT one model: the engine axis (ADR-037/ADR-073) is stamped
   * per turn, so one transcript can hold kimi-k3 turns followed by
   * claude-opus-5 ones. Attribution therefore belongs on the message, exactly
   * like `coordinatorId` — a session-level model field would be a guess.
   */
  model?: string;
  /**
   * Canonical provider transcript UUID for this assistant turn. This is NOT the
   * UI envelope id: only Claude's persisted primary assistant rows populate it,
   * so a client can request a server-validated fork at that exact reply.
   */
  transcriptMessageId?: string;
  /**
   * Optional display-oriented metadata used by providers that need to expose
   * richer transcript artifacts without introducing a brand-new message kind.
   *
   * Current Claude usage:
   * - local slash commands expose parsed command fields
   * - compact summaries are flagged so the UI can treat them differently later
   */
  displayText?: string;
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
   * T-1970 D1: provider-neutral provenance. `isSidechain` marks a row from a
   * subagent thread (not the main conversation); `isSynthetic` marks a row the
   * provider generated itself. Informational for the chat UI; consumers that
   * publish the conversation (share snapshots) must exclude both.
   */
  isSidechain?: boolean;
  isSynthetic?: boolean;
  /**
   * ADR-219 S1: the peer message id whose delivery turn produced this row, set
   * ONLY by the server (the delivery writer, or the history projection from the
   * transcript proof row matched to a delivered relay row). Never client input.
   */
  peerDeliveryId?: string;
  /** Internal: a proof row's ref, mapped to `peerDeliveryId` and stripped before egress. */
  peerProofRef?: string;
  /**
   * ADR-199: provider-neutral plan snapshot (todo list) for the run. Built only
   * through `server/shared/progress-normalize.ts`; item ids are snapshot
   * indexes, so the latest plan inside the current turn wins. `items` is capped
   * at 50; the optional `counts {done,total}` covers the full list after
   * exclusions (ADR-199 Addendum A §12), and the client prefers it when present.
   */
  plan?: import('./progress-normalize.js').ProgressPlan;
  /**
   * ADR-199: provider-neutral subagent lifecycle. `id` is shared by every row of
   * one subagent so the latest `state` wins. Rows emitted by the subagent itself
   * carry `parentToolUseId` and never enter a public share snapshot.
   */
  subagent?: import('./progress-normalize.js').ProgressSubagent;
  /**
   * Background-task notification fields (ADR-048, C5). Present on the derived
   * kind:'task_reconcile' correction row (and any kind:'workflow_reconciled'
   * event): `isTaskNotification` routes it through the frontend's existing
   * task-notification card path, `taskStatus` carries the reconciled state —
   * 'completed' when every started work item produced a result
   * (agentsDone == agentsTotal), or 'settled' when real output landed but a
   * subagent stayed hanging (agentsDone < agentsTotal). `wfId` identifies the
   * workflow so the card can replace/append the matching stopped card, and
   * `agentsDone`/`agentsTotal` show progress (matched resultKeys vs startedKeys).
   * The derived row intentionally has NO output file path — the journal does not
   * record one.
   */
  isTaskNotification?: boolean;
  taskStatus?: 'completed' | 'settled' | (string & {});
  wfId?: string;
  agentsDone?: number;
  agentsTotal?: number;
  images?: unknown;
  /** Number of transcript-embedded images omitted by provider history safety caps. */
  imagesOmitted?: number;
  /**
   * Attachments a user message carried that the history records but does not
   * keep (no recoverable bytes or path), by kind. Read-only links show each as
   * "attachment unavailable" (ADR-205 D9).
   */
  attachmentsUnavailable?: { image?: number; file?: number };
  toolName?: string;
  toolInput?: unknown;
  toolId?: string;
  toolResult?: {
    content?: string;
    isError?: boolean;
    toolUseResult?: unknown;
  };
  isError?: boolean;
  text?: string;
  /**
   * Raw elapsed work time for a transient provider status event.  UI surfaces
   * must format this number through the shared duration formatter rather than
   * parsing `text`, whose wording is provider-specific.
   */
  elapsedMs?: number;
  tokens?: number;
  canInterrupt?: boolean;
  requestId?: string;
  input?: unknown;
  context?: unknown;
  reason?: string;
  newSessionId?: string;
  /** الجلسة الأمّ لحدث `session_created`: معرّفها عند الاستئناف، وnull لمحادثة وُلدت الآن (B-426). */
  parentSessionId?: string | null;
  status?: string;
  summary?: string;
  tokenBudget?: unknown;
  subagentTools?: unknown;
  toolUseResult?: unknown;
  sequence?: number;
  [key: string]: unknown;
};

/**
 * Shared options used to fetch historical provider messages.
 *
 * Consumers should pass provider-specific lookup hints (`projectPath`) only
 * when the selected provider requires them.
 */
export type FetchHistoryOptions = {
  /** B-2321: reconcile the sender's missing rows against the entire native history before paging. */
  recoverSteers?: (messages: NormalizedMessage[]) => NormalizedMessage[];
  /** Explicit owner for bounded native history reads; never shared across requests. */
  historyLease?: import('../modules/providers/services/history-budget.service.js').HistoryReadLease;
  /**
   * ADR-201 A1: transcript pinned by `openSessionTranscript` for an unleased
   * read; owned (closed) by the caller. `null` = refused, read nothing;
   * absent = direct caller, the provider pins the row's recorded path itself.
   */
  transcript?: import('../modules/providers/shared/session-transcript-reader.js').SessionTranscriptHandle | null;
  projectPath?: string;
  limit?: number | null;
  offset?: number;
  /** Provider-owned stable anchor for loading rows before an earlier page. */
  cursor?: string;
  /**
   * ADR-205: 'coalesce-only' joins an identical in-flight read but never stores
   * its result in the shared snapshot cache (guest projection loads).
   */
  snapshotCache?: 'default' | 'coalesce-only';
};

/**
 * Standardized response payload returned from provider history readers.
 *
 * Use this as the contract for APIs that return paginated conversation history.
 */
export type FetchHistoryResult = {
  messages: NormalizedMessage[];
  total: number;
  hasMore: boolean;
  offset: number;
  limit: number | null;
  /** Opaque anchor for the next older page; null when the beginning is loaded. */
  nextCursor?: string | null;
  tokenUsage?: unknown;
  /** Sum of durable completed response durations for the whole conversation.
   * Null when nothing was ever measured; the client renders that as unknown. */
  responseTurnDurationTotalMs?: number | null;
  /**
   * ADR-205: the history could not be read (provider error, missing or refused
   * transcript). The empty `messages` is then not an empty conversation, and
   * the result is never cached.
   */
  readFailed?: true;
  /**
   * ADR-229: why the history is unavailable. `provider_removed` = the
   * conversation belongs to a removed harness and is never read.
   */
  unavailableReason?: 'provider_removed';
  /**
   * Study §3.2 (P0): ids of delegations still unsettled when the transcript
   * recorded an owner interrupt. Server-internal input to the liveness overlay
   * (`applySubagentLiveness`), removed before any response leaves the server.
   */
  subagentOwnerStops?: string[];
};

// ---------------------------
//----------------- PROVIDER SKILL TYPES ------------
/**
 * Scope where a provider skill definition was discovered.
 *
 * Provider skill adapters should use this to describe the origin of each
 * skill markdown file without leaking provider-specific folder names into route
 * contracts. `repo` is used for Codex repository lookup locations, while
 * `project` is used for providers that treat workspace-local skills as project
 * scoped.
 */
export type ProviderSkillScope = 'user' | 'project' | 'plugin' | 'repo' | 'admin' | 'system';

/** Mutable aggregate byte ceiling shared by one provider-skill scan. */
export type ProviderSkillScanBudget = {
  maxBytes: number;
  bytesRead: number;
};

/**
 * Shared input accepted by provider skill listing operations.
 *
 * Routes pass `workspacePath` when a caller wants project/repository skills for
 * a specific folder. Providers should fall back to the backend process cwd when
 * this option is omitted.
 */
export type ProviderSkillListOptions = {
  workspacePath?: string;
  /**
   * Authenticated caller context, injected server-side and never trusted from
   * clients (B-153, mirrors `UpsertProviderMcpServerInput.userId`). Providers
   * whose skill roots live under an isolated config home (codex: CODEX_HOME)
   * resolve them for this user through `resolveProviderEnv`; providers whose
   * skill library is shared by design (claude: `.claude/skills` is symlinked
   * back to the operator tree by provisionUserDirs) ignore it.
   */
  userId?: string | number | null;
  signal?: AbortSignal;
  readBudget?: ProviderSkillScanBudget;
  /** Internal reference reader only. Preserve pinned bytes outside serialized skill records. */
  pinnedContent?: WeakMap<ProviderSkill, string>;
  scanLimits?: {
    deadline: number;
    maxEntries: number;
    maxDepth: number;
    maxBytes: number;
    onIncomplete?: (reason: 'deadline' | 'count' | 'depth' | 'bytes' | 'unreadable') => void;
  };
};

/**
 * One supporting file bundled with an uploaded provider skill.
 *
 * `relativePath` is resolved below the installed skill directory and must never
 * be absolute or contain traversal segments. Text files may use `utf8`; binary
 * scripts and assets should use `base64` so JSON transport does not corrupt
 * their bytes.
 */
export type ProviderSkillCreateFile = {
  relativePath: string;
  content: string;
  encoding: 'utf8' | 'base64';
};

/**
 * One skill markdown payload submitted for provider-managed installation.
 *
 * `content` is the raw markdown body that will be written to `SKILL.md`.
 * `directoryName` lets callers control the target folder name explicitly when
 * they want stable filesystem paths that differ from the markdown front matter
 * `name` field. `fileName` is optional upload metadata used only as a final
 * fallback when no directory name or front matter name is present. `files`
 * carries scripts, references, and other files from a complete skill folder.
 */
export type ProviderSkillCreateEntry = {
  content: string;
  directoryName?: string;
  fileName?: string;
  files?: ProviderSkillCreateFile[];
};

/**
 * Shared input accepted by provider skill creation operations.
 *
 * The service layer batches multiple skill definitions in one request. Each
 * entry can contain only markdown or a complete skill folder.
 */
export type ProviderSkillCreateInput = {
  entries: ProviderSkillCreateEntry[];
  /** Authenticated caller context, injected server-side and never trusted from clients (B-153). */
  userId?: string | number | null;
  /** Refuse an existing target and publish each new directory atomically. */
  createOnly?: boolean;
  /**
   * Server-injected (ADR-203): when set, the write proceeds only if the resolved
   * writable root is exactly this directory; otherwise 409 and nothing written.
   */
  requiredRootDir?: string;
};

/**
 * Shared options accepted by provider skill removal operations.
 *
 * Carries the same server-injected caller context as the list/create inputs so
 * a removal resolves the SAME skill root the matching listing resolved (B-153).
 */
export type ProviderSkillRemoveOptions = {
  userId?: string | number | null;
  /** Same server-injected destination pin as ProviderSkillCreateInput.requiredRootDir. */
  requiredRootDir?: string;
};

/**
 * Normalized skill record returned by provider skill adapters.
 *
 * The `command` value is the exact invocation text the selected provider expects
 * for this skill, or an empty string for inventory-only entries. Claude plugin skills use a namespaced command such as
 * `/plugin-name:skill-name`, while Codex skills use the `$skill-name` form.
 * `sourcePath` points to the skill markdown file that produced the record so
 * callers can distinguish duplicate skill names across scopes.
 */
export type ProviderSkill = {
  provider: LLMProvider;
  name: string;
  description: string;
  command: string;
  scope: ProviderSkillScope;
  sourcePath: string;
  pluginName?: string;
  pluginId?: string;
  /** Native metadata preserved for consumers; does not grant or enforce invocation permission. */
  disableModelInvocation?: boolean;
  /**
   * True when the API will refuse to delete this skill (T-2003): nassaj-shared
   * Codex skills, and operator-shared skills this app did not install. The UI
   * should hide delete for it; the server answers `PROVIDER_SKILL_READ_ONLY`.
   */
  readOnly?: boolean;
  /** Where a read-only skill comes from; absent for ordinary provider-native skills. */
  origin?: ProviderSkillOrigin;
};

/**
 * Provenance of a shared, read-only skill (T-2003).
 *
 * `nassaj-shared`   — nassaj's portable skills materialized into a Codex home
 *                     (ADR-202), owned per `<CODEX_HOME>/skills/.nassaj-sync-state.json`.
 * `operator-shared` — the operator-global library every member reads (Claude
 *                     `~/.claude/skills`).
 *                     A display tag: per-skill `readOnly` decides deletability.
 */
export type ProviderSkillOrigin = 'nassaj-shared' | 'operator-shared';

/**
 * Internal source descriptor consumed by shared provider skill discovery logic.
 *
 * Concrete provider adapters build these records from their native lookup rules.
 * The shared skills provider then scans `rootDir` for child skill markdown files
 * and uses `commandForSkill` or `commandPrefix` to produce the provider-specific
 * invocation command. Set `recursive` only when a provider stores skills under
 * arbitrary nested folders below the source root.
 */
export type ProviderSkillSource = {
  scope: ProviderSkillScope;
  rootDir: string;
  recursive?: boolean;
  commandPrefix?: '/' | '$';
  commandForSkill?: (skillName: string) => string;
  pluginName?: string;
  pluginId?: string;
  /** Every skill from this source is listed read-only and refused by delete (T-2003). */
  readOnly?: boolean;
  origin?: ProviderSkillOrigin;
  /**
   * Optional custom enumerator replacing the default `rootDir` scan. Used when only
   * an explicit allow-list of child folders belongs to the source (nassaj-shared).
   */
  listSkillFiles?: () => Promise<string[]>;
  /**
   * Write guard for the managed write surface (ADR-203 condition 4): called with
   * the normalized folder name before any add/remove touches the disk; throws to
   * refuse. Set on per-user private stores.
   */
  assertWriteTarget?: (directoryName: string) => void;
};

// ---------------------------
//----------------- SHARED ERROR TYPES ------------
/**
 * Optional metadata used when constructing application-level errors.
 *
 * `statusCode` should reflect the HTTP response status, while `code` identifies
 * the stable machine-readable error category.
 */
export type AppErrorOptions = {
  code?: string;
  statusCode?: number;
  details?: unknown;
};

// ---------------------------
//----------------- MCP TYPES ------------
/**
 * Scope where an MCP server definition is stored and resolved.
 *
 * `user` is global for a user account, `local` is provider-local, and `project`
 * is tied to a specific project path.
 */
export type McpScope = 'user' | 'local' | 'project';

/**
 * Transport protocol used by an MCP server definition.
 */
export type McpTransport = 'stdio' | 'http' | 'sse';

/**
 * Normalized MCP server model exposed to frontend and route handlers.
 *
 * Provider adapters should map provider-native config to this structure before
 * returning results.
 */
export type ProviderMcpServer = {
  provider: LLMProvider;
  name: string;
  scope: McpScope;
  transport: McpTransport;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  envVars?: string[];
  bearerTokenEnvVar?: string;
  envHttpHeaders?: Record<string, string>;
};

/**
 * Payload for create/update MCP server operations.
 *
 * Routes and services should accept this type, validate it, and then persist it
 * through provider-specific MCP repositories.
 */
export type UpsertProviderMcpServerInput = {
  name: string;
  scope?: McpScope;
  transport: McpTransport;
  workspacePath?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  envVars?: string[];
  bearerTokenEnvVar?: string;
  envHttpHeaders?: Record<string, string>;
  /** Authenticated caller context, injected server-side and never trusted from clients. */
  userId?: string | number | null;
};

// ---------------------------
//----------------- PROVIDER AUTH TYPES ------------
/**
 * Authentication status result returned by provider health checks.
 *
 * This shape is consumed by settings/status endpoints to report installation and
 * credential state for each provider.
 */
export type ProviderAuthStatus = {
  installed: boolean;
  provider: LLMProvider;
  authenticated: boolean;
  email: string | null;
  method: string | null;
  error?: string;
  /**
   * وضع الاتصال المكتشَف: `'api_key'` مفتاح API مخزَّن، `'subscription_oauth'`
   * توكن OAuth صالح من CLI المزوّد، `'both'` الاثنان معاً. `null` = لا وضع
   * مكتشَف بعد. لا يُستنتج — يُكتشف من القرص أو المخزن.
   */
  authMode?: 'api_key' | 'subscription_oauth' | 'both' | null;
  /**
   * موعدُ انقطاع الربط، أو `null`/غياب إن لم يكن هناك ما يُقال — صمتٌ لا صفر.
   * يُعرض في كل حال لا عند الخطر وحده: حجبُه خارج نافذة التحذير كان يجعل
   * تسجيلَ دخولٍ ناجحاً يبدو بلا أثر، إذ يختفي السطرُ بدل أن يُظهر الموعد الجديد.
   * و`daysLeft` هو ما تُبنى عليه نبرةُ العرض عند العميل.
   *
   * الفرقُ الذي يقوم عليه هذا الحقل (B-586): ملفُّ اعتماد كلود يحمل ميقاتَين لا
   * واحداً. `expiresAt` عمرُ **توكن الوصول** — ثماني ساعاتٍ متدحرجة يجدّدها الـCLI
   * صامتاً، فلا يقرّر شيئاً عن الربط. و`refreshTokenExpiresAt` موعدُ انقطاع توكن
   * التحديث (‏≈ثلاثون يوماً من أول تسجيل دخول)، وعنده يلزم `claude /login` يدوياً.
   * وهو رقمٌ **يُعاد حسابه عند كل تجديد** من متبقٍّ يرسله الخادم (`refresh_token_expires_in`)
   * فيبقى مشيراً إلى الموعد نفسه؛ ولا يُحمَل القديمُ إلا احتياطاً حين يُغفله الخادم.
   * فلا يتمدّد بالاستعمال — وهذا ما يفرّقه عن `expiresAt`. قِيس 2026-08-07 على
   * ثلاثة اعتمادات حيّة: الأول ثابتٌ على 8.0000 ساعة في كلّها، والثاني يتراوح
   * بين 0.67 و24.5 يوماً.
   *
   * وهو إشعارٌ لا بوّابة: انقضاؤه وحده لا يقطع الاتصال ما دام توكنُ الوصول حيّاً
   * — الـCLI نفسه لا يقارنه بالساعة إلا في دالّة عرض التحذير.
   *
   * وهو خاصٌّ بكلود عمداً ولا يُعمَّم: لا مزوّدَ آخر يُصدِّر ميقاتاً لتوكن التحديث
   * (كودكس وأنتيجرافيتي يُخفيانه، وكيمي يُصدِّر توكن وصولٍ عمرُه دقائق) — فأيُّ
   * تعميمٍ لهذا الحقل سيكون مختلَقاً في سبعة مواضع من ثمانية.
   */
  linkExpiry?: ProviderLinkExpiry | null;
  /**
   * B-1260 — الاعتماد موجودٌ لكنّه ربطٌ **ناقص** لا كامل: توكن `setup-token`
   * inference-only (لا يقرأ الاستخدام/الملف الشخصي)، أو ملفُّ اعتمادٍ بلا
   * `refreshToken` (لا يُنعَش فينكسر ولا يُقاس عمرُه). عندئذٍ تعرض الواجهة حالةَ
   * «ربطٌ ناقص — أعِد الربط» بدل «متصل»، فلا يُقدَّم اعتمادٌ جزئيٌّ على أنه كامل.
   * غيابُه/‏`false` = لا نقصَ على هذا الاعتماد.
   */
  incompleteLink?: boolean;
  /**
   * ADR-152 A1 §3.9: set when the caller runs on another member's credential
   * through a grant — that member's USERNAME, never their email (`email` is
   * then null). `null`/absent = the caller's own credential.
   */
  grantedBy?: { userId: number; username: string } | null;
  /**
   * T-2260, multiple accounts only: `authenticated` and `method` describe the account a new chat
   * runs on (`credential`), which may be an extra key or a shared one. `ownAccount` is the
   * member's own FIRST account, the one the provider settings link and unlink.
   */
  credential?: { id: string; label: string; kind: 'subscription' | 'api_key' | null; ownerUsername: string | null };
  ownAccount?: { linked: boolean; kind: 'subscription' | 'api_key' | null };
};

/**
 * تحذيرُ قربِ انقطاع الربط. `daysLeft` مُقرَّبٌ لأعلى (يوم كامل) مطابقةً لما
 * يعرضه الـCLI نفسه في الطرفية، فلا يرى العضو رقمين مختلفين لنفس الحقيقة.
 */
export type ProviderLinkExpiry = {
  /** ISO-8601 */
  expiresAt: string;
  daysLeft: number;
};

// ---------------------------
//----------------- SHARED DATABASE CREDENTIAL TYPES ------------
/**
 * Safe credential view returned by credential listing APIs.
 *
 * This intentionally excludes the raw credential secret while still exposing
 * metadata needed for UI rendering and management operations.
 */
export type CredentialPublicRow = {
  id: number;
  credential_name: string;
  credential_type: string;
  description: string | null;
  created_at: string;
  is_active: number;
};

/**
 * Result returned after creating a credential record.
 *
 * Use this return shape when callers need the created id and display metadata,
 * but must never receive the stored secret value.
 */
export type CreateCredentialResult = {
  id: number | bigint;
  credentialName: string;
  credentialType: string;
};

// ---------------------------
//----------------- PROJECT PERSISTENCE TYPES ------------
/**
 * Canonical project row shape returned by the projects repository.
 *
 * Use this type whenever backend services need to pass around one database
 * project record without leaking raw SQL row typing across modules.
 */
export type ProjectRepositoryRow = {
  project_id: string;
  project_path: string;
  custom_project_name: string | null;
  detected_name?: string | null;
  isStarred: number;
  isArchived: number;
  // Private-project visibility (B-PRIV). 'public' (default) is visible to every
  // authenticated user; 'private' is visible only to its creator, explicit
  // project_members, and users derived from session participation.
  visibility: ProjectVisibility;
  // users.id of the creator (nullable for legacy rows created before this column
  // existed). Used both for visibility resolution and management authorization.
  created_by: number | null;
  // Public, server-relative URL of the project's custom logo, or null when it
  // has none (T-1403). Never a filesystem path.
  logo_url?: string | null;
  // Optional external project link (T-1950): normalized http(s) URL or null.
  // Display-only; the server never fetches it.
  link_url?: string | null;
  /** Last confirmed directory probe. NULL means not checked or inconclusive. */
  dir_exists?: number | null;
  /** ISO/SQLite timestamp of the last conclusive directory probe. */
  dir_checked_at?: string | null;
};

/** Visibility mode of a project row. */
export type ProjectVisibility = 'public' | 'private';

/**
 * Result category returned by `projectsDb.createProjectPath`.
 *
 * `created` means a fresh row was inserted, `reactivated_archived` means an
 * existing archived path was accepted and updated, and `active_conflict` means
 * an already-active path blocked project creation.
 */
export type CreateProjectPathOutcome =
  | 'created'
  | 'reactivated_archived'
  | 'active_conflict';

/**
 * Structured result returned by project-path upsert operations.
 *
 * Services should use this result to decide whether a request succeeded,
 * should return a conflict, or needs follow-up retrieval of row metadata.
 */
export type CreateProjectPathResult = {
  outcome: CreateProjectPathOutcome;
  project: ProjectRepositoryRow | null;
};

/**
 * Validation result for user-supplied workspace/project paths.
 *
 * `resolvedPath` is present only when validation succeeds. `error` is present
 * only when validation fails and is suitable for user-facing diagnostics.
 */
export type WorkspacePathValidationResult = {
  valid: boolean;
  resolvedPath?: string;
  error?: string;
};

// ---------------------------
//----------------- CLAUDE USAGE MODEL ------------
/**
 * A single rate-limit window as exposed by the Claude usage contract.
 *
 * `utilization` is a percentage (0-100). `resetsAt` is an ISO-8601 timestamp
 * marking when the window resets.
 */
export type ClaudeUsageWindow = {
  utilization: number;
  resetsAt: string | null;
};

/**
 * Extra (pay-as-you-go) usage block, present only for accounts that have it
 * enabled (upstream `is_enabled: true`). Mirrors the Anthropic `extra_usage`
 * object in normalized casing. A disabled or absent block is `null` on the
 * summary, so `enabled` is always `true` when this object exists; numeric
 * fields are `null` when upstream omits them and are never zero-filled.
 *
 * `monthlyLimit` / `usedCredits` are in CENTS (minor currency units), exactly
 * as the upstream oauth/usage endpoint reports them (5127 = $51.27); the
 * frontend converts to currency units at the formatting edge (formatCredits).
 */
export type ClaudeExtraUsage = {
  enabled: boolean;
  monthlyLimit: number | null; // cents
  usedCredits: number | null; // cents
  utilization: number | null;
  currency: string | null;
};

/**
 * Stable response contract for `GET /api/providers/claude/usage`.
 *
 * The frontend depends on this exact shape. Any window the upstream API reports
 * as `null` is surfaced as `null` here (never fabricated) — including
 * `weeklyOpus`, which current Max plans report as null. The frontend hides
 * null windows; the Opus row reappears automatically if upstream populates it.
 */
export type ClaudeUsageSummary = {
  plan: string | null;
  session: ClaudeUsageWindow | null;
  weeklyAllModels: ClaudeUsageWindow | null;
  weeklySonnet: ClaudeUsageWindow | null;
  weeklyOpus: ClaudeUsageWindow | null;
  extraUsage: ClaudeExtraUsage | null;
  fetchedAt: string;
  stale: boolean;
};

/**
 * Read-only view of the model Antigravity (agy CLI) most recently propagated to
 * its backend, parsed from the CLI session log. `label` is null when no
 * selection has been recorded yet (or the log is unavailable).
 */
export type AntigravityActiveModel = {
  label: string | null;
  fetchedAt: string;
};

// ---------------------------
//----------------- SESSION COST MODEL ------------
/**
 * Token counters behind one model's cost line, kept separate per billed
 * component because they are priced at different rates (a cache READ is an order
 * of magnitude cheaper than fresh input, and the two cache WRITE tiers differ
 * from each other).
 */
export type SessionCostTokens = {
  input: number;
  output: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  cacheRead: number;
};

/**
 * One model's share of a conversation's cost.
 *
 * `costUsd` is `null` — never `0` — when no official price is published for the
 * model: a missing price is unknown, not free, and the UI must say so.
 */
export type SessionCostModelBreakdown = {
  model: string;
  costUsd: number | null;
  requests: number;
  tokens: SessionCostTokens;
};

/**
 * Counts and durations attached to one cost measurement.  `null` means the
 * source did not attest that dimension; it is deliberately not rendered as 0.
 */
export type SessionCostMeasurementCounts = {
  facts: number | null;
  requests: number;
  rollouts: number | null;
  subagentSpawns: number | null;
  subagentRollouts: number | null;
  subagentRequests: number;
};

export type SessionCostMeasurementDurations = {
  workMs: number | null;
  responseTurnsMs: number | null;
};

/** Reconciliation evidence for the aggregate, model rows, and turn rows. */
export type SessionCostReconciliation = {
  totalUsd: 'matched' | 'unavailable' | 'mismatch';
  perModel: 'matched' | 'unavailable' | 'mismatch';
  turns: 'matched' | 'unavailable' | 'mismatch';
  counts: 'matched' | 'unavailable' | 'mismatch';
  durations: 'matched' | 'unavailable' | 'mismatch';
  eventSets: 'matched' | 'unavailable' | 'mismatch';
  tokens: 'matched' | 'unavailable' | 'mismatch';
};

/**
 * Versioned measurement envelope.  Version 2 makes the source's count,
 * duration, and reconciliation semantics explicit without relabelling v1 data.
 */
export type SessionCostMeasurement = {
  version: 2;
  /** Complete only when every required reconciliation dimension is attested. */
  status: 'complete' | 'incomplete' | 'quarantined';
  source: 'legacy' | 'v3';
  window: { since: string | null; until: string | null };
  attribution: { scopeFingerprint: string; attributionFingerprint: string } | null;
  counts: SessionCostMeasurementCounts;
  durations: SessionCostMeasurementDurations;
  reconciliation: SessionCostReconciliation;
  /** Present only for compare-mode diagnostics; it never changes the chosen result. */
  comparison?: { status: 'matched' | 'mismatch' | 'unavailable'; reason?: string };
};

/**
 * كلفة **دور ردٍّ واحد** (رسالة المستخدم البشرية → الردّ النهائي)، مجمِّعةً كل
 * طلبات API التي وقعت داخل الدور — بما فيها حلقات الأدوات والوكلاء الفرعيين —
 * لا طلب API واحد. تُستعمل في تذييل كل ردّ في الواجهة (توكنات الردّ + كلفته).
 *
 * `assistantMessageId` هو **`raw.uuid` المجرّد** لسطر الرسالة النهائية في سجل
 * Claude JSONL — أي ما تحمله `message.transcriptMessageId` في الواجهة (وهو
 * مفتاح البحث المفضَّل هناك: `transcriptMessageId ?? message.id`)، **وليس**
 * `message.id` المطبَّع (‏`${raw.uuid}_${partIndex}` لـClaude). مصدره: للأدوار
 * ذات صف مقياس (‏`response_turn_metrics`, ADR-126) يُطبَّع مُعرِّفه المخزَّن
 * المطبَّع إلى هذا الـUUID المجرّد؛ ولما قبل الميزة يكون `raw.uuid` لآخر رسالة
 * مساعد في المقطع الواقع بين رسالتَي مستخدم بشريّتين.
 *
 * `startedAt`/`completedAt` من نافذة صف المقياس إن وُجد، وإلا أدنى/أقصى طابع
 * زمني لطلبات الدور. `models` كل النماذج التي أجابت في الدور مرتّبةً. `costUsd`
 * **أرضية مسعّرة** تحاكي `totalUsd`: مجموع كلف النماذج المسعّرة في الدور، مع
 * تجاهل ما لا سعر رسمي له (لا يُصفَّر ولا يُبطِل الدور)، و`null` فقط حين لا
 * نموذج مسعّر البتّة فيه. مجموع توكنات `turns` يساوي `perModel` تماماً، ومجموع
 * كلفها يساوي `totalUsd` — كل طلب فريد يُنسَب إلى دور واحد لا غير.
 */
export type SessionCostTurn = {
  assistantMessageId: string;
  startedAt: string | null;
  completedAt: string | null;
  requests: number;
  models: string[];
  tokens: SessionCostTokens;
  costUsd: number | null;
  /** مدة الدور المقاسة من صف المقياس، أو null حين لا يثبتها المصدر. */
  responseTurnDurationMs?: number | null;
  /** عدد طلبات الوكلاء الفرعيين داخل الدور نفسه. */
  subagentRequests?: number;
};

/**
 * Response contract of `GET /api/providers/costs/session/:sessionId`.
 *
 * Four fields carry the honesty guarantees and must never be collapsed:
 *  • `available:false` + `reason` — the provider persists no usage for this
 *    conversation, so there is no number at all (as opposed to a number of 0).
 *  • `metered:false` — usage rides a subscription plan (Claude Max/Pro, ChatGPT,
 *    GLM coding plan). The amount is then the API-EQUIVALENT
 *    VALUE of the usage, NOT money billed.
 *  • `complete:false` + `unpricedModels` — part of the conversation ran on
 *    models with no published price, so the total is a floor, not the whole.
 *  • `snapshotStatus` + `snapshotAsOf` — freshness/completeness of transcript
 *    measurement, independently of whether every model has an official price.
 *
 * `provider` stays a plain string (not `LLMProvider`) because the pricing engine
 * classifies providers by name and may cover a provider before the union does.
 */
export type SessionCostSummary = {
  sessionId: string;
  provider: string;
  available: boolean;
  reason?: string;
  /** null when authentication probing was unavailable. */
  metered: boolean | null;
  totalUsd: number;
  /** Transcript snapshot completeness; independent from model pricing coverage. */
  snapshotStatus: 'fresh' | 'stale' | 'refreshing' | 'incomplete' | 'unavailable';
  snapshotAsOf: string | null;
  snapshotReason?: string;
  /** Pricing coverage only: false means at least one model has no known price. */
  complete: boolean;
  unpricedModels: string[];
  subagentRequests: number;
  /** مجموع مدد العمل المبلّغ عنها بالميلي ثانية؛ null حين لا يوفّر السجل قياساً. */
  workDurationMs: number | null;
  /** العقدة المعيارية للقياس؛ لا تستنتج منها حقولاً قديمة أو العكس. */
  measurement: SessionCostMeasurement;
  pricesAsOf: string;
  perModel: SessionCostModelBreakdown[];
  /**
   * تفصيل الكلفة لكل دور ردٍّ، مرتّباً زمنياً. **اختياري ومتوافق مع العملاء
   * الحاليين**: يغيب في مسارات القواعد (opencode/hermes) وعند الاتصال بخادم
   * أقدم، فتتجاهله الواجهة دون تغيّر في السلوك. حين يحضر، مجموع توكناته يطابق
   * `perModel`. الشرح الكامل للحقول في `SessionCostTurn`.
   */
  turns?: SessionCostTurn[];
};

/**
 * Provenance of a subscription's billing-cycle anchor day. Lives here (not in
 * the cost module) because it is part of the wire contract the client renders.
 */
export type BillingAnchorSource = 'manual' | 'detected' | 'derived' | 'unknown';

/**
 * One quota window as a provider itself reports it (`GET /api/providers/:provider/quota`).
 *
 * `key` is the provider's OWN name for the window (`primary`/`secondary` for
 * Codex, `tokens1`/`tokens2`/`tools` for GLM) — deliberately not "weekly" or
 * "5-hour": the window length arrives in `windowSeconds` when the provider sends
 * it, and a hard-coded label would lie on a plan measured differently.
 *
 * `usedPercent` is CONSUMED percent (0-100), clamped. Verified against GLM's own
 * payload, where the tool row states it outright: currentValue=2 / usage=100 /
 * remaining=98 / percentage=2.
 */
export type ProviderQuotaWindow = {
  key: string;
  usedPercent: number;
  /** ISO 8601 instant the window resets. A window without one is dropped, never zero-filled. */
  resetsAt: string;
  windowSeconds?: number;
};

/**
 * A confirmed credit pool on the shared credit-display rule (every harness).
 *
 * Presence alone means the pool exists; the UI never has to guess:
 *  - `unlimited: true`  → show "unlimited"; `balance` may be null (not reported).
 *  - `unlimited: false` → `balance` is a finite number >= 0. `0` is a CONFIRMED
 *    empty pool and may be shown as zero; a positive value is shown as is.
 * `balance` has the provider's own unit; no currency is inferred.
 * Older servers always sent a numeric `balance`; `null` only occurs with
 * `unlimited: true`.
 */
export type ProviderExtraUsageCredits =
  | { balance: number; unlimited: false }
  | { balance: number | null; unlimited: true };

/**
 * Response of `GET /api/providers/:provider/quota` — quota windows read from the
 * provider's OFFICIAL endpoint. `null`/404 means "we don't know", never "zero".
 *
 * Carries no identity. For Codex, the official usage response may also contain
 * a prepaid extra-usage credit balance. When its shape is complete, only that
 * bounded display datum crosses this contract; account identifiers, email, and
 * the provider's raw `credits` object never do.
 */
export type ProviderQuotaWindows = {
  /** Effective credential for this reading, distinct from the upstream endpoint. */
  credentialSource?: { kind: 'own'; credentialId?: string } | { kind: 'grant'; ownerUserId: number; credentialId?: string };
  provider: string;
  /** Plan label as the provider names it (`plus`, `lite`, `pro`…), or null. */
  plan: string | null;
  windows: ProviderQuotaWindow[];
  /**
   * Prepaid extra-usage credit pool, present ONLY when the provider confirms the
   * account really has one. Absent means "hide": no credits concept, provider
   * without credit support, unknown, or fetch error. See `ProviderExtraUsageCredits`.
   */
  extraUsageCredits?: ProviderExtraUsageCredits;
  /** ISO instant this was read from the provider (not from cache). */
  observedAt?: string;
  /** The endpoint it came from — provenance for auditing, shown in no UI. */
  source: string;
};

/**
 * Response row of `GET /api/providers/costs/cycle`.
 *
 * The BILLING CYCLE only — deliberately no amount, no `metered`, no
 * `available`/`reason`. This is the cheap half of the subscription surface:
 * `/costs/subscriptions` scans every transcript in the cycle window (measured
 * ~14s per call on live data) and therefore may not back an always-visible
 * component; the anchor + window need no transcript at all.
 *
 * Keyed by HARNESS provider (`claude`, `codex`, …) — the same string the UI
 * already holds as the session/global provider — NOT by vendor. That is what
 * lets the header look a row up without re-deriving the vendor client-side.
 *
 * `anchorSource` is REQUIRED and never normalized: `unknown`/`derived` mean the
 * window is an assumption, and a consumer that renders a renewal date from one
 * of those is inventing a date. The gate lives in the consumer, so the honesty
 * flag must survive the wire.
 */
export type ProviderBillingCycle = {
  /** Billing provider id, including hosted vendor keys. */
  provider: string;
  displayName: string;
  plan: string | null;
  anchorDay: number;
  anchorSource: BillingAnchorSource;
  cycleStart: string;
  cycleEnd: string;
};

/**
 * One row of `GET /api/providers/costs/subscriptions`: what a provider's usage
 * has been worth during the CURRENT billing cycle.
 *
 * The cycle is derived from `anchorDay` (the day of month the plan renews), so
 * `cycleStart`/`cycleEnd` are ISO instants the frontend can display without
 * recomputing the boundary. The same `available` / `metered` / `complete`
 * honesty rules as `SessionCostSummary` apply.
 *
 * `anchorSource` is a fourth honesty field and is REQUIRED: the same
 * `anchorDay: 1` means "the owner chose the 1st", "the plan really renews on the
 * 1st", "we guessed from the oldest usage we could see", or "we know nothing and
 * assumed the calendar month". Rendering the day without its provenance is the
 * ADR-078 failure mode (a made-up number that looks measured).
 */
export type ProviderSubscriptionCost = {
  provider: string;
  displayName: string;
  plan: string | null;
  anchorDay: number;
  /**
   * Where `anchorDay` came from:
   *  • `manual`   — the owner set it; it overrides every detection.
   *  • `detected` — a real field from real subscription data (Codex: the
   *    `chatgpt_subscription_active_start` claim in the local id_token; Claude:
   *    `oauthAccount.subscriptionCreatedAt` in `.claude.json`, which the CLI
   *    caches from `/api/oauth/profile`).
   *  • `derived`  — AN ESTIMATE from the oldest recorded usage. The UI must say
   *    so; it is not a billing fact.
   *  • `unknown`  — no source at all; the calendar month is assumed.
   */
  anchorSource: BillingAnchorSource;
  /** Machine-readable provenance for auditing (null for manual/unknown). */
  anchorEvidence?: string | null;
  /** ISO timestamp of the signal the anchor was read/derived from. */
  anchorObservedAt?: string | null;
  cycleStart: string;
  cycleEnd: string;
  available: boolean;
  reason?: string;
  /** null when authentication probing was unavailable. */
  metered: boolean | null;
  totalUsd: number;
  sessions: number;
  complete: boolean;
  unpricedModels: string[];
  /**
   * الرصيد المتبقّي لدى المزوّد حين يعلنه رسمياً (‏moonshot عبر
   * `/v1/users/me/balance`). `null`/غياب = لا مصدر أو تعذّرت القراءة — ولا
   * يُلفَّق صفراً، لأن صفر الرصيد يُقرأ «نَفِد» وهو ادّعاء مختلف تماماً.
   *
   * هذا **ليس** `totalUsd`: ذاك ما أُنفِق في الدورة محسوباً من السجلّ، وهذا ما
   * بقي في الحساب مقروءاً من المزوّد. اجتماعهما في البطاقة مقصود — الأول يقول
   * «كم كلّفك» والثاني «كم يتبقّى لك».
   */
  balanceUsd?: number | null;
};

/**
 * Response contract of `GET /api/projects/:projectId/cost`.
 *
 * What a whole PROJECT's conversations have been worth, read from the cost
 * ledger (which is built by scanning the transcripts on disk, not by walking the
 * `sessions` table — the ledger exists precisely because the indexed-sessions
 * total understated the real figure ~3.2x).
 *
 * Honesty fields, same rules as `SessionCostSummary` (ADR-078):
 *  • `totalUsd: null` — the ledger holds nothing for this project (never scanned,
 *    or the project's providers persist no usage). `null` means "unknown"; a
 *    project with no priced usage must not be rendered as `$0.00`.
 *  • `complete:false` + `unpricedModels` — part of the spend ran on models with
 *    no published price, so the total is a FLOOR, not the whole.
 *  • `pricesAsOf` dates every amount in the payload. Amounts are API-equivalent
 *    VALUE for flat subscriptions (Claude Max, ChatGPT), not money billed.
 *
 * `firstDay`/`lastDay` are `YYYY-MM-DD` (the ledger's day grain), null when the
 * ledger has no rows for the project.
 */
export type ProjectCostSummary = {
  projectId: string;
  totalUsd: number | null;
  complete: boolean;
  unpricedModels: string[];
  assumedModels: string[];
  firstDay: string | null;
  lastDay: string | null;
  pricesAsOf: string;
};

/** One day of a project's spend curve. `costUsd` is what could be PRICED that day. */
export type ProjectStatsDailyPoint = {
  /** `YYYY-MM-DD`. */
  day: string;
  costUsd: number;
  complete: boolean;
  unpriced: boolean;
  assumed: boolean;
};

/**
 * One non-human actor of a project (base model or subagent) with how many times
 * it was invoked. Sourced from the session-agents cache, never re-derived from
 * transcripts inside a request.
 */
export type ProjectStatsAgentRow = {
  name: string;
  kind: 'model' | 'subagent';
  invocations: number;
};

/** A known usage source that cannot currently be attributed to project cost. */
export type ProjectStatsGap = {
  harness: string;
  reason: string;
};

/**
 * A project's spend grouped by VENDOR (Anthropic, OpenAI, …) — the axis a bill
 * is actually paid along, which is not the same as the harness that ran the
 * model (Codex can drive an Anthropic model and vice-versa).
 */
export type ProjectStatsVendorRow = {
  vendor: string;
  displayName: string;
  /** `null` = nothing in this group carries an official price. Not zero. */
  totalUsd: number | null;
  requests: number;
  complete: boolean;
  unpriced: boolean;
  assumed: boolean;
};

/** A project's spend grouped by model id. `totalUsd: null` = unpriced model. */
export type ProjectStatsModelRow = {
  model: string;
  totalUsd: number | null;
  requests: number;
  complete: boolean;
  unpriced: boolean;
  assumed: boolean;
};

/**
 * Response contract of `GET /api/projects/:projectId/stats`.
 *
 * `agents: null` is a THIRD state and is load-bearing: the agent roster is read
 * from the session-agents cache, so `null` means "no session of this project has
 * been parsed yet — unknown", while `[]` means "parsed, and there were none".
 * Collapsing the two would show an empty roster as a measured fact.
 *
 * `conversations` counts the conversations the LEDGER saw on disk, not the rows
 * in the `sessions` table — the two differ, and the ledger's number is the true
 * one (the whole reason this surface exists).
 */
export type ProjectStatsSummary = {
  skills?: import('../../shared/skillObservations.js').ProjectSkillProjection;
  projectId: string;
  totalUsd: number | null;
  complete: boolean;
  unpricedModels: string[];
  assumedModels: string[];
  gaps: ProjectStatsGap[];
  daily: ProjectStatsDailyPoint[];
  /** Lifetime days with recorded usage; independent from a narrowed chart window. */
  activeDays: number;
  /** `YYYY-MM-DD` of the first/last day with activity; null when the ledger is empty. */
  firstActivity: string | null;
  lastActivity: string | null;
  /** Latest activity day represented by the persisted usage ledger. */
  dataThrough: string | null;
  /** Latest activity day in the indexed project sessions, independent from ledger activity. */
  projectActivityThrough: string | null;
  conversations: number;
  agents: ProjectStatsAgentRow[] | null;
  byVendor: ProjectStatsVendorRow[];
  byModel: ProjectStatsModelRow[];
  pricesAsOf: string;
};

/**
 * Response envelope of `POST /api/projects/cost-ledger/scan` — the manual,
 * owner/admin-only rebuild of the ledger. Deliberately NOT reachable from a GET:
 * a scan walks thousands of transcript files.
 *
 * `scan` is the ledger's own summary, forwarded VERBATIM and intentionally left
 * unshaped: this surface is an operator diagnostic, and re-declaring the summary
 * here would be this module inventing a contract it does not own — the exact
 * failure mode ADR-078 is about. The client renders it as opaque detail.
 */
export type ProjectCostScanResponse = {
  success: true;
  scan: unknown;
};
