/**
 * harness-capabilities.contract.ts — the one table of what each harness can do
 * (B-2038 Stage 1, design `docs/decisions/B-2038-cross-harness-parity-guard.md`
 * Part A). Types, constants and pure functions only: no storage, no state.
 *
 * Keyed by `BODY_AXIS_IDS` (T-2231), so a harness without a cell is a compile
 * error. Both bundles read it: the composer descriptor
 * (`src/components/chat/constants/providerCapabilities.ts`) derives its
 * attachment, permission-mode, progress and shared-writing fields from here,
 * and the server reads shared writing from here.
 *
 * Every cell holds TODAY's behaviour, gaps included. The guards
 * (`harness-capabilities.contract.test.ts`, `server/shared/harness-capability-
 * parity.guard.test.ts`) list the gaps by name in a ratchet; a later stage that
 * fixes one changes the cell and removes the name together.
 *
 * Outside the matrix on purpose:
 * - Turn capabilities (effort values, coordination levels) stay in
 *   `shared/coordinationDirectives.ts` (`getTurnCapabilities`): they are already
 *   one shared table that the server enforces per turn.
 * - Coordination enforcement (`COORDINATION_ENFORCEMENT`) stays there too: it is
 *   evidence-graded per harness and has its own proofs.
 * - The live frame `capability.midTurnInjection` stays the per-turn truth for
 *   steering; `steer.midTurn` here is the static ceiling.
 */

import { BODY_AXIS_IDS, type BodyAxisId } from './bodyEngineMatrix.js';
import { RUN_PROVIDER_TO_HARNESS } from './harness-availability.contract.js';
import { RETIRED_PROVIDER_IDS } from './retiredProviders.js';

export type HarnessPermissionMode = 'default' | 'auto' | 'acceptEdits' | 'bypassPermissions' | 'plan';
export type ProgressSignalTiming = 'live' | 'turn' | 'history' | 'none';

/**
 * ADR-173 v1: can a member continue a conversation another member started?
 * `unknown` = the server has no rule for this id and keeps today's path (no
 * refusal); the UI says nothing. Kept three-state so no harness changes.
 */
export type SharedWritingSupport = 'supported' | 'creator_only' | 'unknown';

/** ADR-273: how a harness's turns relate to the accounts a member can choose from. */
export interface HarnessAccountTraits {
  /** The provider whose account list the turns spend, when it is not the harness itself. */
  provider?: string;
  /** On a vendor engine, the turns spend that engine's accounts instead. */
  followsEngine?: true;
  /** The composer offers the choice only once the chat has started. */
  startedChatsOnly?: true;
  /** Usage comes from the harness's own `/usage` route; every other one answers at `/quota`. */
  usageRoute?: 'usage';
  /** A shared account can run in the grantee's own settings folder, when the server says so. */
  ownDirGrants?: true;
  /** T-2260: how an extra subscription is linked, independent of the primary account. */
  namedSubscriptionLogin?: 'codex_device_auth';
}

export interface HarnessCapabilities {
  /**
   * Mid-turn input on the transport Nassaj uses today. `requires` names the
   * transport a run must be on for it (Codex: the App Server, B-2038); a run on
   * another transport reports itself unarmed and the steer is `steer_unavailable`.
   */
  steer: { midTurn: 'native' | 'none'; requires?: 'codex_transport_app_server' };
  /** What the server forwards from a message's attachments. */
  input: { images: boolean; files: boolean };
  /**
   * Permission modes, in picker order. A scheduled message offers exactly these
   * too (owner 2026-12-17): there is no separate scheduled set.
   */
  permissionModes: readonly HarnessPermissionMode[];
  /** ADR-275 S12: this harness has no classifier for `auto`, which then asks like `default`; the picker says so. */
  autoMode?: 'asks_like_default';
  /** ADR-199: when the adapter emits the neutral `plan` and `subagent` signals. */
  progress: { plan: ProgressSignalTiming; subagents: ProgressSignalTiming };
  sharedWriting: SharedWritingSupport;
  /**
   * ADR-280: can a message from another session be delivered into a session of this harness?
   * `native` = over its own session tools: outside the cross-harness kill switch, and its
   * runner reports an accepted turn itself (`onTurnAccepted`).
   */
  relay: { receive: 'native' | 'cross_harness' | 'none' };
  /** ADR-272: non-creators must present a verified writer grant for this transcript. */
  sharedResumeGrant?: 'codex_transcript';
  /** A first send's model choice is bound to the id confirmed by session_created. */
  pendingModelStamp?: 'confirmed_session';
  /** ADR-276: proven in the Windows desktop edition; a harness without it does not start there. */
  windows?: 'verified';
  /**
   * ADR-276 D10, on a Mac: `button` = Nassaj's own install works there; `command` = only the
   * vendor's command, by hand; absent = neither.
   */
  macosInstall?: 'button' | 'command';
  /** ADR-273; absent = no account of this harness can be chosen. The server still decides each choice. */
  accounts?: Readonly<HarnessAccountTraits>;
}

