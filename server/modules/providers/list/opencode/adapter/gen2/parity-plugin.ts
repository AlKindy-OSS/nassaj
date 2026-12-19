/** ADR-268 gen-2 parity plugin: the V2 directory plugin (`server/assets/opencode/v2/index.js`), own digest. */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ensureParityPluginDir, parityRoot } from '../../opencode-parity-launch.js';
import type { OpenCodeParityPlugin } from '../opencode-adapter.js';

const V2_SOURCE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../../assets/opencode/v2/index.js');

/** The content-addressed V2 plugin directory; gen 2 loads it as a `plugins` directory entry. */
function ensure(root: string = parityRoot(), sourceFile: string = V2_SOURCE) {
  return ensureParityPluginDir(root, sourceFile);
}

/** Gen-2 plugin placement and digest. */
export const OPENCODE_GEN2_PARITY_PLUGIN: OpenCodeParityPlugin = Object.freeze({ ensure });
