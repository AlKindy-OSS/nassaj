/**
 * hold-lock — a Nassaj process that takes the CLI refresh locks through
 * claude-refresh-lock.ts and then sits on them until it is killed. The probe
 * SIGKILLs it to leave a dead Nassaj lock behind (scenario d1).
 * Usage: tsx --tsconfig server/tsconfig.json hold-lock.ts <configDir>
 */

import { acquireRefreshLock } from '../../../server/modules/providers/services/claude-refresh-lock.js';

const configDir = process.argv[2];
if (!configDir) throw new Error('usage: hold-lock.ts <configDir>');
const held = await acquireRefreshLock(configDir, { waitMs: 10_000, pollMs: 100 });
if (!held) {
  process.stdout.write('timeout\n');
  process.exit(2);
}
process.stdout.write('held\n');
setInterval(() => {}, 60_000);
