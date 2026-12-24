import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { authenticatedFetch } from "../../../utils/api";
import { ReleaseInfo } from "../../../types/sharedTypes";
import { SOURCE_REPO_URL } from "../../../constants/sourceRepo";
import type { InstallMode } from "../../../hooks/useVersionCheck";
import {
    automaticReturnI18nArgs,
    blockedReasonI18nArgs,
    clearStoredUpdateAttempt,
    createIdempotencyKey,
    isScheduledUpdate,
    isTerminalUpdateState,
    nextPollDelay,
    normalizeUpdateJob,
    parseBlockedStorage,
    mergeAbandonFields,
    normalizeAutomaticReturn,
    readStoredUpdateAttempt,
    safeStatusPath,
    storeUpdateAttempt,
    updateJobRefusalCode,
    type AutomaticReturn,
    type BlockedStorageFigures,
    type StoredUpdateAttempt,
    type UpdateJobSnapshot,
} from "../updateJobClient";
import { failedBeforeActivation, resolveUpdateSteps, updateHeadingKey } from "../updateSteps";
import { useUpdatePreflight } from "../useUpdatePreflight";
import { replaceRefusal, replaceRequestBody, staleUpdateTarget, type ReplaceBlock } from "../updateJobReplace";
import type { PrestageStatus } from "../prestageStatus";

import { UpdatePreflightNotice } from "./UpdatePreflightNotice";
import { SourceAttachAction } from "./SourceAttachAction";
import { PrestageNoticeLine } from "./PrestageNoticeLine";
import { ReleaseNotesSummary } from "./ReleaseNotesSummary";
import { StaleTargetNotice } from "./StaleTargetNotice";
import { UpdateFooter } from "./UpdateFooter";
import { UpdateJobFooter } from "./UpdateJobFooter";
import { UpdateHeader } from "./UpdateHeader";
import { UpdateJobView } from "./UpdateJobView";
import { UpdateNotice } from "./UpdateNotice";
import { DETAIL_TEXT, PRIMARY_BUTTON, QUIET_BUTTON } from "./updateStyles";

/** README section that documents install and the release-only update path (B-1996). */
const INSTALL_GUIDE_URL = `${SOURCE_REPO_URL}#install-and-update`;

