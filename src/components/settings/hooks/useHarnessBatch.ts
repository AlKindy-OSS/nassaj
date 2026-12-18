import { useCallback, useEffect, useRef, useState } from 'react';

import { BATCH_HARNESS_IDS, type HarnessUpdateBatch } from '../../../../shared/harness-update-batch';
import type { HarnessVersionStatus } from '../../../../shared/harness-update.contract';
import { authenticatedFetch } from '../../../utils/api';
import { getIdentityBarrierSnapshot } from '../../auth/accountIdentityBarrier';

const endpoint = '/api/providers/update-batches';
type Batch = HarnessUpdateBatch | null;
type Problem = 'unknown' | 'busy' | 'unavailable' | 'lost' | null;

function remember(key: string, id: string | null) {
  try {
    if (id) sessionStorage.setItem(key, id);
    else sessionStorage.removeItem(key);
  } catch { /* The server remains authoritative when storage is unavailable. */ }
}

function previousRequest(key: string) {
  try { return sessionStorage.getItem(key); } catch { return null; }
}

async function readVersions() {
  const response = await authenticatedFetch('/api/providers/version-status');
  if (!response.ok) throw new Error('version_status_unavailable');
  const body = await response.json() as HarnessVersionStatus[];
  if (!Array.isArray(body)) throw new Error('invalid_version_status');
  return body.filter(row => row && BATCH_HARNESS_IDS.some(id => id === row.provider));
}

async function parseBatch(response: Response): Promise<Batch> {
  if (!response.ok) throw new Error('batch_unavailable');
  const value = await response.json() as Batch;
  if (value === null) return null;
  if (!value?.batchId || !value.requestId || !Array.isArray(value.rows)
    || !['running', 'finished'].includes(value.status)) throw new Error('invalid_batch');
  return value;
}

/** Server batch state plus the read path shared by recovery, polling, and start. */
function useBatchCore(storageKey: string) {
  const pending = useRef<string | null>(previousRequest(storageKey));
  const [batch, setBatch] = useState<Batch>(null);
  const [versions, setVersions] = useState<HarnessVersionStatus[]>([]);
  const [problem, setProblem] = useState<Problem>(null);
  const [loading, setLoading] = useState(true);
  const sequence = useRef(0);
  const sending = useRef(false);
  const [pulse, setPulse] = useState(0);

  const accept = useCallback((next: Batch) => {
    const missing = pending.current && pending.current !== next?.requestId;
    if (next?.status === 'running' || !missing) {
      pending.current = next?.status === 'running' ? next.requestId : null;
      remember(storageKey, pending.current);
    }
    setBatch(next);
    setProblem(missing && next?.status !== 'running' ? 'lost' : null);
    setPulse(n => n + 1);
  }, [storageKey]);

  const refresh = useCallback(async (poll = false) => {
    if (sending.current) return;
    const seq = ++sequence.current;
    if (!poll) setLoading(true);
    try {
      const current = await parseBatch(await authenticatedFetch(endpoint + '/current'));
      if (sequence.current !== seq) return;
      accept(current);
      if (!poll || current?.status !== 'running') {
        const fresh = await readVersions();
        if (sequence.current === seq) setVersions(fresh);
      }
    } catch {
      if (sequence.current === seq) setProblem('unknown');
    } finally {
      if (sequence.current === seq) setLoading(false);
    }
  }, [accept]);

  return {
    storageKey, pending, sequence, sending, pulse, batch, versions, problem, loading,
    setBatch, setVersions, setProblem, setLoading, accept, refresh,
  };
}

type BatchCore = ReturnType<typeof useBatchCore>;

/** Initial read on mount, then a slow or fast poll while any update is in flight. */
function useBatchPolling(core: BatchCore, running: boolean, busy: boolean) {
  const { refresh, sequence, problem, loading, pulse } = core;
  const invalidate = useCallback(() => { sequence.current++; }, [sequence]);
  useEffect(() => {
    void refresh();
    return invalidate;
  }, [refresh, invalidate]);

  useEffect(() => {
    if (problem || loading || (!running && !busy)) return;
    const timer = window.setTimeout(() => void refresh(true), running ? 2000 : 10000);
    return () => window.clearTimeout(timer);
  }, [running, busy, loading, pulse, problem, refresh]);
}

/** Start (or retry) a batch; the request id is stored first so a lost response can be recovered. */
function useBatchStart(core: BatchCore, running: boolean, busy: boolean) {
  const { storageKey, pending, sequence, sending, loading, problem } = core;
  const { accept, setLoading, setProblem, setVersions } = core;
  return async (retryOf?: string) => {
    if (sending.current || loading || running || busy || problem || getIdentityBarrierSnapshot().phase !== 'stable') return;
    sending.current = true;
    setLoading(true);
    const seq = ++sequence.current;
    try {
      const requestId = crypto.randomUUID();
      pending.current = requestId;
      remember(storageKey, requestId);
      const res = await authenticatedFetch(endpoint, { method: 'POST', body: JSON.stringify({ requestId, retryOf }) });
      if (sequence.current !== seq) return;
      if (res.status === 409 || res.status === 403 || res.status === 429) {
        pending.current = null;
        remember(storageKey, null);
        setProblem(res.status === 409 ? 'busy' : 'unavailable');
        return;
      }
      const next = await parseBatch(res);
      if (sequence.current !== seq) return;
      if (!next || next.requestId !== requestId) throw new Error('unconfirmed');
      accept(next);
      if (next.status === 'finished') {
        const fresh = await readVersions();
        if (sequence.current === seq) setVersions(fresh);
      }
    } catch {
      if (sequence.current === seq) setProblem('unknown');
    } finally {
      sending.current = false;
      if (sequence.current === seq) setLoading(false);
    }
  };
}

/** Load server-owned progress. Recovery only reads, even after losing the POST response. */
export function useHarnessBatch(owner: string) {
  const core = useBatchCore('nassaj.harness.batch.' + owner);
  const { batch, versions, problem, loading, refresh, pending, storageKey, setBatch } = core;
  const running = batch?.status === 'running';
  const busy = versions.some(row => row.updating || row.activeJobId);
  useBatchPolling(core, running, busy);
  const start = useBatchStart(core, running, busy);

  const dismissLost = () => {
    pending.current = null;
    remember(storageKey, null);
    setBatch(null);
    void refresh();
  };
  return { batch, versions, problem, loading, running, busy, start, refresh, dismissLost };
}
