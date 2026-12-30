/**
 * How a permission mode looks wherever it is shown: the composer bar's mode
 * button and the scheduled-message dialog and rows (B-2043). One source, so a
 * schedule names its mode with the very label and dot the composer bar uses.
 */
import { HARNESS_CAPABILITIES, harnessCapabilitiesOf } from '../../../../shared/harness-capabilities.contract';
import { getHarnessAvailabilitySnapshot, type HarnessAvailabilitySnapshot } from '../../../stores/harnessAvailabilityStore';
import { getProviderCapabilities } from '../constants/providerCapabilities';
import type { PermissionMode } from '../types/types';

const DOT_CLASS: Readonly<Record<PermissionMode, string>> = {
  default: 'bg-muted-foreground',
  acceptEdits: 'bg-green-500',
  auto: 'bg-blue-500',
  bypassPermissions: 'bg-orange-500',
  plan: 'bg-primary',
};

const isKnownMode = (mode: unknown): mode is PermissionMode =>
  typeof mode === 'string' && Object.prototype.hasOwnProperty.call(DOT_CLASS, mode);

/** The chat i18n key naming a mode; a missing or unknown mode reads as the default mode. */
export function permissionModeLabelKey(mode: unknown): string {
  return `codex.modes.${isKnownMode(mode) ? mode : 'default'}`;
}

/** The composer bar's dot colour for a mode; a missing or unknown mode gets the default dot, like its label. */
export function permissionModeDotClass(mode: unknown): string {
  return DOT_CLASS[isKnownMode(mode) ? mode : 'default'];
}

/** ADR-275 S12: true when `auto` asks like the default mode, on a harness without a classifier. */
export function autoAsksLikeDefault(mode: unknown, provider: string | null | undefined): boolean {
  return mode === 'auto' && getProviderCapabilities(provider).permissions.autoMode === 'asks_like_default';
}

/** True for the modes that act without stopping to ask for approval on this harness. */
export function isUnattendedRiskMode(mode: unknown, provider: string | null | undefined): boolean {
  return mode === 'bypassPermissions' || (mode === 'auto' && !autoAsksLikeDefault(mode, provider));
}

type ProviderId = string | null | undefined;

/** Whether the active transport can restrict the static descriptor's permission modes. */
export const hasTransportModes = (provider: ProviderId) =>
  harnessCapabilitiesOf(provider) === HARNESS_CAPABILITIES.antigravity;

/** One list for the chat and schedule pickers. Empty means transport support is unknown. */
export function getPermissionModesForProvider(
  provider: ProviderId, snapshot: HarnessAvailabilitySnapshot = getHarnessAvailabilitySnapshot(),
): readonly PermissionMode[] {
  return hasTransportModes(provider)
    ? snapshot.antigravityPermissionModes ?? []
    : getProviderCapabilities(provider).permissions.modes;
}

/** Preserve the requested mode and distinguish unavailable from unconfirmed transport support. */
export function permissionModeStatusKey(provider: ProviderId, mode: unknown, snapshot: HarnessAvailabilitySnapshot) {
  if (!hasTransportModes(provider)) return null;
  const modes = getPermissionModesForProvider(provider, snapshot);
  if (!modes.length) return 'input.modeUnconfirmed';
  return modes.some((value) => value === (mode ?? 'default')) ? null : 'input.modeUnavailable';
}

/** Tab never selects Antigravity bypass. Only the labelled switch can request it explicitly. */
export function nextPermissionMode(
  provider: ProviderId, current: string, explicitBypass?: 'bypassPermissions',
  snapshot: HarnessAvailabilitySnapshot = getHarnessAvailabilitySnapshot(),
) {
  const modes = getPermissionModesForProvider(provider, snapshot);
  const choices = hasTransportModes(provider) && current !== 'bypassPermissions' && !explicitBypass
    ? modes.filter((mode) => mode !== 'bypassPermissions') : modes;
  if (!choices.length) return null;
  const next = choices[(choices.findIndex((mode) => mode === current) + 1) % choices.length];
  return next === current ? null : next;
}
