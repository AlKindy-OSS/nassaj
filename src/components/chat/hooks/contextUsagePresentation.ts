// Claude's operator policy (owner 2026-10-15): fixed counts, capped to a fraction of a known
// smaller window so a 200K model still alerts before its native auto-compact.
export const COMPACT_ALERT_TOKENS = 400_000;
export const CLOSE_ALERT_TOKENS = 600_000;
const COMPACT_WINDOW_FRACTION = 0.75;
const CLOSE_WINDOW_FRACTION = 0.9;

/** Effective Claude compact/close alert thresholds; an unknown window keeps the fixed counts. */
export function claudeAlertThresholds(windowTokens: number | null = null): { compact: number; close: number } {
  if (windowTokens === null || !Number.isFinite(windowTokens) || windowTokens <= 0) {
    return { compact: COMPACT_ALERT_TOKENS, close: CLOSE_ALERT_TOKENS };
  }
  return {
    compact: Math.min(COMPACT_ALERT_TOKENS, Math.floor(windowTokens * COMPACT_WINDOW_FRACTION)),
    close: Math.min(CLOSE_ALERT_TOKENS, Math.floor(windowTokens * CLOSE_WINDOW_FRACTION)),
  };
}

/** Validated display values; transcript input is surfaced as a ring estimate when no live
 *  observation is available, but is never presented as current native-context occupancy. */
export function contextUsagePresentation(usage: Record<string, unknown> | null, provider: string, sessionId: string | null, modelId: string | null) {
  const candidate = usage?.contextSnapshot;
  const snapshot = candidate && typeof candidate === 'object' ? candidate as Record<string, unknown> : null;
  const identityValid = snapshot?.version === 1 && snapshot.provider === provider
    && Boolean(sessionId && modelId) && snapshot.sessionId === sessionId && snapshot.modelId === modelId
    && typeof snapshot.source === 'string' && snapshot.source.length > 0;
  const valid = identityValid
    && typeof snapshot?.observedAt === 'string' && Number.isFinite(Date.parse(snapshot?.observedAt as string));
  const current = valid && snapshot?.usageKind === 'native_reported_context';
  // A transcript snapshot (observedAt absent) whose usageKind is last_request_input carries
  // the last request's input tokens — the best available context-size estimate for past sessions.
  const transcriptEstimate = identityValid && !valid && snapshot?.usageKind === 'last_request_input';
  // B-1998: a live Claude last-request input is shown as an estimate only against a known window.
  const liveEstimate = valid && provider === 'claude' && snapshot?.usageKind === 'last_request_input'
    && positiveCount(snapshot?.windowTokens) !== null;
  // B-1803 / B-1356: a preserved (stale) reading may over-state, never under-state.
  const stale = liveEstimate || ((current || transcriptEstimate) && snapshot?.stale === true);
  const nativeUsed = current || transcriptEstimate || liveEstimate ? finiteCount(snapshot?.usedTokens) : null;
  const liveInput = stale ? finiteCount(snapshot?.liveInputTokens) : null;
  const used = nativeUsed !== null && liveInput !== null ? Math.max(nativeUsed, liveInput) : nativeUsed;
  const window = valid || transcriptEstimate ? positiveCount(snapshot?.windowTokens) : null;
  const native = valid ? positiveCount(snapshot?.nativeCompactTokens) : null;
  const suppliedProposed = valid ? positiveCount(snapshot?.proposedCompactTokens) : null;
  const claude = provider === 'claude' && valid ? claudeAlertThresholds(window) : null;
  const proposed = claude ? claude.compact
    : native !== null && suppliedProposed === Math.floor(native * 0.6) ? suppliedProposed : null;
  return {
    used, window, native, proposed,
    awaitingMeasurement: provider === 'codex' && snapshot?.sessionId === sessionId && snapshot?.provider === provider
      && snapshot?.invalidatedBy === 'compact_boundary' && snapshot.usageKind === 'unknown',
    lastInput: valid && snapshot?.usageKind === 'last_request_input' ? finiteCount(snapshot?.usedTokens) : null,
    cumulative: finiteCount(usage?.cumulativeUsed),
    newSession: claude ? claude.close : null,
    source: valid ? snapshot?.source as string : null,
    stale,
  };
}

function finiteCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function positiveCount(value: unknown): number | null {
  const count = finiteCount(value);
  return count !== null && count > 0 ? count : null;
}

const hasObservedAt = (snapshot: Record<string, unknown>) =>
  typeof snapshot.observedAt === 'string' && Number.isFinite(Date.parse(snapshot.observedAt));

/** B-1803 native reading, or B-1997 transcript estimate (history hydration, no observedAt). */
const isPreservableReading = (snapshot: Record<string, unknown>) => snapshot.provider === 'claude'
  && (snapshot.usageKind === 'native_reported_context' ? hasObservedAt(snapshot)
    : snapshot.usageKind === 'last_request_input' && snapshot.observedAt == null);

/**
 * B-1803: whether an incoming live Claude snapshot must keep the previous reading.
 * Model-switch rule: only result-path snapshots (native readings, failed reads, invalidations)
 * carry the picker alias, so only those are compared with the preserved reading's modelId.
 * A live `last_request_input` carries the native id of the same model and is never a switch.
 * Explicit invalidations (`invalidatedBy`, or the legacy null-model `unknown` reset) clear.
 */
function keepsNativeReading(previous: Record<string, unknown>, incoming: Record<string, unknown>) {
  if (!isPreservableReading(previous)) return false;
  if (incoming.usageKind === 'native_reported_context' || incoming.invalidatedBy) return false;
  if (incoming.usageKind === 'last_request_input') return true;
  return incoming.usageKind === 'unknown' && incoming.modelId != null && incoming.modelId === previous.modelId;
}

/** Previous preserved reading, marked stale, carrying the latest live last-request input. */
function staleReading(previous: Record<string, unknown>, incoming: Record<string, unknown>) {
  const liveInputTokens = incoming.usageKind === 'last_request_input'
    ? finiteCount(incoming.usedTokens) : finiteCount(previous.liveInputTokens);
  return { ...previous, stale: true, liveInputTokens };
}

/** Apply a confirmed compaction without borrowing the browser clock or reviving the old reading. */
export function afterCodexCompact(current: Record<string, unknown> | null, sessionId: string,
  usage: Record<string, unknown> | null, completedAt?: string) {
  const previous = current?.contextSnapshot as Record<string, unknown> | undefined;
  const next = usage?.contextSnapshot as Record<string, unknown> | undefined;
  const matching = previous?.provider === 'codex' && previous.sessionId === sessionId;
  // A server-verified sample may precede RPC completion. Only the no-sample fallback uses the cutoff.
  const cutoff = typeof completedAt === 'string' && Number.isFinite(Date.parse(completedAt)) ? completedAt : null;
  if (next?.provider === 'codex' && next.sessionId === sessionId && next.usageKind === 'native_reported_context'
    && hasObservedAt(next)) {
    return newestContextUsage(current, usage);
  }
  if (matching && cutoff && hasObservedAt(previous) && Date.parse(previous.observedAt as string) > Date.parse(cutoff)) {
    return current;
  }
  return {
    contextSnapshot: {
      version: 1, provider: 'codex', sessionId, modelId: matching ? previous.modelId : null,
      source: 'codex.compact', usageKind: 'unknown', invalidatedBy: 'compact_boundary',
      observedAt: cutoff ?? (matching ? previous.observedAt : null), usedTokens: null, windowTokens: null,
    },
  };
}

