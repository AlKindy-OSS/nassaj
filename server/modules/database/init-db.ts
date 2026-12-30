import fs from 'node:fs';


import { getConnection, getDatabasePath } from "@/modules/database/connection.js";
import { initializeUniversalConversationShadowRuntime } from '@/modules/conversations/index.js';
import {
    auditParticipantOwnership,
    migrateInternalSessionChat,
    migrateScheduledMessages,
    pruneAuditLog,
    pruneOrphanSessionRefs,
    migrateSourceUpdateDeferral,
    runMigrations,
    snapshotBeforeCredentialRegistry,
} from "@/modules/database/migrations.js";
import { migrateConnectorAuthSchema } from '@/modules/database/connector-auth.migration.js';
import { retireProviderSharing } from "@/modules/database/provider-sharing-retirement.migration.js";
import { migrateConnectorPolicyV2Substrate } from '@/modules/database/connector-policy-v2.migration.js';
import { migrateConnectorProvisioning } from '@/modules/database/connector-provisioning.migration.js';
import { startReconcileScheduler } from "@/modules/database/project-reconcile.service.js";
/* eslint-disable boundaries/dependencies -- post-migration Substrate-Only lifecycle composition. */
import {
    initializeConnectorPolicyV2SubstrateOnly,
    inspectExistingConnectorPolicyV2Substrate,
    runConnectorPolicyV2GuardedBootstrap,
} from '@/modules/connectors/connector-substrate-only.production.js';
/* eslint-enable boundaries/dependencies */
import { INIT_SCHEMA_SQL } from "@/modules/database/schema.js";
import { sessionWorkspaceModesDb } from '@/modules/database/repositories/session-workspace-modes.db.js';
import { probeSessionWorkspaceAlias } from '@/modules/session-workspaces/index.js';

// eslint-disable-next-line boundaries/no-unknown -- root-verified bootstrap context is a builtins-only authority leaf outside feature modules.
import { requireStartupAdmission } from '../../bootstrap-startup-context.js';

import { migrateDocumentShares } from './document-shares.js';
import { migrateSessionShares } from './session-shares.js';
import { migrateDeviceAccountSessions } from './device-account-sessions.migration.js';
import { inspectExistingSecurityState } from './existing-security-state.js';
import { migrateSsoOidc } from './sso-oidc-config.migration.js';
import { migrateUserHarnessFilesMode } from './harness-files-mode.migration.js';
import { migrateAuthTokenEpoch } from './auth-token-epoch.migration.js';
import { migrateShellOneShotRuns } from './shell-oneshot-runs.migration.js';
import { migrateRunLiveness } from './run-liveness.migration.js';
import { migratePushOutbox } from './push-outbox.migration.js';
import { migrateReminders } from './reminders.migration.js';
import { migrateSsoLinkedSessions } from './sso-linked-sessions.migration.js';
import { migratePeerMessages } from './peer-messages.migration.js';
import { migratePeerHolds } from './peer-holds.migration.js';
import { migrateSessionCreation } from './session-creation.migration.js';
import { migrateSessionContentPurge } from './session-purge.migration.js';
import { evaluateHardDeleteReadiness, startSessionPurgeSweepScheduler } from './session-row-deletion.js';
import { migrateApiKeyGenerationDecoupling } from './api-key-generation-decoupling.migration.js';
import { migrateChatMentionIngressColumns, notificationTableIntegrity } from './internal-notifications-chat.migration.js';
import { setInternalSessionChatSchemaBlocked } from './internal-session-chat-flag.js';
import {
    runAdmittedCatchupPart1,
    runAdmittedCatchupPart2,
    runAdmittedIngressReceipt,
} from './admitted-schema-catchup.js';

/** True when a ledger project path still resolves to a real directory. */
const projectPathResolves = (projectPath: string): boolean => {
    try {
        return fs.statSync(fs.realpathSync(projectPath)).isDirectory();
    } catch {
        return false;
    }
};

/**
 * Performs the additive schema catch-up permitted after a forward startup
 * admission. It runs in the root-admitted startup phase, before the connector
 * writer lease is taken (inside initializeConnectorPolicyV2SubstrateOnly) and
 * before the server listens; its bounds are boot time and the SQLite write lock.
 * It deliberately does not call `runMigrations`: that pipeline's rebuilds,
 * backfills and data-dependent trace cannot be pinned by the reviewed startup
 * SQL contract. ADR-242 groups bring the snapshot to the ordinary-path shape and
 * degrade per group instead of refusing to start (admitted-schema-catchup.ts).
 *
 * One reviewed exception (B-1891, ADR-239 §5): migrateAdmittedInternalSessionChat
 * rebuilds session_internal_notifications in a savepoint. It is allowed only
 * because that table is childless (no FK points at it), foreign keys stay ON,
 * no PRAGMA is toggled inside the transaction, its size is bounded by the
 * ADR-238 retention, and the rebuild runs once (it is skipped once `ingress_id`
 * exists), all within the startup phase above. It is not a precedent: any other
 * rebuild on this path needs its own review.
 */
