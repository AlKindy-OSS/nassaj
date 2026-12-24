/**
 * spawn-admission (T-1749 / ADR-159 item 4 — qa-critic gate) — the guard every
 * provider spawn site consults so a NEW spawn that races a harness update gets a
 * clear, retryable refusal instead of running against a binary being replaced
 * mid-swap (the pin-mismatch outage D2 guards against).
 *
 * WHY A SEPARATE, DEPENDENCY-LIGHT MODULE. `update.service.ts` already exposes
 * `isHarnessSpawnBlocked`, but it reaches it through `descriptors.ts`, which
 * imported the provider CLI resolvers before T-1873 (`resolveCursorBinaryPath` etc.) — so a CLI
 * spawn file importing the service would form an import cycle CLI → service →
 * descriptors → CLI. This module depends ONLY on the lease (`lease.ts`, which
 * imports nothing) plus a frozen run-provider→harness map, so any spawn file can
 * import it without a cycle. The map is parity-tested against the descriptor
 * `runProviders` (spawn-admission.test.ts) so the two never drift.
 *
 * A spawn is refused when an update job holds the single-flight lease for the
 * harness that owns that run-provider id. glm rides the opencode harness, so a
 * glm-via-opencode spawn is blocked while opencode updates; the pure-HTTP hosted
 * vendors (deepseek, and the glm chat runtime) have no updatable binary and
 * are never blocked.
 */

/**
 * SPAWN-SITE AUDIT (T-1749 item 1, 2026-09-11). Enumerated from
 * `scripts/permission-launch-inventory.mjs` (131 launch sites) plus a manual
 * sweep of the resume/runner/supervisor/probe paths. site → guard:
 *
 * A. Chat entry points — `refuseSpawnIfHarnessUpdating` (writer frame):
 *    claude-sdk.js queryClaudeSDK → claude · openai-codex.js queryCodex → codex
 *    opencode-cli.js → opencode · agy-cli.js → antigravity
 *
 * B. Writer-less spawns — `assertHarnessNotUpdating` / `isSpawnBlockedForRunProvider`:
 *    claude-sdk.js probeClaudeBuiltInCommands → claude
 *    claude-sdk.js spawnClaudeSideQuery (/btw fork) → claude
 *    list/claude/claude-catalog.client.ts (SDK catalog probe) → claude
 *    services/isolation/managed-claude-launcher.ts (managed terminal) → claude
 *    workflow-supervisor/systemd.ts launchScope (wf unit → task-runner → claude -p) → claude
 *    workflow-supervisor/resume-turn-runner.ts (claude -p --resume) → claude
 *    services/codex-app-server.js ×3 (rpc, side query, compaction) → codex
 *    list/codex/codex-credentials.writer.ts (`codex login`) → codex
 *    turn-supervisor/adapters/claude-sdk-adapter.ts (probe+invoke) → claude
 *    turn-supervisor/adapters/codex-cli-adapter.ts (probe+invoke) → codex
 *    turn-supervisor/adapters/extended-cli-adapter.ts (probe+invoke) → opencode
 *    list/opencode/opencode-models.provider.ts (`opencode models`) → opencode
 *    list/antigravity/antigravity-models-cli.client.ts (`agy models`) → antigravity
 *    websocket/shell-websocket.service.ts (provider PTY lifecycle) → selected harness
 *
 * C. Covered transitively (reach a guarded function, no own guard):
 *    websocket/chat-websocket.service.ts dispatch, routes/agent.js REST dispatch,
 *    routes/git.js commit-message dispatch, routes/commands.js,
 *    services/isolation/provider-cage-wiring.js (helper of the guarded callers),
 *    turn-supervisor/adapters/registry.ts + orchestrator.ts (go through the adapters),
 *    workflow-supervisor/task-runner.ts (runs inside the unit launchScope gates),
 *    hosted-vendor-adapter.ts + shared/vendor/vendor-runtime.js (HTTP only, no binary).
 *
 * D. Deliberately NOT guarded:
 *    git / shell / systemd / source-updater / MCP-server spawns (routes/agent.js,
 *      routes/git.js, routes/system.js, cli.js, project-clone, gitConfig,
 *      writer-lock, supervisor-lock, session-workspace-overlay, mcp-servers/*) —
 *      not provider harnesses.
 */

import {
  HARNESS_NOT_READY_ON_WINDOWS_CODE,
  HARNESS_NOT_READY_ON_WINDOWS_MESSAGE,
  RUN_PROVIDER_TO_HARNESS,
} from '../../../../shared/harness-availability.contract.js';
import { createNormalizedMessage } from '../../../shared/utils.js';
// eslint-disable-next-line boundaries/dependencies -- synchronous admission must read the durable recovery marker without importing the database barrel graph.
import { appConfigDb } from '../../database/repositories/app-config.js';
// eslint-disable-next-line boundaries/dependencies -- synchronous admission reads availability without the database barrel graph.
import { launchAvailabilityRefusal } from '../../harness-availability/harness-availability.service.js';

