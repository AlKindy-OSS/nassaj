import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { query, type ModelInfo, type Options } from '@anthropic-ai/claude-agent-sdk';

import { resolveHarnessBinary } from '@/shared/harness-binaries.js';
import { assertClaudeSpawnEnvAllowed } from '@/services/isolation/claude-spawn-env-guard.js';
import { beginHarnessLaunch } from '@/modules/providers/harness-update/spawn-admission.js';
import { copyActiveGrantBearerEnv } from '@/modules/providers/services/claude-grant-bearer.service.js';
import { resolveProviderEnv } from '@/services/isolation/resolve-provider-env.js';
import { injectExtraClaudeKey } from '@/services/isolation/claude-credential-env.js';
import { resolveCredentialChoice, type CredentialHandle } from '@/services/isolation/credential-choice.js';
import { isExtraHandle } from '@/services/isolation/credential-extras.js';
import { buildCagedSdkSpawn } from '@/services/isolation/provider-cage-wiring.js';
import type { ProviderCatalogReadOptions, ProviderModelOption, ProviderModelsDefinition } from '@/shared/types.js';

// eslint-disable-next-line boundaries/dependencies -- ADR-219 ح-1: the relay spawn policy leaf (member count only), applied at every Claude spawn.
import { relaySdkSpawnOptions } from '../../../peer-relay/peer-spawn-policy.js';

import {
  brokenModelsUserKey,
  getBrokenModels,
} from './claude-broken-models.store.js';
import { CLAUDE_FALLBACK_MODELS } from './claude-models.provider.js';

/**
 * Live Claude model-catalog client.
 *
 * Asks the installed Claude Code (via the Agent SDK control channel) for the
 * exact model list the user is entitled to under their current subscription,
 * then maps it into the provider-models `ProviderModelsDefinition` shape. The
 * live list automatically surfaces the newest model the account can use (e.g.
 * Opus 4.8 or later) without anyone editing a hand-maintained array.
 *
 * Real authentication (B-MODEL-DISCOVERY): the probe runs under the SAME
 * CLAUDE_CONFIG_DIR a real spawn for this user would use, resolved through
 * {@link resolveProviderEnv}(userId, 'claude', ...). That is what makes the list
 * TRUE per-subscription: an UNauthenticated probe (the old `{ ...process.env }`)
 * made `supportedModels()` answer from the CLI's static built-in list, which
 * includes models Anthropic has not released for the account (e.g.
 * claude-fable-5). Under the user's real credentials Anthropic's own filtering
 * returns only the entitled models, so the unreleased ones disappear at the
 * source — no hand-maintained hide-list is needed.
 *
 * Side-effect safety (the reason the original inline call was disabled):
 *  - The catalog is obtained from a control request (`supportedModels()`) that
 *    the SDK answers from its init handshake alone — no model turn, no token
 *    cost. We feed an async-generator prompt that yields NOTHING, so the SDK
 *    stays in streaming-input mode and never starts a conversation. This avoids
 *    the jsonl-session-creation / workspace-listing side effect that a plain
 *    string prompt (`query({ prompt: 'Get supported models' })`) triggered.
 *  - The query runs with `cwd` set to a throwaway temp dir, so even if a future
 *    SDK build did try to touch the workspace, it would touch an empty isolated
 *    directory, never the real project. The temp dir is removed afterwards.
 *  - The query instance is always closed/released in `finally`.
 *
 * Resilience (mirrors antigravity-catalog.client.ts):
 *  - Hard abort timeout so a hung probe never stalls a model lookup.
 *  - Process-level circuit breaker, KEYED PER USER: after repeated failures for a
 *    given subscription we stop spawning that user's probe for a cooldown window
 *    and serve the fallback immediately. One account's breaker never blocks
 *    another's live fetch.
 *  - Single-flight lock per user so concurrent callers share one in-flight probe.
 *  - Every failure mode degrades gracefully to {@link CLAUDE_FALLBACK_MODELS}
 *    flagged `degraded: true`. The live fetch is an enhancement, never a
 *    dependency — the UI must keep working with no Claude install at all.
 */

/** Hard cap on the live probe; the control request returns well under this. */
const PROBE_TIMEOUT_MS = 8_000;

/** Consecutive failures before the breaker opens. */
const CIRCUIT_FAILURE_THRESHOLD = 3;

/** How long the breaker stays open (serving fallback) before a half-open retry. */
const CIRCUIT_COOLDOWN_MS = 5 * 60 * 1000;

type CircuitState = {
  consecutiveFailures: number;
  openUntil: number;
};

// Per-user breaker + single-flight maps. The key is the resolved user bucket
// (resolveProviderEnv's isolation scope), so each subscription has independent
// failure accounting and never shares an in-flight probe with another user.
const circuits = new Map<string, CircuitState>();
const inFlight = new Map<string, Promise<ProviderModelsDefinition>>();

