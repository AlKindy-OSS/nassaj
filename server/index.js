#!/usr/bin/env node

// Load environment variables before other imports execute
import './load-env.js';
// ADR-219 P2 (ش-4): the test-seam fence runs before any import can open the database.
// A side-effect import, so import ordering never moves it below a database import.
import './modules/peer-relay/peer-relay.test-seams-guard.js';
import fs, { promises as fsPromises } from 'fs';
import path from 'path';
import { spawn as spawnChildProcess } from 'child_process';
import os from 'os';
import http from 'http';
import crypto from 'node:crypto';

import express from 'express';
import cors from 'cors';
import mime from 'mime-types';

import { assertRealtimePrincipalCurrent } from '@/modules/account-wallet/index.js';
import { isSsoSessionIdleExpired, isTokenSidRevoked, tokenSidOf } from '@/modules/account-wallet/token-session.js';
import {
    configureCreation, configureSessionControl, createRunPrincipalCheck, createSessionWriteGate, getSessionControlDependencies,
} from '@/modules/session-control/index.js';
import { createCreationPrincipalCheck, createSessionDispatcher, validateCreationModel } from '@/modules/session-control/session-creation-dispatch.js';
import { AppError, WORKSPACES_ROOT, resolveOpenCodeBinaryPath, validateWorkspacePath } from '@/shared/utils.js';
import { buildProjectFileTreeResponse, getFileTree } from './utils/file-tree.js';
import { buildPartialProjectFileTreeResponse } from './utils/file-tree-partial.js';
import { assertSessionAccessible, claudeUsageService, closeSessionsWatcher, primeGrantBearerCliVersion, configureClaudeResumeBridge, configureClaudeSharedTurnAuthority, configureSessionAgents, forkSessionAtMessage, forkSessionFromSideQuery, initializeSessionsWatcher, isSessionAccessibleByUser, notifyProjectMetadataChanged, notifySessionMetadataChanged, isSessionOwnProjectOwner, isSessionTurnStopPrivileged, readSessionWorkflowAgents, registerActiveSessionSource, sendSessionAgentsSnapshot, setEngineSwitchLivenessProbe, setSessionLivenessProbes, startCostLedgerScheduler, startParkedTranscriptSweep, stopCostLedgerScheduler, pinEngineRetentionAtBoot, startRetentionSweepScheduler } from '@/modules/providers/index.js';
import { broadcastToSessionMirrors, countLiveMirrors, createWebSocketServer } from '@/modules/websocket/index.js';
// B-213: the durable run ledger (a reply that outlived a restart).
import { isSessionRunningInMemory, orphanRunControl, probeSessionLiveness, startOrphanRunWatcher } from '@/modules/providers/index.js';
import {
    abortSessionTurn, dispatchProviderCommand, isModelActivityFrame,
    isOwnVisibleSession, isProjectPathWritableByUser, isSessionVisibleToUser, isSessionWritableByUser, isSharedSessionWriter,
    isSharedSessionWritingEnabled, stopSessionTurnForUser,
} from '@/modules/websocket/services/chat-websocket.service.js';
import { terminateAllShellSessionsForUpdate } from '@/modules/websocket/services/shell-websocket.service.js';
import { WebSocketWriter } from '@/modules/websocket/services/websocket-writer.service.js';
import { WS_OPEN_STATE, connectedClients, trackedSocketsOfUser } from '@/modules/websocket/services/websocket-state.service.js';
import {
    createScheduledMessagesRouter, createScheduledMessagesService, createScheduledTurnDispatcher,
} from '@/modules/scheduled-messages/index.js';
import {
    createPeerRelayRuntime, createPeerRelayTestSeamsRouter, parkPeerRowsAfterHumanStop, peerRelaySettingsRoutes,
    peerRelayTestSeamsEnabled, releaseParkedPeerRowsForTurn, stopRelayMcpListener,
} from '@/modules/peer-relay/index.js';
import { createRemindersRuntime } from '@/modules/reminders/index.js';
import { sessionCostService } from '@/modules/providers/services/cost/session-cost.service.js';
import {
    closeUniversalConversationShadowRuntime,
    createUniversalConversationShadowCoreResolver,
    universalConversationShadowHook,
} from '@/modules/conversations/index.js';
import {
    createShutdownDrain, hasBlockersBeyond, resolveDrainTimeoutMs, runDrainStartSteps,
} from '@/services/shutdown-drain.service.js';
import { listenWithGuard, resolveBindWindowMs } from '@/services/listen-with-guard.service.js';
import { createServerBackgroundLifecycle } from '@/services/server-background-lifecycle.service.js';
import { createCredentialFileWatcher } from '@/services/credential-file-watcher.service.js';
import { createSourceVersionHealthMiddleware } from '@/services/source-version.service.js';
import { runConnectorCredentialRetentionAtStartup } from '@/modules/connectors/connector-user-grant.production.js';
import {
    authorizeRuntimeProviderExecution,
    isPermissionReconciliationFatal, processAlive, reconcileRuntimePermissionExecutions,
} from '@/modules/execution-permissions/runtime-gateway.js';
import { createHostContainment } from '@/modules/execution-permissions/index.js';

import { ATTACHMENT_MAX_FILES } from '../shared/attachment-limits.js';
import { HARNESS_AVAILABILITY_CHANGED_KIND } from '../shared/harness-availability.contract.js';
import { getConnectableHost } from '../shared/networkHosts.js';
import {
    readActivationStageTimings, readBootstrapActivationAction, verifyBootstrappedRuntime,
} from '../scripts/lib/source-update-activation.mjs';
import { tryCommonGitDir } from '../scripts/git-control-root.mjs';
import { recordLiveGeneration } from '../scripts/lib/live-generation-record.mjs';
import { adoptionMayCarry, bootCarryProof } from './services/dependency-carry-context.js';
import { createUpdateRuntimeOrchestrator } from '../scripts/lib/update-runtime-orchestrator.mjs';
import { bootstrapLegacy144HostCapability } from '../scripts/lib/update-runtime-capability.mjs';
import { readReleaseActivationAction } from '../scripts/lib/update-release-layout-activation.mjs';
import { compareNassajReleaseVersions, isNassajReleaseVersion } from '../shared/release-version-policy.js';
import { recordOidPairApplicationServing } from '../scripts/oid-control-capsule.mjs';
import { prepareClientPublicationAssets } from '../scripts/lib/client-publication-archive.mjs';
import { verifyAssetClosure } from '../scripts/lib/client-publication-artifacts.mjs';
import { settleReleaseUpdateWaiter } from '../scripts/lib/client-publication-control.mjs';

import { bodyParserErrorResponse } from './middleware/global-body-limits.js';
import { findAppRoot, getModuleDir } from './utils/runtime-paths.js';
import { runCodexBootProbes } from './modules/providers/list/codex/codex-boot-probes.js';
import { acquireCodexLaunchIdentity } from './shared/codex-executable.js';
import { checkBundledCageBwrap } from './services/isolation/provider-cage.js';
import { recordCageDatabase } from './services/isolation/provider-cage-database.js';
import { claudeGrantOwnDirEnabled, enforceGrantMarginAtBoot } from './services/isolation/claude-grant-own-dir.js';
import { syncAgyPluginsAtBoot } from './services/isolation/agy-member-plugin.js';
import { admitCredentialTurn } from './services/isolation/credential-gate.js';
import { contextGuard } from './modules/context-guard/index.js';
import { clientIp } from './utils/client-ip.js';
import { isTrustedOrigin, multiAccountSwitchingEnabled, trustedOriginPolicy } from './utils/trusted-origin.js';
import { corsAllowedOrigins } from './config/cors-origins.js';
import { serverPort } from './config/server-port.js';
import { sanitizeAttachmentName, resolveCollisionFreeDest } from './utils/attachment-helpers.js';
import {
    openReadableProjectFile, isProjectSecretFileAt, deletionRemovesProjectSecret, DEPENDENCY_DIR_NAME,
    isResolvedPathInsideRootReal, pathHasGitDirSegment,
} from './utils/path-guard.js';
import {
    SECRET_FILE_AUDIT_ACTION,
    buildSecretFileAuditEntry,
    isSecretFileConfirmed,
    SECRET_FILE_DENIED_AUDIT_ACTION,
    sendSecretFileAdminOnly,
    sendSecretFileConfirmationRequired,
    sendSecretFileTooLarge,
    shouldAuditSecretFileDenial,
} from './utils/secret-file-access.js';
import {
    classifySecretPath,
    findForbiddenProjectRootReason,
    isSecretPath,
} from '@/shared/secret-path-guard.js';
import { handleImageUpload } from './services/image-upload.js';
import { sanitizeSvg } from './services/svg-sanitizer.js';
import { createChatImagesRouter } from './routes/chat-images.js';
import { createDocumentSharesMount, createDocumentSharesRouter } from './routes/document-shares.js';
import { applyRawFileResponseHeaders } from './utils/raw-file-response-headers.js';
import { applyFileEtag } from './utils/file-etag.js';
import { protectedRootAccess, sendUncachedJson } from './services/protected-root-access.js';
import { createProtectedRootUnlockRouter } from './routes/protected-root-unlock.js';
import { guardedFileText, sendNotARegularFile } from './utils/guarded-file-text.js';
import { createSessionShareManagementMount } from './routes/session-shares.js';
import {
    cancelChatMentionRetries, configureInternalChatSessionAccess, configureNotificationSockets,
    configurePersonNoteBroadcast, createInternalSessionChatRouter, createMentionableRouter, createNotificationsRouter,
    createPersonNotesRouter, installChatMentionHooks, isInternalChatReady, isMainChatMentionsReady,
    isMentionNotificationsReady, isPersonNotesReady, notificationRealtime, personNotePromptRefusal,
    sweepUnresolvedChatMentions,
} from './modules/internal-session-chat/index.js';
import { createDocumentSharesStore } from './modules/database/document-shares.js';
import { createDocumentShareVerifier } from './services/document-share-auth.js';
import { createSessionShareRuntime } from './services/session-share-runtime.js';
import { isShareableDocument, saveSharedDocumentAtomically } from './services/document-share-files.js';
import {
    OVERLAY_FILE_WRITE_AUDIT_ACTION,
    buildOverlayFileWriteAuditEntry,
    rebaseRequestedPath,
    resolveSessionFileRoot,
} from './services/session-file-root.js';
import { findSessionOverlayWorkspace } from './modules/session-workspaces/index.js';
import { isDirectLocalRequest } from './utils/direct-local-request.js';
import { createAssistantImagesRouter, deriveAllowedRoots, defaultScratchpadBases, defaultTmpBases, sessionOverlayEvidence } from './routes/assistant-images.js';
import {
    queryClaudeSDK,
    spawnClaudeSideQuery,
    abortClaudeSDKSession,
    authorizeClaudeTurnStop,
    isClaudeSDKSessionActive,
    findClaudePeerSteerTarget,
    isSessionEngineSwitchBlocked,
    getActiveClaudeSDKSessions,
    getDrainBlockingClaudeSessions,
    ghostDetachEnabled,
    releaseScheduledWakeupHoldsForDrain,
    startBackgroundHoldProofForDrain,
    getScheduledWakeupHoldPids,
    releaseNativeHoldsOnRelayTransition,
    resolveToolApproval,
    getPendingApprovalsForSession,
    cancelAllPendingApprovals,
    reconnectSessionWriter,
    isSessionPrimarySocketAlive,
    attachClaudeSDKSession,
} from './claude-sdk.js';
import {
    queryCodex,
    abortCodexSession,
    isCodexSessionActive,
    getActiveCodexSessions,
    countCodexRuns,
} from './openai-codex.js';
import { findCodexPeerSteerTarget } from './modules/providers/list/codex/codex-steer-adapter.js';
import { spawnCodexSideQuery } from './services/codex-app-server.js';
import {
    spawnAntigravity,
    abortAntigravitySession,
    isAntigravitySessionActive,
    isAntigravityConversationActive,
    getActiveAntigravitySessions,
    attachAntigravitySession,
} from './agy-cli.js';
import {
    spawnOpenCode,
    abortOpenCodeSession,
    isOpenCodeSessionActive,
    getActiveOpenCodeSessions,
} from './opencode-cli.js';
import {
    getProviderRunsOwnedByUser,
    getProviderRunsOwnedByWriter,
    getProviderRunWriter,
    isProviderRunOwnershipCurrent,
    isProviderRunRegistrationCurrent,
} from './services/session-process-monitor.js';
import {
    spawnGlm,
    abortGlmSession,
    isGlmSessionActive,
    getActiveGlmSessions,
} from './glm-cli.js';
import {
    spawnDsh,
    abortDshSession,
    isDshSessionActive,
    countDshRuns,
    getActiveDshSessions,
    stopDshProcesses,
} from './modules/providers/list/dsh/dsh-acp-runtime.js';
import {
    resolveParityPermission,
    pendingParityPermissions,
    cancelAllParityPermissions,
} from './services/permission-parity/parity-permissions.js';
import { warnDshPathOverride } from './modules/providers/list/dsh/dsh-launch.js';
import { sweepStaleDshLocalRuns } from './modules/providers/list/dsh/dsh-local-layer.js';
import sessionManager from './sessionManager.js';
import {
    stripAnsiSequences,
    normalizeDetectedUrl,
    extractUrlsFromText,
    shouldAutoOpenUrlFromOutput,
} from './utils/url-detection.js';
import { createRateLimiter } from './middleware/rate-limit.js';
import { enforceFrameSrcPolicy } from './middleware/frame-src-csp.js';
import gitRoutes, { configureGitSharedWriterAccess } from './routes/git.js';
import authRoutes from './routes/auth.js';
import { warnOnOwnerOidcLinks } from './services/oidc-owner-link-check.js';
import { applySsoBootPolicy, assertSsoApiKeyGateRegistered } from './services/sso-lifecycle.service.js';
// ADR-194 D6: loading the SSO state model registers the API key gate; the boot
// sequence asserts it (assertSsoApiKeyGateRegistered) before serving.
import './services/sso-config.service.js';
import adminRoutes from './routes/admin.js';
import credentialGrantsRoutes from './routes/credential-grants.js';
import credentialsRoutes, { credentialDefaultsRouter } from './routes/credentials.js';
import credentialSharingRoutes from './routes/credential-sharing.js';
import cursorRoutes from './routes/cursor.js';
import projectBoardRoutes from './routes/project-board.js';
import commandsRoutes from './routes/commands.js';
import settingsRoutes, { getBrandingHandler } from './routes/settings.js';
import agentRoutes from './routes/agent.js';
import projectModuleRoutes from './modules/projects/projects.routes.js';
import projectStatsRoutes from './modules/projects/project-stats.routes.js';
import { connectorsOAuthCallbackRoutes, connectorsRoutes } from './modules/connectors/index.js';
import { voiceRoutes } from './modules/voice/index.js';
import userRoutes from './routes/user.js';
import githubRoutes from './routes/github.js';
import systemRoutes, {
    executeActionRowAs, findSourceUpdateActivation, reconcileStrandedActivationJobs, reconcileSupersededQueuedSourceUpdates,
    recordHandoffDrainMark,
    isServerActionRestartInFlight, readSourceHead, setUpdateRouteHooks,
} from './routes/system.js';
import { createUpdateJobAbandoner, isSafeRestartProcessRunning, settleSourceUpdateJobRows } from './services/update-job-abandon.js';
import { createActiveJobInspector, createLatestReleaseMemo, createUpdateJobReplacer } from './services/update-job-replace.js';
import { replaceFields, replaceUpdateJob } from './routes/update-job-replace.js';
import { abandonFields, createAbandonUpdateJobHandler, toActiveUpdateJobPayload } from './routes/update-job-abandon.js';
import {
    createUpdateAutoActivator, resolveAutoActivateIdleDebounceMs, resolveScheduledUpdateWindowMs,
    hasCurrentUpdateConsent,
} from './services/update-auto-activator.js';
import { createUpdateJobLog } from './services/update-job-log.js';
import terminalsRoutes from './routes/terminals.js';
import {
    attachStandaloneTerminalSocket,
    writeStandaloneTerminalInput,
    resizeStandaloneTerminal,
    detachStandaloneTerminalSocket,
    terminateStandaloneTerminalsForUser,
    terminateAllStandaloneTerminalsForUpdate,
} from './services/standalone-terminals/standalone-terminal-registry.js';
import { createCloseTerminalsHandler } from './routes/update-close-terminals.js';
import providerRoutes from './modules/providers/provider.routes.js';
import { CLAUDE_HOME_READY } from './modules/providers/list/claude/claude-projects-roots.js';
import { startResourceMonitor } from './services/maintenance-resources.js';
import { runFunctionalChecks } from './services/maintenance-selfcheck.js';
import { startMaintenanceMonitor } from './modules/providers/harness-update/maintenance-monitor.js';
import maintenanceNotifications from './routes/maintenance-notifications.js';
import harnessUpdateRoutes from './modules/providers/harness-update/harness-update.routes.js';
import sessionSteerRoutes from './modules/session-steer/steer.routes.js';
import {
    startHarnessSnapshotPruneScheduler,
    stopHarnessSnapshotPruneScheduler,
} from './modules/providers/harness-update/scheduler.js';
import { startSsoAttestationSweep } from './services/sso-attestation-sweep.js';
import { ssoAttestationFresh } from './services/sso-attestation.js';
import { reconcileHarnessSnapshots } from './modules/providers/harness-update/boot-reconcile.js';
import { reconcileOpenCodeServeSurvivors } from './modules/providers/list/opencode/adapter/gen2/serve.js';
import { startVendorKeyMigrationSweep } from './modules/providers/services/vendor-key-migration.runtime.js';
import { logUnresolvedHarnessBinaries, resolveHarnessBinary } from './shared/harness-binaries.js';
import governancePreferencesRoutes from './modules/providers/governance-preferences.routes.js';
import { harnessFilesRoutes } from './modules/harness-files/index.js';
import { createHarnessAvailabilityRouter } from './modules/harness-availability/harness-availability.routes.js';
import { createCodexTransportRouter } from './modules/providers/list/codex/codex-transport.routes.js';
import { isHarnessTurnedOffByOwner, sessionProviderOrLegacy } from './modules/harness-availability/index.js';
import { getKnownValueService, startModelRedactionBundle } from './services/model-redaction/known-value-runtime.js';
import { readRedactionPolicy } from './services/model-redaction/claude-redaction-gate.js';
import modelRedactionRoutes from './routes/model-redaction.js';
import { createModelRedactionWarningRouter } from './routes/model-redaction-warning.js';
import { auditRunRedactionWarning } from './services/model-redaction/session-warning.js';
import participantsRoutes from './modules/providers/participants.routes.js';
import { createSessionPermissionFenceRouter } from './modules/providers/session-permission-fence.routes.js';
import { readSessionTokenUsage } from './modules/providers/services/session-token-usage.service.js';
import { providerModelsService } from './modules/providers/services/provider-models.service.js';
import { scheduledCredentialOf } from './modules/providers/services/session-credential.service.js';
import workflowSupervisorLaunchRoutes, { configureLaunchRunAudit } from './modules/workflow-supervisor/launch.route.js';
import { ensureBackgroundTasksWatcher } from './modules/workflow-supervisor/background-tasks-watcher.service.js';
import {
    hostedTurnSupervisor, HOSTED_TURN_SUPERVISOR_OWNER_ID,
} from './modules/turn-supervisor/hosted-turn-supervisor.service.js';
import {
    cliTurnSupervisor, CLI_TURN_SUPERVISOR_OWNER_ID,
} from './modules/turn-supervisor/cli-turn-supervisor.service.js';
import { createTurnSupervisorLifecycle } from './modules/turn-supervisor/lifecycle.js';
import { createTurnCheckpointMaintenance } from './modules/turn-checkpoints/index.js';
import { scheduleCodexLeaseBootReclaim } from './modules/providers/list/codex/codex-helpers-lease.js';
import { initializeDatabase, closeConnection, getConnection, messageCoordinationDb, sessionCreationDb, projectsDb, sessionsDb, participantsDb, appConfigDb, pendingServerActionsDb, sessionOutcomesDb, sourceUpdateJobsDb, hashSourceUpdateIdempotencyKey, sourceUpdateRequestFingerprint, isSourceUpdateLeaseOwnerAlive, scheduledMessagesDb, credentialRegistryDb, userDb, auditLogDb, closedSessionsDb, canAccessProject, canAccessRegisteredProjectPath, captureWorkspaceTopologyFence, isWorkspaceTopologyFenceCurrent, describePlatformModeVisibilityRisk, isProjectMembershipEnforced, DEVICE_COOKIE, getHardDeleteReadiness, isSecureDeleteActive, isSchemaGroupUnavailableError, schemaCatchupStatus } from './modules/database/index.js';
import { installProcessFatalHandlers } from './services/process-fatal-handlers.js';
import { onSessionOutcomeChange } from './modules/websocket/services/session-outcome.service.js';
import { broadcastSessionOutcome } from './modules/websocket/services/presence.service.js';
import {
    handleProjectAccessLost,
    isWorkspacePathStillAllowed,
} from './modules/websocket/services/project-membership-revocation.service.js';
import { onProjectAccessLost } from './modules/projects/services/project-access-events.js';
import { recordUnaddedLaunchers } from './modules/projects/services/project-launcher-record.service.js';
import { loadProjectVisibilityMode } from './modules/projects/services/project-visibility.service.js';
import { inadmissiblePathError, isFolderOpenForProject } from './modules/projects/services/project-management.service.js';
import { isProjectTargetWritable } from './modules/projects/services/project-path-write.service.js';
import { refuseTargetWrite, sendProjectWriteRefusal } from './utils/project-write-response.js';
import { createProjectVisibilityRouter } from './modules/projects/project-visibility.routes.js';
import { wireAgyAcpLifecycle } from './modules/providers/list/antigravity/agy-acp-lifecycle.js';
import { agyBinaryIdentity, isAgyAcpEnabled, shutdownAgyAcp } from './modules/providers/list/antigravity/agy-acp-runner.js';
import { prewarmAgyRunPolicy } from './modules/providers/list/antigravity/agy-run-policy.js';
import { stopCodexSdkRetries } from './modules/providers/list/codex/codex-sdk-relay.js';
import { stopCodexAppServerRuns } from './modules/providers/list/codex/codex-app-server-run.js';
import { isProjectVisible, coerceUserId } from './modules/projects/index.js';
import { filterBrowsableWorkspaceDirs, isWorkspaceDirBrowsable } from './modules/projects/services/workspace-browse-visibility.service.js';
import { configureWebPush } from './services/vapid-keys.js';
import { createPrestageCandidateBuilder, createSourceUpdater, createUpdateReadinessCheck, defaultGitCheckoutProbe, defaultSourceUpdateControlRoot, evaluateUpdateStorage, publicStorageFigures, resolveUpdateHostCapability, runFile, sourceUpdateErrorPayload } from './services/source-updater.js';
import { createPrestageSlot } from './services/update-prestage-slot.js';
import { createUpdatePrestager, readFreeBytes, readMemAvailableBytes, releasePolicyRequiresVerification, verifySignedReleasePort } from './services/update-prestager.js';
import { createServerQuiescenceReader, createSourceAttachRestartIssuer, createSourceAttachService } from './services/source-attach-operation.js';
import { attachFetchDeadlineMs, createAttachGit } from '../scripts/lib/release-branch-attach.mjs';
import { systemResourceSampler } from '@/services/system-resource-sampler.service.js';
import { createSourceUpdateWorker, durableReceiptFile, gateMetricsForTransaction } from './services/source-update-worker.js';
import { recordActivatedStageTimings } from './services/update-activation-timing.js';
import { createUpdateDeferralScheduler } from './services/update-deferral-scheduler.js';
import {
    deriveAutomaticReturn, deriveUpdateJobActivationIdleAt, deriveUpdateJobAutomaticReturn, deriveUpdateJobDeferral, deriveUpdateJobFailure, deriveUpdateJobPollHint,
    deriveUpdateJobPrestage, deriveUpdateJobScheduledDueSoon, deriveUpdateJobTimeline,
} from './services/update-job-snapshot.js';
import { mountNodeOverlay } from './services/node-overlay-static.js';
import { mountPublicContent } from './services/public-content-static.js';
import { resolvePublicPageContentRoot } from './services/public-page-agent-guidance.js';
import { loadNodeEnvAllowlist } from './lib/node-env-allowlist.js';
import { notifyReminderDue, notifyUserIfEnabled, createNotificationEvent, updateQueuedEvent } from './services/notification-orchestrator.js';
import { createReleaseDiscovery } from './services/release-discovery.js';
import { createGitTagReleaseDiscovery } from './services/git-tag-release-discovery.js';
import { createUpdatePreflight, preflightResponse } from './services/update-preflight.js';
import { resolveReleaseSource } from './services/release-source-config.js';
import { buildPendingAction } from './services/server-actions.js';
import { sendFailedUpdatePage } from './services/failed-update-page.js';
import { resolveDegraded } from './services/health-degraded.js';
import { readRuntimeIdentity } from './services/runtime-identity.js';
import { assertLegacyTransitionAllowed, requireStartupAdmission, confirmStartupServing } from './bootstrap-startup-context.js';
import { finishDesktopPreparation, onDesktopStop, reportDesktopRefusal, serveDesktopActivity } from './platform/desktop-launcher-channel.js';
import { boundDesktopDrain, desktopHealthFields, desktopHostMiddleware, desktopProfileActive, isDesktopHostAccepted, refuseDesktopServiceAction, refuseDesktopUpdate } from './platform/desktop-profile.js';
import { platformHealthFields, unsupportedCapabilities } from './platform/capabilities.js';
import { createUpdateMaintenanceGate } from './services/update-maintenance-gate.js';
import { pruneSourceUpdateCandidates } from './services/source-update-candidate-retention.js';
import { startDbBackupScheduler, dbBackupHealth } from './services/db-backup-scheduler.js';
import { resolveLeftoverSettings } from './services/update-leftover-retention.js';
import {
    publicUpdateWriters, readUpdateWriters, startSourceUpdateWriters, startWhenUpdateWritersEnabled,
    updateWritersRefusal,
} from './services/source-update-writer-guard.js';
import { acquireApplicationWriterLease, applicationWriterLeaseMiddleware, installLocalUpdateRouteLeases, onWriterActivity, runOutsideWriterContext, summarizeOpenTerminals, TERMINAL_WRITER_KINDS, withLocalUpdateWriterLease } from './services/update-writer-lease.js';
import { createClientPublicationStaticMiddleware, createClientManifestHandler } from './services/client-publication-static.js';
import { createSharePageRouter, publicAssetCors } from './services/share-page.js';
import { resolveHostUpdateMode, setLocalUpdateRuntimeIdentity, localUpdateActivationJobs, ensureLocalUpdateAction,
    getLocalUpdatePolicyCapability } from './services/local-preview-server-control.js';
import { getBrandingTitle } from './services/branding-config.js';
import {
    getServerRuntimeAttestation,
    reconcileOidControlJournalAtStartup,
} from './services/preview-runtime-attestation.js';
import { ensureOwnerBootstrapped } from './services/bootstrap-owner.service.js';
import { enforcePlatformIsolationGuard } from './services/platform-isolation-guard.service.js';
import { enforceDockerSockBootGuard } from './services/isolation/docker-sock-boot-guard.js';
import { resolveSecurityPosture } from './services/isolation/security-posture.js';
import { configureSessionCredentialBroadcast } from './services/isolation/session-credential-pin.js';
import {
    attachmentUploadErrorResponse, checkAttachmentRequestSize, createAttachmentUploadLimiter, readAttachmentLimit,
} from './services/attachment-limits.js';
import {
    buildTempUploadMulter as buildStagedMulter, resolveUploadStagingRoot,
} from './services/temp-upload-multer.js';
import { resolveDatabaseFilePath } from './modules/database/database-path.js';
import { validateApiKey, authenticateToken, authenticateDeviceCookieIfPresent, authenticateWebSocket, authenticateDeviceWebSocket, liveDeviceSession, requireRole, roleSatisfies, JWT_SECRET } from './middleware/auth.js';
import { recordAuthRejection } from './middleware/auth-rejection-audit.js';
import { IS_PLATFORM } from './constants/config.js';
import { c } from './utils/colors.js';
import { createStepTimer } from './utils/update-step-timing.js';
import { createPostListenTasks } from './services/post-listen-tasks.js';
import { clearActivationProgress, markActivationProgress } from './services/activation-progress.js';


const __dirname = getModuleDir(import.meta.url);
// The server source runs from /server, while the compiled output runs from /dist-server/server.
// Resolving the app root once keeps every repo-level lookup below aligned across both layouts.
const APP_ROOT = findAppRoot(__dirname);
// ADR-156 §3.4 step 1 (owner decision 8): load the code-defined, non-secret
// allowlist (TMPDIR only) from config/node.env BEFORE any spawn, filling only
// keys the live environment left unset. This is what makes safe-restart alone
// enough to carry TMPDIR=/var/tmp on a node whose saved pm2 env lacked it.
loadNodeEnvAllowlist({ configPath: path.join(APP_ROOT, 'config', 'node.env') });
const PROCESS_STARTED_AT = new Date().toISOString();
const SERVER_RUNTIME_ATTESTATION = getServerRuntimeAttestation();
reconcileOidControlJournalAtStartup(APP_ROOT, SERVER_RUNTIME_ATTESTATION);
const installMode = fs.existsSync(path.join(APP_ROOT, '.git')) ? 'git' : 'npm';
const UPDATE_CONTROL_ROOT = typeof process.env.NASSAJ_UPDATE_CONTROL_ROOT === 'string'
    && process.env.NASSAJ_UPDATE_CONTROL_ROOT
    ? path.resolve(process.env.NASSAJ_UPDATE_CONTROL_ROOT)
    : null;
const UPDATE_CAPABILITY_FILE = typeof process.env.NASSAJ_UPDATE_CAPABILITY_FILE === 'string'
    && process.env.NASSAJ_UPDATE_CAPABILITY_FILE
    ? path.resolve(process.env.NASSAJ_UPDATE_CAPABILITY_FILE)
    : UPDATE_CONTROL_ROOT ? path.join(UPDATE_CONTROL_ROOT, 'UPDATE_RUNTIME_CAPABILITY.json') : null;
