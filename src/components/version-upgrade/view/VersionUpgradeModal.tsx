import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AlertCircle, CheckCircle2, Clock, Loader2 } from "lucide-react";

import { authenticatedFetch } from "../../../utils/api";
import { ReleaseInfo } from "../../../types/sharedTypes";
import { copyTextToClipboard } from "../../../utils/clipboard";
import type { InstallMode } from "../../../hooks/useVersionCheck";
import {
    activationClockOrigin,
    blockedReasonI18nArgs,
    clearStoredUpdateAttempt,
    createIdempotencyKey,
    GIT_CHECKOUT_V2_PHASES,
    inferStrategy,
    isScheduledUpdate,
    isTerminalUpdateState,
    nextPollDelay,
    normalizeUpdateJob,
    parseBlockedStorage,
    phaseListForStrategy,
    mergeAbandonFields,
    readStoredUpdateAttempt,
    RELEASE_LAYOUT_V2_PHASES,
    safeStatusPath,
    storeUpdateAttempt,
    updateJobPercent,
    updateJobRefusalCode,
    type BlockedStorageFigures,
    type StoredUpdateAttempt,
    type ManifestDrift,
    type OpenTerminals,
    type UpdateJobSnapshot,
    type UpdateJobState,
} from "../updateJobClient";
import { useUpdatePreflight } from "../useUpdatePreflight";
import { UpdatePreflightNotice } from "./UpdatePreflightNotice";
import { UpdateTerminalLog } from "./UpdateTerminalLog";
import { UpdateConsentPanel } from "./UpdateConsentPanel";
import { DeferralWaitingPanel } from "./DeferralWaitingPanel";
import { ScheduledWaitPanel } from "./ScheduledWaitPanel";
import { ScheduledUpdateNotice, type ScheduledHolder } from "./ScheduledUpdateNotice";
import { ActivationElapsed } from "./ActivationElapsed";
import { UpdateTotalElapsed } from "./UpdateTotalElapsed";
import { formatElapsed, stageDuration } from "../updateTimings";
import { useTickingNow } from "../useTickingNow";
import { CloseTerminalsAction } from "./CloseTerminalsAction";
import { SourceAttachAction } from "./SourceAttachAction";
import { AbandonUpdateAction } from "./AbandonUpdateAction";
import { PrestageNoticeLine } from "./PrestageNoticeLine";
import { StaleTargetNotice } from "./StaleTargetNotice";
import { replaceRefusal, replaceRequestBody, staleUpdateTarget, type ReplaceBlock } from "../updateJobReplace";
import type { PrestageStatus } from "../prestageStatus";

type Translate = ReturnType<typeof useTranslation>['t'];

/**
 * B-1448: the terminal wait, with the count, whose terminals they are and, for
 * detached Shell tabs, when they close by themselves.
 */
function terminalWaitMessage(terminals: OpenTerminals | null, t: Translate): string {
    const count = terminals?.count ?? 0;
    const users = terminals?.usernames.length ? terminals.usernames.join(', ') : null;
    const main = users
        ? t('versionUpdate.autoActivate.waitingTerminalsUsers', { count, users })
        : t('versionUpdate.autoActivate.waitingTerminals', { count });
    if (!terminals?.detached || terminals.detachedClosesAt === null) return main;
    const time = new Date(terminals.detachedClosesAt).toLocaleTimeString();
    return `${main} ${t('versionUpdate.autoActivate.detachedTerminals', { count: terminals.detached, time })}`;
}

/** What the restart_queued box says when the owner consented at start (T-1751). */
function autoActivationMessage(job: UpdateJobSnapshot, t: Translate): string {
    const status = job.autoActivation;
    if (status?.state === 'waiting_terminals') return terminalWaitMessage(status.openTerminals, t);
    if (status?.state === 'waiting_sessions' && status.code === 'update_lock_contended') {
        return t('versionUpdate.autoActivate.waitingLock');
    }
    if (status?.state === 'waiting_sessions') {
        return t('versionUpdate.autoActivate.waiting', { count: status.liveSessions ?? 0 });
    }
    if (status?.state === 'restarting') return t('versionUpdate.autoActivate.restarting');
    if (status?.state === 'expired') return t('versionUpdate.autoActivate.expired');
    if (status?.state === 'refused' && status.terminal) {
        const cause = status.reason ? `${status.code ?? 'unknown'}: ${status.reason}` : (status.code ?? 'unknown');
        return t('versionUpdate.autoActivate.refusedTerminal', { code: cause });
    }
    if (status?.state === 'refused') return t('versionUpdate.autoActivate.refused', { code: status.code ?? 'unknown' });
    return t('versionUpdate.autoActivate.pending');
}

/**
 * An automatic-activation state that says more than the stage description does.
 * `waiting_row` and `waiting_scheduled` (no due-soon panel) both render the
 * generic pending text, which the stage description already carries.
 */
function hasSpecificWait(status: UpdateJobSnapshot['autoActivation']): boolean {
    return status != null && status.state !== 'waiting_row' && status.state !== 'waiting_scheduled';
}

/**
 * Whether the queued restart still runs by itself. An expired consent or a
 * terminal refusal needs the owner again, so the step must not say "automatic".
 */
function activatesAutomatically(job: UpdateJobSnapshot): boolean {
    const status = job.autoActivation;
    return Boolean(job.autoActivate) && status?.state !== 'expired'
        && !(status?.state === 'refused' && status.terminal);
}

/** ADR-252 S6: what a scheduled restart_queued job waits for, for the notice wording. */
function scheduledHolder(job: UpdateJobSnapshot): ScheduledHolder {
    const state = job.autoActivation?.state;
    if (state === 'waiting_terminals') return 'terminals';
    if (state === 'waiting_scheduled') return 'scheduledMessages';
    return 'sessions';
}

interface VersionUpgradeModalProps {
    isOpen: boolean;
    onClose: () => void;
    releaseInfo: ReleaseInfo | null;
    /** The RUNNING version (runtimeVersion, falling back to source) — ADR-156 M1. */
    currentVersion: string;
    /**
     * The working tree's version. Shown on its own row only when it differs
     * from the running one: staged but not activated, or a degraded reopen
     * that left the source at the target (ADR-156 ب.5).
     */
    sourceVersion?: string | null;
    latestVersion: string | null;
    installMode: InstallMode;
    /**
     * B-1055 (ADR-156 WI-5): a build is already staged or promoted on this node
     * and only its governed activation is still owed. Rendered as an explicit
     * third state so the modal never reads as "nothing to do" in the one window
     * where the owner must act.
     */
    updatePrepared?: boolean;
    /** ADR-207: owner-only background prestage of the offered release; absent for others. */
    prestage?: PrestageStatus | null;
}

interface LocalUpdateStatus {
    oid: string;
    available: boolean;
    activationReady: boolean;
    blockedReasonCode?: string;
    policy?: { mode: 'disabled' | 'dev-full-auto'; revision: number; available: boolean };
    serverLoadedOid?: string | null;
    pendingOid?: string | null;
    waitReasonCode?: string | null;
    update: { sequence: number; revision: number; oid: string; phase: string; targetDigest: string | null; consentExpiresAt?: number | null; authorityKind?: 'manual' | 'policy' | null; outcome: string | null } | null;
}

interface UpdateCapability {
    loading: boolean;
    ready: boolean;
    reason?: string;
    /** Present only alongside reason === 'insufficient_disk' (T-1553, م1). */
    blockedStorage?: BlockedStorageFigures | null;
    /** /health `sourceAttachOffered` / `restartPending` (ADR-216 §3.4). */
    sourceAttachOffered?: boolean;
    restartPending?: boolean;
}

/** Render a blocked-reason code, interpolating disk figures when available. */
function blockedReasonText(
    t: Translate,
    reason: string | undefined,
    blockedStorage: BlockedStorageFigures | null | undefined,
    defaultValue: string,
): string {
    const { key, params } = blockedReasonI18nArgs(reason, blockedStorage);
    return t(key, { ...params, defaultValue });
}

/** Terminal state translation key — kept for terminal states per spec. */
const terminalStatusKey = (state: UpdateJobState): string | null => {
    if (state === 'activated') return 'versionUpdate.jobStatus.verified';
    if (state === 'rollback_pending' || state === 'rolled_back') return 'versionUpdate.jobStatus.rollback';
    if (state === 'manual_recovery_required') return 'versionUpdate.jobStatus.manual';
    if (state === 'failed') return 'versionUpdate.jobStatus.failed';
    if (state === 'superseded') return 'versionUpdate.jobStatus.superseded';
    // T-1730: cancelled is terminal but not a failure — neutral message, no red panel.
    if (state === 'cancelled') return 'versionUpdate.deferral.cancelledMessage';
    return null;
};

