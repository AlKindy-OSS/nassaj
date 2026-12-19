import { useCallback, useEffect, useRef, useState } from 'react';

import type {
  HarnessConfirmationRequired,
  HarnessRequiredAck,
  HarnessSnapshotSummary,
  HarnessSuppliedAck,
  HarnessUpdateAccepted,
  HarnessUpdateConflict,
  HarnessVersionStatus as WireStatus,
} from '../../shared/harness-update.contract';
import { getIdentityBarrierSnapshot, subscribeIdentityBarrier } from '../components/auth/accountIdentityBarrier';
import type { AgentProvider } from '../components/settings/types/types';
import { authenticatedFetch } from '../utils/api';

import {
  mapUpdateJob, mapVersionStatus, normalizeHarnessProvider, parseUncheckedDetails,
  type HarnessUncheckedDetails, type HarnessVersionState,
} from './harnessVersionMapping';
import { HARNESS_INSTALLED_EVENT, pollHarnessJob } from './harnessJobPoller';

const identityKey = () => { const snapshot = getIdentityBarrierSnapshot(); return `${snapshot.version}:${snapshot.phase}`; };

/** The action a pending 409 CONFIRMATION_REQUIRED belongs to, so `confirmPending` knows which route to resend. */
export type HarnessConfirmAction = 'update' | 'restore-compatible' | 'rollback' | 'install' | 'cross';

/** Rollback needs its `jobId`/`scope` echoed back unchanged when the acks are resent (spec §9). */
export interface HarnessRollbackContext { jobId: string; scope: 'binary' | 'binary+data' }

export interface HarnessPendingConfirmation {
  action: HarnessConfirmAction;
  required: HarnessRequiredAck[];
  rollback?: HarnessRollbackContext;
}

/** A refused action outside the confirmation/in-progress flows (423/507/404/other 409 codes). */
export interface HarnessActionError { code: string; message: string; unchecked?: HarnessUncheckedDetails }

type ActionOutcome = { kind: 'accepted'; jobId: string } | { kind: 'confirmation'; required: HarnessRequiredAck[] } | { kind: 'conflict'; activeJobId: string | null } | { kind: 'error'; code: string; message: string; unchecked?: HarnessUncheckedDetails };

const bodyCode = (body: unknown): string | undefined => (body && typeof body === 'object' && 'code' in body ? String((body as { code?: unknown }).code ?? '') : undefined);
/** ADR-268: 409 refusals of the OpenCode 2 crossing that are not a running job (shown as errors). */
const REFUSAL_409_CODES: ReadonlySet<string> = new Set([
  'CROSSING_UNAVAILABLE', 'CROSSING_ROLLBACK_NEEDS_DATA', 'OPENCODE_GEN2_UPDATE_PINNED', 'RESTORE_COMPATIBLE_CROSSED',
]);
const bodyMessage = (body: unknown): string => (body && typeof body === 'object' && 'message' in body ? String((body as { message?: unknown }).message ?? '') : '');