if (process.env.NASSAJ_ENABLE_LEGACY_144_BRIDGE === '1' && UPDATE_CONTROL_ROOT
    && UPDATE_CAPABILITY_FILE && !fs.existsSync(UPDATE_CAPABILITY_FILE)
    && process.env.NASSAJ_DEPLOY_ROOT && process.env.NASSAJ_NODE_INSTANCE_ID) {
    try {
        bootstrapLegacy144HostCapability({
            authorization: 'legacy-1.44-to-artifact-runtime-v2',
            deployRoot: process.env.NASSAJ_DEPLOY_ROOT,
            artifactRoot: path.join(APP_ROOT, 'dist-server'), projectRoot: APP_ROOT,
            controlRoot: UPDATE_CONTROL_ROOT, capabilityFile: UPDATE_CAPABILITY_FILE,
            nodeInstanceId: process.env.NASSAJ_NODE_INSTANCE_ID,
        });
    } catch (error) {
        // A missing/invalid/previously-used bridge stays fail-closed. Never
        // mutate or recreate an existing marker during ordinary startup.
        console.error('[update] legacy 1.44 capability bridge refused:', error.message);
    }
}
const evaluateUpdateReadiness = createUpdateReadinessCheck();
let updateHostCapability = resolveUpdateHostCapability({ appRoot: APP_ROOT });
// A malformed NASSAJ_RELEASE_SOURCE must not crash the boot in a restart loop
// (ADR-141, ت3): disable the update capability with a readable blocker instead
// of letting the updater/discovery constructors throw at import.
let releaseSourceInvalid = false;
try {
    // The installer's TOFU pin is read here and nowhere else (ADR-156 هـ.3): the
    // same place the capability is decided, before the updater and discovery are
    // constructed, so no half-cycle ever runs with two release-source identities.
    resolveReleaseSource(process.env, { lockPath: path.join(APP_ROOT, 'config', 'release-source.lock.json') });
} catch (error) {
    releaseSourceInvalid = true;
    const blockedReasonCode = /^release_source_lock_(?:mismatch|invalid)$/.test(error.message)
        ? error.message : 'invalid_release_source';
    updateHostCapability = Object.freeze({
        ready: false, protocol: null, runtimeStrategy: 'unsupported', jobStrategy: null,
        blockedReasonCode,
    });
    console.error(blockedReasonCode === 'release_source_lock_mismatch'
        ? `[update] NASSAJ_RELEASE_SOURCE (${error.configuredIdentity}) contradicts the installed pin `
            + `(${error.pinnedIdentity}); update capability disabled. Settle which repository owns this node's `
            + 'releases, then run the governed safe restart.'
        : '[update] NASSAJ_RELEASE_SOURCE is invalid; update capability disabled. '
            + `Set it to a credential-free GitHub repository URL, then run the governed safe restart: ${error.message}`);
}
// ADR-276 D2: the installer updates the desktop edition. The same switch leaves the updater, its
// worker, the discovery and the auto-activator unbuilt.
const desktopProfile = desktopProfileActive();
if (desktopProfile) {
    releaseSourceInvalid = true;
    updateHostCapability = Object.freeze({
        ready: false, protocol: null, runtimeStrategy: 'unsupported', jobStrategy: null,
        blockedReasonCode: 'desktop_update_managed',
    });
}
const sourceVersionHealthMiddleware = createSourceVersionHealthMiddleware(path.join(APP_ROOT, 'package.json'));
// ADR-216: the release-branch re-attach service; built below once the gate and
// the restart queue exist. /health reads its two booleans.
let sourceAttachService = null;
const PREVIEW_LEDGER_NAME = 'nassaj-local-preview-ledger-v1.json';
// Resolved lazily through the common Git dir: in a linked worktree `.git` is a file.
let previewLedgerPath = null;
const resolvePreviewLedgerPath = () => {
    if (previewLedgerPath) return previewLedgerPath;
    const directory = tryCommonGitDir(APP_ROOT);
    if (directory) previewLedgerPath = path.join(directory, PREVIEW_LEDGER_NAME);
    return previewLedgerPath;
};
const readBuildIdFile = (file, field = 'buildId') => {
    try {
        const value = JSON.parse(fs.readFileSync(file, 'utf8'))?.[field];
        return /^[a-f0-9]{64}$/.test(value || '') ? value : null;
    } catch {
        return null;
    }
};
const readPreviewLedger = () => {
    try {
        const value = JSON.parse(fs.readFileSync(resolvePreviewLedgerPath(), 'utf8'));
        return value?.schemaVersion === 1 ? value : null;
    } catch {
        return null;
    }
};
const countGovernedActiveSessions = () => [
    getActiveClaudeSDKSessions,
    getActiveAntigravitySessions,
    getActiveOpenCodeSessions,
    getActiveGlmSessions,
].reduce((total, getSessions) => total + getSessions().length, 0) + countCodexRuns() + countDshRuns();
// ADR-241 D4 (B-1880): the hard-delete busy check reads the same live registries as
// /health. DSH runs expose only a count and tmux CLI sessions no registry (L-a).
for (const [name, getter] of [
    ['claude', getActiveClaudeSDKSessions], ['codex', getActiveCodexSessions],
    ['antigravity', getActiveAntigravitySessions], ['opencode', getActiveOpenCodeSessions], ['glm', getActiveGlmSessions],
]) {
    registerActiveSessionSource(name, () => getter()
        .map((entry) => (typeof entry === 'string' ? entry : entry?.id))
        .filter((id) => typeof id === 'string'));
}
// B-1056 (ADR-156 WI-2). A queued restart row carries the owner's consent for
// ONE specific package: its job, transaction, activation identity and release
// commit. When a NEW update job reaches the same build fingerprint and finds a
// row from a DIFFERENT job, rebinding that row would launder consent, so it is
// never rebound. It may only be settled as 'superseded' — and only once its own
// job can no longer act on it: a job in one of these states is over and will
// never restart anything. 'activated' is deliberately absent; that job's restart
// is still legitimately owed.
//
// ت-2 — the UNBOUND row stays a refusal. A row on this fingerprint that names
// no job, or names a job no longer in the database, is NOT treated as
// abandoned: nothing proves who consented to it or whether its execution is
// still coming, and superseding it on a guess is the same consent laundering
// by another route. Those rows need an operator, so the refusal stands and is
// recorded under its own code rather than disappearing into the boolean the
// updater sees.
//
// getQueuedByActionType returns pending AND failed rows, so more than one may
// sit on the same fingerprint; the loop is bounded so a repository bug can
// never spin here.
const SAME_GENERATION_SUPERSEDE_PASSES = 8;
const SUPERSEDABLE_UPDATE_JOB_STATES = new Set([
    // 'cancelled' (T-1730 W6/W8, ADR-156 §3.3): an owner-cancelled deferral is a
    // clean terminal state whose bound restart row, if any, may be superseded.
    'failed', 'rolled_back', 'superseded', 'manual_recovery_required', 'cancelled',
]);
/** null when the row may be superseded; otherwise the distinct refusal code. */
const restartRowConflictCode = (row) => {
    if (!row?.sourceUpdateJobId) return 'restart_row_unbound';
    const job = sourceUpdateJobsDb.getById(row.sourceUpdateJobId);
    if (!job) return 'restart_row_unbound';
    return SUPERSEDABLE_UPDATE_JOB_STATES.has(job.state) ? null : 'restart_row_bound_to_live_job';
};
const isRestartRowAbandoned = (row) => restartRowConflictCode(row) === null;
const queueSourceUpdateRestart = async ({ expectedServerBuildId, reason, transactionId, sourceUpdateJobId, activationIdentitySha256, releaseCommit }) => {
        const built = buildPendingAction({
            actionType: 'safe-restart', reason, requestedBy: 'system-update', expectedServerBuildId,
        });
        if (!built.ok) return false;
        // The updater's contract here is a bare boolean, so every refusal would
        // otherwise reach the owner as one opaque `restart_queue_failed`. The
        // distinct code is recorded instead of lost (ت-2).
        const refuse = (code, conflictingActionId = null) => {
            auditLogDb.record('server_action_queue_refused', {
                metadata: { code, expectedServerBuildId, sourceUpdateJobId, conflictingActionId },
            });
            return false;
        };
        pendingServerActionsDb.supersedeOtherGenerations('safe-restart', expectedServerBuildId);
        const boundToThisJob = (row) => row.sourceUpdateJobId === sourceUpdateJobId
            && row.sourceUpdateTransactionId === transactionId
            && row.activationIdentitySha256 === activationIdentitySha256
            && row.releaseCommit === releaseCommit;
        // Bounded: each pass settles one row, so the queue cannot grow under us.
        for (let pass = 0; pass < SAME_GENERATION_SUPERSEDE_PASSES; pass += 1) {
            const existing = pendingServerActionsDb.getQueuedByActionType('safe-restart', expectedServerBuildId);
            if (!existing) break;
            if (boundToThisJob(existing)) return true;
            const conflict = restartRowConflictCode(existing);
            if (conflict) return refuse(conflict, existing.id);
            // CAS-guarded (ت-1): a claim may have turned the row 'executing'
            // since it was read, and settling it then would erase a live
            // attempt. A lost race is a refusal, never an overwrite.
            if (pendingServerActionsDb.supersedeQueued(
                existing.id, `superseded_by_job:${sourceUpdateJobId}`,
            ) !== 1) return refuse('restart_row_supersede_lost_race', existing.id);
        }
        const remaining = pendingServerActionsDb.getQueuedByActionType('safe-restart', expectedServerBuildId);
        if (remaining) return refuse('restart_row_queue_not_drained', remaining.id);
        const sourceBound = {
            ...built.value,
            sourceUpdateJobId,
            sourceUpdateTransactionId: transactionId,
            activationIdentitySha256,
            releaseCommit,
        };
        if (pendingServerActionsDb.insert(sourceBound) === 1) return true;
        // Deduped against a row inserted concurrently. Only a row with this
        // job's full identity may be adopted; anything else is another job's
        // consent and is refused rather than reused.
        const raced = pendingServerActionsDb.getQueuedByActionType('safe-restart', expectedServerBuildId);
        if (raced && boundToThisJob(raced)) return true;
        return refuse('restart_row_raced_identity_mismatch', raced?.id ?? null);
};
// T-2024 S3 (ADR-207): set below once its dependencies exist; the job path
// reads it at job time to abort a running prestage before it builds.
let updatePrestager = null;
const updateNassajSource = releaseSourceInvalid ? null : createSourceUpdater({
    appRoot: APP_ROOT,
    activeSessionCount: countGovernedActiveSessions,
    queueRestartAction: queueSourceUpdateRestart,
    removeRestartAction: async ({ expectedServerBuildId }) => {
        const queued = pendingServerActionsDb.getQueuedByActionType('safe-restart', expectedServerBuildId);
        if (queued) pendingServerActionsDb.markSuperseded(queued.id, 'source_changed_after_staging');
        return true;
    },
    // B-1264: read at job time; SERVER_RUNTIME_IDENTITY is set later during startup.
    loadedRuntimeCommit: () => SERVER_RUNTIME_IDENTITY.runtimeCommit,
    // ADR-207 §3.4: the job wins; a running prestage is aborted and discarded first.
    yieldPrestage: async () => (updatePrestager ? updatePrestager.abortForJob() : true),
    // T-2024 S4 (ADR-207 §3.5): a ready slot for exactly this release is adopted
    // instead of rebuilt; the identity key includes this process's build id.
    prestageAdoption: () => updatePrestager?.adoptionPort() ?? null,
    builderBuildId: () => SERVER_BUILD_ID_LOADED_AT_STARTUP,
    // ADR-257 §1 (S8): advisory at adoption; the plan before the gate decides.
    adoptionCarry: ({ manifest, serverDirectory }) => adoptionMayCarry({
        jobs: sourceUpdateJobsDb, projectRoot: APP_ROOT, manifest, serverDirectory,
    }),
    redactionPolicy: readRedactionPolicy,
});
// git-checkout-v2 discovers a release from git tags via the node's own git
// credentials (so a private source works), not the credential-free GitHub API
// which cannot read a private repository; the artifact path keeps the
// asset-required API discovery (ADR-141, T-1569). A disabled capability (invalid
// release source) leaves discovery unbuilt.
// ADR-253: the memo remembers the latest discovered version for the job
// snapshots' `replaceable` field; `discover` keeps the discovery contract.
const updateLatestRelease = createLatestReleaseMemo(releaseSourceInvalid ? null
    : updateHostCapability.jobStrategy === 'git-checkout-v2'
    ? createGitTagReleaseDiscovery({ appRoot: APP_ROOT })
    : createReleaseDiscovery());
const updateReleaseDiscovery = updateLatestRelease.discover;
const UPDATE_JOB_RECEIPT_ROOT = path.join(
    UPDATE_CONTROL_ROOT || defaultSourceUpdateControlRoot(APP_ROOT),
    'job-receipts',
);
// T-1768: the live terminal log of each job, beside its receipts, so it
// survives the restart that activates the release.
const updateJobLog = createUpdateJobLog({
    root: path.join(path.dirname(UPDATE_JOB_RECEIPT_ROOT), 'job-logs'), appRoot: APP_ROOT,
});
const updateLayoutOptions = {
        deployRoot: process.env.NASSAJ_DEPLOY_ROOT,
        projectRoot: APP_ROOT,
        artifactRoot: path.join(APP_ROOT, 'dist-server'),
        controlRoot: UPDATE_CONTROL_ROOT,
        capabilityFile: UPDATE_CAPABILITY_FILE,
        nodeInstanceId: process.env.NASSAJ_NODE_INSTANCE_ID,
};
// The release-layout orchestrator is artifact-runtime-v2 only. A git-checkout-v2
// host is ready without it, so gate on the job strategy, not on `ready` — else
// inspectCapability() below would fail and demote the git capability (ADR-141).
let updateRuntimeOrchestrator = updateHostCapability.jobStrategy === 'release-layout-v2' ? createUpdateRuntimeOrchestrator({
    layoutOptions: updateLayoutOptions,
    listRuntimeReferences: () => sourceUpdateJobsDb.listRuntimeReferences(),
}) : null;
if (updateRuntimeOrchestrator) {
    try {
        updateRuntimeOrchestrator.inspectCapability();
    } catch (error) {
        updateHostCapability = Object.freeze({
            ready: false, protocol: null, runtimeStrategy: 'unsupported', jobStrategy: null,
            blockedReasonCode: typeof error?.code === 'string' ? error.code : 'release_layout_not_ready',
        });
        updateRuntimeOrchestrator = null;
    }
}
const sourceUpdateWorker = releaseSourceInvalid || process.env.NASSAJ_UPDATE_MODE === 'local-main' ? null : createSourceUpdateWorker({
    resolveRelease: updateReleaseDiscovery,
    jobLog: updateJobLog,
    // B-1585: a stranded job re-claimed after an out-of-band install of its
    // own target settles as superseded instead of rebuilding and restarting.
    loadedRuntimeCommit: () => SERVER_RUNTIME_IDENTITY.runtimeCommit,
    // T-2024 S0 (ADR-207): wake the auto-activator once the job is queued
    // rather than at its next 30 s poll; its gates and single-flight still rule.
    afterRestartQueued: ({ autoActivate }) => { if (autoActivate) updateAutoActivator?.wake(); },
    // ADR-156 ت-3: the gate owns the downtime window, so the receipt reads the
    // measurement from it rather than guessing at one. ADR-252 S0: only the
    // window of the job's OWN transaction, never the previous job's.
    readGateMetrics: ({ transactionId } = {}) => {
        try {
            return gateMetricsForTransaction(
                createUpdateMaintenanceGate({ projectPath: APP_ROOT }).readPublicStatus(), transactionId);
        } catch { return null; }
    },
    runUpdate: async (job, release, context) => {
        if (job.strategy === 'git-checkout-v2') {
            return updateNassajSource(job.expected_version, { jobId: job.id, ...context });
        }
        if (job.strategy !== 'release-layout-v2' || !updateRuntimeOrchestrator) {
            throw Object.assign(new Error('release_layout_unavailable'), { code: 'release_layout_unavailable' });
        }
        const artifactWriter = await createUpdateMaintenanceGate({projectPath:APP_ROOT}).acquireWriterLease({kind:'artifact-seal'});
        try {
        const layout = updateRuntimeOrchestrator.inspectCapability();
        const generationId = `release-${release.releaseId}-${release.commit.slice(0, 12)}`;
        if (job.state === 'candidate_sealed') {
            const action = readReleaseActivationAction({ layout, jobId: job.id });
            if (action.generationId !== generationId || action.commit !== release.commit) {
                throw Object.assign(new Error('sealed_release_identity_mismatch'), { code: 'sealed_release_identity_mismatch' });
            }
            context.beforeQueue({
                transaction_id: generationId, release_commit: action.commit,
                archive_sha256: action.archiveSha256, source_tree_sha256: action.sourceTreeSha256,
                expected_server_build_id: action.serverBuildId,
                expected_client_build_id: action.clientBuildId,
                activation_identity_sha256: action.activationIdentitySha256,
            });
            context.assertFence();
            const queued = await queueSourceUpdateRestart({
                expectedServerBuildId: action.serverBuildId,
                reason: `Activate governed Nassaj release ${release.version}`,
                transactionId: generationId, sourceUpdateJobId: job.id,
                activationIdentitySha256: action.activationIdentitySha256,
                releaseCommit: action.commit,
            });
            context.assertFence();
            if (!queued) throw Object.assign(new Error('restart_queue_failed'), { code: 'restart_queue_failed' });
            return {
                transactionId: generationId, commit: action.commit,
                archiveSha256: action.archiveSha256, sourceTreeSha256: action.sourceTreeSha256,
                expectedServerBuildId: action.serverBuildId, expectedClientBuildId: action.clientBuildId,
                activationIdentitySha256: action.activationIdentitySha256,
            };
        }
        const source = resolveReleaseSource(process.env);
        const expected = {
            repo: `${source.owner}/${source.repo}`, releaseId: release.releaseId,
            tag: release.tagName, version: release.version, commit: release.commit,
            name: release.assetName, assetSize: release.assetSize,
            assetSha256: release.assetSha256, generationId, jobId: job.id,
        };
        const upstream = {
            id: release.releaseId, tag_name: release.tagName,
            assets: [{ id: release.assetId, name: release.assetName, state: 'uploaded', size: release.assetSize }],
        };
        const extracted = await updateRuntimeOrchestrator.downloadAndExtractExactAsset({
            release: upstream, expected,
            destination: path.join(layout.releasesRoot, generationId), context,
        });
        const sealed = await updateRuntimeOrchestrator.sealGeneration({
            staging: extracted.staging, identity: extracted.identity, context,
        });
        const facts = {
            transaction_id: generationId, release_commit: release.commit,
            archive_sha256: extracted.identity.archiveSha256,
            source_tree_sha256: extracted.identity.sourceTreeSha256,
            expected_server_build_id: extracted.identity.serverBuildId,
            expected_client_build_id: extracted.identity.clientBuildId,
            activation_identity_sha256: sealed.action.activationIdentitySha256,
        };
        context.beforeQueue(facts);
        context.assertFence();
        const queued = await queueSourceUpdateRestart({
            expectedServerBuildId: extracted.identity.serverBuildId,
            reason: `Activate governed Nassaj release ${release.version}`,
            transactionId: generationId, sourceUpdateJobId: job.id,
            activationIdentitySha256: sealed.action.activationIdentitySha256,
            releaseCommit: release.commit,
        });
        context.assertFence();
        if (!queued) throw Object.assign(new Error('restart_queue_failed'), { code: 'restart_queue_failed' });
        return {
            transactionId: generationId, commit: release.commit,
            archiveSha256: extracted.identity.archiveSha256,
            sourceTreeSha256: extracted.identity.sourceTreeSha256,
            expectedServerBuildId: extracted.identity.serverBuildId,
            expectedClientBuildId: extracted.identity.clientBuildId,
            activationIdentitySha256: sealed.action.activationIdentitySha256,
        };
        } finally { artifactWriter.release(); }
    },
    receiptRoot: UPDATE_JOB_RECEIPT_ROOT,
    beforeWorkerClaim: updateRuntimeOrchestrator
        ? (context) => updateRuntimeOrchestrator.beforeWorkerClaim(context)
        : () => undefined,
    afterTerminal: updateRuntimeOrchestrator
        ? (context) => updateRuntimeOrchestrator.afterTerminal(context)
        : () => undefined,
});

// ── T-1730 W8: declared session-deferral wiring (ADR-156 §3.3) ───────────────
// The maximum an owner-deferred update may wait for idle: 24 h by default, in
// the range [1, 72]; an out-of-range or unparseable value falls back to 24 h.
// The deadline stored on the row is absolute, so it survives a restart.
const DEFER_MAX_HOURS = (() => {
    const raw = Number(process.env.NASSAJ_UPDATE_DEFER_MAX_HOURS);
    return Number.isFinite(raw) && raw >= 1 && raw <= 72 ? raw : 24;
})();
const DEFER_MAX_MS = DEFER_MAX_HOURS * 60 * 60 * 1000;

// The command-board safe-restart gate as a read-only session counter (ADR-156
// §3.3, M2). It shells out to `bash safe-restart.sh --json`, which walks /proc
// for the server's descendants (PTY shells, orphan CLIs the in-process counter
// never sees) and returns { sessionCount }. Exit codes: 0=safe, 3=live work,
// 6=live sessions, 4=not in PM2, 2=read/config error. Any non-zero exit or bad
// parse FAIL-CLOSES to a blocking count so "both counters zero" can never be
// satisfied on missing data. It is only consulted when the in-process counter
// already reads zero, so the /proc walk is bounded.
const SAFE_RESTART_GATE_SCRIPT = [
    path.join(APP_ROOT, 'dist-server', 'scripts', 'safe-restart.sh'),
    path.join(APP_ROOT, 'scripts', 'safe-restart.sh'),
].find((candidate) => { try { return fs.existsSync(candidate); } catch { return false; } })
    || path.join(APP_ROOT, 'scripts', 'safe-restart.sh');
