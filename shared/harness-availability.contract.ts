/**
 * harness-availability.contract — WIRE CONTRACT and pure rules for the owner's
 * node-wide harness switch (ADR-258, T-2231).
 *
 * REST (behind authenticateToken):
 *   GET /api/harness-availability                               → HarnessAvailabilityResponse
 *       Every signed-in user gets the same answer. It names what is enabled, not
 *       what the owner turned off.
 *   PUT /api/harness-availability  ← HarnessAvailabilityUpdate  → HarnessAvailabilityResponse
 *       requireRole('owner') + rate limiter. Bodies that
 *       {@link validateHarnessAvailabilityUpdate} refuses answer 400
 *       `invalid_harness_availability` with `reason` `malformed`, `last_enabled`
 *       or `default_disabled`. A `revision` that is not the stored one
 *       answers 409 `harness_availability_conflict` with the current
 *       HarnessAvailabilityResponse as the body; the client refetches and shows it.
 *       A success stores `revision + 1` and writes the audit row
 *       `harness_availability_changed` in the same transaction.
 *       The optional `confirmDefault: true` also records, once per node, that the
 *       owner chose the default agent (T-2237): onboarding sends it, and so does
 *       the one-time post-update prompt. Every answer carries `defaultConfirmed`.
 *
 * WebSocket: after a successful PUT every connected client receives
 *   { kind: 'harness_availability_changed', revision } and refetches the GET.
 *
 * Launch refusals (terminal frame or thrown error, always `notStarted: true`):
 *   `harness_disabled`                  not retryable; the owner turned the harness off.
 *   `harness_availability_unavailable`  retryable; the stored setting cannot be read.
 *   `harness_not_ready_on_windows`      not retryable; its secret hiding is not proven on Windows (ADR-276).
 *
 * Scope: the BODY axis only. Engines, vendor keys, grants and history do not read
 * this contract. The switch controls what the product launches; it is not a sandbox.
 *
 * This file holds types, constants and pure functions. It reads no storage and
 * keeps no state, so the server gates and the client resolve the same answer.
 */

import { BODY_AXIS_IDS, type BodyAxisId } from './bodyEngineMatrix.js';
import { isProviderGloballyDisabled } from './disabledProviders.js';
import type { HarnessPermissionMode } from './harness-capabilities.contract.js';
import { RETIRED_PROVIDER_IDS } from './retiredProviders.js';

export { BODY_AXIS_IDS };
export type { BodyAxisId };

/** Launch refusal: the owner disabled this harness on the node. Not retryable. */
export const HARNESS_DISABLED_CODE = 'harness_disabled';
/** Launch refusal: the stored setting is unreadable or corrupt. Retryable. */
export const HARNESS_AVAILABILITY_UNAVAILABLE_CODE = 'harness_availability_unavailable';
/** Launch refusal: this server runs on Windows, where secrets are not yet hidden from this harness. Not retryable. */
export const HARNESS_NOT_READY_ON_WINDOWS_CODE = 'harness_not_ready_on_windows';
export const HARNESS_NOT_READY_ON_WINDOWS_MESSAGE = 'This agent does not run in Nassaj for Windows yet, because Nassaj cannot hide'
  + ' your secrets from it there. Nothing was sent.';
/** PUT 400: the body is outside the closed shape or breaks an invariant. */
export const INVALID_HARNESS_AVAILABILITY_CODE = 'invalid_harness_availability';
/** PUT 409: the sent revision is not the stored one. */
export const HARNESS_AVAILABILITY_CONFLICT_CODE = 'harness_availability_conflict';
/** Audit action written in the same transaction as the row. */
export const HARNESS_AVAILABILITY_AUDIT_ACTION = 'harness_availability_changed';
/** WebSocket frame kind; the frame carries the revision only. */
export const HARNESS_AVAILABILITY_CHANGED_KIND = 'harness_availability_changed';

export const HARNESS_AVAILABILITY_PATH = '/api/harness-availability';
/** app_config namespace that only the harness-availability repository may write. */
export const HARNESS_AVAILABILITY_RESERVED_PREFIX = 'harness_availability.';
/** The one app_config row. Absent means every harness is enabled. */
export const HARNESS_AVAILABILITY_KEY = `${HARNESS_AVAILABILITY_RESERVED_PREFIX}v1`;
/**
 * The marker row (T-2237): the ISO time the owner first chose the default
 * agent, in onboarding or in the one-time post-update prompt. Absent on a node
 * that never asked. Its own row, so the switch row keeps its closed shape.
 */
export const HARNESS_DEFAULT_CONFIRMED_KEY = `${HARNESS_AVAILABILITY_RESERVED_PREFIX}default_confirmed.v1`;

export type HarnessAvailabilityRefusalCode =
  | typeof HARNESS_DISABLED_CODE
  | typeof HARNESS_AVAILABILITY_UNAVAILABLE_CODE
  | typeof HARNESS_NOT_READY_ON_WINDOWS_CODE;

/** What a gate returns when it refuses a launch on the availability axis. */
export interface HarnessAvailabilityRefusal {
  code: HarnessAvailabilityRefusalCode;
  retryable: boolean;
}

