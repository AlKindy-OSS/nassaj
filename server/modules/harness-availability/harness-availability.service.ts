/**
 * harness-availability.service (ADR-258 D2, T-2231) — the ONLY place on the
 * server that answers "is this harness available for new work":
 *
 *   unavailable = static disabled ∪ retired ∪ owner-disabled ∪ not ready on this platform (ADR-276)
 *
 * Every call reads SQLite synchronously (no cache): spawn admission is
 * synchronous and must not interleave with the update lease. An unreadable or
 * corrupt row refuses launches with the retryable
 * `harness_availability_unavailable` (D8); the owner's save at revision 0
 * repairs it. The pure rules live in the shared contract so the client resolves
 * the same answer.
 */
// eslint-disable-next-line boundaries/dependencies -- spawn admission reads this synchronously; the database barrel graph must stay out of it.
import { getConnection } from '@/modules/database/connection.js';
// eslint-disable-next-line boundaries/dependencies -- the one repository of the reserved harness_availability. row.
import { harnessAvailabilityDb } from '@/modules/database/repositories/harness-availability.db.js';
// eslint-disable-next-line boundaries/dependencies -- the strict audit row commits in the same transaction as the row.
import { recordStrictAuditOnConnection } from '@/modules/database/repositories/audit-log.js';

import {
  BODY_AXIS_IDS,
  HARNESS_AVAILABILITY_AUDIT_ACTION,
  HARNESS_AVAILABILITY_CONFLICT_CODE,
  HARNESS_AVAILABILITY_UNAVAILABLE_CODE,
  HARNESS_DISABLED_CODE,
  HARNESS_NOT_READY_ON_WINDOWS_CODE,
  HARNESS_NOT_READY_ON_WINDOWS_MESSAGE,
  INVALID_HARNESS_AVAILABILITY_CODE,
  OWNER_TOGGLEABLE_HARNESS_IDS,
  availabilityHarnessOfRunProvider,
  confirmsDefaultHarness,
  deriveDefaultHarness,
  enabledHarnessIds,
  parseStoredHarnessAvailability,
  validateHarnessAvailabilityUpdate,
  type BodyAxisId,
  type HarnessAvailabilityInvalidReason,
  type HarnessAvailabilityRefusal,
  type HarnessAvailabilityResponse,
  type StoredHarnessAvailability,
} from '../../../shared/harness-availability.contract.js';
import { isProviderGloballyDisabled } from '../../../shared/disabledProviders.js';
import { declaredCapabilitiesOf, HARNESS_CAPABILITIES } from '../../../shared/harness-capabilities.contract.js';
import { isRetiredProvider } from '../../../shared/retiredProviders.js';
import { platformSupports } from '../../platform/capabilities.js';
import { isAgyAcpEnabled } from '../../shared/agy-acp-enabled.js';

function refusalMessage(code: HarnessAvailabilityRefusal['code'], harnessId: string | null): string {
  if (code === HARNESS_NOT_READY_ON_WINDOWS_CODE) return HARNESS_NOT_READY_ON_WINDOWS_MESSAGE;
  return code === HARNESS_DISABLED_CODE
    ? `The ${harnessId ?? 'requested'} harness is turned off on this node.`
    : 'Harness availability cannot be read right now. Please try again in a moment.';
}

/** A launch refused on the availability axis; carries the contract code and flag. */
export class HarnessAvailabilityRefusalError extends Error {
  readonly code: HarnessAvailabilityRefusal['code'];
  readonly retryable: boolean;
  readonly notStarted = true;
  /** HTTP status for REST surfaces: 409 for a harness that is off, 503 when unreadable. */
  readonly statusCode: number;

  constructor(refusal: HarnessAvailabilityRefusal, harnessId: string | null = null) {
    super(refusalMessage(refusal.code, harnessId));
    this.name = 'HarnessAvailabilityRefusalError';
    this.code = refusal.code;
    this.retryable = refusal.retryable;
    this.statusCode = refusal.retryable ? 503 : 409;
  }
}

const UNAVAILABLE: HarnessAvailabilityRefusal = Object.freeze({
  code: HARNESS_AVAILABILITY_UNAVAILABLE_CODE, retryable: true,
});
const DISABLED: HarnessAvailabilityRefusal = Object.freeze({ code: HARNESS_DISABLED_CODE, retryable: false });
const NOT_READY_ON_WINDOWS: HarnessAvailabilityRefusal = Object.freeze({
  code: HARNESS_NOT_READY_ON_WINDOWS_CODE, retryable: false,
});

/** ADR-276: on Windows only a harness verified there starts, whatever the owner's setting says. */
function isNotReadyOnWindows(harnessId: string): boolean {
  return declaredCapabilitiesOf(harnessId)?.windows !== 'verified' && !platformSupports('harness-unverified');
}

