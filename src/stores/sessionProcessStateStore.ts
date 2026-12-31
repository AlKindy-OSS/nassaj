/**
 * Global session process-state store (frozen-session indicator).
 *
 * The server monitors each in-flight provider run's child process via /proc
 * and broadcasts `kind: 'status', text: 'process_state'` messages over the
 * session WebSocket (primary socket + read-only mirrors). A single listener
 * (AppContent) feeds those messages into this module-level map so any
 * component — sidebar rows, the chat header, the status spinner — can
 * subscribe per sessionId without prop drilling.
 *
 * States:
 *  - 'running': the child process is alive and schedulable.
 *  - 'frozen':  the child process was stopped externally (kill -STOP → 'T').
 *  - 'idle':    no live process for the session (turn finished) — stored as
 *               absence so the map only holds genuinely active sessions.
 *
 * B-269 — SECOND feed: the `process_state` stream above only ever reaches a
 * session's primary socket and its registered read-only mirrors, and a mirror is
 * registered when the client OPENS that session. So this store used to know the
 * state of the currently-open conversation and nothing else, while the presence
 * badge counted every running conversation globally — "5 active", one Running
 * badge. The presence snapshot now carries a `runningSessions` list (already
 * filtered to what the recipient may see) which `reconcilePresenceProcessStates`
 * folds in, so sidebar badges and project busy dots light up for sessions this
 * client has never opened.
 */

import { useSyncExternalStore } from 'react';

export type SessionProcessState = 'running' | 'frozen' | 'idle';

const VALID_STATES: ReadonlySet<string> = new Set(['running', 'frozen', 'idle']);

const states = new Map<string, SessionProcessState>();
/** Epoch that supplied an authoritative direct session verdict. */
const authorityEpochs = new Map<string, number>();
// B-2301: use the server event time, never the receipt time of a late frame.
const runningSince = new Map<string, number>();
const liveAgents = new Map<string, Set<symbol>>();

/** The open card owns this evidence only for the lifetime of its running rows. */
export function registerLiveSessionAgents(sessionId: string): () => void {
  const sources = liveAgents.get(sessionId) ?? new Set<symbol>();
  const token = Symbol();
  sources.add(token);
  liveAgents.set(sessionId, sources);
  if (sources.size === 1) emitChange();
  return () => {
    sources.delete(token);
    if (sources.size || liveAgents.get(sessionId) !== sources) return;
    liveAgents.delete(sessionId);
    emitChange();
  };
}

/** A live agent can outlast its coordinator's reply. */
export function hasLiveSessionAgents(sessionId: string): boolean {
  return liveAgents.has(sessionId);
}

/** Untimed hints and previous connection attempts cannot displace a terminal result. */
export function hasRunningSessionAfter(sessionId: string, outcomeAt: number): boolean {
  return isSessionProcessStateAuthoritative(sessionId)
    && states.get(sessionId) === 'running'
    && (runningSince.get(sessionId) ?? 0) > outcomeAt;
}

/** Current WebSocket attempt. A new attempt invalidates every old verdict. */
let connectionEpoch = 0;
let epochSequence = 0;
const listeners = new Set<() => void>();

/**
 * Session ids whose entry was last written by a presence snapshot (B-269).
 *
 * Provenance matters because presence is NOT omniscient: a run whose writer has
 * no authenticated userId is never registered in presence at all, yet still
 * broadcasts `process_state` through its mirrors. Reconciliation therefore
 * prunes only ids presence itself put here — never an id the mirror stream owns
 * — so the two feeds compose instead of erasing each other.
 */
const presenceOwned = new Set<string>();

/**
 * Session id -> DB project id (B-1431), filled only by
 * `reconcilePresenceProcessStates` — the direct mirror stream (`setSessionProcessState`)
 * has no project context to offer. Cleared whenever the session goes idle (either
 * path) and on identity reset, so it never outlives the `states` entry it describes.
 */
const projectIdBySession = new Map<string, string | null>();

