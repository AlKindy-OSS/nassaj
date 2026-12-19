/** ADR-268 gen-1 permissions: Claude's mode for the turn and L1 via `OPENCODE_PERMISSION`. */
import { resolveOpenCodePermissionParity } from '../../opencode-run-permissions.js';
import type { OpenCodePermissions } from '../opencode-adapter.js';

/** Gen-1 permission resolution. */
export const OPENCODE_GEN1_PERMISSIONS: OpenCodePermissions = Object.freeze({
  resolveLaunch: resolveOpenCodePermissionParity,
});
