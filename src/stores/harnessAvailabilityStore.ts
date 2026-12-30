/**
 * harnessAvailabilityStore — the one client store for the owner's node-wide
 * harness switch (ADR-258 K1, T-2231).
 *
 * Fed by `GET /api/harness-availability` (`{ enabled, default, revision }`),
 * refetched on the `{ kind: 'harness_availability_changed', revision }`
 * broadcast and on reconnect. The last good answer is kept in memory and in
 * localStorage, so a failed read (503 `harness_availability_unavailable`) or a
 * reload keeps the last known state (D8). Before any answer exists the store
 * reads "every harness enabled", which is what an absent server row means.
 *
 * `resolveHarness()` is the ONE client resolver (D7, M2). Nothing else may
 * default to a fixed harness; a guard test enforces that. Owner 2026-12-19
 * (T-2236): new work starts on the server default for every member, never on
 * the member's last-used agent; a pick inside a chat belongs to that chat.
 *
 * Scope: the body axis only (D10). Vendor keys, grants, history and the update
 * center never read this store.
 */
import { useSyncExternalStore } from 'react';

import {
  HARNESS_AVAILABILITY_CHANGED_KIND,
  HARNESS_AVAILABILITY_PATH,
  OWNER_TOGGLEABLE_HARNESS_IDS,
  deriveDefaultHarness,
  type BodyAxisId,
  type HarnessAvailabilityResponse,
} from '../../shared/harness-availability.contract';
import { HARNESS_CAPABILITIES } from '../../shared/harness-capabilities.contract';
import { authenticatedFetch } from '../utils/api';

/**
 * The label of a session row that has no stored provider. Such rows were
 * written when `claude` was the only harness, so this is a fact about old
 * data, not a default for new work. The guard allows the literal only here.
 */
export const LEGACY_SESSION_PROVIDER = 'claude';

const CACHE_KEY = 'harness-availability.last';

export type HarnessAvailabilitySource = 'initial' | 'cached' | 'live';

export type HarnessAvailabilitySnapshot = Readonly<{
  enabled: readonly BodyAxisId[];
  default: BodyAxisId | null;
  revision: number;
  /**
   * False only when the server says the owner has not chosen the default agent
   * yet (T-2237). An answer without the field reads as true: nothing to ask.
   */
  defaultConfirmed: boolean;
  /** Transport support is live-only: a prior server run may have used a different transport. */
  antigravityPermissionModes?: HarnessAvailabilityResponse['antigravityPermissionModes'];
  /** Harnesses a server on Windows cannot start yet; absent elsewhere. */
  notReadyOnWindows?: readonly BodyAxisId[];
  /** `initial` = no answer yet; `cached` = last answer from a previous load. */
  source: HarnessAvailabilitySource;
  /** Code of the last failed read, null after a good one. */
  error: string | null;
}>;

const INITIAL: HarnessAvailabilitySnapshot = Object.freeze({
  enabled: OWNER_TOGGLEABLE_HARNESS_IDS,
  default: deriveDefaultHarness(OWNER_TOGGLEABLE_HARNESS_IDS),
  revision: 0,
  defaultConfirmed: true,
  source: 'initial',
  error: null,
});

const isToggleable = (value: unknown): value is BodyAxisId =>
  typeof value === 'string' && OWNER_TOGGLEABLE_HARNESS_IDS.some((id) => id === value);

// Only accept a complete, non-empty list of distinct, matrix-supported choices.
// Salvaging a malformed list could turn it into a bypass-only transport.
function readTransportModes(value: unknown) {
  const supported = HARNESS_CAPABILITIES.antigravity.permissionModes;
  if (!Array.isArray(value) || !value.length || value.length > supported.length) return undefined;
  const modes = supported.filter((mode) => value.includes(mode));
  return modes.length === value.length ? modes : undefined;
}