function emitChange(): void {
  for (const listener of listeners) {
    listener();
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Raw subscription to any change in the store, for callers outside React's
 * useSyncExternalStore (and for asserting that a snapshot which changes nothing
 * stays silent — every emit re-reads every subscribed sidebar row).
 */
export { subscribe as subscribeSessionProcessState };

/** Updates a session's process state; 'idle' clears the entry. */
export function setSessionProcessState(
  sessionId: string,
  state: string,
  options: { epoch?: number; authoritative?: boolean; timestamp?: unknown } = {},
): void {
  if (!sessionId || !VALID_STATES.has(state)) {
    return;
  }
  if (options.epoch !== undefined && options.epoch !== connectionEpoch) {
    return;
  }
  // A direct session frame now owns this hint. A later presence snapshot that
  // never listed this mirror-only run must not prune it by absence.
  presenceOwned.delete(sessionId);
  let changed = false;
  // Local callers historically omitted options; those writes are explicit
  // verdicts too. Callers that are only seeding a tentative hint must opt out.
  const authoritative = options.authoritative !== false;
  if (authoritative && authorityEpochs.get(sessionId) !== connectionEpoch) {
    authorityEpochs.set(sessionId, connectionEpoch);
    changed = true;
  }
  const stamp = typeof options.timestamp === 'string' ? Date.parse(options.timestamp) : NaN;
  if (state !== 'running') {
    runningSince.delete(sessionId);
  } else if (authoritative && stamp > (runningSince.get(sessionId) ?? 0)) {
    runningSince.set(sessionId, stamp);
    changed = true;
  }
  if (state === 'idle') {
    changed = states.delete(sessionId) || changed;
    // A presence-known projectId must not survive the run it described.
    projectIdBySession.delete(sessionId);
  } else {
    if (states.get(sessionId) !== state) {
      states.set(sessionId, state as SessionProcessState);
      changed = true;
    }
  }
  if (changed) emitChange();
}

/** Starts a socket attempt: keep the last live hint, invalidate all old authority. */
export function beginSessionProcessConnectionEpoch(): number {
  connectionEpoch = ++epochSequence;
  runningSince.clear();
  if (authorityEpochs.size === 0 && !liveAgents.size) return connectionEpoch;
  liveAgents.clear();
  authorityEpochs.clear();
  emitChange();
  return connectionEpoch;
}

/** A close makes this attempt's direct verdicts stale before backoff reconnects. */
export function invalidateSessionProcessAuthority(epoch: number): void {
  if (epoch !== connectionEpoch || (authorityEpochs.size === 0 && !liveAgents.size)) return;
  runningSince.clear();
  liveAgents.clear();
  authorityEpochs.clear();
  emitChange();
}

/** Clears all process states when the authenticated WebSocket identity changes. */
export function resetSessionProcessStates(): void {
  connectionEpoch = ++epochSequence;
  if (
    states.size === 0
    && presenceOwned.size === 0
    && authorityEpochs.size === 0
    && liveAgents.size === 0
    && projectIdBySession.size === 0
  ) {
    return;
  }
  states.clear();
  runningSince.clear();
  liveAgents.clear();
  presenceOwned.clear();
  authorityEpochs.clear();
  projectIdBySession.clear();
  emitChange();
}

if (typeof window !== 'undefined') {
  window.addEventListener('auth:identity-changing', resetSessionProcessStates);
}

/**
 * B-269: folds one presence snapshot's `runningSessions` list into the store.
 *
 * The list is authoritative for the runs presence knows about: every entry is
 * written, and any id presence previously wrote but no longer lists is cleared
 * (its run ended). Ids owned by the mirror stream alone are left untouched — see
 * `presenceOwned`.
 *
 * @param entries - Session ids with their server-observed process state.
 */
export function reconcilePresenceProcessStates(
  entries: ReadonlyArray<{ sessionId: string; state: SessionProcessState; projectId?: string | null }>,
): void {
  let changed = false;
  const seen = new Set<string>();

  for (const { sessionId, state, projectId = null } of entries) {
    if (!sessionId || state === 'idle') {
      continue;
    }
    if (state !== 'running') runningSince.delete(sessionId);
    seen.add(sessionId);
    presenceOwned.add(sessionId);
    if (authorityEpochs.get(sessionId) !== connectionEpoch) {
      authorityEpochs.set(sessionId, connectionEpoch);
      changed = true;
    }
    if (states.get(sessionId) !== state) {
      states.set(sessionId, state);
      changed = true;
    }
    if (projectIdBySession.get(sessionId) !== projectId) {
      projectIdBySession.set(sessionId, projectId);
      // A projectId-only change (the session's live state stays the same) must
      // still notify — the project rollup depends on it.
      changed = true;
    }
  }

  for (const sessionId of [...presenceOwned]) {
    if (seen.has(sessionId)) {
      continue;
    }
    presenceOwned.delete(sessionId);
    authorityEpochs.delete(sessionId);
    runningSince.delete(sessionId);
    projectIdBySession.delete(sessionId);
    if (states.delete(sessionId)) {
      changed = true;
    }
  }

  if (changed) {
    emitChange();
  }
}

/**
 * Non-reactive: session ids currently attributed to `projectId` (running or
 * frozen) per the presence feed. Used by the project busy-dot rollup to reach
 * sessions it never loaded a row for (B-1431).
 */
export function getProcessStateSessionIdsForProject(projectId: string | null): string[] {
  if (!projectId) return [];
  const ids: string[] = [];
  for (const sessionId of states.keys()) {
    if (projectIdBySession.get(sessionId) === projectId) {
      ids.push(sessionId);
    }
  }
  return ids;
}

/**
 * Non-reactive read of a session's current process state (null when idle or
 * unknown). Used by transition detectors that need the previous state before
 * applying an update, without subscribing.
 */
export function getSessionProcessState(sessionId?: string | null): SessionProcessState | null {
  return sessionId ? (states.get(sessionId) ?? null) : null;
}

/** True only after a direct verdict for this session in the current socket epoch. */
export function isSessionProcessStateAuthoritative(sessionId?: string | null): boolean {
  return Boolean(sessionId) && authorityEpochs.get(sessionId as string) === connectionEpoch;
}

/**
 * Reactive process state for one session. Returns null when the session has
 * no live process (idle/unknown) so callers can simply hide the badge.
 */
export function useSessionProcessState(sessionId?: string | null): SessionProcessState | null {
  return useSyncExternalStore(subscribe, () =>
    sessionId ? (states.get(sessionId) ?? null) : null,
  );
}

/**
 * The epoch itself changes even if disconnect and renewed authority are
 * batched into one render. A boolean alone loses that transition.
 */
export function useSessionProcessAuthorityEpoch(sessionId?: string | null): number | null {
  return useSyncExternalStore(subscribe, () =>
    isSessionProcessStateAuthoritative(sessionId) ? connectionEpoch : null);
}

/** Reactive authority bit paired with `useSessionProcessState`. */
export function useSessionProcessStateAuthority(sessionId?: string | null): boolean {
  return useSyncExternalStore(
    subscribe,
    () => isSessionProcessStateAuthoritative(sessionId),
  );
}

/**
 * Project-level rollup: true while ANY of the given session ids has a live
 * 'running' process. Drives the busy dot next to a project's name in the
 * sidebar; clears automatically when the last run goes idle ('idle' deletes
 * the entry, see setSessionProcessState). 'frozen' deliberately does not
 * count — a paused process is not "working"; it has its own rollup below.
 */
export function useAnySessionProcessing(
  sessionIds: ReadonlyArray<string | null | undefined>,
): boolean {
  return useSyncExternalStore(subscribe, () =>
    sessionIds.some((id) => Boolean(id)
      && states.get(id as string) === 'running'
      && authorityEpochs.get(id as string) === connectionEpoch),
  );
}

/**
 * Project-level rollup for frozen sessions (B-824).
 *
 * Without it the project dot was structurally blind to `kill -STOP`: a project
 * whose only live session is frozen showed NOTHING beside its name while the
 * session's own row showed amber. A frozen run is not "working", but it is the
 * one state that never ends on its own — it is exactly what a rollup is for.
 */
export function useAnySessionFrozen(
  sessionIds: ReadonlyArray<string | null | undefined>,
): boolean {
  return useSyncExternalStore(subscribe, () =>
    sessionIds.some((id) => Boolean(id)
      && states.get(id as string) === 'frozen'
      && authorityEpochs.get(id as string) === connectionEpoch),
  );
}

/**
 * Stable snapshot of running session ids — rebuilt only when the store
 * changes. We cache one Set instance and reuse it between getSnapshot calls
 * so that useSyncExternalStore's referential equality check (`Object.is`)
 * doesn't trigger spurious re-renders every render cycle.
 */
let cachedRunningSet: ReadonlySet<string> = new Set<string>();

function buildRunningSet(): ReadonlySet<string> {
  const next = new Set<string>();
  for (const [id, state] of states) {
    if (state === 'running') {
      next.add(id);
    }
  }
  // Reuse the previous instance when the content is identical to avoid
  // breaking referential equality inside useSyncExternalStore.
  if (next.size === cachedRunningSet.size) {
    let same = true;
    for (const id of next) {
      if (!cachedRunningSet.has(id)) {
        same = false;
        break;
      }
    }
    if (same) {
      return cachedRunningSet;
    }
  }
  cachedRunningSet = next;
  return cachedRunningSet;
}

/**
 * Returns the current snapshot of all session ids whose process state is
 * 'running'. The returned Set reference is stable across renders as long as
 * the running set does not change — safe to use as a useMemo dependency.
 *
 * Used by PresencePanel to map running sessions → projects for the
 * active-conversations tooltip.
 */
export function useRunningSessionIds(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, buildRunningSet);
}
