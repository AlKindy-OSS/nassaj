/**
 * How a permission mode looks wherever it is shown: the composer bar's mode
 * button and the scheduled-message dialog and rows (B-2043). One source, so a
 * schedule names its mode with the very label and dot the composer bar uses.
 */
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

/** True for the modes that act without stopping to ask for approval. */
export function isUnattendedRiskMode(mode: unknown): boolean {
  return mode === 'auto' || mode === 'bypassPermissions';
}
