/** ADR-268 gen-1 parity plugin: the V1 `nassaj-claude-parity.js` channel client (ADR-226). */
import { ensureParityPluginDir } from '../../opencode-parity-launch.js';
import type { OpenCodeParityPlugin } from '../opencode-adapter.js';

/** Gen-1 plugin placement and digest. */
export const OPENCODE_GEN1_PARITY_PLUGIN: OpenCodeParityPlugin = Object.freeze({
  ensure: ensureParityPluginDir,
});
