/**
 * ADR-268: OpenCode generation 2 (`@opencode/cli` 2.x). Built in S2 and exercised by the
 * real-binary suite; not selectable by members until the supported set becomes {1, 2} in the
 * release that carries S2 to S6.
 */
import type { OpenCodeAdapter } from '../opencode-adapter.js';

import { OPENCODE_GEN2_EVENTS } from './events.js';
import { OPENCODE_GEN2_LAUNCH } from './launch.js';
import { OPENCODE_GEN2_PARITY_PLUGIN } from './parity-plugin.js';
import { OPENCODE_GEN2_PERMISSIONS } from './permissions.js';
import { OPENCODE_GEN2_SESSION_DELETE } from './session-delete.js';
import { OPENCODE_GEN2_STORE } from './store.js';

/** The gen-2 adapter. */
export const OPENCODE_GEN2_ADAPTER: OpenCodeAdapter = Object.freeze({
  generation: 2,
  launch: OPENCODE_GEN2_LAUNCH,
  parityPlugin: OPENCODE_GEN2_PARITY_PLUGIN,
  events: OPENCODE_GEN2_EVENTS,
  permissions: OPENCODE_GEN2_PERMISSIONS,
  store: OPENCODE_GEN2_STORE,
  sessionDelete: OPENCODE_GEN2_SESSION_DELETE,
});