export function useHarnessVersion(agent: AgentProvider, isOwner: boolean) {
  const provider = normalizeHarnessProvider(agent);
  const [state, setState] = useState<HarnessVersionState>({ status: 'checking' });
  const [confirmation, setConfirmation] = useState<HarnessPendingConfirmation | null>(null);
  const [actionError, setActionError] = useState<HarnessActionError | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [snapshots, setSnapshots] = useState<HarnessSnapshotSummary[] | null>(null);
  const epoch = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const previousOwner = useRef(isOwner);
  const clearTimer = useCallback(() => { if (timer.current) clearTimeout(timer.current); timer.current = null; }, []);
  const valid = useCallback((request: number, identity: string) => epoch.current === request && identityKey() === identity, []);

  const fetchStatus = useCallback(async (freshForRetry = false) => {
    const request = ++epoch.current; const identity = identityKey();
    setState(previous => ({ status: 'checking', version: previous.version, latestVersion: previous.latestVersion }));
    try {
      const response = await authenticatedFetch(`/api/providers/${encodeURIComponent(provider)}/version-status`);
      if (!valid(request, identity)) return;
      if (!response.ok) { setState({ status: response.status === 404 ? 'no-cli' : 'unknown' }); return; }
      const mapped = mapVersionStatus(await response.json() as WireStatus);
      if (valid(request, identity)) setState(freshForRetry && mapped.status === 'update-available' ? { ...mapped, retryReady: true } : mapped);
    } catch (error) {
      if (valid(request, identity) && (error as Error).name !== 'AbortError') setState({ status: 'unknown' });
    }
  }, [provider, valid]);

  const followJob = useCallback((jobId: string) => {
    if (!isOwner) return;
    clearTimer(); const request = ++epoch.current; const identity = identityKey();
    pollHarnessJob(jobId, {
      isValid: () => valid(request, identity),
      onJob: (job) => setState(mapUpdateJob(job)),
      onHttpError: () => setState({ status: 'unknown' }),
      setTimer: (next) => { timer.current = next; },
    });
  }, [clearTimer, isOwner, valid]);

  /** POST one harness action; classifies the response into the shapes every caller below needs. Never throws — network/abort errors surface as `error`. */
  const postAction = useCallback(async (url: string, body: Record<string, unknown>): Promise<ActionOutcome | null> => {
    const request = ++epoch.current; const identity = identityKey();
    try {
      const response = await authenticatedFetch(url, { method: 'POST', body: JSON.stringify(body) });
      if (!valid(request, identity)) return null;
      const json = await response.json().catch(() => ({})) as unknown;
      if (response.status === 409) {
        if (bodyCode(json) === 'CONFIRMATION_REQUIRED') {
          return { kind: 'confirmation', required: (json as HarnessConfirmationRequired).required ?? [] };
        }
        if (REFUSAL_409_CODES.has(bodyCode(json) ?? '')) return { kind: 'error', code: bodyCode(json) as string, message: bodyMessage(json) };
        const conflict = json as HarnessUpdateConflict;
        return { kind: 'conflict', activeJobId: typeof conflict.activeJobId === 'string' && conflict.activeJobId.length > 0 ? conflict.activeJobId : null };
      }
      if (!response.ok) return { kind: 'error', code: bodyCode(json) ?? `http_${response.status}`, message: bodyMessage(json), unchecked: parseUncheckedDetails(json) };
      return { kind: 'accepted', jobId: (json as HarnessUpdateAccepted).jobId };
    } catch (error) {
      if (valid(request, identity) && (error as Error).name !== 'AbortError') return { kind: 'error', code: 'network', message: '' };
      return null;
    }
  }, [valid]);

  /** Runs one owner action end to end: accepted → follow the job; confirmation → surface the ack dialog; conflict/error → visible failure. `onConfirmed` re-issues the SAME action, only called by `confirmPending`/`refreshConfirmation` below. */
  const runAction = useCallback(async (action: HarnessConfirmAction, url: string, body: Record<string, unknown>, rollback?: HarnessRollbackContext) => {
    if (!isOwner) return;
    setActionError(null);
    setSubmitting(true);
    const outcome = await postAction(url, body);
    setSubmitting(false);
    if (!outcome) return;
    if (outcome.kind === 'accepted') { setConfirmation(null); followJob(outcome.jobId); return; }
    if (outcome.kind === 'confirmation') { setConfirmation({ action, required: outcome.required, rollback }); return; }
    if (outcome.kind === 'conflict') {
      setConfirmation(null);
      if (outcome.activeJobId) followJob(outcome.activeJobId);
      else setState(previous => ({ ...previous, status: 'failed', reason: 'conflict_missing_job', retryReady: false }));
      return;
    }
    setConfirmation(null);
    setActionError({ code: outcome.code, message: outcome.message, unchecked: outcome.unchecked });
    setState(previous => ({ ...previous, status: 'failed', reason: outcome.code, retryReady: false }));
  }, [followJob, isOwner, postAction]);

  const startUpdate = useCallback(async (acks?: HarnessSuppliedAck[]) => {
    await runAction('update', `/api/providers/${encodeURIComponent(provider)}/update`, acks ? { acks } : {});
  }, [provider, runAction]);

  const startRestoreCompatible = useCallback(async (acks?: HarnessSuppliedAck[]) => {
    await runAction('restore-compatible', `/api/providers/${encodeURIComponent(provider)}/restore-compatible`, acks ? { acks } : {});
  }, [provider, runAction]);

  /** ADR-268 §6: the OpenCode 2 crossing (individual flow only; its warning comes back as a 409 ack). */
  const startCrossing = useCallback(async (acks?: HarnessSuppliedAck[]) => {
    await runAction('cross', `/api/providers/${encodeURIComponent(provider)}/cross`, acks ? { acks } : {});
  }, [provider, runAction]);

  const startRollback = useCallback(async (jobId: string, scope: 'binary' | 'binary+data', acks?: HarnessSuppliedAck[]) => {
    const body: Record<string, unknown> = { jobId, scope };
    if (acks) body.acks = acks;
    await runAction('rollback', `/api/providers/${encodeURIComponent(provider)}/rollback`, body, { jobId, scope });
  }, [provider, runAction]);

  /** Resends the pending action with every required ack's token — the caller (dialog) gathers the checkboxes first. */
  const confirmPending = useCallback(async (acks: HarnessSuppliedAck[]) => {
    if (!confirmation) return;
    if (confirmation.action === 'update') { await startUpdate(acks); return; }
    if (confirmation.action === 'restore-compatible') { await startRestoreCompatible(acks); return; }
    if (confirmation.action === 'cross') { await startCrossing(acks); return; }
    if (confirmation.rollback) await startRollback(confirmation.rollback.jobId, confirmation.rollback.scope, acks);
  }, [confirmation, startCrossing, startRestoreCompatible, startRollback, startUpdate]);

  /** A token expired before the owner finished checking every box: re-request the SAME action with no acks to mint fresh tokens (spec §9: facts change → fresh 409). */
  const refreshConfirmation = useCallback(async () => {
    if (!confirmation) return;
    if (confirmation.action === 'update') { await startUpdate(); return; }
    if (confirmation.action === 'restore-compatible') { await startRestoreCompatible(); return; }
    if (confirmation.action === 'cross') { await startCrossing(); return; }
    if (confirmation.rollback) await startRollback(confirmation.rollback.jobId, confirmation.rollback.scope);
  }, [confirmation, startCrossing, startRestoreCompatible, startRollback, startUpdate]);

  const cancelConfirmation = useCallback(() => setConfirmation(null), []);

  const startRecovery = useCallback(async (action: 'retry' | 'acknowledge') => {
    if (!isOwner) return;
    setActionError(null);
    setSubmitting(true);
    const request = ++epoch.current; const identity = identityKey();
    try {
      const response = await authenticatedFetch(`/api/providers/${encodeURIComponent(provider)}/recovery`, { method: 'POST', body: JSON.stringify({ action }) });
      if (!valid(request, identity)) return;
      const json = await response.json().catch(() => ({})) as { jobId?: string; code?: string; message?: string };
      if (!response.ok) { setActionError({ code: json.code ?? `http_${response.status}`, message: json.message ?? '', unchecked: parseUncheckedDetails(json) }); return; }
      if (typeof json.jobId === 'string') { followJob(json.jobId); return; }
      void fetchStatus();
    } catch (error) {
      if (valid(request, identity) && (error as Error).name !== 'AbortError') setActionError({ code: 'network', message: '' });
    } finally {
      if (valid(request, identity)) setSubmitting(false);
    }
  }, [fetchStatus, followJob, isOwner, provider, valid]);

  const loadSnapshots = useCallback(async () => {
    if (!isOwner) return;
    try {
      const response = await authenticatedFetch(`/api/providers/${encodeURIComponent(provider)}/snapshots`);
      if (!response.ok) { setSnapshots([]); return; }
      setSnapshots(await response.json() as HarnessSnapshotSummary[]);
    } catch {
      setSnapshots([]);
    }
  }, [isOwner, provider]);

  useEffect(() => {
    if (isOwner && state.status === 'running' && state.jobId && !timer.current) followJob(state.jobId);
  }, [followJob, isOwner, state.jobId, state.status]);

  useEffect(() => {
    const lostOwnerRole = previousOwner.current && !isOwner;
    previousOwner.current = isOwner;
    if (!lostOwnerRole) return;
    epoch.current += 1;
    clearTimer();
    setState({ status: 'checking' });
    setConfirmation(null);
    setActionError(null);
    setSnapshots(null);
    void fetchStatus();
  }, [clearTimer, fetchStatus, isOwner]);

  useEffect(() => {
    const onInstalled = (event: Event) => {
      if ((event as CustomEvent<{ provider?: string }>).detail?.provider === provider) void fetchStatus();
    };
    window.addEventListener(HARNESS_INSTALLED_EVENT, onInstalled);
    return () => window.removeEventListener(HARNESS_INSTALLED_EVENT, onInstalled);
  }, [fetchStatus, provider]);

  useEffect(() => {
    void fetchStatus();
    const unsubscribe = subscribeIdentityBarrier(() => {
      epoch.current += 1; clearTimer(); setState({ status: 'checking' });
      setConfirmation(null); setActionError(null); setSnapshots(null);
      if (getIdentityBarrierSnapshot().phase === 'stable') void fetchStatus();
    });
    return () => { epoch.current += 1; clearTimer(); unsubscribe(); };
  }, [clearTimer, fetchStatus]);

  return {
    state, checkNow: () => void fetchStatus(true), startUpdate,
    confirmation, confirmPending, refreshConfirmation, cancelConfirmation,
    actionError, submitting,
    startRestoreCompatible, startCrossing, startRollback, startRecovery,
    snapshots, loadSnapshots,
  };
}