type Translate = ReturnType<typeof useTranslation>['t'];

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
    // B-1996: updates ship only as releases; a copy without the release runtime cannot update here.
    const noUpdatePath = installMode === 'npm';
    const [job, setJob] = useState<UpdateJobSnapshot | null>(null);
    // Server-minus-browser clock offset from the last poll that carried one: every
    // live timer counts on the server clock, the same clock as its timestamps.
    const clockOffsetRef = useRef(0);
    const [clockOffsetMs, setClockOffsetMs] = useState(0);
    useEffect(() => {
        if (typeof job?.clockOffsetMs === 'number') clockOffsetRef.current = job.clockOffsetMs;
        setClockOffsetMs(clockOffsetRef.current);
    }, [job]);
    // Always-current mirror of `job` for async callbacks (preflight, polling)
    // that must see a job discovered mid-await, not the one from their own
    // stale render closure (owner-reported race, 2026-09).
    const jobRef = useRef<UpdateJobSnapshot | null>(null);
    useEffect(() => { jobRef.current = job; }, [job]);
    const [updateError, setUpdateError] = useState('');
    // ADR-283: the server's last automatic return, kept on the start frame until the next update begins.
    const [lastReturn, setLastReturn] = useState<AutomaticReturn | undefined>();
    const [reused, setReused] = useState(false);
    const [capability, setCapability] = useState<UpdateCapability>({ loading: true, ready: false });
    /** Local-main mode only: the second click of its two-step activation is armed. */
    const [showConsent, setShowConsent] = useState(false);
    // The version the node ran when the update began: the header's "from", kept
    // while the running version flips to the target after activation.
    const [fromVersion, setFromVersion] = useState(currentVersion);
    useEffect(() => {
        if (!job?.targetVersion || currentVersion !== job.targetVersion) setFromVersion(currentVersion);
    }, [currentVersion, job?.targetVersion]);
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
                if (response.ok) setLastReturn(normalizeAutomaticReturn(data.automaticReturn));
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
        setLastReturn(undefined);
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

    // ── Start: the click on "Update now" is the consent (T-1730, T-2216) ─────

    /**
     * Send the consented update request. The dialog states the terms beside
     * the button (restart by itself once the node is idle, no session stopped),
     * so the click is the consent: this is the ONLY place that emits
     * `activateWhenIdle`, and `consent.version` is the version shown.
     */
    const startConsentedUpdate = useCallback(async () => {
        if (!latestVersion) return;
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
                consent: { version: latestVersion },
            },
            attempt,
        );
    }, [latestVersion, stopPolling, submitJobPost]);

    const handleUpdateNow = useCallback(async () => {
        // A job may have been discovered (resumed from storage, or found active
        // on another session) while this click was in flight; never start a
        // second update over a job that is already running (owner defect 2026-09).
        if (jobRef.current && !isTerminalUpdateState(jobRef.current.state)) return;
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
        // Pre-flight before the request: sessions or a dirty tree must be
        // surfaced NOW, not after a job was created.
        setUpdateError('');
        const verdict = await runPreflight();
        if (verdict.status !== 'clear') return;
        // Re-check: the preflight await may have let a discovered job land.
        if (jobRef.current && !isTerminalUpdateState(jobRef.current.state)) return;
        await startConsentedUpdate();
    }, [capability, latestVersion, runPreflight, startConsentedUpdate, t]);

    /**
     * Leave a terminal failure for the start frame, with a fresh diagnosis on
     * screen. The next click on "Update now" starts a distinct attempt (B-1218)
     * and is its consent; the dead job is never reconfirmed.
     */
    const handleRetryUpdate = useCallback(() => {
        // The return may have happened with the dialog open; keep saying it on the start frame.
        setLastReturn(previous => jobRef.current?.automaticReturn ?? previous);
        setJob(null);
        setReused(false);
        setUpdateError('');
        void runPreflight();
    }, [runPreflight]);

    // ── Phase 2 (T-1730 §3.3): "Prepare update" → deferUntilIdle ────────────

    /** Preparation during active sessions carries the same activation consent. */
    const handlePrepareUpdate = useCallback(async () => {
        if (!latestVersion || !capability.ready) return;
        setUpdateError('');
        await startConsentedUpdate();
    }, [capability.ready, latestVersion, startConsentedUpdate]);

    /** Renew only the sealed target shown by the job, without creating another update. */
    const confirmPreparedRelease = useCallback(async () => {
        if (!job?.activationTargetDigest || !job.statusUrl || job.state !== 'restart_queued') return;
        try {
            const response = await authenticatedFetch(`${job.statusUrl}/confirm`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ expectedVersion: job.targetVersion, targetDigest: job.activationTargetDigest }),
            });
            if (!response.ok) { setUpdateError(t('versionUpdate.local.failed')); return; }
            setUpdateError('');
            // ADR-253: the owner chose to continue this version; stop offering the newer one.
            setStaleDismissed(job.statusUrl);
        } catch { setUpdateError(t('versionUpdate.errors.connection')); }
    }, [job, t]);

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

    // Disarm local-main's two-step activation when the modal is hidden.
    useEffect(() => {
        if (!isOpen) setShowConsent(false);
    }, [isOpen]);

    const jobActive = Boolean(job && !isTerminalUpdateState(job.state));
    // The prepared update needs the owner again: no consent yet, or it expired or was refused.
    const awaitingReleaseConfirmation = job?.state === 'restart_queued' && Boolean(job.activationTargetDigest)
        && (!job.autoActivate || ['expired', 'refused'].includes(job.autoActivation?.state ?? ''));
    // ADR-253: a running job for an older version while a newer release is out.
    const staleTarget = job && job.statusUrl !== staleDismissed
        ? staleUpdateTarget(job, [latestVersion, newerLatest && newerLatest.statusUrl === job.statusUrl ? newerLatest.version : null], replaceBlock)
        : null;
    const showStaleNotice = staleTarget !== null;
    /** "Continue <old>": the click renews consent for that version, or just keeps the running job. */
    const continueStaleJob = () => {
        if (awaitingReleaseConfirmation) void confirmPreparedRelease();
        else setStaleDismissed(job?.statusUrl ?? null);
    };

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

    const returned = !job && lastReturn ? automaticReturnI18nArgs(lastReturn) : null;

    // `idle` stays startable: the click itself runs the pre-flight first.
    const preflightChecking = preflight.status === 'checking';
    const startDisabled = capability.loading || !capability.ready
        || (preflight.status !== 'idle' && preflight.status !== 'clear');
    // Phase 2: offer "Prepare update" when only active sessions block the start.
    const isBlockedBySessions = preflight.status === 'blocked'
        && preflight.blocker.code === 'active_sessions';

    const steps = job ? resolveUpdateSteps(job) : null;
    const stillOn = Boolean(job && steps && failedBeforeActivation(job, steps));
    const jobId = jobIdFromUrl(job?.statusUrl);
    const title = job
        ? t(updateHeadingKey(job, isScheduledUpdate(job), awaitingReleaseConfirmation))
        : t('versionUpdate.title');
    const capabilityBlocked = !job && installMode === 'git' && !capability.loading && !capability.ready;
    const showPreflight = installMode === 'git' && capability.ready && !jobActive;
    const preflightNotice = <UpdatePreflightNotice state={preflight} onRecheck={() => void runPreflight()} />;

    return (
        <div className="fixed inset-0 z-50 flex items-center justify-center">
            <button className="fixed inset-0 bg-black/50 backdrop-blur-sm" onClick={onClose} aria-label={t('versionUpdate.ariaLabels.closeModal')} />
            <div role="dialog" aria-modal="true" aria-labelledby="version-update-title" className="relative mx-4 max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-xl border border-border bg-card text-start shadow-xl">
                <UpdateHeader
                    titleId="version-update-title"
                    title={title}
                    fromVersion={fromVersion}
                    toVersion={job?.targetVersion ?? latestVersion}
                    stillOn={stillOn}
                    onClose={onClose}
                />

                {(updatePrepared || capabilityBlocked || (sourceVersion && sourceVersion !== currentVersion)) && (
                    <div className="space-y-1 px-6 pb-3">
                        {/* B-1055: a build is staged on this node and only its activation is owed. */}
                        {updatePrepared && (
                            <UpdateNotice tone="warning" role="status">{t('versionUpdate.preparedAwaitingActivation')}</UpdateNotice>
                        )}
                        {sourceVersion && sourceVersion !== currentVersion && (
                            <p className={DETAIL_TEXT}>
                                {t('versionUpdate.sourceVersionLabel')} <bdi dir="ltr" className="tabular-nums">{sourceVersion}</bdi>
                            </p>
                        )}
                        {capabilityBlocked && (
                            <UpdateNotice tone="warning">
                                {blockedReasonText(t, capability.reason, capability.blockedStorage, t('versionUpdate.errors.capabilityBlocked'))}
                            </UpdateNotice>
                        )}
                    </div>
                )}

                {returned && (
                    <div className="px-6 pb-3">
                        <UpdateNotice tone="warning" role="status">{t(returned.key, returned.params)}</UpdateNotice>
                    </div>
                )}

                {showStaleNotice && (
                    <StaleTargetNotice
                        stale={staleTarget}
                        busy={replaceBusy}
                        message={replaceNote && replaceNote.statusUrl === job?.statusUrl ? replaceNote.message : null}
                        onReplace={() => void replaceStaleJob(staleTarget.latestVersion)}
                        onContinue={continueStaleJob}
                    />
                )}

                <div aria-live="polite" aria-atomic="true">
                    {job && steps ? (
                        <UpdateJobView
                            job={job}
                            steps={steps}
                            jobId={jobId}
                            clockOffsetMs={clockOffsetMs}
                            stillOn={stillOn}
                            suppressOwnerPrompt={showStaleNotice && awaitingReleaseConfirmation}
                            onScheduledOverridden={() => {
                                setJob(prev => prev && prev.autoActivation
                                    ? { ...prev, autoActivation: { ...prev.autoActivation, scheduledOverride: true } }
                                    : prev);
                            }}
                        />
                    ) : <ReleaseNotesSummary releaseInfo={releaseInfo} />}
                    {job && reused && !showStaleNotice && (jobActive || steps?.isFailed) && (
                        <p className={`px-6 pb-3 ${DETAIL_TEXT}`}>{t('versionUpdate.reusedAttempt')}</p>
                    )}
                    {updateError && (
                        <div className="px-6 pb-3">
                            <UpdateNotice tone="danger" role="alert">{updateError}</UpdateNotice>
                        </div>
                    )}
                    {job && showPreflight && <div className="px-6 pb-3">{preflightNotice}</div>}
                </div>

                {/* ADR-216 §3.4: owner-only repair of a detached release checkout */}
                {installMode === 'git' && !capability.loading && !job && (
                    <SourceAttachAction
                        offered={capability.sourceAttachOffered === true}
                        restartPending={capability.restartPending === true}
                    />
                )}

                {/* B-1996: no release update path on this copy — point to the install/update guide */}
                {!job && noUpdatePath && (
                    <div className="space-y-1 border-t border-border px-6 py-3">
                        <p className={DETAIL_TEXT}>{t('versionUpdate.noUpdatePath.body')}</p>
                        <a href={INSTALL_GUIDE_URL} target="_blank" rel="noopener noreferrer" className="text-sm text-primary underline underline-offset-4">
                            {t('versionUpdate.noUpdatePath.guideLink')}
                        </a>
                    </div>
                )}

                {/* The terms the start click agrees to, and whether this node can start now */}
                {!job && !noUpdatePath && (
                    <div className="space-y-1 border-t border-border px-6 py-3">
                        <p className={DETAIL_TEXT}>{t('versionUpdate.consentLine')}</p>
                        {showPreflight && preflightNotice}
                    </div>
                )}

                {job && steps ? (
                    <UpdateJobFooter
                        job={job}
                        steps={steps}
                        jobId={jobId}
                        active={jobActive}
                        offerActivation={awaitingReleaseConfirmation && !showStaleNotice}
                        onClose={onClose}
                        onActivate={() => void confirmPreparedRelease()}
                        onRetry={handleRetryUpdate}
                        onCancelled={() => {
                            stopPolling();
                            setJob(prev => prev ? { ...prev, state: 'cancelled' } : null);
                            clearStoredUpdateAttempt();
                        }}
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
                ) : (
                    <UpdateFooter start={installMode === 'git' && <PrestageNoticeLine prestage={prestage} latestVersion={latestVersion} />}>
                        <button type="button" onClick={onClose} className={QUIET_BUTTON}>{t('versionUpdate.buttons.later')}</button>
                        {/* Phase 2 (T-1730): "Prepare update" when sessions block — the click is the consent */}
                        {!noUpdatePath && isBlockedBySessions && capability.ready && (
                            <button data-keep-fill type="button" onClick={() => void handlePrepareUpdate()} className={PRIMARY_BUTTON}>
                                {t('versionUpdate.buttons.prepareUpdate')}
                            </button>
                        )}
                        {/* "Update now" — the click is the consent to the terms line above */}
                        {!noUpdatePath && !isBlockedBySessions && (
                            <button
                                data-keep-fill
                                type="button"
                                onClick={() => void handleUpdateNow()}
                                disabled={startDisabled}
                                aria-busy={preflightChecking || undefined}
                                className={PRIMARY_BUTTON}
                            >
                                {preflightChecking ? t('versionUpdate.preflight.checkingButton') : t('versionUpdate.buttons.updateNow')}
                            </button>
                        )}
                    </UpdateFooter>
                )}
            </div>
        </div>
    );
}

/** The job id is the last segment of its status path; the cancel endpoints need it. */
function jobIdFromUrl(url: string | undefined): string | null {
    if (!url) return null;
    const parts = url.split('/');
    return parts[parts.length - 1]?.split('?')[0] || null;
}