/** The harnesses the stored setting enables and this platform can run. */
function enabledHere(stored: StoredHarnessAvailability): BodyAxisId[] {
  return enabledHarnessIds(stored.disabled).filter(id => !isNotReadyOnWindows(id));
}

/** The stored row, or `'corrupt'` when it does not parse strictly or cannot be read. */
function readStoredOrCorrupt(): StoredHarnessAvailability | 'corrupt' {
  try {
    return parseStoredHarnessAvailability(harnessAvailabilityDb.readRaw());
  } catch {
    return 'corrupt';
  }
}

/** The stored row; throws the retryable refusal when it is unreadable or corrupt. */
function readStored(): StoredHarnessAvailability {
  const stored = readStoredOrCorrupt();
  if (stored === 'corrupt') throw new HarnessAvailabilityRefusalError(UNAVAILABLE);
  return stored;
}

/** The answer for a stored row; reads the default-confirmed marker beside it (T-2237). */
function responseOf(stored: StoredHarnessAvailability): HarnessAvailabilityResponse {
  const enabled = enabledHere(stored);
  const notReadyOnWindows = OWNER_TOGGLEABLE_HARNESS_IDS.filter(isNotReadyOnWindows);
  return {
    enabled,
    default: deriveDefaultHarness(enabled, stored.defaultHarness),
    revision: stored.revision,
    defaultConfirmed: harnessAvailabilityDb.isDefaultConfirmed(),
    antigravityPermissionModes: isAgyAcpEnabled()
      ? HARNESS_CAPABILITIES.antigravity.permissionModes
      : ['bypassPermissions'],
    ...(notReadyOnWindows.length > 0 ? { notReadyOnWindows } : {}),
  };
}

/** The GET answer: the same for every role. Throws the retryable refusal when unreadable. */
export function readAvailability(): HarnessAvailabilityResponse {
  return responseOf(readStored());
}

/**
 * Null when `harnessId` may start new work, else the typed refusal. An id
 * outside the body axis (null, an engine, a hosted vendor) is never refused here.
 * Never throws: an unreadable row is the retryable refusal.
 */
export function availabilityRefusal(harnessId: string | null | undefined): HarnessAvailabilityRefusal | null {
  if (typeof harnessId !== 'string' || !BODY_AXIS_IDS.some(id => id === harnessId)) return null;
  if (isRetiredProvider(harnessId) || isProviderGloballyDisabled(harnessId)) return DISABLED;
  if (isNotReadyOnWindows(harnessId)) return NOT_READY_ON_WINDOWS;
  const stored = readStoredOrCorrupt();
  if (stored === 'corrupt') return UNAVAILABLE;
  return stored.disabled.some(id => id === harnessId) ? DISABLED : null;
}

/**
 * The availability refusal for a run-registry provider id (glm → opencode,
 * agy → antigravity). `hostedWithoutHarness` frees only a hosted turn whose run
 * provider is not itself a body (ADR-258 D13).
 */
export function availabilityRefusalOfRunProvider(
  runProviderId: unknown,
  options: { hostedWithoutHarness?: boolean } = {},
): HarnessAvailabilityRefusal | null {
  return availabilityRefusal(availabilityHarnessOfRunProvider(runProviderId, options));
}

/**
 * Spawn admission's view (ADR-258 C2): the availability refusal of the harness a
 * run provider launches, limited to the owner-toggleable list. A retired or
 * statically disabled body keeps its existing refusals at dispatch and is not
 * newly refused here, so a node with no stored row admits exactly what it did
 * before (ADR-258 "Joining").
 */
export function launchAvailabilityRefusal(runProviderId: unknown): HarnessAvailabilityRefusal | null {
  const harnessId = availabilityHarnessOfRunProvider(runProviderId);
  if (!OWNER_TOGGLEABLE_HARNESS_IDS.some(id => id === harnessId)) return null;
  return availabilityRefusal(harnessId);
}

/** ADR-258 M4: true when this harness is off, by the owner or on Windows (an unreadable setting is not "off"). */
export function isHarnessTurnedOffByOwner(runProviderId: unknown): boolean {
  return launchAvailabilityRefusal(runProviderId)?.retryable === false;
}

/** Throws {@link HarnessAvailabilityRefusalError} when `harnessId` may not start new work. */
export function assertHarnessAvailable(harnessId: string | null | undefined): void {
  const refusal = availabilityRefusal(harnessId);
  if (refusal) throw new HarnessAvailabilityRefusalError(refusal, harnessId ?? null);
}

/**
 * THE server default resolver (ADR-258 D7): the first of `preferred` that is
 * enabled, else the stored node default when enabled, else the first enabled
 * harness in body-axis order. Throws the retryable refusal when unreadable.
 */