const FAILURE_STATES = new Set<UpdateJobState>([
    'failed', 'rolled_back', 'rollback_pending', 'manual_recovery_required', 'superseded',
    // Note: 'cancelled' is intentionally NOT here — it is terminal but not a failure.
]);

/** Resolve which strategy's phase list to show, falling back to git-checkout-v2. */
function resolvePhases(job: UpdateJobSnapshot): ReadonlyArray<UpdateJobState> {
    const strategy = inferStrategy(job.state, job.strategy);
    return phaseListForStrategy(strategy);
}

/**
 * Resolve which phase index is "failed". Uses `failedPhase` from server if present,
 * otherwise the job state when it is itself a listed phase; -1 when unknown.
 */
function resolveFailedPhaseIndex(
    job: UpdateJobSnapshot,
    phases: ReadonlyArray<UpdateJobState>,
): number {
    if (!FAILURE_STATES.has(job.state)) return -1;
    const fp = job.failedPhase;
    if (fp) {
        const idx = phases.indexOf(fp as UpdateJobState);
        if (idx !== -1) return idx;
    }
    // Fall back to the last known active state visible in the phase list.
    const stateIdx = phases.indexOf(job.state);
    if (stateIdx !== -1) return stateIdx;
    // B-1381: an unknown failing phase marks no phase. Guessing one (formerly the
    // phase before "Done", i.e. "Verifying runtime") mislabels staging failures.
    return -1;
}

// ─── Phase Stepper ────────────────────────────────────────────────────────────

interface PhaseStepperProps {
    job: UpdateJobSnapshot;
    /** Extracted from job.statusUrl, for the scheduled-wait "update now" call. */
    jobId: string | null;
    /** Called after the owner skips this job's scheduled-message hold (T-1912). */
    onScheduledOverridden: () => void;
    /** ADR-252 S6: T0 of the running activation; null while none runs. */
    activationOriginMs: number | null;
    /** Server-minus-browser clock offset (ms) for the live timers. */
    clockOffsetMs: number;
    /** ADR-253: the stale-target notice carries the owner's choice; hide the plain reconfirm prompt. */
    suppressOwnerPrompt?: boolean;
}

function PhaseStepper({ job, jobId, onScheduledOverridden, activationOriginMs, clockOffsetMs, suppressOwnerPrompt = false }: PhaseStepperProps) {
    const { t } = useTranslation('common');
    const phases = resolvePhases(job);
    const strategy = inferStrategy(job.state, job.strategy);
    const isFailed = FAILURE_STATES.has(job.state);
    const isSuccess = job.state === 'activated';

    const currentIdx = isFailed || isSuccess
        ? phases.length  // all phases "passed" visually on success; failed handled separately
        : phases.indexOf(job.state);
    const failedIdx = resolveFailedPhaseIndex(job, phases);

    // For activated: show all completed. For active states: up to currentIdx - 1 are completed.
    const completedCount = isSuccess ? phases.length : (currentIdx === -1 ? 0 : currentIdx);

    const percent = updateJobPercent(job.state, strategy ?? undefined);
    const phaseNumber = currentIdx === -1 ? (isSuccess ? phases.length : phases.length) : currentIdx + 1;
    const displayPhaseNumber = isSuccess ? phases.length : (isFailed ? Math.max(0, failedIdx + 1) : phaseNumber);
    const total = phases.length;
    // ADR-252 S6: a scheduled wait is not a slow update — no bar, no percentage.
    const scheduled = isScheduledUpdate(job);
    // Stage timers tick only while the job runs; finished timers come from server times alone.
    const terminal = isTerminalUpdateState(job.state);
    const now = useTickingNow(!terminal, clockOffsetMs);

    return (
        <div className="space-y-3">
            {scheduled && (
                <ScheduledUpdateNotice
                    holder={scheduledHolder(job)}
                    sessionCount={job.autoActivation?.state === 'waiting_sessions' ? job.autoActivation.liveSessions : null}
                />
            )}

            {/* Progress summary line */}
            {percent !== null && !scheduled && (
                <div className="flex items-center justify-between text-xs text-muted-foreground">
                    <span>
                        {t('versionUpdate.stepperProgress', {
                            current: displayPhaseNumber,
                            total,
                            percent,
                        })}
                    </span>
                    <span dir="ltr" className="tabular-nums font-medium">
                        {percent}%
                    </span>
                </div>
            )}

            {activationOriginMs !== null && <ActivationElapsed originMs={activationOriginMs} offsetMs={clockOffsetMs} />}

            {/* Thin progress bar */}
            {!isSuccess && !isFailed && !scheduled && (
                <div
                    role="progressbar"
                    aria-label={percent !== null
                        ? t('versionUpdate.ariaLabels.updateProgress', { percent })
                        : t('versionUpdate.ariaLabels.updateInProgress')}
                    {...(percent !== null
                        ? { 'aria-valuenow': percent, 'aria-valuemin': 0, 'aria-valuemax': 100 }
                        : { 'aria-busy': 'true' })}
                    className="relative h-1 w-full overflow-hidden rounded-full bg-blue-100 motion-reduce:hidden dark:bg-blue-900/40"
                >
                    {percent !== null && job.state !== 'restart_queued' ? (
                        /* Determinate fill — logical start so it fills correctly in RTL */
                        <div
                            aria-hidden="true"
                            className="absolute top-0 bottom-0 h-full rounded-full bg-blue-500 transition-[width] duration-500 ease-out dark:bg-blue-400"
                            style={{ insetInlineStart: 0, width: `${percent}%` }}
                        />
                    ) : (
                        /* Indeterminate / paused bar for restart_queued.
                           design-ok: `left-0` is physical on purpose — the
                           `indeterminate-bar` keyframes translate on the
                           physical X axis, and RTL is handled by reversing the
                           animation direction, not by moving the anchor. */
                        <div
                            aria-hidden="true"
                            className="absolute left-0 top-0 bottom-0 h-full w-1/3 rounded-full bg-amber-400 animate-indeterminate-bar rtl:[animation-direction:reverse] motion-reduce:hidden dark:bg-amber-500"
                        />
                    )}
                </div>
            )}

            {/* Phase list */}
            <ol
                aria-label={t('versionUpdate.stepperAriaLabel')}
                className="space-y-1"
            >
                {phases.map((phase, idx) => {
                    const isCompleted = isSuccess || (isFailed ? idx < failedIdx : idx < completedCount);
                    const isCurrent = !isFailed && !isSuccess && idx === currentIdx;
                    const isFailedPhase = isFailed && idx === failedIdx;
                    const isFuture = !isCompleted && !isCurrent && !isFailedPhase;
                    const isRestartQueued = isCurrent && phase === 'restart_queued';
                    const phaseKey = phase === 'restart_queued' && activatesAutomatically(job) ? 'restart_queued_auto' : phase;
                    const duration = isFuture ? null : stageDuration(job, phase, now, terminal);

                    return (
                        <li
                            key={phase}
                            aria-current={isCurrent ? 'step' : undefined}
                            className={`flex items-start gap-2 rounded-md px-2 py-1.5 text-sm transition-colors ${
                                isCurrent
                                    ? 'bg-blue-50 dark:bg-blue-950/30'
                                    : isFailedPhase
                                    ? 'bg-red-50 dark:bg-red-950/20'
                                    : ''
                            }`}
                        >
                            {/* Phase icon */}
                            <span className="mt-0.5 shrink-0">
                                {isCompleted && (
                                    <CheckCircle2
                                        aria-hidden="true"
                                        className="h-4 w-4 text-green-600 dark:text-green-400"
                                    />
                                )}
                                {isRestartQueued && (
                                    <Clock
                                        aria-hidden="true"
                                        className="h-4 w-4 text-amber-500 dark:text-amber-400"
                                    />
                                )}
                                {isCurrent && !isRestartQueued && (
                                    <Loader2
                                        aria-hidden="true"
                                        className="h-4 w-4 animate-spin text-blue-600 motion-reduce:animate-none dark:text-blue-400"
                                    />
                                )}
                                {isFailedPhase && (
                                    <AlertCircle
                                        aria-hidden="true"
                                        className="h-4 w-4 text-red-600 dark:text-red-400"
                                    />
                                )}
                                {isFuture && (
                                    <span
                                        aria-hidden="true"
                                        className="flex h-4 w-4 items-center justify-center"
                                    >
                                        <span className="h-1.5 w-1.5 rounded-full bg-muted-foreground/30" />
                                    </span>
                                )}
                            </span>

                            {/* Phase name + description */}
                            <div className="min-w-0 flex-1">
                                <span
                                    className={`font-medium leading-tight ${
                                        isFuture
                                            ? 'text-muted-foreground/50'
                                            : isFailedPhase
                                            ? 'text-red-700 dark:text-red-300'
                                            : isCurrent
                                            ? 'text-foreground'
                                            : 'text-muted-foreground'
                                    }`}
                                >
                                    {t(`versionUpdate.phases.${phaseKey}.name`)}
                                </span>
                                {/* ADR-207: the click adopted a background-prepared build. */}
                                {phase === 'staging' && job.prestaged && (
                                    <span className="ms-2 inline-flex items-center rounded-full bg-green-100 px-1.5 py-0.5 text-[11px] font-medium leading-none text-green-800 dark:bg-green-900/30 dark:text-green-200">
                                        {t('versionUpdate.prestage.jobPrestaged')}
                                    </span>
                                )}
                                {phase === 'staging' && !job.prestaged && job.prestageRejectedReason && (
                                    <span className="ms-2 text-[11px] text-muted-foreground">
                                        {t('versionUpdate.prestage.jobRebuilt')}
                                    </span>
                                )}
                                {isCurrent && (
                                    <p className="mt-0.5 text-xs leading-snug text-muted-foreground">
                                        {t(`versionUpdate.phases.${phaseKey}.description`)}
                                    </p>
                                )}
                                {isFailedPhase && (
                                    <p className="mt-0.5 text-xs leading-snug text-red-600/80 dark:text-red-400/80">
                                        {t(`versionUpdate.phases.${phaseKey}.description`)}
                                    </p>
                                )}
                            </div>

                            {/* Stage duration from server times; the running stage ticks (role=timer: never re-announced). */}
                            {duration && (
                                <span
                                    data-step-duration
                                    role={duration.live ? 'timer' : undefined}
                                    aria-label={t('versionUpdate.stepDuration', { time: formatElapsed(duration.ms) })}
                                    className={`shrink-0 pt-px text-xs tabular-nums leading-tight ${
                                        duration.live ? 'font-medium text-foreground' : 'text-muted-foreground'
                                    }`}
                                >
                                    {formatElapsed(duration.ms)}
                                </span>
                            )}
                        </li>
                    );
                })}
            </ol>

            {/* Owner action text for restart_queued */}
            {job.state === 'restart_queued' && job.autoActivation?.state === 'waiting_scheduled'
                && job.autoActivation.scheduledDueSoon ? (
                <ScheduledWaitPanel
                    dueSoon={job.autoActivation.scheduledDueSoon}
                    jobId={jobId}
                    overridden={job.autoActivation.scheduledOverride}
                    onOverridden={onScheduledOverridden}
                />
            ) : job.state === 'restart_queued' && (job.autoActivate
                && job.autoActivation?.state !== 'expired' && job.autoActivation?.state !== 'refused' ? (
                <>
                    {/* B-1448: the terminal wait and its owner-only "close N terminals and
                        update" decide together which reading is current. */}
                    {job.autoActivation?.state === 'waiting_terminals' ? (
                        <CloseTerminalsAction
                            jobId={jobId}
                            openTerminals={job.autoActivation.openTerminals}
                            waitMessage={autoActivationMessage(job, t)}
                        />
                    ) : hasSpecificWait(job.autoActivation) && !scheduled && (
                        /* The plain "will activate automatically" case is already the
                           stage description above; only a specific wait adds news. */
                        <div
                            role="status"
                            className="rounded-md border border-blue-200 bg-blue-50 px-3 py-2 text-xs text-blue-900 dark:border-blue-800/50 dark:bg-blue-950/30 dark:text-blue-200"
                        >
                            {autoActivationMessage(job, t)}
                        </div>
                    )}
                </>
            ) : !suppressOwnerPrompt && (
                <div
                    role="status"
                    className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-700/50 dark:bg-amber-950/30 dark:text-amber-200"
                >
                    {job.autoActivate ? autoActivationMessage(job, t) : t('versionUpdate.ownerActionRequired')}
                </div>
            ))}
        </div>
    );
}

