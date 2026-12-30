import type Database from 'better-sqlite3';
export type DeletionDisposition = 'root' | 'cascade' | 'transactional_delete' | 'content_blank' | 'retained_ledger'
  | 'isolated_retention' | 'logical_retirement' | 'unrelated_identity';
export type DeletionDependency = Readonly<{ table: string; column: string; disposition: DeletionDisposition }>;

/** Exhaustive fixed inventory. A new dependency is rejected until explicitly classified/reviewed. */
export const DELETION_DEPENDENCIES: readonly DeletionDependency[] = Object.freeze([
  // T-2294: keep the idempotency trail (ids and opaque request fingerprints, never task content).
  { table: 'session_creation_ledger', column: 'source_session_id', disposition: 'retained_ledger' },
  { table: 'session_creation_ledger', column: 'session_id', disposition: 'retained_ledger' },
  { table: 'closed_sessions', column: 'session_id', disposition: 'transactional_delete' },
  // ADR-241 D5/D6: agent-review evidence is append-only by trigger and RESTRICT-linked; it holds ids,
  // enums, timestamps and hashes of agent result payloads (not of user-typed text). Retained.
  { table: 'agent_review_agent_bindings', column: 'session_id', disposition: 'retained_ledger' },
  { table: 'agent_review_current', column: 'session_id', disposition: 'retained_ledger' },
  { table: 'agent_review_events', column: 'session_id', disposition: 'retained_ledger' },
  { table: 'agent_review_ingestion_heads', column: 'session_id', disposition: 'retained_ledger' },
  { table: 'agent_review_quarantine_incidents', column: 'session_id', disposition: 'retained_ledger' },
  { table: 'agent_review_receipts', column: 'session_id', disposition: 'retained_ledger' },
  { table: 'agent_review_results', column: 'session_id', disposition: 'retained_ledger' },
  { table: 'agent_review_states', column: 'session_id', disposition: 'retained_ledger' },
  { table: 'connector_owner_auth_sessions', column: 'session_id', disposition: 'unrelated_identity' },
  { table: 'connector_owner_operation_nonces', column: 'session_id', disposition: 'unrelated_identity' },
  { table: 'conversation_shadow_authorizations', column: 'project_id', disposition: 'logical_retirement' },
  { table: 'conversation_usage_snapshots', column: 'project_id', disposition: 'retained_ledger' },
  { table: 'conversation_usage_snapshots', column: 'project_path', disposition: 'retained_ledger' },
  { table: 'conversation_usage_snapshots', column: 'session_id', disposition: 'retained_ledger' },
  { table: 'conversations', column: 'project_id', disposition: 'logical_retirement' },
  { table: 'deletion_source_manifest_members', column: 'session_id', disposition: 'retained_ledger' },
  { table: 'deletion_source_manifests', column: 'project_id', disposition: 'retained_ledger' },
  { table: 'device_account_slots', column: 'device_session_id', disposition: 'unrelated_identity' },
  // B-1514: created by migrateDocumentShares (startup migration, not schema.js); FK ON DELETE CASCADE to projects.
  { table: 'document_shares', column: 'project_id', disposition: 'cascade' },
  { table: 'message_authors', column: 'session_id', disposition: 'transactional_delete' },
  { table: 'message_coordination_ingress', column: 'session_id', disposition: 'transactional_delete' },
  { table: 'pending_server_actions', column: 'session_id', disposition: 'transactional_delete' },
  // B-1876 / ADR-219 relay, created by startup migrations (not schema.ts). Per-session runtime
  // baselines (agent origin hop, cost total, spawn mode in session_permission_modes) are owned
  // sidecars: meaningless once the session row is gone and its tombstone blocks re-adoption.
  { table: 'peer_agent_origin_hops', column: 'session_id', disposition: 'transactional_delete' },
  // Relay rows are keyed by from/to_session_id (not scanned); project_id is write-only metadata.
  // They are the exactly-once proof, charged-cost and hold-decision trail shared with the
  // surviving peer session, so they are retained like the other ledgers.
  { table: 'peer_holds', column: 'project_id', disposition: 'retained_ledger' },
  // ADR-241 D3 / ADR-219 amendment: the text and its hashes are blanked on both sides (deleted when
  // no party survives); a text-free trail stays for the surviving peer.
  { table: 'peer_holds', column: 'from_session_id', disposition: 'content_blank' },
  { table: 'peer_holds', column: 'to_session_id', disposition: 'content_blank' },
  { table: 'peer_messages', column: 'project_id', disposition: 'retained_ledger' },
  { table: 'peer_messages', column: 'from_session_id', disposition: 'content_blank' },
  { table: 'peer_messages', column: 'to_session_id', disposition: 'content_blank' },
  { table: 'peer_session_cost_totals', column: 'session_id', disposition: 'transactional_delete' },
  { table: 'permission_launch_decisions', column: 'project_id', disposition: 'retained_ledger' },
  { table: 'permission_launch_decisions', column: 'session_id', disposition: 'retained_ledger' },
  { table: 'permission_launch_decisions', column: 'device_session_id', disposition: 'unrelated_identity' },
  { table: 'project_cost_daily', column: 'project_id', disposition: 'retained_ledger' },
  { table: 'project_cost_daily', column: 'project_path', disposition: 'retained_ledger' },
  { table: 'project_delete_intents', column: 'project_id', disposition: 'transactional_delete' },
  { table: 'project_deletion_records', column: 'project_id', disposition: 'retained_ledger' },
  { table: 'project_generations', column: 'project_id', disposition: 'retained_ledger' },
  { table: 'project_lifecycle_transitions', column: 'project_id', disposition: 'retained_ledger' },
  { table: 'project_members', column: 'project_id', disposition: 'cascade' },
  { table: 'project_tombstones', column: 'project_id', disposition: 'retained_ledger' },
  { table: 'projects', column: 'project_id', disposition: 'root' },
  { table: 'projects', column: 'project_path', disposition: 'root' },
  { table: 'projects__new', column: 'project_id', disposition: 'root' },
  { table: 'projects__new', column: 'project_path', disposition: 'root' },
  { table: 'provider_run_failures', column: 'session_id', disposition: 'transactional_delete' },
  { table: 'reconcile_archived_projects', column: 'project_id', disposition: 'transactional_delete' },
  { table: 'response_turn_metrics', column: 'session_id', disposition: 'transactional_delete' },
  // B-213: one row per live provider CLI (ids and kernel identity only). Hard delete is refused
  // while such a run is alive (orphan-runs busy source), so a purge only ever drops ended rows.
  { table: 'run_liveness', column: 'session_id', disposition: 'transactional_delete' },
  { table: 'response_turn_metrics_v2', column: 'session_id', disposition: 'transactional_delete' },
  { table: 'scheduled_messages', column: 'session_id', disposition: 'transactional_delete' },
  { table: 'session_agents_cache', column: 'session_id', disposition: 'cascade' },
  { table: 'session_agents_cache__new', column: 'session_id', disposition: 'transactional_delete' },
  { table: 'session_agents_meta', column: 'session_id', disposition: 'cascade' },
  { table: 'session_agents_meta__new', column: 'session_id', disposition: 'transactional_delete' },
  { table: 'session_artifact_cleanup_outbox', column: 'project_id', disposition: 'retained_ledger' },
  { table: 'session_artifact_cleanup_outbox', column: 'session_id', disposition: 'retained_ledger' },
  // ADR-241: actor identity of a deleted chat (FK cascade on the live shape; explicit for older ones).
  { table: 'session_actor_model_observations_v2', column: 'session_id', disposition: 'transactional_delete' },
  { table: 'session_actors_meta_v2', column: 'session_id', disposition: 'transactional_delete' },
  { table: 'session_actors_v2', column: 'session_id', disposition: 'transactional_delete' },
  // ADR-243 §2: person notes, FK ON DELETE CASCADE to sessions (ADR-241 purge removes them with the session).
  // Named note_session (not *session_id) so a rolled-back release's endsWith('session_id') scan never sees it.
  { table: 'session_chat_notes', column: 'note_session', disposition: 'cascade' },
  { table: 'session_delete_batch_members', column: 'project_id', disposition: 'retained_ledger' },
  { table: 'session_delete_batch_members', column: 'session_id', disposition: 'retained_ledger' },
  { table: 'session_delete_intents', column: 'session_id', disposition: 'transactional_delete' },
  // ADR-249 §10: excerpt audit (ids and counts only); purged with either session it names.
  { table: 'session_excerpt_audit', column: 'requester_session_id', disposition: 'transactional_delete' },
  { table: 'session_excerpt_audit', column: 'source_session_id', disposition: 'transactional_delete' },
  { table: 'session_generation_bindings', column: 'project_id', disposition: 'retained_ledger' },
  { table: 'session_generation_bindings', column: 'session_id', disposition: 'retained_ledger' },
  { table: 'session_internal_messages', column: 'session_id', disposition: 'cascade' },
  // ADR-238: FK ON DELETE CASCADE to session_internal_rooms (itself cascading from sessions). Named
  // room_session_id so a rolled-back release (which scans only session_id) never sees it as unclassified.
  { table: 'session_internal_notifications', column: 'room_session_id', disposition: 'cascade' },
  // ADR-239 I2: the rebuild's transient copy, never visible after its savepoint commits or rolls back.
  // Classified defensively so an interrupted process can never make session deletion throw.
  { table: 'session_internal_notifications__new', column: 'room_session_id', disposition: 'transactional_delete' },
  { table: 'session_internal_room_members', column: 'session_id', disposition: 'cascade' },
  { table: 'session_internal_rooms', column: 'session_id', disposition: 'cascade' },
  { table: 'session_outcome_reads', column: 'session_id', disposition: 'transactional_delete' },
  { table: 'session_permission_modes', column: 'session_id', disposition: 'transactional_delete' },
  // ADR-273 L6: a session's credential pins leave with the session (and its content purge).
  { table: 'session_credential_pins', column: 'session_id', disposition: 'transactional_delete' },
  // ADR-241 D9: the absence grace queue (ids only); its row leaves when its own sweep purges.
  { table: 'session_purge_queue', column: 'queued_session_ref', disposition: 'transactional_delete' },
  { table: 'session_participants', column: 'session_id', disposition: 'cascade' },
  { table: 'session_run_outcomes', column: 'session_id', disposition: 'transactional_delete' },
  { table: 'session_shares', column: 'project_id', disposition: 'cascade' },
  { table: 'session_shares', column: 'session_id', disposition: 'transactional_delete' },
  { table: 'session_tombstones', column: 'project_path', disposition: 'retained_ledger' },
  { table: 'session_tombstones', column: 'session_id', disposition: 'retained_ledger' },
  { table: 'session_workspace_modes', column: 'project_path', disposition: 'transactional_delete' },
  { table: 'session_workspace_modes', column: 'session_id', disposition: 'transactional_delete' },
  { table: 'sessions', column: 'project_path', disposition: 'root' },
  { table: 'sessions', column: 'session_id', disposition: 'root' },
  { table: 'sessions__new', column: 'project_path', disposition: 'root' },
  { table: 'sessions__new', column: 'session_id', disposition: 'root' },
  { table: 'starred_sessions', column: 'session_id', disposition: 'transactional_delete' },
  { table: 'turn_supervisor_hosted_context', column: 'project_path', disposition: 'transactional_delete' },
  { table: 'turn_supervisor_hosted_context', column: 'session_id', disposition: 'transactional_delete' },
  { table: 'turn_supervisor_hosted_results', column: 'project_path', disposition: 'transactional_delete' },
  { table: 'turn_supervisor_hosted_results', column: 'session_id', disposition: 'transactional_delete' },
  { table: 'turn_supervisor_turns', column: 'session_id', disposition: 'transactional_delete' },
  { table: 'usage_duration_events', column: 'project_id', disposition: 'retained_ledger' },
  { table: 'usage_duration_events', column: 'project_path', disposition: 'retained_ledger' },
  { table: 'usage_duration_events', column: 'session_id', disposition: 'retained_ledger' },
  { table: 'usage_request_events', column: 'project_id', disposition: 'retained_ledger' },
  { table: 'usage_request_events', column: 'project_path', disposition: 'retained_ledger' },
  { table: 'usage_request_events', column: 'session_id', disposition: 'retained_ledger' },
  { table: 'usage_request_occurrences', column: 'session_id', disposition: 'retained_ledger' },
  { table: 'usage_statistics_runs', column: 'session_id', disposition: 'isolated_retention' },
  { table: 'usage_statistics_runs', column: 'root_session_id', disposition: 'isolated_retention' },
  { table: 'usage_statistics_lineage', column: 'root_session_id', disposition: 'isolated_retention' },
  { table: 'usage_statistics_facts', column: 'run_id', disposition: 'cascade' },
  { table: 'usage_statistics_lineage', column: 'run_id', disposition: 'cascade' },
  { table: 'usage_source_snapshots_v3', column: 'run_id', disposition: 'cascade' },
  { table: 'usage_run_events_v3', column: 'run_id', disposition: 'cascade' },
  { table: 'usage_retention_v3', column: 'run_id', disposition: 'isolated_retention' },
  { table: 'usage_v3_preflight_authorities', column: 'root_session_id', disposition: 'isolated_retention' },
  { table: 'usage_v3_preflight_receipts', column: 'root_session_id', disposition: 'isolated_retention' },
  { table: 'usage_v3_canonical_runs', column: 'root_session_id', disposition: 'isolated_retention' },
  { table: 'usage_root_authority_v3', column: 'root_session_id', disposition: 'isolated_retention' },
  { table: 'usage_source_links', column: 'session_id', disposition: 'retained_ledger' },
]);

