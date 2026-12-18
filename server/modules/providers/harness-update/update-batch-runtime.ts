/** Binds batch orchestration to the ordinary manual update path and real CLI health probes. */
import { userDb } from '@/modules/database/index.js';

import { HarnessBatches } from './update-batches.js';
import { getHarnessUpdateJob, waitForHarnessUpdateJob } from './update-jobs.js';
import { startHarnessUpdate } from './update.service.js';
import {
  getHarnessVersionStatus, invalidateInstalledVersion, readInstalledHarnessVersion,
} from './version-status.service.js';

export const harnessBatches = new HarnessBatches({
  owner: userId => userDb.getUserById(userId)?.role === 'owner',
  inspect: id => {
    invalidateInstalledVersion(id);
    return getHarnessVersionStatus(id, { getJob: getHarnessUpdateJob });
  },
  launch: (id, userId) => startHarnessUpdate(id, { userId, trigger: 'manual', installedOnly: true }),
  settle: waitForHarnessUpdateJob,
  readJob: getHarnessUpdateJob,
  installed: id => {
    invalidateInstalledVersion(id);
    return readInstalledHarnessVersion(id, { strict: true });
  },
});
