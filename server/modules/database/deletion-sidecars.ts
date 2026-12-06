import type Database from 'better-sqlite3';

import { purgeSessionContent } from './session-content-purge.js';

/**
 * ADR-241 D2: the T-1634 sidecar delete is a wrapper over the one manifest-derived
 * purge, so the unwired deletion operation and the live paths cannot drift apart.
 * Runs inside the caller's transaction (the batch is persisted in it).
 */
export function deleteSessionSidecars(db: Database.Database, operationId: string): void {
  const members = db.prepare('SELECT session_id FROM session_delete_batch_members WHERE operation_id=?').all(operationId) as Array<{ session_id: string }>;
  const purge = () => purgeSessionContent(db, members.map((row) => row.session_id));
  if (db.inTransaction) purge(); else db.transaction(purge)();
}

/** Project-only reconciliation bookkeeping is removed before the project; history/Universal evidence is retained. */
export function deleteProjectSidecars(db: Database.Database, projectId: string): void {
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='reconcile_archived_projects'").get()) {
    db.prepare('DELETE FROM reconcile_archived_projects WHERE project_id=?').run(projectId);
  }
}