function getCircuit(userKey: string): CircuitState {
  let circuit = circuits.get(userKey);
  if (!circuit) {
    circuit = { consecutiveFailures: 0, openUntil: 0 };
    circuits.set(userKey, circuit);
  }
  return circuit;
}

function isCircuitOpen(userKey: string, now: number): boolean {
  return getCircuit(userKey).openUntil > now;
}

function recordSuccess(userKey: string): void {
  const circuit = getCircuit(userKey);
  circuit.consecutiveFailures = 0;
  circuit.openUntil = 0;
}

function recordFailure(userKey: string, now: number): void {
  const circuit = getCircuit(userKey);
  circuit.consecutiveFailures += 1;
  if (circuit.consecutiveFailures >= CIRCUIT_FAILURE_THRESHOLD) {
    circuit.openUntil = now + CIRCUIT_COOLDOWN_MS;
  }
}

/**
 * The catalog probe's env: the member's own Claude env, plus — on an active grant
 * with the ADR-248 switch on — a COPY of the grantor's bearer, so the list is the
 * one the member's turn would see. The probe never refreshes a grantor (Decision 6).
 * An extra Anthropic key is delivered as on a turn: into its verified derived dir only
 * (ADR-273 §3.4). `cwd`: the probe's own directory, whose settings files are checked.
 * `named`: the credential the picker asks about; default, the member's current choice (§4).
 */
export async function claudeCatalogProbeEnv(
  userId: string | number | null, cwd: string | null = null, named: CredentialHandle | null = null,
): Promise<NodeJS.ProcessEnv> {
  const credential = named ?? resolveCredentialChoice({ user: userId, unit: 'claude' });
  const env = resolveProviderEnv(userId, 'claude', process.env, 'chat', { credential });
  if (credential && isExtraHandle(credential)) {
    await injectExtraClaudeKey(env, credential, { cwd });
    return env;
  }
  return { ...env, ...(await copyActiveGrantBearerEnv(userId as string | number, named)) };
}

/**
 * B-2133: `userId` moved to another account. Drops their breaker and shared probe, of every
 * credential, so the next lookup asks the new account; a probe still running is no longer the
 * registered one, and its outcome is not counted (see {@link getClaudeModelCatalog}).
 */
export function forgetClaudeCatalogAccount(userId: string | number): void {
  const userKey = brokenModelsUserKey(userId);
  for (const state of [circuits, inFlight]) {
    for (const key of [...state.keys()]) {
      if (key === userKey || key.startsWith(`${userKey}:`)) state.delete(key);
    }
  }
}

/** Resets breaker + single-flight state for ALL users. Exported for unit tests only. */
export function __resetClaudeCatalogCircuit(): void {
  circuits.clear();
  inFlight.clear();
}

/**
 * Builds the degraded/fallback catalog returned when the live probe is
 * unavailable. The `degraded: true` flag tells the provider-models cache layer
 * to store this under a short TTL and re-attempt the live probe soon, instead of
 * pinning the fallback for the normal multi-day TTL.
 */