/** B-1707 (owner ruling 2026-10-28): Claude Code's own mode set. */
const CLAUDE_MODES: readonly HarnessPermissionMode[] = Object.freeze(['default', 'auto', 'acceptEdits', 'bypassPermissions', 'plan']);
/** The older four-mode set of harnesses that do not mirror Claude. */
const LEGACY_MODES: readonly HarnessPermissionMode[] = Object.freeze(['default', 'acceptEdits', 'bypassPermissions', 'plan']);
/** No progress signal at all; also the answer for an unknown provider. */
export const NO_PROGRESS = Object.freeze({ plan: 'none', subagents: 'none' } as const);

function cell(value: HarnessCapabilities): Readonly<HarnessCapabilities> {
  return Object.freeze(value);
}

export const HARNESS_CAPABILITIES: Readonly<Record<BodyAxisId, Readonly<HarnessCapabilities>>> = Object.freeze({
  claude: cell({
    pendingModelStamp: 'confirmed_session',
    steer: { midTurn: 'native' },
    input: { images: true, files: true },
    permissionModes: CLAUDE_MODES,
    // claude-progress.ts (ADR-199 P1).
    progress: { plan: 'live', subagents: 'live' },
    sharedWriting: 'supported',
    relay: { receive: 'native' },
    windows: 'verified',
    macosInstall: 'command',
    accounts: { followsEngine: true, usageRoute: 'usage', ownDirGrants: true },
  }),
  opencode: cell({
    steer: { midTurn: 'none' },
    // opencode passes images and files together through `--file`.
    input: { images: true, files: true },
    // B-1707: the composer sends the chosen mode and toolsSettings as a Claude send does.
    permissionModes: CLAUDE_MODES,
    autoMode: 'asks_like_default',
    // ADR-199 Addendum B: todowrite parts settle at once (plan live), but
    // `run --format json` emits settled parts only, so a delegation shows when it ends.
    progress: { plan: 'live', subagents: 'turn' },
    sharedWriting: 'creator_only',
    relay: { receive: 'cross_harness' },
    windows: 'verified',
    macosInstall: 'command',
    accounts: {},
  }),
  codex: cell({
    sharedResumeGrant: 'codex_transcript',
    // B-2038: App Server `turn/steer` (the default transport); an SDK-transport run is unarmed.
    steer: { midTurn: 'native', requires: 'codex_transport_app_server' },
    // B-2019: images become `local_image`; other files are not sent.
    input: { images: true, files: false },
    permissionModes: ['default', 'acceptEdits', 'bypassPermissions'],
    // todo_list is live; subagents are live but anonymous (ADR-199 P4a).
    progress: { plan: 'live', subagents: 'live' },
    sharedWriting: 'supported',
    relay: { receive: 'cross_harness' },
    macosInstall: 'button',
    accounts: Object.freeze({ namedSubscriptionLogin: 'codex_device_auth' }),
  }),
  antigravity: cell({
    steer: { midTurn: 'none' },
    input: { images: false, files: false },
    permissionModes: LEGACY_MODES,
    // task.md is read once per turn (ADR-199 P5).
    progress: { plan: 'turn', subagents: 'turn' },
    sharedWriting: 'creator_only',
    relay: { receive: 'cross_harness' },
    macosInstall: 'button',
  }),
  dsh: cell({
    steer: { midTurn: 'none' },
    input: { images: false, files: false },
    // Owner decision 2026-11-07: Claude's set; the server refuses, with a named
    // code, a mode dsh cannot enforce (dsh-permission-parity.js).
    permissionModes: CLAUDE_MODES,
    autoMode: 'asks_like_default',
    // No adapter has been proven to emit progress yet.
    progress: NO_PROGRESS,
    sharedWriting: 'creator_only',
    relay: { receive: 'none' },
    // dsh runs on the member's DeepSeek key.
    accounts: { provider: 'deepseek', startedChatsOnly: true },
  }),
});