export const initializeAdmittedDatabase = (db: ReturnType<typeof getConnection>, authorityRootPath: string): void => {
    inspectExistingSecurityState(db, process.env);
    // A missing or invalid authority is a fail-closed condition.  Validate it
    // before the additive queue migration so an unauthorised boot has no SQL
    // write effect at all.
    inspectExistingConnectorPolicyV2Substrate(db, authorityRootPath);
    // ADR-242 D6: the update path first, so a node degraded elsewhere still takes a fixing release.
    runAdmittedCatchupPart1(db);
    migrateAdmittedScheduledMessages(db);
    migrateDeviceAccountSessions(db);
    migrateDocumentShares(db);
    // ADR-196 (T-1970): additive, one statement per exec (reviewed startup SQL).
    migrateSessionShares(db);
    // ADR-194 (T-1962): without these tables the SSO state model reads a
    // missing table and locks every linked member out (enforced, unavailable).
    migrateSsoOidc(db);
    // ADR-203 (T-2003): one additive CREATE TABLE; without it the private-skills
    // switch reads a missing table on update-button nodes (fails safe to shared).
    migrateUserHarnessFilesMode(db);
    // ADR-212 (T-2035): login_throttle + users.token_epoch. Without the column
    // every verifier reads a missing field and the logout bump fails.
    migrateAuthTokenEpoch(db);
    // ADR-213 (T-2037): the durable one-shot runId ledger. Without it a restart
    // would let a client's re-sent runId run its command again.
    migrateShellOneShotRuns(db);
    // T-2202: the durable push outbox and per-device event level. Without them
    // every push on update-button nodes fails to enqueue (no notification lost
    // silently: the send path logs a code-only line).
    migratePushOutbox(db);
    // ADR-281 (T-2275): reminders. Without the table every reminder tool and route fails.
    migrateReminders(db);
    // B-213: the run liveness ledger. Without it a reply that outlived a restart
    // reads as idle (the ledger fails open to today's answer).
    migrateRunLiveness(db);
    // ADR-H20 (S6): SSO device sessions, their IdP sids and processed logout
    // jtis. Without them every SSO sign-in fails to bind its session.
    migrateSsoLinkedSessions(db);
    // ADR-219 S1 (T-2072): the cross-session relay rows. Without them every relayed
    // SendMessage on a multi-member node is refused (fail closed).
    migratePeerMessages(db);
    // ADR-219 P2a-min (T-2074): cross-member holds (new table + guarded hold_id column).
    migratePeerHolds(db);
    migrateSessionCreation(db);
    // ADR-241 (B-1880): the absence grace queue and four purge lookup indexes (additive).
    migrateSessionContentPurge(db);
    // ADR-240 D1 (B-1881): the forward snapshot still carries the three API-key
    // generation triggers and this path never runs runMigrations, so drop them
    // here or every key change keeps logging its owner out on these nodes.
    migrateApiKeyGenerationDecoupling(db);
    // ADR-242 group 1a: receipt identity columns precede the mention columns (ordinary column order).
    runAdmittedIngressReceipt(db);
    // ADR-239 (T-2143): the two nullable ingress mention columns (probe + guarded ALTERs).
    migrateChatMentionIngressColumns(db);
    // ADR-242 D6 step 6: ingress delivery, permission, step-up, identities, projects, grants, local models.
    runAdmittedCatchupPart2(db);
    // ADR-238/239 (B-1891): the team-chat tables and the notification rebuild; never throws.
    migrateAdmittedInternalSessionChat(db);
    // ADR-152 A1 §3.2 (T-2083): retire the install-wide sharing policy on
    // update-button nodes too (snapshot + strict audit + key deletion, one
    // BEGIN IMMEDIATE on this connection). Never throws.
    retireProviderSharing(db);
    const result = initializeConnectorPolicyV2SubstrateOnly(db, authorityRootPath);
    if (!result.ready) throw new Error(`existing_security_connector_initialization_failed:${result.reason}`);
    // ADR-241 D8: a read-only manifest scan; an unclassified column turns hard delete off, never boot.
    evaluateHardDeleteReadiness(db);
};

