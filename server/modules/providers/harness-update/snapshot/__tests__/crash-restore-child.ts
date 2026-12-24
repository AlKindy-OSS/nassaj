/**
 * Test-only child: runs restoreStores and hard-exits (simulated crash) right
 * before file operation `index` of `phase`. argv: <manifestDir> <phase> <index> [auto|manual].
 */

import { loadManifest, type RestorePhase } from '../manifest.js';
import { restoreStores } from '../store-backup.js';

const [dir, phase, index, kind = 'auto'] = process.argv.slice(2);
restoreStores(dir, loadManifest(dir), kind as 'auto' | 'manual', {
  assertNoHolders: () => undefined,
  beforeStep: (p: RestorePhase, i: number) => {
    if (p === phase && i === Number(index)) process.exit(137);
  },
});
process.exit(0);