const GATE_READ_TIMEOUT_MS = 30_000;
const readGateSessionCount = () => new Promise((resolve) => {
    let child;
    try {
        child = spawnChildProcess('bash', [SAFE_RESTART_GATE_SCRIPT, '--json'],
            { cwd: APP_ROOT, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    } catch {
        resolve({ count: 1, reason: 'gate_unavailable' });
        return;
    }
    let stdout = '';
    let settled = false;
    const finish = (outcome) => { if (settled) return; settled = true; clearTimeout(timer); resolve(outcome); };
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', () => {}); // drain so the pipe cannot stall the child
    const timer = setTimeout(() => {
        try { if (child.pid) process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
        finish({ count: 1, reason: 'gate_timeout' });
    }, GATE_READ_TIMEOUT_MS);
    timer.unref?.();
    child.on('error', () => finish({ count: 1, reason: 'gate_unavailable' }));
    child.on('close', (code) => {
        let sessionCount = null;
        try {
            const parsed = JSON.parse(stdout);
            if (Number.isSafeInteger(parsed?.sessionCount)) sessionCount = parsed.sessionCount;
        } catch { /* malformed payload fail-closes below */ }
        if (code === 0) return finish({ count: 0, reason: null });
        const count = Number.isSafeInteger(sessionCount) && sessionCount > 0 ? sessionCount : 1;
        const reason = code === 6 ? 'live_sessions'
            : code === 3 ? 'live_work'
            : code === 4 ? 'not_in_pm2'
            : 'gate_error';
        finish({ count, reason });
    });
});

// Adapter from the scheduler's single-object audit call onto auditLogDb.record's
// (action, { userId, metadata }) shape. Carries only job identity, never PII.
const deferralAudit = {
    record: ({ action, resource, resourceId, userId, ...rest }) =>
        auditLogDb.record(action, { userId: userId ?? undefined, metadata: { resource, resourceId, ...rest } }),
};

const updateDeferralScheduler = releaseSourceInvalid || process.env.NASSAJ_UPDATE_MODE === 'local-main' ? null : createUpdateDeferralScheduler({
    jobs: sourceUpdateJobsDb,
    countGovernedActiveSessions,
    readGateSessionCount,
    // Capability loss is worker-independent: a parked job on a node that can no
    // longer update fails with a named code instead of blocking every future
    // update forever (M7).
    isReleaseSourceInvalid: () => !updateHostCapability.ready || !updateHostCapability.jobStrategy,
    wakeWorker: () => { try { void sourceUpdateWorker?.processOne?.()?.catch?.(() => {}); } catch { /* best-effort kick */ } },
    // The single owner push when a deferred job reaches restart_queued (M3): the
    // command-board confirmation stays human; this only tells the owner it is
    // ready, over the existing web-push channel.
    notifyOwner: ({ userId, ...alert }) => notifyUserIfEnabled({ userId, event: updateQueuedEvent(alert) }),
    // B-2284: consent still valid and no refusal that needs the owner again.
    activatesByItself: (job) => updateAutoActivator !== null && hasCurrentUpdateConsent(sourceUpdateJobsDb, job)
        && updateAutoActivator.statusFor(job.id)?.terminal !== true,
    auditLog: deferralAudit,
    // ADR-252 §E: auto-activate jobs use the short configurable debounce; manual jobs keep 30 s.
    autoActivateIdleDebounceMs: resolveAutoActivateIdleDebounceMs(),
});

// T-928: mtime of the client bundle entry captured ONCE at process startup.
// `build:client` rewrites dist/index.html on disk while the server process
// keeps running. Comparing this frozen baseline to the current mtime on each
// /health probe detects "new frontend on disk, old backend still running"
// without any semver comparison (nassaj-dev keeps package.json version static
// between client-only builds). A 2-second tolerance absorbs filesystem clock
// jitter. Returns null when the file is absent (tsx dev mode without a prior
// build) so the caller knows not to flag a false positive.
const CLIENT_BUNDLE_PATH = path.join(APP_ROOT, 'dist', 'index.html');
const CLIENT_BUILD_ID_PATH = path.join(APP_ROOT, 'dist', 'version.json');
const CLIENT_BUILD_ID_AT_STARTUP = readBuildIdFile(CLIENT_BUILD_ID_PATH);
const CLIENT_BUNDLE_MTIME_AT_STARTUP = (() => {
    try {
        return fs.statSync(CLIENT_BUNDLE_PATH).mtimeMs;
    } catch {
        return null; // no dist/ yet (e.g. tsx dev without a prior build)
    }
})();
// The SERVER build — the only artefact a restart actually reloads. `dist/` is
// served from disk, so a client build is live the moment it lands and needs a
// browser reload at most. `dist-server/` is loaded into THIS process's memory at
// boot, so a newer one on disk is genuinely not running yet.
//
// Why this distinction exists (measured 2026-07-27): restartRequired was keyed on
// the CLIENT bundle, so every `build:client` lit the "restart required" banner,
// whose Execute button (B-193) performs a full drain+restart — cutting live
// sockets and orphaning in-flight approvals to deploy something that was already
// live. Seven restarts in one hour, five of them traced to that button. A prompt
// must ask for the action that fixes the condition it reports.
const SERVER_BUILD_PATH = path.join(APP_ROOT, 'dist-server', 'server', 'index.js');
const SERVER_PROVENANCE_PATH = path.join(APP_ROOT, 'dist-server', 'BUILD_PROVENANCE.json');
const SERVER_BUILD_ID_LOADED_AT_STARTUP = __dirname === path.join(APP_ROOT, 'dist-server', 'server')
    ? readBuildIdFile(SERVER_PROVENANCE_PATH)
    : null;
/**
 * ADR-156 WI-6 (T-1718). The human identity of the build this process actually
 * LOADED. Frozen at startup — a running process never changes the bytes it
 * loaded — and shared with the authenticated /api/system/runtime-identity route
 * so the public and private answers can never disagree.
 */
const SERVER_RUNTIME_IDENTITY = readRuntimeIdentity(APP_ROOT);
setLocalUpdateRuntimeIdentity({ serverLoadedOid: SERVER_RUNTIME_IDENTITY.runtimeCommit,
    serverLoadedBuildId: SERVER_BUILD_ID_LOADED_AT_STARTUP, clientBuildIdServed: CLIENT_BUILD_ID_AT_STARTUP }, () => readBuildIdFile(CLIENT_BUILD_ID_PATH));
const OID_PAIR_BOOTSTRAP = globalThis[Symbol.for('nassaj.oidPair.bootstrapAdmission.v1')] || null;
const SERVER_BUILD_MTIME_AT_STARTUP = (() => {
    try {
        return fs.statSync(SERVER_BUILD_PATH).mtimeMs;
    } catch {
        return null; // running from source (tsx dev) — nothing to compare
    }
})();
const MAX_FILE_UPLOAD_SIZE_MB = 200;
const MAX_FILE_UPLOAD_SIZE_BYTES = MAX_FILE_UPLOAD_SIZE_MB * 1024 * 1024;
const MAX_FILE_UPLOAD_COUNT = 20;
// The per-file cap for agent attachment uploads is an owner setting read per
// request (services/attachment-limits.js), separate from MAX_FILE_UPLOAD_SIZE_BYTES.
const MAX_ATTACHMENT_COUNT = ATTACHMENT_MAX_FILES;

console.log('SERVER_PORT from env:', process.env.SERVER_PORT);

// ---------------------------------------------------------------------------
// Last-resort process error handlers.
//
// The server had NONE. Any throw inside an event listener (a child-process
// 'close'/'error' callback, a stream handler, a timer) bypasses every route
// try/catch and, unhandled, kills the process — taking every live provider
// session with it. These two handlers exist to make such a failure DIAGNOSABLE,
// not to paper over it. Registered before anything else can throw.
//
// Deliberate asymmetry (documented so it is not "fixed" into fail-open later):
//
//  * uncaughtException — LOG then EXIT. The exception escaped every recovery
//    point, so the process state is unknown and possibly corrupt; continuing
//    would be fail-open. This is also Node's own default behaviour, so the
//    outcome is unchanged (PM2 restarts us) — what we add is a full structured
//    record of WHY, plus a best-effort DB close so the WAL is checkpointed
//    instead of left behind by an abrupt death.
//
//  * unhandledRejection — LOG ONLY. A rejected promise is almost always one
//    failed request path, not corrupt global state, and since Node 15 the
//    default is to crash the whole server for it. Downgrading that to a loud
//    log is the deliberate trade: one broken request instead of every session
//    on the box. It is NOT swallowed — the reason and stack are recorded.
// ---------------------------------------------------------------------------
installProcessFatalHandlers({ closeUniversalConversationShadowRuntime, closeConnection });

let privateSecurityReady = false;
let normalAdmissionReady = false;
const app = express();
app.locals.authorizeProviderExecution = authorizeRuntimeProviderExecution;
const requestMaintenanceGate = createUpdateMaintenanceGate({ projectPath: APP_ROOT });
if (desktopProfile) {
    app.use(desktopHostMiddleware(serverPort()));
    app.use('/api/system/update', refuseDesktopUpdate);
    app.use('/api/system/pending', refuseDesktopServiceAction);
}
app.use((req, res, next) => {
    const admission = requireStartupAdmission();
    const localHealthReady = privateSecurityReady && (Boolean(OID_PAIR_BOOTSTRAP) || normalAdmissionReady);
    if (process.env.NASSAJ_UPDATE_MODE === 'local-main'
        && (req.path === '/health' ? !localHealthReady : !normalAdmissionReady)) {
        return res.status(503).json({ code: 'startup_admission_pending' });
    }
    if (admission && (req.path === '/health' ? !privateSecurityReady : (admission.phase !== 'serving' || !normalAdmissionReady))) {
        return res.status(503).json({ code: 'startup_admission_pending' });
    }
    if (req.path === '/health') return next();
    try {
        const status = requestMaintenanceGate.readPublicStatus();
        if (!status.gateClosed) {
            // Confirmation owns no request lease: its detached executor obtains EX
            // only after identity/owner validation, never while awaiting this response.
            const localConfirmation = req.method === 'POST' && /^\/api\/system\/update\/local\/[1-9][0-9]*\/confirm$/.test(req.path);
            if (process.env.NASSAJ_UPDATE_MODE === 'local-main' && !localConfirmation) {
                return applicationWriterLeaseMiddleware('http-request')(req, res, next);
            }
            return next();
        }
        // ADR-283 §3.6: a person opening the site after a failed update gets words, not JSON.
        if (sendFailedUpdatePage(req, res, requestMaintenanceGate.readFailedUpdate)) return undefined;
        return res.status(503).json({ error: 'Source update maintenance in progress', code: 'source_update_maintenance' });
    } catch {
        return res.status(503).json({ error: 'Source update maintenance state unavailable', code: 'source_update_maintenance_unavailable' });
    }
});
const server = http.createServer(app);

// B-239: 502 متقطّع من cloudflared ("EOF" / "connection reset by peer" على
// 127.0.0.1:3004 بينما العملية حيّة). السبب: عدم تطابق مهلة الإبقاء. يحتفظ
// cloudflared بحوض اتصالات أصل خاملة (keepAliveConnections: 10) لمدة
// keepAliveTimeout: 90s ويعيد استخدامها، بينما افتراضي Node هو 5s فقط. فإن
// كتب cloudflared طلباً في اتصال أغلقه Node للتوّ رأى EOF وأعاد 502 للمتصفح.
// القاعدة: مهلة الأصل يجب أن تتجاوز مهلة الوسيط، وheadersTimeout يتجاوزها.
server.keepAliveTimeout = 95_000;
server.headersTimeout = 100_000;

const universalConversationShadowCoreResolver = createUniversalConversationShadowCoreResolver({
    coercePrincipalId: coerceUserId,
    getSession: (sessionId) => {
        const session = sessionsDb.getSessionById(sessionId);
        return session && {
            sessionId: session.session_id,
            provider: session.provider,
            projectPath: session.project_path,
        };
    },
    getProjectByPath: (projectPath) => {
        const project = projectsDb.getProjectPath(projectPath);
        return project && { projectId: project.project_id };
    },
    isSessionParticipant: (sessionId, principalId) =>
        participantsDb.isParticipant(sessionId, principalId),
    isProjectWritable: (projectId, principalId) =>
        projectsDb.isProjectWritableByUser(projectId, principalId),
    onLookupFailure: (phase, error) => {
        console.warn(`[universal-conversation-shadow] ${phase} lookup failed closed`, {
            code: error?.code ?? error?.name ?? 'UNKNOWN',
        });
    },
});

// Single WebSocket server that handles chat, shell, and plugin proxy paths.
let chatDependencies;
const wss = createWebSocketServer(server, {
    verifyClient: {
        isPlatform: IS_PLATFORM,
        isHostAccepted: (req) => isDesktopHostAccepted(req, serverPort()),
        canAcceptApplications: () => normalAdmissionReady && !requestMaintenanceGate.readPublicStatus().gateClosed,
        authenticateWebSocket,
        authenticateDeviceWebSocket,
        deviceSessionsEnabled: multiAccountSwitchingEnabled,
        deviceSessionLive: liveDeviceSession,
        // Cross-boundary collaborators injected from the composition root so the
        // websocket module never imports middleware/utils across the boundary
        // (eslint-plugin-boundaries). T-182 auth_rejected auditing on the WS path.
        jwtSecret: JWT_SECRET,
        recordRejection: recordAuthRejection,
        clientIp,
        ssoAttestationFresh,
        // ADR-163 amendment 1 (D1): the shared env-derived allowlist; never
        // Host or X-Forwarded-Proto, which any peer can set.
        isTrustedOrigin,
    },
    chat: (chatDependencies = {
        acquireWriterLease: (kind) => acquireApplicationWriterLease(kind, { waitMs: 100 }),
        // ADR-243 §4: person-addressed sends are notes, refused before any provider check.
        personNoteGuard: personNotePromptRefusal,
        authorizeProviderExecution: authorizeRuntimeProviderExecution,
        universalConversationShadow: universalConversationShadowHook,
        authorizeUniversalConversationShadow: universalConversationShadowCoreResolver.authorize,
        attestUniversalConversationLegacySession: universalConversationShadowCoreResolver.attest,
        queryClaudeSDK,
        queryCodex,
        spawnAntigravity,
        spawnOpenCode,
        spawnGlm,
        spawnDsh,
        abortDshSession,
        isDshSessionActive,
        resolveParityPermission,
        pendingParityPermissions,
        // ADR-152 A1 §3.5: refuse a turn with no linked credential before anything starts.
        admitCredentialTurn,
        // T-1801 M5: an admitted turn audits its redaction warnings (never throws).
        auditRunRedactionWarning,
        // T-2087 / ADR-223: refuse a pinned model too small for the conversation.
        contextGuard,
        hostedTurnSupervisor,
        cliTurnSupervisor,
        // Authoritative provider lookup for resumed sessions. Routing must follow
        // the provider persisted in the DB, not the client-chosen message type,
        // so an antigravity session is never resumed through the Claude SDK.
        getSessionProvider: (sessionId) => {
            if (!sessionId) {
                return null;
            }
            try {
                const row = sessionsDb.getSessionById(sessionId);
                return row?.provider ?? null;
            } catch (error) {
                console.error('[ERROR] getSessionProvider lookup failed:', error?.message || error);
                return null;
            }
        },
        // T-881: read-only /btw side query (SDK fork of the live session).
        spawnClaudeSideQuery,
        spawnCodexSideQuery,
        // T-1090: promote a finished /btw exchange into a real session by
        // branching the transcript on disk (no model call, no quota).
        forkSessionFromSideQuery,
        // Branch a normal conversation from a selected persisted assistant reply.
        forkSessionAtMessage,
        abortClaudeSDKSession,
        // ADR-219 P2 (T-2208): a member's Stop parks the session's relayed messages; the
        // returned undo runs when the Stop stopped nothing (qa L2).
        parkPeerDeliveries: (sessionId) => parkPeerRowsAfterHumanStop(sessionId),
        // ADR-280: a member's next accepted turn releases them, on every harness.
        releasePeerDeliveries: (sessionId, principal, startedAt) => { releaseParkedPeerRowsForTurn(sessionId, principal, startedAt); },
        authorizeClaudeTurnStop,
        // B-213: display and STOP for a CLI that outlived the previous server.
        orphanRuns: orphanRunControl,
        abortCodexSession,
        abortAntigravitySession,
        abortOpenCodeSession,
        abortGlmSession,
        getProviderRunsOwnedByWriter,
        getProviderRunWriter,
        isProviderRunOwnershipCurrent,
        // B-1327: user-level revocation (disable/delete/role downgrade).
        getProviderRunsOwnedByUser,
        isProviderRunRegistrationCurrent,
        resolveToolApproval,
        isClaudeSDKSessionActive,
        isCodexSessionActive,
        isAntigravitySessionActive,
        isOpenCodeSessionActive,
        isGlmSessionActive,
        reconnectSessionWriter,
        isPrimarySocketAlive: isSessionPrimarySocketAlive,
        sendSessionAgentsSnapshot,
        attachAntigravitySession,
        attachClaudeSDKSession,
        getPendingApprovalsForSession,
        getActiveClaudeSDKSessions,
        getActiveCodexSessions,
        getActiveAntigravitySessions,
        getActiveOpenCodeSessions,
        getActiveGlmSessions,
    }),
    shell: {
        acquireWriterLease: (kind, holder) => acquireApplicationWriterLease(kind, { waitMs: 100, holder }),
        getSessionById: (sessionId) => sessionManager.getSession(sessionId),
        stripAnsiSequences,
        normalizeDetectedUrl,
        extractUrlsFromText,
        shouldAutoOpenUrlFromOutput,
    },
    // T-938 (ADR-063): standalone-terminal registry bound at the composition
    // root so the websocket module never imports across the module boundary.
    terminal: {
        attachSocket: attachStandaloneTerminalSocket,
        writeInput: writeStandaloneTerminalInput,
        resizeTerminal: resizeStandaloneTerminal,
        detachSocket: detachStandaloneTerminalSocket,
        // B-1327: disable/delete/admin downgrade ends the user's terminals.
        terminateForUser: terminateStandaloneTerminalsForUser,
    },
});

// ADR-252 S5: an edited, cancelled or failed scheduled message may lift the
// auto-activator's scheduled hold (a delivered one ends with its turn's lease).
const SCHEDULED_HOLD_LAPSE_ACTIONS = new Set([
    'scheduled_message_updated', 'scheduled_message_cancelled', 'scheduled_message_failed',
]);
/** Called only after boot, once updateAutoActivator is initialised. */
function noteScheduledHoldLapse() {
    try { updateAutoActivator?.noteActivity('ended'); } catch { /* wake-up hint only */ }
}

const scheduledMessagesService = createScheduledMessagesService({
    repository: scheduledMessagesDb,
    getActiveUser: (userId) => userDb.getUserById(userId),
    getSessionProvider: (sessionId) => sessionsDb.getSessionById(sessionId)?.provider,
    sessionExists: (sessionId) => Boolean(sessionsDb.getSessionById(sessionId)),
    canWriteSession: (sessionId, userId) => isSessionWritableByUser(sessionId, userId),
    // ADR-243 §4 (M1): person-addressed texts are rejected at create/edit and failed at dispatch.
    personNoteCheck: personNotePromptRefusal,
    // ADR-273 M5: a scheduled message keeps the credential decided when it was scheduled.
    credentialAtCreation: scheduledCredentialOf,
    audit: (action, metadata, userId) => {
        auditLogDb.record(action, { userId, metadata });
        if (SCHEDULED_HOLD_LAPSE_ACTIONS.has(action)) noteScheduledHoldLapse();
    },
    // B-1390: resolves at provider acceptance, not at the end of the turn, so a
    // long turn in one session no longer blocks every other due message.
    dispatch: createScheduledTurnDispatcher({
        canWriteProject: isProjectPathWritableByUser,
        getSession: (sessionId) => sessionsDb.getSessionById(sessionId),
        hasCredentialPin: (sessionId, userId) => credentialRegistryDb.hasPin(sessionId, userId),
        // A real writer preserves the normal mirror fan-out and durable outcome
        // side effects; its primary sink is intentionally inert because this
        // server-owned turn has no originating browser socket.
        createWriter: (userId, sessionId) => {
            const writer = new WebSocketWriter({ readyState: 1, send() {} }, userId);
            if (sessionId) writer.setSessionId(sessionId);
            return writer;
        },
        // B-1394 (H1): the spawn is the guard's last step; after a drain stopped the
        // queue it refuses, and the row is refunded instead of launched.
        dispatchProviderCommand: (messageType, data, writer, userId, principal, sourceSessionId) => (
            scheduledMessagesService.guardTurnLaunch(sourceSessionId, () => dispatchProviderCommand(
                messageType, data, writer, chatDependencies, userId, principal,
            ))
        ),
        isAcceptanceFrame: isModelActivityFrame,
        // Held for the whole turn (parity with interactive `provider-turn`), so
        // a source update waits for a running scheduled turn instead of racing it.
        acquireWriterLease: (kind) => acquireApplicationWriterLease(kind, { waitMs: 100 }),
    }),
});

// ADR-219 S1 (T-2072): the cross-session relay. Peer rows are delivered by a resume
// turn through the same provider dispatch as scheduled messages, under the run user's
// internal-service principal (`peer-message:<id>`); nothing runs until start().
// T-2212 (owner 2026-12-14): delivered directly (no hold, no approval). T-2276 (owner
// 2026-12-23): only a member added to the target's project may send; the turn runs on his account.
const peerRelayDispatcher = createPeerRelayRuntime({
    // T-2276: a relayed turn that outlived the last server is still running: its row waits for its end.
    isSessionRunLive: (sessionId) => isClaudeSDKSessionActive(sessionId) || orphanRunControl.isAlive(sessionId),
    // ADR-219 P2 live steer (T-2208): a row may join the target's running turn.
    findSteerTarget: (sessionId) => findClaudePeerSteerTarget(sessionId),
    resolveClaudeBinary: () => resolveHarnessBinary('claude'),
    ledgerCostUsd: async (sessionId, userId) => {
        const cost = await sessionCostService.getSessionCost(sessionId, userId);
        return cost.available ? cost.totalUsd : null;
    },
    canReadSession: isSessionVisibleToUser,
    isProjectMember: isSharedSessionWriter,
    // T-2262: the running/idle mark of ListAgents, for every harness the server can probe.
    sessionRunning: (sessionId, provider) => probeSessionLiveness(sessionId, provider),
    notifySession: (sessionId, serialized) => { broadcastToSessionMirrors(sessionId, serialized); },
    activeMemberCount: () => userDb.getActiveUserCount(),
    getUser: (userId) => userDb.getUserById(userId),
    createWriter: (userId, sessionId) => {
        const writer = new WebSocketWriter({ readyState: 1, send() {} }, userId);
        writer.setSessionId(sessionId);
        return writer;
    },
    dispatchProviderCommand: (messageType, data, writer, userId, principal) => dispatchProviderCommand(
        messageType, data, writer, chatDependencies, userId, principal,
    ),
    acquireWriterLease: (kind) => acquireApplicationWriterLease(kind, { waitMs: 100 }),
    runOutsideWriterContext,
    // A hosted supervision cell would run the wrapper as ordinary text: refuse delivery there.
    isUnsupportedPath: () => hostedTurnSupervisor.enabled({ provider: 'claude', mode: 'chat' }) === true,
    // The wall-clock cap of a delivery turn stops it like the user's STOP.
    abortSession: (sessionId, turnKey) => abortClaudeSDKSession(sessionId, null, turnKey),
    // ADR-280: live App Server turns with a bound relay can take messages before they finish.
    codex: {
        isLive: isCodexSessionActive, abort: (sessionId, turnKey) => abortCodexSession(sessionId, null, turnKey), steer: findCodexPeerSteerTarget,
        resolveBinary: () => acquireCodexLaunchIdentity().executablePath,
        isUnsupportedPath: () => cliTurnSupervisor.enabledCell({ provider: 'codex', mode: 'chat' }) === true,
    },
    // ADR-280: and OpenCode sessions, on the store of the member they run for.
    opencode: {
        isLive: isOpenCodeSessionActive, abort: abortOpenCodeSession, resolveBinary: resolveOpenCodeBinaryPath,
        isUnsupportedPath: () => cliTurnSupervisor.enabledCell({ provider: 'opencode', mode: 'chat' }) === true,
    },
    // ADR-280: and Antigravity sessions, in the home of the member they run for.
    antigravity: {
        // `agy -p` survives a killed server (B-213): until it ends, its conversation is still busy.
        isLive: (sessionId) => isAntigravityConversationActive(sessionId) || orphanRunControl.isAlive(sessionId),
        abort: abortAntigravitySession,
        resolveBinary: () => resolveHarnessBinary('antigravity'),
        isUnsupportedPath: () => cliTurnSupervisor.enabledCell({ provider: 'antigravity', mode: 'chat' }) === true,
    },
});

// Make WebSocket server available to routes
app.locals.wss = wss;

// B-103 (ADR-053, T-821): background-task badge watcher. FLAG-GATED — a no-op
// when WORKFLOW_SUPERVISOR is OFF, so this is byte-identical to before until the
// flag is set. The app watches the (separate) supervisor's on-disk state and fans
// a `background-tasks-updated` signal to WS clients, mirroring project-board's
// watch+broadcast. Fail-safe: never throws into boot.
try {
    ensureBackgroundTasksWatcher(wss);
} catch (backgroundTasksWatcherError) {
    console.error('background-tasks watcher init failed:', backgroundTasksWatcherError);
}

// CORS — restrict to known production and development origins.
// Set ALLOWED_ORIGINS (comma-separated) in .env to add further origins without
// code changes.  Falls back to a safe default list when the variable is absent.
// This middleware must remain before all route mounts.
//
// DEPLOYMENT ORIGINS ARE CONFIGURATION, NOT CODE: the built-in defaults below are
// localhost only. Every public origin this instance is served on (a tunnel or
// reverse-proxy hostname) belongs in ALLOWED_ORIGINS in .env — deployment-specific
// hostnames must never be hardcoded here.
//
// REVIEWED AND DELIBERATELY LEFT AS-IS (2026-07-25 security pass). Two items
// were flagged — the `!origin` allowance and the localhost entries surviving in
// production — and both were kept, because tightening them buys ~nothing here
// while risking the live tunnels (which have already caused multi-hour outages
// when the request path changed):
//
//  1. `credentials: true` is NOT set on this middleware, so a browser never
//     attaches ambient credentials to a cross-origin CORS request. Bearer JWT is
//     the default credential; the cookie identities that do exist (the
//     `__Host-` device session under MULTI_ACCOUNT_SWITCHING and the forced
//     password-change cookie) are `SameSite=Lax`, used same-origin only, and
//     every cookie mutation is gated by the trusted-origin allowlist plus a
//     CSRF token (server/utils/trusted-origin.ts, ADR-163 amendment 1). Device
//     sessions stay off unless every explicit trusted origin is listed here.
//  2. `!origin` covers every non-browser caller: curl, the /health probe that
//     scripts/safe-restart.sh polls, and server-to-server calls. Rejecting them
//     would break the restart gate, and it protects nothing: an attacker who
//     can omit the Origin header is not using a victim's browser.
//  3. The localhost entries are only reachable by code already running on this
//     host (which has far better options), and direct http://localhost:3004 use
//     by the operator is same-origin — it needs no CORS grant at all.
//
// If this is ever revisited, the safe order is: drop the localhost entries
// behind NODE_ENV first, verify both tunnels, and only then reconsider (1).
// Defaults and ALLOWED_ORIGINS parsing live in server/config/cors-origins.ts,
// shared with the trusted-origin policy's CORS alignment check.
const _corsAllowedOrigins = corsAllowedOrigins();
// Evaluate the trusted-origin policy at boot so its warnings (invalid origin,
// unconfigured allowlist, CORS mismatch, flag disabled) are logged once now.
trustedOriginPolicy();

// ADR-196 (T-1970): read-only session share links. The public read is mounted
// BEFORE the global cors(): the sandboxed viewer has an opaque origin
// (`Origin: null`) and needs an explicit wildcard preflight answer, which the
// allow-list cors() would otherwise swallow. Management routes authenticate
// themselves (Bearer JWT, or the device cookie through the bridge), outside authenticateToken.
const sessionShareRuntime = createSessionShareRuntime({
    verifyUser: createDocumentShareVerifier(userDb, JWT_SECRET),
    audit: (action, userId, metadata) => auditLogDb.record(action, { userId, metadata }),
    writer: applicationWriterLeaseMiddleware('session-share-write'),
    withWriter: async (operation) => {
        const lease = await acquireApplicationWriterLease('session-share-background', { waitMs: 100 });
        try { return operation(); } finally { lease.release(); }
    },
    publicOrigin: process.env.NASSAJ_PUBLIC_ORIGIN,
    deviceCookieName: DEVICE_COOKIE,
    deviceCookiesEnabled: multiAccountSwitchingEnabled,
});
app.use(sessionShareRuntime.publicHandler);
// ADR-205 (T-2013): live read-link guest routes (/api/share-view/*), same
// position: after admission/maintenance, before cors() and every auth layer.
app.use(sessionShareRuntime.shareViewHandler);

app.use(cors({
  origin: (origin, callback) => {
    // Allow non-browser tool calls (e.g. curl, server-to-server) that send no Origin.
    if (!origin) return callback(null, true);
    if (Array.isArray(_corsAllowedOrigins) && _corsAllowedOrigins.includes(origin)) {
      return callback(null, true);
    }
    // Disallowed origin: deny CORS *gracefully* — never throw here.
    // Passing an Error to this callback forwards it to the global error handler,
    // turning EVERY request that carries an `Origin` header into a 500 — including
    // the app loading its own same-origin assets (browsers send `Origin` on
    // `<script crossorigin>` / `<link crossorigin>` fetches), which bricks boot and
    // produces an infinite reload loop. The spec-correct behavior is to simply omit
    // the `Access-Control-Allow-Origin` header and let the request proceed: the
    // browser enforces the cross-origin read policy itself, while same-origin
    // requests (which never need the header) keep working.
    return callback(null, false);
  },
  exposedHeaders: ['X-Refreshed-Token'],
}));
// T-2200: no app-wide body parser. authenticateToken (and the other credential
// checks) parse the bounded JSON/urlencoded body after the credential verified;
// the few routes that need a body before any credential carry parsePublicBody
// explicitly (pinned by routes/body-after-auth.acceptance.test.ts).

// ---------------------------------------------------------------------------
// Baseline security response headers.
//
// The app previously shipped NO global security headers: neither the API, nor
// express.static, nor the SPA shell carried nosniff / anti-framing / HSTS.
// Written by hand on purpose — helmet would be a new dependency, and this wave
// is not allowed to touch package.json.
//
// Registered here, before every route mount AND before both express.static
// mounts, so one middleware covers the API, the static assets and the SPA
// fallback alike. Per-route headers set later (e.g. the locked-down CSP on
// /branding/:name) still win, because they are set on the same response object
// afterwards; the Report-Only header below uses a DIFFERENT header name, so it
// never collides with them.
// ---------------------------------------------------------------------------

// Report-Only FIRST, deliberately: a blocking CSP on a live production tunnel
// is exactly the kind of change that bricks the UI, and the app legitimately
// uses blob: URLs (plugin modules are imported as blobs, media preview builds
// blob URLs) plus ws:/wss: for chat. Report-Only never blocks anything — it
// only surfaces violations in the browser console — so this can be tuned
// against real traffic and promoted to an enforcing `Content-Security-Policy`
// header in a later, separately verified change.
const CSP_REPORT_ONLY_POLICY = [
    "default-src 'self'",
    "base-uri 'self'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    // Vite output plus the blob: module imports the plugin loader relies on.
    "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "media-src 'self' data: blob:",
    "worker-src 'self' blob:",
    "frame-src 'self' blob:",
    // The chat/shell websocket shares the origin but needs the ws(s) scheme.
    "connect-src 'self' ws: wss: blob:",
    "form-action 'self'",
].join('; ');

app.use((req, res, next) => {
    // Never let a stored file be re-sniffed into an active type.
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // Nothing in this product is meant to be framed by anyone (the only
    // in-app iframes render blob:/srcdoc content, which this does not affect).
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');

    // HSTS only when the request genuinely arrived over TLS. The Cloudflare
    // tunnel terminates TLS and forwards plain http to 127.0.0.1:3004 with
    // X-Forwarded-Proto: https, so trust that header — but never emit HSTS on a
    // plain-http localhost request, which would pin the browser to https for
    // localhost and lock the operator out of direct :3004 access.
    // No includeSubDomains / preload: those would reach hosts this process does
    // not own and are not reversible on the timescale of a mistake.
    const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
    if (req.secure || forwardedProto === 'https') {
        res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    }

    res.setHeader('Content-Security-Policy-Report-Only', CSP_REPORT_ONLY_POLICY);
    next();
});

// B-1657: the one ENFORCED directive (frame-src) — a sandboxed rich-block frame
// cannot navigate itself to an external page. Rationale in the module.
app.use(enforceFrameSrcPolicy);

// Public health check endpoint (no authentication required).
// `service: 'nassaj-server'` is a stable fingerprint the B-41 listen guard
// probes after a bind window expires: a port held by one of OUR instances
// (a draining/ghost predecessor) reports this marker, so the starting instance
// gives up cleanly (PM2 reschedules). A port held by something FOREIGN does not
// report it, so the guard surfaces a crash (errored) instead of dying silently.
app.get('/health', sourceVersionHealthMiddleware, async (req, res) => {
    const startupAdmission = requireStartupAdmission();
    if (startupAdmission) res.set('Cache-Control', 'no-store');
    // OC-08: expose per-provider LIVE session COUNTS (integers only — never ids
    // or content, so this stays safe on the public, unauthenticated /health) so
    // an external pre-restart gate (scripts/safe-restart.sh) can name which
    // provider still has running sessions before it defers a restart. Best-effort:
    // any getter throwing degrades that provider to 0 rather than failing /health.
    const safeCount = (getter) => {
        try {
            const value = getter();
            return Array.isArray(value) ? value.length : 0;
        } catch {
            return 0;
        }
    };
    const activeSessions = {
        claude: safeCount(getActiveClaudeSDKSessions),
        codex: countCodexRuns(),
        antigravity: safeCount(getActiveAntigravitySessions),
        opencode: safeCount(getActiveOpenCodeSessions),
        glm: safeCount(getActiveGlmSessions),
        dsh: countDshRuns(),
    };
    // T-928: detect build-after-startup skew (mtime approach). Re-stat on each
    // probe — a cheap single syscall each. A delta above 2 s (filesystem clock
    // jitter tolerance) means the artefact was rebuilt after this process booted.
    // Never leaks filesystem paths; only booleans and raw epoch-ms are returned.
    //
    // The two skews call for DIFFERENT actions and are reported separately:
    //   • restartRequired  ← dist-server/  — this process is running older code;
    //                        a restart is the only thing that loads the new one.
    //   • clientReloadRequired ← dist/ — already live off disk; the browser just
    //                        needs a reload. Restarting the server changes nothing
    //                        about it, yet that is exactly what the banner used to
    //                        trigger (see SERVER_BUILD_PATH above).
    let restartRequired = false;
    let clientReloadRequired = false;
    let clientBundleMtimeAtStartup = null;
    let clientBundleMtimeNow = null;
    const previewLedger = readPreviewLedger();
    const clientBuildIdServed = readBuildIdFile(CLIENT_BUILD_ID_PATH);
    const serverBuildIdOnDisk = readBuildIdFile(SERVER_PROVENANCE_PATH);
    // Client bytes are served from disk, so that artefact is runtime truth.
    // Server bytes are different: dist-server may be promoted while this
    // process still runs the build attested at startup (B-821).
    const clientLedgerStale = Boolean(clientBuildIdServed
        && previewLedger?.clientPromotedBuildId !== clientBuildIdServed);
    if (CLIENT_BUNDLE_MTIME_AT_STARTUP !== null) {
        try {
            clientBundleMtimeNow = fs.statSync(CLIENT_BUNDLE_PATH).mtimeMs;
            clientBundleMtimeAtStartup = CLIENT_BUNDLE_MTIME_AT_STARTUP;
            clientReloadRequired = clientBundleMtimeNow > CLIENT_BUNDLE_MTIME_AT_STARTUP + 2000;
        } catch {
            // bundle disappeared after startup — treat as no skew
        }
    }
    if (SERVER_BUILD_MTIME_AT_STARTUP !== null) {
        try {
            const serverBuildMtimeNow = fs.statSync(SERVER_BUILD_PATH).mtimeMs;
            restartRequired = serverBuildMtimeNow > SERVER_BUILD_MTIME_AT_STARTUP + 2000;
        } catch {
            // build tree missing mid-probe (prebuild:server rm -rf window) — no skew
        }
    }
    // Build identity is authoritative; mtime fields above remain temporarily
    // for older clients but no longer decide whether an action is required.
    clientReloadRequired = Boolean(
        CLIENT_BUILD_ID_AT_STARTUP && clientBuildIdServed
        && CLIENT_BUILD_ID_AT_STARTUP !== clientBuildIdServed
    );
    const serverCandidateBuildId = /^[a-f0-9]{64}$/.test(previewLedger?.serverCandidateBuildId || '')
        ? previewLedger.serverCandidateBuildId : null;
    // A candidate is retained as audit evidence after activation.  It is not a
    // request to restart: only the bytes currently promoted to dist-server can
    // be loaded by a replacement process.  Treating a retained candidate as
    // current caused a permanent false banner after a successful rollback or
    // when the loaded build had already been promoted (B-1334).
    restartRequired = Boolean(
        SERVER_BUILD_ID_LOADED_AT_STARTUP
        && serverBuildIdOnDisk
        && serverBuildIdOnDisk !== SERVER_BUILD_ID_LOADED_AT_STARTUP
    );
    // ADR-066 / T-944: expose ONLY a boolean for pending work on the PUBLIC,
    // unauthenticated /health — never action ids, reasons, or sessionIds.
    // Content-only build hashes below are operational readiness identities, not
    // queue/user identifiers. hasPendingActions is true when the server-action
    // queue has a row still WAITING for the owner (status 'pending'). T-1684:
    // a failed/settled row is history, not a waiting command, so it no longer
    // keeps this true — the yellow badge means "new commands are queued", and
    // nothing the server settles on its own may re-raise it. The details are
    // served by the AUTHENTICATED routes under /api/system/pending so they never
    // leak to an unauthenticated caller. Distinct from `restartRequired` (mtime
    // skew), which is left untouched. Best-effort: a DB error degrades to false
    // rather than failing /health.
    let hasPendingActions = false;
    try {
        hasPendingActions = pendingServerActionsDb.countActionable() > 0;
    } catch {
        hasPendingActions = false;
    }
    // Surface a pre-flight blocker (storage, atomic exchange) in the banner so the owner sees
    // a readable remedy before pressing Update (ADR-141, T-1553 م1, B-2136). Only relevant
    // when the host would otherwise be update-ready.
    const updateReadiness = !IS_PLATFORM && updateHostCapability.ready
        ? evaluateUpdateReadiness({ appRoot: APP_ROOT, env: process.env, jobStrategy: updateHostCapability.jobStrategy })
        : { ok: true };
    const updateOffered = !IS_PLATFORM && updateHostCapability.ready === true && updateReadiness.ok;
    // ADR-156 decision 7 / WI-6. /health is the ONE route the maintenance-gate
    // middleware lets through, so it is the only place an external probe can
    // learn that this node is not serving normally. On 2026-09-11 the site was
    // 503 for an unmeasured period with nothing outside the box saying why.
    const maintenance = resolveDegraded(() => requestMaintenanceGate.readPublicStatus());
    // ADR-216 §3.3: two booleans only (no oid, version or path) on this public route.
    let sourceAttachFlags = { sourceAttachOffered: false, restartPending: false };
    try { if (sourceAttachService) sourceAttachFlags = await sourceAttachService.healthFlags(); } catch { /* stays false */ }
    res.json({
        status: 'ok',
        startupPhase: startupAdmission?.phase ?? 'legacy',
        privateSecurityReady: startupAdmission ? privateSecurityReady : true,
        normalAdmissionReady: startupAdmission || process.env.NASSAJ_UPDATE_MODE === 'local-main' ? normalAdmissionReady : true,
        ...(OID_PAIR_BOOTSTRAP ? { oidPairTargetDigest: OID_PAIR_BOOTSTRAP.targetDigest,
            oidPairTransactionNonce: OID_PAIR_BOOTSTRAP.transactionNonce,
            ...(OID_PAIR_BOOTSTRAP.nodeModulesTreeSha256 ? { oidNodeModulesTreeSha256: OID_PAIR_BOOTSTRAP.nodeModulesTreeSha256 } : {}) } : {}),
        ...(startupAdmission ? {
            claimId: startupAdmission.claimId,
            releaseIdentitySha256: startupAdmission.releaseIdentitySha256,
            serverBuildId: SERVER_BUILD_ID_LOADED_AT_STARTUP,
            clientBuildId: clientBuildIdServed,
            generationId: startupAdmission.generationId,
            generationEpoch: startupAdmission.generationEpoch,
            startTicks: startupAdmission.process.startTicks,
            bootId: startupAdmission.process.bootId,
        } : {}),
        service: 'nassaj-server',
        timestamp: new Date().toISOString(),
        installMode,
        updateMode: resolveHostUpdateMode(),
        ...desktopHealthFields(),
        ...platformHealthFields(),
        // B-1842/B-1843: a root whose update writers failed closed is visible; the
        // reason code is owner-only (GET /api/system/update/preflight).
        updateWriters: publicUpdateWriters(),
        sourceVersion: res.locals.sourceVersion,
        // The identity of the RUNNING build, so "which version is this?" is
        // answered by the loaded artefact and not by a working-tree file that
        // `git checkout` has already moved (B-1055).
        //
        // م-9 — /health is PUBLIC and unauthenticated, so this route publishes
        // only what an external monitor needs to see a sick node: the release
        // version (no more disclosive than `sourceVersion`, which this route
        // has always published, and required by the client's own comparison)
        // plus the degraded boolean and its reason code. The exact commit and
        // the maintenance gate's internal phase identify the source revision
        // and the update machinery's internal state; a stranger has no business
        // reading either, so they moved behind authentication at
        // GET /api/system/runtime-identity.
        runtimeVersion: SERVER_RUNTIME_IDENTITY.runtimeVersion,
        degraded: maintenance.degraded,
        degradedReason: maintenance.degradedReason,
        activeSessions,
        // ADR-241 D8: false when an unclassified session column switched hard delete off (503).
        hardDeleteReady: getHardDeleteReadiness().ready,
        // ADR-242 D2: admitted schema catch-up groups that failed at this boot (retried next boot).
        schemaCatchup: schemaCatchupStatus(),
        // ADR-241 D12: the secure_delete read-back of the app connection.
        secureDeleteActive: isSecureDeleteActive(),
        // ADR-266 (B-855): one status word for the scheduled database backup; detail is owner-only
        // at GET /api/system/db-backup. Informational: it does not feed `degraded`.
        ...(() => { const dbBackup = dbBackupHealth(); return dbBackup ? { dbBackup } : {}; })(),
        // B-1699: CLI pids of claude runs held ONLY for a scheduled wake-up, so the
        // safe-restart scan does not count a `/loop` as live work (the drain releases
        // them). Direct local callers only, with this server's pid for the scan to match.
        ...(isDirectLocalRequest(req) ? {
            serverPid: process.pid,
            claudeWakeupHoldPids: (() => { try { return getScheduledWakeupHoldPids(); } catch { return []; } })(),
        } : {}),
        // T-1880: static booleans proving the Claude-home separation prerequisites are live.
        claudeHomeReady: CLAUDE_HOME_READY,
        restartRequired,
        clientReloadRequired,
        clientBundleMtimeAtStartup,
        clientBundleMtimeNow,
        clientSourceBuildId: clientLedgerStale ? null : previewLedger?.clientSourceBuildId ?? null,
        clientPromotedBuildId: clientBuildIdServed ?? previewLedger?.clientPromotedBuildId ?? null,
        clientBuildIdServed,
        clientBuildIdAtServerStartup: CLIENT_BUILD_ID_AT_STARTUP,
        serverSourceBuildId: previewLedger?.serverSourceBuildId ?? null,
        serverCandidateBuildId,
        serverPromotedBuildId: serverBuildIdOnDisk ?? previewLedger?.serverPromotedBuildId ?? null,
        serverBuildIdOnDisk,
        // Stable activation-runner contract. Keep the longer legacy spelling
        // below during the client migration window.
        serverLoadedBuildId: SERVER_BUILD_ID_LOADED_AT_STARTUP,
        serverLoadedOid: SERVER_RUNTIME_ATTESTATION.oid,
        serverOidControlProtocol: SERVER_RUNTIME_ATTESTATION.controlProtocol ?? null,
        serverOidLauncherAbi: SERVER_RUNTIME_ATTESTATION.launcherAbi ?? null,
        serverTransactionNonce: SERVER_RUNTIME_ATTESTATION.transactionNonce,
        serverBootNonce: SERVER_RUNTIME_ATTESTATION.bootNonce,
        serverProcessStartTicks: SERVER_RUNTIME_ATTESTATION.processStartTicks,
        pid: startupAdmission?.process.pid ?? SERVER_RUNTIME_ATTESTATION.pid ?? process.pid,
        serverBuildIdLoadedAtStartup: SERVER_BUILD_ID_LOADED_AT_STARTUP,
        serverPreviewActivationV2: true,
        // Public capability bit only: the local client watcher refuses to
        // publish against an older process that cannot serve atomic generations.
        clientAtomicPublisherReady: true,
        localUpdatePolicyCapability: getLocalUpdatePolicyCapability(),
        // The client treats an absent value as false, which prevents a newer
        // sidebar from offering destructive bulk actions to an older server.
        bulkLifecycleActions: true,
        capabilities: {
            // ADR-238: `notifications: 1` only while chat is ready and NASSAJ_MENTION_NOTIFICATIONS_ENABLED
            // is not off; absent means no bell and no requests.
            internalSessionChat: {
                supported: true,
                enabled: isInternalChatReady(),
                schema: 1,
                ...(isMentionNotificationsReady() ? { notifications: 1 } : {}),
                // ADR-239: main-chat mentions (composer people group); absent means files only.
                ...(isMainChatMentionsReady() ? { chatMentions: 1 } : {}),
                // ADR-243 §7: person notes (flag on and notes table present).
                ...(isPersonNotesReady() ? { chatNotes: 1 } : {}),
            },
            lightHistory: {
                supported: true,
                codeReady: true,
                enabled: process.env.NASSAJ_LIGHT_HISTORY_ENABLED === '1',
                schema: 1,
            },
        },
        // Public contract consumed by the update modal. Internal numeric schema
        // versions are deliberately not exposed as protocol names; the strategy
        // distinguishes the git path from the artifact path (ADR-141, ت5).
        updaterProtocol: updateOffered ? 'async-v2' : null,
        updaterStrategy: updateOffered
            ? (updateHostCapability.jobStrategy === 'git-checkout-v2' ? 'git-checkout-v2' : 'atomic-release')
            : null,
        updateReady: updateOffered,
        blockedReasonCode: IS_PLATFORM
            ? 'platform_update_unsupported'
            : !updateHostCapability.ready ? (updateHostCapability.blockedReasonCode || 'release_layout_required')
                : updateReadiness.ok ? null : updateReadiness.code,
        blockedReasonMessage: !IS_PLATFORM && updateHostCapability.ready && !updateReadiness.ok
            ? updateReadiness.message : undefined,
        hasPendingActions,
        sourceAttachOffered: sourceAttachFlags.sourceAttachOffered === true,
        restartPending: sourceAttachFlags.restartPending === true,
    });
});

// ADR-172 (P1-2): a removed member loses their live chat mirrors on the
// project and is notified over their open sockets.
// Owner decision 2026-09-23 (م1): also stop in-flight turns the removed member
// launched in the project (abortSessionTurn = the abort-session dispatch).
// T-1854 (qa H2): chat runs are already aborted by their run fence; this stays
// as secondary coverage for runs that never crossed one (POST /api/agent SSE).
// ADR-233 (T-2123 ع1): one project-access-lost event for member removal AND the
// owner's visibility switch, so every listener below runs for both causes.
onProjectAccessLost((event) => handleProjectAccessLost(event, {
    abortTurn: (sessionId, userId) => abortSessionTurn(chatDependencies, sessionId, null, userId),
}));
// T-2094: pooled agy ACP processes die with the grant or membership they ran on.
wireAgyAcpLifecycle({ onProjectAccessLost, canUseWorkspacePath: isWorkspacePathStillAllowed });

// Shares have their own explicit JWT/capability gate, including on platform installs.
// ADR-172 (P1-3), owner decision 2026-09-23 (qa #7): once enforcement is on, any
// project member (canAccessProject — admin/owner included) may create and manage
// share links, and 'members' share reads follow the SAME predicate. Public
// share-token reads stay OUTSIDE canAccessProject by design. Flag off: unchanged.
const documentSharesRouter = createDocumentSharesRouter({
    getStore: () => createDocumentSharesStore(getConnection()),
    verifyUser: createDocumentShareVerifier(userDb, JWT_SECRET),
    isMember: (root, id) => (isProjectMembershipEnforced()
        ? canAccessRegisteredProjectPath(root, id)
        : projectsDb.isProjectPathOwnedOrMemberedBy(root, id)),
    canManageProject: (projectId, id) => isProjectMembershipEnforced() && canAccessProject(projectId, id),
    canShareFile: isProjectTargetWritable,
    publicOrigin: process.env.NASSAJ_PUBLIC_ORIGIN,
    writer: applicationWriterLeaseMiddleware('document-share-write'),
    audit: (action, userId, shareId) => auditLogDb.record(action, { userId, metadata: { shareId } }),
});
// ADR-163 amendment 1 (M4): share routes that verify Bearer themselves accept
// the wallet device cookie only through authenticateDeviceCookieIfPresent,
// which delegates to the single authenticateToken.
app.use('/api', createDocumentSharesMount(documentSharesRouter, {
    authenticateToken, deviceIdentity: authenticateDeviceCookieIfPresent,
}));
app.use('/api', createSessionShareManagementMount(
    (req, res, next) => sessionShareRuntime.managementRouter(req, res, next),
    authenticateDeviceCookieIfPresent));
app.use('/share', (_req, res, next) => {
    res.set({ 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store',
        'X-Robots-Tag': 'noindex, nofollow, noarchive' });
    next();
});
// The OIDC return page carries one-time values in its query (a login code or
// a T-1939 6B step-up grant): never sent onward as a Referer. The SPA
// fallback below already marks the page no-store.
app.use('/auth/oidc/return', (_req, res, next) => {
    res.set('Referrer-Policy', 'no-referrer');
    next();
});

// Optional API key validation (if configured)
app.use('/api', validateApiKey);

// Authentication routes (public)
app.use('/api/auth', authRoutes);

// Admin routes (protected; owner/admin enforced inside the router)
app.use('/api/admin', authenticateToken, adminRoutes);

// User-to-user credential grants (T-1675) — self-scoped, any authenticated member.
app.use('/api/credential-grants', authenticateToken, credentialGrantsRoutes);
// ADR-273: named credentials, each shared on its own (off unless NASSAJ_MULTI_CREDENTIALS).
app.use('/api/credentials', authenticateToken, credentialsRoutes);
app.use('/api/credential-defaults', authenticateToken, credentialDefaultsRouter);
// ADR-152 A1 §3.10: the one-time provider-sharing retirement notice (owner role only).
app.use('/api/credential-sharing', authenticateToken, credentialSharingRoutes);

// ADR-239 §1: main-composer `@` suggestions (participants and project members only),
// 120/min per user. Mounted before the /api/projects router so its own 404s win.
app.use(createMentionableRouter({
    authenticate: authenticateToken,
    limiter: createRateLimiter({
        windowMs: 60_000,
        max: 120,
        key: (req) => `user:${req.user?.id ?? 'anonymous'}`,
        message: 'Too many requests, please slow down',
    }),
}));

// ADR-243 §3/§5: person notes in the session chat. POST 30/min per user; GET 120/min.
// Realtime goes to every live mirror of the session (B-137 gate at registration).
configurePersonNoteBroadcast((sessionId, serialized) => { broadcastToSessionMirrors(sessionId, serialized); });
// T-2260: a chat's other open pages learn that its account changed, and refetch.
configureSessionCredentialBroadcast((sessionId, serialized) => { broadcastToSessionMirrors(sessionId, serialized); });
app.use(createPersonNotesRouter({
    authenticate: authenticateToken,
    writeLimiter: createRateLimiter({
        windowMs: 60_000,
        max: 30,
        key: (req) => `note:${req.user?.id ?? 'anonymous'}`,
        message: 'Too many requests, please slow down',
    }),
    readLimiter: createRateLimiter({
        windowMs: 60_000,
        max: 120,
        key: (req) => `note-read:${req.user?.id ?? 'anonymous'}`,
        message: 'Too many requests, please slow down',
    }),
}));

// Projects API Routes (protected)
app.use('/api/projects', authenticateToken, projectModuleRoutes);

// Project cost & stats (protected) — /:projectId/cost, /:projectId/stats and the
// owner/admin ledger rebuild. Same prefix, mounted AFTER the lifecycle router:
// none of these paths exist there, so Express falls through to this one. Kept a
// separate router because it reads a different subsystem (the cost ledger) and
// answers the flat `{ success, cost|stats }` envelope of the cost surface.
app.use('/api/projects', authenticateToken, projectStatsRoutes);

// T-2161 (ADR-244): an admin's step-up unlock of read-only browsing for a protected root.
app.use('/api/projects', authenticateToken, createProtectedRootUnlockRouter({
    access: protectedRootAccess,
    isProjectVisible,
    coerceUserId,
    getProjectPathById: (projectId) => projectsDb.getProjectPathById(projectId),
    audit: auditLogDb,
}));

// External platform connectors (ADR-098). Reads are open to any authenticated
// member because a connector is nassaj-wide by design and the payload carries no
// key; writes are gated to owner/admin inside the router.
app.use('/api/connectors', authenticateToken, connectorsRoutes);

// The OAuth return leg, deliberately OUTSIDE /api and without authenticateToken:
// it is a redirect from the platform, so it carries neither a bearer token nor
// the API key that /api demands. Its authorisation is the unguessable `state`
// nassaj minted when the member started the link (connector-oauth-flow).
app.use('/connectors/oauth', connectorsOAuthCallbackRoutes);

// Accurate voice transcription (ADR-103). Every route requires authentication;
// the feature flag, the owner-only settings write and the key-scope gate all
// live inside the router. GET .../settings answers even when the feature is off
// so the client can say WHY accurate mode is unavailable — the 404 gate covers
// the transcription call and the key writes only.
app.use('/api/voice', authenticateToken, voiceRoutes);

// Session participant/agent tracking (protected)
app.use('/api/sessions', authenticateToken, participantsRoutes);
if (peerRelayTestSeamsEnabled()) {
    app.use('/__test/peer-relay', createPeerRelayTestSeamsRouter(peerRelayDispatcher));
}
// T-1910 S4: "continue here" on a SESSION-scoped permission fence. Any session writer may
// acknowledge; containment is proven and the lift is journaled by the audited fence core.
app.use('/api/sessions', authenticateToken, createSessionPermissionFenceRouter({
    containment: createHostContainment(processAlive),
    // The push util has no per-user locale: Arabic first, English fallback in the same body.
    notifyDecisionOwner: ({ ownerUserId, sessionId, operationId }) => notifyUserIfEnabled({
        userId: ownerUserId,
        event: createNotificationEvent({
            provider: 'system',
            sessionId,
            kind: 'info',
            code: 'agent.notification',
            meta: {
                message: 'تابع عضو في الجلسة تشغيلك الموقوف بعد إقراره بأن أثره غير معروف. '
                    + '/ A session member acknowledged your paused run and continued it.',
            },
            dedupeKey: `system:permission-fence:acknowledged:${sessionId}:${operationId}`,
        }),
    }),
}));
// Internal team chat (ADR-187): room membership narrows, never widens, the
// platform session gate. The same predicate as every session route is injected
// here so the chat module never imports the provider layer.
configureInternalChatSessionAccess(isSessionAccessibleByUser);
// ADR-239: started interactive turns queue main-chat mention resolution.
installChatMentionHooks();
// T-2166: the team room is retired for writing; only its read routes remain.
app.use('/api/sessions', authenticateToken, createInternalSessionChatRouter());
// ADR-238 mention notification inbox. The count frame goes to a user's tracked
// sockets that are also /ws chat clients (never /shell or /terminal).
configureNotificationSockets({
    socketsOfUser: (userId) => trackedSocketsOfUser(userId),
    isChatSocket: (socket) => connectedClients.has(socket),
});
// 60/min per user for read marks, 120/min for the GETs.
app.use('/api/notifications', authenticateToken, createNotificationsRouter({
    writeLimiter: createRateLimiter({
        windowMs: 60_000,
        max: 60,
        key: (req) => `user:${req.user?.id ?? 'anonymous'}`,
        message: 'Too many requests, please slow down',
    }),
    readLimiter: createRateLimiter({
        windowMs: 60_000,
        max: 120,
        key: (req) => `user:${req.user?.id ?? 'anonymous'}`,
        message: 'Too many requests, please slow down',
    }),
}));

// ADR-281 (T-2275): the member's own reminders; the timer starts once serving.
const remindersRuntime = createRemindersRuntime({
    socketsOfUser: (userId) => trackedSocketsOfUser(userId),
    isChatSocket: (socket) => connectedClients.has(socket),
    push: notifyReminderDue,
    writeLimiter: createRateLimiter({
        windowMs: 60_000,
        max: 60,
        key: (req) => `user:${req.user?.id ?? 'anonymous'}`,
        message: 'Too many requests, please slow down',
    }),
    readLimiter: createRateLimiter({
        windowMs: 60_000,
        max: 120,
        key: (req) => `user:${req.user?.id ?? 'anonymous'}`,
        message: 'Too many requests, please slow down',
    }),
});
app.use('/api/reminders', authenticateToken, remindersRuntime.router);

// Durable send-later queue. Every mutation and due-time dispatch is scoped to
// the authenticated user and rechecks current session write access.
app.use('/api/scheduled-messages', authenticateToken, createScheduledMessagesRouter(scheduledMessagesService));

// Git API Routes (protected)
// ADR-173: overlay status/diff accept a shared writer; commit/conflict-resolve add the project owner.
configureGitSharedWriterAccess({
    isWriter: (sessionId, userId) => isSharedSessionWritingEnabled() && isSharedSessionWriter(sessionId, userId),
    isProjectOwner: isSessionOwnProjectOwner,
});
// ADR-173 P3 (qa condition 1): the transcript bridge re-checks the shared writer itself.
configureClaudeResumeBridge({ isSharedWriter: isSharedSessionWriter });
// ADR-173 rev.3 P5: a non-starter's approval answer and stop request are rechecked here.
configureClaudeSharedTurnAuthority({
    isSharedWriter: isSharedSessionWriter,
    isStopPrivileged: (sessionId, userId) => isSessionTurnStopPrivileged(sessionId, Number(userId)),
    // T-2276: a relayed turn in a member's session runs on its sender's account; the member keeps his Stop.
    // He keeps it after leaving the project (T-2278); answering its prompts also takes isSharedWriter.
    isSessionOwner: isOwnVisibleSession,
});
// ADR-254 (T-2209): the gates behind an agent's control_sessions call. A target must
// pass BOTH session gates of /sessions/bulk and abort-session; the stop keeps the P5 right.
configureSessionControl({
    canWrite: createSessionWriteGate({
        assertAccessible: (sessionId, userId) => { assertSessionAccessible(sessionId, userId, 'write'); },
        isWritable: isSessionWritableByUser,
    }),
    isPrincipalCurrent: createRunPrincipalCheck({
        isActiveUser: (userId) => Boolean(userDb.getUserById(userId)),
        isAuthorizationCurrent: (userId, generation) => userDb.isAuthorizationPrincipalCurrent(userId, generation),
        isDevicePrincipalCurrent: assertRealtimePrincipalCurrent,
    }),
    stopTurn: (sessionId, userId) => stopSessionTurnForUser(chatDependencies, sessionId, userId),
    isClosed: (sessionId) => closedSessionsDb.isClosed(sessionId),
    closeSession: (sessionId, userId) => closedSessionsDb.closeSession(sessionId, userId),
    reopenSession: (sessionId) => closedSessionsDb.reopenSession(sessionId),
    getProvider: (sessionId) => sessionsDb.getSessionById(sessionId)?.provider ?? null,
    notifyChanged: (sessionId, provider) => notifySessionMetadataChanged(sessionProviderOrLegacy(provider), sessionId),
    audit: (userId, metadata) => auditLogDb.record('agent_session_control', { userId, metadata }),
});
// T-2294: the current member creates an independent conversation on the
// source's registered project. Derive the path afresh at every admission.
const creationProject = (id) => sessionsDb.getSessionById(id)?.project_path;
const creationReceipt = (scope) => messageCoordinationDb.readDelivery(scope);
configureCreation({
    ledger: sessionCreationDb,
    isPrincipalCurrent: createCreationPrincipalCheck({
        isPrincipalCurrent: (principal, userId) => getSessionControlDependencies().isPrincipalCurrent(principal, userId),
        getTokenEpoch: (userId) => userDb.getTokenEpoch(userId),
        tokenSidOf, isTokenSidRevoked, isSsoSessionIdleExpired,
    }),
    authorize: (run, sourceId) => {
        const cwd = creationProject(sourceId);
        return Boolean(cwd && run.userId && !closedSessionsDb.isClosed(sourceId)
            && getSessionControlDependencies().canWrite(sourceId, run.userId)
            && isSharedSessionWriter(sourceId, run.userId) && isProjectPathWritableByUser(cwd, run.userId));
    },
    validateModel: validateCreationModel,
    readDelivery: creationReceipt,
    audit: (userId, metadata) => auditLogDb.record('agent_session_creation', { userId, metadata }),
    dispatch: createSessionDispatcher({
        getProjectPath: creationProject,
        getUser: (userId) => userDb.getUserById(userId),
        getModels: (provider, userId, principal) => providerModelsService.getProviderModels(
            provider, { bypassCache: true }, userId, principal,
        ),
        accepted: (scope) => Boolean(creationReceipt(scope)?.acceptedAt),
        createWriter: (userId) => new WebSocketWriter({ readyState: 1, send() {} }, userId),
        acquireWriterLease: (kind) => acquireApplicationWriterLease(kind, { waitMs: 100 }),
        dispatchProviderCommand: (type, data, writer, userId, principal) => dispatchProviderCommand(
            type, data, writer, chatDependencies, userId, principal,
        ),
    }),
});
app.use('/api/git', authenticateToken, (req, res, next) => {
    if (req.method === 'GET') return next();
    return applicationWriterLeaseMiddleware('git-write')(req, res, next);
}, gitRoutes);

// Cursor was removed as a harness: every /api/cursor/* request gets provider_removed
app.use('/api/cursor', authenticateToken, cursorRoutes);

// Project Board API Routes (protected) — live view of docs/project-state.json
app.use('/api/project-board', authenticateToken, projectBoardRoutes);

// Workflow-supervisor explicit launch (protected) — B-103 async-task launcher
// (ADR-053 §ب-1). HARD NO-OP when WORKFLOW_SUPERVISOR is off: every verb returns
// 404 and touches nothing. Writes a DurableTask intent only; the standalone
// supervisor owns the privileged launch. userId is taken from the JWT, never the
// body; a non-owner is denied (403) with zero intent written.
// T-1801 M5: background launches audit their redaction warnings at run start.
configureLaunchRunAudit(auditRunRedactionWarning);
app.use('/api/workflow-supervisor', authenticateToken, workflowSupervisorLaunchRoutes);

// Commands API Routes (protected)
app.use('/api/commands', authenticateToken, commandsRoutes);

// Public branding read (custom title + logo URL — non-sensitive). Registered
// BEFORE the authenticated /api/settings mount so the pre-auth screens
// (login/setup/splash) can fetch the custom identity without a token. Only GET
// is captured here; branding writes still go through the protected router below
// (owner-only).
app.get('/api/settings/branding', getBrandingHandler);

// Settings API Routes (protected)
app.use('/api/settings', authenticateToken, settingsRoutes);

// User API Routes (protected)
app.use('/api/user', authenticateToken, userRoutes);

// GitHub API Routes (protected) — repository listing for the project wizard.
app.use('/api/github', authenticateToken, githubRoutes);

// System stats (protected) — live CPU/RAM for the sidebar footer widget.
app.use('/api/system', authenticateToken, (req, res, next) => {
    const isCommandExecution = req.method === 'POST' && (
        /^\/command-board-raw\/[^/]+\/execute$/.test(req.path)
        || /^\/(?:pending|actions)\/[^/]+\/(?:execute|run)$/.test(req.path)
    );
    if (!isCommandExecution) return next();
    const actionId = req.path.split('/').filter(Boolean).at(-2);
    const row = actionId ? pendingServerActionsDb.getById(actionId) : null;
    if (row?.expectedServerBuildId && findSourceUpdateActivation(row)) {
        return next();
    }
    return applicationWriterLeaseMiddleware('command-exec')(req, res, next);
}, systemRoutes);

// Standalone terminals (protected) — T-938 (ADR-063). REST is create/metadata
// ONLY; the live PTY stream attaches exclusively over WS /terminal. Per-user
// ownership is enforced inside the registry (foreign ⇒ 404, never 403).
// Admin surface: terminals are gated to owner/admin (ADR-063 amend) — the WS
// /terminal path enforces the SAME role gate at init (4403), never client-only.
app.use('/api/terminals', authenticateToken, requireRole('owner', 'admin'), terminalsRoutes);

// حدّ معدّل لقياس موارد المحادثة: القراءة من /proc متزامنة على حلقة الأحداث،
// فمسارٌ بلا حدّ يصير سلاحاً على الخادم نفسه. الكاش في الخدمة يمتصّ التكرار،
// وهذا دفاعٌ ثانٍ. السقف واسع عمداً: الاستطلاع الطبيعي ~15 طلباً/دقيقة/تبويب.
app.use(
    '/api/providers/resources',
    createRateLimiter({ windowMs: 60_000, max: 120, message: 'Too many requests, please slow down' }),
);

// Antigravity rate limiting — in-memory bucket per IP.
// Applied before the auth middleware so abusive callers can't burn auth cycles.
// Limits: 60 req/min/IP on /api/providers/antigravity/*
const antigravityRateMap = new Map();
const ANTIGRAVITY_RATE_LIMIT = 60;
const ANTIGRAVITY_WINDOW_MS = 60_000;

app.use('/api/providers/antigravity', (req, res, next) => {
    // Unified IP source (T-182/ADR-040): real client behind the tunnel.
    const ip = clientIp(req) || 'unknown';
    const now = Date.now();
    const entry = antigravityRateMap.get(ip);

    if (!entry || now > entry.resetAt) {
        antigravityRateMap.set(ip, { count: 1, resetAt: now + ANTIGRAVITY_WINDOW_MS });
        return next();
    }

    if (entry.count >= ANTIGRAVITY_RATE_LIMIT) {
        return res.status(429).json({
            error: 'Too many requests',
            retryAfter: Math.ceil((entry.resetAt - now) / 1000),
        });
    }

    entry.count++;
    next();
});

// ج1: wire the provider liveness probes into the read-only session-activity
// carrier (GET /api/providers/sessions/:sessionId/activity). These are the SAME
// function references handed to the websocket dependency object above, so the
// REST answer and the `session-status` frame can never disagree — the endpoint
// mirrors an existing state and introduces no store of its own. Not injected =
// fail-closed (`isProcessing:false`), never a throw.
// ADR-218: the session agents registry delivers its snapshot to the session's
// gated mirrors and asks the same Claude liveness probe whether a run is alive.
configureSessionAgents({
    deliver: broadcastToSessionMirrors,
    countMirrors: countLiveMirrors,
    isRunLive: isClaudeSDKSessionActive,
    readWorkflowAgents: readSessionWorkflowAgents,
});

setSessionLivenessProbes({
    claude: isClaudeSDKSessionActive,
    codex: isCodexSessionActive,
    antigravity: isAntigravitySessionActive,
    opencode: isOpenCodeSessionActive,
    glm: isGlmSessionActive,
    dsh: isDshSessionActive,
});

// ADR-099/T-1237: the engine re-stamp route needs the SAME live registry this
// file already owns, and cannot import claude-sdk from inside a module. Injected
// here for the same reason the probes above are. Not injected = switching is
// refused (fail-closed), never silently allowed on a running turn.
setEngineSwitchLivenessProbe(isSessionEngineSwitchBlocked);

// Unified provider MCP routes (protected). The owner/admin gate on skill writes
// (B-26) is enforced in-handler inside provider.routes.ts, immune to Express's
// case-insensitive path matching.
// B-2038 stage 3: the owner's Codex transport switch (App Server by default).
app.use('/api/providers/codex/transport', authenticateToken, createCodexTransportRouter());
app.use('/api/maintenance/notifications', authenticateToken, maintenanceNotifications);
app.use('/api/providers', authenticateToken, harnessUpdateRoutes);
// T-1903 (ADR-190): mid-turn steering policy (owner/admin) and personal consent.
app.use('/api/session-steer', authenticateToken, sessionSteerRoutes);
// T-2214: owner-only peer-relay settings (per-turn USD cap of a peer-woken turn).
app.use('/api/peer-relay', authenticateToken, peerRelaySettingsRoutes);
app.use('/api/providers', authenticateToken, providerRoutes);

// Per-engine governance switch (owner decision 2026-08-08). Reads are open to
// every authenticated member and carry `canManage`; the owner/admin gate on
// lifting governance is enforced IN-HANDLER (immune to Express's
// case-insensitive path matching), exactly like the provider skill writes above.
app.use('/api/governance', authenticateToken, governancePreferencesRoutes);
// Shared vs private skills (ADR-203, T-2003): self-scoped; the owner/admin
// workspace switch is checked IN-HANDLER like the governance switch above.
app.use('/api/harness-files', authenticateToken, harnessFilesRoutes);
// ADR-258 (T-2231): the owner's harness switch. GET for every signed-in user, PUT owner-only
// (checked in the router). After a save every chat socket gets the revision only and refetches.
app.use('/api/harness-availability', authenticateToken, createHarnessAvailabilityRouter({
    onChanged: (revision) => {
        const frame = JSON.stringify({ kind: HARNESS_AVAILABILITY_CHANGED_KIND, revision });
        for (const client of connectedClients) {
            if (client.readyState === WS_OPEN_STATE) client.send(frame);
        }
    },
}));
// T-1801 (ADR-236): the owner-only model-redaction switch; the service re-checks the owner.
app.use('/api/model-redaction', authenticateToken, requireRole('owner'), modelRedactionRoutes);
// T-1801 M5: the session header warning, for every signed-in member (codes only, read only).
app.use('/api/model-redaction-warning', authenticateToken, createModelRedactionWarningRouter({
    lookupSession: (sessionId, userId) => {
        const session = sessionsDb.getSessionById(sessionId);
        if (!session) return null;
        return isSessionAccessibleByUser(sessionId, session.project_path, userId, 'read')
            ? { provider: session.provider } : 'forbidden';
    },
}));
// ADR-233 (T-2123): owner's runtime project visibility switch; role checks IN-HANDLER.
app.use('/api/project-visibility', authenticateToken, createProjectVisibilityRouter({
    isPlatform: () => IS_PLATFORM,
    notifyProjectsUpdated: notifyProjectMetadataChanged,
}));
// T-1315 (شرط معلَّق من مراجعة سابقة): كانت `modules/references/` وحدةً ثانية
// لا تحوي إلا سطرَي إعادة تصدير إلى `modules/reference-materials/` — أحدهما
// (‏.service) بلا مستورِد أصلاً أي كودٌ ميّت. حُذفت الوحدة، والمسار العام
// `/api/references` باقٍ كما هو (عقد الـAPI لم يتغيّر).
app.use('/api/references', authenticateToken, (await import('./modules/reference-materials/index.js')).default);

// Agent API Routes (uses API key authentication)
app.use('/api/agent', agentRoutes);

// User avatars (public, read-only). Files live at
// ~/.nassaj-users/<userId>/avatar.<ext> and are exposed at /avatars/<userId>.<ext>.
// The :userId segment must be all-digits and :ext one of the allowed image
// extensions; the served path is rebuilt from those validated parts only, so no
// portion of the request URL is interpolated into a filesystem path (no traversal).
const AVATARS_ROOT = path.join(os.homedir(), '.nassaj-users');
const AVATAR_EXT_TO_MIME = {
    jpg: 'image/jpeg',
    png: 'image/png',
    webp: 'image/webp',
    gif: 'image/gif',
};
app.get('/avatars/:userId.:ext', (req, res) => {
    const { userId, ext } = req.params;
    if (!/^\d+$/.test(userId) || !Object.prototype.hasOwnProperty.call(AVATAR_EXT_TO_MIME, ext)) {
        return res.status(404).end();
    }
    const filePath = path.join(AVATARS_ROOT, userId, `avatar.${ext}`);
    res.type(AVATAR_EXT_TO_MIME[ext]);
    res.setHeader('Cache-Control', 'private, no-cache');
    // Defense in depth: forbid MIME sniffing so a stored file can never be
    // re-interpreted as HTML/script by the browser regardless of its bytes.
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.sendFile(filePath, (err) => {
        if (err && !res.headersSent) {
            res.status(404).end();
        }
    });
});

// Per-project logos (T-1403). Files live at
// ~/.nassaj-users/.project-logos/<projectId>.<ext> and are exposed at
// /project-logos/<projectId>.<ext>. The :projectId segment must match the
// project-id shape (36 chars of hex/dash — the UUID minted by the projects
// repository) and :ext one of the allowed image extensions; the served path is
// rebuilt from those validated parts only, so no portion of the request URL is
// interpolated into a filesystem path (no traversal).
// SVG is supported because the upload path sanitizes it server-side (DOMPurify)
// before writing; this route additionally serves everything under a strict CSP +
// nosniff, so no active content can execute even on direct navigation.
const PROJECT_LOGOS_ROOT = path.join(os.homedir(), '.nassaj-users', '.project-logos');
const PROJECT_LOGO_EXT_TO_MIME = {
    png: 'image/png',
    jpg: 'image/jpeg',
    webp: 'image/webp',
    svg: 'image/svg+xml',
};
app.get('/project-logos/:projectId.:ext', (req, res) => {
    const { projectId, ext } = req.params;
    if (
        !/^[0-9a-fA-F-]{36}$/.test(projectId) ||
        !Object.prototype.hasOwnProperty.call(PROJECT_LOGO_EXT_TO_MIME, ext)
    ) {
        return res.status(404).end();
    }
    const filePath = path.join(PROJECT_LOGOS_ROOT, `${projectId}.${ext}`);
    res.type(PROJECT_LOGO_EXT_TO_MIME[ext]);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader(
        'Content-Security-Policy',
        "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:"
    );
    // Every upload mints a fresh `?v=` token, so a replaced logo is always a new
    // URL. A short cache with revalidation keeps the sidebar snappy without ever
    // pinning a stale image.
    res.setHeader('Cache-Control', 'private, max-age=60, must-revalidate');
    res.sendFile(filePath, (err) => {
        if (err && !res.headersSent) {
            res.status(404).end();
        }
    });
});

// App-wide custom branding logo. Stored under ~/.nassaj-users/.branding/logo.<ext>
// (a runtime directory that survives deployments — never inside dist/, which the
// build overwrites). Served at /branding/logo.<ext>. The :ext segment must be one
// of the allowed image extensions; the served path is rebuilt from that validated
// part only, so no portion of the request URL is interpolated into a filesystem
// path (no traversal). The on-disk filename is always logo.<ext> derived from the
// uploaded file's MIME type, never from any client-supplied name.
// SVG is supported: the upload path sanitizes it server-side (DOMPurify) before
// writing, and this route additionally serves it under a strict CSP + nosniff
// (defense in depth) so no active content can execute even on direct navigation.
const BRANDING_ROOT = path.join(os.homedir(), '.nassaj-users', '.branding');
const BRANDING_LOGO_PATH_KEY = 'branding.logo_path';
const BRANDING_LOGO_DARK_PATH_KEY = 'branding.logo_dark_path';
const BRANDING_EXT_TO_MIME = {
    png: 'image/png',
    jpg: 'image/jpeg',
    webp: 'image/webp',
    svg: 'image/svg+xml',
};
// :name is constrained to the two known basenames, so (with :ext validated
// below) no part of the URL reaches the filesystem path un-whitelisted.
app.get('/branding/:name(logo|logo_dark).:ext', (req, res) => {
    const { name, ext } = req.params;
    if (!Object.prototype.hasOwnProperty.call(BRANDING_EXT_TO_MIME, ext)) {
        return res.status(404).end();
    }
    // Only serve the extension that is currently recorded as the active logo in
    // app_config. This means a stale/orphaned file left under a different
    // extension (e.g. after a failed cleanup) is never served, even if it exists
    // on disk.
    const activeExt = appConfigDb.get(
        name === 'logo_dark' ? BRANDING_LOGO_DARK_PATH_KEY : BRANDING_LOGO_PATH_KEY
    );
    if (!activeExt || activeExt !== ext) {
        return res.status(404).end();
    }
    const filePath = path.join(BRANDING_ROOT, `${name}.${ext}`);
    res.type(BRANDING_EXT_TO_MIME[ext]);
    // Defense in depth: forbid MIME sniffing so the file can never be
    // re-interpreted as HTML/script by the browser regardless of its bytes.
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // Hardening for direct navigation to the asset — most important for SVG,
    // which a browser renders as a document. A locked-down CSP forbids any
    // script/object/external fetch, so even a sanitizer bypass cannot execute
    // code when the logo is opened directly. Applied to every logo extension.
    res.setHeader(
        'Content-Security-Policy',
        "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:"
    );
    // The logo is public-facing chrome shown to every authenticated user. Each
    // upload changes the URL (getBrandingLogoUrl appends a ?v=<version> token),
    // so a replaced logo is always a fresh URL and never hits a cached copy.
    // We still keep a short cache for snappiness, but require revalidation once
    // it goes stale (defense in depth: even a URL without ?v re-checks within a
    // minute instead of serving a possibly-stale entry from cache).
    res.setHeader('Cache-Control', 'public, max-age=60, must-revalidate');
    res.sendFile(filePath, (err) => {
        if (err && !res.headersSent) {
            res.status(404).end();
        }
    });
});

// Dynamic PWA manifest: serve public/manifest.json with its name fields
// overridden by the custom branding title (when one is set), so the installed
// PWA label follows the configured branding. Registered BEFORE the static
// mounts below so this route wins over the file on disk. Served with no-cache
// (the service worker fetches the manifest network-first) so a title change is
// picked up on the next load without a new build.
app.get('/manifest.json', createClientManifestHandler(APP_ROOT, getBrandingTitle));

// Static files served from the atomically promoted client generation after API
// routes. public/ is intentionally not mounted separately: Vite copies it into
// the staged generation, so every public asset changes in the same exchange as
// index.html. The dynamic /manifest.json route above remains authoritative.
// Browsers that loaded one of the three retained generations may request a lazy
// chunk after a newer generation is promoted. Serve current assets first, then
// search retained generations on a miss; this bounds disk growth without
// breaking those already-open tabs.
const immutableAssetHeaders = (res) => res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
// The public share viewer is a sandboxed (opaque-origin) document: its module
// scripts, styles and fonts are CORS fetches, so every asset route is readable
// cross-origin. Must precede all /assets mounts, including retained generations.
app.use('/assets', publicAssetCors);
// Public session-share viewer (GET /s/:id). Before static mounts and the SPA fallback.
app.use(createSharePageRouter({ appRoot: APP_ROOT, publicOrigin: process.env.NASSAJ_PUBLIC_ORIGIN }));
app.use('/assets/generations', createClientPublicationStaticMiddleware(APP_ROOT));
app.use('/assets', express.static(path.join(APP_ROOT, 'dist', 'assets'), { setHeaders: immutableAssetHeaders }));
app.use('/assets', (req, res, next) => {
    let retained;
    try {
        retained = fs.readdirSync(APP_ROOT)
            .filter((name) => name.startsWith('dist.atomic.predeploy-previous-'))
            .sort()
            .reverse()
            .slice(0, 3);
    } catch {
        return next();
    }
    const serve = (index) => {
        if (index >= retained.length) return next();
        const root = path.join(APP_ROOT, retained[index], 'assets');
        return express.static(root, { setHeaders: immutableAssetHeaders })(req, res, () => serve(index + 1));
    };
    return serve(0);
});
// ADR-156 §3.1 (E1): the sealed node static overlay is mounted BEFORE
// express.static(dist) and after every /api route, so a node-owned static site
// (e.g. a node operator's /hub) is served from config/overlay/ without a tracked-path
// write. It serves only files in the owner-sealed manifest, opened O_NOFOLLOW
// with a per-request digest check, under an enforced strict CSP; a corrupt
// manifest disables the overlay and logs node_overlay_invalid without crashing.
// A corrupt manifest is surfaced to the operator by the preflight (W4), which
// re-reads config/overlay/ on demand; here we only log so boot never stalls.
mountNodeOverlay(app, {
    configDir: path.join(APP_ROOT, 'config'),
    onInvalid: (reason, detail) => console.warn(`[node-overlay] ${reason}`, detail?.field ?? ''),
});

// T-1798/T-1799/T-1800: operator-published pages are read from the EXTERNAL
// content root (app-data, never `dist/`), mounted before express.static(dist)
// so a publication keeps its public URL without adding a byte to the client
// asset inventory and without being erased by a generation swap. Delivery is
// sandboxed without `allow-same-origin`, so page script cannot reach this
// origin's session storage. Absent/unusable root => simply off.
mountPublicContent(app, {
    // T-1804: نفس الاستدعاء الذي يُبنى به الأمرُ المحقون في مطالبة الوكيل.
    // مصدرُ حلٍّ واحد لا اثنان: الوكيلُ ينشر حيث يقرأ الخادم، وإلا «نجح» النشرُ
    // وأرجع 404 (بيئةُ الطفل تحمل HOME/XDG_DATA_HOME مُبدَّلين).
    dataRoot: resolvePublicPageContentRoot({ appRoot: APP_ROOT }),
    logger: { info: (message, detail) => console.log(message, detail?.root ?? '') },
});

// Add cache control: HTML files should not be cached, but assets can be cached
app.use(express.static(path.join(APP_ROOT, 'dist'), {
    setHeaders: (res, filePath) => {
        if (filePath.endsWith('.html')) {
            // Prevent HTML caching to avoid service worker issues after builds
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
            res.setHeader('Pragma', 'no-cache');
            res.setHeader('Expires', '0');
        } else if (filePath.match(/\.(js|css|woff2?|ttf|eot|svg|png|jpg|jpeg|gif|ico)$/)) {
            // Cache static assets for 1 year (they have hashed names)
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        }
    }
}));

// API Routes (protected)
// /api/config endpoint removed - no longer needed
// Frontend now uses window.location for WebSocket URLs

// System update endpoint (B-36: privileged — spawns npm/git on the host, so it
// is restricted to admin-level roles, same gate as /api/admin).
const sourceUpdateCreateLimiter = createRateLimiter({ windowMs: 60_000, max: 5, message: 'Too many update requests, please slow down' });
const SOURCE_UPDATE_IDEMPOTENCY_KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// T-1751 (ADR-159, owner decision 2026-09-12): starting an update with
// `activateWhenIdle` + matching consent is the owner's consent to its safe
// restart. The activator
// runs the job's own queued row through the command board's executor once the
// node is idle; it never kills a session and gives up to the button after 24 h.
const localActivationMode = resolveHostUpdateMode() === 'local-main';
// T-1912: a restart is softly held while a scheduled message is due within this
// window (NASSAJ_UPDATE_SCHEDULED_WINDOW_MINUTES, 0 disables). Metadata only.
// Not in local-main: its jobs live outside sourceUpdateJobsDb, so the owner
// would get neither the hold status nor the skip-scheduled-wait override there.
const scheduledUpdateWindowMs = resolveScheduledUpdateWindowMs();
const readScheduledDueSoon = !localActivationMode && scheduledUpdateWindowMs > 0
    ? () => scheduledMessagesService.upcomingDue(scheduledUpdateWindowMs) : null;
const updateAutoActivator = releaseSourceInvalid && !localActivationMode ? null : createUpdateAutoActivator({
    beforeTick: localActivationMode ? async () => {
        const evidence = requestMaintenanceGate.readRecoveryEvidence();
        if (evidence.oidAdmissionIntentPending || (evidence.gateClosed && evidence.identity?.kind === 'oid-pair')) {
            await requestMaintenanceGate.recoverOrDeclareManual({ waitMs: 1000 });
        }
        return !requestMaintenanceGate.readPublicStatus().gateClosed;
    } : undefined,
    jobs: localActivationMode ? localUpdateActivationJobs() : sourceUpdateJobsDb,
    prepareJob: localActivationMode ? job => withLocalUpdateWriterLease('local-update-queue',
        () => ensureLocalUpdateAction(job.id, row => pendingServerActionsDb.enqueueGenerationBoundGlobal(row))) : undefined,
    listQueuedRestarts: () => pendingServerActionsDb.listActionable().filter((row) => row.actionType === 'safe-restart')
        .map(row => localActivationMode ? { ...row, sourceUpdateJobId: row.reason } : row),
    countSessions: countGovernedActiveSessions,
    // B-1448: release mode only; in local-main the reading undercounts (a
    // terminal's lease is a nested retain of its request's http-handler lease).
    openTerminals: localActivationMode ? null : () => summarizeOpenTerminals(),
    executeAsOwner: ({ id, user, idleAtMs, stageMarks }) => executeActionRowAs({ id, user, idleAtMs, stageMarks, wss: app.locals.wss, trigger: localActivationMode ? 'local-update-activate' : 'update-auto-activate' }),
    getUser: (id) => userDb.getUserById(id),
    audit: (action, metadata) => auditLogDb.record(action, { metadata }),
    jobLog: updateJobLog,
    scheduledDueSoon: readScheduledDueSoon,
    idleDebounceMs: resolveAutoActivateIdleDebounceMs(),
});

// ADR-252 S5 (§E): a provider turn, side query or terminal starting or ending
// (its writer lease) drives the auto-activate path's idle debounce instead of
// the 30 s poll; both loops are no-ops until started, and the poll stays the fallback.
onWriterActivity((phase) => {
    updateAutoActivator?.noteActivity(phase);
    updateDeferralScheduler?.noteActivity(phase);
});

/**
 * B-1841: the activator executes safe-restart rows, so it is an update writer too:
 * it never starts where the boot verdict refused writers (e.g. a session overlay).
 */
function startUpdateAutoActivator() {
    startWhenUpdateWritersEnabled(updateAutoActivator);
}

app.post('/api/system/update/jobs', authenticateToken, requireRole('owner'), sourceUpdateCreateLimiter, async (req, res) => {
    try {
        if (process.env.NASSAJ_UPDATE_MODE === 'local-main') {
            return res.status(409).json({ success: false, code: 'local_update_required' });
        }
        if (process.env.NASSAJ_UPDATE_MODE && process.env.NASSAJ_UPDATE_MODE !== 'release') {
            return res.status(503).json({ success: false, code: 'local_update_mode_invalid' });
        }
        if (IS_PLATFORM) {
            return res.status(409).json({ success: false, code: 'platform_update_managed', error: 'Platform releases use the managed deployment workflow.' });
        }
        if (!updateHostCapability.ready || !updateHostCapability.jobStrategy) {
            return res.status(503).json({ success: false, code: 'update_capability_unavailable', error: 'The verified v2 update capability is unavailable.' });
        }
        // B-1841: no worker would ever pick the job up; refuse instead of parking it.
        const writersRefusal = updateWritersRefusal();
        if (writersRefusal) return res.status(writersRefusal.status).json(writersRefusal.body);
        const expectedVersion = req.body?.expectedVersion;
        const idempotencyKey = req.get('Idempotency-Key');
        if (!isNassajReleaseVersion(expectedVersion)) {
            return res.status(400).json({ success: false, code: 'invalid_release_version' });
        }
        if (!SOURCE_UPDATE_IDEMPOTENCY_KEY.test(idempotencyKey || '')) {
            return res.status(400).json({ success: false, code: 'invalid_idempotency_key' });
        }
        const ownerId = req.user?.id;
        if (!Number.isSafeInteger(ownerId)) return res.status(403).json({ success: false, code: 'owner_identity_unavailable' });
        const strategy = updateHostCapability.jobStrategy;
        const deferUntilIdle = req.body?.deferUntilIdle === true;
        // The create path shared by a fresh start and an ADR-253 replacement.
        const createJob = (input) => {
            if (!deferUntilIdle) return sourceUpdateJobsDb.createOrReuse(input);
            // ADR-156 §3.3 (M4): with live sessions the job parks in
            // awaiting_sessions; idle now, it enters accepted directly, and either
            // way carries defer_until_idle=1 so a later worker `active_sessions`
            // refusal can rearm within the same absolute deadline.
            const sessions = countGovernedActiveSessions();
            const initialState = sessions > 0 ? 'awaiting_sessions' : 'accepted';
            const deferred = sourceUpdateJobsDb.createDeferred(
                { ...input, deferralDeadlineAt: Date.now() + DEFER_MAX_MS }, initialState,
            );
            if (!deferred.reused) {
                auditLogDb.record('update_deferral_created', { userId: ownerId, metadata: { jobId: deferred.job.id, initialState } });
            }
            return deferred;
        };
        // ADR-253: replace the owner's stale pending job with the latest release
        // (supersede + create in one transaction; consent for the new version).
        if (req.body?.replaceJobId !== undefined) {
            const replaced = await replaceUpdateJob({
                ownerId, replaceJobId: req.body.replaceJobId, expectedVersion, strategy, deferUntilIdle,
                consentVersion: req.body?.consent?.version, idempotencyKeyHash: hashSourceUpdateIdempotencyKey(idempotencyKey),
                create: createJob,
            }, {
                replacer: updateJobReplacer, discoverLatest: updateLatestRelease.discover,
                fingerprint: sourceUpdateRequestFingerprint, newId: () => crypto.randomUUID(),
            });
            return res.status(replaced.status).json(replaced.body);
        }
        // T-1751 hardened (owner decision 2026-09-12, ADR-159): activateWhenIdle
        // is the owner's consent to a safe restart. auto_activate is set ONLY when
        // the client echoes consent for the exact version it displayed AND that
        // version matches this job's resolved target (expectedVersion). A mismatch
        // is refused (409 update_consent_mismatch); a missing consent leaves
        // auto_activate off, so the command board's yellow-box confirmation
        // remains the activation path. The consent is recorded in the audit log.
        const activateWhenIdle = req.body?.activateWhenIdle === true;
        let autoActivate = false;
        if (activateWhenIdle) {
            const consentVersion = typeof req.body?.consent?.version === 'string' ? req.body.consent.version : null;
            if (consentVersion) {
                if (consentVersion !== expectedVersion) {
                    return res.status(409).json({ success: false, code: 'update_consent_mismatch' });
                }
                autoActivate = true;
            }
        }
        const jobInput = {
            id: crypto.randomUUID(), ownerId, expectedVersion, strategy, autoActivate,
            idempotencyKeyHash: hashSourceUpdateIdempotencyKey(idempotencyKey),
            requestFingerprint: sourceUpdateRequestFingerprint(ownerId, expectedVersion, strategy, autoActivate, deferUntilIdle),
        };
        const created = createJob(jobInput);
        if (created.mismatch) {
            const ownedJob = created.activeConflict && created.job
                ? sourceUpdateJobsDb.getForOwner(created.job.id, ownerId) : null;
            return res.status(409).json({
                success: false, code: created.activeConflict ? 'update_in_progress' : 'idempotency_mismatch',
                ...(ownedJob ? {
                    jobId: ownedJob.id, state: ownedJob.state, targetVersion: ownedJob.expected_version,
                    statusUrl: `/api/system/update/jobs/${encodeURIComponent(ownedJob.id)}`,
                } : {}),
            });
        }
        // Record the consent ONLY after a successful, non-reused creation: never on
        // a rejection (consent mismatch / idempotency conflict return above), and
        // not again when an idempotent request reuses an existing job (qa-critic).
        if (autoActivate && !created.reused) {
            auditLogDb.record('update_consent_recorded', { userId: ownerId, metadata: { version: expectedVersion, jobId: created.job.id } });
        }
        return res.status(202).json({
            jobId: created.job.id,
            state: created.job.state,
            statusUrl: `/api/system/update/jobs/${created.job.id}`,
            reused: created.reused,
            retryAfterMs: 1000,
        });
    } catch (error) {
        const response = sourceUpdateErrorPayload(error);
        return res.status(response.status).json(response.body);
    }
});

// Is this update job still running? Stated positively and independently, NOT
// derived by negating "is this row abandoned": that predicate answers false for
// a row whose job row is GONE, and negating it would then call a deleted job
// live — the orphan the stale-row check exists to find (ADR-156 ح-3).
const isSourceUpdateJobLive = (jobId) => {
    if (typeof jobId !== 'string' || jobId.length === 0) return false;
    const job = sourceUpdateJobsDb.getById(jobId);
    if (!job) return false;
    return !SUPERSEDABLE_UPDATE_JOB_STATES.has(job.state);
};

// Read-only update pre-flight (ADR-156 أ.5, WI-7/T-1719). Diagnoses the ten
// failures that are predictable BEFORE any write, each with a single bilingual
// reason and a single action. It never writes: the repairs it names are
// performed by the update job under the writer lease, never by this GET.
const updatePreflight = createUpdatePreflight({
    appRoot: APP_ROOT,
    activeSessionCount: countGovernedActiveSessions,
    listQueuedSafeRestarts: () => pendingServerActionsDb.listActionable().filter((row) => row.actionType === 'safe-restart'),
    isSourceUpdateJobLive,
});

/**
 * T-2024 S3 (ADR-207): background prestaging of the latest release on
 * release-mode git-checkout-v2 nodes. Automatic and immediate, with no user
 * setting (T-2270); a busy server is waited out. NASSAJ_UPDATE_PRESTAGE=0 is
 * the operator's kill switch. Never fails startup.
 */
function createNodeUpdatePrestager() {
    if (releaseSourceInvalid || !updateReleaseDiscovery || updateHostCapability.jobStrategy !== 'git-checkout-v2') return null;
    const controlRoot = createUpdateMaintenanceGate({ projectPath: APP_ROOT }).paths.controlRoot;
    const slot = createPrestageSlot({ appRoot: APP_ROOT, controlRoot });
    // Its own preflight: active sessions never block a prestage (owner decision 1).
    const preflight = createUpdatePreflight({
        appRoot: APP_ROOT, activeSessionCount: () => 0, isSourceUpdateJobLive,
        listQueuedSafeRestarts: () => pendingServerActionsDb.listActionable().filter((row) => row.actionType === 'safe-restart'),
    });
    return createUpdatePrestager({
        appRoot: APP_ROOT, slot,
        buildPrestage: createPrestageCandidateBuilder({ appRoot: APP_ROOT, controlRoot,
            loadedRuntimeCommit: () => SERVER_RUNTIME_IDENTITY.runtimeCommit }),
        discoverRelease: updateReleaseDiscovery,
        readRuntime: () => ({
            updateMode: process.env.NASSAJ_UPDATE_MODE, isPlatform: IS_PLATFORM,
            hostReady: updateHostCapability.ready, jobStrategy: updateHostCapability.jobStrategy,
            runtimeVersion: SERVER_RUNTIME_IDENTITY.runtimeVersion, runtimeCommit: SERVER_RUNTIME_IDENTITY.runtimeCommit,
            builderBuildId: SERVER_BUILD_ID_LOADED_AT_STARTUP,
        }),
        hasActiveJob: () => sourceUpdateJobsDb.listRuntimeReferences().length > 0,
        // B-2283: a job that only waits for the node lets a newer release be prepared; read at call time.
        inspectActiveJobs: createActiveJobInspector({
            jobs: sourceUpdateJobsDb, evaluate: (job, version) => updateJobReplacer.evaluate(job, version),
        }),
        listJobReferences: () => sourceUpdateJobsDb.listCandidateRetentionReferences(),
        lookupJob: (jobId) => {
            const job = sourceUpdateJobsDb.getById(jobId);
            return job ? { state: job.state, transactionId: job.transaction_id ?? null } : null;
        },
        readJournal: () => createUpdateMaintenanceGate({ projectPath: APP_ROOT }).readRecoveryEvidence(),
        runPreflight: preflight,
        sampleResources: () => systemResourceSampler.sample(),
        readMemAvailable: () => readMemAvailableBytes(),
        readFreeDisk: () => readFreeBytes(controlRoot),
        runGit: (args) => runFile('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: APP_ROOT }),
    });
}
try {
    updatePrestager = createNodeUpdatePrestager();
} catch (error) {
    console.warn('[update-prestager] disabled:', error?.code || error?.message || 'unknown');
}
// ADR-216 §3.3: the dedicated restart issuer of a re-attach (never the job-bound
// queueSourceUpdateRestart), bound to the build id this process loaded.
const queueSourceAttachRestart = createSourceAttachRestartIssuer({
    actions: pendingServerActionsDb, buildAction: buildPendingAction,
    currentBuildId: () => SERVER_BUILD_ID_LOADED_AT_STARTUP,
    audit: (action, details) => auditLogDb.record(action, details),
});
/** ADR-216: the owner's re-attach of a detached checkout; null when this is not a git checkout. */
function createNodeSourceAttachService() {
    if (IS_PLATFORM || !fs.existsSync(path.join(APP_ROOT, '.git'))) return null;
    const controlRoot = defaultSourceUpdateControlRoot(APP_ROOT);
    const remote = process.env.NASSAJ_UPDATE_REMOTE || 'origin';
    const branch = process.env.NASSAJ_UPDATE_BRANCH || 'main';
    return createSourceAttachService({
        appRoot: APP_ROOT, controlRoot, remote, branch,
        configuredRemoteUrl: () => resolveReleaseSource(process.env, {
            lockPath: path.join(APP_ROOT, 'config', 'release-source.lock.json'),
        }).repositoryUrl,
        git: createAttachGit({ appRoot: APP_ROOT, env: process.env }),
        bootBlockedDetached: () => updateHostCapability.blockedReasonCode === 'detached_head',
        probe: () => defaultGitCheckoutProbe({ appRoot: APP_ROOT, remote, branch }),
        acquireLease: (options) => requestMaintenanceGate.acquireExclusiveSourceRefLease(options),
        readQuiescence: createServerQuiescenceReader({
            readGate: () => requestMaintenanceGate.readPublicStatus(),
            hasUnfinishedJobs: () => sourceUpdateJobsDb.hasUnfinished(),
            controlRoot,
        }),
        queueRestart: queueSourceAttachRestart,
        verifySignedRelease: verifySignedReleasePort,
        requireVerified: () => releasePolicyRequiresVerification(process.env),
        deadlineMs: attachFetchDeadlineMs(process.env),
        summarizeOpenTerminals: () => summarizeOpenTerminals(),
        audit: (action, details) => auditLogDb.record(action, details),
    });
}
try {
    sourceAttachService = createNodeSourceAttachService();
} catch (error) {
    console.warn('[source-attach] disabled:', error?.code || error?.message || 'unknown');
}
// ADR-207 S5: the owner's release view reads the prestage status; the
// re-confirm route wakes the auto-activator (T-2024 S0 follow-up).
setUpdateRouteHooks({
    prestageStatus: updatePrestager ? () => updatePrestager.status() : null,
    yieldPrestage: updatePrestager ? () => updatePrestager.yieldToActivation() : null,
    // T-2025: the banner shares this node's discovery cache, and a release it
    // discovers wakes the prestager once instead of at the next 30 min poll.
    releaseDiscovery: updateReleaseDiscovery,
    noteReleaseDiscovered: updatePrestager ? (release) => updatePrestager.noteRelease(release) : null,
    wakeAutoActivator: updateAutoActivator ? () => updateAutoActivator.wake() : null,
    sourceAttach: sourceAttachService,
});

// Its own limiter, not the POST instance: sharing one bucket would let a burst
// of read-only diagnoses consume the allowance the owner needs to actually
// start an update (ADR-156 م-3). It spawns `git ls-remote` and touches the
// network, so it is rate limited on its own terms; single-flight inside the
// service keeps a burst of clicks to one probe.
const updatePreflightLimiter = createRateLimiter({ windowMs: 60_000, max: 5, message: 'Too many preflight requests, please slow down' });

app.get('/api/system/update/preflight', authenticateToken, requireRole('owner'), updatePreflightLimiter, async (_req, res) => {
    try {
        if (IS_PLATFORM) {
            return res.status(409).json({ success: false, code: 'platform_update_managed', error: 'Platform releases use the managed deployment workflow.' });
        }
        if (!updateHostCapability.ready || !updateHostCapability.jobStrategy) {
            return res.status(503).json({ success: false, code: 'update_capability_unavailable', error: 'The verified v2 update capability is unavailable.' });
        }
        return res.json(preflightResponse(await updatePreflight(), readUpdateWriters()));
    } catch (error) {
        console.error('[update-preflight] diagnosis failed:', error?.message || 'unknown error');
        return res.status(500).json({ success: false, code: 'update_preflight_unavailable' });
    }
});

// Owner-only storage figures for the insufficient_disk blocker. /health is
// unauthenticated, so it publishes the blocker code but never the byte counts;
// the update modal reads them here at the same authorization level as starting
// an update. statfs only: no git, no network, no writes.
const updateStorageLimiter = createRateLimiter({ windowMs: 60_000, max: 30, message: 'Too many storage requests, please slow down' });

app.get('/api/system/update/storage', authenticateToken, requireRole('owner'), updateStorageLimiter, (_req, res) => {
    res.set('Cache-Control', 'no-store');
    if (IS_PLATFORM) {
        return res.status(409).json({ success: false, code: 'platform_update_managed', error: 'Platform releases use the managed deployment workflow.' });
    }
    if (!updateHostCapability.ready) {
        return res.status(503).json({ success: false, code: 'update_capability_unavailable', error: 'The verified v2 update capability is unavailable.' });
    }
    try {
        const storage = evaluateUpdateStorage({ appRoot: APP_ROOT, env: process.env });
        return res.json({ ok: storage.ok, code: storage.ok ? null : storage.code, blockedStorage: publicStorageFigures(storage) });
    } catch (error) {
        console.error('[update-storage] evaluation failed:', error?.message || 'unknown error');
        return res.status(500).json({ success: false, code: 'update_storage_unavailable' });
    }
});

// B-1605: the owner's exit from a stuck job. Fail closed — allowed only when no
// restart or worker is live for it, the maintenance gate is OPEN and the
// running runtime is provably the pre-update one (services/update-job-abandon.js).
const updateJobAbandoner = createUpdateJobAbandoner({
    jobs: sourceUpdateJobsDb, actions: pendingServerActionsDb, audit: auditLogDb,
    transact: (fn) => getConnection().transaction(fn)(),
    readGate: () => requestMaintenanceGate.readRecoveryEvidence(),
    controlRoot: () => requestMaintenanceGate.paths.controlRoot,
    isRestartInFlight: isServerActionRestartInFlight,
    isSafeRestartRunning: () => isSafeRestartProcessRunning(),
    isLeaseOwnerAlive: isSourceUpdateLeaseOwnerAlive,
    readHead: () => readSourceHead(APP_ROOT),
    runtimeCommit: () => SERVER_RUNTIME_IDENTITY.runtimeCommit,
});
// ADR-253: one-click replacement of a stale pending job by the latest release.
const updateJobReplacer = createUpdateJobReplacer({
    jobs: sourceUpdateJobsDb, actions: pendingServerActionsDb, audit: auditLogDb,
    transact: (fn) => getConnection().transaction(fn)(),
    abandoner: updateJobAbandoner, settleRows: settleSourceUpdateJobRows,
    compareVersions: compareNassajReleaseVersions,
    // F6: read at call time (the orchestrator may be disabled after start); a no-op on git-checkout-v2.
    afterTerminal: (context) => updateRuntimeOrchestrator?.afterTerminal(context),
});
const sourceUpdateAbandonLimiter = createRateLimiter({ windowMs: 60_000, max: 10, message: 'Too many abandon requests, please slow down' });
app.post('/api/system/update/jobs/:jobId/abandon', authenticateToken, requireRole('owner'), sourceUpdateAbandonLimiter,
    createAbandonUpdateJobHandler({ abandoner: updateJobAbandoner }));

// Discovery is owner-scoped and read-only, just like the individual job snapshot.
app.get('/api/system/update/jobs/active', authenticateToken, requireRole('owner'), (req, res) => {
    const ownerId = req.user?.id;
    if (!Number.isSafeInteger(ownerId) || ownerId < 1) {
        return res.status(403).json({ success: false, code: 'owner_identity_unavailable' });
    }
    const job = sourceUpdateJobsDb.getActiveForOwner(ownerId);
    res.set('Cache-Control', 'no-store');
    return res.json({ job: job ? toActiveUpdateJobPayload(job, updateJobAbandoner.evaluate(job),
        updateJobReplacer.evaluate(job, updateLatestRelease.peek())) : null,
        automaticReturn: deriveAutomaticReturn(readAutomaticReturnEvidence(), SERVER_RUNTIME_IDENTITY.runtimeVersion) });
});

/** The gate's last automatic return (ADR-283), or null; an unreadable journal tells nothing. */
function readAutomaticReturnEvidence() {
    try { return requestMaintenanceGate.readRecoveryEvidence().automaticReturn ?? null; } catch { return null; }
}

app.get('/api/system/update/jobs/:jobId', authenticateToken, requireRole('owner'), (req, res) => {
    const ownerId = req.user?.id;
    const job = Number.isSafeInteger(ownerId) ? sourceUpdateJobsDb.getForOwner(req.params.jobId, ownerId) : null;
    if (!job) return res.status(404).json({ success: false, code: 'update_job_not_found' });
    const failure = deriveUpdateJobFailure(job, sourceUpdateJobsDb);
    const autoActivation = updateAutoActivator?.statusFor(job.id) ?? null;
    return res.json({
        jobId: job.id, state: job.state, expectedVersion: job.expected_version,
        strategy: job.strategy, progressSeq: job.progress_seq,
        // Flat failure contract (T-1750): the client reads these directly. The
        // nested `error` object is kept unchanged for backward compatibility.
        targetVersion: job.expected_version,
        failedPhase: failure.failedPhase,
        errorCode: failure.errorCode,
        message: failure.message,
        // T-1804: WHICH files drifted, structurally. The message is sanitized
        // (paths folded to basenames), so naming them there misled the operator.
        manifestDrift: failure.manifestDrift,
        // ADR-283 §3.6: set when this release could not start and the previous one came back by itself.
        automaticReturn: deriveUpdateJobAutomaticReturn(job, sourceUpdateJobsDb,
            { evidence: readAutomaticReturnEvidence(), runtimeVersion: SERVER_RUNTIME_IDENTITY.runtimeVersion }),
        error: job.error_code ? { code: job.error_code, message: job.error_message } : null,
        createdAt: job.created_at, updatedAt: job.updated_at, completedAt: job.completed_at,
        activationTargetDigest: job.activation_identity_sha256 ?? null,
        autoActivate: job.auto_activate === 1,
        autoActivation,
        // ADR-156 §3.3 (M15): only present while the job is parked in
        // awaiting_sessions. sessionCount and gateReason are live at request time.
        deferral: deriveUpdateJobDeferral(job, {
            sessionCount: (() => { try { return countGovernedActiveSessions(); } catch { return null; } })(),
            gateReason: updateDeferralScheduler?.getLastGateReason() ?? null,
        }),
        // T-1912: only while scheduled messages are what holds the restart
        // (waiting_scheduled); count and earliest due time, never content or owners.
        scheduledDueSoon: deriveUpdateJobScheduledDueSoon(job, autoActivation),
        // ADR-207 S5: `prestaged` (adopted a prestaged candidate, «محضَّر مسبقاً»)
        // and `prestageRejectedReason` (adoption tried, fell back to a build).
        ...deriveUpdateJobPrestage(job, sourceUpdateJobsDb),
        // B-1605: the dialog polls this snapshot; it carries the same flag as /jobs/active.
        ...abandonFields(updateJobAbandoner.evaluate(job)),
        // ADR-253 F3: whether the dialog may offer the latest release instead.
        ...replaceFields(updateJobReplacer.evaluate(job, updateLatestRelease.peek())),
        // ADR-252 S6: T0 for the dialog clock, and a ~1 s poll hint while the job moves (M1).
        activationIdleAtMs: deriveUpdateJobActivationIdleAt(job, updateAutoActivator?.activationIdleAtFor?.(job.id)),
        ...deriveUpdateJobPollHint(job, autoActivation),
        // Stage timers: creation/completion time and when each state was entered (epoch ms).
        ...deriveUpdateJobTimeline(job, sourceUpdateJobsDb),
    });
});

// ADR-156 §3.3: cancel an owner-deferred update. Owner-only, rate limited, and
// accepted ONLY while the job is parked in awaiting_sessions — cancelDeferred is
// scoped to (jobId, ownerId, state='awaiting_sessions'), so any other state,
// another owner, or a missing job returns 409 update_not_cancellable.
const sourceUpdateCancelLimiter = createRateLimiter({ windowMs: 60_000, max: 10, message: 'Too many cancel requests, please slow down' });
app.post('/api/system/update/jobs/:jobId/cancel', authenticateToken, requireRole('owner'), sourceUpdateCancelLimiter, (req, res) => {
    const ownerId = req.user?.id;
    if (!Number.isSafeInteger(ownerId)) return res.status(403).json({ success: false, code: 'owner_identity_unavailable' });
    const cancelled = sourceUpdateJobsDb.cancelDeferred(req.params.jobId, ownerId);
    if (!cancelled) return res.status(409).json({ success: false, code: 'update_not_cancellable' });
    auditLogDb.record('update_deferral_cancelled', { userId: ownerId, metadata: { jobId: req.params.jobId } });
    return res.json({ jobId: req.params.jobId, state: 'cancelled' });
});

// T-1912: owner "update now" — skip ONLY the scheduled-message hold on this
// job's restart. Live sessions and every safe-restart gate still apply. Accepted
// only for the owner's own auto-activating job parked in restart_queued (the one
// state the hold applies to); otherwise 409 update_not_overridable.
const sourceUpdateOverrideLimiter = createRateLimiter({ windowMs: 60_000, max: 10, message: 'Too many override requests, please slow down' });
app.post('/api/system/update/jobs/:jobId/skip-scheduled-wait', authenticateToken, requireRole('owner'), sourceUpdateOverrideLimiter, (req, res) => {
    const ownerId = req.user?.id;
    if (!Number.isSafeInteger(ownerId)) return res.status(403).json({ success: false, code: 'owner_identity_unavailable' });
    const job = sourceUpdateJobsDb.getForOwner(req.params.jobId, ownerId);
    if (!job) return res.status(404).json({ success: false, code: 'update_job_not_found' });
    if (job.state !== 'restart_queued' || job.auto_activate !== 1 || !updateAutoActivator?.overrideScheduled(job.id)) {
        return res.status(409).json({ success: false, code: 'update_not_overridable' });
    }
    auditLogDb.record('update_scheduled_override', { userId: ownerId, metadata: { jobId: job.id } });
    // ADR-252 S5: the owner lifted the scheduled hold; it lapses now, not at the next poll.
    updateAutoActivator.noteActivity('ended');
    return res.json({ jobId: job.id, state: job.state, scheduledOverride: true });
});

// B-1448 slice 2: owner "close N terminals and update". Closes every open
// terminal (all members, attached and detached) only when the request echoes
// the snapshot the owner saw; a changed set is 409 terminals_changed.
const closeTerminalsLimiter = createRateLimiter({ windowMs: 60_000, max: 10, message: 'Too many close requests, please slow down' });
app.post('/api/system/update/jobs/:jobId/close-terminals', authenticateToken, requireRole('owner'), closeTerminalsLimiter, createCloseTerminalsHandler({
    getJobForOwner: (jobId, ownerId) => sourceUpdateJobsDb.getForOwner(jobId, ownerId),
    summarizeOpenTerminals: () => summarizeOpenTerminals(),
    closeAllTerminals: () => terminateAllStandaloneTerminalsForUpdate() + terminateAllShellSessionsForUpdate(),
    activateNow: updateAutoActivator ? (jobId) => updateAutoActivator.activateNow(jobId) : null,
    closeTerminalsRefusal: updateAutoActivator ? (jobId) => updateAutoActivator.closeTerminalsRefusal(jobId) : null,
    audit: (action, details) => auditLogDb.record(action, details),
}));

// T-1768: the job's live terminal log, read from a byte offset so the modal
// polls only what is new. Owner-only and already sanitized at write time.
const updateJobLogLimiter = createRateLimiter({ windowMs: 60_000, max: 240, message: 'Too many log requests, please slow down' });
app.get('/api/system/update/jobs/:jobId/log', authenticateToken, requireRole('owner'), updateJobLogLimiter, (req, res) => {
    const ownerId = req.user?.id;
    const job = Number.isSafeInteger(ownerId) ? sourceUpdateJobsDb.getForOwner(req.params.jobId, ownerId) : null;
    if (!job) return res.status(404).json({ success: false, code: 'update_job_not_found' });
    const requested = Number.parseInt(String(req.query.offset ?? '0'), 10);
    const chunk = updateJobLog.read(job.id, Number.isSafeInteger(requested) ? requested : 0);
    res.set('Cache-Control', 'no-store');
    return res.json({ ...chunk, state: job.state });
});

// Removed synchronous v1 endpoint: never alias it to the async job contract.
app.post('/api/system/update', authenticateToken, requireRole('owner'), (_req, res) => res.status(410).json({
    success: false,
    code: 'update_protocol_upgrade_required',
    statusUrl: '/api/system/update/jobs',
}));

const expandWorkspacePath = (inputPath) => {
    if (!inputPath) return inputPath;
    if (inputPath === '~') {
        return WORKSPACES_ROOT;
    }
    if (inputPath.startsWith('~/') || inputPath.startsWith('~\\')) {
        return path.join(WORKSPACES_ROOT, inputPath.slice(2));
    }
    return inputPath;
};

// Browse filesystem endpoint for project suggestions - uses existing getFileTree
app.get('/api/browse-filesystem', authenticateToken, async (req, res) => {
    try {
        const { path: dirPath } = req.query;

        console.log('[API] Browse filesystem request for path:', dirPath);
        console.log('[API] WORKSPACES_ROOT is:', WORKSPACES_ROOT);
        // Default to home directory if no path provided
        const defaultRoot = WORKSPACES_ROOT;
        let targetPath = dirPath ? expandWorkspacePath(dirPath) : defaultRoot;

        // Resolve and normalize the path
        targetPath = path.resolve(targetPath);

        // Security check - ensure path is within allowed workspace root
        const validation = await validateWorkspacePath(targetPath);
        if (!validation.valid) {
            return res.status(403).json({ error: validation.error });
        }
        const resolvedPath = validation.resolvedPath || targetPath;
        // B-1373: do not browse into credential locations (~/.ssh, ~/.nassaj-users …).
        if (isSecretPath(resolvedPath)) {
            return res.status(403).json({ error: 'Path is not allowed' });
        }
        // ADR-233: in 'members' mode a project hidden from the caller answers as
        // a missing directory, and its folder is dropped from listings below.
        const browserId = coerceUserId(req.user?.id);
        if (!isWorkspaceDirBrowsable(resolvedPath, browserId)) {
            return res.status(404).json({ error: 'Directory not accessible' });
        }

        // Security check - ensure path is accessible
        try {
            await fs.promises.access(resolvedPath);
            const stats = await fs.promises.stat(resolvedPath);

            if (!stats.isDirectory()) {
                return res.status(400).json({ error: 'Path is not a directory' });
            }
        } catch (err) {
            return res.status(404).json({ error: 'Directory not accessible' });
        }

        // Use existing getFileTree function with shallow depth (only direct children)
        const fileTree = await getFileTree(resolvedPath, 1, 0, false); // maxDepth=1, showHidden=false

        // Filter only directories and format for suggestions
        const directories = filterBrowsableWorkspaceDirs(
            fileTree.filter(item => item.type === 'directory'), browserId)
            .map(item => ({
                path: item.path,
                name: item.name,
                type: 'directory'
            }))
            .sort((a, b) => {
                const aHidden = a.name.startsWith('.');
                const bHidden = b.name.startsWith('.');
                if (aHidden && !bHidden) return 1;
                if (!aHidden && bHidden) return -1;
                return a.name.localeCompare(b.name);
            });

        // Add common directories if browsing home directory
        const suggestions = [];
        let resolvedWorkspaceRoot = defaultRoot;
        try {
            resolvedWorkspaceRoot = await fsPromises.realpath(defaultRoot);
        } catch (error) {
            // Use default root as-is if realpath fails
        }
        if (resolvedPath === resolvedWorkspaceRoot) {
            const commonDirs = ['Desktop', 'Documents', 'Projects', 'Development', 'Dev', 'Code', 'workspace'];
            const existingCommon = directories.filter(dir => commonDirs.includes(dir.name));
            const otherDirs = directories.filter(dir => !commonDirs.includes(dir.name));

            suggestions.push(...existingCommon, ...otherDirs);
        } else {
            suggestions.push(...directories);
        }

        res.json({
            path: resolvedPath,
            suggestions: suggestions
        });

    } catch (error) {
        console.error('Error browsing filesystem:', error);
        res.status(500).json({ error: 'Failed to browse filesystem' });
    }
});

app.post('/api/create-folder', authenticateToken,
    applicationWriterLeaseMiddleware('file-create'), async (req, res) => {
    try {
        const { path: folderPath } = req.body;
        if (!folderPath) {
            return res.status(400).json({ error: 'Path is required' });
        }
        const expandedPath = expandWorkspacePath(folderPath);
        const resolvedInput = path.resolve(expandedPath);
        const validation = await validateWorkspacePath(resolvedInput);
        if (!validation.valid) {
            return res.status(403).json({ error: validation.error });
        }
        const targetPath = validation.resolvedPath || resolvedInput;
        // B-1373: never create folders inside credential locations.
        // B-1691 (qa F5): nor inside a `.git` directory, lexically or for real.
        if (isSecretPath(targetPath) || pathHasGitDirSegment(resolvedInput) || pathHasGitDirSegment(targetPath)) {
            return res.status(403).json({ error: 'Path is not allowed' });
        }
        const parentDir = path.dirname(targetPath);
        // ADR-233: a parent inside a project hidden from the caller answers as a
        // missing one, before any existence probe (404 vs 409 would name folders).
        if (!isWorkspaceDirBrowsable(parentDir, coerceUserId(req.user?.id))) {
            return res.status(404).json({ error: 'Parent directory does not exist' });
        }
        // ADR-282: no folder inside a project the caller was not added to.
        if (!isFolderOpenForProject(targetPath, coerceUserId(req.user?.id))) {
            const refusal = inadmissiblePathError();
            return res.status(refusal.statusCode).json({ error: refusal.message, code: refusal.code });
        }
        try {
            await fs.promises.access(parentDir);
        } catch (err) {
            return res.status(404).json({ error: 'Parent directory does not exist' });
        }
        try {
            await fs.promises.access(targetPath);
            return res.status(409).json({ error: 'Folder already exists' });
        } catch (err) {
            // Folder doesn't exist, which is what we want
        }
        try {
            await fs.promises.mkdir(targetPath, { recursive: false });
            res.json({ success: true, path: targetPath });
        } catch (mkdirError) {
            if (mkdirError.code === 'EEXIST') {
                return res.status(409).json({ error: 'Folder already exists' });
            }
            throw mkdirError;
        }
    } catch (error) {
        console.error('Error creating folder:', error);
        res.status(500).json({ error: 'Failed to create folder' });
    }
});

// Read file content endpoint
app.get('/api/projects/:projectId/file', authenticateToken, async (req, res) => {
    try {
        const { projectId } = req.params;
        const { filePath } = req.query;


        // Security: ensure the requested path is inside the project root
        if (!filePath) {
            return res.status(400).json({ error: 'Invalid file path' });
        }

        // B-PRIV guard: 404 (not 403) when the project is not visible to this
        // user, so a private project's existence is never disclosed.
        if (!isProjectVisible(projectId, coerceUserId(req.user?.id))) {
            return res.status(404).json({ error: 'Project not found' });
        }

        // Resolve the absolute project root via the DB-backed helper; the
        // caller passes the DB-assigned `projectId`, not a folder name.
        const projectRoot = await projectsDb.getProjectPathById(projectId);
        if (!projectRoot) {
            return res.status(404).json({ error: 'Project not found' });
        }

        // Resolve + canonicalize (follows symlinks) via the shared read guard so
        // a symlink inside the tree pointing outside it cannot leak an arbitrary
        // file (B-159). Open only the verified real path; SQLite content is
        // refused from the opened descriptor before anything is returned.
        // B-1593: a project secret file needs `confirmSecret=1` on the request.
        // B-1825: and an owner/admin caller; a member gets 403 secret_file_admin_only.
        // B-1689: a chat session's overlay copy when the editor names its session.
        const fileScope = resolveFileRootOrRespond(req, res, projectRoot, req.query.sessionId, 'read');
        if (!fileScope) return;
        const fileRoot = fileScope.root;
        const requestedPath = rebaseRequestedPath(filePath, projectRoot, fileRoot);
        const guard = await openReadableProjectFile(fileRoot, requestedPath, {
            confirmSecret: isSecretFileConfirmed(req.query.confirmSecret),
            // B-1825: only a platform owner/admin may open a project secret file
            // (in IS_PLATFORM mode every request is the owner; see secret-file-access.js).
            secretReader: roleSatisfies(req.user?.role, 'admin'),
            trustedOverlayRoot: fileScope.overlay,
            // T-2161: an admin's live unlock of a protected root (never an overlay).
            protectedRootUnlocked: fileScope.protectedRootUnlocked === true,
        });
        if (!guard.valid) {
            if (guard.code === 'ENOENT') {
                return res.status(404).json({ error: 'File not found' });
            }
            if (guard.code === 'SECRET_ADMIN_ONLY') {
                auditSecretFileDenied(req, projectId, fileRoot, path.resolve(fileRoot, requestedPath), 'read', fileScope);
                return sendSecretFileAdminOnly(res);
            }
            if (guard.code === 'SECRET_TOO_LARGE') {
                return sendSecretFileTooLarge(res);
            }
            if (guard.code === 'SECRET_CONFIRMATION_REQUIRED') {
                return sendSecretFileConfirmationRequired(res);
            }
            if (guard.code === 'NOT_A_REGULAR_FILE') {
                return sendNotARegularFile(res);
            }
            return res.status(403).json({ error: 'Path must be under project root' });
        }
        if (guard.secretFile) {
            res.set('Cache-Control', 'no-store');
            auditSecretFileAccess(req, projectId, fileRoot, guard.resolved, 'read', fileScope);
        }

        // Defense in depth: this route returns JSON (never raw renderable bytes),
        // but forbid MIME sniffing anyway so the response can never be coerced
        // into an active document.
        res.setHeader('X-Content-Type-Options', 'nosniff');
        let text;
        try {
            // B-1644: serve only the bytes the guard inspected; a larger file or a
            // non-regular file is refused without being read into memory.
            text = await guardedFileText(guard);
        } finally {
            await guard.handle.close();
        }
        if (text.refusal) return res.status(text.refusal.status).json(text.refusal.body);
        if (fileScope.protectedRootUnlocked) {
            return sendUncachedJson(res, 200, { content: text.content, path: guard.resolved });
        }
        res.json({ content: text.content, path: guard.resolved });
    } catch (error) {
        console.error('Error reading file:', error);
        if (error.code === 'ENOENT') {
            res.status(404).json({ error: 'File not found' });
        } else if (error.code === 'EACCES') {
            res.status(403).json({ error: 'Permission denied' });
        } else {
            res.status(500).json({ error: error.message });
        }
    }
});

// Serve raw file bytes for previews and downloads.
app.get('/api/projects/:projectId/files/content', authenticateToken, async (req, res) => {
    try {
        const { projectId } = req.params;
        const { path: filePath } = req.query;


        // Security: ensure the requested path is inside the project root
        if (!filePath) {
            return res.status(400).json({ error: 'Invalid file path' });
        }

        // B-PRIV guard: 404 (not 403) when the project is not visible to the user.
        if (!isProjectVisible(projectId, coerceUserId(req.user?.id))) {
            return res.status(404).json({ error: 'Project not found' });
        }

        // Projects are now addressed by DB `projectId`, resolved to their path here.
        const projectRoot = await projectsDb.getProjectPathById(projectId);
        if (!projectRoot) {
            return res.status(404).json({ error: 'Project not found' });
        }

        // Resolve + canonicalize (follows symlinks) via the shared read guard.
        // path.resolve + startsWith alone is lexical and would let a symlink
        // inside the tree pointing outside it stream an arbitrary file (B-159).
        // The realpath check runs BEFORE the file is opened; we then stream only
        // the verified real path. A missing file/component surfaces as ENOENT.
        // SQLite content is refused from the opened descriptor (header sniff).
        // B-1593: a project secret file needs `confirmSecret=1` on the request.
        // B-1825: and an owner/admin caller; a member gets 403 secret_file_admin_only.
        const fileScope = resolveFileRootOrRespond(req, res, projectRoot, req.query.sessionId, 'read');
        if (!fileScope) return;
        const fileRoot = fileScope.root;
        const requestedPath = rebaseRequestedPath(filePath, projectRoot, fileRoot);
        const guard = await openReadableProjectFile(fileRoot, requestedPath, {
            confirmSecret: isSecretFileConfirmed(req.query.confirmSecret),
            // B-1825: only a platform owner/admin may open a project secret file
            // (in IS_PLATFORM mode every request is the owner; see secret-file-access.js).
            secretReader: roleSatisfies(req.user?.role, 'admin'),
            trustedOverlayRoot: fileScope.overlay,
            // T-2161: an admin's live unlock of a protected root (never an overlay).
            protectedRootUnlocked: fileScope.protectedRootUnlocked === true,
        });
        if (!guard.valid) {
            if (guard.code === 'ENOENT') {
                return res.status(404).json({ error: 'File not found' });
            }
            if (guard.code === 'SECRET_ADMIN_ONLY') {
                auditSecretFileDenied(req, projectId, fileRoot, path.resolve(fileRoot, requestedPath), 'download', fileScope);
                return sendSecretFileAdminOnly(res);
            }
            if (guard.code === 'SECRET_TOO_LARGE') {
                return sendSecretFileTooLarge(res);
            }
            if (guard.code === 'SECRET_CONFIRMATION_REQUIRED') {
                return sendSecretFileConfirmationRequired(res);
            }
            if (guard.code === 'NOT_A_REGULAR_FILE') {
                return sendNotARegularFile(res);
            }
            return res.status(403).json({ error: 'Path must be under project root' });
        }
        if (guard.secretFile) {
            auditSecretFileAccess(req, projectId, fileRoot, guard.resolved, 'download', fileScope);
        }

        // Content type from the requested name's extension; nosniff, a
        // sandboxing CSP and a download disposition for active document types
        // keep a direct (cookie-authenticated) navigation inert (B-158, M9).
        applyRawFileResponseHeaders(res, mime.lookup(guard.resolved) || 'application/octet-stream');
        // T-2161: nothing read under a protected-root unlock is cached or 304'd.
        if (guard.secretFile || fileScope.protectedRootUnlocked) {
            res.set('Cache-Control', 'no-store');
        } else if (await applyFileEtag(req, res, guard)) {
            // Live preview polling: the client's copy is current (weak ETag, never for secrets).
            await guard.handle.close();
            res.status(304).end();
            return;
        }

        // Stream the already-opened, sniffed descriptor (closed on end) so the
        // checked bytes are the served bytes. A file the guard read whole (and
        // inspected for service secrets) is sent from that buffer.
        if (guard.content) {
            await guard.handle.close();
            res.end(guard.content);
            return;
        }
        const fileStream = guard.handle.createReadStream();
        fileStream.pipe(res);

        fileStream.on('error', (error) => {
            console.error('Error streaming file:', error);
            if (!res.headersSent) {
                res.status(500).json({ error: 'Error reading file' });
            }
        });

    } catch (error) {
        console.error('Error serving binary file:', error);
        if (!res.headersSent) {
            res.status(500).json({ error: error.message });
        }
    }
});

// Save file content endpoint
app.put('/api/projects/:projectId/file', authenticateToken,
    applicationWriterLeaseMiddleware('file-save'), async (req, res) => {
    try {
        const { projectId } = req.params;
        const { filePath, content } = req.body;


        // Security: ensure the requested path is inside the project root
        if (!filePath) {
            return res.status(400).json({ error: 'Invalid file path' });
        }

        if (content === undefined) {
            return res.status(400).json({ error: 'Content is required' });
        }

        // B-138 write guard: reject when the caller may not WRITE here (creator /
        // member, ADR-282 — NOT mere public visibility). 403 when the caller sees
        // the project, else 404, so a hidden one is not disclosed (B-PRIV).
        if (!projectsDb.isProjectWritableByUser(projectId, coerceUserId(req.user?.id))) {
            return sendProjectWriteRefusal(req, res, projectId);
        }

        // Projects are now addressed by DB `projectId`, resolved to their path here.
        const projectRoot = await projectsDb.getProjectPathById(projectId);
        if (!projectRoot) {
            return res.status(404).json({ error: 'Project not found' });
        }

        // Route through the SHARED guard, exactly like every sibling mutate
        // endpoint (create / rename / delete / upload). This block used to
        // re-implement the boundary locally as `resolved.startsWith(root)`,
        // which is purely LEXICAL: it never canonicalized, so a symlink planted
        // inside the tree (a cloned repo can ship one) let this write land on an
        // arbitrary path on disk. B-159 closed that on the READ endpoints only;
        // this was the last write still on the old check.
        // B-1689: save into the same copy the editor read (session overlay or root).
        const fileScope = resolveFileRootOrRespond(req, res, projectRoot, req.body.sessionId, 'write');
        if (!fileScope) return;
        const fileRoot = fileScope.root;
        const validation = validatePathInProject(fileRoot, rebaseRequestedPath(filePath, projectRoot, fileRoot),
            { trustedOverlayRoot: fileScope.overlay });
        if (!validation.valid) {
            return res.status(403).json({ error: validation.error });
        }
        const resolved = validation.resolved;
        // ADR-282: a file of a project registered inside this one follows that project's rule,
        // also when the save lands in a session's own copy.
        if (refuseTargetWrite(req, res, [path.join(projectRoot, path.relative(fileRoot, resolved))])) return;
        // B-1593: writing a project secret file needs an explicit confirmation.
        // B-1825: and an owner/admin; a member gets 403 secret_file_admin_only
        // (by name, or for an existing file also by content).
        const secretFile = classifySecretPath(resolved) === 'project' || await isProjectSecretFileAt(resolved);
        if (secretFile && !roleSatisfies(req.user?.role, 'admin')) {
            auditSecretFileDenied(req, projectId, fileRoot, resolved, 'save', fileScope);
            return sendSecretFileAdminOnly(res);
        }
        if (secretFile && !isSecretFileConfirmed(req.body.confirmSecret)) {
            return sendSecretFileConfirmationRequired(res);
        }

        // Write the new content (the guard-approved path, never a raw client one)
        const relativeDocumentPath = path.relative(fileRoot, resolved);
        // Shared documents live under the project root only; the share store
        // refuses an overlay root (it sits under `.git`), so an overlay copy
        // takes the guarded plain write. Windows shares no documents (ADR-276 D3).
        if (process.platform !== 'win32' && !fileScope.overlay && isShareableDocument(relativeDocumentPath)) {
            await saveSharedDocumentAtomically(fileRoot, relativeDocumentPath, content);
        } else {
            await fsPromises.writeFile(resolved, content, 'utf8');
        }
        if (secretFile) auditSecretFileAccess(req, projectId, fileRoot, resolved, 'save', fileScope);
        // qa M-1: every write into a session overlay is audited (never its content).
        if (fileScope.overlay) auditOverlayFileWrite(req, projectId, fileScope, resolved);

        res.json({
            success: true,
            // Root-relative (qa L-4): the absolute server path is not echoed back.
            path: relativeDocumentPath,
            message: 'File saved successfully'
        });
    } catch (error) {
        console.error('Error saving file:', error);
        if (error.code === 'ENOENT') {
            res.status(404).json({ error: 'File or directory not found' });
        } else if (error.code === 'EACCES') {
            res.status(403).json({ error: 'Permission denied' });
        } else {
            res.status(500).json({ error: error.message });
        }
    }
});

/**
 * GET /api/projects/:projectId/files — the project file tree.
 * Default: the full tree with metadata, or 413 FILE_TREE_TOO_LARGE past the
 * entry cap (the file panel's contract). `?partial=1` (exactly '1'; B-1669):
 * always 200 with a lean, deterministic tree of at most 10,000 name/path/type
 * nodes (about 2 MB at most) and `X-File-Tree-Truncated: 1` when entries were
 * left out — for the @-mention list and the command palette.
 */
app.get('/api/projects/:projectId/files', authenticateToken, async (req, res) => {
    try {

        // Using fsPromises from import

        // B-PRIV guard: 404 (not 403) when the project is not visible to the user.
        if (!isProjectVisible(req.params.projectId, coerceUserId(req.user?.id))) {
            return res.status(404).json({ error: 'Project not found' });
        }

        // Resolve the project's absolute path through the DB (projectId is the
        // primary key of the `projects` table after the identifier migration).
        const actualPath = await projectsDb.getProjectPathById(req.params.projectId);
        if (!actualPath) {
            return res.status(404).json({ error: 'Project not found' });
        }
        // B-1373: never list a root that is (or contains) the service user's home
        // or a secret location, even when such a project row already exists.
        // B-1917: a stable code + reason lets the file panel explain the refusal.
        // T-2161 (ADR-244): an admin's live unlock lists an unlockable root
        // read-only, with service-secret entries pruned, uncached.
        const forbiddenRootReason = findForbiddenProjectRootReason(actualPath);
        const protectedRootUnlocked = forbiddenRootReason !== null
            && protectedRootAccess.isUnlocked(req, req.params.projectId, actualPath);
        if (forbiddenRootReason && !protectedRootUnlocked) {
            return res.status(403).json(protectedRootAccess.forbiddenRootBody(req, actualPath, forbiddenRootReason));
        }
        const treeOptions = protectedRootUnlocked ? { pruneServiceSecrets: true } : undefined;

        // Check if path exists
        try {
            await fsPromises.access(actualPath);
        } catch (e) {
            return res.status(404).json({ error: `Project path not found: ${actualPath}` });
        }

        if (req.query?.partial === '1') {
            const { status, body, truncated } = await buildPartialProjectFileTreeResponse(actualPath, undefined, treeOptions);
            if (truncated) res.set('X-File-Tree-Truncated', '1');
            if (protectedRootUnlocked) return sendUncachedJson(res, status, body);
            return res.status(status).json(body);
        }
        const { status, body } = await buildProjectFileTreeResponse(actualPath, undefined, treeOptions);
        if (protectedRootUnlocked) return sendUncachedJson(res, status, body);
        res.status(status).json(body);
    } catch (error) {
        console.error('[ERROR] File tree error:', error.message);
        res.status(500).json({ error: error.message });
    }
});

// ============================================================================
// FILE OPERATIONS API ENDPOINTS
// ============================================================================

/**
 * Private staging directory for every upload that lands in temp before being
 * copied into a project tree.
 *
 * All three upload paths used to drop their files straight into `os.tmpdir()`
 * (world-traversable, and with names an attacker can guess or pre-create as a
 * symlink). `fs.mkdtemp` gives an unpredictable name created with 0700, so the
 * staging area cannot be pre-seeded or read by another account — the pattern
 * already used for codex image staging in openai-codex.js.
 *
 * Created lazily ONCE per process and memoised as a promise, so concurrent
 * uploads share one directory instead of racing to create it. A creation
 * failure is not cached: the next upload retries.
 *
 * @returns {Promise<string>} absolute path of the 0700 staging directory
 */
let uploadStagingDirPromise = null;
/**
 * T-2116: the staging root is disk-backed (never os.tmpdir(), which is tmpfs on
 * the fleet hosts) — see resolveUploadStagingRoot for the candidate order.
 * @returns {Promise<string>}
 */
async function createUploadStagingDir() {
    let mounts = null;
    try { mounts = await fsPromises.readFile('/proc/mounts', 'utf8'); } catch { /* path heuristic */ }
    const root = resolveUploadStagingRoot({
        mounts, fallbackDir: path.dirname(resolveDatabaseFilePath()),
    });
    await fsPromises.mkdir(root, { recursive: true, mode: 0o700 });
    return fsPromises.mkdtemp(path.join(root, 'nassaj-uploads-'));
}
function getUploadStagingDir() {
    if (!uploadStagingDirPromise) {
        uploadStagingDirPromise = createUploadStagingDir()
            .catch((error) => {
                uploadStagingDirPromise = null; // don't cache the failure
                throw error;
            });
    }
    return uploadStagingDirPromise;
}

/**
 * multer `destination` callback backed by the private staging dir above.
 * @param {import('express').Request} _req
 * @param {Express.Multer.File} _file
 * @param {(error: Error | null, destination?: string) => void} cb
 */
function stageUploadDestination(_req, _file, cb) {
    getUploadStagingDir().then((dir) => cb(null, dir), (error) => cb(error));
}

/**
 * Builds a multer instance for endpoints that receive uploads into the private
 * staging dir before the route copies them into the project tree. The builder
 * lives in services/temp-upload-multer.js (T-2116); this binds the staging dir.
 *
 * NOTE: deliberately NOT wired into the legacy `uploadFilesHandler` or the
 * `upload-images` endpoint — their filename/destination/limit semantics differ
 * and changing them is out of scope. New attachment endpoint only.
 *
 * @param {{ fileFilter: Function, maxSizeBytes: number, maxCount: number }} opts
 * @returns {Promise<import('multer').Multer>}
 */
function buildTempUploadMulter(opts) {
    return buildStagedMulter({ ...opts, destination: stageUploadDestination });
}

/**
 * Validate that a path is within the project root
 * @param {string} projectRoot - The project root path
 * @param {string} targetPath - The path to validate
 * @param {{ trustedOverlayRoot?: boolean }} [scope] - B-1691 (qa F8): true only for a
 *   session overlay root resolved server-side (resolveFileRootOrRespond); any other
 *   root inside a `.git` directory is refused.
 * @returns {{ valid: boolean, resolved?: string, error?: string }}
 */
function validatePathInProject(projectRoot, targetPath, { trustedOverlayRoot = false } = {}) {
    const resolved = path.isAbsolute(targetPath)
        ? path.resolve(targetPath)
        : path.resolve(projectRoot, targetPath);
    const normalizedRoot = path.resolve(projectRoot) + path.sep;
    if (!resolved.startsWith(normalizedRoot)) {
        return { valid: false, error: 'Path must be under project root' };
    }
    // B-159: the check above is purely lexical. Canonicalize the deepest existing
    // ancestor (the target may not exist yet on write/rename) and reject if it
    // escapes the project root — a symlink planted inside the tree (e.g. shipped
    // in a cloned repo) pointing outside would otherwise let a write/delete land
    // on an arbitrary path.
    // B-1593: only SERVICE secrets are refused here; the project's own dotenv/
    // SQLite files may again be created, renamed, deleted and uploaded. Saving
    // their content additionally needs an explicit confirmation (PUT /file).
    // B-1691: never into a `.git` directory (hooks/config run as the service).
    if (!isResolvedPathInsideRootReal(projectRoot, resolved, {
        allowProjectSecretFiles: true, refuseGitDir: true, trustedOverlayRoot,
    })) {
        return { valid: false, error: 'Path must be under project root' };
    }
    return { valid: true, resolved };
}

/**
 * B-1689: the root a project file request reads/saves through — the session's
 * overlay when `sessionId` names a session of this project the requester may
 * use (`mode`), otherwise the project root. Never derived from a client path.
 * Returns the scope `{ root, overlay, sessionId, overlayId }`; answers an error
 * response itself and returns null when the session is refused.
 * B-1919: the B-1373 guard is judged on the REGISTERED root, before any session
 * lookup; an overlay path never looks forbidden, yet it holds a full copy of the
 * forbidden tree (403 PROJECT_ROOT_FORBIDDEN, same body as the file tree).
 * T-2161 (ADR-244): a READ without a sessionId under the caller's live
 * protected-root unlock gets the registered root, marked
 * `protectedRootUnlocked: true`; a sessionId (overlay) or a write never does.
 */
function resolveFileRootOrRespond(req, res, projectRoot, sessionId, mode) {
    const forbiddenRootReason = findForbiddenProjectRootReason(projectRoot);
    if (forbiddenRootReason) {
        const noSession = sessionId === undefined || sessionId === null || sessionId === '';
        if (mode === 'read' && noSession
            && protectedRootAccess.isUnlocked(req, req.params?.projectId, projectRoot)) {
            return {
                ok: true, root: projectRoot, overlay: false, sessionId: null, overlayId: null,
                protectedRootUnlocked: true,
            };
        }
        res.status(403).json(protectedRootAccess.forbiddenRootBody(req, projectRoot, forbiddenRootReason, {
            sessionId, write: mode !== 'read',
        }));
        return null;
    }
    const resolved = resolveSessionFileRoot({
        projectRoot,
        sessionId,
        userId: coerceUserId(req.user?.id),
        mode,
        getSessionById: (id) => sessionsDb.getSessionById(id),
        isSessionAccessible: isSessionAccessibleByUser,
        findOverlay: findSessionOverlayWorkspace,
    });
    if (resolved.ok) return resolved;
    res.status(resolved.status).json({ error: resolved.status === 400 ? 'Invalid session id' : 'Session not found' });
    return null;
}

/**
 * B-1593: audit line (no content) for a confirmed project secret-file access.
 * B-1689 (qa M-2): `overlayScope` marks an access through a session overlay.
 */
function auditSecretFileAccess(req, projectId, projectRoot, absolutePath, access, overlayScope = null) {
    auditLogDb.record(SECRET_FILE_AUDIT_ACTION, buildSecretFileAuditEntry(req, {
        userId: coerceUserId(req.user?.id), projectId, projectRoot, absolutePath, access, overlayScope,
    }));
}

/**
 * B-1825: audit line (no content) for a project secret file refused to a
 * non-admin member; at most one per user, project, path and access a minute.
 */
function auditSecretFileDenied(req, projectId, projectRoot, absolutePath, access, overlayScope = null) {
    const userId = coerceUserId(req.user?.id);
    if (!shouldAuditSecretFileDenial([userId, projectId, absolutePath, access].join('\0'))) return;
    auditLogDb.record(SECRET_FILE_DENIED_AUDIT_ACTION, buildSecretFileAuditEntry(req, {
        userId, projectId, projectRoot, absolutePath, access, overlayScope,
    }));
}

/** B-1689 (qa M-1): audit line (no content) for a save into a session overlay. */
function auditOverlayFileWrite(req, projectId, scope, absolutePath) {
    auditLogDb.record(OVERLAY_FILE_WRITE_AUDIT_ACTION, buildOverlayFileWriteAuditEntry(req, {
        userId: coerceUserId(req.user?.id), projectId, scope, absolutePath,
    }));
}

/**
 * Validate filename - check for invalid characters
 * @param {string} name - The filename to validate
 * @returns {{ valid: boolean, error?: string }}
 */
function validateFilename(name) {
    if (!name || !name.trim()) {
        return { valid: false, error: 'Filename cannot be empty' };
    }
    // Check for invalid characters (Windows + Unix)
    const invalidChars = /[<>:"/\\|?*\x00-\x1f]/;
    if (invalidChars.test(name)) {
        return { valid: false, error: 'Filename contains invalid characters' };
    }
    // Check for reserved names (Windows)
    const reserved = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;
    if (reserved.test(name)) {
        return { valid: false, error: 'Filename is a reserved name' };
    }
    // Check for dots only
    if (/^\.+$/.test(name)) {
        return { valid: false, error: 'Filename cannot be only dots' };
    }
    return { valid: true };
}

/**
 * Validate a CLIENT-SUPPLIED relative path for an upload destination.
 *
 * The upload endpoint takes the destination name from the request body
 * (`relativePaths[i]`, which folder uploads use to recreate the directory
 * layout) — NOT from the stored file — and previously joined it onto the target
 * directory with no sanitisation whatsoever. Everything the client sends is
 * therefore hostile input on a write path.
 *
 * The rules reuse `validateFilename` per segment, so a name accepted here is
 * exactly a name the create/rename endpoints would accept: control characters,
 * shell/Windows-hostile characters and reserved names are refused, while
 * ordinary non-ASCII names (Arabic filenames are the norm in this product)
 * pass through untouched. On top of that, `..` and absolute paths are refused
 * outright rather than normalised away, so a traversal attempt is a visible
 * rejection instead of a silently rewritten path.
 *
 * This does NOT replace the project-root boundary check — the caller still runs
 * validatePathInProject on the joined result. It removes the classes of name
 * that should never reach the filesystem in the first place.
 *
 * @param {unknown} relPath - Raw value from the request body.
 * @returns {{ valid: true, safePath: string } | { valid: false, error: string }}
 */
function validateUploadRelativePath(relPath) {
    if (typeof relPath !== 'string' || !relPath.trim()) {
        return { valid: false, error: 'Invalid upload file name' };
    }
    if (relPath.includes('\0')) {
        return { valid: false, error: 'Invalid upload file name' };
    }
    // Absolute paths (POSIX or Windows drive/UNC) are never a valid *relative*
    // destination inside a project.
    if (path.isAbsolute(relPath) || /^[a-zA-Z]:/.test(relPath) || /^[\\/]/.test(relPath)) {
        return { valid: false, error: 'Upload file name must be relative' };
    }

    const segments = relPath.split(/[\\/]+/).filter((segment) => segment !== '' && segment !== '.');
    if (segments.length === 0) {
        return { valid: false, error: 'Invalid upload file name' };
    }
    for (const segment of segments) {
        if (segment === '..') {
            return { valid: false, error: 'Upload file name must not traverse directories' };
        }
        const segmentCheck = validateFilename(segment);
        if (!segmentCheck.valid) {
            return { valid: false, error: segmentCheck.error };
        }
    }
    return { valid: true, safePath: segments.join(path.sep) };
}

// POST /api/projects/:projectId/files/create - Create new file or directory
app.post('/api/projects/:projectId/files/create', authenticateToken,
    applicationWriterLeaseMiddleware('file-create'), async (req, res) => {
    try {
        const { projectId } = req.params;
        const { path: parentPath, type, name } = req.body;

        // Validate input
        if (!name || !type) {
            return res.status(400).json({ error: 'Name and type are required' });
        }

        if (!['file', 'directory'].includes(type)) {
            return res.status(400).json({ error: 'Type must be "file" or "directory"' });
        }

        const nameValidation = validateFilename(name);
        if (!nameValidation.valid) {
            return res.status(400).json({ error: nameValidation.error });
        }

        // B-138 write guard: reject when the caller may not WRITE here (creator /
        // member, ADR-282 — NOT mere public visibility). 403 when the caller sees
        // the project, else 404, so a hidden one is not disclosed (B-PRIV).
        if (!projectsDb.isProjectWritableByUser(projectId, coerceUserId(req.user?.id))) {
            return sendProjectWriteRefusal(req, res, projectId);
        }

        // Resolve the project directory through the DB using the new projectId.
        const projectRoot = await projectsDb.getProjectPathById(projectId);
        if (!projectRoot) {
            return res.status(404).json({ error: 'Project not found' });
        }

        // Build and validate target path
        const targetDir = parentPath || '';
        const targetPath = targetDir ? path.join(targetDir, name) : name;
        const validation = validatePathInProject(projectRoot, targetPath);
        if (!validation.valid) {
            return res.status(403).json({ error: validation.error });
        }

        const resolvedPath = validation.resolved;
        if (refuseTargetWrite(req, res, [resolvedPath])) return;

        // Check if already exists
        try {
            await fsPromises.access(resolvedPath);
            return res.status(409).json({ error: `${type === 'file' ? 'File' : 'Directory'} already exists` });
        } catch {
            // Doesn't exist, which is what we want
        }

        // Create file or directory
        if (type === 'directory') {
            await fsPromises.mkdir(resolvedPath, { recursive: false });
        } else {
            // Ensure parent directory exists
            const parentDir = path.dirname(resolvedPath);
            try {
                await fsPromises.access(parentDir);
            } catch {
                await fsPromises.mkdir(parentDir, { recursive: true });
            }
            await fsPromises.writeFile(resolvedPath, '', 'utf8');
        }

        res.json({
            success: true,
            path: resolvedPath,
            name,
            type,
            message: `${type === 'file' ? 'File' : 'Directory'} created successfully`
        });
    } catch (error) {
        console.error('Error creating file/directory:', error);
        if (error.code === 'EACCES') {
            res.status(403).json({ error: 'Permission denied' });
        } else if (error.code === 'ENOENT') {
            res.status(404).json({ error: 'Parent directory not found' });
        } else {
            res.status(500).json({ error: error.message });
        }
    }
});

// PUT /api/projects/:projectId/files/rename - Rename file or directory
app.put('/api/projects/:projectId/files/rename', authenticateToken,
    applicationWriterLeaseMiddleware('file-rename'), async (req, res) => {
    try {
        const { projectId } = req.params;
        const { oldPath, newName } = req.body;

        // Validate input
        if (!oldPath || !newName) {
            return res.status(400).json({ error: 'oldPath and newName are required' });
        }

        const nameValidation = validateFilename(newName);
        if (!nameValidation.valid) {
            return res.status(400).json({ error: nameValidation.error });
        }

        // B-138 write guard: reject when the caller may not WRITE here (creator /
        // member, ADR-282 — NOT mere public visibility). 403 when the caller sees
        // the project, else 404, so a hidden one is not disclosed (B-PRIV).
        if (!projectsDb.isProjectWritableByUser(projectId, coerceUserId(req.user?.id))) {
            return sendProjectWriteRefusal(req, res, projectId);
        }

        // Resolve the project directory through the DB using the new projectId.
        const projectRoot = await projectsDb.getProjectPathById(projectId);
        if (!projectRoot) {
            return res.status(404).json({ error: 'Project not found' });
        }

        // Validate old path
        const oldValidation = validatePathInProject(projectRoot, oldPath);
        if (!oldValidation.valid) {
            return res.status(403).json({ error: oldValidation.error });
        }

        const resolvedOldPath = oldValidation.resolved;

        // Check if old path exists
        try {
            await fsPromises.access(resolvedOldPath);
        } catch {
            return res.status(404).json({ error: 'File or directory not found' });
        }

        // Build and validate new path
        const parentDir = path.dirname(resolvedOldPath);
        const resolvedNewPath = path.join(parentDir, newName);
        const newValidation = validatePathInProject(projectRoot, resolvedNewPath);
        if (!newValidation.valid) {
            return res.status(403).json({ error: newValidation.error });
        }

        // ADR-282: both ends, and every project inside a renamed folder.
        if (refuseTargetWrite(req, res, [resolvedOldPath, resolvedNewPath], { asEntry: true })) return;

        // Check if new path already exists
        try {
            await fsPromises.access(resolvedNewPath);
            return res.status(409).json({ error: 'A file or directory with this name already exists' });
        } catch {
            // Doesn't exist, which is what we want
        }

        // B-1825: a member may not rename a project secret file (by name or by
        // content) nor give any file a secret name; `.env.bak` -> `notes.txt`
        // would otherwise reopen it to every member without confirmation. B-2125: nor hide
        // a folder holding a secret under the name the delete check skips.
        if (!roleSatisfies(req.user?.role, 'admin')
            && (await isProjectSecretFileAt(resolvedOldPath) || classifySecretPath(resolvedNewPath) !== null
                || (newName === DEPENDENCY_DIR_NAME && await deletionRemovesProjectSecret(resolvedOldPath)))) {
            auditSecretFileDenied(req, projectId, projectRoot, resolvedOldPath, 'rename');
            return sendSecretFileAdminOnly(res);
        }

        // Rename
        await fsPromises.rename(resolvedOldPath, resolvedNewPath);

        res.json({
            success: true,
            oldPath: resolvedOldPath,
            newPath: resolvedNewPath,
            newName,
            message: 'Renamed successfully'
        });
    } catch (error) {
        console.error('Error renaming file/directory:', error);
        if (error.code === 'EACCES') {
            res.status(403).json({ error: 'Permission denied' });
        } else if (error.code === 'ENOENT') {
            res.status(404).json({ error: 'File or directory not found' });
        } else if (error.code === 'EXDEV') {
            res.status(400).json({ error: 'Cannot move across different filesystems' });
        } else {
            res.status(500).json({ error: error.message });
        }
    }
});

// DELETE /api/projects/:projectId/files - Delete file or directory
app.delete('/api/projects/:projectId/files', authenticateToken,
    applicationWriterLeaseMiddleware('file-delete'), async (req, res) => {
    try {
        const { projectId } = req.params;
        const { path: targetPath, type } = req.body;

        // Validate input
        if (!targetPath) {
            return res.status(400).json({ error: 'Path is required' });
        }

        // B-138 write guard: DELETE is a mutation, so it needs WRITE authorization
        // (creator / member, ADR-282 — NOT mere public visibility). Without
        // this a non-member could delete files in another user's public project.
        // 403 when the caller sees the project, else 404 (B-PRIV non-disclosure).
        if (!projectsDb.isProjectWritableByUser(projectId, coerceUserId(req.user?.id))) {
            return sendProjectWriteRefusal(req, res, projectId);
        }

        // Resolve the project directory through the DB using the new projectId.
        const projectRoot = await projectsDb.getProjectPathById(projectId);
        if (!projectRoot) {
            return res.status(404).json({ error: 'Project not found' });
        }

        // Validate path
        const validation = validatePathInProject(projectRoot, targetPath);
        if (!validation.valid) {
            return res.status(403).json({ error: validation.error });
        }

        const resolvedPath = validation.resolved;

        // Check if path exists and get stats
        let stats;
        try {
            stats = await fsPromises.stat(resolvedPath);
        } catch {
            return res.status(404).json({ error: 'File or directory not found' });
        }

        // Prevent deleting the project root itself
        if (resolvedPath === path.resolve(projectRoot)) {
            return res.status(403).json({ error: 'Cannot delete project root directory' });
        }

        // ADR-282: nor what belongs to, or holds, a project the caller was not added to.
        if (refuseTargetWrite(req, res, [resolvedPath], { asEntry: true })) return;

        // B-2125: a member may not delete a project secret file, nor a folder holding one.
        if (!roleSatisfies(req.user?.role, 'admin') && await deletionRemovesProjectSecret(resolvedPath)) {
            auditSecretFileDenied(req, projectId, projectRoot, resolvedPath, 'delete');
            return sendSecretFileAdminOnly(res);
        }

        // Delete based on type
        if (stats.isDirectory()) {
            await fsPromises.rm(resolvedPath, { recursive: true, force: true });
        } else {
            await fsPromises.unlink(resolvedPath);
        }

        res.json({
            success: true,
            path: resolvedPath,
            type: stats.isDirectory() ? 'directory' : 'file',
            message: 'Deleted successfully'
        });
    } catch (error) {
        console.error('Error deleting file/directory:', error);
        if (error.code === 'EACCES') {
            res.status(403).json({ error: 'Permission denied' });
        } else if (error.code === 'ENOENT') {
            res.status(404).json({ error: 'File or directory not found' });
        } else if (error.code === 'ENOTEMPTY') {
            res.status(400).json({ error: 'Directory is not empty' });
        } else {
            res.status(500).json({ error: error.message });
        }
    }
});

// POST /api/projects/:projectId/files/upload - Upload files
// Dynamic import of multer for file uploads
const uploadFilesHandler = async (req, res) => {
    // Dynamic import of multer
    const multer = (await import('multer')).default;

    const uploadMiddleware = multer({
        storage: multer.diskStorage({
            // Private 0700 staging dir instead of the shared, guessable os.tmpdir().
            destination: stageUploadDestination,
            filename: (req, file, cb) => {
                // Use a unique temp name, but preserve original name in file.originalname
                // Note: file.originalname may contain path separators for folder uploads
                const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
                // For temp file, just use a safe unique name without the path
                cb(null, `upload-${uniqueSuffix}`);
            }
        }),
        // This endpoint had NO fileFilter at all: 20 files x 200MB of anything,
        // named by the client. A general file manager cannot meaningfully
        // allowlist CONTENT types (uploading arbitrary source files is the
        // feature), so the filter gates the one thing that is never legitimate:
        // a hostile NAME. Rejecting the whole request — rather than skipping the
        // offending file — is deliberate: the route pairs req.files[i] with
        // relativePaths[i] positionally, so dropping one file mid-batch would
        // silently shift every later name onto the wrong bytes.
        fileFilter: (req, file, cb) => {
            const nameCheck = validateUploadRelativePath(file.originalname);
            if (!nameCheck.valid) {
                const nameError = new Error(nameCheck.error);
                nameError.code = 'INVALID_UPLOAD_NAME';
                return cb(nameError);
            }
            return cb(null, true);
        },
        limits: {
            fileSize: MAX_FILE_UPLOAD_SIZE_BYTES,
            files: MAX_FILE_UPLOAD_COUNT
        }
    });

    // Use multer middleware
    return new Promise((resolve, reject) => { uploadMiddleware.array('files', MAX_FILE_UPLOAD_COUNT)(req, res, (err) => { void (async () => {
        if (err) {
            console.error('Multer error:', err);
            if (err.code === 'LIMIT_FILE_SIZE') {
                return res.status(400).json({ error: `File too large. Maximum size is ${MAX_FILE_UPLOAD_SIZE_MB}MB.` });
            }
            if (err.code === 'LIMIT_FILE_COUNT') {
                return res.status(400).json({ error: `Too many files. Maximum is ${MAX_FILE_UPLOAD_COUNT} files.` });
            }
            if (err.code === 'INVALID_UPLOAD_NAME') {
                // Client-side problem (or an attack), not a server fault.
                return res.status(400).json({ error: err.message });
            }
            return res.status(500).json({ error: err.message });
        }

        try {
            const { projectId } = req.params;
            const { targetPath, relativePaths, requestedFileCount: requestedFileCountRaw } = req.body;

            // B-138 write guard: uploads MUTATE the project tree, so require WRITE
            // authorization (creator / member, ADR-282 — NOT mere public
            // visibility). Temp uploads land in os.tmpdir(), so rejecting here
            // (before any write into the project) fully protects the project. 403
            // when the caller sees it, else 404 (B-PRIV non-disclosure).
            if (!projectsDb.isProjectWritableByUser(projectId, coerceUserId(req.user?.id))) {
                return sendProjectWriteRefusal(req, res, projectId);
            }

            // Parse relative paths if provided (for folder uploads)
            let filePaths = [];
            if (relativePaths) {
                try {
                    filePaths = JSON.parse(relativePaths);
                } catch (e) {
                    console.log('[DEBUG] Failed to parse relativePaths:', relativePaths);
                }
            }

            console.log('[DEBUG] File upload request:', {
                projectId,
                targetPath: JSON.stringify(targetPath),
                targetPathType: typeof targetPath,
                filesCount: req.files?.length,
                relativePaths: filePaths
            });

            if (!req.files || req.files.length === 0) {
                return res.status(400).json({ error: 'No files provided' });
            }

            const parsedRequestedFileCount = Number.parseInt(requestedFileCountRaw, 10);
            const requestedFileCount = Number.isFinite(parsedRequestedFileCount) && parsedRequestedFileCount > 0
                ? parsedRequestedFileCount
                : req.files.length;

            // Resolve the project directory through the DB using the new projectId.
            const projectRoot = await projectsDb.getProjectPathById(projectId);
            if (!projectRoot) {
                return res.status(404).json({ error: 'Project not found' });
            }

            console.log('[DEBUG] Project root:', projectRoot);

            // Validate and resolve target path
            // If targetPath is empty or '.', use project root directly
            const targetDir = targetPath || '';
            let resolvedTargetDir;

            console.log('[DEBUG] Target dir:', JSON.stringify(targetDir));

            if (!targetDir || targetDir === '.' || targetDir === './') {
                // Empty path means upload to project root
                resolvedTargetDir = path.resolve(projectRoot);
                console.log('[DEBUG] Using project root as target:', resolvedTargetDir);
            } else {
                const validation = validatePathInProject(projectRoot, targetDir);
                if (!validation.valid) {
                    console.log('[DEBUG] Path validation failed:', validation.error);
                    return res.status(403).json({ error: validation.error });
                }
                resolvedTargetDir = validation.resolved;
                console.log('[DEBUG] Resolved target dir:', resolvedTargetDir);
            }

            if (refuseTargetWrite(req, res, [resolvedTargetDir])) {
                await Promise.all(req.files.map((file) => fsPromises.unlink(file.path).catch(() => {})));
                return;
            }

            // Ensure target directory exists
            try {
                await fsPromises.access(resolvedTargetDir);
            } catch {
                await fsPromises.mkdir(resolvedTargetDir, { recursive: true });
            }

            // Move uploaded files from temp to target directory
            const uploadedFiles = [];
            console.log('[DEBUG] Processing files:', req.files.map(f => ({ originalname: f.originalname, path: f.path })));
            for (let i = 0; i < req.files.length; i++) {
                const file = req.files[i];
                // Use relative path if provided (for folder uploads), otherwise use originalname.
                // BOTH are client-controlled — relativePaths is a plain body field that
                // multer's fileFilter never inspects — so the name is validated here
                // before it is ever joined onto a real directory.
                const requestedName = (filePaths && filePaths[i]) ? filePaths[i] : file.originalname;
                const nameValidation = validateUploadRelativePath(requestedName);
                if (!nameValidation.valid) {
                    console.warn('[UPLOAD] rejected destination name:', nameValidation.error);
                    await fsPromises.unlink(file.path).catch(() => {});
                    continue;
                }
                const fileName = nameValidation.safePath;
                const destPath = path.join(resolvedTargetDir, fileName);

                // Validate destination path (project-root boundary, symlink-aware)
                const destValidation = validatePathInProject(projectRoot, destPath);
                if (!destValidation.valid) {
                    console.log('[DEBUG] Destination validation failed for:', destPath);
                    // Clean up temp file
                    await fsPromises.unlink(file.path).catch(() => {});
                    continue;
                }

                // ADR-282: nor into a project inside this one that the caller was not added to.
                if (!isProjectTargetWritable(destValidation.resolved, coerceUserId(req.user?.id))) {
                    await fsPromises.unlink(file.path).catch(() => {});
                    continue;
                }

                // B-1825: a member may not upload onto (or as) a project secret
                // file; the file is skipped like any other refused destination.
                if (!roleSatisfies(req.user?.role, 'admin')
                    && await isProjectSecretFileAt(destValidation.resolved)) {
                    auditSecretFileDenied(req, projectId, projectRoot, destValidation.resolved, 'upload');
                    await fsPromises.unlink(file.path).catch(() => {});
                    continue;
                }

                // Ensure parent directory exists (for nested files from folder upload)
                const parentDir = path.dirname(destPath);
                try {
                    await fsPromises.access(parentDir);
                } catch {
                    await fsPromises.mkdir(parentDir, { recursive: true });
                }

                // Move file (copy + unlink to handle cross-device scenarios).
                // Copy to the GUARD-APPROVED path, never to the raw joined one.
                const approvedDestPath = destValidation.resolved;
                await fsPromises.copyFile(file.path, approvedDestPath);
                await fsPromises.unlink(file.path);

                uploadedFiles.push({
                    name: fileName,
                    path: approvedDestPath,
                    size: file.size,
                    mimeType: file.mimetype
                });
            }

            res.json({
                success: true,
                files: uploadedFiles,
                uploadedCount: uploadedFiles.length,
                requestedFileCount,
                targetPath: resolvedTargetDir,
                message: `Uploaded ${uploadedFiles.length} ${uploadedFiles.length === 1 ? 'file' : 'files'} successfully`
            });
        } catch (error) {
            console.error('Error uploading files:', error);
            // Clean up any remaining temp files
            if (req.files) {
                for (const file of req.files) {
                    await fsPromises.unlink(file.path).catch(() => {});
                }
            }
            if (error.code === 'EACCES') {
                res.status(403).json({ error: 'Permission denied' });
            } else {
                res.status(500).json({ error: error.message });
            }
        }
    })().then(resolve, reject); }); });
};

app.post('/api/projects/:projectId/files/upload', authenticateToken,
    applicationWriterLeaseMiddleware('file-upload'), uploadFilesHandler);

// B-430 — stored chat attachments. Handler + access model live in the router.
app.use('/api/chat-images', createChatImagesRouter({ authenticateToken }));

// ADR-157 — assistant-referenced inline images. Roots are derived SERVER-SIDE
// from the session (project/overlay + session-only scratchpad/drop roots; never bare home/tmp)
// after a read-ownership check, so the client can never widen the allow-list.
const assistantImagesScratchpadBases = defaultScratchpadBases();
const assistantImagesTmpBases = defaultTmpBases();
app.use('/api/assistant-images', createAssistantImagesRouter({
    authenticateToken,
    resolveAllowedRoots: (sessionId, rawUserId) => {
        const userId = coerceUserId(rawUserId);
        const session = sessionsDb.getSessionById(sessionId);
        if (!session || !session.project_path || session.session_id !== sessionId) {
            return null;
        }
        if (!isSessionAccessibleByUser(sessionId, session.project_path, userId, 'read')) {
            return null;
        }
        const accessFence = isProjectMembershipEnforced()
            ? captureWorkspaceTopologyFence(session.project_path, userId, {
                sessionId,
                consent: 'read',
            })
            : null;
        if (isProjectMembershipEnforced() && !accessFence) return null;
        // T-2175: non-Claude sessions prove their overlay by its manifest, not a transcript dir.
        const overlayEvidence = sessionOverlayEvidence({
            projectRoot: session.project_path,
            provider: session.provider,
            jsonlPath: session.jsonl_path,
            findOverlay: () => findSessionOverlayWorkspace({ projectPath: session.project_path, sessionId }),
        });
        const roots = deriveAllowedRoots({
            projectRoot: session.project_path,
            sessionId: session.session_id,
            ...overlayEvidence,
            scratchpadBases: assistantImagesScratchpadBases,
            tmpBases: assistantImagesTmpBases,
        });
        return {
            roots,
            isCurrent: () => accessFence ? isWorkspaceTopologyFenceCurrent(accessFence) : true,
        };
    },
}));

// Image upload endpoint. Accepts the DB-assigned `projectId` (not a folder name)
// but the current implementation doesn't need to touch the project directory,
// so we just leave the param rename for consistency with the rest of the API.
app.post('/api/projects/:projectId/upload-images', authenticateToken,
    applicationWriterLeaseMiddleware('image-upload'), async (req, res) => {
    try {
        // B-PRIV guard: 404 (not 403) when the project is not visible to the user.
        if (!isProjectVisible(req.params.projectId, coerceUserId(req.user?.id))) {
            return res.status(404).json({ error: 'Project not found' });
        }

        const uploadDir = path.join(await getUploadStagingDir(), String(req.user.id));
        await fsPromises.mkdir(uploadDir, { recursive: true, mode: 0o700 });
        return await handleImageUpload(req, res, uploadDir);
    } catch (error) {
        console.error('Error in image upload endpoint:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Agent attachment upload. Accepts the DB-assigned `projectId` and lands the
// uploaded files inside the project's own .nassaj-uploads/inbox so the agent can
// reference them by a project-relative path. Distinct from the file-manager
// upload (`files/upload`, arbitrary target dir) and from image upload (base64,
// no disk landing in the project).
//
// Safe-list: an extension whose declared mimetype is in the allow-set for that
// extension. Browsers vary on text-ish types, so those extensions also accept
// the common generic mimetypes (text/plain, application/octet-stream, '').
const ATTACHMENT_ALLOWED = {
    pdf:  ['application/pdf'],
    xlsx: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'application/octet-stream'],
    xls:  ['application/vnd.ms-excel', 'application/octet-stream'],
    csv:  ['text/csv', 'application/csv', 'text/plain', 'application/octet-stream', ''],
    tsv:  ['text/tab-separated-values', 'text/plain', 'application/octet-stream', ''],
    docx: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/octet-stream'],
    pptx: ['application/vnd.openxmlformats-officedocument.presentationml.presentation', 'application/octet-stream'],
    txt:  ['text/plain', 'application/octet-stream', ''],
    md:   ['text/markdown', 'text/x-markdown', 'text/plain', 'application/octet-stream', ''],
    json: ['application/json', 'text/json', 'text/plain', 'application/octet-stream', ''],
    png:  ['image/png'],
    jpg:  ['image/jpeg'],
    jpeg: ['image/jpeg'],
    gif:  ['image/gif'],
    webp: ['image/webp'],
    svg:  ['image/svg+xml', 'text/plain', ''],
    zip:  ['application/zip', 'application/x-zip-compressed', 'application/octet-stream']
};

const attachmentUploadLimiter = createAttachmentUploadLimiter();
app.post('/api/projects/:projectId/upload-attachments', authenticateToken, attachmentUploadLimiter,
    applicationWriterLeaseMiddleware('attachment-upload'), async (req, res) => {
    try {
        // B-138 write guard: attachment uploads land inside the project tree
        // (.nassaj-uploads/inbox), so require WRITE authorization (creator /
        // member, ADR-282 — NOT mere public visibility). 403 when the caller sees
        // the project, else 404, so a hidden one is not disclosed (B-PRIV).
        if (!projectsDb.isProjectWritableByUser(req.params.projectId, coerceUserId(req.user?.id))) {
            return sendProjectWriteRefusal(req, res, req.params.projectId);
        }

        const fileFilter = (req, file, cb) => {
            const ext = path.extname(file.originalname || '').slice(1).toLowerCase();
            const allowedMimes = ATTACHMENT_ALLOWED[ext];
            if (!allowedMimes) {
                return cb(new Error(`File type .${ext || '(none)'} is not allowed.`));
            }
            const mime = (file.mimetype || '').toLowerCase();
            if (!allowedMimes.includes(mime)) {
                return cb(new Error(`File type .${ext} with content type ${file.mimetype || '(none)'} is not allowed.`));
            }
            cb(null, true);
        };

        const attachmentLimit = readAttachmentLimit();
        // T-2116: bound the whole request by its declared length before any byte
        // is staged; the per-file cap below is enforced by multer while streaming.
        const sizeRefusal = checkAttachmentRequestSize(req, attachmentLimit);
        if (sizeRefusal) {
            res.set('Connection', 'close');
            return res.status(sizeRefusal.status).json(sizeRefusal.body);
        }
        const upload = await buildTempUploadMulter({
            fileFilter,
            maxSizeBytes: attachmentLimit.maxBytes,
            maxCount: MAX_ATTACHMENT_COUNT
        });

        await new Promise((resolve, reject) => {
        upload.array('files', MAX_ATTACHMENT_COUNT)(req, res, (err) => {
          void (async () => {
            if (err) {
                // multer surfaces fileFilter errors, LIMIT_FILE_SIZE, LIMIT_FILE_COUNT, etc.
                // and has already removed every file it staged for this request.
                const { status, body } = attachmentUploadErrorResponse(err, {
                    maxMb: attachmentLimit.maxMb, maxCount: MAX_ATTACHMENT_COUNT,
                });
                return res.status(status).json(body);
            }

            if (!req.files || req.files.length === 0) {
                return res.status(400).json({ error: 'No files provided' });
            }

            // Helper: remove every temp file multer wrote (used on any early exit).
            const cleanupTemps = async () => {
                await Promise.all(req.files.map(f => fsPromises.unlink(f.path).catch(() => {})));
            };

            try {
                const projectRoot = await projectsDb.getProjectPathById(req.params.projectId);
                if (!projectRoot) {
                    await cleanupTemps();
                    return res.status(404).json({ error: 'Project not found' });
                }

                // Create the inbox we own, then realpath-guard it against the
                // project root (defends against a symlinked .nassaj-uploads that
                // would otherwise escape the tree).
                const inboxDir = path.join(projectRoot, '.nassaj-uploads', 'inbox');
                if (refuseTargetWrite(req, res, [inboxDir])) {
                    await cleanupTemps();
                    return;
                }
                await fsPromises.mkdir(inboxDir, { recursive: true });

                const realRoot = await fsPromises.realpath(projectRoot);
                const realInbox = await fsPromises.realpath(inboxDir);
                if (!realInbox.startsWith(realRoot + path.sep)) {
                    await cleanupTemps();
                    return res.status(400).json({ error: 'Invalid upload destination' });
                }

                const savedFiles = [];
                for (const file of req.files) {
                    // Sanitise via exported pure helper (tested in isolation).
                    const name = sanitizeAttachmentName(file.originalname);
                    // Reject all-dots results ('.', '..', '...') which are not real
                    // filenames and could resolve to the inbox/parent directory.
                    if (/^\.+$/.test(name)) {
                        await cleanupTemps();
                        return res.status(400).json({ error: `Invalid file name: ${file.originalname}` });
                    }

                    // Resolve a collision-free destination via exported pure helper.
                    const { destPath } = resolveCollisionFreeDest(
                        inboxDir,
                        name,
                        (p) => { try { fs.accessSync(p); return true; } catch { return false; } }
                    );

                    // Belt-and-suspenders: confirm the final dest is under the
                    // project root (alongside the realpath inbox guard above).
                    const destValidation = validatePathInProject(projectRoot, destPath);
                    if (!destValidation.valid) {
                        await cleanupTemps();
                        return res.status(400).json({ error: destValidation.error });
                    }

                    // B-158: SVG attachments are sanitized server-side before they
                    // land in the project tree — an SVG can carry <script>/on*
                    // handlers that would execute if the stored file is later opened
                    // as a document. Everything else is copied verbatim. Reuse the
                    // branding path's DOMPurify SVG profile; reject an SVG that is
                    // not valid once cleaned.
                    const isSvg = path.extname(destPath).toLowerCase() === '.svg';
                    let writtenSize = file.size;
                    if (isSvg) {
                        const sanitized = sanitizeSvg(await fsPromises.readFile(file.path, 'utf8'));
                        if (!sanitized) {
                            await cleanupTemps();
                            return res.status(400).json({ error: `Invalid SVG file: ${file.originalname}` });
                        }
                        await fsPromises.writeFile(destPath, sanitized, 'utf8');
                        writtenSize = Buffer.byteLength(sanitized, 'utf8');
                    } else {
                        await fsPromises.copyFile(file.path, destPath);
                    }
                    await fsPromises.unlink(file.path);

                    savedFiles.push({
                        name: path.basename(destPath),
                        path: destPath,
                        relPath: path.relative(projectRoot, destPath),
                        size: writtenSize,
                        mimeType: file.mimetype
                    });
                }

                res.json({ success: true, files: savedFiles });
            } catch (error) {
                console.error('Error saving attachments:', error);
                await cleanupTemps();
                if (error.code === 'EACCES') {
                    return res.status(403).json({ error: 'Permission denied' });
                }
                res.status(500).json({ error: 'Failed to save attachments' });
            }
          })().then(resolve, reject);
        });
        });
    } catch (error) {
        console.error('Error in attachment upload endpoint:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Get token usage for a specific session (B-1643, T-2034). The visibility gate
// stays here; the session row, its project binding, the provider and the pinned
// transcript read are decided in readSessionTokenUsage.
app.get('/api/projects/:projectId/sessions/:sessionId/token-usage', authenticateToken, async (req, res) => {
    try {
        const { projectId, sessionId } = req.params;
        const userId = coerceUserId(req.user?.id);

        // B-PRIV guard: 404 (not 403) when the project is not visible to the user,
        // so a private project's token usage is never disclosed to a non-member.
        if (!isProjectVisible(projectId, userId)) {
            return res.status(404).json({ error: 'Project not found' });
        }

        const { status, body } = await readSessionTokenUsage(
            { projectId, sessionId, provider: req.query.provider },
            {
                getSessionById: (id) => sessionsDb.getSessionById(id),
                getProjectPathById: (id) => projectsDb.getProjectPathById(id),
                // B-1803: same source as the client's active-model read and the live path.
                resolveSessionModel: (provider, id) => providerModelsService.resolveResumeModel(provider, id, null, userId),
            },
        );
        res.status(status).json(body);
    } catch (error) {
        console.error('Error reading session token usage:', error);
        res.status(500).json({ error: 'Failed to read session token usage' });
    }
});

// Serve React app for all other routes (excluding static files)
app.get('*', (req, res) => {
    // Skip requests for static assets (files with extensions)
    if (path.extname(req.path)) {
        return res.status(404).send('Not found');
    }

    // Only serve index.html for HTML routes, not for static assets
    // Static assets should already be handled by express.static middleware above
    const indexPath = path.join(APP_ROOT, 'dist', 'index.html');

    // Check if dist/index.html exists (production build available)
    if (fs.existsSync(indexPath)) {
        // Set no-cache headers for HTML to prevent service worker issues
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
        res.sendFile(indexPath);
    } else {
        // In development, redirect to Vite dev server only if dist doesn't exist
        const redirectHost = getConnectableHost(req.hostname);
        res.redirect(`${req.protocol}://${redirectHost}:${VITE_PORT}`);
    }
});

// global error middleware must be last
app.use((err, req, res, next) => {
  const bodyParserAnswer = bodyParserErrorResponse(err);
  if (bodyParserAnswer) return res.status(bodyParserAnswer.status).json(bodyParserAnswer.body);
  // ADR-242 C-1: a repository whose admitted schema group failed at boot refuses with 503.
  if (isSchemaGroupUnavailableError(err)) {
    return res.status(503).json({
      success: false,
      error: { code: 'SCHEMA_GROUP_UNAVAILABLE', group: err.group, message: 'Temporarily unavailable' },
    });
  }
  if (err instanceof AppError) {
    return res.status(err.statusCode).json({
      success: false,
      error: {
        ...(err.details && typeof err.details === 'object' ? err.details : {}),
        code: err.code,
        message: err.message,
        details: err.details,
      },
    });
  }

  console.error(err);

  return res.status(500).json({
    success: false,
    error: {
      code: 'INTERNAL_ERROR',
      message: 'Internal server error',
    },
  });
});

/**
 * B-24 — exit code reserved for "this DRAINED instance is an ORPHAN".
 *
 * PM2 7.0.1 `God.handleExit` (lib/God.js:404) has NO pid guard: the `exit`
 * listener is attached to the child object, but the restart decision is taken
 * on `clusters_db[pm_id]` — the CURRENT occupant of the slot. So when our
 * predecessor exits LATE (it drained for minutes/hours while PM2, having lost
 * track of it under `treekill:false`, already spawned a replacement that is
 * `online`), PM2 reads a slot whose status is `online`, concludes "the app
 * crashed", and schedules `God.executeApp` — a GHOST respawn beside the healthy
 * replacement. The ghost cannot bind port 3004, and although the B-41 listen
 * guard stops it from crash-looping on EADDRINUSE, it exits 0 → `handleExit`
 * runs again on an `online` slot → another ghost, forever (exp_backoff caps at
 * 15s, and `unstable_restarts` never trips because each ghost outlives
 * `min_uptime`).
 *
 * We cannot patch PM2. What we CAN do is make that late exit look INTENTIONAL:
 * `stop_exit_codes` (God.js:414) is the one input to `handleExit` that suppresses
 * the respawn regardless of slot status. So a drained instance that detects it
 * is no longer the process PM2 tracks exits with this code, which the ecosystem
 * files list in `stop_exit_codes` — no ghost is spawned.
 *
 * 75 = EX_TEMPFAIL (sysexits.h): never produced by Node itself, so it cannot
 * collide with a genuine crash code. KEEP IN SYNC with `stop_exit_codes` in
 * ecosystem*.config.cjs (enforced by server/index.drain-ghost-respawn.test.js).
 */
const DRAIN_ORPHAN_EXIT_CODE = 75;

/**
 * Decides the process exit code at the END of a drain (B-24 ghost-respawn
 * mitigation). Fail-safe by construction: it returns the historical code (0)
 * for every case except the one it can positively prove.
 *
 * The proof uses PM2's own pid file (`pm_pid_path`, exported into our env by
 * PM2 and rewritten with the new pid whenever PM2 spawns into our slot):
 *   - file holds OUR pid       → we are still the tracked instance; PM2 stopping
 *                                us (or restarting us) is legitimate → 0, i.e.
 *                                byte-for-byte the previous behaviour, so a
 *                                plain `kill -INT <pid>` still self-heals.
 *   - file holds ANOTHER LIVE pid → a replacement owns our slot; our exit event
 *                                would trigger the ghost respawn → sentinel.
 *   - missing / unreadable / not a pid / stale (dead) pid / no pm_pid_path in
 *     env (not under PM2) → cannot prove anything → 0.
 *
 * All collaborators are injectable so the behaviour can be tested without a
 * live PM2 daemon.
 */
function resolveDrainExitCode(deps) {
    const {
        requestedCode = 0,
        pidPath = process.env.pm_pid_path,
        ownPid = process.pid,
        readPidFile = (p) => fs.readFileSync(p, 'utf8'),
        isProcessAlive = (pid) => {
            try {
                process.kill(pid, 0);
                return true;
            } catch (error) {
                // EPERM = the pid exists but belongs to another user.
                return error?.code === 'EPERM';
            }
        },
        logger = console,
    } = deps || {};

    // A non-zero code is a real failure signal — never mask it as "intentional
    // stop", or PM2 would stop restarting a genuinely crashing server.
    if (requestedCode !== 0) return requestedCode;
    if (!pidPath) return 0;

    let trackedPid;
    try {
        trackedPid = parseInt(String(readPidFile(pidPath)).trim(), 10);
    } catch {
        // PM2 unlinks the pid file when IT is the one stopping us, so a missing
        // file means "supervised stop in progress" — keep the old code.
        return 0;
    }

    if (!Number.isInteger(trackedPid) || trackedPid <= 0) return 0;
    if (trackedPid === ownPid) return 0;
    if (!isProcessAlive(trackedPid)) return 0;

    logger.warn(
        `[DRAIN] this instance (pid ${ownPid}) is an ORPHAN: the supervisor slot ` +
        `now belongs to pid ${trackedPid}. Exiting with ${DRAIN_ORPHAN_EXIT_CODE} ` +
        '(stop_exit_codes) so PM2 does not respawn a ghost beside the live instance (B-24).',
    );
    return DRAIN_ORPHAN_EXIT_CODE;
}

const SERVER_PORT = serverPort();
const HOST = process.env.HOST || '0.0.0.0';
// The desktop Host check accepts only the literal address, so the log must not say localhost.
const DISPLAY_HOST = desktopProfile ? HOST : getConnectableHost(HOST);
const VITE_PORT = process.env.VITE_PORT || 5173;
const SOURCE_UPDATE_OWNERSHIP = Symbol.for('nassaj.sourceUpdate.bootstrapOwnership.v1');

/** Retain the outgoing and incoming client asset generations before the client exchange. */
function prepareBootstrapClientAssets(validation) {
    if (!fs.existsSync(path.join(validation.candidates.client, 'CLIENT_ASSET_MANIFEST.json'))) return;
    if (fs.existsSync(path.join(APP_ROOT, 'dist/CLIENT_ASSET_MANIFEST.json'))) prepareClientPublicationAssets(APP_ROOT, path.join(APP_ROOT, 'dist'), {}, verifyAssetClosure, { reserveBytes: 2 * 1024 ** 3 });
    prepareClientPublicationAssets(APP_ROOT, validation.candidates.client, {}, verifyAssetClosure, { reserveBytes: 2 * 1024 ** 3 });
}

/** B-1954: the pre-listen timer; while an update is pending each step also refreshes the restart probe's marker. */
function createStartupTimer(activationPending) {
    return createStepTimer('server-startup', { onStep: activationPending ? (name) => markActivationProgress(name) : null });
}

/** ADR-257 §6 (S2′): boot work activation does not need; started once normal admission is ready. */
const postListenTasks = createPostListenTasks();

/** The receipt-directory mirror of one job's live-generation record (ADR-257 D3). */
function liveGenerationMirror(identity) {
    return (entry) => durableReceiptFile(UPDATE_JOB_RECEIPT_ROOT, { schemaVersion: 2, jobId: identity.jobId, ...entry });
}

/**
 * ADR-257 D3 (S5): record which `node_modules` this process runs on, from the
 * post-boot pass of an exchanged tree. A refusal or failure is logged and
 * leaves the activation untouched; the next update then exchanges (S8).
 */
function scheduleLiveGenerationRecord({ identity, validation, pass, controlRoot }) {
    const mirror = liveGenerationMirror(identity);
    postListenTasks.add('record_live_generation', () => recordLiveGeneration({
        jobs: sourceUpdateJobsDb, identity, mirror, directory: validation.live.nodeModules, pass,
        origin: { transactionId: identity.transactionId }, manifest: validation.manifest, controlRoot,
    }));
}

/**
 * ADR-257 D3 (S8): after the activation completed, a tree carried and proven
 * by stat in this boot has its record restated under the new job; an exchanged
 * tree is recorded after listen. Another boot leaves no record (next: exchange).
 */
function recordLiveGenerationAfterActivation({ identity, validation, pass, carry, controlRoot }) {
    if (!validation.carried) {
        scheduleLiveGenerationRecord({ identity, validation, pass, controlRoot });
        return;
    }
    try { carry.restate({ identity, mirror: liveGenerationMirror(identity) }); } catch (error) {
        console.warn(`[source-update] carried live-generation record failed (${String(error?.message || error).slice(0, 200)})`);
    }
}

/**
 * ADR-252 S1: record the durable completion receipt of a verified boot, then
 * open the update gate (never before the receipt is durable).
 * @returns {{completedJob: object, activationIdentity: object, publicationCompletionReceipt: string}}
 */
function recordRuntimeCompletionAndOpenGate({ timer, ownership, action, identities, validation, carry, postBootMarks }) {
    const completedJob = sourceUpdateJobsDb.getByTransactionId(action.transactionId);
    if (!completedJob) throw new Error('source_update_runtime_job_identity_mismatch');
    const activationIdentity = {
        jobId: completedJob.id,
        transactionId: action.transactionId,
        activationIdentitySha256: completedJob.activation_identity_sha256,
    };
    const completion = timer.step('record_runtime_receipt', () => sourceUpdateJobsDb.appendActivationReceipt(
        activationIdentity, 'runtime_verifying', 'done', { runtimeIdentities: identities,
            dependencyCarry: carry.fact() ?? { used: false, reason: validation.carryRefusal ?? 'not_planned' } },
    ));
    const publicationCompletionReceipt = durableReceiptFile(UPDATE_JOB_RECEIPT_ROOT, {
        schemaVersion: 2, jobId: completedJob.id, sequence: completion.sequence,
        workerFence: completion.workerFence, phase: 'runtime_verifying', kind: 'done',
        factsJson: completion.factsJson, factsSha256: completion.factsSha256,
    });
    // Open the gate only after the completion proof is durable. If the process
    // dies after this call but before the DB CAS, startup recovery below closes
    // the narrow split using exact loaded client/server identities.
    timer.step('open_update_gate', () => ownership.complete({ runtimeIdentities: identities }));
    postBootMarks.gateOpenedAtMs = Date.now();
    return { completedJob, activationIdentity, publicationCompletionReceipt };
}

async function completeBootstrappedSourceUpdate(timer) {
    const ownership = globalThis[SOURCE_UPDATE_OWNERSHIP];
    if (!ownership || ownership.artifact) return;
    // ADR-252 S0: wall-clock post-boot marks; processUp is this process's start.
    const postBootMarks = {
        processUpAtMs: Math.round(Date.now() - process.uptime() * 1000), bootVerifyStartedAtMs: Date.now(),
    };
    assertLegacyTransitionAllowed();
    const gate = createUpdateMaintenanceGate({ projectPath: APP_ROOT });
    const candidateRoot = path.join(gate.paths.controlRoot, 'candidates', ownership.transactionId);
    const action = timer.step('read_activation_action', () => readBootstrapActivationAction(candidateRoot, ownership.transactionId));
    // ADR-252 S1: one full pass over the live trees (worker threads) against the
    // sealed manifest; the boot client exchange still runs for an older
    // activator's server_exchanged receipt (M3). B-1954: each step is timed.
    // ADR-257 §1 (S8): a carried node_modules is proven by stat in the boot that
    // planned it (when its record reads back), else hashed in full; a record that
    // disagrees, or a miss, aborts startup (MANUAL).
    const carry = bootCarryProof({ jobs: sourceUpdateJobsDb, projectRoot: APP_ROOT });
    const { validation, identities, hashFallback, nodeModulesPass } = await verifyBootstrappedRuntime({
        projectRoot: APP_ROOT, candidateRoot, transactionId: action.transactionId,
        releaseCommit: action.targetCommit, version: action.version,
        manifestPath: action.manifestPath, manifestSha256: action.manifestSha256,
    }, { beforeClientExchange: prepareBootstrapClientAssets, step: timer.step, proveCarried: carry.prove });
    postBootMarks.runtimeVerifiedAtMs = Date.now();
    if (hashFallback) postBootMarks.hashFallback = true; // measurement fact, never in runtimeIdentities
    const { completedJob, activationIdentity, publicationCompletionReceipt } = recordRuntimeCompletionAndOpenGate({
        timer, ownership, action, identities, validation, carry, postBootMarks,
    });
    await timer.step('settle_update_waiter', () => settleReleaseUpdateWaiter(APP_ROOT, {
        jobId: completedJob.id, transactionId: action.transactionId, receiptFile: publicationCompletionReceipt,
    }));
    if (!sourceUpdateJobsDb.transitionActivation(activationIdentity, ['runtime_verifying'], 'activated')) {
        throw new Error('source_update_runtime_job_identity_mismatch');
    }
    postBootMarks.activatedAtMs = Date.now();
    // Measurement only (ADR-252 S0): this job's own downtime and stage table.
    let activationMarks = {};
    let gateStatus = null;
    try { activationMarks = readActivationStageTimings(validation); } catch { /* no marks */ }
    try { gateStatus = gate.readPublicStatus(); } catch { /* downtime unknown */ }
    recordActivatedStageTimings({ jobs: sourceUpdateJobsDb, identity: activationIdentity, activationMarks,
        postBootMarks, gateStatus, receiptRoot: UPDATE_JOB_RECEIPT_ROOT });
    recordLiveGenerationAfterActivation({ identity: activationIdentity, validation, pass: nodeModulesPass, carry,
        controlRoot: gate.paths.controlRoot });
    pendingServerActionsDb.clearSatisfiedBefore(
        'safe-restart', new Date().toISOString(), action.expectedServerBuildId,
    );
    delete globalThis[SOURCE_UPDATE_OWNERSHIP];
}

function verifyReleaseLayoutRuntimeRecovery(job) {
    if (job?.strategy !== 'release-layout-v2' || !UPDATE_CONTROL_ROOT
        || typeof process.env.NASSAJ_DEPLOY_ROOT !== 'string' || !process.env.NASSAJ_DEPLOY_ROOT) return null;
    try {
        const deployRoot = fs.realpathSync(process.env.NASSAJ_DEPLOY_ROOT);
        const currentLink = path.join(deployRoot, 'current');
        const currentRoot = fs.realpathSync(currentLink);
        const appRootReal = fs.realpathSync(APP_ROOT);
        if (!fs.lstatSync(currentLink).isSymbolicLink() || currentRoot !== appRootReal
            || path.dirname(currentRoot) !== fs.realpathSync(path.join(deployRoot, 'releases'))) return null;
        const generationId = path.basename(appRootReal);
        if (generationId !== job.transaction_id) return null;
        const layout = { controlRoot: UPDATE_CONTROL_ROOT };
        const action = readReleaseActivationAction({ layout, jobId: job.id });
        const record = JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'runtime-generation.json'), 'utf8'));
        const same = action.generationId === generationId
            && action.activationIdentitySha256 === job.activation_identity_sha256
            && action.version === job.expected_version
            && action.commit === job.release_commit
            && String(action.releaseId) === String(job.release_id)
            && action.tag === job.release_tag
            && String(action.assetId) === String(job.release_asset_id)
            && action.assetName === job.release_asset_name
            && action.assetSize === job.release_asset_size
            && action.assetSha256 === job.release_asset_sha256
            && action.archiveSha256 === job.archive_sha256
            && action.sourceTreeSha256 === job.source_tree_sha256
            && action.serverBuildId === job.expected_server_build_id
            && action.clientBuildId === job.expected_client_build_id
            && action.serverBuildId === SERVER_BUILD_ID_LOADED_AT_STARTUP
            && action.clientBuildId === readBuildIdFile(CLIENT_BUILD_ID_PATH)
            && record?.state === 'sealed'
            && record.activationIdentitySha256 === action.activationIdentitySha256
            && record.identity?.generationId === generationId
            && record.identity?.commit === action.commit
            && record.identity?.sourceTreeSha256 === action.sourceTreeSha256
            && record.identity?.bundleBuildId === action.bundleBuildId
            && record.identity?.bundleManifestSha256 === action.bundleManifestSha256;
        return same ? action : null;
    } catch { return null; }
}

// Initialize database and start server
async function startServer() {
    let startupBackground = null;
    // B-1954: time each slow pre-listen step; with an update pending, also keep its probe marker fresh.
    const activationPending = Boolean(globalThis[SOURCE_UPDATE_OWNERSHIP]);
    const startupTimer = createStartupTimer(activationPending);
    try {
        // T-896 / B-170 docker-socket gate — FIRST, before the DB and long
        // before the listener opens: if this process can reach
        // /var/run/docker.sock via its numeric gids, docker escape to host root
        // is one provider turn away and every isolation layer below is moot.
        //
        // T-1085: the DETECTION always runs; the posture decides the ACTION.
        // Untrusted-user instance (NASSAJ_SECURITY_POSTURE=strict, or platform
        // mode where auth is disabled) → unchanged hard refusal with the
        // degroup remediation (the catch below exits 1). Default trusted
        // posture → the finding is logged loudly and recorded for the UI, and
        // boot continues: everyone with an account here can already reach the
        // socket from their own shell. The posture reads env only, so this
        // stays ahead of the database exactly as it was before.
        const posture = resolveSecurityPosture();
        enforceDockerSockBootGuard({ shared: posture.shared, postureReason: posture.reason });
        // ADR-276 D3: nothing the platform cannot enforce is skipped silently.
        for (const { capability, reason } of unsupportedCapabilities()) console.warn(`[SECURITY] unsupported on this platform: ${capability} (${reason})`);

        const forwardStartup = requireStartupAdmission();
        if (forwardStartup && forwardStartup.phase !== 'security_startup_authorized') {
            throw new Error('root_security_startup_admission_required');
        }
        // ADR-283 §3.1: the durable line after which a failed update is no longer returned
        // by itself. Nothing before it may write the database; a throw here ends the start.
        globalThis[SOURCE_UPDATE_OWNERSHIP]?.markMigrationsStarted();
        // Initialize authentication database
        // ADR-257 S0: each initializeDatabase sub-step is timed as `db_<name>`.
        await startupTimer.step('initialize_database', async () => {
            await initializeDatabase({ step: (name, fn) => startupTimer.step(`db_${name}`, fn) });
        });
        // ADR-276 D8: the launcher of the desktop edition waits this long for a new version.
        finishDesktopPreparation();
        // B-2161: before any chat can start, remember which folder holds the database.
        recordCageDatabase();
        // ADR-233: the owner's persisted project visibility mode (env still wins).
        loadProjectVisibilityMode();
        // ADR-282: once per database, before anyone connects: writes down who had started chats
        // in a project without being added to it. A failure writes nothing and is retried next boot.
        try {
            const record = recordUnaddedLaunchers();
            if (record.ran) console.log('[ADR-282] unadded chat starters recorded', { people: record.people.length });
        } catch (error) {
            console.error('[ADR-282] recording unadded chat starters failed; it runs again at the next start', {
                error: error?.message ?? String(error),
            });
        }
        // ADR-248 (B-1920): a grant refresh margin not below the token lifetime − 1 h
        // turns NASSAJ_CLAUDE_GRANT_OWN_DIR off; the CLI version feeds the grant predicate.
        enforceGrantMarginAtBoot();
        if (claudeGrantOwnDirEnabled()) void primeGrantBearerCliVersion();
        // ADR-172 (P1-3): platform mode authenticates everyone as the first user, so
        // per-user project visibility is meaningless there. Warn, never crash.
        const platformVisibilityWarning = describePlatformModeVisibilityRisk(IS_PLATFORM, isProjectMembershipEnforced());
        if (platformVisibilityWarning) console.warn(platformVisibilityWarning);
        const permissionReconciliation = reconcileRuntimePermissionExecutions();
        if (permissionReconciliation.notStarted) {
            console.warn('[permission-execution] startup reconciliation completed', permissionReconciliation);
        }
        if (permissionReconciliation.blocked) {
            // `blocked` counts permission_generation_blocks, a DURABLE fence with no
            // clearing path anywhere in the codebase. Treating it as a boot failure
            // means the first RECONCILED_EFFECT_UNKNOWN ever recorded — an expected
            // event whenever a session process dies still holding a lease — bricks
            // every subsequent boot forever (B-795). The fence itself is already
            // enforced where it belongs: authorize() and the claimable-lease query
            // both refuse a blocked generation, so such a generation admits no
            // execution whether or not this server is listening. Surface it loudly
            // instead. `unknown` and `stillActive` stay fatal below: those are live
            // observations from THIS boot and clear on the next one.
            console.error('[permission-execution] generation fence active — launches on a '
                + 'blocked generation will be refused', permissionReconciliation);
        }
        // T-1593: a local effect whose child is proven dead is recorded, never fatal.
        // An external unknown is fatal once: its row is now terminal and its scope is
        // fenced, so the immediate retry boots clean with only that scope refused.
        if (permissionReconciliation.unknownLocal) {
            console.warn('[permission-execution] local effects reconciled unknown after owner death',
                permissionReconciliation);
        }
        // ADR-283 §3.4: during an activation boot there is no clean retry either: this start
        // is past the migrations mark, so ending it would turn a good update into MANUAL.
        // `undefined` keeps the function's own default for every other boot (H6).
        if (isPermissionReconciliationFatal(permissionReconciliation, activationPending ? false : undefined)) {
            throw new Error(
                `PERMISSION_RECONCILIATION_BLOCKED:${JSON.stringify(permissionReconciliation)}`
            );
        }
        // B-2038 P-1: no run survives a restart, so a steer still `queued` (any harness) is
        // `unconfirmed` now and is never re-sent. A draining predecessor may still move one
        // of its rows to `delivered` (`unconfirmed` is not final). Never fatal.
        try {
            const reconciledSteers = messageCoordinationDb.reconcileQueuedSteersAtBoot();
            if (reconciledSteers > 0) console.warn('[session-steer] queued steers marked unconfirmed at boot', { count: reconciledSteers });
        } catch (error) {
            console.error('[session-steer] boot reconcile of queued steers failed:', error?.message || error);
        }
        if (!forwardStartup && !OID_PAIR_BOOTSTRAP) runConnectorCredentialRetentionAtStartup();
        // B-1410: flag SSO links on owner accounts (planted before the fix). Never throws.
        warnOnOwnerOidcLinks();
        // ADR-194 D1 (T-1962): one-time FORCE_OFF revocation, or clear a stale
        // disabled record next to an enabled config. Never throws.
        applySsoBootPolicy();
        // S9 M1: refuse to serve without the SSO-unavailable API key gate.
        assertSsoApiKeyGateRegistered();

        // T-1871 §8: harness snapshot jobs interrupted by a crash are abandoned,
        // rolled back or resumed HERE — after the DB (durable fences) and before
        // any spawn can be admitted (listener, background supervisors) or the
        // auto-update scheduler starts. Never throws; a harness it cannot
        // resolve stays blocked by its own durable fence (others are unaffected).
        // T-1873 boot check: name every harness CLI the registry cannot resolve
        // (logged, never fatal — only that harness is unavailable).
        logUnresolvedHarnessBinaries(console.warn, isHarnessTurnedOffByOwner);
        warnDshPathOverride();
        // T-2108: per-turn layer directories left by a server that died mid local DSH turn.
        sweepStaleDshLocalRuns();
        // ADR-268 S2: an OpenCode 2 serve left by a server that died mid turn. Never fatal.
        await reconcileOpenCodeServeSurvivors().then((killed) => {
            if (killed > 0) console.warn('[OpenCode] serve survivors of a dead server killed at boot', { killed });
        }, (error) => console.error('[OpenCode] boot reconcile of serve survivors failed:', error?.message || error));
        const harnessReconcile = await startupTimer.step('reconcile_harness_snapshots', () => reconcileHarnessSnapshots());
        if (harnessReconcile.blocked.length > 0 || harnessReconcile.rollbackFailed > 0) {
            console.error('[harness-update] boot reconcile left harnesses blocked', {
                blocked: harnessReconcile.blocked,
                rollbackFailed: harnessReconcile.rollbackFailed,
            });
        }

        // ADR-200 S5: with NASSAJ_UNIFIED_VENDOR_KEYS on, migrate every member's
        // existing vendor keys (idempotent each start, then a daily purge check).
        // A no-op with the flag off; never throws.
        startVendorKeyMigrationSweep();

        // Crash seam: predecessor durably proved runtime verification and
        // opened the gate, then died before the terminal DB CAS.
        for (const job of sourceUpdateJobsDb.listRuntimeVerifying()) {
            assertLegacyTransitionAllowed();
            const action = verifyReleaseLayoutRuntimeRecovery(job);
            if (!action) continue;
            const artifactOwnership = globalThis[SOURCE_UPDATE_OWNERSHIP];
            if (!artifactOwnership?.artifact || artifactOwnership.transactionId !== action.generationId
                || artifactOwnership.artifact.jobId !== job.id) throw new Error('artifact_runtime_ownership_missing');
            const identity = {
                jobId: job.id, transactionId: job.transaction_id,
                activationIdentitySha256: job.activation_identity_sha256,
            };
            const recovered = sourceUpdateJobsDb.appendActivationReceipt(identity, 'runtime_verifying', 'recovery', {
                serverBuildId: SERVER_BUILD_ID_LOADED_AT_STARTUP,
                clientBuildId: job.expected_client_build_id,
                generationId: action.generationId,
                releaseCommit: action.commit,
                sourceTreeSha256: action.sourceTreeSha256,
                activationIdentitySha256: action.activationIdentitySha256,
            });
            durableReceiptFile(UPDATE_JOB_RECEIPT_ROOT, {
                schemaVersion: 2, jobId: job.id, sequence: recovered.sequence,
                workerFence: recovered.workerFence, phase: 'runtime_verifying', kind: 'recovery',
                factsJson: recovered.factsJson, factsSha256: recovered.factsSha256,
            });
            if (!sourceUpdateJobsDb.transitionActivation(identity, ['runtime_verifying'], 'activated')) {
                throw new Error('source_update_runtime_recovery_cas_failed');
            }
            artifactOwnership.complete({ artifactCompletion: {jobId:job.id,generationId:action.generationId,
                activationIdentitySha256:action.activationIdentitySha256,serverBuildId:SERVER_BUILD_ID_LOADED_AT_STARTUP,
                clientBuildId:job.expected_client_build_id,commit:action.commit,receiptSequence:recovered.sequence} });
            delete globalThis[SOURCE_UPDATE_OWNERSHIP];
        }
        // qa-critic C2: a crash between claiming the restart action and the
        // handoff strands a job in activating/rollback_pending. Settle it against
        // the gate record bootstrap already reconciled, before any request runs.
        const strandedActivations = startupTimer.step('reconcile_stranded_activations', () => reconcileStrandedActivationJobs({ runtime: {
            serverBuildId: SERVER_BUILD_ID_LOADED_AT_STARTUP,
            clientBuildId: readBuildIdFile(CLIENT_BUILD_ID_PATH),
            commit: SERVER_RUNTIME_IDENTITY.runtimeCommit,
            version: SERVER_RUNTIME_IDENTITY.runtimeVersion,
        } }));
        if (strandedActivations.length) console.warn('[source-update] stranded activation jobs reconciled', strandedActivations);
        if (globalThis[SOURCE_UPDATE_OWNERSHIP]?.artifact) throw new Error('artifact_runtime_job_not_verified');
        if (requestMaintenanceGate.paths.artifact) {
            const generation=JSON.parse(fs.readFileSync(path.join(APP_ROOT,'runtime-generation.json'),'utf8'));
            if(generation.sealKind!=='initial-bootstrap-v1') {
                const job=sourceUpdateJobsDb.getByTransactionId(generation.identity.generationId);
                if(job?.state!=='activated' || !verifyReleaseLayoutRuntimeRecovery(job)) throw new Error('artifact_completed_job_mismatch');
            }
        }
        if (!forwardStartup && !OID_PAIR_BOOTSTRAP) {
        // B-692: a restart request older than this process is already satisfied.
        // Reconcile it at boot so a predecessor crash between replacement and
        // queue cleanup cannot leave Command Board permanently actionable while
        // restartRequired is false.
        try {
            if (globalThis[SOURCE_UPDATE_OWNERSHIP]) throw new Error('source_update_bootstrap_pending');
            const cleared = pendingServerActionsDb.clearSatisfiedBefore(
                'safe-restart',
                PROCESS_STARTED_AT,
                SERVER_BUILD_ID_LOADED_AT_STARTUP,
            );
            if (cleared > 0) {
                console.log(`[BOOT] cleared ${cleared} safe-restart action(s) satisfied by this process start`);
            }
        } catch (error) {
            if (error.message === 'source_update_bootstrap_pending') {
                // The source-update row is terminal only after runtime identity
                // verification; completeBootstrappedSourceUpdate clears it.
            } else {
            console.error('[BOOT] failed to reconcile satisfied server actions:', error.message);
            }
        }

        // B-577: سؤالٌ معلَّق لا يعمّر أطول من عمليته. صفُّ `question` ينجو من
        // إعادة التشغيل وطلبُ الإذن نفسه لا ينجو، فتبقى شارةٌ زرقاء تنتظر سؤالاً
        // لم يعد موجوداً ولا يُطفئها إلا فتحُ المحادثة.
        try {
            const cleared = sessionOutcomesDb.clearStaleQuestionOutcomes();
            if (cleared > 0) {
                console.log(`[BOOT] cleared ${cleared} stale 'question' session outcome(s)`);
            }
        } catch (error) {
            console.error('[BOOT] failed to clear stale question outcomes:', error.message);
        }

        }

        // B-577: دلتا حالة المحادثة — الكاتب الخادميّ يُخطر، وpresence يبثّ
        // مُصفّاةً بالرؤية. الوصل هنا كي لا تستورد طبقةُ الكتابة طبقةَ البثّ.
        onSessionOutcomeChange((sessionId) => {
            try {
                broadcastSessionOutcome(sessionId);
            } catch (error) {
                console.error('[session-outcome] broadcast failed:', error.message);
            }
        });

        // B-5 fail-closed guard: in platform mode every WS session resolves to
        // the first active user, so an isolated Claude provider + >1 active user
        // would silently share one subscription (ToS violation). Throws here to
        // abort boot (the catch below exits 1) before any listener is opened.
        enforcePlatformIsolationGuard();

        // Bootstrap the initial owner on first run (no-op once an owner exists).
        if (!IS_PLATFORM) {
            await ensureOwnerBootstrapped();
        }

        // Configure Web Push (VAPID keys)
        configureWebPush();

        // Check if running in production mode (dist folder exists)
        const distIndexPath = path.join(APP_ROOT, 'dist', 'index.html');
        const isProduction = fs.existsSync(distIndexPath);

        // Log Claude implementation mode
        console.log(`${c.info('[INFO]')} Using Claude Agents SDK for Claude integration`);
        console.log('');

        if (isProduction) {
            console.log(`${c.info('[INFO]')} To run in production mode, go to http://${DISPLAY_HOST}:${SERVER_PORT}`);            
        }

        console.log(`${c.info('[INFO]')} To run in development mode with hot-module replacement, go to http://${DISPLAY_HOST}:${VITE_PORT}`);
   
        // B-41 (self-hosting trap): bind through the single-listener guard
        // instead of a naked server.listen(). If a draining/ghost predecessor
        // still holds port 3004, the guard retries briefly then exits cleanly
        // (0) rather than crash-looping on EADDRINUSE. See
        // listen-with-guard.service.ts for the full rationale and the T-95
        // diagnosis.
        const turnSupervisorLifecycle = createTurnSupervisorLifecycle({
            db: getConnection(),
            ownerIds: [
                HOSTED_TURN_SUPERVISOR_OWNER_ID,
                CLI_TURN_SUPERVISOR_OWNER_ID,
            ],
            supervisors: [hostedTurnSupervisor, cliTurnSupervisor],
            // T-2095: interrupted turns, stale locks and orphan checkpoint stores.
            checkpointMaintenance: createTurnCheckpointMaintenance({
                listProjectPaths: () => projectsDb.getProjectPaths().map((row) => row.project_path),
            }),
        });
        // T-2147 (ADR-236 U3): deploy/verify the Claude redaction hook bundle; no node install step.
        startModelRedactionBundle();
        // ADR-259 D1: pin Claude's own transcript sweeper to 3650 days before the first
        // spawn (after the bundle, so the managed tier keeps its hooks). Never throws.
        pinEngineRetentionAtBoot();
        const credentialFileWatcher = createCredentialFileWatcher();
        const backgroundLifecycle = createServerBackgroundLifecycle({
            prepareTurnSupervisor: () => turnSupervisorLifecycle.prepare(),
            startTurnSupervisorWatchdogs: () => turnSupervisorLifecycle.start(),
            stopTurnSupervisorWatchdogs: () => turnSupervisorLifecycle.stop(),
            initializeSessionsWatcher,
            closeSessionsWatcher,
            startCostLedgerScheduler,
            stopCostLedgerScheduler,
            startScheduledMessages: () => scheduledMessagesService.start(),
            stopScheduledMessages: () => scheduledMessagesService.stop(),
            // B-1771: logs every change of a member's provider credential file (read-only).
            startCredentialFileWatcher: () => credentialFileWatcher.start(),
            stopCredentialFileWatcher: () => credentialFileWatcher.stop(),
            // T-1801: host known-value set for model-input redaction (refresh on start, watch, sweep).
            startModelRedactionKnownValues: () => getKnownValueService().start(),
            stopModelRedactionKnownValues: () => getKnownValueService().stop(),
        });
        startupBackground = backgroundLifecycle;
        await startupTimer.step('prepare_background', async () => { await backgroundLifecycle.prepare(); });
        // ADR-219: boot repair of `delivering` rows runs first, then the claim loop.
        peerRelayDispatcher.start();
        // ADR-239 M1: resolve main-chat mentions left unresolved by the last process (gives up after 24 h).
        try {
            const resolved = sweepUnresolvedChatMentions();
            if (resolved > 0) console.log('chat_mentions_boot_sweep', { resolved });
        } catch (error) {
            console.error('chat_mentions_boot_sweep_failed', { error: error?.name ?? 'unknown' });
        }
        // ADR-219 (qa م-5): a second member ends native holds so the next turn spawns in relay mode.
        setInterval(() => { releaseNativeHoldsOnRelayTransition(); }, 60 * 1000).unref();
        privateSecurityReady = true;
        startHarnessSnapshotPruneScheduler();
        startResourceMonitor();
        startMaintenanceMonitor(runFunctionalChecks);
        // T-1939 slice 3: close live access of members whose SSO attestation aged out.
        startSsoAttestationSweep();
        // B-1608 T2: sweep aged transcript park files (parked_left) off the startup path.
        startParkedTranscriptSweep();
        // ADR-206 S2 §3.3: one reclaimer pass for codex-sdk helper leases a previous
        // instance left, once they can be stale. Off the startup path; never throws.
        scheduleCodexLeaseBootReclaim();
        // T-1872: seal the machine Codex release once, then (part 2) judge it off the event
        // loop; a failure never aborts boot. ADR-257 §6 (S2′): after listen; a Codex launch
        // before it pays the identity hash itself, as with any cold cache.
        postListenTasks.add('prewarm_codex_identity', () => { void runCodexBootProbes(); });
        // ADR-278: members' agy homes get this core's nassaj plugin before the first chat or terminal.
        postListenTasks.add('sync_agy_plugins', syncAgyPluginsAtBoot);
        // ADR-275 S7: the same proof for agy, only once its ACP path is switched on (ADR-232 gate).
        if (isAgyAcpEnabled()) {
            postListenTasks.add('prewarm_agy_policy', () => {
                void prewarmAgyRunPolicy(() => {
                    const command = resolveHarnessBinary('antigravity');
                    return { command, binaryId: agyBinaryIdentity(command) };
                });
            });
        }
        // T-1872 qa I6: the cage tool is the repo-pinned bundled bwrap; say so loudly if absent.
        checkBundledCageBwrap();

        // Bootstrap owns EX/EX and admission remains closed until the exact
        // candidate runtime is verified and its client is promoted. Failure
        // aborts startup through the outer catch; no listener or background
        // writer is admitted on an unverified generation.
        if (!OID_PAIR_BOOTSTRAP) {
            await startupTimer.step('complete_bootstrapped_update', async () => { await completeBootstrappedSourceUpdate(startupTimer); });
        }
        // B-1583: after the bootstrapped activation is settled and before the
        // auto-activator runs, settle queued jobs an out-of-band install made
        // moot. Database only: nothing is restarted; a failure never aborts boot.
        if (!forwardStartup && !OID_PAIR_BOOTSTRAP && !globalThis[SOURCE_UPDATE_OWNERSHIP]) {
            try {
                const superseded = reconcileSupersededQueuedSourceUpdates({ runtimeCommit: SERVER_RUNTIME_IDENTITY.runtimeCommit })
                    .filter((entry) => entry.settled || entry.error);
                if (superseded.length) console.warn('[source-update] queued jobs superseded at boot', superseded);
            } catch (error) {
                console.error('[source-update] queued job reconciliation failed:', error?.message || 'unknown error');
            }
        }
        // B-1626 (ADR-207 slice R): after a verified activation (this boot settled
        // it above) and on every boot, retire old update candidates. Off the
        // startup path, under the writer lease; it never throws and never fails an update.
        // The desktop edition has no candidates, and its neighbours belong to the user.
        if (!desktopProfile && !forwardStartup && !OID_PAIR_BOOTSTRAP && !globalThis[SOURCE_UPDATE_OWNERSHIP]) {
            const sweepCandidates = () => pruneSourceUpdateCandidates({
                createGate: () => createUpdateMaintenanceGate({ projectPath: APP_ROOT }),
                listJobReferences: () => sourceUpdateJobsDb.listCandidateRetentionReferences(),
                // T-2024 S3: a waiting or running safe-command row's candidate stays.
                listActionReferences: () => pendingServerActionsDb.listOpenSourceUpdateTransactions(),
                // B-1955: same sweep prunes legacy updater trees (beside the live root
                // or in the service home) and old pre-update database snapshots.
                leftovers: {
                    settings: resolveLeftoverSettings(),
                    parentDirs: [path.dirname(APP_ROOT), os.homedir()],
                    snapshotRoot: path.join(path.dirname(resolveDatabaseFilePath()), 'nassaj-update-db-snapshots'),
                    audit: (action, metadata) => auditLogDb.record(action, { metadata }),
                },
            });
            void sweepCandidates();
            // T-2024 S3: the boot sweep often skips (writer lease busy, activation
            // still settling); retry once a few minutes later. Never keeps the process alive.
            const retentionBootRetryMs = 5 * 60_000;
            setTimeout(() => { void sweepCandidates(); }, retentionBootRetryMs).unref();
        }
        // ADR-266 (B-855): scheduled database backup, primary process only (same
        // condition as the sweep above). Skips while the update gate is closed or
        // unreadable; unref timers; a failure is logged and audited, never thrown.
        if (!forwardStartup && !OID_PAIR_BOOTSTRAP && !globalThis[SOURCE_UPDATE_OWNERSHIP]) {
            startDbBackupScheduler({
                databasePath: resolveDatabaseFilePath(),
                isMaintenanceActive: () => requestMaintenanceGate.readPublicStatus().gateClosed !== false,
                audit: (action, metadata) => auditLogDb.record(action, { metadata }),
            });
        }
        // B-1837: only the main worktree runs update writers; a linked worktree
        // (session overlay) shares the common git dir that holds the candidates.
        // B-1841: the auto activator follows the same verdict (startUpdateAutoActivator).
        // Also in local-main now: a failing git can delay listen by up to ~17 s (3 x 5 s + 2 x 1 s).
        if (!forwardStartup && !OID_PAIR_BOOTSTRAP && (sourceUpdateWorker || updatePrestager || updateAutoActivator)) {
            await startupTimer.step('start_update_writers', async () => { await startSourceUpdateWriters({
                root: APP_ROOT,
                createGate: () => requestMaintenanceGate,
                worker: sourceUpdateWorker,
                prestager: globalThis[SOURCE_UPDATE_OWNERSHIP] ? null : updatePrestager,
            }); });
        }
        if (!forwardStartup && !OID_PAIR_BOOTSTRAP && !localActivationMode) startUpdateAutoActivator();
        // ADR-156 §3.3: reconcile parked deferrals (expire those that timed out
        // while down, reset the idle debounce for the rest) then run the loop.
        if (!forwardStartup && !OID_PAIR_BOOTSTRAP) {
            updateDeferralScheduler?.reconcileOnStartup();
            updateDeferralScheduler?.start();
        }

        // The sessions the drain waits for, by id. B-1394 compares these ids with the
        // scheduled queue's own turns to decide whether anything else holds the drain.
        const drainSessionIdsByProvider = () => ({
            // ADR-042 (B-80c): behind CLAUDE_GHOST_DETACH the drain stops
            // counting detached ghost sessions (lost every listener past the
            // grace period — still running + writing jsonl, just not blocking
            // restart). Flag OFF ⇒ byte-for-byte the previous behaviour
            // (every active session counts). Only the drain count changes;
            // getActiveClaudeSDKSessions() stays the display/WS-DIAG source.
            claude: ghostDetachEnabled() ? getDrainBlockingClaudeSessions() : getActiveClaudeSDKSessions(),
            codex: getActiveCodexSessions().map((session) => session.id),
            antigravity: getActiveAntigravitySessions(),
            opencode: getActiveOpenCodeSessions(),
            // B-143: count the hosted-vendor runs too, so a restart DRAINS
            // (waits for) in-flight glm sessions instead of
            // killing them. Same shape as the CLI providers above.
            glm: getActiveGlmSessions(),
            dsh: getActiveDshSessions(),
        });
        const drainSessionCounts = () => ({
            ...Object.fromEntries(Object.entries(drainSessionIdsByProvider()).map(([provider, ids]) => [provider, ids.length])),
            // Every live Codex and dsh run, including one whose session id is not known yet.
            codex: countCodexRuns(),
            dsh: countDshRuns(),
        });
        const countDrainBlockers = () => ({
            ...drainSessionCounts(),
            // B-1394 (H1): a claimed scheduled delivery is not a session until its
            // provider starts, so the drain counts it until it is accepted.
            scheduled: scheduledMessagesService.drainBlockingDeliveries(),
        });
        // ADR-276 D8: before listening, so a launcher that sees the server can also ask it.
        serveDesktopActivity({
            terminalKinds: TERMINAL_WRITER_KINDS,
            countSessions: () => Object.values(countDrainBlockers()).reduce((sum, count) => sum + count, 0),
        });

        installLocalUpdateRouteLeases(app);
        await startupTimer.step('listen', () => listenWithGuard({
            server,
            port: SERVER_PORT,
            host: HOST,
            exit: (code) => process.exit(code),
            // Operators can widen the overlap window if drain handoff is slow.
            bindWindowMs: resolveBindWindowMs(process.env.LISTEN_BIND_WINDOW_MS),
            onListening: () => {
                const appInstallPath = APP_ROOT;

                console.log('');
                console.log(c.dim('═'.repeat(63)));
                console.log(`  ${c.bright('Nassaj Server - Ready')}`);
                console.log(c.dim('═'.repeat(63)));
                console.log('');
                console.log(`${c.info('[INFO]')} Server URL:  ${c.bright('http://' + DISPLAY_HOST + ':' + SERVER_PORT)}`);
                console.log(`${c.info('[INFO]')} Installed at: ${c.dim(appInstallPath)}`);
                console.log(`${c.tip('[TIP]')}  Run "cloudcli status" for full configuration details`);
                console.log('');


            },
        }));
        if (activationPending) clearActivationProgress();

        if (forwardStartup) await confirmStartupServing();
        if (OID_PAIR_BOOTSTRAP) await OID_PAIR_BOOTSTRAP.waitForOpen({ timeoutMs: 180_000 });
        if (process.env.NASSAJ_UPDATE_MODE === 'local-main') {
            const { startReconcileScheduler } = await import('./modules/database/project-reconcile.service.js');
            startReconcileScheduler();
        }
        if (OID_PAIR_BOOTSTRAP) runConnectorCredentialRetentionAtStartup();
        await backgroundLifecycle.start();
        normalAdmissionReady = true;
        postListenTasks.start();
        // ADR-196 / B-1535: revoke dead session shares once serving, then every ten
        // minutes. The first sweep writes (UPDATE session_shares), so it must not run
        // in the security_startup_authorized phase; readers enforce expiry themselves.
        sessionShareRuntime.startSweeper();
        // ADR-281: a write too (fires what came due while the server was down).
        remindersRuntime.start();
        // B-213: prune the previous server's ended runs (a write: serving phase only) and
        // report each surviving reply's end with the existing idle frame (runEnded tells the
        // client to merge the transcript tail); also the hard-delete busy source (L3).
        startOrphanRunWatcher({
            isInMemoryActive: isSessionRunningInMemory,
            onIdle: (sessionId, provider) => broadcastToSessionMirrors(sessionId, JSON.stringify({
                type: 'session-status', sessionId, provider, isProcessing: false, runEnded: true,
            })),
        });
        // ADR-259 D6: Nassaj's retention sweep (dry run until the owner confirms); first tick ~10 min.
        startRetentionSweepScheduler();
        if (localActivationMode && !OID_PAIR_BOOTSTRAP) startUpdateAutoActivator();
        if (OID_PAIR_BOOTSTRAP) {
            if (!OID_PAIR_BOOTSTRAP.rollback) await recordOidPairApplicationServing(APP_ROOT, OID_PAIR_BOOTSTRAP, {
                normalAdmissionReady, pid: process.pid, serverProcessStartTicks: SERVER_RUNTIME_ATTESTATION.processStartTicks,
                serverTransactionNonce: SERVER_RUNTIME_ATTESTATION.transactionNonce,
                oidPairTransactionNonce: OID_PAIR_BOOTSTRAP.transactionNonce,
                oidPairTargetDigest: OID_PAIR_BOOTSTRAP.targetDigest,
                ...(OID_PAIR_BOOTSTRAP.nodeModulesTreeSha256 ? { oidNodeModulesTreeSha256: OID_PAIR_BOOTSTRAP.nodeModulesTreeSha256 } : {}),
                serverLoadedBuildId: SERVER_BUILD_ID_LOADED_AT_STARTUP,
                clientBuildIdServed: readBuildIdFile(CLIENT_BUILD_ID_PATH),
            });
            startUpdateAutoActivator();
        }
        // B-N-DRAIN (ADR-021 / ADR-022) + B-319/ADR-084: a stop signal triggers
        // a TIMED DRAIN instead of an immediate process.exit(0), and the server
        // KEEPS SERVING throughout — the listener is released only in the
        // instant before exit. (Until B-319 it was released on the first
        // signal, on the false assumption that a PM2 successor was about to
        // bind it; fork mode starts the successor only after we exit, so that
        // opened a listener-less window for the whole drain.) Full semantics
        // and the measured evidence are in shutdown-drain.service.ts.
        const drainBlockingSessions = () => {
            const byProvider = drainSessionIdsByProvider();
            return {
                sessionIds: Object.values(byProvider).flat(),
                // A Codex or dsh run before its first event has no id yet; it counts as other work.
                unnamed: Math.max(0, countDshRuns() - byProvider.dsh.length)
                    + Math.max(0, countCodexRuns() - byProvider.codex.length),
            };
        };
        const drainThenShutdown = createShutdownDrain({
            server,
            wss,
            countActiveSessionsByProvider: countDrainBlockers,
            finalCleanup: async () => {
                // T-2094: no long-lived agy ACP process outlives the server.
                shutdownAgyAcp();
                peerRelayDispatcher.stop();
                remindersRuntime.stop();
                stopHarnessSnapshotPruneScheduler();
                await stopDshProcesses();
                // B-2038 I-9: an App Server turn still running at exit is interrupted and its
                // detached process group reaped, never left behind.
                await stopCodexAppServerRuns();
                await stopRelayMcpListener();
                await backgroundLifecycle.stop();
            },
            // Resolve every waiting approval BEFORE the sockets close, so a
            // restart mid-turn cannot surface as "the user doesn't want to
            // proceed" for a tool the user never refused.
            cancelPendingApprovals: () => cancelAllParityPermissions() + cancelAllPendingApprovals(),
            // B-1394 (owner default, D2): scheduled sends pause for a 2-minute grace,
            // then resume while other work keeps the server up, and stop for good once
            // only scheduled turns remain. Each step is isolated (review M5).
            onDrainStart: () => runDrainStartSteps([
                ['codex-sdk-retries', stopCodexSdkRetries],
                // Grace: SCHEDULED_DRAIN_GRACE_MS (120 s), the service default.
                ['scheduled-messages', () => scheduledMessagesService.enterDrainMode({
                    hasOtherBlockers: () => hasBlockersBeyond(drainBlockingSessions(), scheduledMessagesService.drainSessionTurnIds()),
                })],
                // ADR-219: no relay claim or delivery during a drain; sends still queue.
                ['peer-relay', () => peerRelayDispatcher.pause()],
                // B-1699: a `/loop` never ends on its own; a run held only for its
                // next wake-up must not keep the drain waiting.
                ['wakeup-holds', () => {
                    const wakeHolds = releaseScheduledWakeupHoldsForDrain();
                    if (wakeHolds > 0) console.log(`[DRAIN] released ${wakeHolds} scheduled-wakeup hold(s)`);
                }],
                // ADR-207 §3.3: abort a running prestage (its launcher group dies) and discard it.
                ['prestage', () => { void updatePrestager?.stop({ drain: true }); }],
                // B-1132: a run held for a background task is released only once the task is
                // proven gone (ticks every 15 s; closes nothing now). NASSAJ_DRAIN_HOLD_PROOF=off.
                ['background-holds', () => {
                    if (startBackgroundHoldProofForDrain()) console.log('[DRAIN] background-hold proof started');
                }],
                // ADR-257 S0: last, measurement only; a no-op unless this process handed off an activation.
                ['handoff-mark', () => recordHandoffDrainMark('drainStartedAtMs')],
            ]),
            // ADR-257 S0: the drain span is subtracted from the actual update only when it waited for a session.
            onDrainEnd: ({ waitedForSessions }) => {
                if (waitedForSessions) recordHandoffDrainMark('drainedSessions');
                recordHandoffDrainMark('drainEndedAtMs');
            },
            // Close SQLite as the very last act before the process dies. The
            // drain calls this injected `exit` on EVERY termination path (clean
            // finish, drain timeout, and the second-signal escape hatch), so
            // hanging the DB close here covers all of them without touching the
            // drain service. Nothing had ever called closeConnection(): the
            // process exited with the WAL still open, so SQLite was left to
            // recover on next boot instead of checkpointing on the way out.
            // Best-effort by design — a failing close must never prevent exit.
            exit: (code) => {
                try {
                    // ADR-238: drop pending notification-count timers before the DB closes.
                    notificationRealtime.cancelAll();
                    cancelChatMentionRetries();
                    closeUniversalConversationShadowRuntime();
                    closeConnection();
                } catch (dbCloseError) {
                    console.error('[DRAIN] failed to close the database cleanly:', dbCloseError?.message ?? dbCloseError);
                }
                // B-24: an ORPHANED drained instance (PM2's slot already taken
                // by a live replacement) must exit with the sentinel code so
                // God.handleExit treats the late exit as an intentional stop
                // instead of respawning a ghost. Every other case keeps 0.
                process.exit(resolveDrainExitCode({ requestedCode: code }));
            },
            drainTimeoutMs: boundDesktopDrain(resolveDrainTimeoutMs(process.env.DRAIN_TIMEOUT_MS)),
        });

        process.on('SIGTERM', () => void drainThenShutdown('SIGTERM'));
        process.on('SIGINT', () => void drainThenShutdown('SIGINT'));
        onDesktopStop((reason) => void drainThenShutdown(reason));
    } catch (error) {
        normalAdmissionReady = false; privateSecurityReady = false;
        server.close(); server.closeAllConnections?.(); wss.close();
        stopHarnessSnapshotPruneScheduler();
        try { await startupBackground?.stop(); } catch { /* process exit remains mandatory */ }
        console.error('[ERROR] Failed to start server:', error);
        await reportDesktopRefusal(error);
        process.exit(1);
    }
}

startServer();
