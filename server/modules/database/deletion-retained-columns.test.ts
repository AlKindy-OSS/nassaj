/**
 * ADR-241 D5/D6 (stage 4) CI checks over a database built by the REAL startup path
 * (plus the lazily created agent-review and hosted-result tables):
 *  - every column of every retained ledger keyed by a session id is classified
 *    `metadata` (kept: ids, numbers, enums, timestamps, hashes of agent artifacts) or
 *    `scrub` (blanked on purge); a new column fails until classified;
 *  - parity: every manifest `transactional_delete` keyed by a session id has exactly one
 *    purge statement and every statement a manifest entry; `content_blank` entries are
 *    exactly the relay tables handled by the peer purge; scrubs target retained ledgers.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { applyAgentReviewSchema } from './agent-review-lifecycle.migration.js';
import { closeConnection, getConnection } from './connection.js';
import { DELETION_DEPENDENCIES } from './deletion-dependency-manifest.js';
import { initializeDatabase } from './init-db.js';
import { stopReconcileScheduler } from './project-reconcile.service.js';
import { PURGE_DELETE_TARGETS, PURGE_SCRUB_TARGETS } from './session-content-purge.js';

const S = 'scrub';
const AGENT_REVIEW = 'metadata (ids, enums, timestamps, hashes of agent result payloads; immutable)';

/** Column classification of every retained ledger. Only `scrub` columns are blanked. */
const RETAINED_COLUMNS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  session_creation_ledger: Object.fromEntries(['user_id', 'source_session_id', 'request_hash', 'item_index',
    'batch_hash', 'client_msg_id', 'session_id', 'accepted', 'status', 'code', 'created_at'].map((c) => [c, 'metadata'])),
  conversation_usage_snapshots: Object.fromEntries([
    ...['session_id', 'attribution_kind', 'attribution_id', 'attribution_scope', 'provider', 'harness', 'project_id',
      'project_path', 'revision', 'generation', 'snapshot_status', 'as_of', 'measured', 'ingest_complete', 'pricing_complete',
      'request_count', 'output_max_count', 'input_tokens', 'output_tokens', 'cache_write_5m_tokens', 'cache_write_1h_tokens',
      'cache_read_tokens', 'cost_usd', 'reported_work_duration_ms', 'breakdown_json', 'error_code', 'created_at', 'updated_at',
    ].map((c) => [c, 'metadata']),
    ['error_message', S],
  ]),
  permission_launch_decisions: Object.fromEntries(['decision_id', 'user_id', 'principal_id', 'authentication_kind',
    'authorization_generation', 'authentication_credential_id', 'device_session_id', 'device_slot_id', 'device_generation',
    'launch_id', 'session_id', 'project_id', 'workspace_digest', 'provider', 'body', 'engine', 'entrypoint', 'purpose',
    'requested_profile', 'contract_version', 'profile_digest', 'capability_digest', 'release_build', 'protocol_generation',
    'verdict', 'reason_codes_json', 'state', 'terminal_outcome', 'revision', 'created_at_ms', 'updated_at_ms',
  ].map((c) => [c, c === 'body' ? 'metadata (harness name, not message text)' : 'metadata'])),
  session_tombstones: Object.fromEntries(['session_id', 'provider', 'project_path', 'source_path', 'deleted_at', 'deleted_by',
    'operation_id'].map((c) => [c, 'metadata'])),
  usage_duration_events: Object.fromEntries(['event_id', 'source_key', 'source_generation', 'session_id', 'project_id',
    'project_path', 'kind', 'started_at', 'ended_at', 'duration_ms', 'attribution_kind', 'attribution_id', 'created_at',
  ].map((c) => [c, 'metadata'])),
  usage_request_events: Object.fromEntries(['session_id', 'request_key', 'attribution_kind', 'attribution_id',
    'attribution_scope', 'occurred_at', 'provider', 'harness', 'project_id', 'project_path', 'model', 'input_tokens',
    'output_tokens', 'cache_write_5m_tokens', 'cache_write_1h_tokens', 'cache_read_tokens', 'output_max', 'is_subagent',
    'attribution_confidence', 'created_at', 'updated_at'].map((c) => [c, 'metadata'])),
  usage_request_occurrences: Object.fromEntries(['event_id', 'source_key', 'source_generation', 'byte_start', 'byte_end',
    'session_id', 'request_key', 'attribution_kind', 'attribution_id', 'attribution_scope', 'created_at',
  ].map((c) => [c, 'metadata'])),
  usage_source_links: Object.fromEntries(['parent_source_key', 'child_source_key', 'relation', 'session_id', 'agent_id',
    'generation', 'discovered_at'].map((c) => [c, 'metadata'])),
  agent_review_agent_bindings: Object.fromEntries(['session_id', 'source_container_id', 'tool_use_id', 'task_id', 'agent_id',
    'launch_sequence', 'binding_sequence', 'launch_evidence_sha256', 'binding_evidence_sha256', 'lifecycle',
    'last_completion_sequence', 'last_completion_evidence_sha256', 'revision', 'created_at', 'updated_at',
  ].map((c) => [c, AGENT_REVIEW])),
  agent_review_current: Object.fromEntries(['session_id', 'source', 'agent_id', 'result_generation', 'source_container_id',
    'source_sequence', 'pointer_revision', 'selected_at'].map((c) => [c, AGENT_REVIEW])),
  agent_review_events: Object.fromEntries(['event_id', 'session_id', 'source', 'agent_id', 'result_generation',
    'event_sequence', 'event_type', 'prior_status', 'new_status', 'prior_revision', 'new_revision', 'actor_user_id',
    'server_time', 'idempotency_key', 'request_fingerprint_sha256'].map((c) => [c, AGENT_REVIEW])),
  agent_review_ingestion_heads: Object.fromEntries(['session_id', 'source', 'source_container_id', 'file_dev', 'file_ino',
    'last_complete_ordinal', 'last_complete_offset', 'stable_size', 'rolling_prefix_sha256', 'last_result_sequence',
    'revision', 'updated_at'].map((c) => [c, AGENT_REVIEW])),
  agent_review_quarantine_incidents: Object.fromEntries(['incident_id', 'session_id', 'source', 'scope', 'scope_agent_id',
    'source_container_id', 'incident_generation', 'state', 'reason', 'evidence_sha256', 'revision', 'quarantined_at',
    'recovered_at', 'recovery_evidence_sha256', 'recovery_observation_count', 'recovery_observation_chain_sha256',
  ].map((c) => [c, AGENT_REVIEW])),
  agent_review_receipts: Object.fromEntries(['idempotency_key', 'request_fingerprint_sha256', 'actor_user_id', 'session_id',
    'source', 'agent_id', 'result_generation', 'action', 'expected_revision', 'resulting_revision', 'resulting_status',
    'created_at'].map((c) => [c, AGENT_REVIEW])),
  agent_review_results: Object.fromEntries(['session_id', 'source', 'agent_id', 'result_generation', 'source_container_id',
    'source_sequence', 'launch_evidence_sha256', 'completion_evidence_sha256', 'result_payload_sha256', 'observed_at',
  ].map((c) => [c, AGENT_REVIEW])),
  agent_review_states: Object.fromEntries(['session_id', 'source', 'agent_id', 'result_generation', 'status', 'revision',
    'review_started_at', 'resolved_at', 'reviewed_by_user_id'].map((c) => [c, AGENT_REVIEW])),
};