export type RunIdOverlayId = 'glm' | 'deepseek' | 'sakana';

/**
 * Run ids that are not bodies but still open old sessions. Each names the body
 * that bounds it (`narrows`) and may only NARROW that body's cell; G1 reports a
 * wider field by name. `deepseek` and `sakana` have no body of their own, so
 * Claude, the widest harness, is their ceiling.
 */
export const RUN_ID_CAPABILITY_OVERLAYS: Readonly<Record<RunIdOverlayId, { narrows: BodyAxisId; cell: Readonly<HarnessCapabilities> }>> = Object.freeze({
  // GLM runs on the OpenCode carrier (RUN_PROVIDER_TO_HARNESS); historical sessions only.
  glm: Object.freeze({
    narrows: 'opencode',
    cell: cell({
      steer: { midTurn: 'none' },
      input: { images: false, files: false },
      permissionModes: LEGACY_MODES,
      progress: NO_PROGRESS,
      sharedWriting: 'unknown',
      relay: { receive: 'none' },
      accounts: {},
    }),
  }),
  deepseek: Object.freeze({ narrows: 'claude', cell: legacyApiCell() }),
  sakana: Object.freeze({ narrows: 'claude', cell: legacyApiCell() }),
});

/** The cell of a disabled API vendor id that only reopens old sessions. */
function legacyApiCell(): Readonly<HarnessCapabilities> {
  return cell({
    steer: { midTurn: 'none' },
    input: { images: false, files: false },
    permissionModes: LEGACY_MODES,
    progress: NO_PROGRESS,
    sharedWriting: 'unknown',
    relay: { receive: 'none' },
    accounts: {},
  });
}

/** An id with a cell of its own: a body or a run-id overlay. */
export type DeclaredCapabilityId = BodyAxisId | RunIdOverlayId;

/** The declared cell of an id the type system already knows has one. */
export function capabilityCell(id: DeclaredCapabilityId): Readonly<HarnessCapabilities> {
  return own(RUN_ID_CAPABILITY_OVERLAYS, id)
    ? RUN_ID_CAPABILITY_OVERLAYS[id as RunIdOverlayId].cell
    : HARNESS_CAPABILITIES[id as BodyAxisId];
}

/** Every id the guards treat as a harness name: the axis, the run ids and the overlays. */
export const HARNESS_ID_LITERALS: readonly string[] = Object.freeze([...new Set([
  ...BODY_AXIS_IDS,
  ...Object.keys(RUN_PROVIDER_TO_HARNESS),
  ...Object.keys(RUN_ID_CAPABILITY_OVERLAYS),
])]);

const own = (table: object, key: string): boolean => Object.prototype.hasOwnProperty.call(table, key);

/**
 * The cell declared for exactly this id (a body or an overlay), or null. The
 * composer descriptor and shared writing read this one: a run-id alias such as
 * `agy` has no cell of its own and keeps today's fail-closed values.
 */
export function declaredCapabilitiesOf(id: unknown): Readonly<HarnessCapabilities> | null {
  if (typeof id !== 'string' || !id) return null;
  if (own(RUN_ID_CAPABILITY_OVERLAYS, id)) return RUN_ID_CAPABILITY_OVERLAYS[id as RunIdOverlayId].cell;
  return own(HARNESS_CAPABILITIES, id) ? HARNESS_CAPABILITIES[id as BodyAxisId] : null;
}

/**
 * The capability cell of a body id or run id: the declared cell first, then the
 * body the run id launches (`agy` → antigravity). Null for anything unknown.
 */
