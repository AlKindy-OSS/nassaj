/**
 * useProviderModelCatalog.ts — B-2133: reads `GET /api/providers/:provider/models`.
 *
 * Every provider is read on its own: its answer shows as soon as it arrives, its silence ends
 * after a time limit, and only its NEWEST read counts. An account switch starts such a newer read,
 * so the old account's answer, still on its way, changes nothing.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { filterDisabledProviders } from '../../../../shared/disabledProviders';
import type { LLMProvider, ProviderModelsCacheInfo, ProviderModelsDefinition } from '../../../types/app';
import { authenticatedFetch } from '../../../utils/api';
import { onProviderAccountChanged } from '../../provider-auth/providerAccountEvents';
import { ENGINE_VENDOR_PROVIDERS } from '../../provider-auth/vendorProviders';

import {
  catalogOf,
  embeddedModels,
  offerOf,
  type ProviderModelsEntry,
  type ProviderModelsMap,
  type ProviderModelStatus,
} from './providerModelOffers';

/** Longer than the server's slowest own limit (Codex, up to 23 s): past it no answer is coming. */
export const MODELS_REQUEST_TIMEOUT_MS = 30_000;

/** By then the server's background refresh is done or running, and a read joins a running one. */
const REVALIDATING_REFETCH_DELAY_MS = 3_000;

/** Reads after the one that follows an expired list, when that one fails. */
const REVALIDATION_RETRIES = 2;

type Entries = Partial<Record<LLMProvider, ProviderModelsEntry>>;

type ModelsAnswer = {
  models: ProviderModelsDefinition;
  cache: ProviderModelsCacheInfo;
  /** The server served an expired list and is replacing it in the background. */
  revalidating?: boolean;
};

type LoadOptions = {
  bypassCache?: boolean;
  /** Something changed since the reads already running: do not join them. */
  isNewRead?: boolean;
};

/** Reads scheduled after an expired list: how many may still follow this one. */
type Revalidation = { retriesLeft: number };

type RunningRead = { id: number; bypassCache: boolean; done: Promise<void>; abort: AbortController };

/**
 * Bodies plus engines (ADR-073): a provider retired as a body can stay a legal engine of the
 * Claude body (`glm`), whose rows need its list. Disabled providers (T-864) are never asked.
 */
const askedProviders = (): LLMProvider[] => Array.from(new Set<LLMProvider>([
  ...filterDisabledProviders<LLMProvider>(['claude', 'codex', 'antigravity', 'opencode']),
  ...ENGINE_VENDOR_PROVIDERS,
]));

/** `dsh` has a shipped list and no route to ask (T-2086, ADR-224). */
const initialEntries = (): Entries => ({
  dsh: { status: 'ready', live: embeddedModels('dsh') },
  ...Object.fromEntries(askedProviders().map((provider) => [provider, { status: 'loading' }])),
});

