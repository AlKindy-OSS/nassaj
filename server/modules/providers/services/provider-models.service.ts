import { mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { resolveCredentialChoice, type CredentialHandle } from '@/services/isolation/credential-choice.js';
import { credentialUnit } from '@/services/isolation/credential-principal.js';
import { multiCredentialsEnabled } from '@/services/isolation/multi-credentials-flag.js';
import { authorizedLocalModelServers, hasRunnableLocalServers, isLocalModel } from '@/services/isolation/local-model-config.js';
import { isOpencodeSpawnVendorsEnabled } from '@/services/isolation/opencode-spawn-vendor.js';
import { providerRegistry } from '@/modules/providers/provider.registry.js';
import { withQwenPlanModels, withSpawnVendorModels } from '@/modules/providers/list/opencode/opencode-models.provider.js';
import { providerSecretsService } from '@/modules/providers/services/provider-secrets.service.js';
// Runtime-only leaf import avoids eagerly composing the database gateway through the barrel.
// eslint-disable-next-line boundaries/dependencies
import { runAuthorizedProviderCatalog } from '@/modules/execution-permissions/runtime-catalog.js';
import { setCodexCatalogInvalidator } from '@/modules/providers/list/codex/codex-models-refresh.js';
import type { IProvider } from '@/shared/interfaces.js';
import type {
  LLMProvider,
  ProviderCatalogReadOptions,
  ProviderChangeActiveModelInput,
  ProviderCurrentActiveModel,
  ProviderModelsCacheInfo,
  ProviderModelsDefinition,
  ProviderModelsResult,
  ProviderSessionActiveModelChange,
} from '@/shared/types.js';
import {
  readProviderSessionActiveModelChange,
  removeProviderSessionActiveModelChange,
  writeProviderSessionActiveModelChange,
} from '@/shared/utils.js';

/**
 * Authoritative provider catalogs may change as an account receives a newly
 * enabled model. One day keeps normal picker opens inexpensive while ensuring
 * those changes are discovered without a manual refresh at least daily.
 */
export const PROVIDER_MODELS_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Short TTL applied when a provider returns a degraded/fallback catalog
 * (`ProviderModelsDefinition.degraded === true`). A degraded result must not be
 * pinned for the normal multi-day TTL: the live fetch is re-attempted within
 * minutes so the catalog recovers quickly once the provider's token/network is
 * back. Five minutes mirrors the catalog client's circuit-breaker cooldown, so
 * the next refresh lands right around when the breaker reopens.
 */
export const PROVIDER_MODELS_DEGRADED_CACHE_TTL_MS = 5 * 60 * 1000;

/**
 * Schema/content version of the persisted catalog file. A mismatch makes
 * {@link readProviderModelsCacheFile} discard the WHOLE file, so this constant is
 * the only lever that retires already-written catalogs before their TTL.
 *
 * ⚠️ BUMP THIS whenever a model id that OUR OWN CODE declares is added, renamed or
 * REMOVED — carrier ids in particular (`GLM_CARRIER_MODELS` → `opencode.json` →
 * `glm/<id>` in the opencode listing). Deleting an id from the code does not reach
 * a catalog already on disk: entries live for {@link PROVIDER_MODELS_CACHE_TTL_MS}
 * (24 hours) under `~/.cloudcli/provider-models-cache.json`.
 *
 * B-234 (2026-07-27) — measured, not hypothetical: B-220 deleted the phantom
 * `glm-5.2[1m]` (z.ai answers `1211 Unknown Model`) from every code path and the
 * live `opencode models` listing was clean, yet the cached `opencode::user:*`
 * entries written at 09:59Z kept offering `glm/glm-5.2[1m]` until 2026-07-30. The
 * picker showed it, the operator chose it, and the run died with "OpenCode CLI
 * exited with code 1". A code-only deletion is not a deletion while this number
 * stays put. `provider-models-cache-version.test.ts` fails if the carrier catalog
 * changes without this number changing.
 *
 * 2 — B-234: retires every catalog written before the `glm-5.2[1m]` deletion.
 * 3 — B-342: retires every vendor catalog written while the live fetch could not
 *     run (identity dropped before the key lookup). Those entries are frozen
 *     fallbacks; without this bump the SWR path serves them once more on first
 *     open after the fix and the repair looks like it did nothing.
 * 5 — T-1575: retires entries written with the former three-day TTL. Expiry is
 *     stored per entry, so changing the TTL alone would leave those snapshots
 *     eligible for up to three more days.
 * 6 — B-1283: cursor/opencode/hermes now flag their fallback catalogs `degraded`,
 *     so entries written before this fix were stored as long-TTL non-degraded
 *     snapshots of what were really fallbacks. Bumping retires them so the fixed
 *     short-TTL degraded behavior takes effect on first open instead of waiting
 *     out the old deadline.
 * 7 — B-1284: antigravity and opencode catalogs were fetched with the OPERATOR's
 *     credentials even though they were cached under each member's key. Bumping
 *     retires those entries, so a member sees their own catalog on first open
 *     instead of the operator's for up to a day.
 */
export const PROVIDER_MODELS_CACHE_VERSION = 7;

/** T-1906: an unreadable secrets store means "no qwen-plan models", never a failed catalog. */
function readQwenProfileSafely(userId: string | number | null | undefined) {
  try {
    return providerSecretsService.getQwenProfile(userId);
  } catch {
    return null;
  }
}

/**
 * ADR-200 S8: which spawn-vendor keys the caller holds in their OWN slot. An
 * unreadable store means "none", never a failed catalog.
 */
function readOwnSpawnVendorKeys(userId: string | number | null | undefined) {
  if (!isOpencodeSpawnVendorsEnabled()) return {};
  const has = (slot: 'kimi' | 'deepseek'): boolean => {
    try {
      return providerSecretsService.getOwnVendorKey(userId, slot) !== null;
    } catch {
      return false;
    }
  };
  return { moonshot: has('kimi'), deepseek: has('deepseek') };
}

type ProviderModelsServiceDependencies = {
  resolveProvider?: (provider: LLMProvider) => Pick<IProvider, 'models'>;
  runCatalogProbe?: typeof runAuthorizedProviderCatalog;
  cachePath?: string;
  activeModelChangesPath?: string;
  now?: () => number;
};

type ProviderModelsOptions = {
  bypassCache?: boolean;
  /** The credential the catalog is for (ADR-273 §4); default: the member's current choice. */
  credential?: CredentialHandle | null;
};

// The registry uses the CLI key for this provider and Gemini as its storage unit.
const CATALOG_PROVIDER_KEYS: Partial<Record<LLMProvider, string>> = { antigravity: 'agy' };

/** The credential a catalog is read with. Null with the feature off: the adapters decide, as before it. */
function catalogCredential(
  provider: LLMProvider, userId: string | number | null | undefined, given: CredentialHandle | null | undefined,
): CredentialHandle | null {
  if (!multiCredentialsEnabled()) return null;
  const unit = CATALOG_PROVIDER_KEYS[provider] ?? provider;
  return given && given.unit === credentialUnit(unit) ? given : resolveCredentialChoice({ user: userId, unit });
}

/**
 * Composite in-memory/persisted cache key: the provider, optionally scoped to a
 * user. The Claude catalog is per-subscription (it is probed under the user's own
 * CLAUDE_CONFIG_DIR), so each user's catalog must cache independently; otherwise
 * one account's model list would leak to another. Providers that ignore `userId`
 * (everything except Claude today) always resolve to the bare-provider key, so
 * their caching is byte-for-byte unchanged. A bare `LLMProvider` value is itself
 * a valid CacheKey (the shared/no-user bucket), so existing string keys on disk
 * keep loading.
 */
type CacheKey = string & { readonly __brand?: 'ProviderModelsCacheKey' };

const buildCacheKey = (
  provider: LLMProvider,
  userId?: string | number | null,
  credentialId?: string,
): CacheKey => (
  userId === null || userId === undefined || userId === ''
    // B-342: an identity-less lookup gets its OWN bucket, never the bare
    // provider key. The bare key used to be shared with nothing else, which was
    // fine while catalogs were identity-blind; once they became per-user, a
    // system-scoped fetch and a user-scoped fetch would have overwritten each
    // other in one entry — and the loser is served to whoever asks next, for
    // 24 hours, from a file on disk.
    ? `${provider}::system`
    : `${provider}::user:${String(userId)}${credentialId ? `::credential:${credentialId}` : ''}`
);

type ProviderModelsCacheEntry = {
  updatedAt: number;
  expiresAt: number;
  models: ProviderModelsDefinition;
};

type ProviderModelsCacheFile = {
  version: number;
  entries: Record<string, ProviderModelsCacheEntry>;
};

const getProviderModelsCachePath = (): string => path.join(
  os.homedir(),
  '.cloudcli',
  'provider-models-cache.json',
);

const toProviderModelsCacheInfo = (
  entry: ProviderModelsCacheEntry,
  source: ProviderModelsCacheInfo['source'],
): ProviderModelsCacheInfo => ({
  updatedAt: new Date(entry.updatedAt).toISOString(),
  expiresAt: new Date(entry.expiresAt).toISOString(),
  source,
});

const isProviderModelOption = (
  value: unknown,
): value is ProviderModelsDefinition['OPTIONS'][number] => (
  Boolean(value)
  && typeof value === 'object'
  && typeof (value as ProviderModelsDefinition['OPTIONS'][number]).value === 'string'
  && typeof (value as ProviderModelsDefinition['OPTIONS'][number]).label === 'string'
  && (
    typeof (value as ProviderModelsDefinition['OPTIONS'][number]).description === 'undefined'
    || typeof (value as ProviderModelsDefinition['OPTIONS'][number]).description === 'string'
  )
);

const isProviderModelsDefinition = (value: unknown): value is ProviderModelsDefinition => (
  Boolean(value)
  && typeof value === 'object'
  && Array.isArray((value as ProviderModelsDefinition).OPTIONS)
  && (value as ProviderModelsDefinition).OPTIONS.every(isProviderModelOption)
  && typeof (value as ProviderModelsDefinition).DEFAULT === 'string'
);

const isProviderModelsCacheEntry = (value: unknown): value is ProviderModelsCacheEntry => (
  Boolean(value)
  && typeof value === 'object'
  && typeof (value as ProviderModelsCacheEntry).updatedAt === 'number'
  && typeof (value as ProviderModelsCacheEntry).expiresAt === 'number'
  && isProviderModelsDefinition((value as ProviderModelsCacheEntry).models)
);

const readProviderModelsCacheFile = async (
  cachePath: string,
): Promise<ProviderModelsCacheFile | null> => {
  try {
    const raw = await readFile(cachePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<ProviderModelsCacheFile>;
    if (parsed.version !== PROVIDER_MODELS_CACHE_VERSION || !parsed.entries || typeof parsed.entries !== 'object') {
      return null;
    }

    const entries = Object.fromEntries(
      Object.entries(parsed.entries).filter((entry): entry is [string, ProviderModelsCacheEntry] =>
        isProviderModelsCacheEntry(entry[1]),
      ),
    );

    return {
      version: PROVIDER_MODELS_CACHE_VERSION,
      entries,
    };
  } catch {
    return null;
  }
};

const writeProviderModelsCacheFile = async (
  cachePath: string,
  entries: Map<CacheKey, ProviderModelsCacheEntry>,
  now: number,
): Promise<void> => {
  const serializableEntries = Object.fromEntries(
    [...entries.entries()].filter(([, entry]) => entry.expiresAt > now),
  );
  const payload: ProviderModelsCacheFile = {
    version: PROVIDER_MODELS_CACHE_VERSION,
    entries: serializableEntries,
  };

  await mkdir(path.dirname(cachePath), { recursive: true });
  await writeFile(cachePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
};

/**
 * Provider model lookup service.
 *
 * Routes and other service callers use this layer instead of resolving provider
 * classes directly so the provider-registry dependency stays centralized in one
 * place.
 */
export const createProviderModelsService = (dependencies: ProviderModelsServiceDependencies = {}) => {
  const resolveProvider = dependencies.resolveProvider ?? providerRegistry.resolveProvider;
  const runCatalogProbe = dependencies.runCatalogProbe ?? runAuthorizedProviderCatalog;
  const cachePath = dependencies.cachePath ?? getProviderModelsCachePath();
  const activeModelChangesPath = dependencies.activeModelChangesPath;
  const now = dependencies.now ?? (() => Date.now());
  // Keyed by CacheKey (provider, optionally user-scoped) so a per-subscription
  // Claude catalog never collides with another user's. Non-isolated providers
  // resolve to the bare-provider key and are unaffected.
  const memoryCache = new Map<CacheKey, ProviderModelsCacheEntry>();
  const pendingRequests = new Map<CacheKey, Promise<ProviderModelsResult>>();
  // B-2133: raised when a member moves to another account of a provider, so a probe
  // begun on the old one is recognised when it lands. Keyed by the member's bare key;
  // one number per (provider, member) that ever switched.
  const accountGenerations = new Map<CacheKey, number>();
  let lastPersist: Promise<void> = Promise.resolve();
  let persistedCacheLoaded = false;
  let persistedCacheLoadPromise: Promise<void> | null = null;

  const pruneExpiredMemoryEntry = (
    cacheKey: CacheKey,
    currentTime: number,
    source: ProviderModelsCacheInfo['source'],
  ): ProviderModelsResult | null => {
    const cachedEntry = memoryCache.get(cacheKey);
    if (!cachedEntry) {
      return null;
    }

    if (cachedEntry.expiresAt > currentTime) {
      return {
        models: cachedEntry.models,
        cache: toProviderModelsCacheInfo(cachedEntry, source),
      };
    }

    // Expired: do NOT evict here. The entry is retained so the
    // stale-while-revalidate path can serve it instantly while a fresh fetch
    // runs in the background; a successful refresh overwrites it via
    // setCacheEntry. Returning null signals "not fresh" to the caller.
    return null;
  };

  /**
   * Returns the cached entry for a cache key regardless of expiry, without
   * evicting it. Used by the stale-while-revalidate path so an expired-but-still
   * usable catalog can be served instantly while a fresh fetch runs in the
   * background. Returns `null` only when nothing is cached at all.
   */
  const peekMemoryEntry = (cacheKey: CacheKey): ProviderModelsCacheEntry | null =>
    memoryCache.get(cacheKey) ?? null;

  /**
   * Kicks off a background refresh for a (provider, user) if one is not already
   * running, and never throws into the caller. The returned (already-cached)
   * result is served immediately; this refresh updates the cache for the next
   * request. Errors are swallowed so a failing live fetch can never reject the
   * non-blocking request path (the provider adapter itself degrades to its
   * fallback catalog on failure).
   */
  const triggerBackgroundRefresh = (
    provider: LLMProvider,
    cacheKey: CacheKey,
    userId?: string | number | null,
    authenticatedPrincipal?: unknown,
    credential: CredentialHandle | null = null,
  ): void => {
    if (pendingRequests.has(cacheKey)) {
      return;
    }
    void loadAndCacheModels(provider, cacheKey, userId, authenticatedPrincipal, credential).catch(() => {
      // Background refresh failure is non-fatal: the stale entry stays served and
      // the next request retries. The adapter already degrades on its own errors.
    });
  };

  const loadPersistedCache = async (): Promise<void> => {
    if (persistedCacheLoaded) {
      return;
    }

    if (!persistedCacheLoadPromise) {
      persistedCacheLoadPromise = (async () => {
        const cacheFile = await readProviderModelsCacheFile(cachePath);

        // Load every persisted entry, including expired ones. Fresh entries are
        // served directly; expired entries are retained so the
        // stale-while-revalidate path can serve them instantly after a restart
        // while a background refresh runs. The disk writer already drops entries
        // whose TTL lapsed before the previous persist, so this only keeps
        // recently-expired snapshots worth revalidating against.
        for (const [key, entry] of Object.entries(cacheFile?.entries ?? {})) {
          memoryCache.set(key as CacheKey, entry);
        }

        persistedCacheLoaded = true;
      })().finally(() => {
        persistedCacheLoadPromise = null;
      });
    }

    await persistedCacheLoadPromise;
  };

  /** One write at a time, each of the entries as they are then: a dropped list never lands last. */
  const persistCache = (): Promise<void> => {
    lastPersist = lastPersist.then(async () => {
      try {
        await writeProviderModelsCacheFile(cachePath, memoryCache, now());
      } catch (error) {
        console.warn('Unable to persist provider models cache:', error);
      }
    });
    return lastPersist;
  };

  /** Drops one member's entries of a provider, of every credential, from `entries`. */
  const dropMemberEntries = (entries: Map<CacheKey, unknown>, memberKey: CacheKey): boolean => {
    const stale = [...entries.keys()].filter((key) => key === memberKey || key.startsWith(`${memberKey}::credential:`));
    stale.forEach((key) => entries.delete(key));
    return stale.length > 0;
  };

  const createCacheEntry = (models: ProviderModelsDefinition): ProviderModelsCacheEntry => {
    const currentTime = now();
    // A degraded/fallback catalog is cached only briefly so the live fetch is
    // re-attempted soon; an authoritative live catalog keeps the long TTL.
    const ttl = models.degraded === true
      ? PROVIDER_MODELS_DEGRADED_CACHE_TTL_MS
      : PROVIDER_MODELS_CACHE_TTL_MS;
    return { updatedAt: currentTime, expiresAt: currentTime + ttl, models };
  };

  const loadAndCacheModels = (
    provider: LLMProvider,
    cacheKey: CacheKey,
    userId?: string | number | null,
    authenticatedPrincipal?: unknown,
    credential: CredentialHandle | null = null,
    options: ProviderCatalogReadOptions = {},
  ): Promise<ProviderModelsResult> => {
    // `userId` reaches the adapter so credential-isolating providers (Claude)
    // probe under the right subscription; non-isolated adapters ignore it.
    const { models: adapter } = resolveProvider(provider);
    const loadCatalog = () => adapter.getSupportedModels(userId ?? null, credential, options);
    const memberKey = buildCacheKey(provider, userId);
    const generation = accountGenerations.get(memberKey);
    const request: Promise<ProviderModelsResult> = runCatalogProbe(provider, userId, authenticatedPrincipal, loadCatalog)
      .then(async (models) => {
        const entry = createCacheEntry(models);
        // Whoever was already waiting gets this answer; after a switch it is kept for nobody else.
        if (accountGenerations.get(memberKey) === generation) {
          memoryCache.set(cacheKey, entry);
          await persistCache();
        }
        return {
          models,
          cache: toProviderModelsCacheInfo(entry, 'fresh'),
        };
      })
      .finally(() => {
        if (pendingRequests.get(cacheKey) === request) pendingRequests.delete(cacheKey);
      });

    pendingRequests.set(cacheKey, request);
    return request;
  };

  const getProviderModels = async (
    provider: LLMProvider,
    options: ProviderModelsOptions = {},
    userId?: string | number | null,
    authenticatedPrincipal?: unknown,
  ): Promise<ProviderModelsResult> => {
    // Scope the whole cache lookup to (provider, user). Callers that pass no
    // userId (e.g. the send hot path) use the shared bare-provider key, so their
    // behaviour is unchanged.
    const credential = catalogCredential(provider, userId, options.credential);
    const cacheKey = buildCacheKey(provider, userId, credential?.credentialId);

    if (options.bypassCache) {
      const pendingRequest = pendingRequests.get(cacheKey);
      if (pendingRequest) {
        return pendingRequest;
      }

      return loadAndCacheModels(provider, cacheKey, userId, authenticatedPrincipal, credential, { explicitRefresh: true });
    }

    const cachedModels = pruneExpiredMemoryEntry(cacheKey, now(), 'memory');
    if (cachedModels) {
      return cachedModels;
    }

    const pendingRequest = pendingRequests.get(cacheKey);
    if (pendingRequest) {
      return pendingRequest;
    }

    await loadPersistedCache();

    const persistedModels = pruneExpiredMemoryEntry(cacheKey, now(), 'disk');
    if (persistedModels) {
      return persistedModels;
    }

    const postLoadPendingRequest = pendingRequests.get(cacheKey);
    if (postLoadPendingRequest) {
      return postLoadPendingRequest;
    }

    // Stale-while-revalidate: if a now-expired entry is still cached, serve it
    // immediately (non-blocking) and refresh in the background. This keeps the
    // live Claude probe (which can take seconds) off the request hot path — the
    // UI always gets an instant answer and the catalog updates for next time.
    const staleEntry = peekMemoryEntry(cacheKey);
    if (staleEntry) {
      triggerBackgroundRefresh(provider, cacheKey, userId, authenticatedPrincipal, credential);
      // `revalidating: true` tells the caller this is a stale snapshot served
      // while a fresh fetch runs in the background, so the list it renders may be
      // replaced on the next read. Every other return path leaves the flag unset.
      return {
        models: staleEntry.models,
        cache: toProviderModelsCacheInfo(staleEntry, 'memory'),
        revalidating: true,
      };
    }

    // No cache at all (cold start) — there is nothing to serve, so await the
    // fetch this once. The adapter degrades to its fallback on failure, so this
    // still resolves quickly under normal conditions.
    return loadAndCacheModels(provider, cacheKey, userId, authenticatedPrincipal, credential);
  };

  const getCurrentActiveModel = async (
    provider: LLMProvider,
    sessionId?: string,
    userId?: string | number | null,
  ): Promise<ProviderCurrentActiveModel> => resolveProvider(provider).models.getCurrentActiveModel(sessionId, userId);

  /**
   * Pins a session's model.
   *
   * A provider WITHOUT an active-model command of its own (hermes) answers
   * `NOT_IMPLEMENTED` here, and that 501 used to travel all the way to the UI,
   * where it became `modelSwitch.supported: false` and a hidden picker (T-1198).
   * That was a wrong reading of the constraint: the pin does not need the
   * vendor's cooperation at all. {@link resolveResumeModel} reads it back from
   * NASSAJ'S OWN provider-agnostic change store on every turn, and the spawn
   * passes it as a per-run flag — which is exactly what {@link seedSessionModel}
   * already relies on. So a refusal falls through to that store instead of
   * failing the request; a provider that DOES own its store keeps writing there.
   */
  const changeActiveModel = async (
    provider: LLMProvider,
    input: ProviderChangeActiveModelInput,
  ): Promise<ProviderSessionActiveModelChange> => {
    try {
      return await resolveProvider(provider).models.changeActiveModel(input);
    } catch (error) {
      if ((error as { code?: string })?.code !== 'NOT_IMPLEMENTED') {
        throw error;
      }
      return writeProviderSessionActiveModelChange(provider, input, {
        filePath: activeModelChangesPath,
      });
    }
  };

  const getChangedActiveModel = async (
    provider: LLMProvider,
    sessionId: string,
  ): Promise<ProviderSessionActiveModelChange> => readProviderSessionActiveModelChange(provider, sessionId, {
    filePath: activeModelChangesPath,
  });

  // Unpins a session (B-252): removes its (provider, sessionId) override so the
  // resume path stops replaying an explicit re-pick. Reports whether an override
  // actually existed and was removed; a no-op when none was stored. Writes to the
  // SAME store {@link getChangedActiveModel} reads (honouring the injected test
  // path), so a subsequent read reports `changed: false`.
  const clearChangedActiveModel = async (
    provider: LLMProvider,
    sessionId: string,
  ): Promise<{ cleared: boolean }> => removeProviderSessionActiveModelChange(provider, sessionId, {
    filePath: activeModelChangesPath,
  });

  const resolveResumeModel = async (
    provider: LLMProvider,
    sessionId: string | undefined,
    requestedModel?: string | null,
    userId?: string | number | null,
  ): Promise<string | undefined> => {
    const normalizedRequestedModel = typeof requestedModel === 'string' ? requestedModel.trim() : '';
    // A brand-new conversation (no session id yet) is the ONE place the caller's
    // current selection is honoured: the freshly minted session inherits it
    // (B-167 requirement 3). Every existing session resolves its model from its
    // OWN state below, never from the caller's global picker selection.
    if (!sessionId?.trim()) {
      return normalizedRequestedModel || undefined;
    }

    // An explicit in-conversation model re-pick wins and is scoped to this one
    // session (B-167 requirement 2): the change store is keyed by (provider,
    // sessionId), so it can never bleed into another conversation.
    const changedModel = await getChangedActiveModel(provider, sessionId);
    if (changedModel.supported && changedModel.changed && changedModel.model?.trim()) {
      return changedModel.model.trim();
    }

    // No explicit re-pick: pin the session to the model it is ACTUALLY running on,
    // read from the provider's own per-session store (opencode.db, the Claude
    // transcript, the Cursor session store …) — NOT the caller's global picker
    // selection. This is the B-167 fix (requirement 1): the frontend sends its
    // current global model on every turn, and this path used to forward it
    // verbatim, so picking a model for a NEW conversation leaked onto every
    // existing session's next turn. Providers without a per-session model memory
    // fall back to their catalog default here (still isolated from the leak);
    // the requested global is used only as a last resort.
    try {
      const sessionModel = (await getCurrentActiveModel(provider, sessionId, userId)).model?.trim();
      if (sessionModel) {
        return sessionModel;
      }
    } catch {
      // Fall through to the requested model when the per-session lookup fails.
    }

    return normalizedRequestedModel || undefined;
  };

  /**
   * Seeds the per-session model store at session CREATION so a provider WITHOUT
   * a per-session model memory of its own (codex / hermes / hosted
   * vendors) is pinned to the model it was created with — a later model pick in a
   * DIFFERENT conversation can then never bleed onto this session's next turn
   * (B-167 / T-874 requirement 2). It writes through the SAME change store that
   * {@link resolveResumeModel} consults via {@link getChangedActiveModel}, so the
   * seeded value is returned on the next resume instead of the catalog default.
   *
   * Providers that DO carry their own per-session model (claude transcript,
   * opencode.db, cursor store, the agy transcript) must NOT be seeded — their own
   * store is already authoritative — so callers only invoke this for the
   * memoryless providers. One exception (T-2274): a new agy chat started on "agy
   * default" is seeded with `auto`, a choice its transcript cannot tell.
   *
   * Idempotent and best-effort:
   *   * an empty/whitespace model (no explicit selection) seeds nothing, so the
   *     provider's own default keeps applying uniformly on every turn;
   *   * an existing explicit re-pick is never overwritten (the seed only fills an
   *     empty slot at creation, it never clobbers a later user choice);
   *   * a write/read failure is swallowed — seeding must never break the spawn
   *     that created the session.
   *
   * Note: it deliberately calls {@link writeProviderSessionActiveModelChange}
   * directly rather than the provider adapter's `changeActiveModel`, because some
   * memoryless adapters (hermes) intentionally throw `NOT_IMPLEMENTED` for
   * `changeActiveModel`; the nassaj-owned change store is provider-agnostic.
   */
  const seedSessionModel = async (
    provider: LLMProvider,
    sessionId: string | undefined | null,
    model: string | undefined | null,
  ): Promise<void> => {
    const normalizedSessionId = typeof sessionId === 'string' ? sessionId.trim() : '';
    const normalizedModel = typeof model === 'string' ? model.trim() : '';
    if (!normalizedSessionId || !normalizedModel) {
      return;
    }

    try {
      const existing = await getChangedActiveModel(provider, normalizedSessionId);
      if (existing.changed) {
        // A later explicit re-pick already owns this session; never clobber it.
        return;
      }

      await writeProviderSessionActiveModelChange(
        provider,
        { sessionId: normalizedSessionId, model: normalizedModel },
        { filePath: activeModelChangesPath },
      );
    } catch {
      // Best-effort: a seeding failure must not break session creation.
    }
  };

  /**
   * Drops one (provider, user) catalog, of every credential, from memory and disk so the next
   * picker read reloads it (used after a user's Codex models cache refresh).
   */
  const invalidateProviderModels = async (
    provider: LLMProvider,
    userId?: string | number | null,
  ): Promise<void> => {
    await loadPersistedCache();
    if (dropMemberEntries(memoryCache, buildCacheKey(provider, userId))) await persistCache();
  };

  /**
   * B-2133: the member now runs on another account of this provider. Forgets the old account's
   * catalogs (memory and disk, every credential), its breaker, and its reads still running: their
   * late result is not cached and no later read joins them. Everything a new read depends on is
   * done before the first await.
   *
   * Not {@link invalidateProviderModels}: Codex calls that one from INSIDE its own probe, whose
   * fresh result must be kept.
   */
  const providerAccountChanged = async (provider: LLMProvider, userId: string | number): Promise<void> => {
    const memberKey = buildCacheKey(provider, userId);
    accountGenerations.set(memberKey, (accountGenerations.get(memberKey) ?? 0) + 1);
    dropMemberEntries(pendingRequests, memberKey);
    dropMemberEntries(memoryCache, memberKey);
    resolveProvider(provider).models.forgetAccount?.(userId);
    if (!persistedCacheLoaded) {
      await loadPersistedCache();
      dropMemberEntries(memoryCache, memberKey);
    }
    await persistCache();
  };

  const clearCache = (): void => {
    memoryCache.clear();
    pendingRequests.clear();
    persistedCacheLoaded = false;
    persistedCacheLoadPromise = null;
  };

  return {
    /**
     * Local catalog is overlaid after the cache so deletion/revocation is immediate.
     * B-1268: a caller with no runnable local server — which includes every caller while
     * the feature is off — gets the upstream result back verbatim, DEFAULT included.
     */
    getProviderModels: async (...args: Parameters<typeof getProviderModels>): Promise<ProviderModelsResult> => {
      const cached = await getProviderModels(...args);
      if (args[0] !== 'opencode') return cached;
      // T-1906: the caller's own key decides the qwen-plan overlay, per request.
      const qwenModels = withQwenPlanModels(cached.models, readQwenProfileSafely(args[2]));
      // ADR-200 S8: in-flag Moonshot / DeepSeek overlay, from the caller's own keys.
      const vendorModels = withSpawnVendorModels(qwenModels, readOwnSpawnVendorKeys(args[2]));
      const result = vendorModels === cached.models ? cached : { ...cached, models: vendorModels };
      if (!hasRunnableLocalServers(args[2])) return result;
      const options = result.models.OPTIONS.filter(option => !isLocalModel(option.value));
      const localOptions = authorizedLocalModelServers(args[2]).flatMap(server => server.models.map(model => ({
        value: `${server.providerId}/${model.id}`, label: `${model.name ?? model.id} · ${server.name}`,
        description: 'local', ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
      })));
      const all = [...options, ...localOptions];
      return { ...result, models: { ...result.models, OPTIONS: all,
        DEFAULT: all.some(option => option.value === result.models.DEFAULT) ? result.models.DEFAULT : all[0]?.value ?? '',
      } };
    },
    getCurrentActiveModel,
    getChangedActiveModel,
    clearChangedActiveModel,
    changeActiveModel,
    resolveResumeModel,
    seedSessionModel,
    invalidateProviderModels,
    providerAccountChanged,
    clearCache,
  };
};

export const providerModelsService = createProviderModelsService();

setCodexCatalogInvalidator((userId) => providerModelsService.invalidateProviderModels('codex', userId));
