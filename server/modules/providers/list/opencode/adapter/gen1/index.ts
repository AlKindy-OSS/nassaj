/** ADR-268: OpenCode generation 1 (`opencode-ai` 1.x), today's behaviour behind the seam. */
import type { OpenCodeAdapter } from '../opencode-adapter.js';

import { OPENCODE_GEN1_EVENTS } from './events.js';
import { OPENCODE_GEN1_LAUNCH } from './launch.js';
import { OPENCODE_GEN1_PARITY_PLUGIN } from './parity-plugin.js';
import { OPENCODE_GEN1_PERMISSIONS } from './permissions.js';
import { OPENCODE_GEN1_SESSION_DELETE } from './session-delete.js';
import { OPENCODE_GEN1_STORE } from './store.js';

/** The gen-1 adapter. */
export const OPENCODE_GEN1_ADAPTER: OpenCodeAdapter = Object.freeze({
  generation: 1,
  launch: OPENCODE_GEN1_LAUNCH,
  parityPlugin: OPENCODE_GEN1_PARITY_PLUGIN,
  events: OPENCODE_GEN1_EVENTS,
  permissions: OPENCODE_GEN1_PERMISSIONS,
  store: OPENCODE_GEN1_STORE,
  sessionDelete: OPENCODE_GEN1_SESSION_DELETE,
});