// ─── Error Panel ──────────────────────────────────────────────────────────────

interface ErrorPanelProps {
    job: UpdateJobSnapshot;
}

function ErrorPanel({ job }: ErrorPanelProps) {
    const { t } = useTranslation('common');
    const code = job.errorCode || 'unknown';
    const titleKey = `versionUpdate.errorCodes.${code}.title`;
    const hintKey = `versionUpdate.errorCodes.${code}.hint`;

    // Fall back to generic "unknown" if the code key doesn't exist.
    const title = t(titleKey, { defaultValue: t('versionUpdate.errorCodes.unknown.title') });
    // B-1448: an unmapped code is still named, never hidden behind "unexpected".
    // {code} goes to BOTH lookups: with no errorCode the key IS unknown.hint (M1).
    const hint = t(hintKey, { code, defaultValue: t('versionUpdate.errorCodes.unknown.hint', { code }) });

    return (
        <div
            role="alert"
            className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs dark:border-red-900/40 dark:bg-red-900/20"
        >
            <p className="font-semibold text-red-800 dark:text-red-200">{title}</p>
            <p className="mt-1 text-red-700 dark:text-red-300">{hint}</p>
            {job.message && (
                <p className="mt-1 text-red-600/70 dark:text-red-400/70">
                    <bdi>{job.message}</bdi>
                </p>
            )}
            {job.manifestDrift && <ManifestDriftList drift={job.manifestDrift} />}
        </div>
    );
}

/**
 * The drifted file names, inside the panel that already reports the failure.
 *
 * They arrive as a structured field and not inside `message` on purpose: the
 * server sanitizes that message and folds every `a/b/c` to `c`, which turned
 * `uqud-x/lifetrip/logo.svg` into a filename the operator could not find
 * (T-1804). Paths are dist-relative and rendered as plain text — `<bdi>` keeps
 * a Latin path readable inside the Arabic panel.
 */