/** The admitted queue migration is intentionally independent of connector fencing/readiness. */
export const migrateAdmittedScheduledMessages = (db: ReturnType<typeof getConnection>): void => {
    migrateScheduledMessages(db);
};

/**
 * B-1891: the ADR-187 tables (ADR-238 notification shape) and the ADR-239 rebuild on
 * the admitted path, which never runs runMigrations. Same step and kill switch as
 * runMigrations, with the integrity check scoped to the rebuilt table. A rebuild
 * failure keeps room mentions (ADR-239 §5); any other failure rolls the step back,
 * leaves the team chat not ready for this process and lets boot continue.
 */
export const migrateAdmittedInternalSessionChat = (
    db: ReturnType<typeof getConnection>, env: NodeJS.ProcessEnv = process.env,
): void => {
    try {
        migrateInternalSessionChat(db, env, { integrity: notificationTableIntegrity(db) });
    } catch (error) {
        setInternalSessionChatSchemaBlocked(true);
        // Code only: a SQLite message can quote schema text or row values.
        const code = (error as { code?: unknown })?.code;
        console.error('INTERNAL_CHAT_ADMITTED_MIGRATION_FAILED: team chat and mentions stay off', {
            error: typeof code === 'string' ? code : error instanceof Error ? error.name : 'unknown',
        });
    }
};

/** ADR-257 S0: times one boot sub-step; the default runs it untimed. */
type InitStep = <T>(name: string, fn: () => T) => T;
const runUntimed: InitStep = (_name, fn) => fn();

/** The ordinary path's schema and migrations, run inside the connector policy fence. */
const bootstrapOrdinarySchema = (db: ReturnType<typeof getConnection>, step: InitStep): void => {
    // This observation precedes INIT_SCHEMA_SQL. An upgrade always has
    // its legacy users table; only a genuinely fresh database can gain
    // ADR-162 eligibility when its installation id is first created.
    const freshInstallation = db.prepare(`SELECT 1 FROM sqlite_master
        WHERE type='table' AND name='users'`).get() === undefined;
    step('apply_schema', () => db.exec(INIT_SCHEMA_SQL));
    console.log('Database schema applied');
    step('run_migrations', () => runMigrations(db));
    step('secondary_migrations', () => runSecondaryMigrations(db, freshInstallation));
};

/** The ordinary path's idempotent migrations after runMigrations, in their reviewed order. */
const runSecondaryMigrations = (db: ReturnType<typeof getConnection>, freshInstallation: boolean): void => {
    migrateDeviceAccountSessions(db);
    migrateDocumentShares(db);
    migrateSessionShares(db);
    // Idempotent; also inside runMigrations. Kept explicit so both boot
    // paths name the T-1962 tables (ADR-194).
    migrateSsoOidc(db);
    // ADR-212 (T-2035): sign-out epoch and login throttle (idempotent).
    migrateAuthTokenEpoch(db);
    // ADR-213 (T-2037): durable one-shot runId ledger (idempotent).
    migrateShellOneShotRuns(db);
    migratePushOutbox(db);
    migrateReminders(db);
    // B-213: run liveness ledger (idempotent).
    migrateRunLiveness(db);
    // ADR-H20 (S6): linked sign-in and sign-out tables (idempotent).
    migrateSsoLinkedSessions(db);
    // ADR-219 S1 (T-2072): cross-session relay rows (idempotent).
    migratePeerMessages(db);
    // ADR-219 P2a-min (T-2074): cross-member holds (idempotent).
    migratePeerHolds(db);
    migrateSessionCreation(db);
    // ADR-241 (B-1880): absence grace queue + purge lookup indexes (idempotent).
    migrateSessionContentPurge(db);
    migrateConnectorAuthSchema(db);
    const existingInstallation = db.prepare(`SELECT installation_id AS installationId
        FROM connector_installations WHERE singleton=1`).get() as { installationId: string } | undefined;
    migrateConnectorPolicyV2Substrate(db);
    const createdInstallation = existingInstallation ? undefined : db.prepare(`SELECT installation_id AS installationId
        FROM connector_installations WHERE singleton=1`).get() as { installationId: string } | undefined;
    migrateConnectorProvisioning(db, { newInstallationId: freshInstallation
        ? createdInstallation?.installationId : undefined });
};

/**
 * Before readiness, ratchet every alias node that predates this release
 * to overlay. Invalid nodes are deny-fenced too: deleting corruption
 * later must never resurrect legacy shared-cwd eligibility.
 */