/** The app_config value, and the body of the owner's PUT. */
export interface HarnessAvailabilityUpdate {
  /** Harnesses the owner turns off; a subset of {@link OWNER_TOGGLEABLE_HARNESS_IDS}. */
  disabled: BodyAxisId[];
  /** The node default for new work, or null for "first enabled in axis order". */
  defaultHarness: BodyAxisId | null;
  /** The revision the client last saw; 0 when no row exists or the row is corrupt. */
  revision: number;
}

export type StoredHarnessAvailability = HarnessAvailabilityUpdate;

/** The key the owner's PUT may add to record the default-agent choice (T-2237). */
export const CONFIRM_DEFAULT_KEY = 'confirmDefault';

/** The GET answer, the PUT answer and the 409 body. The same for every role. */
export interface HarnessAvailabilityResponse {
  enabled: BodyAxisId[];
  /** Resolved with {@link deriveDefaultHarness}; never null for a valid stored row. */
  default: BodyAxisId | null;
  revision: number;
  /** True once the owner chose the default agent on this node (T-2237). */
  defaultConfirmed: boolean;
  /** T-1006: transport support only. A single mode describes print runs, never a requested default.
   * Older servers omit this field, so their transport is unknown. */
  antigravityPermissionModes?: readonly HarnessPermissionMode[];
  /** Harnesses that cannot start on this server whatever the owner chose. Only sent by a server on Windows. */
  notReadyOnWindows?: BodyAxisId[];
}

export interface HarnessAvailabilityChangedFrame {
  kind: typeof HARNESS_AVAILABILITY_CHANGED_KIND;
  revision: number;
}

/**
 * The closed list the owner may switch: the body axis without retired and
 * statically disabled ids, in axis order. Equal to the update-all list.
 */
export const OWNER_TOGGLEABLE_HARNESS_IDS: readonly BodyAxisId[] = Object.freeze(BODY_AXIS_IDS.filter(
  id => !RETIRED_PROVIDER_IDS.has(id) && !isProviderGloballyDisabled(id),
));

/**
 * Run-registry provider id → the harness whose binary runs it. The one mapping
 * for the update lease (spawn admission) and for both availability gates.
 * `deepseek` has a lease entry but no body: it is outside the availability axis.
 */
export const RUN_PROVIDER_TO_HARNESS: Readonly<Record<string, string>> = Object.freeze({
  claude: 'claude',
  codex: 'codex',
  antigravity: 'antigravity',
  agy: 'antigravity',
  opencode: 'opencode',
  glm: 'opencode',
  deepseek: 'deepseek',
  dsh: 'dsh',
});

function isBodyAxisId(value: unknown): value is BodyAxisId {
  return typeof value === 'string' && BODY_AXIS_IDS.some(id => id === value);
}

function isToggleable(value: unknown): value is BodyAxisId {
  return typeof value === 'string' && OWNER_TOGGLEABLE_HARNESS_IDS.some(id => id === value);
}

/** The harness that owns a run provider's lease, or null for an unknown id. */
export function harnessOfRunProvider(runProviderId: unknown): string | null {
  if (typeof runProviderId !== 'string' || !Object.prototype.hasOwnProperty.call(RUN_PROVIDER_TO_HARNESS, runProviderId)) return null;
  return RUN_PROVIDER_TO_HARNESS[runProviderId];
}

/**
 * The body-axis harness a launch needs, or null when the run is outside the
 * axis. `hostedWithoutHarness` is true only for a hosted-adapter turn that
 * starts no harness binary; it frees a run only when the run provider is not
 * itself a body, so it can never be used to skip the check for a real harness.
 */
export function availabilityHarnessOfRunProvider(
  runProviderId: unknown,
  options: { hostedWithoutHarness?: boolean } = {},
): BodyAxisId | null {
  const harness = harnessOfRunProvider(runProviderId);
  if (!isBodyAxisId(harness)) return null;
  if (options.hostedWithoutHarness === true && !isBodyAxisId(runProviderId)) return null;
  return harness;
}

/** The enabled harnesses in axis order: the closed list minus the owner's disabled ids. */
export function enabledHarnessIds(ownerDisabled: readonly string[]): BodyAxisId[] {
  return OWNER_TOGGLEABLE_HARNESS_IDS.filter(id => !ownerDisabled.includes(id));
}

/**
 * The harness to use for new work: the first of `preferred` that is enabled,
 * else the first enabled harness in body-axis order (claude first; NOT the
 * display order of `harnessOrder.ts`), else null. Pass the stored node default
 * first; a chat-local pick may precede it. A stored preference is never rewritten; it is resolved on every read.
 */
export function deriveDefaultHarness(enabled: readonly string[], ...preferred: unknown[]): BodyAxisId | null {
  for (const candidate of preferred) {
    if (isBodyAxisId(candidate) && enabled.includes(candidate)) return candidate;
  }
  return BODY_AXIS_IDS.find(id => enabled.includes(id)) ?? null;
}