function degradedFallbackCatalog(): ProviderModelsDefinition {
  return { ...CLAUDE_FALLBACK_MODELS, degraded: true };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const readString = (value: unknown): string | null =>
  typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;

/**
 * Maps one SDK {@link ModelInfo} entry into a {@link ProviderModelOption}.
 * `value` is the model id used in API/CLI calls; `label`/`description` are the
 * human-facing strings the SDK already localizes for the picker. Entries with no
 * usable `value` are dropped by the caller.
 */
function toModelOption(entry: unknown): ProviderModelOption | null {
  if (!isRecord(entry)) {
    return null;
  }

  const value = readString(entry.value) ?? readString(entry.id) ?? readString(entry.model);
  if (!value) {
    return null;
  }

  const label = readString(entry.displayName) ?? readString(entry.label) ?? value;
  const description = readString(entry.description);

  return description ? { value, label, description } : { value, label };
}

/**
 * Converts the SDK `supportedModels()` array into a
 * {@link ProviderModelsDefinition}. De-duplicates by value, preserves order,
 * drops any model in `excluded` (the per-user lazy-detection broken set), and
 * keeps the existing fallback DEFAULT (`'default'`) when present so the picker's
 * default selection semantics never shift under the user. Returns `null` when no
 * usable model entries are found so the caller can fall back.
 *
 * Exported for unit testing.
 *
 * @param supportedModels Raw SDK ModelInfo[] (or partial records under test).
 * @param excluded Model values to drop (lazy-detected broken models). Optional.
 */
export function buildClaudeModelsDefinition(
  // Accepts the SDK's ModelInfo[] but typed loosely on purpose: the entries are
  // validated/normalized at runtime by toModelOption, and tests exercise partial
  // shapes (missing description, missing value) that ModelInfo would reject.
  supportedModels: readonly (ModelInfo | Record<string, unknown>)[] | null | undefined,
  excluded?: ReadonlySet<string>,
): ProviderModelsDefinition | null {
  if (!Array.isArray(supportedModels) || supportedModels.length === 0) {
    return null;
  }

  const seen = new Set<string>();
  const options: ProviderModelOption[] = [];
  for (const entry of supportedModels) {
    const option = toModelOption(entry);
    // Drop de-duplicates and any model lazy-detection has flagged broken for this
    // user (it advertised in supportedModels() but failed at real use).
    if (option && !seen.has(option.value) && !(excluded?.has(option.value))) {
      seen.add(option.value);
      options.push(option);
    }
  }

  if (options.length === 0) {
    return null;
  }

  // Keep the fallback DEFAULT only if the live catalog still offers it; otherwise
  // anchor on the first live option so DEFAULT is always a selectable value.
  const fallbackDefault = CLAUDE_FALLBACK_MODELS.DEFAULT;
  const hasFallbackDefault = options.some((option) => option.value === fallbackDefault);

  return {
    OPTIONS: options,
    DEFAULT: hasFallbackDefault ? fallbackDefault : options[0].value,
  };
}

/**
 * Runs the side-effect-free `supportedModels()` probe in an isolated temp cwd
 * with a zero-turn streaming-input prompt, UNDER the resolved per-user Claude
 * environment. Returns the parsed catalog, or `null` on any failure/timeout.
 * Never throws.
 *
 * @param userId Authenticated user whose CLAUDE_CONFIG_DIR the probe runs under.
 */
async function probeSupportedModels(
  userId: string | number | null,
  credential: CredentialHandle | null,
): Promise<ProviderModelsDefinition | null> {
  // Isolated throwaway working directory: even if a future SDK build touched the
  // workspace, it would only touch this empty dir, never the real project.
  let probeCwd: string | null = null;
  try {
    probeCwd = await mkdtemp(path.join(os.tmpdir(), 'claude-models-probe-'));
  } catch {
    return null;
  }

  // Controls the async generator's lifetime. The generator awaits this promise
  // and yields nothing, so no turn is ever produced. Resolving it lets the
  // generator end (after we've already pulled supportedModels()).
  let releaseGenerator: (() => void) | null = null;
  const releasePromise = new Promise<void>((resolve) => {
    releaseGenerator = resolve;
  });

  // A streaming-input prompt emitting zero turns — keeps the session in
  // streaming-input mode without sending any user message to the model.
  async function* emptyPromptStream(): AsyncGenerator<never, void, unknown> {
    await releasePromise;
  }

  let queryInstance: ReturnType<typeof query> | null = null;
  let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
  let releaseHarnessLaunch: (() => void) | null = null;

  const cleanup = async (): Promise<void> => {
    if (timeoutHandle) {
      clearTimeout(timeoutHandle);
      timeoutHandle = null;
    }
    if (releaseGenerator) {
      releaseGenerator();
      releaseGenerator = null;
    }
    if (queryInstance && typeof queryInstance.close === 'function') {
      try {
        // close() is the SDK's teardown for the child process: it delegates to
        // transport.close() synchronously. Unlike interrupt() (a round-trip
        // control message that can hang on the early-error path — e.g. a spawn
        // failure before init completes), close() never waits on a reply.
        queryInstance.close();
      } catch {
        // Defensive: close() is synchronous and shouldn't throw, but never let
        // a teardown error escape cleanup. The released generator + GC still
        // tears the SDK child process down as a backstop.
      }
    }
    if (probeCwd) {
      await rm(probeCwd, { recursive: true, force: true }).catch(() => {
        // Best-effort cleanup of the isolated temp dir.
      });
    }
  };

  try {
    // Resolve the SAME environment a real spawn for this user uses so the probe
    // reports the catalog for the user's own subscription (their own
    // CLAUDE_CONFIG_DIR). ADR-152 A1 §3.4: no fallback to the operator's
    // environment — a resolver error (no actor, provisioning failure) throws to
    // the catch below, which degrades to the fallback catalog and spawns nothing.
    const probeEnv: NodeJS.ProcessEnv = await claudeCatalogProbeEnv(userId, probeCwd, credential);

    const options: Options = {
      env: probeEnv,
      cwd: probeCwd,
      pathToClaudeCodeExecutable: resolveHarnessBinary('claude'),
      systemPrompt: { type: 'preset', preset: 'claude_code' },
      // ADR-219 ح-1: a relay-mode node refuses inbound cross-session messages on every spawn.
      ...relaySdkSpawnOptions(),
    };

    // Vendor-resilience iron rule (fail-closed): refuse to spawn this catalog
    // probe if a competitor ANTHROPIC_BASE_URL (or any *_BASE_URL routing var) in
    // the operator OS env or any settings file the CLI loads (managed, the
    // RESOLVED per-user config dir, and project/local at the probe cwd — B-1764)
    // would route the Claude subprocess to a non-Anthropic endpoint. No-op when
    // unset (default Anthropic). Mirrors the spawn seams in server/claude-sdk.js.
    // The throw is caught by probeSupportedModels()'s catch and degrades to the
    // fallback catalog — never silently routes Claude traffic to an unknown
    // vendor. See server/services/isolation/claude-spawn-env-guard.js.
    await assertClaudeSpawnEnvAllowed(probeEnv, { cwd: probeCwd });

    // T-1749/ADR-159: the probe spawns the claude binary through the SDK. While
    // the claude harness is mid-update the throw degrades to the fallback
    // catalog exactly like the guards above.
    // T-897: cage the catalog-probe Claude spawn (flag OFF ⇒ undefined ⇒ unset).
    const cagedProbeSpawn = buildCagedSdkSpawn({ userId, cwd: probeCwd });
    if (cagedProbeSpawn) {
      options.spawnClaudeCodeProcess = cagedProbeSpawn;
    }

    releaseHarnessLaunch = beginHarnessLaunch('claude');
    try {
      queryInstance = query({ prompt: emptyPromptStream(), options });
    } catch (error) {
      releaseHarnessLaunch();
      releaseHarnessLaunch = null;
      throw error;
    }

    const modelsPromise = queryInstance.supportedModels();
    const timeoutPromise = new Promise<'__probe_timeout__'>((resolve) => {
      timeoutHandle = setTimeout(() => resolve('__probe_timeout__'), PROBE_TIMEOUT_MS);
    });

    const result = await Promise.race([modelsPromise, timeoutPromise]);
    if (result === '__probe_timeout__' || !Array.isArray(result)) {
      return null;
    }

    // Lazy-detection backstop: hide any model this user already proved broken at
    // real use, even though the authenticated catalog still advertises it.
    const excluded = await getBrokenModels(userId).catch(() => new Set<string>());
    return buildClaudeModelsDefinition(result, excluded);
  } catch {
    // Old SDK without supportedModels, spawn error, not-installed, etc. → null.
    return null;
  } finally {
    await cleanup();
    releaseHarnessLaunch?.();
  }
}

/**
 * Returns the Claude model catalog for one user: the live subscription catalog
 * when the probe succeeds, otherwise {@link CLAUDE_FALLBACK_MODELS} flagged
 * `degraded: true`. Honours a per-user circuit breaker and a per-user
 * single-flight lock. Never throws.
 *
 * A successful live fetch returns its parsed catalog (no `degraded` flag) and is
 * cached by the provider-models service for the normal multi-day TTL. A fallback
 * result is flagged `degraded: true`, so the service caches it only briefly and
 * re-attempts the live probe within minutes (around when the breaker reopens),
 * instead of pinning the fallback for days.
 *
 * @param userId Authenticated user whose subscription the catalog reflects.
 *   `null`/`undefined` (system/anon/platform) uses the operator's shared env.
 * @param credential The credential the list is for (ADR-273 §4), with its own breaker and probe.
 */
export async function getClaudeModelCatalog(
  userId: string | number | null = null,
  credential: CredentialHandle | null = null,
  { explicitRefresh = false }: ProviderCatalogReadOptions = {},
): Promise<ProviderModelsDefinition> {
  const userKey = `${brokenModelsUserKey(userId)}${credential ? `:${credential.credentialId}` : ''}`;
  const now = Date.now();

  if (!explicitRefresh && isCircuitOpen(userKey, now)) {
    return degradedFallbackCatalog();
  }

  // Single-flight per user: join an in-progress probe for the SAME user instead
  // of spawning a second one. Different users still probe independently.
  const existing = inFlight.get(userKey);
  if (existing) {
    return existing;
  }

  // False once the member switched accounts mid-probe (B-2133).
  const isCurrent = (): boolean => inFlight.get(userKey) === probe;
  const probe: Promise<ProviderModelsDefinition> = (async () => {
    try {
      const liveCatalog = await probeSupportedModels(userId, credential);
      if (isCurrent()) {
        if (liveCatalog) recordSuccess(userKey);
        else recordFailure(userKey, Date.now());
      }
      return liveCatalog ?? degradedFallbackCatalog();
    } finally {
      if (isCurrent()) inFlight.delete(userKey);
    }
  })();

  inFlight.set(userKey, probe);
  return probe;
}