/** Ignore reordered native events for the same identity; null explicitly clears a session. */
function newestContextOnly(current: Record<string, unknown> | null, incoming: Record<string, unknown> | null, origin: 'event' | 'hydration' = 'event') {
  if (!current || !incoming) return incoming;
  const a = current.contextSnapshot as Record<string, unknown> | undefined;
  const b = incoming.contextSnapshot as Record<string, unknown> | undefined;
  if (!a || !b || a.sessionId !== b.sessionId || a.provider !== b.provider) return incoming;
  // A delayed history request is not evidence that a live measurement expired.
  if (origin === 'hydration' && (a.usageKind === 'native_reported_context' || a.usageKind === 'unknown')
    && hasObservedAt(a)) return current;
  const previousTime = typeof a.observedAt === 'string' ? Date.parse(a.observedAt) : NaN;
  const incomingTime = typeof b.observedAt === 'string' ? Date.parse(b.observedAt) : NaN;
  if (a.provider === 'codex' && a.invalidatedBy === 'compact_boundary'
    && (!Number.isFinite(incomingTime) || incomingTime <= previousTime)) return current;
  if (Number.isFinite(previousTime) && Number.isFinite(incomingTime) && incomingTime < previousTime) return current;
  return origin === 'event' && keepsNativeReading(a, b) ? { ...incoming, contextSnapshot: staleReading(a, b) } : incoming;
}

/** Validate one inclusive cache observation without merging counters or inventing time. */
export function cacheUsagePresentation(usage: Record<string, unknown> | null, provider: string, sessionId: string | null, modelId: string | null) {
  const snapshot = usage?.cacheSnapshot as Record<string, unknown> | null | undefined;
  const valid = snapshot?.version === 1 && Boolean(sessionId && modelId)
    && snapshot.provider === provider && snapshot.sessionId === sessionId && snapshot.modelId === modelId
    && typeof snapshot.source === 'string' && snapshot.source.trim().length > 0
    && ['last_request', 'turn', 'session'].includes(String(snapshot.scope));
  const input = valid ? finiteCount(snapshot?.inputTokens) : null;
  const read = valid ? finiteCount(snapshot?.cacheReadTokens) : null;
  const ratio = input !== null && input > 0 && read !== null && read <= input ? read / input : null;
  const observedAt = valid && typeof snapshot?.observedAt === 'string' && Number.isFinite(Date.parse(snapshot.observedAt)) ? snapshot.observedAt : null;
  return { input, read, ratio, observedAt, provider: valid ? provider : null, scope: valid ? String(snapshot?.scope) : null,
    source: valid ? String(snapshot?.source) : null, historical: valid && snapshot?.transport === 'history',
    state: ratio !== null ? 'valid' : input === 0 && read === 0 ? 'empty' : 'unknown' };
}

/** Preserve independent cache observations across context-only and late history updates. */
export function newestContextUsage(current: Record<string, unknown> | null, incoming: Record<string, unknown> | null, origin: 'event' | 'hydration' = 'event') {
  const context = newestContextOnly(current, incoming, origin);
  if (!current || !incoming || !context) return context;
  const previous = current.cacheSnapshot as Record<string, unknown> | null | undefined;
  const next = incoming.cacheSnapshot as Record<string, unknown> | null | undefined;
  const previousIdentity = previous ?? current.contextSnapshot as Record<string, unknown> | undefined;
  const nextIdentity = next ?? incoming.contextSnapshot as Record<string, unknown> | undefined;
  if (!previousIdentity || !nextIdentity || ['provider', 'sessionId', 'modelId'].some(key => previousIdentity[key] !== nextIdentity[key])) return context;
  let cache = next;
  if (origin === 'hydration' && (previous?.transport === 'live' || current.cacheSnapshot === null)) cache = current.cacheSnapshot as typeof next;
  else if (!Object.prototype.hasOwnProperty.call(incoming, 'cacheSnapshot')) cache = previous;
  else if (previous?.transport === 'live' && next?.transport === 'history') cache = previous;
  else if (previous && next && previous.source === next.source && previous.scope === next.scope) {
    const a = finiteCount(previous.sequence), b = finiteCount(next.sequence);
    if (a !== null && b !== null) cache = b < a ? previous : next;
    else if (typeof previous.observedAt === 'string' && typeof next.observedAt === 'string'
      && Date.parse(next.observedAt) < Date.parse(previous.observedAt)) cache = previous;
  }
  if (context.cacheSnapshot === cache) return context;
  return { ...context, cacheSnapshot: cache };
}
