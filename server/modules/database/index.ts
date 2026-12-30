export { AgentReviewReadonlyAuthRepository } from './repositories/agent-review-readonly-auth.db.js';
export type { ReviewAuthUser } from './repositories/agent-review-readonly-auth.db.js';
export { createReviewTransactionInvocation, readReviewEffectOutcome } from './repositories/agent-review-transaction-evidence.js';
export type { ReviewTransactionInvocation, ReviewEffectOutcome } from './repositories/agent-review-transaction-evidence.js';
export { readIncidentObservationChain } from './repositories/agent-review-observation-chain.js';
export type { IncidentTransportReason } from './repositories/agent-review-observation-chain.js';
export type { ReviewTransition, ReviewSuccess, ReviewSource, ReviewStatus } from './repositories/agent-review-lifecycle.db.js';
export { assertReviewInteger, assertReviewKeys } from './repositories/agent-review-validation.js';
export { applyAgentReviewSchema } from './agent-review-lifecycle.migration.js';
export { AgentReviewRepository } from './repositories/agent-review-lifecycle.db.js';
export { AgentReviewIngestionContextRepository } from './repositories/agent-review-ingestion-context.db.js';
export { AgentReviewIngestionRepository } from './repositories/agent-review-ingestion.db.js';
export { AgentReviewResultRepository } from './repositories/agent-review-result.db.js';
export { AgentReviewError } from './repositories/agent-review-validation.js';
export type { ReviewHead, ReviewIncident, ReviewIncidentInput } from './repositories/agent-review-ingestion-types.js';
export type { ReviewResultFold } from './repositories/agent-review-result-types.js';
export { initializeDatabase } from '@/modules/database/init-db.js';
export type { ReviewContainer, ReviewIncidentReason } from './repositories/agent-review-ingestion-types.js';
export type { ReviewBindingEvidence, ReviewCompletionEvidence } from './repositories/agent-review-result-types.js';
export { assertReviewSession, assertReviewString, assertReviewToken, hashReviewTuple } from './repositories/agent-review-validation.js';
export { migratePermissionExecution } from '@/modules/database/permission-execution.migration.js';
export { migrateScheduledMessages, pruneAuditLog, reverseSessionSteerIngress } from '@/modules/database/migrations.js';
export {
  reconcileProjects,
  startReconcileScheduler,
  stopReconcileScheduler,
} from '@/modules/database/project-reconcile.service.js';
export type { ReconcileResult } from '@/modules/database/project-reconcile.service.js';
export { closeConnection, getConnection, getDatabasePath, isSecureDeleteActive } from '@/modules/database/connection.js';
export { ApiKeyInputError, apiKeysDb } from '@/modules/database/repositories/api-keys.js';
export {
  API_KEY_SSO_ATTESTATION_EXPIRED_CODE,
  API_KEY_SSO_WINDOW_DEFAULT_DAYS,
  API_KEY_SSO_WINDOW_MAX_DAYS,
  API_KEY_SSO_WINDOW_MIN_DAYS,
  apiKeyCredentialState,
  apiKeySsoWindowDb,
  parseApiKeyCredentialId,
  parseApiKeySsoWindowDays,
} from '@/modules/database/repositories/api-key-sso-window.js';
export { appConfigDb } from '@/modules/database/repositories/app-config.js';
export {
  createEngineRestampIntentRepository,
  engineRestampIntentsDb,
  engineRestampIntentKey,
  engineRestampRequestSha256,
  canonicalizeEngineRestampIntent,
  EngineRestampIntentError,
} from '@/modules/database/repositories/engine-restamp-intent.db.js';
export type { EngineRestampIntent } from '@/modules/database/repositories/engine-restamp-intent.db.js';
export { auditLogDb, recordStrictAuditOnConnection } from '@/modules/database/repositories/audit-log.js';
export type { AuditAction } from '@/modules/database/repositories/audit-log.js';
export {
    createSessionSharesStore,
    listActiveShares,
    migrateSessionShares,
    notifySessionSharesRevoked,
    revokeSharesByIds,
    revokeSharesByProject,
    revokeSharesBySession,
    revokeSharesByUser,
} from '@/modules/database/session-shares.js';
export {
    listLiveClientDocumentShares,
    revokeDocumentSharesByIds,
} from '@/modules/database/document-shares.js';
export { invitesDb } from '@/modules/database/repositories/invites.js';
export { credentialsDb } from '@/modules/database/repositories/credentials.js';
export { connectorsDb } from '@/modules/database/repositories/connectors.db.js';
export {
  connectorPlacementsDb,
  createConnectorPlacementsDb,
} from '@/modules/database/repositories/connector-placements.db.js';
export type {
  ConnectorPlacementKey,
  ConnectorPlacementLease,
  ConnectorPlacementPublicTargetStatus,
  ConnectorPlacementStatus,
} from '@/modules/database/repositories/connector-placements.db.js';
export {
  connectorOAuthPendingDb,
  createConnectorOAuthPendingDb,
} from '@/modules/database/repositories/connector-oauth-pending.db.js';
export type { OAuthPendingEnvelope } from '@/modules/database/repositories/connector-oauth-pending.db.js';
export { migrateConnectorOAuthPending } from '@/modules/database/migrations.js';
export type {
  ConnectorRow,
  ConnectorTransport,
  CreateConnectorInput,
} from '@/modules/database/repositories/connectors.db.js';
export { governanceExemptionsDb } from '@/modules/database/repositories/governance-exemptions.db.js';
export { harnessFilesModeDb, ALLOW_MEMBER_PRIVATE_KEY } from '@/modules/database/repositories/harness-files-mode.db.js';
export type { HarnessFilesStoredMode } from '@/modules/database/repositories/harness-files-mode.db.js';
export {
  modelRedactionDb,
  MODEL_REDACTION_SWITCH_KEY,
  MODEL_REDACTION_PROVISIONED_KEY,
} from '@/modules/database/repositories/model-redaction.db.js';
export {
  isProjectVisibilityMode,
  projectVisibilityModeDb,
  PROJECT_VISIBILITY_MODE_KEY,
} from '@/modules/database/repositories/project-visibility-mode.db.js';
export type { ProjectVisibilityMode } from '@/modules/database/repositories/project-visibility-mode.db.js';
export { credentialGrantsDb } from '@/modules/database/repositories/credential-grants.db.js';
export { credentialRegistryDb } from '@/modules/database/repositories/credential-registry.db.js';
export { credentialExtrasDb } from '@/modules/database/repositories/credential-extras.db.js';
export type { NamedCredentialRow, SharedCredentialRow } from '@/modules/database/repositories/credential-extras.db.js';
export type { CredentialGrantRow } from '@/modules/database/repositories/credential-grants.db.js';
export type { GovernanceExemptionRow } from '@/modules/database/repositories/governance-exemptions.db.js';
export { githubTokensDb } from '@/modules/database/repositories/github-tokens.js';
export { hashMessageAuthorContent, messageAuthorsDb } from '@/modules/database/repositories/message-authors.db.js';
export type { MessageAuthorRow } from '@/modules/database/repositories/message-authors.db.js';
export { messageCoordinationDb, parseExcerptRefsJson } from '@/modules/database/repositories/message-coordination.db.js';
export type { DeliveredIngress } from '@/modules/database/repositories/message-coordination.db.js';
export { sessionExcerptAuditDb } from '@/modules/database/repositories/session-excerpt-audit.db.js';
export type { SessionExcerptAuditInput } from '@/modules/database/repositories/session-excerpt-audit.db.js';
export type { MessageCoordinationRow, StoredCoordinationLevel, SteerIngressRow, SteerStatus } from '@/modules/database/repositories/message-coordination.db.js';
export {
  configureStartedTurnHooks, createStartedTurnAcceptor, mentionOriginForPrincipal,
} from '@/modules/database/repositories/started-turn.db.js';
export type {
  MentionOrigin, StartedTurnAcceptor, StartedTurnHooks, StartedTurnInput,
} from '@/modules/database/repositories/started-turn.db.js';
export {
  CHAT_MENTION_INGRESS_SQL, chatMentionIngressDb,
} from '@/modules/database/repositories/chat-mention-ingress.db.js';
export type { ChatMentionTurn } from '@/modules/database/repositories/chat-mention-ingress.db.js';
export {
  hasSessionChatNotesTable, isChatMentionsSchemaReady, isNoteNotifySchemaReady, resetChatMentionsSchemaProbe,
} from '@/modules/database/internal-notifications-chat.migration.js';
export { responseTurnMetricsDb } from '@/modules/database/repositories/response-turn-metrics.db.js';
export type { ResponseTurnMetric } from '@/modules/database/repositories/response-turn-metrics.db.js';
export { notificationPreferencesDb } from '@/modules/database/repositories/notification-preferences.js';
export { pendingServerActionsDb, RESTART_DEFERRAL_REASON_CODES } from '@/modules/database/repositories/pending-server-actions.db.js';
export { sourceUpdateJobsDb, hashSourceUpdateIdempotencyKey, sourceUpdateRequestFingerprint, isSourceUpdateLeaseOwnerAlive } from '@/modules/database/repositories/source-update-jobs.db.js';
export type { SourceUpdateState, SourceUpdateStrategy } from '@/modules/database/repositories/source-update-jobs.db.js';
export type {
  InsertPendingServerAction,
  PendingServerActionRow,
  PendingServerActionStatus,
} from '@/modules/database/repositories/pending-server-actions.db.js';
export { nativeSessionPredicateSql } from '@/modules/database/repositories/native-session.sql.js';
export { participantsDb } from '@/modules/database/repositories/participants.db.js';
export type { ParticipantRole, SessionParticipantRow } from '@/modules/database/repositories/participants.db.js';
export { projectCostLedgerDb } from '@/modules/database/repositories/project-cost-ledger.db.js';
export type {
  LedgerDailyRow,
  LedgerGroupRow,
  LedgerRowInput,
  LedgerSourceWatermark,
  LedgerTokenTotals,
  LedgerTotals,
  ProjectScope,
} from '@/modules/database/repositories/project-cost-ledger.db.js';
export { usageIngestionDb, MAX_USAGE_PARTIAL_TAIL_BYTES } from '@/modules/database/repositories/usage-ingestion.db.js';
export {
  MAX_USAGE_V3_FACTS_PER_RUN,
  MAX_USAGE_V3_FACTS_PER_SOURCE,
  MAX_USAGE_V3_SOURCES,
  usageStatisticsV3Db,
  usageStatisticsV3ReaderMode,
  usageStatisticsV3WriterMode,
} from '@/modules/database/repositories/usage-statistics-v3.db.js';
export type {
  UsageStatisticsRunStatus,
  UsageStatisticsV3ReaderMode,
  UsageStatisticsV3Fact,
  UsageStatisticsV3Lineage,
  UsageStatisticsV3Run,
  UsageSourceSnapshotV3,
  UsageReadyProjectionMetaV3,
  UsageStatisticsV3WriterMode,
  UsageV3AuthorityKey,
  UsageV3BeginPreflight,
  UsageV3PreflightClaim,
  UsageV3ProcessProof,
  UsageV3AuthorityTuple,
  UsageV3DeathProof,
  UsageV3MerkleSnapshot,
  UsageV3SourceSnapshot,
  UsageV3CanonicalFailureCode,
  UsageV3CanonicalTerminalStatus,
  UsageV3CanonicalFact,
  UsageV3CanonicalLineage,
  UsageV3CanonicalProjectionMeta,
  UsageV3AuthorityRecoveryView,
} from '@/modules/database/repositories/usage-statistics-v3.db.js';
export type {
  AdvanceUsageCheckpoint,
  CreateUsageCheckpoint,
  ConversationUsageFact,
  UsageAttributionKind,
  UsageAttributionScope,
  UsageBackfillStatus,
  UsageBackfillGeneration,
  UsageCheckpointStatus,
  UsageDurationEventInput,
  UsageRequestEventInput,
  UsageSourceCheckpoint,
  UsageSourceLinkInput,
} from '@/modules/database/repositories/usage-ingestion.db.js';
export { conversationUsageSnapshotsDb } from '@/modules/database/repositories/conversation-usage-snapshots.db.js';
export type {
  ConversationUsageSnapshot,
  ConversationUsageSnapshotInput,
  ConversationUsageSnapshotKey,
  ConversationUsageSnapshotStatus,
} from '@/modules/database/repositories/conversation-usage-snapshots.db.js';
export { projectMembersDb } from '@/modules/database/repositories/project-members.db.js';
export {
  armFencedRun,
  canAccessProject,
  canAccessProjectPath,
  canAccessRegisteredProjectPath,
  canSeeAllProjects,
  describePlatformModeVisibilityRisk,
  findOwningProject,
  findProjectWriteOwners,
  ProjectOwnershipAmbiguousError,
  captureProjectFence,
  captureWorkspaceTopologyFence,
  isProjectFenceCurrent,
  isProjectFenceRuntimeReady,
  isWorkspaceTopologyFenceCurrent,
  isProjectMembershipEnforced,
  invalidateProjectFormsCache,
  isAddedToProject,
  listAccessibleProjectPaths,
  readProjectMembershipEnvOverride,
  setProjectVisibilityRuntimeMode,
  releaseFencedRun,
  retireProjectStructure,
  retireProjectSubjectAccess,
  rotateProjectStructure,
  rotateProjectStructureForPath,
  rotateProjectSubjectAccess,
  rotateWorkspaceTopology,
  revalidateUserProjectAccess,
  unaddedRoleMayWrite,
  userCanSeeAllProjects,
  userIsActivePlatformOwner,
} from '@/modules/database/repositories/project-access.js';
export type {
  FencedRun,
  FencedRunRevokeReason,
  ProjectAccessFence,
  ProjectlessTopologyFence,
  ProjectWriteAct,
  WorkspaceTopologyFence,
} from '@/modules/database/repositories/project-access.js';
export type { ProjectMemberRole, ProjectMemberRow } from '@/modules/database/repositories/project-members.db.js';
export { projectsDb } from '@/modules/database/repositories/projects.db.js';
export { providerRunFailuresDb } from '@/modules/database/repositories/provider-run-failures.db.js';
export type { ProviderRunFailureRow } from '@/modules/database/repositories/provider-run-failures.db.js';
export { sessionAgentsDb } from '@/modules/database/repositories/session-agents.db.js';
export type { AgentKind, SessionAgentRow } from '@/modules/database/repositories/session-agents.db.js';
export { isPushEventLevel, PUSH_EVENT_LEVELS, pushSubscriptionsDb } from '@/modules/database/repositories/push-subscriptions.js';
export type { PushEventLevel } from '@/modules/database/repositories/push-subscriptions.js';
export { pushOutboxDb } from '@/modules/database/repositories/push-outbox.db.js';
export { scheduledMessagesDb } from '@/modules/database/repositories/scheduled-messages.db.js';
export type { ScheduledMessage, ScheduledMessageOptions, ScheduledMessageStatus } from '@/modules/database/repositories/scheduled-messages.db.js';
export { scanStateDb } from '@/modules/database/repositories/scan-state.db.js';
export { sessionsDb } from '@/modules/database/repositories/sessions.db.js';
export {
  evaluateHardDeleteReadiness, flushSessionDeletionEffects, getHardDeleteReadiness, onSessionContentPurged,
  runSessionPurgeSweep, startSessionPurgeSweepScheduler, stopSessionPurgeSweepScheduler,
} from '@/modules/database/session-row-deletion.js';
export type {
  DeletionContext, DeletionReason, HardDeleteReadiness, SessionContentPurgedEvent,
} from '@/modules/database/session-row-deletion.js';
export { SessionPurgeBusyError } from '@/modules/database/session-content-purge.js';
export { EMPTY_BODY_SHA256, SESSION_DELETED_CAUSE } from '@/modules/database/session-peer-purge.js';
export { sessionCreationDb } from './repositories/session-creation.db.js';
export type { CreationKey, CreationRow } from './repositories/session-creation.db.js';
export { assertDeletionDependencies, findUnclassifiedDependencies } from '@/modules/database/deletion-dependency-manifest.js';
export { onSessionProjectTransfer } from '@/modules/database/repositories/session-project-transfer-events.js';
export {
  isChatPersonNotesFlagOn,
  isInternalSessionChatFlagOn,
  isInternalSessionChatSchemaBlocked,
  isMainChatMentionsFlagOn,
  isMentionNotificationsFlagOn,
} from '@/modules/database/internal-session-chat-flag.js';
export type { SessionProjectTransferListener } from '@/modules/database/repositories/session-project-transfer-events.js';
export { sessionWorkspaceModesDb } from '@/modules/database/repositories/session-workspace-modes.db.js';
export type { SessionWorkspaceModeRow } from '@/modules/database/repositories/session-workspace-modes.db.js';
export { parseStoredTimestampMs } from '@/modules/database/utils/timestamps.js';
export { starredSessionsDb } from '@/modules/database/repositories/starred-sessions.db.js';
export type { StarredSessionRow } from '@/modules/database/repositories/starred-sessions.db.js';
export { closedSessionsDb } from '@/modules/database/repositories/closed-sessions.db.js';
export {
  sessionTombstonesDb,
  SessionTombstonedError,
} from '@/modules/database/repositories/session-tombstones.db.js';
export { sessionOutcomesDb } from '@/modules/database/repositories/session-outcomes.db.js';
export { indicatorLookupsDb } from '@/modules/database/repositories/indicator-lookups.db.js';
export type { IndicatorSessionRow } from '@/modules/database/repositories/indicator-lookups.db.js';
export type {
  OutcomeBroadcast,
  SessionOutcomeRow,
  UnseenOutcomeRow,
} from '@/modules/database/repositories/session-outcomes.db.js';
export type { ClosedSessionRow } from '@/modules/database/repositories/closed-sessions.db.js';
export { uiPreferencesDb } from '@/modules/database/repositories/ui-preferences.js';
export type { UiPreferences } from '@/modules/database/repositories/ui-preferences.js';
export { userDb } from '@/modules/database/repositories/users.js';
export { loginThrottleDb } from '@/modules/database/repositories/login-throttle.db.js';
export type { LoginThrottleRow } from '@/modules/database/repositories/login-throttle.db.js';
export { revokedTokenSidsDb } from '@/modules/database/repositories/revoked-token-sids.db.js';
export {
  oidcLogoutJtisDb, SSO_SESSION_IDLE_MS, ssoDeviceSessionIdleExpired, ssoDeviceSessionsDb,
} from '@/modules/database/repositories/sso-device-sessions.db.js';
export {
  parseLoginHint, parsePostLogoutRedirectUri, parseRecheckIntervalHours, RECHECK_MAX_HOURS, RECHECK_MIN_HOURS,
  SSO_LINKED_DEFAULTS, ssoLinkedSettingsDb,
} from '@/modules/database/repositories/sso-linked-settings.js';
export type { SsoLinkedSettings } from '@/modules/database/repositories/sso-linked-settings.js';
export type { SsoDeviceSessionRow } from '@/modules/database/repositories/sso-device-sessions.db.js';
export { shellOneShotRunsDb, SHELL_ONESHOT_RUN_RETENTION_MS } from '@/modules/database/repositories/shell-oneshot-runs.db.js';
export type { ShellOneShotRunRow, ShellOneShotRunState } from '@/modules/database/repositories/shell-oneshot-runs.db.js';
export { runLivenessDb } from '@/modules/database/repositories/run-liveness.db.js';
export type { RunLivenessKey, RunLivenessRow } from '@/modules/database/repositories/run-liveness.db.js';
export {
  PEER_PARKED_CAUSE, PEER_PARKED_CLOSED_CAUSE, PEER_PARKED_UNTIL, PEER_RELEASED_CAUSE, PEER_UNCONFIRMED_CAUSE, peerMessagesDb,
} from '@/modules/database/repositories/peer-messages.db.js';
export type {
  NewPeerMessage, SidebarSessionRow, PeerDeliveryPath, PeerMessageRow, PeerMessageState,
} from '@/modules/database/repositories/peer-messages.db.js';
export type { RevokedTokenSidRow } from '@/modules/database/repositories/revoked-token-sids.db.js';
export {
  deviceAccountSessionsDb, DEVICE_ABSOLUTE_TTL_MS, DEVICE_COOKIE, DEVICE_IDLE_TTL_MS, MAX_ACCOUNT_SLOTS,
  WalletConflictError,
} from '@/modules/database/repositories/device-account-sessions.js';
export type { AccountWalletSnapshot, DevicePrincipal } from '@/modules/database/repositories/device-account-sessions.js';
export type { UserRole } from '@/modules/database/repositories/users.js';
export {
  blockPermissionGeneration,
  BOOT_ID_UNAVAILABLE,
  claimPermissionLease,
  countPermissionGenerationBlocks,
  createPermissionAdmission,
  digestPermissionWorkspace,
  fencePermissionEffectScopeForDecision,
  finishPermissionTransition,
  listPermissionEffectFences,
  markPermissionEffectStarted,
  attachPermissionEffectChild,
  bindPermissionDecisionSession,
  permissionUserProviderPurposeKey,
  resolvePermissionEffectScope,
  PermissionStateConflictError,
  preparePermissionTransition,
  readPermissionRolloutState,
  reconcileExpiredPermissionExecutions,
  recordPermissionDenial,
  settlePermissionEffect,
  settlePermissionNotStarted,
} from '@/modules/database/repositories/permission-execution.js';
export type {
  CreatePermissionAdmission,
  PermissionAdmissionFenceHint,
  PermissionChildIdentity,
  PermissionEffectFenceScope,
  PermissionEffectFootprint,
  PermissionPurpose,
  PermissionReconciliationSummary,
  PermissionRolloutProfile,
  PermissionRolloutState,
  PermissionTerminalOutcome,
} from '@/modules/database/repositories/permission-execution.js';
export { userIdentitiesDb } from '@/modules/database/repositories/user-identities.js';
export type { UserIdentityRow } from '@/modules/database/repositories/user-identities.js';
export { vapidKeysDb } from '@/modules/database/repositories/vapid-keys.js';
export { webauthnCredentialsDb } from '@/modules/database/repositories/webauthn-credentials.js';
export type {
  WebAuthnCredentialRow,
  WebAuthnCredentialSummary,
} from '@/modules/database/repositories/webauthn-credentials.js';

export { localModelServersDb } from './repositories/local-model-servers.js';
export type { LocalModel, LocalModelServer } from './repositories/local-model-servers.js';
export {
  assertSchemaGroup,
  isSchemaGroupAvailable,
  isSchemaGroupUnavailableError,
  reportSchemaGroupRefusal,
  runSchemaGuardedTick,
  schemaCatchupStatus,
  SchemaGroupUnavailableError,
  type SchemaGroup,
} from '@/modules/database/schema-catchup-registry.js';