export function resolveDefaultHarness(...preferred: unknown[]): BodyAxisId | null {
  const stored = readStored();
  return deriveDefaultHarness(enabledHere(stored), ...preferred, stored.defaultHarness);
}

/**
 * The default for a surface that can run only `supported` harnesses: the node
 * default when the surface supports it, else the first enabled supported harness.
 */
export function resolveDefaultHarnessAmong(supported: readonly string[]): BodyAxisId | null {
  const stored = readStored();
  const enabled = enabledHere(stored);
  const nodeDefault = deriveDefaultHarness(enabled, stored.defaultHarness);
  return deriveDefaultHarness(enabled.filter(id => supported.includes(id)), nodeDefault);
}

/** A REST surface's harness: the one to run, or the typed refusal. */
export type RequestedHarness = { provider: unknown } | { refusal: HarnessAvailabilityRefusal };

/**
 * The harness a REST surface runs (ADR-258 C4, D7). A named provider is kept as
 * sent (the surface validates it); none means {@link resolveDefaultHarnessAmong}.
 * Refused when that harness is off (`harness_disabled`, also when the surface
 * can run no enabled harness) or the setting is unreadable (retryable).
 */
export function resolveRequestedHarness(requested: unknown, supported: readonly string[]): RequestedHarness {
  let provider = requested;
  if (provider === undefined) {
    const stored = readStoredOrCorrupt();
    if (stored === 'corrupt') return { refusal: UNAVAILABLE };
    provider = resolveDefaultHarnessAmong(supported);
    if (provider === null) return { refusal: DISABLED };
  }
  const refusal = availabilityRefusalOfRunProvider(provider);
  return refusal ? { refusal } : { provider };
}

/** Who saved the change; written to the audit row. */
export interface HarnessAvailabilityActor {
  userId: number | null;
  ipAddress?: string | null;
  userAgent?: string | null;
}

export type HarnessAvailabilityWriteResult =
  | { ok: true; response: HarnessAvailabilityResponse }
  | { ok: false; status: 400; code: typeof INVALID_HARNESS_AVAILABILITY_CODE; reason: HarnessAvailabilityInvalidReason }
  | { ok: false; status: 409; code: typeof HARNESS_AVAILABILITY_CONFLICT_CODE; current: HarnessAvailabilityResponse };

const EMPTY: StoredHarnessAvailability = Object.freeze({ disabled: [], defaultHarness: null, revision: 0 });

/** The save, run inside the transaction: revision check, row and audit together. */
function writeInTransaction(body: unknown, actor: HarnessAvailabilityActor): HarnessAvailabilityWriteResult {
  const stored = readStoredOrCorrupt();
  const current = stored === 'corrupt' ? null : stored;
  const currentDefault = current ? responseOf(current).default : null;
  const validation = validateHarnessAvailabilityUpdate(body, currentDefault);
  if (!validation.ok && validation.reason === 'malformed') {
    return { ok: false, status: 400, code: INVALID_HARNESS_AVAILABILITY_CODE, reason: validation.reason };
  }
  const sentRevision = (body as { revision: number }).revision;
  if (sentRevision !== (current?.revision ?? 0)) {
    return { ok: false, status: 409, code: HARNESS_AVAILABILITY_CONFLICT_CODE, current: responseOf(current ?? EMPTY) };
  }
  if (!validation.ok) return { ok: false, status: 400, code: INVALID_HARNESS_AVAILABILITY_CODE, reason: validation.reason };
  const next: StoredHarnessAvailability = { ...validation.value, revision: sentRevision + 1 };
  harnessAvailabilityDb.writeRaw(JSON.stringify(next));
  const confirmsDefault = confirmsDefaultHarness(body);
  if (confirmsDefault) harnessAvailabilityDb.markDefaultConfirmed(new Date().toISOString());
  recordStrictAuditOnConnection(getConnection(), HARNESS_AVAILABILITY_AUDIT_ACTION, {
    userId: actor.userId,
    metadata: { from: current, to: next, ...(confirmsDefault ? { defaultConfirmed: true } : {}) },
    ipAddress: actor.ipAddress ?? null,
    userAgent: actor.userAgent ?? null,
  });
  return { ok: true, response: responseOf(next) };
}

/**
 * The owner's save (ADR-258 D9). The caller has checked the owner role. A
 * stale revision answers the current state; a corrupt row counts as revision 0
 * so the owner can overwrite it. Row, default-confirmed marker (when the body
 * carries `confirmDefault`) and audit commit in one transaction.
 */
export function writeAvailability(body: unknown, actor: HarnessAvailabilityActor): HarnessAvailabilityWriteResult {
  return getConnection().transaction(() => writeInTransaction(body, actor)).immediate();
}