import { isHarnessLeased } from './lease.js';
import { sharedSpawnLedger } from './spawn-ledger.js';

const RECOVERY_BLOCK_PREFIX = 'harness_update_recovery_failed:';

/** A failed rollback is a persistent launch block until an operator repairs it. */
export function isHarnessRecoveryBlocked(harnessId, readConfig = appConfigDb.getStrict) {
  try {
    return readConfig(`${RECOVERY_BLOCK_PREFIX}${harnessId}`) === '1';
  } catch {
    // The permissive app-config read intentionally hides early-startup errors;
    // admission cannot. An unreadable durable recovery fence must fail closed.
    return true;
  }
}

/** Persists a fail-closed recovery marker across server restarts. */
export function markHarnessRecoveryBlocked(harnessId) {
  appConfigDb.set(`${RECOVERY_BLOCK_PREFIX}${harnessId}`, '1');
}

/** Test/repair seam; callers must only clear after independently verifying bytes. */
export function clearHarnessRecoveryBlocked(harnessId) {
  appConfigDb.set(`${RECOVERY_BLOCK_PREFIX}${harnessId}`, '');
}

/**
 * Run-registry provider id → the canonical harness id whose lease governs it.
 * ADR-258 D3: the ONE mapping, shared with the availability gates; it MUST
 * mirror the descriptor `runProviders` (asserted in the test).
 * @type {Readonly<Record<string,string>>}
 */
export { RUN_PROVIDER_TO_HARNESS };

/**
 * Harnesses whose boot reconcile (T-1871 §8) has not resolved yet. Spawns of
 * such a harness stay blocked until reconcile clears it.
 * @type {Set<string>}
 */
const reconcilePending = new Set();

/** Blocks spawns of `harnessId` until its boot reconcile resolves. */
export function markHarnessReconcilePending(harnessId) {
  reconcilePending.add(harnessId);
}

/** Lifts the reconcile block of `harnessId`. */
export function clearHarnessReconcilePending(harnessId) {
  reconcilePending.delete(harnessId);
}

const HARNESS_UPDATING = Object.freeze({ code: 'harness_updating', retryable: true });

/**
 * THE single admission path (T-1871 qa condition 2, ADR-258 C2): every spawn
 * guard — `refuseSpawnIfHarnessUpdating`, `assertHarnessNotUpdating`,
 * `beginHarnessLaunch` and the boolean form used by writer-less sites — ends
 * here. Returns null when a spawn of `runProviderId` is admitted, else the
 * typed refusal, checked in this order:
 *   1. availability (`harness_disabled` or `harness_not_ready_on_windows`, not retryable, or the retryable
 *      `harness_availability_unavailable`) — BEFORE the lease and the ledger;
 *   2. the harness is mid-update, recovery-blocked or not yet reconciled at
 *      boot (`harness_updating`, retryable).
 * Unknown run ids (no updatable harness, outside the body axis) are admitted.
 *
 * An ADMITTED spawn is noted in the durable spawn ledger BEFORE the caller
 * creates the child (the first spawn after an update success is fsynced). A
 * guard that admits twice for one launch (writer frame, then reservation)
 * counts twice: over-counting only ever asks for a data-loss acknowledgement
 * the owner might not strictly need, never the reverse. The ledger never
 * throws; a write failure marks the run unknown (= spawned).
 * @param {string} runProviderId
 * @returns {{ code: string, retryable: boolean } | null}
 */
export function admissionRefusal(runProviderId) {
  const availability = launchAvailabilityRefusal(runProviderId);
  if (availability) return availability;
  const harnessId = RUN_PROVIDER_TO_HARNESS[runProviderId];
  if (!harnessId) return null;
  const blocked = isHarnessLeased(harnessId)
    || reconcilePending.has(harnessId)
    || isHarnessRecoveryBlocked(harnessId);
  if (blocked) return HARNESS_UPDATING;
  sharedSpawnLedger().noteSpawn(harnessId);
  return null;
}

/**
 * Boolean form of {@link admissionRefusal}: true when the spawn must be refused.
 * @param {string} runProviderId
 * @returns {boolean}
 */
export function isSpawnBlockedForRunProvider(runProviderId) {
  return admissionRefusal(runProviderId) !== null;
}

/** User-facing (generic, retryable) refusal message. */
export function harnessUpdatingMessage(runProviderId) {
  return `The ${runProviderId} runtime is being updated right now. Please try again in a moment.`;
}

/** User-facing message for a typed admission refusal. */
export function admissionRefusalMessage(runProviderId, refusal) {
  if (refusal.code === HARNESS_NOT_READY_ON_WINDOWS_CODE) return HARNESS_NOT_READY_ON_WINDOWS_MESSAGE;
  if (refusal.code === 'harness_disabled') return `The ${runProviderId} runtime is turned off on this node.`;
  if (refusal.code === 'harness_availability_unavailable') {
    return 'Runtime availability cannot be read right now. Please try again in a moment.';
  }
  return harnessUpdatingMessage(runProviderId);
}

