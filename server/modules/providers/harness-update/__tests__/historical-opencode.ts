import fs from 'node:fs';

import { HARNESS_UPDATE_DESCRIPTORS } from '../descriptors.js';
import { resolveSnapshotRuntime } from '../snapshot-runtime.js';
import { startSnapshotJob } from '../snapshot-update.js';

import { ok } from './harness-world.js';

/** Reproduce an existing pre-migration snapshot without enabling the retired updater. */
export function historicalOpenCodeSnapshot() {
  return startSnapshotJob(HARNESS_UPDATE_DESCRIPTORS.opencode, {
    userId: 1, trigger: 'manual', rt: resolveSnapshotRuntime(),
    mutation: {
      kind: 'update',
      mutate: async ({ layout }) => {
        fs.writeFileSync(layout.binaryPath, 'opencode 1.18.40');
        return ok();
      },
      judge: (_, to) => to?.version === '1.18.40' ? 'succeeded' : 'rollback',
    },
  });
}
