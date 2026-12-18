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
 * read the member's `selected-provider` key or default to a fixed harness; a
 * guard test enforces that. The stored member choice is never rewritten: it is
 * resolved on every read, so re-enabling a harness brings the choice back.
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
import { authenticatedFetch } from '../utils/api';

/** The member's own harness choice (written by the pickers, read only here). */
export const MEMBER_HARNESS_CHOICE_KEY = 'selected-provider';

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
  /** `initial` = no answer yet; `cached` = last answer from a previous load. */
  source: HarnessAvailabilitySource;
  /** Code of the last failed read, null after a good one. */
  error: string | null;
}>;

const INITIAL: HarnessAvailabilitySnapshot = Object.freeze({
  enabled: OWNER_TOGGLEABLE_HARNESS_IDS,
  default: deriveDefaultHarness(OWNER_TOGGLEABLE_HARNESS_IDS),
  revision: 0,
  source: 'initial',
  error: null,
});

const isToggleable = (value: unknown): value is BodyAxisId =>
  typeof value === 'string' && OWNER_TOGGLEABLE_HARNESS_IDS.some((id) => id === value);

/**
 * Strict read of a GET / PUT / 409 body: closed ids, at least one enabled
 * (D9 `last_enabled`), a default that is null or enabled, a safe revision.
 * `enabled` comes back in axis order.
 */
export function parseHarnessAvailabilityResponse(body: unknown): HarnessAvailabilityResponse | null {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null;
  const { enabled, default: fallback, revision } = body as Record<string, unknown>;
  if (!Array.isArray(enabled) || enabled.length === 0 || !enabled.every(isToggleable)) return null;
  if (fallback !== null && !(isToggleable(fallback) && enabled.includes(fallback))) return null;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) return null;
  return {
    enabled: OWNER_TOGGLEABLE_HARNESS_IDS.filter((id) => enabled.includes(id)),
    default: fallback,
    revision,
  };
}

function readCache(): HarnessAvailabilitySnapshot {
  try {
    const raw = window.localStorage.getItem(CACHE_KEY);
    const parsed = raw ? parseHarnessAvailabilityResponse(JSON.parse(raw)) : null;
    return parsed ? { ...parsed, source: 'cached', error: null } : INITIAL;
  } catch {
    return INITIAL;
  }
}

function writeCache(response: HarnessAvailabilityResponse): void {
  try {
    window.localStorage.setItem(CACHE_KEY, JSON.stringify(response));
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
  try {
    const response = await authenticatedFetch(HARNESS_AVAILABILITY_PATH);
    if (response.ok && applyHarnessAvailabilityResponse(await response.json())) return snapshot;
    const error = response.ok ? 'invalid_response' : await errorCode(response);
    publish({ ...snapshot, error });
  } catch {
    publish({ ...snapshot, error: 'network' });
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
  if (frame.revision !== snapshot.revision || snapshot.source !== 'live') void refreshHarnessAvailability();
  return true;
}

/** The member's stored choice; the only read of that key in the client. */
export function readMemberHarnessChoice(): string | null {
  try {
    return window.localStorage.getItem(MEMBER_HARNESS_CHOICE_KEY);
  } catch {
    return null;
  }
}

/**
 * The harness for new work: the member's choice if enabled, else the node
 * default, else the first enabled harness. Pass `null` to skip the choice.
 */
export function resolveNewWorkHarness(memberChoice: string | null = readMemberHarnessChoice()): BodyAxisId {
  return deriveDefaultHarness(snapshot.enabled, memberChoice, snapshot.default)
    ?? OWNER_TOGGLEABLE_HARNESS_IDS[0];
}

/**
 * The one client resolver (D7): the session's own provider when there is a
 * session, otherwise {@link resolveNewWorkHarness}.
 */
export function resolveHarness(sessionProvider?: string | null, memberChoice?: string | null): string {
  return sessionProvider || resolveNewWorkHarness(memberChoice === undefined ? readMemberHarnessChoice() : memberChoice);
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

/** Store changes plus another tab writing the member's choice. */
function subscribeWithChoice(listener: () => void): () => void {
  const unsubscribe = subscribe(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key === MEMBER_HARNESS_CHOICE_KEY) listener();
  };
  window.addEventListener('storage', onStorage);
  return () => {
    unsubscribe();
    window.removeEventListener('storage', onStorage);
  };
}

/**
 * Reactive {@link resolveNewWorkHarness}: re-resolves when the answer changes
 * or another tab writes the member's choice. Pass a choice to resolve that one
 * instead of the stored one.
 */
export function useResolvedNewWorkHarness(memberChoice?: string | null): BodyAxisId {
  const resolve = () => resolveNewWorkHarness(memberChoice === undefined ? readMemberHarnessChoice() : memberChoice);
  return useSyncExternalStore(subscribeWithChoice, resolve, () => resolveNewWorkHarness(null));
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
