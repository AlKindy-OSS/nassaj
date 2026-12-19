/**
 * ADR-268 gen-2 permissions: Claude's mode for the turn (the same resolver as gen 1), the
 * gen-2 tool adapter for the engine, and L1 as agent-level `permissions` rulesets.
 */
import { emitOpenCode2Rules } from '@/services/isolation/opencode2-rule-emitter.js';
import { opencode2ParityAdapter } from '@/services/permission-parity/opencode2-claude-tools.js';

import { resolveOpenCodePermissionParity } from '../../opencode-run-permissions.js';
import type { OpenCodePermissions } from '../opencode-adapter.js';

type Resolve = typeof resolveOpenCodePermissionParity;

/** Gen 1's resolution with the gen-2 adapter and emitter. */
const resolveLaunch: Resolve = (options, context, deps = {}) =>
  resolveOpenCodePermissionParity(options, context, { ...deps, adapter: opencode2ParityAdapter, emitL1: emitOpenCode2Rules });

/** Gen-2 permission resolution. */
export const OPENCODE_GEN2_PERMISSIONS: OpenCodePermissions = Object.freeze({ resolveLaunch });