test('every column of every retained session ledger built at startup is classified metadata or scrub', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'b1880-retained-'));
  const previous = process.env.DATABASE_PATH;
  closeConnection();
  process.env.DATABASE_PATH = path.join(directory, 'db.sqlite');
  try {
    await initializeDatabase();
    stopReconcileScheduler();
    const db = getConnection();
    db.transaction(() => applyAgentReviewSchema(db))();
    const retained = [...new Set(DELETION_DEPENDENCIES
      .filter((dep) => dep.disposition === 'retained_ledger' && dep.column.endsWith('session_id')).map((dep) => dep.table))];
    for (const table of retained) {
      const columns = (db.prepare('SELECT name FROM pragma_table_info(?)').all(table) as Array<{ name: string }>).map((c) => c.name);
      if (columns.length === 0) continue; // not created by the startup path (e.g. unwired T-1634 ledgers)
      const classified = RETAINED_COLUMNS[table];
      assert.ok(classified, `retained ledger ${table} has no column classification`);
      for (const column of columns) assert.ok(classified[column], `unclassified retained column ${table}.${column}`);
    }
  } finally {
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH = previous;
    await rm(directory, { recursive: true, force: true });
  }
});

test('purge statements and the manifest are in parity', () => {
  const special = new Set(['sessions', 'sessions__new', 'turn_supervisor_turns', 'message_coordination_ingress',
    'session_delete_intents', 'session_purge_queue']);
  const expected = DELETION_DEPENDENCIES
    .filter((dep) => dep.disposition === 'transactional_delete' && dep.column.endsWith('session_id') && !special.has(dep.table))
    .map((dep) => `${dep.table}.${dep.column}`).sort();
  const actual = PURGE_DELETE_TARGETS.map(([table, column]) => `${table}.${column}`).sort();
  assert.deepEqual(actual, expected);
  assert.equal(new Set(actual).size, actual.length, 'exactly one statement per entry');
  const blank = DELETION_DEPENDENCIES.filter((dep) => dep.disposition === 'content_blank').map((dep) => `${dep.table}.${dep.column}`).sort();
  assert.deepEqual(blank, ['peer_holds.from_session_id', 'peer_holds.to_session_id', 'peer_messages.from_session_id', 'peer_messages.to_session_id']);
  for (const [table, keyColumn, textColumn] of PURGE_SCRUB_TARGETS) {
    assert.ok(DELETION_DEPENDENCIES.some((dep) => dep.table === table && dep.column === keyColumn && dep.disposition === 'retained_ledger'));
    assert.equal(RETAINED_COLUMNS[table]?.[textColumn], S, `${table}.${textColumn} is a classified scrub column`);
  }
  const scrubbed = Object.entries(RETAINED_COLUMNS).flatMap(([table, columns]) =>
    Object.entries(columns).filter(([, kind]) => kind === S).map(([column]) => `${table}.${column}`)).sort();
  assert.deepEqual(scrubbed, PURGE_SCRUB_TARGETS.map(([table, , column]) => `${table}.${column}`).sort());
});