function ManifestDriftList({ drift }: { drift: ManifestDrift }) {
    const { t } = useTranslation('common');
    const groups = (['unexpected', 'missing', 'changed'] as const)
        .map((key) => ({ key, group: drift[key] }))
        .filter(({ group }) => group.total > 0);
    if (groups.length === 0) return null;
    return (
        <div className="mt-2 space-y-1 text-red-700 dark:text-red-300">
            {groups.map(({ key, group }) => (
                <div key={key}>
                    <p className="font-medium">{t(`versionUpdate.manifestDrift.${key}`, { count: group.total })}</p>
                    <ul className="mt-0.5 list-disc ps-4 marker:text-red-400">
                        {group.sample.map((file) => (
                            <li key={file} className="break-all font-mono text-[11px]"><bdi>{file}</bdi></li>
                        ))}
                    </ul>
                    {group.total > group.sample.length && (
                        <p className="ps-4 text-red-600/70 dark:text-red-400/70">
                            {t('versionUpdate.manifestDrift.more', { count: group.total - group.sample.length })}
                        </p>
                    )}
                </div>
            ))}
            <p className="text-red-600/80 dark:text-red-400/80">
                {t(drift.recoveryCommandAvailable
                    ? 'versionUpdate.manifestDrift.recoveryAvailable'
                    : 'versionUpdate.manifestDrift.recoveryUnavailable')}
            </p>
        </div>
    );
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

async function responseJson(response: Response): Promise<Record<string, unknown>> {
    return response.json().catch(() => ({})) as Promise<Record<string, unknown>>;
}

// ─── Modal ───────────────────────────────────────────────────────────────────

export function VersionUpgradeModal({
    isOpen,
    onClose,
    releaseInfo,
    currentVersion,
    sourceVersion = null,
    latestVersion,
    updatePrepared = false,
    installMode,
    prestage = null,
}: VersionUpgradeModalProps) {
    const { t } = useTranslation('common');
    const upgradeCommand = installMode === 'npm' ? t('versionUpdate.npmUpgradeCommand') : null;
    const [job, setJob] = useState<UpdateJobSnapshot | null>(null);
    // ADR-252 S6: where the activation clock starts (T0), kept across the restart.
    const [activationOriginMs, setActivationOriginMs] = useState<number | null>(null);
    // Server-minus-browser clock offset from the last poll that carried one: every
    // live timer counts on the server clock, the same clock as its timestamps.
    const clockOffsetRef = useRef(0);
    const [clockOffsetMs, setClockOffsetMs] = useState(0);
    useEffect(() => {
        if (typeof job?.clockOffsetMs === 'number') clockOffsetRef.current = job.clockOffsetMs;
        const offset = clockOffsetRef.current;
        setClockOffsetMs(offset);
        setActivationOriginMs(previous => activationClockOrigin(previous, job, Date.now() + offset));
    }, [job]);
    // Always-current mirror of `job` for async callbacks (preflight, polling)
    // that must see a job discovered mid-await, not the one from their own
    // stale render closure (owner-reported race, 2026-09).
    const jobRef = useRef<UpdateJobSnapshot | null>(null);
    useEffect(() => { jobRef.current = job; }, [job]);
    const [updateError, setUpdateError] = useState('');
    const [reused, setReused] = useState(false);
    const [capability, setCapability] = useState<UpdateCapability>({ loading: true, ready: false });
    /**
     * Phase 1 (T-1730): When true the consent panel is rendered in place of the
     * "Update Now" button. Set to false on cancel or after the POST is submitted.
     */
    const [showConsent, setShowConsent] = useState(false);
    const [hostMode, setHostMode] = useState<'release' | 'local-main'>('release');
    // ADR-253: replacing a stale pending job with the latest release. Each entry
    // names the job (statusUrl) it belongs to, so it never leaks to another job.
    const [replaceBusy, setReplaceBusy] = useState(false);
    const [replaceBlock, setReplaceBlock] = useState<ReplaceBlock | null>(null);
    const [replaceNote, setReplaceNote] = useState<{ statusUrl: string; message: string } | null>(null);
    const [newerLatest, setNewerLatest] = useState<{ statusUrl: string; version: string } | null>(null);
    const [staleDismissed, setStaleDismissed] = useState<string | null>(null);
    const [localStatus, setLocalStatus] = useState<LocalUpdateStatus | null>(null);
    const [localBusy, setLocalBusy] = useState(false);
    const [localDisconnected, setLocalDisconnected] = useState(false);
    const localConsentRef = useRef<string | null>(null);
    const policyAttemptRef = useRef<{ mode: string; revision: number; key: string } | null>(null);
    const localAttemptRef = useRef<{ oid: string; key: string } | null>(null);

    const refreshLocalStatus = useCallback(async () => {
        const response = await authenticatedFetch('/api/system/update/local');
        if (!response.ok) throw new Error('local_status_unavailable');
        const data = await response.json();
        if (data.mode !== 'local-main' || !/^[a-f0-9]{40}$/.test(data.oid)) throw new Error('local_status_invalid');
        if (['cancelled', 'failed', 'superseded', 'activated'].includes(data.update?.phase)) localAttemptRef.current = null;
        setLocalStatus(data);
        setLocalDisconnected(false);
    }, []);

    useEffect(() => {
        if (!isOpen || hostMode !== 'local-main') return;
        let stopped = false;
        let timer: ReturnType<typeof setTimeout>;
        const poll = async () => {
            try { await refreshLocalStatus(); } catch { if (!stopped) setLocalDisconnected(true); }
            if (!stopped) timer = setTimeout(poll, 5_000);
        };
        void poll();
        return () => { stopped = true; clearTimeout(timer); };
    }, [hostMode, isOpen, refreshLocalStatus]);

    const submitLocalUpdate = useCallback(async (action: 'prepare' | 'confirm' | 'cancel') => {
        if (!localStatus || localBusy) return;
        const update = localStatus.update;
        if (action !== 'prepare' && !update) return;
        if (action === 'confirm' && localConsentRef.current !== JSON.stringify([update!.sequence, update!.revision, update!.targetDigest])) {
            setShowConsent(false); setUpdateError(t('versionUpdate.local.failed')); return;
        }
        if (!localAttemptRef.current || localAttemptRef.current.oid !== localStatus.oid) {
            localAttemptRef.current = { oid: localStatus.oid, key: createIdempotencyKey() };
        }
        setLocalBusy(true);
        setUpdateError('');
        try {
            const response = await authenticatedFetch(`/api/system/update/local/${action === 'prepare' ? 'prepare' : `${update!.sequence}/${action}`}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Idempotency-Key': localAttemptRef.current.key },
                body: JSON.stringify(action === 'prepare' ? { expectedOid: localStatus.oid }
                    : { expectedRevision: update!.revision, targetDigest: update!.targetDigest }),
            });
            if (!response.ok) {
                const data = await responseJson(response);
                setUpdateError(t(`versionUpdate.local.errors.${data.code}`, { defaultValue: t('versionUpdate.local.failed') }));
            } else {
                setShowConsent(false);
                if (action === 'cancel') localAttemptRef.current = null;
            }
            await refreshLocalStatus();
        } catch { setLocalDisconnected(true); }
        finally { setLocalBusy(false); }
    }, [localBusy, localStatus, refreshLocalStatus, t]);
    const changeDevelopmentPolicy = useCallback(async () => {
        const policy = localStatus?.policy;
        if (!policy || localBusy || localDisconnected) return;
        const mode = policy.mode === 'dev-full-auto' ? 'disabled' : 'dev-full-auto';
        if (policyAttemptRef.current?.mode !== mode || policyAttemptRef.current.revision !== policy.revision) {
            policyAttemptRef.current = { mode, revision: policy.revision, key: createIdempotencyKey() };
        }
        setLocalBusy(true); setUpdateError('');
        try {
            const response = await authenticatedFetch('/api/system/update/local/policy', {
                method: 'PUT', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': policyAttemptRef.current.key },
                body: JSON.stringify({ mode, expectedRevision: policy.revision }),
            });
            if (!response.ok) {
                const data = await responseJson(response);
                setUpdateError(t(`versionUpdate.local.errors.${data.code}`, { defaultValue: t('versionUpdate.local.failed') }));
            } else policyAttemptRef.current = null;
            await refreshLocalStatus();
        } catch { setLocalDisconnected(true); }
        finally { setLocalBusy(false); }
    }, [localBusy, localDisconnected, localStatus, refreshLocalStatus, t]);
    const pollTimerRef = useRef<number | null>(null);
    const abortRef = useRef<AbortController | null>(null);
    const lifecycleRef = useRef(0);
    const submissionRef = useRef(0);

    const stopPolling = useCallback(() => {
        if (pollTimerRef.current !== null) window.clearTimeout(pollTimerRef.current);
        pollTimerRef.current = null;
        abortRef.current?.abort();
        abortRef.current = null;
    }, []);

    const pollJob = useCallback((attempt: StoredUpdateAttempt, pollNumber = 0) => {
        const statusPath = safeStatusPath(attempt.statusUrl);
        if (!statusPath) {
            clearStoredUpdateAttempt();
            setUpdateError(t('versionUpdate.errors.invalidStatusUrl'));
            return;
        }

        const schedule = (nextPoll: number, requestedDelay?: unknown) => {
            // ADR-252 S6 (M1): ~1 s while the job moves, the backoff otherwise.
            pollTimerRef.current = window.setTimeout(() => pollJob(attempt, nextPoll), nextPollDelay(nextPoll, requestedDelay));
        };

        const controller = new AbortController();
        abortRef.current = controller;
        void authenticatedFetch(statusPath, { signal: controller.signal })
            .then(async response => {
                const data = await responseJson(response);
                if (controller.signal.aborted) return;
                if (response.status === 401 || response.status === 403) {
                    setUpdateError(t('versionUpdate.errors.authorization'));
                    return;
                }
                if (response.status === 404) {
                    clearStoredUpdateAttempt();
                    setJob(null);
                    return;
                }
                if (!response.ok) {
                    schedule(pollNumber + 1, data.retryAfterMs);
                    return;
                }
                const snapshot = normalizeUpdateJob(data, statusPath);
                setJob(prev => mergeAbandonFields(prev, snapshot));
                setUpdateError('');
                if (isTerminalUpdateState(snapshot.state)) {
                    if (snapshot.state !== 'manual_recovery_required') clearStoredUpdateAttempt();
                    return;
                }
                schedule(pollNumber + 1, data.retryAfterMs);
            })
            .catch(error => {
                if (controller.signal.aborted) return;
                if (error instanceof DOMException && error.name === 'AbortError') return;
                schedule(pollNumber + 1);
            });
    }, [t]);

    useEffect(() => {
        if (!isOpen || installMode !== 'git') return;
        let cancelled = false;
        lifecycleRef.current += 1;
        const submission = submissionRef.current;
        setCapability({ loading: true, ready: false });
        void fetch('/health', { cache: 'no-store' })
            .then(response => responseJson(response))
            .then(data => {
                if (cancelled) return;
                setHostMode(data.updateMode === 'local-main' ? 'local-main' : 'release');
                const systemUpdate = data.systemUpdate && typeof data.systemUpdate === 'object'
                    ? data.systemUpdate as Record<string, unknown>
                    : data;
                const protocol = systemUpdate.updaterProtocol;
                const ready = systemUpdate.updateReady === true && protocol === 'async-v2';
                const reason = typeof systemUpdate.blockedReasonCode === 'string'
                    ? systemUpdate.blockedReasonCode
                    : ready ? undefined : 'protocol_unavailable';
                setCapability({
                    loading: false,
                    ready,
                    reason,
                    sourceAttachOffered: systemUpdate.sourceAttachOffered === true,
                    restartPending: systemUpdate.restartPending === true,
                });
                // /health is unauthenticated and never carries byte counts; fetch
                // them at owner-only authorization only when they would actually
                // be shown, fresh on every open (T-1553, م2 — single source).
                if (reason === 'insufficient_disk') {
                    void authenticatedFetch('/api/system/update/storage')
                        .then(async storageResponse => {
                            if (cancelled || !storageResponse.ok) return;
                            const storageData = await responseJson(storageResponse);
                            const blockedStorage = parseBlockedStorage(storageData.blockedStorage);
                            if (blockedStorage) setCapability(prev => ({ ...prev, blockedStorage }));
                        })
                        .catch(() => { /* treat as no figures; plain blocked-reason text stays */ });
                }
            })
            .catch(() => {
                if (!cancelled) setCapability({ loading: false, ready: false, reason: 'capability_unavailable' });
            });

        const stored = readStoredUpdateAttempt();
        if (stored?.statusUrl) {
            setJob({ state: 'accepted', statusUrl: stored.statusUrl, targetVersion: stored.targetVersion });
            pollJob(stored);
        }
        const discovery = new AbortController();
        void authenticatedFetch('/api/system/update/jobs/active', { signal: discovery.signal })
            .then(async response => {
                const data = await responseJson(response);
                if (cancelled || submissionRef.current !== submission) return;
                if (response.status === 401 || response.status === 403) {
                    stopPolling();
                    setUpdateError(t('versionUpdate.errors.authorization'));
                    return;
                }
                if (!response.ok || !data.job || typeof data.job !== 'object') return;
                const active = data.job as Record<string, unknown>;
                const statusUrl = safeStatusPath(active.statusUrl);
                const snapshot = normalizeUpdateJob(active, statusUrl ?? undefined);
                if (!statusUrl || typeof active.jobId !== 'string'
                    || typeof active.targetVersion !== 'string' || isTerminalUpdateState(snapshot.state)) return;
                const attempt: StoredUpdateAttempt = {
                    idempotencyKey: createIdempotencyKey(), jobId: active.jobId, statusUrl,
                    targetVersion: active.targetVersion, createdAt: Date.now(),
                };
                stopPolling();
                storeUpdateAttempt(attempt);
                setJob(prev => mergeAbandonFields(prev, snapshot));
                setReused(true);
                pollJob(attempt);
            })
            .catch(() => { /* Older servers may not support discovery; keep the stored snapshot. */ });
        return () => {
            cancelled = true;
            lifecycleRef.current += 1;
            discovery.abort();
            stopPolling();
        };
    }, [installMode, isOpen, pollJob, stopPolling, t]);

    // ADR-156 أ.5 (H4): diagnose once per opening, as soon as the updater is
    // ready and no job is being resumed, so a blocker is on screen — and Start
    // is disabled — before the owner reaches for it.
    const { state: preflight, run: runPreflight, reset: resetPreflight } = useUpdatePreflight();
    const autoPreflightRef = useRef(false);
    useEffect(() => {
        if (!isOpen) {
            autoPreflightRef.current = false;
            resetPreflight();
            return;
        }
        if (hostMode === 'local-main' || installMode !== 'git' || !capability.ready || job || autoPreflightRef.current) return;
        autoPreflightRef.current = true;
        void runPreflight();
    }, [capability.ready, hostMode, installMode, isOpen, job, resetPreflight, runPreflight]);

    // ── Shared: submit a job POST and handle the common response codes ────────

    /**
     * Track the job a POST accepted (202, or 409 naming the running job): store
     * it, show it and poll it from its own start. Throws `invalid_status_url`.
     */
    const adoptAcceptedJob = useCallback((
        data: Record<string, unknown>,
        attempt: StoredUpdateAttempt,
        status: number,
    ) => {
        const acceptedAttempt = {
            ...attempt,
            targetVersion: typeof data.targetVersion === 'string' ? data.targetVersion : attempt.targetVersion,
            jobId: typeof data.jobId === 'string' ? data.jobId : undefined,
            statusUrl: safeStatusPath(data.statusUrl) || undefined,
        };
        if (!acceptedAttempt.statusUrl) throw new Error('invalid_status_url');
        storeUpdateAttempt(acceptedAttempt);
        setReused(data.reused === true || status === 409);
        const snapshot = normalizeUpdateJob(data, acceptedAttempt.statusUrl);
        setJob({ ...snapshot, targetVersion: snapshot.targetVersion ?? acceptedAttempt.targetVersion });
        stopPolling();
        pollJob(acceptedAttempt, 0);
    }, [pollJob, stopPolling]);

    const submitJobPost = useCallback(async (
        body: Record<string, unknown>,
        attempt: StoredUpdateAttempt,
    ) => {
        const lifecycle = lifecycleRef.current;
        submissionRef.current += 1;
        try {
            const response = await authenticatedFetch('/api/system/update/jobs', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Idempotency-Key': attempt.idempotencyKey },
                body: JSON.stringify(body),
            });
            const data = await responseJson(response);
            if (lifecycleRef.current !== lifecycle) return;
            const statusPath = safeStatusPath(data.statusUrl);

            if (response.status === 202 || (response.status === 409
                && ['update_job_active', 'update_in_progress'].includes(String(data.code)) && statusPath)) {
                adoptAcceptedJob(data, attempt, response.status);
                return;
            }

            if (response.status === 401 || response.status === 403) {
                clearStoredUpdateAttempt();
                setUpdateError(t('versionUpdate.errors.authorization'));
            } else if (response.status === 429) {
                clearStoredUpdateAttempt();
                setUpdateError(t('versionUpdate.errors.rateLimited'));
            } else if (response.status === 409 && data.code === 'idempotency_payload_mismatch') {
                clearStoredUpdateAttempt();
                setUpdateError(t('versionUpdate.errors.idempotencyMismatch'));
            } else if (response.status === 409 && data.code === 'update_consent_mismatch') {
                // Phase 1 (T-1730): server rejected because consent.version ≠ expectedVersion.
                clearStoredUpdateAttempt();
                setUpdateError(t('versionUpdate.errors.consentMismatch'));
            } else {
                // General blocker (dirty tree, wrong branch, capability lost, etc.) —
                // this attempt never became a real job; nothing left to complete (T2).
                clearStoredUpdateAttempt();
                setUpdateError(blockedReasonText(
                    t,
                    updateJobRefusalCode(data),
                    capability.blockedStorage,
                    typeof data.error === 'string' ? data.error : t('versionUpdate.errors.failed'),
                ));
            }
            setJob(null);
        } catch (error) {
            if (lifecycleRef.current !== lifecycle) return;
            setUpdateError(error instanceof Error && error.message === 'invalid_status_url'
                ? t('versionUpdate.errors.invalidStatusUrl')
                : t('versionUpdate.errors.connection'));
            setJob(null);
        }
    }, [adoptAcceptedJob, capability.blockedStorage, t]);

    // ── Phase 1 (T-1730): "Update Now" → shows consent panel ─────────────────

    const handleUpdateNow = useCallback(async () => {
        // A job may have been discovered (resumed from storage, or found active
        // on another session) while this click was in flight; never open the
        // consent card over a job that is already running (owner defect 2026-09).
        if (jobRef.current && !isTerminalUpdateState(jobRef.current.state)) { setShowConsent(false); return; }
        if (!latestVersion) {
            setUpdateError(t('versionUpdate.errors.releaseUnavailable'));
            return;
        }
        if (!capability.ready) {
            setUpdateError(blockedReasonText(
                t, capability.reason, capability.blockedStorage, t('versionUpdate.errors.capabilityBlocked'),
            ));
            return;
        }
        // Pre-flight before showing the consent panel: sessions or dirty tree
        // must be surfaced NOW, not after the owner reads the consent text.
        setUpdateError('');
        const verdict = await runPreflight();
        if (verdict.status !== 'clear') return;
        // Re-check: the preflight await may have let a discovered job land.
        if (jobRef.current && !isTerminalUpdateState(jobRef.current.state)) { setShowConsent(false); return; }

        setShowConsent(true);
    }, [capability, latestVersion, runPreflight, t]);

    /** Start a distinct attempt after a terminal failure instead of reconfirming the dead job. */
    const handleRetryUpdate = useCallback(async () => {
        setJob(null);
        setReused(false);
        setShowConsent(false);
        await handleUpdateNow();
    }, [handleUpdateNow]);

    /**
     * Called when the owner confirms in the consent panel.
     * `activateWhenIdle: true` is ONLY emitted from here (T-1730 Phase 1).
     * `consent.version` matches what was displayed in the consent panel.
     */
    const handleConsentConfirm = useCallback(async () => {
        if (!latestVersion) return;
        setShowConsent(false);
        stopPolling();
        setReused(false);
        setJob({ state: 'accepted', targetVersion: latestVersion });
        const attempt: StoredUpdateAttempt = {
            idempotencyKey: createIdempotencyKey(),
            targetVersion: latestVersion,
            createdAt: Date.now(),
        };
        storeUpdateAttempt(attempt);
        await submitJobPost(
            {
                expectedVersion: latestVersion,
                activateWhenIdle: true,
                deferUntilIdle: true,
                // T-1730 Phase 1: consent must include the exact version shown in the panel.
                consent: { version: latestVersion },
            },
            attempt,
        );
    }, [latestVersion, stopPolling, submitJobPost]);

    // ── Phase 2 (T-1730 §3.3): "Prepare update" → deferUntilIdle ────────────

    /** Preparation during active sessions uses the same explicit activation consent. */
    const handlePrepareUpdate = useCallback(async () => {
        if (!latestVersion || !capability.ready) return;
        setUpdateError('');
        setShowConsent(true);
    }, [capability.ready, latestVersion]);

    /** Renew only the sealed target shown by the job, without creating another update. */
    const confirmPreparedRelease = useCallback(async () => {
        if (!job?.activationTargetDigest || !job.statusUrl || job.state !== 'restart_queued') { setShowConsent(false); return; }
        if (!showConsent) { setShowConsent(true); return; }
        try {
            const response = await authenticatedFetch(`${job.statusUrl}/confirm`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ expectedVersion: job.targetVersion, targetDigest: job.activationTargetDigest }),
            });
            if (!response.ok) { setUpdateError(t('versionUpdate.local.failed')); return; }
            setShowConsent(false);
            setUpdateError('');
            // ADR-253: the owner chose to continue this version; stop offering the newer one.
            setStaleDismissed(job.statusUrl);
        } catch { setUpdateError(t('versionUpdate.errors.connection')); }
    }, [job, showConsent, t]);

    /**
     * ADR-253: replace the stale pending job with `latest` in one request. The
     * click is the owner's consent for `latest`. A refusal leaves the old job
     * (and its stored attempt) untouched and is shown in the notice.
     */
    const replaceStaleJob = useCallback(async (latest: string) => {
        const current = jobRef.current;
        const statusUrl = current?.statusUrl;
        const oldJobId = statusUrl ? statusUrl.split('/').pop()?.split('?')[0] : undefined;
        if (!statusUrl || !oldJobId || replaceBusy) return;
        const lifecycle = lifecycleRef.current;
        submissionRef.current += 1;
        setReplaceBusy(true);
        setReplaceNote(null);
        setUpdateError('');
        const attempt: StoredUpdateAttempt = { idempotencyKey: createIdempotencyKey(), targetVersion: latest, createdAt: Date.now() };
        try {
            const response = await authenticatedFetch('/api/system/update/jobs', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Idempotency-Key': attempt.idempotencyKey },
                body: JSON.stringify(replaceRequestBody(oldJobId, latest)),
            });
            const data = await responseJson(response);
            if (lifecycleRef.current !== lifecycle) return;
            if (response.status === 202) {
                setReused(false);
                adoptAcceptedJob(data, attempt, response.status);
                return;
            }
            const refusal = replaceRefusal(response.status, data);
            if (refusal.blockReason) setReplaceBlock({ statusUrl, latestVersion: latest, reason: refusal.blockReason });
            if (refusal.newerLatest) setNewerLatest({ statusUrl, version: refusal.newerLatest });
            if (refusal.messageKey) {
                setReplaceNote({ statusUrl, message: t(refusal.messageKey, { pending: current?.targetVersion ?? '', latest }) });
            }
        } catch (error) {
            if (lifecycleRef.current !== lifecycle) return;
            setReplaceNote({ statusUrl, message: error instanceof Error && error.message === 'invalid_status_url'
                ? t('versionUpdate.errors.invalidStatusUrl') : t('versionUpdate.errors.connection') });
        } finally {
            if (lifecycleRef.current === lifecycle) setReplaceBusy(false);
        }
    }, [adoptAcceptedJob, replaceBusy, t]);

    // ── Reset consent when the modal is closed ────────────────────────────────

    // Keep showConsent in sync: close the panel if the modal is hidden.
    // (The preflight reset in the existing useEffect already handles modal-close side effects.)
    useEffect(() => {
        if (!isOpen) setShowConsent(false);
    }, [isOpen]);

    const jobActive = Boolean(job && !isTerminalUpdateState(job.state));
    // T-1730: special active state — polling continues, but PhaseStepper is replaced
    // by DeferralWaitingPanel. 'cancelled' is terminal so jobActive would be false.
    const awaitingReleaseConfirmation = job?.state === 'restart_queued' && Boolean(job.activationTargetDigest)
        && (!job.autoActivate || ['expired', 'refused'].includes(job.autoActivation?.state ?? ''));
    // ADR-253: a running job for an older version while a newer release is out.
    const staleTarget = job && job.statusUrl !== staleDismissed
        ? staleUpdateTarget(job, [latestVersion, newerLatest && newerLatest.statusUrl === job.statusUrl ? newerLatest.version : null], replaceBlock)
        : null;
    const showStaleNotice = staleTarget !== null && !showConsent;
    /** "Continue <old>": renew consent through the existing panel, or just keep the running job. */
    const continueStaleJob = () => {
        if (awaitingReleaseConfirmation) void confirmPreparedRelease();
        else setStaleDismissed(job?.statusUrl ?? null);
    };

    // Effect-level safety net (qa-critic round 1, T1): the render guard alone
    // only hides the card for the render it fires on. Explicitly clear
    // `showConsent` whenever a job is running and this is not the legitimate
    // re-confirm case, so a later render never finds it still true.
    useEffect(() => {
        if (jobActive && !awaitingReleaseConfirmation) setShowConsent(false);
    }, [awaitingReleaseConfirmation, jobActive]);

    if (!isOpen) return null;

    if (hostMode === 'local-main') {
        const update = localStatus?.update;
        const phase = update?.phase ?? 'idle';
        const buildWait = localStatus?.waitReasonCode?.startsWith('local_update_build_') ? localStatus.waitReasonCode : null;
        const canPrepare = !update || ['cancelled', 'failed', 'superseded', 'activated'].includes(phase);
        const canConfirm = update?.authorityKind !== 'policy' && (phase === 'prepared' || (phase === 'awaiting_sessions' && (update?.consentExpiresAt ?? Infinity) <= Date.now()));
        const canCancel = ['preparing', 'prepared', 'awaiting_sessions'].includes(phase);
        return (
            <div className="fixed inset-0 z-50 flex items-center justify-center">
                <button className="fixed inset-0 bg-black/50 backdrop-blur-sm" onClick={onClose} aria-label={t('versionUpdate.ariaLabels.closeModal')} />
                <div role="dialog" aria-modal="true" aria-labelledby="local-update-title" className="relative mx-4 max-h-[90vh] w-full max-w-2xl space-y-4 overflow-y-auto rounded-lg border border-border bg-card p-6 shadow-xl">
                    <h2 id="local-update-title" className="text-lg font-semibold text-foreground">{t('versionUpdate.title')}</h2>
                    <p className="text-sm text-muted-foreground">{t('versionUpdate.local.description')}</p>
                    <div className="flex items-center justify-between rounded-lg bg-muted p-3"><span>{t('versionUpdate.currentVersion')}</span><span dir="ltr" className="font-mono">{currentVersion}</span></div>
                    <div className="rounded-lg border border-border p-3 text-sm">{t('versionUpdate.local.target')} <bdi className="font-mono">{(update?.oid ?? localStatus?.oid)?.slice(0, 12) ?? '—'}</bdi></div>
                    {localStatus?.serverLoadedOid && <div className="rounded-lg border border-border p-3 text-sm">{t('versionUpdate.local.loaded')} <bdi className="font-mono">{localStatus.serverLoadedOid.slice(0, 12)}</bdi></div>}
                    {localStatus?.pendingOid && <p className="text-sm text-muted-foreground">{t('versionUpdate.local.pending')} <bdi className="font-mono">{localStatus.pendingOid.slice(0, 12)}</bdi></p>}
                    {localStatus?.policy && <div className="space-y-2 rounded-lg border border-border p-3 text-sm">
                        <p>{t(localStatus.policy.mode === 'dev-full-auto' ? 'versionUpdate.local.policyEnabled' : 'versionUpdate.local.policyDisabled')}</p>
                        <p className="text-muted-foreground">{t('versionUpdate.local.policyDescription')}</p>
                        <button data-keep-fill disabled={localBusy || localDisconnected || (localStatus.policy.mode === 'disabled' && !localStatus.policy.available)}
                            onClick={() => void changeDevelopmentPolicy()} className="rounded-md bg-primary px-4 py-2 text-primary-foreground disabled:opacity-50">
                            {t(localStatus.policy.mode === 'dev-full-auto' ? 'versionUpdate.local.disablePolicy' : 'versionUpdate.local.enablePolicy')}
                        </button>
                    </div>}
                    <p role="status" aria-live="polite" className="text-sm">{localDisconnected ? t('versionUpdate.local.reconnecting') : buildWait
                        ? t(`versionUpdate.local.waitReasons.${buildWait}`, { defaultValue: t('versionUpdate.local.buildWaiting') })
                        : t(`versionUpdate.local.phases.${phase}`, { defaultValue: t('versionUpdate.local.inProgress') })}</p>
                    {updateError && <p role="alert" className="text-sm text-destructive">{updateError}</p>}
                    {canConfirm && !localStatus?.activationReady && <p role="status" className="text-sm text-muted-foreground">{t('versionUpdate.local.activationUnavailable')}</p>}
                    {showConsent && canConfirm && <p className="rounded-lg border border-border bg-muted p-3 text-sm">{t('versionUpdate.local.consent')}</p>}
                    <div className="flex flex-wrap gap-2">
                        <button onClick={onClose} className="rounded-md bg-muted px-4 py-2 text-sm">{t('versionUpdate.buttons.close')}</button>
                        {canCancel && <button disabled={localBusy || localDisconnected} onClick={() => void submitLocalUpdate('cancel')} className="rounded-md bg-muted px-4 py-2 text-sm disabled:opacity-50">{t('versionUpdate.local.cancel')}</button>}
                        {canPrepare && localStatus?.available && <button data-keep-fill disabled={localBusy || localDisconnected} onClick={() => void submitLocalUpdate('prepare')} className="rounded-md bg-primary px-4 py-2 text-sm text-primary-foreground disabled:opacity-50">{t('versionUpdate.buttons.updateNow')}</button>}
                        {canConfirm && <button data-keep-fill disabled={localBusy || localDisconnected || !localStatus?.activationReady} onClick={() => { if (showConsent) void submitLocalUpdate('confirm'); else { localConsentRef.current = JSON.stringify([update!.sequence, update!.revision, update!.targetDigest]); setShowConsent(true); } }} className="rounded-md bg-primary px-4 py-2 text-sm text-primary-foreground disabled:opacity-50">{t(showConsent ? 'versionUpdate.local.confirm' : 'versionUpdate.local.activate')}</button>}
                        {phase === 'activated' && <button data-keep-fill onClick={() => window.location.reload()} className="rounded-md bg-primary px-4 py-2 text-sm text-primary-foreground">{t('versionUpdate.buttons.reload')}</button>}
                    </div>
                </div>
            </div>
        );
    }

    const isFailed = Boolean(job && FAILURE_STATES.has(job.state));
    const termKey = job ? terminalStatusKey(job.state) : null;

    const isDeferralWaiting = job?.state === 'awaiting_sessions';
    const progressHeadingKey = isScheduledUpdate(job) ? 'versionUpdate.updateStatus' : 'versionUpdate.updateProgress';

    // Extract job ID from statusUrl for the cancel endpoint.
    const jobIdFromUrl = (url: string | undefined): string | null => {
        if (!url) return null;
        const parts = url.split('/');
        return parts[parts.length - 1]?.split('?')[0] || null;
    };

    // `idle` stays startable: the click itself runs the pre-flight first.
    const preflightChecking = preflight.status === 'checking';
    const startDisabled = capability.loading || !capability.ready
        || (preflight.status !== 'idle' && preflight.status !== 'clear');
    const startLabel = (label: string) => preflightChecking ? t('versionUpdate.preflight.checkingButton') : label;

    // Phase 2: show "Prepare Update" button when preflight is blocked by active_sessions.
    const isBlockedBySessions = preflight.status === 'blocked'
        && preflight.blocker.code === 'active_sessions';

    return (
        <div className="fixed inset-0 z-50 flex items-center justify-center">
            <button className="fixed inset-0 bg-black/50 backdrop-blur-sm" onClick={onClose} aria-label={t('versionUpdate.ariaLabels.closeModal')} />
            <div role="dialog" aria-modal="true" aria-labelledby="version-update-title" className="relative mx-4 max-h-[90vh] w-full max-w-2xl space-y-4 overflow-y-auto rounded-lg border border-border bg-card p-6 shadow-xl">

                {/* Header */}
                <div className="flex items-center justify-between">
                    <div className="flex items-center gap-3">
                        <div aria-hidden="true" className="flex h-10 w-10 items-center justify-center rounded-lg bg-blue-100 dark:bg-blue-900/30">
                            <svg className="h-5 w-5 text-blue-600 dark:text-blue-400" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M7 16a4 4 0 01-.88-7.903A5 5 0 1115.9 6L16 6a5 5 0 011 9.9M9 19l3 3m0 0l3-3m-3 3V10" /></svg>
                        </div>
                        <div><h2 id="version-update-title" className="text-lg font-semibold text-foreground">{t('versionUpdate.title')}</h2><p className="text-sm text-muted-foreground">{releaseInfo?.title || t('versionUpdate.newVersionReady')}</p></div>
                    </div>
                    <button onClick={onClose} aria-label={t('versionUpdate.ariaLabels.closeModal')} className="rounded-md p-2 text-muted-foreground hover:bg-accent hover:text-foreground"><svg aria-hidden="true" className="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" /></svg></button>
                </div>

                {/* Prepared-but-not-activated banner */}
                {updatePrepared && (
                    <div
                        role="status"
                        className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-200"
                    >
                        {t('versionUpdate.preparedAwaitingActivation')}
                    </div>
                )}

                {/* Version rows */}
                <div className="space-y-3">
                    <div className="flex items-center justify-between rounded-lg bg-muted p-3"><span className="text-sm font-medium text-foreground">{t('versionUpdate.currentVersion')}</span><span dir="ltr" className="font-mono text-sm text-foreground tabular-nums">{currentVersion}</span></div>
                    {sourceVersion && sourceVersion !== currentVersion && (
                        <div className="flex items-center justify-between rounded-lg border border-dashed border-border px-3 py-2">
                            <span className="text-xs text-muted-foreground">{t('versionUpdate.sourceVersionLabel')}</span>
                            <span dir="ltr" className="font-mono text-xs text-muted-foreground tabular-nums">{sourceVersion}</span>
                        </div>
                    )}
                    <div className="flex items-center justify-between rounded-lg border border-blue-200 bg-blue-50 p-3 dark:border-blue-700 dark:bg-blue-900/20"><span className="text-sm font-medium text-blue-700 dark:text-blue-300">{t('versionUpdate.latestVersion')}</span>{latestVersion
                        ? <span dir="ltr" className="font-mono text-sm text-blue-900 tabular-nums dark:text-blue-100">{latestVersion}</span>
                        : <span className="text-sm text-blue-900 dark:text-blue-100">{t('versionUpdate.latestVersionUnavailable')}</span>}</div>
                    {installMode === 'git' && !job && <PrestageNoticeLine prestage={prestage} latestVersion={latestVersion} />}
                </div>

                {/* Changelog — hidden when consent panel is open to avoid visual noise */}
                {!showConsent && releaseInfo?.body && (
                    <div className="space-y-3">
                        <div className="flex items-center justify-between">
                            <h3 className="text-sm font-medium text-foreground">{t('versionUpdate.whatsNew')}</h3>
                        </div>
                        <div className="max-h-64 overflow-y-auto rounded-lg border border-border bg-muted p-4">
                            <div className="prose prose-sm max-w-none whitespace-pre-wrap text-sm text-foreground dark:prose-invert">{cleanChangelog(releaseInfo.body)}</div>
                        </div>
                    </div>
                )}

                {/* Capability blocker — shown only when the updater cannot run */}
                {installMode === 'git' && !capability.loading && !capability.ready && (
                    <div className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-200">
                        {blockedReasonText(t, capability.reason, capability.blockedStorage, t('versionUpdate.errors.capabilityBlocked'))}
                    </div>
                )}

                {/* ADR-216 §3.4: owner-only repair of a detached release checkout */}
                {installMode === 'git' && !capability.loading && !job && (
                    <SourceAttachAction
                        offered={capability.sourceAttachOffered === true}
                        restartPending={capability.restartPending === true}
                    />
                )}

                {/* Pre-flight notice — hide when consent or deferral panel is active */}
                {installMode === 'git' && capability.ready && !jobActive && !showConsent && (
                    <UpdatePreflightNotice state={preflight} onRecheck={() => void runPreflight()} />
                )}

                {/* ── Phase 1 (T-1730): Consent panel ─────────────────────────────── */}
                {/* Hidden while a job is running, except the legitimate re-confirm case
                    (auto-activation expired/refused) where the owner must act (a). */}
                {showConsent && (job?.targetVersion || latestVersion) && (!jobActive || awaitingReleaseConfirmation) && (
                    <UpdateConsentPanel
                        targetVersion={job?.state === 'restart_queued' ? job.targetVersion! : latestVersion!}
                        releaseInfo={releaseInfo}
                        onConfirm={() => void (job ? confirmPreparedRelease() : handleConsentConfirm())}
                        onCancel={() => setShowConsent(false)}
                    />
                )}

                {/* ── Update progress — phase stepper + deferral + terminal summary ─ */}
                {(job || updateError) && (
                    <div className="space-y-2" aria-live="polite" aria-atomic="true">
                        <h3 className="text-sm font-medium text-foreground">{t(progressHeadingKey)}</h3>
                        {job?.targetVersion && (
                            <p className="text-xs text-muted-foreground">
                                {t('versionUpdate.consent.targetVersionLabel')} <span dir="ltr" className="font-mono">{job.targetVersion}</span>
                            </p>
                        )}
                        {job && jobActive && <UpdateTotalElapsed job={job} offsetMs={clockOffsetMs} className="text-muted-foreground" />}

                        {showStaleNotice && (
                            <StaleTargetNotice
                                stale={staleTarget}
                                busy={replaceBusy}
                                message={replaceNote && replaceNote.statusUrl === job?.statusUrl ? replaceNote.message : null}
                                onReplace={() => void replaceStaleJob(staleTarget.latestVersion)}
                                onContinue={continueStaleJob}
                            />
                        )}

                        {/* Phase 2 (T-1730): Deferral waiting panel */}
                        {isDeferralWaiting && job?.deferral && (
                            <DeferralWaitingPanel
                                deferral={job.deferral}
                                jobId={jobIdFromUrl(job.statusUrl)}
                                onCancelled={() => {
                                    stopPolling();
                                    setJob(prev => prev ? { ...prev, state: 'cancelled' } : null);
                                    clearStoredUpdateAttempt();
                                }}
                            />
                        )}

                        {/* Phase stepper — skip for awaiting_sessions (handled above) */}
                        {job && (jobActive || isFailed) && !isDeferralWaiting && (
                            <div className="rounded-md border border-border bg-card p-3">
                                <PhaseStepper
                                    job={job}
                                    jobId={jobIdFromUrl(job.statusUrl)}
                                    activationOriginMs={activationOriginMs}
                                    clockOffsetMs={clockOffsetMs}
                                    suppressOwnerPrompt={showStaleNotice && awaitingReleaseConfirmation}
                                    onScheduledOverridden={() => {
                                        setJob(prev => prev && prev.autoActivation
                                            ? { ...prev, autoActivation: { ...prev.autoActivation, scheduledOverride: true } }
                                            : prev);
                                    }}
                                />
                                {/* Subtle status line attached to the card, not a loose footnote */}
                                {reused && !showStaleNotice && (
                                    <p className="mt-3 border-t border-border pt-2 text-xs text-muted-foreground">
                                        {t('versionUpdate.reusedAttempt')}
                                    </p>
                                )}
                            </div>
                        )}

                        {/* Error details for failed states */}
                        {job && isFailed && <ErrorPanel job={job} />}

                        {/* One secondary-actions row: terminal output (T-1768) + owner-only cancel */}
                        {job?.statusUrl && (
                            <UpdateTerminalLog
                                statusUrl={job.statusUrl}
                                live={jobActive}
                                actions={(
                                    <AbandonUpdateAction
                                        job={job}
                                        jobId={jobIdFromUrl(job.statusUrl)}
                                        onAbandoned={(payload) => {
                                            const snapshot = normalizeUpdateJob(payload, job.statusUrl);
                                            if (isTerminalUpdateState(snapshot.state)) {
                                                stopPolling();
                                                clearStoredUpdateAttempt();
                                            }
                                            setJob(snapshot);
                                            setUpdateError('');
                                        }}
                                    />
                                )}
                            />
                        )}

                        {/* Terminal summary */}
                        {job && termKey && (
                            <div data-update-summary className={`overflow-hidden rounded-md border ${
                                job.state === 'activated'
                                    ? 'border-green-200 bg-green-50 dark:border-green-800/50 dark:bg-green-950/30'
                                    // T-1730: cancelled is neutral, not red
                                    : job.state === 'cancelled'
                                    ? 'border-border bg-muted dark:border-border dark:bg-muted/50'
                                    : 'border-blue-200 bg-blue-50 dark:border-blue-900/50 dark:bg-blue-950/30'
                            }`}>
                                <div className={`flex items-center gap-2 px-3 py-3 text-sm ${
                                    job.state === 'activated'
                                        ? 'text-green-800 dark:text-green-200'
                                        : job.state === 'cancelled'
                                        ? 'text-muted-foreground'
                                        : 'text-blue-800 dark:text-blue-200'
                                }`}>
                                    {job.state === 'activated' && (
                                        <CheckCircle2 aria-hidden="true" className="h-4 w-4 shrink-0 text-green-600 dark:text-green-400" />
                                    )}
                                    {(job.state === 'rolled_back' || job.state === 'rollback_pending' || job.state === 'manual_recovery_required') && (
                                        <AlertCircle aria-hidden="true" className="h-4 w-4 shrink-0 text-red-600 dark:text-red-400" />
                                    )}
                                    <div className="min-w-0 flex-1 space-y-0.5">
                                        <p>{t(termKey, { version: job.targetVersion || latestVersion })}</p>
                                        <UpdateTotalElapsed job={job} offsetMs={clockOffsetMs} className="opacity-80" />
                                    </div>
                                </div>
                            </div>
                        )}

                        {updateError && <div role="alert" className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900/40 dark:bg-red-900/20 dark:text-red-200">{updateError}</div>}
                    </div>
                )}

                {/* Manual upgrade instructions (npm mode) */}
                {!jobActive && !job && upgradeCommand && <div className="space-y-3"><h3 className="text-sm font-medium text-foreground">{t('versionUpdate.manualUpgrade')}</h3><div className="rounded-lg border bg-muted p-3"><code className="font-mono text-sm text-foreground">{upgradeCommand}</code></div><p className="text-xs text-muted-foreground">{t('versionUpdate.manualUpgradeHint')}</p></div>}

                {/* Footer action buttons — hidden when the consent panel is open */}
                {!showConsent && (
                    <div className="flex flex-wrap gap-2 pt-2">
                        <button onClick={onClose} className="flex-1 rounded-md bg-muted px-4 py-2 text-sm font-medium text-foreground transition-colors hover:bg-accent">
                            {job ? t('versionUpdate.buttons.close') : t('versionUpdate.buttons.later')}
                        </button>

                        {/* Copy npm command */}
                        {!jobActive && upgradeCommand && (
                            <button onClick={() => copyTextToClipboard(upgradeCommand)} className="flex-1 rounded-md bg-muted px-4 py-2 text-sm font-medium text-foreground transition-colors hover:bg-accent">
                                {t('versionUpdate.buttons.copyCommand')}
                            </button>
                        )}

                        {awaitingReleaseConfirmation && !showStaleNotice && <button data-keep-fill onClick={() => void confirmPreparedRelease()} className="rounded-md bg-primary px-4 py-2 text-sm text-primary-foreground">{t('versionUpdate.local.activate')}</button>}

                        {/* Reload after successful activation */}
                        {!jobActive && job?.state === 'activated' && (
                            <button data-keep-fill onClick={() => window.location.reload()} className="flex-1 rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700">
                                {t('versionUpdate.buttons.reload')}
                            </button>
                        )}

                        {/* Retry after non-activated terminal state (but not cancelled — start fresh) */}
                        {job && !jobActive && job.state !== 'activated' && job.state !== 'manual_recovery_required' && job.state !== 'cancelled' && (
                            <button data-keep-fill
                                onClick={() => void handleRetryUpdate()}
                                disabled={startDisabled}
                                aria-busy={preflightChecking || undefined}
                                className="flex flex-1 items-center justify-center rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-blue-400"
                            >
                                {startLabel(t('versionUpdate.buttons.retry'))}
                            </button>
                        )}

                        {/* Phase 2 (T-1730): "Prepare update" when sessions block — primary action */}
                        {!job && !upgradeCommand && isBlockedBySessions && capability.ready && (
                            <button data-keep-fill
                                onClick={() => void handlePrepareUpdate()}
                                className="flex flex-1 items-center justify-center rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700"
                            >
                                {t('versionUpdate.buttons.prepareUpdate')}
                            </button>
                        )}

                        {/* Phase 1 (T-1730): "Update Now" → opens consent panel */}
                        {!job && !upgradeCommand && !isBlockedBySessions && (
                            <button data-keep-fill
                                onClick={() => void handleUpdateNow()}
                                disabled={startDisabled}
                                aria-busy={preflightChecking || undefined}
                                className="flex flex-1 items-center justify-center rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-blue-400"
                            >
                                {startLabel(t('versionUpdate.buttons.updateNow'))}
                            </button>
                        )}
                    </div>
                )}
            </div>
        </div>
    );
}

const cleanChangelog = (body: string) => body
    .replace(/\b[0-9a-f]{40}\b/gi, '')
    .replace(/(?:^|\s|-)([0-9a-f]{7,10})\b/gi, '')
    .replace(/\*\*Full Changelog\*\*:.*$/gim, '')
    .replace(/https?:\/\/github\.com\/[^/]+\/[^/]+\/compare\/[^\s)]+/gi, '')
    .replace(/\n\s*\n\s*\n/g, '\n\n')
    .trim();
