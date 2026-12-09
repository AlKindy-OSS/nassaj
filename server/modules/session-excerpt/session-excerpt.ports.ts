/**
 * ADR-249: production collaborators of the excerpt resolver. Loaded lazily by
 * the chat chokepoint, only for a send that carries `excerptInclude`.
 */
import { findOwningProject, sessionExcerptAuditDb, sessionsDb } from '@/modules/database/index.js';
import { isSessionAccessibleByUser, sessionsService } from '@/modules/providers/index.js';
// eslint-disable-next-line boundaries/no-unknown -- ADR-210: display masking is a leaf service shared by every viewer egress.
import { isDisplayMaskingEnabled } from '@/services/display-secret-mask.js';

import type { ExcerptSession, SessionExcerptPorts } from './session-excerpt.service.js';

/** The live ports: database rows, the shared read predicate and the masked history reader. */
export function productionSessionExcerptPorts(): SessionExcerptPorts {
  return {
    getSession: (sessionId) => (sessionsDb.getSessionById(sessionId) as ExcerptSession | undefined) ?? null,
    canRead: (sessionId, projectPath, userId) => isSessionAccessibleByUser(sessionId, projectPath, userId, 'read'),
    owningProject: (rawPath) => findOwningProject(rawPath),
    maskingEnabled: () => isDisplayMaskingEnabled(),
    readHistory: (sessionId, userId, options) => sessionsService.fetchHistory(sessionId, userId, options),
    audit: (row) => sessionExcerptAuditDb.record(row),
  };
}