/** The typed refusal for an availability code, or null for any other code. */
export function harnessAvailabilityRefusal(code: unknown): HarnessAvailabilityRefusal | null {
  if (code === HARNESS_DISABLED_CODE || code === HARNESS_NOT_READY_ON_WINDOWS_CODE) return { code, retryable: false };
  if (code === HARNESS_AVAILABILITY_UNAVAILABLE_CODE) return { code, retryable: true };
  return null;
}

const UPDATE_KEYS = ['defaultHarness', 'disabled', 'revision'];

/** Why the owner's PUT is refused with `invalid_harness_availability`. */
export type HarnessAvailabilityInvalidReason = 'malformed' | 'last_enabled' | 'default_disabled';

export type HarnessAvailabilityValidation =
  | { ok: true; value: HarnessAvailabilityUpdate }
  | { ok: false; code: typeof INVALID_HARNESS_AVAILABILITY_CODE; reason: HarnessAvailabilityInvalidReason };

function invalid(reason: HarnessAvailabilityInvalidReason): HarnessAvailabilityValidation {
  return { ok: false, code: INVALID_HARNESS_AVAILABILITY_CODE, reason };
}

/**
 * True when a PUT body asks to record the default-agent choice (T-2237). Only
 * meaningful for a body that {@link validateHarnessAvailabilityUpdate} accepts.
 */
export function confirmsDefaultHarness(body: unknown): boolean {
  return body !== null && typeof body === 'object' && (body as Record<string, unknown>)[CONFIRM_DEFAULT_KEY] === true;
}

/** The confirmation key is absent, or exactly `true` beside a named default. */
function confirmationIsWellFormed(input: Record<string, unknown>): boolean {
  if (!Object.prototype.hasOwnProperty.call(input, CONFIRM_DEFAULT_KEY)) return true;
  return input[CONFIRM_DEFAULT_KEY] === true && input.defaultHarness !== null;
}

/**
 * The closed shape: exactly three keys (plus the optional confirmation key),
 * closed ids without repeats, a safe non-negative revision.
 */
function readUpdateShape(body: unknown): HarnessAvailabilityUpdate | null {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null;
  const input = body as Record<string, unknown>;
  const keys = Object.keys(input).filter(key => key !== CONFIRM_DEFAULT_KEY);
  if (keys.sort().join() !== UPDATE_KEYS.join() || !confirmationIsWellFormed(input)) return null;
  const { disabled, defaultHarness, revision } = input;
  if (!Array.isArray(disabled) || !disabled.every(isToggleable)) return null;
  if (new Set(disabled).size !== disabled.length) return null;
  if (defaultHarness !== null && !isToggleable(defaultHarness)) return null;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) return null;
  return {
    disabled: OWNER_TOGGLEABLE_HARNESS_IDS.filter(id => disabled.includes(id)),
    defaultHarness,
    revision,
  };
}

/**
 * Validates the owner's PUT body against the shape and the two invariants:
 *   - `last_enabled`: at least one owner-toggleable harness stays enabled;
 *   - `default_disabled`: the named default must be enabled, and the harness that
 *     is the default now (`currentDefault`, stored or derived) may be disabled
 *     only when the same request names a new enabled default.
 * Pass `currentDefault` as the resolved default before the change, or null when
 * there is none to protect (this is how a stored row is re-read).
 */
export function validateHarnessAvailabilityUpdate(
  body: unknown,
  currentDefault: BodyAxisId | null,
): HarnessAvailabilityValidation {
  const value = readUpdateShape(body);
  if (!value) return invalid('malformed');
  if (enabledHarnessIds(value.disabled).length === 0) return invalid('last_enabled');
  if (value.defaultHarness !== null && value.disabled.includes(value.defaultHarness)) return invalid('default_disabled');
  if (value.defaultHarness === null && currentDefault !== null && value.disabled.includes(currentDefault)) {
    return invalid('default_disabled');
  }
  return { ok: true, value };
}

/**
 * Strict parse of a value that is valid on its own: the closed shape, at least
 * one enabled harness and a default that is null or enabled. Returns the value
 * with `disabled` in axis order, or null. It cannot know the current default;
 * the PUT route uses {@link validateHarnessAvailabilityUpdate}.
 */
export function parseHarnessAvailabilityUpdate(body: unknown): HarnessAvailabilityUpdate | null {
  const result = validateHarnessAvailabilityUpdate(body, null);
  return result.ok ? result.value : null;
}

/**
 * Reads the app_config value. An absent row is "everything enabled, revision 0".
 * A row that does not parse strictly is `'corrupt'`: the server then refuses
 * launches with `harness_availability_unavailable` and the owner's PUT at
 * revision 0 may overwrite it.
 */
export function parseStoredHarnessAvailability(raw: string | null | undefined): StoredHarnessAvailability | 'corrupt' {
  if (raw === null || raw === undefined) return { disabled: [], defaultHarness: null, revision: 0 };
  try {
    const value: unknown = JSON.parse(raw);
    // The confirmation key belongs to the PUT body only, never to the stored row.
    if (confirmsDefaultHarness(value)) return 'corrupt';
    return parseHarnessAvailabilityUpdate(value) ?? 'corrupt';
  } catch {
    return 'corrupt';
  }
}