/**
 * Strict read of a GET / PUT / 409 body: closed ids, at least one enabled
 * (D9 `last_enabled`), a default that is null or enabled, a safe revision.
 * `enabled` comes back in axis order. `defaultConfirmed` is false only when
 * the body says so explicitly.
 */
export function parseHarnessAvailabilityResponse(body: unknown): HarnessAvailabilityResponse | null {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null;
  const { enabled, default: fallback, revision, defaultConfirmed, notReadyOnWindows, antigravityPermissionModes } = body as Record<string, unknown>;
  if (!Array.isArray(enabled) || enabled.length === 0 || !enabled.every(isToggleable)) return null;
  if (fallback !== null && !(isToggleable(fallback) && enabled.includes(fallback))) return null;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) return null;
  const modes = readTransportModes(antigravityPermissionModes);
  return {
    ...(modes && { antigravityPermissionModes: modes }),
    enabled: OWNER_TOGGLEABLE_HARNESS_IDS.filter((id) => enabled.includes(id)),
    default: fallback,
    revision,
    defaultConfirmed: defaultConfirmed !== false,
    ...(Array.isArray(notReadyOnWindows) ? { notReadyOnWindows: notReadyOnWindows.filter(isToggleable) } : {}),
  };
}

function readCache(): HarnessAvailabilitySnapshot {
  try {
    const raw = window.localStorage.getItem(CACHE_KEY);
    const parsed = raw ? parseHarnessAvailabilityResponse(JSON.parse(raw)) : null;
    return parsed ? { ...parsed, antigravityPermissionModes: undefined, source: 'cached', error: null } : INITIAL;
  } catch {
    return INITIAL;
  }
}

function writeCache(response: HarnessAvailabilityResponse): void {
  try {
    window.localStorage.setItem(CACHE_KEY, JSON.stringify({ ...response, antigravityPermissionModes: undefined }));
  } catch { /* the in-memory copy still serves this tab */ }
}

let snapshot: HarnessAvailabilitySnapshot = typeof window === 'undefined' ? INITIAL : readCache();
let inFlight: Promise<HarnessAvailabilitySnapshot> | null = null;
const listeners = new Set<() => void>();

function publish(next: HarnessAvailabilitySnapshot): void {
  snapshot = next;
  listeners.forEach((listener) => listener());
}

/** Applies an answer from the server (GET, PUT or the 409 body). */
export function applyHarnessAvailabilityResponse(body: unknown): boolean {
  const parsed = parseHarnessAvailabilityResponse(body);
  if (!parsed) return false;
  writeCache(parsed);
  publish({ ...parsed, source: 'live', error: null });
  return true;
}

async function errorCode(response: Response): Promise<string> {
  try {
    const body = await response.json() as { error?: { code?: unknown } | string; code?: unknown };
    const code = typeof body.error === 'object' ? body.error?.code : body.code ?? body.error;
    return typeof code === 'string' && code ? code : `http_${response.status}`;
  } catch {
    return `http_${response.status}`;
  }
}

async function fetchOnce(): Promise<HarnessAvailabilitySnapshot> {
  // A save or conflict may publish while either the request or its body is
  // pending. Compare identities, not revisions: a fresh GET must still be
  // able to replace a higher cache revision after a server reset.
  const startedWith = snapshot;
  try {
    const response = await authenticatedFetch(HARNESS_AVAILABILITY_PATH);
    const body = response.ok ? await response.json() : null;
    if (snapshot !== startedWith || applyHarnessAvailabilityResponse(body)) return snapshot;
    const error = response.ok ? 'invalid_response' : await errorCode(response);
    if (snapshot === startedWith) publish({ ...snapshot, error });
  } catch {
    if (snapshot === startedWith) publish({ ...snapshot, error: 'network' });
  }
  return snapshot;
}