/**
 * The one call every spawn entry point makes. When admission refuses it sends a
 * terminal "complete" frame with the typed code and its `retryable` flag
 * through `writer` (if provided) and returns true so the caller can `return`
 * without spawning. Returns false (and does nothing) when the spawn is allowed.
 *
 * @param {string} runProviderId run-registry provider id of the spawn
 * @param {{ send?: (m: unknown) => void } | null | undefined} writer
 * @param {{ sessionId?: string|null, clientMsgId?: string|null }} [options]
 * @returns {boolean} true when the spawn was refused
 */
export function refuseSpawnIfHarnessUpdating(runProviderId, writer, options = {}) {
  const refusal = admissionRefusal(runProviderId);
  if (!refusal) {
    return false;
  }
  if (writer && typeof writer.send === 'function') {
    const clientMsgIdField = typeof options.clientMsgId === 'string' && options.clientMsgId
      ? { clientMsgId: options.clientMsgId }
      : {};
    writer.send(createNormalizedMessage({
      kind: 'complete',
      provider: runProviderId,
      sessionId: options.sessionId ?? null,
      exitCode: 1,
      success: false,
      code: refusal.code,
      retryable: refusal.retryable,
      error: admissionRefusalMessage(runProviderId, refusal),
      ...(refusal === HARNESS_UPDATING ? {} : { notStarted: true }),
      ...clientMsgIdField,
    }));
  }
  return true;
}

/**
 * UNREGISTERED-LAUNCH REGISTRY (T-1749 item 6 — qa-critic finding).
 *
 * The no-live-session gate reads `session-process-monitor.hasActiveRunForProviders`,
 * which only knows about runs that registered for the presence badge. Four launch
 * paths spawn a REAL harness binary without registering there — the managed
 * terminal (`isolation/managed-claude-launcher.ts`), the workflow resume-turn
 * runner, the codex app-server RPC/side-query/compaction children, and the
 * workflow systemd unit — so the gate was blind to them and an update could swap
 * bytes under a live child. These sites now bracket their child with
 * `beginHarnessLaunch()`, and the update service consults `hasLiveHarnessLaunch`
 * in addition to the presence registry. (The systemd unit outlives this process,
 * so it is covered by its own `systemctl` probe in the update service, not here.)
 *
 * A plain counter per RUN-PROVIDER id: no pids, no session ids, nothing to leak.
 * The release handle is idempotent, so the belt-and-braces `close`+`error`+
 * `finally` calls every spawn site already makes are safe.
 *
 * @type {Map<string, number>}
 */
const liveLaunches = new Map();

/**
 * Marks one live, unregistered launch of `runProviderId`. Returns the release
 * handle; call it exactly once per outcome path (idempotent).
 * @param {string} runProviderId
 * @returns {() => void}
 */
export function beginHarnessLaunch(runProviderId) {
  // This check and the reservation below are deliberately synchronous. The
  // updater takes the lease synchronously before it inspects liveLaunches, so
  // JavaScript cannot interleave a lease acquisition between these two steps.
  // Callers may use the earlier writer-friendly guard for UX, but this is the
  // authoritative admission seam immediately before child creation.
  assertHarnessNotUpdating(runProviderId);
  liveLaunches.set(runProviderId, (liveLaunches.get(runProviderId) ?? 0) + 1);
  let released = false;
  return function releaseHarnessLaunch() {
    if (released) return;
    released = true;
    const next = (liveLaunches.get(runProviderId) ?? 1) - 1;
    if (next > 0) liveLaunches.set(runProviderId, next);
    else liveLaunches.delete(runProviderId);
  };
}

/**
 * True when at least one unregistered launch of any of `runProviderIds` is live.
 * @param {Iterable<string>} runProviderIds
 * @returns {boolean}
 */
export function hasLiveHarnessLaunch(runProviderIds) {
  for (const id of runProviderIds) {
    if ((liveLaunches.get(id) ?? 0) > 0) return true;
  }
  return false;
}

/** Test hook: drop every tracked launch and reconcile block. Never used on the request path. */
export function _resetHarnessLaunches() {
  liveLaunches.clear();
  reconcilePending.clear();
}

/**
 * Throwing form of the guard for spawn sites that have NO websocket writer
 * (probes, supervisor adapters, managed terminal launcher, headless runners).
 * Callers surface the thrown error through their own error channel; the error
 * carries the same typed code and `retryable` flag as the frame
 * `refuseSpawnIfHarnessUpdating` sends.
 *
 * @param {string} runProviderId
 * @returns {void}
 * @throws {Error & { code: string, retryable: boolean }} when admission refuses
 */
export function assertHarnessNotUpdating(runProviderId) {
  const refusal = admissionRefusal(runProviderId);
  if (!refusal) {
    return;
  }
  const error = new Error(admissionRefusalMessage(runProviderId, refusal));
  error.code = refusal.code;
  error.retryable = refusal.retryable;
  if (refusal !== HARNESS_UPDATING) error.notStarted = true;
  throw error;
}
