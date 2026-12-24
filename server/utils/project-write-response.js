/**
 * HTTP answers of the ADR-282 write rule for routes that change files through a project named in
 * the URL. The project's own rule is checked by the route; {@link refuseTargetWrite} adds the
 * projects that hold, or lie inside, the file actually being changed.
 */

import { coerceUserId } from '../modules/projects/services/project-visibility-guard.service.js';
import {
  isProjectTargetWritable,
  projectIdWriteRefusal,
  projectTargetWriteRefusal,
} from '../modules/projects/services/project-path-write.service.js';

/** Sends a {status, body} refusal. */
export function sendWriteRefusal(res, refusal) {
  return res.status(refusal.status).json(refusal.body);
}

/** Answers a caller whom the project's own rule refused: 403 when they see it, else 404. */
export function sendProjectWriteRefusal(req, res, projectId) {
  return sendWriteRefusal(res, projectIdWriteRefusal(projectId, coerceUserId(req.user?.id)));
}

/**
 * Sends the refusal and returns true when one of the resolved `targets` belongs to a project the
 * caller may not write in. `asEntry`: the change removes or renames the target itself, so every
 * project inside it counts too.
 */
export function refuseTargetWrite(req, res, targets, { asEntry = false } = {}) {
  const userId = coerceUserId(req.user?.id);
  if (targets.every((target) => isProjectTargetWritable(target, userId, asEntry))) return false;
  sendWriteRefusal(res, projectTargetWriteRefusal());
  return true;
}