/** True for a column name the fail-closed scan inspects (ADR-241 D6). */
export function isScannedDependencyColumn(column: string): boolean {
  return column === 'project_id' || column === 'project_path' || column === 'queued_session_ref' || column.endsWith('session_id');
}

/**
 * Every `table.column` of the live schema that the scan inspects but the manifest does
 * not classify. Parameterized table-valued PRAGMA; optional tables are included.
 * ADR-241 D6: every column ending in `session_id` (incl. `from_`/`to_`/`room_`/`root_`/
 * `device_session_id`), plus `project_id`, `project_path` and `queued_session_ref`.
 */
export function findUnclassifiedDependencies(db: Database.Database): string[] {
  const found = db.prepare(`SELECT m.name AS table_name, p.name AS column_name
    FROM sqlite_master m JOIN pragma_table_info(m.name) p
    WHERE m.type='table' AND (p.name IN ('project_id','project_path','queued_session_ref') OR p.name LIKE '%session_id')`)
    .all() as Array<{ table_name: string; column_name: string }>;
  const known = new Set(DELETION_DEPENDENCIES.map(row => `${row.table}.${row.column}`));
  return found.filter(row => isScannedDependencyColumn(row.column_name))
    .map(row => `${row.table_name}.${row.column_name}`).filter(key => !known.has(key)).sort();
}

/** Fail-closed: throws `DELETION_DEPENDENCY_UNCLASSIFIED` when any scanned column is unclassified. */
export function assertDeletionDependencies(db: Database.Database): void {
  if (findUnclassifiedDependencies(db).length > 0) throw new Error('DELETION_DEPENDENCY_UNCLASSIFIED');
}
