export { sessionSynchronizerService } from './services/session-synchronizer.service.js';
export { providerSkillsService } from './services/skills.service.js';
export {
  providerGovernanceService,
  type ProviderGovernanceChannel,
} from './services/provider-governance.service.js';
export { resolveCodexHomeForUser } from './list/codex/codex-home.js';
export { ensureCodexGovernance } from './list/codex/codex-governance.js';
export { CodexSessionsProvider } from './list/codex/codex-sessions.provider.js';
export { codexReceiptPayloadHash } from './list/codex/codex-receipt-proof.js';
export { composeCodexLaunchConfig } from './list/codex/codex-launch-config.js';
export { codexMultiAgentConfig } from './list/codex/codex-multi-agent.js';
export { codexTurnDeveloperInstructions } from './list/codex/codex-helpers-switch.js';
export { participantsService } from './services/participants.service.js';
// ADR-269 G2: the local-engine leak check fingerprints the installed Claude binary.
export { getHarnessDescriptor } from './harness-update/descriptors.js';
// ADR-173 rev.3 P3: the transcript bridge; the composition root wires its writer authority.
export { configureClaudeResumeBridge, ensureClaudeResumeReachable } from './list/claude/claude-resume-bridge.js';
// ADR-173 rev.3 P5: non-starter approvals and stop rights; the composition root wires the authority.
export { configureClaudeSharedTurnAuthority } from './list/claude/claude-shared-turn-authority.js';
export { isSessionTurnStopPrivileged } from './services/session-access.js';
export { providerModelsService } from './services/provider-models.service.js';
// B-2133: a member moved to another account; their cached model list goes with the old one.
export { memberAccountChanged, providerOfCredentialUnit } from './services/provider-account-switch.service.js';
export { providerAuthService } from './services/provider-auth.service.js';
export { harnessLinkModeService } from './services/harness-link-mode.runtime.js';
export { providerSecretsService } from './services/provider-secrets.service.js';
// ADR-273 P2: named credentials, each shared on its own (`/api/credentials`).
export { namedCredentialsService } from './services/named-credentials.service.js';

// ج1: composition-root seam for the read-only session-activity route. The app
// entry injects the provider liveness probes it already owns; nothing else in
// the module may set them.
export { isSessionRunningInMemory, probeSessionLiveness, setSessionLivenessProbes } from './services/session-activity.service.js';
// B-213: the durable run ledger (a reply that outlived a restart): websocket control + boot watcher.
export { orphanRunControl, startOrphanRunWatcher, type OrphanRunControl } from './services/run-liveness-ledger.service.js';

export { initializeSessionsWatcher } from './services/sessions-watcher.service.js';
export { closeSessionsWatcher } from './services/sessions-watcher.service.js';
export { notifyProjectMetadataChanged, notifySessionMetadataChanged } from './services/sessions-watcher.service.js';
export { default as providerRoutes } from './provider.routes.js';

// T-1090: branches a session (plus the `/btw` exchange) into a new one. Exported
// through the barrel so the composition root can inject it into the WS layer
// without the chat handler importing the watcher/synchronizer graph directly.
export {
  forkSessionAtMessage,
  forkSessionFromSideQuery,
  SessionForkError,
  type ForkSessionResult,
} from './services/session-fork.service.js';

// ADR-037: per-spawn vendor-delegate MCP builder. Re-exported from the module
// barrel so cross-module consumers (e.g. the isolation seam tests) depend on the
// public entry point rather than reaching into module internals.
export { buildVendorDelegateMcp } from './shared/vendor/vendor-delegate-mcp.js';
export {
  appendVendorTranscriptTurnIdempotent,
  appendVendorTranscriptEventIdempotent,
  vendorTranscriptPath,
  writeVendorTranscriptMeta,
} from './shared/vendor/vendor-transcript.js';
export { VENDOR_RUNTIME } from './shared/vendor/vendor-config.js';
// ADR-098: the connectors module fans one MCP registration across engines, so it
// needs both the target split and the add/remove sweeps.
export { providerMcpService } from './services/mcp.service.js';
export type { ConnectorTargetAdapter } from './services/mcp.service.js';

// ADR-078: the cost surface, for cross-module consumers. The projects module
// prices a PROJECT (/api/projects/:projectId/cost|stats), so it needs the
// ledger, the price date that stamps every amount, and the vendor label map —
// and `boundaries/dependencies` allows a module to be reached only through this
// barrel. Re-exporting the three keeps the pricing engine itself internal:
// consumers get the ledger's answers, never its file walkers or its cache.
//
// `PRICES_AS_OF` is deliberately part of the public surface: every amount this
// module produces is dated, and a consumer that could not read the date could
// not honour that rule.
export {
  costLedgerService,
  startCostLedgerScheduler,
  stopCostLedgerScheduler,
} from './services/cost/cost-ledger.service.js';
export { PRICES_AS_OF } from './services/cost/model-pricing.js';
export { vendorDisplayName, type VendorKey } from './services/cost/model-vendor.js';