/** One read: the answer, `failed`, or `timeout`. Never rejects. */
async function readModels(provider: LLMProvider, bypassCache: boolean, abort: AbortController): Promise<ModelsAnswer | 'failed' | 'timeout'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => { resolve('timeout'); abort.abort(); }, MODELS_REQUEST_TIMEOUT_MS);
  });
  const read = async (): Promise<ModelsAnswer | 'failed'> => {
    try {
      const response = await authenticatedFetch(
        `/api/providers/${provider}/models${bypassCache ? '?bypassCache=true' : ''}`,
        { signal: abort.signal },
      );
      const body = (await response.json()) as { success?: boolean; data?: Partial<ModelsAnswer> };
      const { models, cache, revalidating } = body.data ?? {};
      if (!response.ok || !body.success || !Array.isArray(models?.OPTIONS) || !cache) return 'failed';
      return { models, cache, revalidating };
    } catch (error) {
      if (!abort.signal.aborted) console.warn(`Failed to load live models for provider "${provider}".`, error);
      return 'failed';
    }
  };
  try {
    return await Promise.race([read(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function pickFrom<T>(entries: Entries, read: (provider: LLMProvider, entry: ProviderModelsEntry) => T | undefined): Partial<Record<LLMProvider, T>> {
  const result: Partial<Record<LLMProvider, T>> = {};
  for (const [provider, entry] of Object.entries(entries) as [LLMProvider, ProviderModelsEntry][]) {
    const value = read(provider, entry);
    if (value !== undefined) result[provider] = value;
  }
  return result;
}

export function useProviderModelCatalog() {
  const [entries, setEntries] = useState<Entries>(initialEntries);
  const [refreshing, setRefreshing] = useState(false);
  const newestRead = useRef<Partial<Record<LLMProvider, number>>>({});
  const running = useRef(new Map<LLMProvider, RunningRead>());
  const timers = useRef(new Map<LLMProvider, ReturnType<typeof setTimeout>>());

  const patch = useCallback((provider: LLMProvider, change: (entry: ProviderModelsEntry) => ProviderModelsEntry) => {
    setEntries((previous) => ({ ...previous, [provider]: change(previous[provider] ?? { status: 'loading' }) }));
  }, []);

  const start = useCallback((provider: LLMProvider, bypassCache: boolean, revalidation: Revalidation | null): Promise<void> => {
    const id = (newestRead.current[provider] ?? 0) + 1;
    newestRead.current[provider] = id;
    clearTimeout(timers.current.get(provider));
    timers.current.delete(provider);
    running.current.get(provider)?.abort.abort();
    // A list in hand stays as it is while it is read again; without one the wait is said.
    patch(provider, (entry) => (entry.live && entry.status === 'ready' ? entry : { ...entry, status: 'loading' }));

    const readAgainLater = (next: Revalidation, delay: number) => {
      timers.current.set(provider, setTimeout(() => { void start(provider, false, next); }, delay));
    };
    const settle = (answer: ModelsAnswer | 'failed' | 'timeout') => {
      if (typeof answer === 'string') {
        // Only the read that follows an expired list is repeated, and not after a silence.
        const isRepeated = answer === 'failed' && revalidation !== null && revalidation.retriesLeft > 0;
        if (isRepeated) readAgainLater({ retriesLeft: revalidation.retriesLeft - 1 }, REVALIDATING_REFETCH_DELAY_MS);
        patch(provider, (entry) => ({
          ...entry,
          status: isRepeated ? entry.status : 'failed',
          fallback: entry.fallback ?? embeddedModels(provider),
        }));
        return;
      }
      const { models, cache, revalidating } = answer;
      // An expired list is followed by one read, whatever that read is told about itself.
      const isFollowed = revalidating === true && revalidation === null;
      if (isFollowed) readAgainLater({ retriesLeft: REVALIDATION_RETRIES }, REVALIDATING_REFETCH_DELAY_MS);
      patch(provider, (entry) => (models.degraded
        ? { ...entry, status: isFollowed ? 'loading' : 'failed', fallback: models, cache }
        : { status: 'ready', live: models, cache }));
    };

    const abort = new AbortController();
    const done = readModels(provider, bypassCache, abort).then((answer) => {
      if (newestRead.current[provider] !== id) return;
      running.current.delete(provider);
      settle(answer);
    });
    running.current.set(provider, { id, bypassCache, done, abort });
    return done;
  }, [patch]);

  const load = useCallback((provider: LLMProvider, { bypassCache = false, isNewRead = false }: LoadOptions = {}): Promise<void> => {
    const current = running.current.get(provider);
    // An ordinary read would bring the cached list back over a refresh begun before it.
    if (current && !isNewRead && (current.bypassCache || !bypassCache)) return current.done;
    return start(provider, bypassCache || current?.bypassCache === true, null);
  }, [start]);

  const loadAll = useCallback(async (options: LoadOptions = {}) => {
    await Promise.all(askedProviders().map((provider) => load(provider, options)));
  }, [load]);

  useEffect(() => {
    const reads = running.current;
    const pendingTimers = timers.current;
    const newest = newestRead.current;
    void loadAll();
    return () => {
      for (const [provider, read] of reads) {
        newest[provider] = read.id + 1;
        read.abort.abort();
      }
      reads.clear();
      pendingTimers.forEach((timer) => clearTimeout(timer));
      pendingTimers.clear();
    };
  }, [loadAll]);

  useEffect(() => {
    const readAnew = () => { void loadAll({ isNewRead: true }); };
    window.addEventListener('local-models-changed', readAnew);
    return () => window.removeEventListener('local-models-changed', readAnew);
  }, [loadAll]);

  useEffect(() => onProviderAccountChanged(({ provider, bypassCache }) => {
    if (!askedProviders().includes(provider)) return;
    patch(provider, () => ({ status: 'loading' }));
    void load(provider, { bypassCache, isNewRead: true });
  }), [load, patch]);

  const refreshCount = useRef(0);
  const hardRefreshProviderModels = useCallback(async () => {
    const id = ++refreshCount.current;
    setRefreshing(true);
    await loadAll({ bypassCache: true });
    if (refreshCount.current === id) setRefreshing(false);
  }, [loadAll]);

  const refreshProviderModels = useCallback(() => loadAll(), [loadAll]);
  const retryProviderModels = useCallback((provider: LLMProvider) => load(provider, { bypassCache: true }), [load]);

  const views = useMemo(() => ({
    /** Complete lists, live or fallback: for the sanitizer and the engine guard, not to offer. */
    providerModelCatalog: pickFrom(entries, (_, entry) => catalogOf(entry)) as ProviderModelsMap,
    /** The only lists a stored model may be changed by. */
    liveModelCatalog: pickFrom(entries, (_, entry) => entry.live) as ProviderModelsMap,
    offeredModelCatalog: pickFrom(entries, offerOf) as ProviderModelsMap,
    providerModelCacheCatalog: pickFrom(entries, (_, entry) => entry.cache),
    providerModelStatus: pickFrom<ProviderModelStatus>(entries, (_, entry) => entry.status),
    providerModelsLoading: Object.values(entries).some((entry) => entry.status === 'loading'),
  }), [entries]);

  return {
    ...views,
    providerModelsRefreshing: refreshing,
    refreshProviderModels,
    hardRefreshProviderModels,
    retryProviderModels,
  };
}