const ratchetLegacyWorkspaceAliases = (): void => {
    for (const row of sessionWorkspaceModesDb.listLegacySnapshot()) {
        let aliasState: ReturnType<typeof probeSessionWorkspaceAlias>;
        try {
            aliasState = probeSessionWorkspaceAlias({
                projectPath: row.projectPath,
                sessionId: row.sessionId,
            });
        } catch (probeError) {
            // A logical project path that no longer resolves cannot be
            // probed at all: deleted projects, wiped /tmp workspaces and
            // synthetic provider sentinels such as '/__antigravity__' are
            // permanently unresolvable, so failing readiness on them
            // bricks every subsequent boot (B-794). ADR-133 forbids
            // booting with an *unclassified* boundary, not with a fenced
            // one — deny-fence the node instead. Fencing is the strictest
            // outcome available and can never resurrect legacy shared-cwd
            // eligibility, which is the invariant the ADR protects.
            // Any other probe failure stays fail-closed as ADR-133 requires.
            if (projectPathResolves(row.projectPath)) throw probeError;
            sessionWorkspaceModesDb.markOverlay(
                row.sessionId, row.projectPath, row.provider,
            );
            continue;
        }
        // Any node at the deterministic alias path proves this session
        // crossed (or attempted to cross) the overlay boundary. Fence it
        // permanently even when corrupt.
        if (aliasState !== 'absent') {
            sessionWorkspaceModesDb.markOverlay(
                row.sessionId, row.projectPath, row.provider,
            );
        }
    }
};

/**
 * Start the project-reconcile scheduler after migrations complete so the
 * boot pass sees a fully migrated schema (B-38), and the ADR-241 D9 absence
 * grace sweep under the same writer rule.
 */
const startBootSchedulers = (): void => {
    if (process.env.NASSAJ_UPDATE_MODE === 'local-main') return;
    startReconcileScheduler();
    startSessionPurgeSweepScheduler();
};

/**
 * Initialize the database with its schema. `options.step` (ADR-257 S0) times
 * each boot sub-step; it never changes what runs or in which order.
 */
export const initializeDatabase = async ({ step = runUntimed }: { step?: InitStep } = {}) => {
    try {
        const db = getConnection();
        const authorityRootPath = `${getDatabasePath()}.connector-runtime-authority.json`;
        if (requireStartupAdmission()) {
            step('admitted_database', () => initializeAdmittedDatabase(db, authorityRootPath));
            return;
        }
        step('credential_registry_snapshot', () => snapshotBeforeCredentialRegistry(db));
        step('guarded_bootstrap', () => runConnectorPolicyV2GuardedBootstrap(db, authorityRootPath,
            () => bootstrapOrdinarySchema(db, step)));
        // Idempotent; the only place it runs when the fence wrapped runMigrations
        // in a transaction (B-1147).
        step('source_update_deferral', () => migrateSourceUpdateDeferral(db));
        // ADR-152 A1 §3.2: same reason — BEGIN IMMEDIATE cannot run inside the
        // fence, so the retirement migration completes here. Never throws.
        step('retire_provider_sharing', () => retireProviderSharing(db));
        step('workspace_alias_ratchet', ratchetLegacyWorkspaceAliases);
        // Readiness/lifecycle only. The independent installation authority may
        // be created here; provider credentials and activation remain untouched.
        step('connector_substrate', () => initializeConnectorPolicyV2SubstrateOnly(db, authorityRootPath));
        // Universal Conversation Phase 0 is strictly opt-in. With the flag off
        // this returns before acquiring a lock or creating any Foundation table.
        step('universal_conversation', () => initializeUniversalConversationShadowRuntime(db, {
            lockPath: `${getDatabasePath()}.universal-conversations.lock`,
        }));
        // One-shot audit_log retention prune (T-182): drop rows older than the
        // 90-day window. Best-effort — a failure here must not block boot.
        step('prune_audit_log', () => pruneAuditLog(db));
        // One-shot orphan prune (B-149): drop message_authors / starred_sessions
        // rows whose session is long gone so those FK-less tables cannot grow
        // unbounded. Best-effort — a failure here must not block boot.
        step('prune_orphan_session_refs', () => pruneOrphanSessionRefs(db));
        // Duplicate-owner audit (T-1266). Observes, never blocks — see its doc.
        step('audit_participant_ownership', () => auditParticipantOwnership(db));
        // ADR-241 D8: the deletion manifest is checked at boot. An unclassified session
        // column turns hard delete off (503, /health hardDeleteReady=false), never boot.
        step('hard_delete_readiness', () => evaluateHardDeleteReadiness(db));
        step('start_schedulers', startBootSchedulers);
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.log('Database initialization failed', { error: message });
        throw err;
    }
};