// ADR-099: the session authorization predicate, for cross-module callers (and
// the mandate's own test). Exported through the barrel because the three modes
// it arbitrates — read / write / restamp — are a public contract: 'restamp' is
// narrower than 'write' on purpose, and a consumer that reached past the barrel
// could pick the wrong one without the doc that explains why they differ.
export { isSessionAccessibleByUser, assertSessionAccessible } from './services/sessions.service.js';
// ADR-249: the excerpt reader (masked history) and the ingress history matcher.
export { applyMessageCoordination, sessionsService } from './services/sessions.service.js';
// ADR-173 (owner decision 4): the project-owner arm of an overlay commit from another's conversation.
export { isSessionOwnProjectOwner, isSessionProjectOwner } from './services/session-access.js';

// ADR-099: the composition root injects the live-run probe the re-stamp route
// consults. Exported here because the root may only reach a module through it.
export {
  isEngineRestampReserved,
  releaseEngineRestamp,
  reserveEngineRestamp,
  setEngineSwitchLivenessProbe,
} from './services/engine-switch-liveness.service.js';
export {
  ENGINE_RESTAMP_MODEL_STORE_LIMITS,
  EngineRestampStoreError,
  withEngineRestampModelStoreBoundary,
  type EngineRestampModelStoreBoundary,
  type EngineRestampModelStoreMutation,
  type EngineRestampStoreOwner,
} from './services/engine-restamp-model-store.service.js';
export { readProjectSkills } from './services/skill-observations.service.js';

// B-894: authenticated complete-payload receipt capability, never raw provider metadata.
export { createVendorReceiptInvocation, readVendorReceiptInvocation } from './shared/vendor/vendor-receipt-identity.js';

// ADR-200 §8 / M-6: the literal secrets an OpenCode turn or session may carry (redaction only).
export {
  collectOpenCodeSessionSecrets,
  collectOpenCodeTurnSecrets,
} from './list/opencode/opencode-redaction-secrets.js';

// Live check that Anthropic still accepts a member's stored Claude login (the
// onboarding route must not trust the credentials file's shape alone).
export { claudeUsageService } from './services/claude-usage.service.js';

// ADR-248: the bearer a Claude grant hands the grantee's spawn (grantee keeps their own tree).
export {
  noteGrantF9Precondition, obtainGrantorBearer, primeGrantBearerCliVersion,
} from './services/claude-grant-bearer.service.js';

// B-1596: the only way another module removes a session transcript (confined,
// pinned, id-bound; a refused file stays). Project delete uses it.
export {
  createRemovalContext, isRetryableRefusal, probeSessionTranscript, removeSessionTranscript, type TranscriptRemoval,
} from './shared/session-transcript-removal.js';
// ADR-241 (B-1880): the hard-delete pre-flight, preview, OpenCode delete and busy registry.
export {
  assertHardDeleteReady, assertProjectDeleteConfirmed, assertSessionsIdle, assertStillDeletable,
  assertTranscriptRemovalSupported, buildProjectDeletePreview,
  buildSessionDeletePreview, mapDeleteTransactionError,
  readDeleteConfirm,
} from './services/session-hard-delete.service.js';
export { removeOpenCodeSession } from './services/opencode-session-delete.js';
export { registerActiveSessionSource } from './services/session-busy.js';
// ADR-259: the engine retention pin at boot and the retention sweep scheduler.
export {
  pinEngineRetentionAtBoot, startRetentionSweepScheduler, stopRetentionSweepScheduler,
} from './services/retention-sweep.service.js';
export { descriptorNamed } from './shared/pinned-fd.js';
// B-1608 T2: boot sweep of transcript park files a failed removal left behind.
export { startParkedTranscriptSweep } from './shared/transcript-park-sweeper.js';

// ADR-218: session agents registry — composition-root seams (delivery, liveness,
// workflow reads) and the check-session-status snapshot.
export {
  configureSessionAgents,
  sendSessionAgentsSnapshot,
} from './services/session-agents/session-agents.service.js';
export { readSessionWorkflowAgents } from './services/session-agents/workflow-agents.adapter.js';
export { openCodeFileIdentity } from './list/opencode/adapter/installed-version.js';
export { admitOpenCodeTerminal } from './list/opencode/opencode-version-gate.js';