export function harnessCapabilitiesOf(id: unknown): Readonly<HarnessCapabilities> | null {
  const declared = declaredCapabilitiesOf(id);
  if (declared || typeof id !== 'string') return declared;
  const body = own(RUN_PROVIDER_TO_HARNESS, id) ? RUN_PROVIDER_TO_HARNESS[id] : null;
  return body && own(HARNESS_CAPABILITIES, body) ? HARNESS_CAPABILITIES[body as BodyAxisId] : null;
}

/** The account traits of a body or run id (ADR-273), or null when none can be chosen. */
export function accountTraitsOf(id: unknown): Readonly<HarnessAccountTraits> | null {
  return harnessCapabilitiesOf(id)?.accounts ?? null;
}

/** Whether this exact credential unit supports Codex device login for a named subscription. */
export function usesCodexDeviceAuth(unit: unknown): boolean {
  const traits = declaredCapabilitiesOf(unit)?.accounts;
  return !!traits && own(traits, 'namedSubscriptionLogin') && traits.namedSubscriptionLogin === 'codex_device_auth';
}

/** Shared-writing support of a provider id as declared; `unknown` without a cell of its own. */
export function sharedWritingOf(id: unknown): SharedWritingSupport {
  return declaredCapabilitiesOf(id)?.sharedWriting ?? 'unknown';
}

// ---------------------------------------------------------------------------
// G1 shape check (used by the guard; pure)
// ---------------------------------------------------------------------------

const TIMING_RANK: Record<ProgressSignalTiming, number> = { none: 0, history: 1, turn: 2, live: 3 };
/** `unknown` is not refused by the server, so it is as wide as `supported`. */
const SHARING_RANK: Record<SharedWritingSupport, number> = { creator_only: 0, unknown: 1, supported: 1 };

const subset = (inner: readonly string[], outer: readonly string[]) => inner.filter(mode => !outer.includes(mode));

/** Field names where `narrow` is wider than `base`. */
function widenedFields(narrow: HarnessCapabilities, base: HarnessCapabilities): string[] {
  const wider: string[] = [];
  if (narrow.steer.midTurn === 'native' && base.steer.midTurn !== 'native') wider.push('steer');
  if ((narrow.input.images && !base.input.images) || (narrow.input.files && !base.input.files)) wider.push('input');
  if (narrow.relay.receive !== 'none' && narrow.relay.receive !== base.relay.receive) wider.push('relay');
  if (subset(narrow.permissionModes, base.permissionModes).length) wider.push('permissionModes');
  if (TIMING_RANK[narrow.progress.plan] > TIMING_RANK[base.progress.plan]
    || TIMING_RANK[narrow.progress.subagents] > TIMING_RANK[base.progress.subagents]) wider.push('progress');
  if (SHARING_RANK[narrow.sharedWriting] > SHARING_RANK[base.sharedWriting]) wider.push('sharedWriting');
  return wider;
}

/** What a retired harness still advertises. */
function retiredAdvertises(value: HarnessCapabilities): string[] {
  const fields: string[] = [];
  if (value.steer.midTurn !== 'none') fields.push('steer');
  if (value.input.images || value.input.files) fields.push('input');
  if (value.permissionModes.length) fields.push('permissionModes');
  if (value.progress.plan !== 'none' || value.progress.subagents !== 'none') fields.push('progress');
  if (value.sharedWriting !== 'unknown') fields.push('sharedWriting');
  return fields;
}

/** Every G1 violation of the matrix, as stable names (see the guard's KNOWN_GAPS). */
export function matrixShapeViolations(): string[] {
  const violations: string[] = [];
  for (const id of BODY_AXIS_IDS) {
    const value = HARNESS_CAPABILITIES[id];
    if (RETIRED_PROVIDER_IDS.has(id)) {
      for (const field of retiredAdvertises(value)) violations.push(`G1:retired-advertises:${id}:${field}`);
    }
  }
  for (const [id, overlay] of Object.entries(RUN_ID_CAPABILITY_OVERLAYS)) {
    for (const field of widenedFields(overlay.cell, HARNESS_CAPABILITIES[overlay.narrows])) {
      violations.push(`G1:overlay-widens:${id}:${field}`);
    }
  }
  return violations;
}