/** GET the current answer; concurrent callers share one request. */
export function refreshHarnessAvailability(): Promise<HarnessAvailabilitySnapshot> {
  inFlight ??= fetchOnce().finally(() => { inFlight = null; });
  return inFlight;
}

function readFrame(raw: unknown): { kind?: unknown; revision?: unknown } | null {
  if (typeof raw === 'string') {
    // Cheap pre-check: most frames are stream deltas and must not be parsed twice.
    if (!raw.includes(HARNESS_AVAILABILITY_CHANGED_KIND)) return null;
    try { return JSON.parse(raw) as { kind?: unknown }; } catch { return null; }
  }
  return raw && typeof raw === 'object' ? raw as { kind?: unknown } : null;
}

/**
 * Handles one WebSocket frame. Returns true when it was the availability
 * broadcast; a revision other than the held one triggers a refetch.
 */
export function ingestHarnessAvailabilityFrame(raw: unknown): boolean {
  const frame = readFrame(raw);
  if (frame?.kind !== HARNESS_AVAILABILITY_CHANGED_KIND) return false;
  // A read started before this frame can miss its update. Recheck after
  // that read settles; a burst of frames shares the follow-up request.
  const refreshIfChanged = () => {
    if (frame.revision !== snapshot.revision || snapshot.source !== 'live') void refreshHarnessAvailability();
  };
  if (inFlight) void inFlight.then(refreshIfChanged);
  else refreshIfChanged();
  return true;
}

/**
 * The harness for new work: the server default if enabled, else the first
 * enabled harness in body-axis order (claude first). `chatChoice` is a pick made
 * inside one new chat; it wins only for that chat and only while enabled.
 */
export function resolveNewWorkHarness(chatChoice: string | null = null): BodyAxisId {
  return deriveDefaultHarness(snapshot.enabled, chatChoice, snapshot.default)
    ?? OWNER_TOGGLEABLE_HARNESS_IDS[0];
}

/**
 * The one client resolver (D7): the session's own provider when there is a
 * session (its engine stays pinned, ADR-088), otherwise {@link resolveNewWorkHarness}.
 */
export function resolveHarness(sessionProvider?: string | null): string {
  return sessionProvider || resolveNewWorkHarness();
}

/** True when the owner switched this harness off (ids outside the switch: false). */
export function isHarnessSwitchedOff(
  id: string | null | undefined,
  enabled: readonly string[] = snapshot.enabled,
): boolean {
  return isToggleable(id) && !enabled.includes(id);
}

/** True when a picker may offer this id for new work as far as the switch goes. */
export function isHarnessOffered(id: string, enabled: readonly string[] = snapshot.enabled): boolean {
  return !isHarnessSwitchedOff(id, enabled);
}

export function getHarnessAvailabilitySnapshot(): HarnessAvailabilitySnapshot {
  return snapshot;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

const getServerSnapshot = () => INITIAL;

/** Reactive snapshot for components. */
export function useHarnessAvailabilitySnapshot(): HarnessAvailabilitySnapshot {
  return useSyncExternalStore(subscribe, getHarnessAvailabilitySnapshot, getServerSnapshot);
}

/**
 * Reactive {@link resolveNewWorkHarness}: re-resolves when the server answer
 * changes. Pass a chat-local pick to resolve that one first.
 */
export function useResolvedNewWorkHarness(chatChoice: string | null = null): BodyAxisId {
  const resolve = () => resolveNewWorkHarness(chatChoice);
  return useSyncExternalStore(subscribe, resolve, () => resolveNewWorkHarness());
}

/** Tests only: back to the start state; `keepCache` simulates a reload. */
export function __resetHarnessAvailabilityStore(options: { keepCache?: boolean } = {}): void {
  if (!options.keepCache) {
    try { window.localStorage.removeItem(CACHE_KEY); } catch { /* ignore */ }
  }
  inFlight = null;
  snapshot = options.keepCache ? readCache() : INITIAL;
  listeners.forEach((listener) => listener());
}
