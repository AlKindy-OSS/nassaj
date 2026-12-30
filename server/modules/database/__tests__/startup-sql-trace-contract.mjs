import assert from 'node:assert/strict';

// Reviewed executed security effects: order, multiplicity, method and phase are contractual.
// The device-wallet schema (15098dccc) is the one reviewed multi-statement exec: its
// triggers need `;` inside BEGIN/END, so it is admitted only by exact reviewed text.
// ADR-194 (T-1962): the four additive SSO DDL statements (one per exec) and the
// two TTL sweeps of expired test evidence at boot are reviewed effects too.
// ADR-196 (T-1970): the four additive session_shares DDL statements (one per exec).
// ADR-203 (T-2003): the one additive user_harness_files_mode CREATE TABLE.
// ADR-205 (T-2013): the session_shares column probe and the mode/ref_key ALTERs (fresh boot).
// ADR-212 (T-2035): login_throttle and revoked_token_sids (table + index each), the users probe
// and the token_epoch ALTER.
// ADR-213 (T-2037): the shell_oneshot_runs table + index (durable one-shot runId ledger).
// B-213: the run_liveness table (durable run liveness ledger), right after the one-shot ledger.
// T-2202: the push_subscriptions probe, the event_level ALTER, push_outbox (table + two indexes).
// ADR-281 (T-2275): reminders (table + due index), right after the push outbox.
// ADR-H20 (S6): sso_device_sessions, sso_device_session_idp_sids and oidc_logout_jtis (table + index each).
// ADR-219 S1 (T-2072): peer_messages (table + four indexes), peer_session_cost_totals, peer_agent_origin_hops, session_permission_modes.
// ADR-219 P2 (T-2208): the session_permission_modes probe and the peer_parked_at ALTER (park after Stop).
// ADR-219 P2 (T-2276): a peer_messages probe and the run_user_id ALTER (whose account a message runs on), right after it.
// ADR-219 P2a-min (T-2074): peer_holds (table + four indexes), the peer_messages probe and the hold_id ALTER.
// ADR-241 (B-1880): the session_purge_queue table and four purge lookup indexes (one per exec).
// ADR-240 D1 (B-1881): three DROP TRIGGER IF EXISTS for the API-key generation triggers the
// forward snapshot still carries (one per exec, idempotent, no row change).
// ADR-239 (T-2143): the message_coordination_ingress probe and the two nullable mention ALTERs.
// B-1891 (ADR-238/239): the ADR-187 team-chat DDL (12 statements, one per exec), then the
// notification rebuild: a table-scoped foreign_key_check, scratch drop + create, the row copy,
// swap (drop + rename), six indexes and the closing foreign_key_check. Once main-chat mentions
// are ready, the ADR-239 M1 boot sweep adds one UPDATE after the turn-lease heartbeats.
// ADR-243 §2 (T-2154): session_chat_notes (table + index) before the rebuild snapshot, the
// rebuild target gains note_id and the chat_note CHECK branch, and the note index pair follows
// the ingress pair.
// ADR-242 (B-1892): the admitted schema catch-up, 83 rows, one statement per exec, in D6 order:
// part 1 = update_jobs (auto_activate ALTER), then amendment A1's reviewed deferral rebuild
// (VACUUM INTO backup with its integrity_check and foreign_key_check, PRAGMA foreign_keys = OFF and
// its read-back, BEGIN, scratch drop + create, row copy, swap, COMMIT, foreign_keys = ON,
// foreign_key_check, the one-active index drop + create and two index re-asserts, the closing
// foreign_keys read-back), then command_board (settled_at ALTER); group 1a (two receipt ALTERs)
// before the ADR-239 mention step; part 2 = ingress delivery (three ALTERs, three indexes),
// permission device (three ALTERs), step-up (one ALTER), identities (two ALTERs, two indexes),
// project link (one ALTER), credential grants (table + index, then the T-2159 selection table and
// its idempotent backfill INSERT OR IGNORE ... SELECT, which fills only pairs with no choice), local models (table, index, ALTER),
// connector provisioning (four tables + index, schema only), usage v3 (30 single statements; its
// seven triggers are reviewed multi-statement exceptions by exact text, then two top-up ALTERs) and
// the username index (no-duplicate branch). Column probes are SELECTs (pragma_table_info) and are
// not effects.
// ADR-249 (T-2165): catch-up group session_excerpt between ingress delivery and permission device:
// the delivered_content and excerpt_refs_json ALTERs, then session_excerpt_audit (table + index).
// Update stage timers (24a4b6f00): after the deferral index re-asserts, source_update_state_log
// (table + index, one per exec) and its two AFTER triggers on source_update_jobs, each a reviewed
// multi-statement exception by exact text (`;` inside BEGIN/END).
// T-2212 (writers-direct): peer dispatcher start retires every still-`held` peer_holds row once
// (expired / hold_retired, bound params, WHERE state = 'held' only), after the turn-lease
// heartbeats and before the ADR-239 M1 mention sweep.
// B-2005 (B-2002, d1370bdd2): right after that retirement, dispatcher start requeues every
// `deferred_quota` peer_messages row once (queued, cause/next_attempt_at cleared, bound updated_at,
// WHERE state = 'deferred_quota' only), still before the ADR-239 M1 mention sweep.
// B-2053 (ADR-259 D1, f32a18c22): pinEngineRetentionAtBoot() runs before the first spawn and, when
// it changes the operator's cleanupPeriodDays (the cold fixture has none), records one audit
// engine_retention_pin_restored (prepared INSERT, metadata fileClass/oldValue/newValue only, no
// personal data); it lands after the SSO proof pruning and before turn-supervisor recovery. No
// isolated user dir exists in the fixture, so exactly one row; a pinned host records none.
// ADR-273 (T-2260): scheduled_messages gains the nullable credential_id (create text + guarded ALTER);
// after the T-2159 selections, the credential registry: four tables and three indexes (one per exec),
// then one INSERT OR IGNORE ... SELECT per shareable unit (7) that gives each member their first
// credential's row. The fixture holds no share, so the reconcile writes nothing. No secret, no
// personal data; the snapshot of the ordinary path is not on this path.
// T-2273: a Linux node on which nobody launched Claude yet arms its redaction check: one app_config
// write (when it was armed) and its audit_log row, before the audit row that was already here.
// T-2278 (ADR-282): recordUnaddedLaunchers writes project_visibility.launcher_record_v1 and
// project_unadded_launchers_recorded together, before the queued steer sweep. No membership changes.
const reviewedEffects = [
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "ALTER TABLE source_update_jobs ADD COLUMN auto_activate INTEGER NOT NULL DEFAULT 0 CHECK (auto_activate IN (0, 1))",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "run",
    "sql": "VACUUM INTO ?",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "pragma",
    "sql": "integrity_check",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "pragma",
    "sql": "foreign_key_check",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "PRAGMA foreign_keys = OFF",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "pragma",
    "sql": "foreign_keys",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "BEGIN TRANSACTION",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "DROP TABLE IF EXISTS source_update_jobs__new",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "\n  CREATE TABLE source_update_jobs__new (\n    id TEXT PRIMARY KEY NOT NULL,\n    expected_version TEXT NOT NULL,\n    owner_id INTEGER NOT NULL,\n    idempotency_key_hash TEXT NOT NULL,\n    request_fingerprint TEXT NOT NULL,\n    strategy TEXT NOT NULL CHECK (strategy IN ('git-checkout-v2','release-layout-v2')),\n    state TEXT NOT NULL DEFAULT 'accepted' CHECK (state IN (\n      'awaiting_sessions',\n      'accepted','resolving','resolved','downloading','archive_verified',\n      'extracting','staging','candidate_sealed','restart_queued','activating',\n      'runtime_verifying','activated','rollback_pending','rolled_back','failed',\n      'superseded','manual_recovery_required','cancelled'\n    )),\n    worker_fence INTEGER,\n    transaction_id TEXT UNIQUE,\n    release_id TEXT,\n    release_tag TEXT,\n    release_asset_id TEXT,\n    release_asset_name TEXT,\n    release_asset_size INTEGER,\n    release_asset_sha256 TEXT,\n    archive_sha256 TEXT,\n    activation_identity_sha256 TEXT,\n    release_commit TEXT,\n    source_tree_sha256 TEXT,\n    expected_server_build_id TEXT,\n    expected_client_build_id TEXT,\n    progress_seq INTEGER NOT NULL DEFAULT 0 CHECK (progress_seq >= 0),\n    auto_activate INTEGER NOT NULL DEFAULT 0 CHECK (auto_activate IN (0, 1)),\n    defer_until_idle INTEGER NOT NULL DEFAULT 0 CHECK (defer_until_idle IN (0, 1)),\n    deferral_deadline_at INTEGER,\n    deferral_rearm_count INTEGER NOT NULL DEFAULT 0 CHECK (deferral_rearm_count >= 0),\n    idle_observed_at INTEGER,\n    error_code TEXT,\n    error_message TEXT,\n    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,\n    started_at DATETIME,\n    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,\n    completed_at DATETIME,\n    FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE RESTRICT,\n    UNIQUE (owner_id, idempotency_key_hash)\n  )",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "INSERT INTO source_update_jobs__new (id, expected_version, owner_id, idempotency_key_hash, request_fingerprint, strategy, state, worker_fence, transaction_id, release_id, release_tag, release_asset_id, release_asset_name, release_asset_size, release_asset_sha256, archive_sha256, activation_identity_sha256, release_commit, source_tree_sha256, expected_server_build_id, expected_client_build_id, progress_seq, auto_activate, error_code, error_message, created_at, started_at, updated_at, completed_at)\n               SELECT id, expected_version, owner_id, idempotency_key_hash, request_fingerprint, strategy, state, worker_fence, transaction_id, release_id, release_tag, release_asset_id, release_asset_name, release_asset_size, release_asset_sha256, archive_sha256, activation_identity_sha256, release_commit, source_tree_sha256, expected_server_build_id, expected_client_build_id, progress_seq, auto_activate, error_code, error_message, created_at, started_at, updated_at, completed_at FROM source_update_jobs",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "DROP TABLE source_update_jobs",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "ALTER TABLE source_update_jobs__new RENAME TO source_update_jobs",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "COMMIT",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "PRAGMA foreign_keys = ON",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "pragma",
    "sql": "foreign_key_check",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "DROP INDEX IF EXISTS idx_source_update_one_active",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "\n  CREATE UNIQUE INDEX idx_source_update_one_active\n    ON source_update_jobs((1)) WHERE state IN (\n      'awaiting_sessions',\n      'accepted','resolving','resolved','downloading','archive_verified','extracting',\n      'staging','candidate_sealed','restart_queued','activating','runtime_verifying','rollback_pending'\n    )",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_source_update_jobs_status_created\n             ON source_update_jobs(state, created_at)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_source_update_jobs_lease\n             ON source_update_jobs(state, worker_fence)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TABLE IF NOT EXISTS source_update_state_log (\n        job_id TEXT NOT NULL,\n        state TEXT NOT NULL,\n        entered_at_ms INTEGER NOT NULL\n      )",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_source_update_state_log_job\n        ON source_update_state_log(job_id, entered_at_ms)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TRIGGER IF NOT EXISTS trg_source_update_state_log_insert\n        AFTER INSERT ON source_update_jobs\n      BEGIN\n        INSERT INTO source_update_state_log(job_id, state, entered_at_ms) VALUES (NEW.id, NEW.state, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER));\n      END",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TRIGGER IF NOT EXISTS trg_source_update_state_log_update\n        AFTER UPDATE OF state ON source_update_jobs WHEN NEW.state IS NOT OLD.state\n      BEGIN\n        INSERT INTO source_update_state_log(job_id, state, entered_at_ms) VALUES (NEW.id, NEW.state, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER));\n      END",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "pragma",
    "sql": "foreign_keys",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "ALTER TABLE pending_server_actions ADD COLUMN settled_at DATETIME",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TABLE IF NOT EXISTS scheduled_messages (\n    id TEXT PRIMARY KEY NOT NULL,\n    user_id INTEGER NOT NULL,\n    session_id TEXT NOT NULL,\n    content TEXT NOT NULL,\n    options_json TEXT NOT NULL DEFAULT '{}',\n    scheduled_for TEXT NOT NULL,\n    available_at TEXT NOT NULL,\n    status TEXT NOT NULL DEFAULT 'pending'\n      CHECK (status IN ('pending', 'running', 'sent', 'failed', 'cancelled')),\n    attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),\n    max_attempts INTEGER NOT NULL DEFAULT 3 CHECK (max_attempts BETWEEN 1 AND 10),\n    lease_token TEXT,\n    lease_expires_at TEXT,\n    last_error_code TEXT,\n    sent_at TEXT,\n    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,\n    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,\n    credential_id TEXT,\n    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,\n    FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE\n)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "all",
    "sql": "PRAGMA table_info(scheduled_messages)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "ALTER TABLE scheduled_messages ADD COLUMN credential_id TEXT",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_scheduled_messages_user_status\n      ON scheduled_messages(user_id, status, scheduled_for DESC)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_scheduled_messages_due\n      ON scheduled_messages(status, available_at, lease_expires_at)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE UNIQUE INDEX IF NOT EXISTS idx_scheduled_messages_lease_token\n      ON scheduled_messages(lease_token) WHERE lease_token IS NOT NULL",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TABLE IF NOT EXISTS device_sessions (\n      id TEXT PRIMARY KEY,\n      secret_hash TEXT NOT NULL UNIQUE,\n      expires_at INTEGER NOT NULL,\n      revoked_at INTEGER,\n      active_slot_id TEXT,\n      generation INTEGER NOT NULL DEFAULT 1 CHECK (generation > 0),\n      created_at INTEGER NOT NULL,\n      FOREIGN KEY (active_slot_id) REFERENCES device_account_slots(id)\n    );\n    CREATE TABLE IF NOT EXISTS device_account_slots (\n      id TEXT PRIMARY KEY,\n      device_session_id TEXT NOT NULL,\n      user_id INTEGER NOT NULL,\n      created_at INTEGER NOT NULL,\n      last_used_at INTEGER NOT NULL,\n      password_stamp INTEGER NOT NULL,\n      revoked_at INTEGER,\n      FOREIGN KEY (device_session_id) REFERENCES device_sessions(id) ON DELETE CASCADE,\n      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE RESTRICT,\n      UNIQUE(device_session_id, user_id)\n    );\n    CREATE INDEX IF NOT EXISTS idx_device_slots_session ON device_account_slots(device_session_id, revoked_at);\n    CREATE TRIGGER IF NOT EXISTS device_session_active_slot_valid_insert\n    BEFORE INSERT ON device_sessions WHEN NEW.active_slot_id IS NOT NULL AND NOT EXISTS (\n      SELECT 1 FROM device_account_slots WHERE id=NEW.active_slot_id AND device_session_id=NEW.id AND revoked_at IS NULL\n    ) BEGIN SELECT RAISE(ABORT, 'device_active_slot_invalid'); END;\n    CREATE TRIGGER IF NOT EXISTS device_session_active_slot_valid_update\n    BEFORE UPDATE OF active_slot_id ON device_sessions WHEN NEW.active_slot_id IS NOT NULL AND NOT EXISTS (\n      SELECT 1 FROM device_account_slots WHERE id=NEW.active_slot_id AND device_session_id=NEW.id AND revoked_at IS NULL\n    ) BEGIN SELECT RAISE(ABORT, 'device_active_slot_invalid'); END;\n    CREATE TRIGGER IF NOT EXISTS device_slot_cannot_revoke_active\n    BEFORE UPDATE OF revoked_at ON device_account_slots WHEN NEW.revoked_at IS NOT NULL AND EXISTS (\n      SELECT 1 FROM device_sessions WHERE active_slot_id=OLD.id AND revoked_at IS NULL\n    ) BEGIN SELECT RAISE(ABORT, 'device_active_slot_revocation'); END;",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "all",
    "sql": "PRAGMA table_info(device_sessions)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "all",
    "sql": "PRAGMA table_info(device_account_slots)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TABLE IF NOT EXISTS document_shares (\n    id TEXT PRIMARY KEY, project_id TEXT NOT NULL, relative_path TEXT NOT NULL,\n    audience TEXT NOT NULL CHECK(audience IN ('members','client')), token_hash TEXT,\n    root_dev TEXT NOT NULL, root_ino TEXT NOT NULL, created_by INTEGER NOT NULL,\n    created_at TEXT NOT NULL, expires_at TEXT, revoked_at TEXT, source_missing_at TEXT,\n    FOREIGN KEY(project_id) REFERENCES projects(project_id) ON DELETE CASCADE\n  )",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS document_shares_project ON document_shares(project_id)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TABLE IF NOT EXISTS session_shares (\n    id TEXT PRIMARY KEY, session_id TEXT NOT NULL, project_id TEXT NOT NULL,\n    owner_user_id INTEGER NOT NULL, token_hash TEXT NOT NULL, created_by INTEGER NOT NULL,\n    created_at TEXT NOT NULL, expires_at TEXT NOT NULL, revoked_at TEXT, revoke_reason TEXT,\n    snapshot BLOB, snapshot_sha256 TEXT NOT NULL, up_to_message_id TEXT NOT NULL,\n    message_count INTEGER NOT NULL, redaction_counts TEXT NOT NULL,\n    view_count INTEGER NOT NULL DEFAULT 0, last_viewed_at TEXT,\n    sweep_miss_count INTEGER NOT NULL DEFAULT 0,\n    FOREIGN KEY(project_id) REFERENCES projects(project_id) ON DELETE CASCADE\n  )",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS session_shares_session ON session_shares(session_id)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS session_shares_creator ON session_shares(created_by)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS session_shares_liveness ON session_shares(revoked_at, expires_at)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "all",
    "sql": "PRAGMA table_info(session_shares)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "ALTER TABLE session_shares ADD COLUMN mode TEXT NOT NULL\n  DEFAULT 'snapshot' CHECK (mode IN ('snapshot', 'live'))",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "ALTER TABLE session_shares ADD COLUMN ref_key BLOB",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TABLE IF NOT EXISTS sso_oidc_config (\n  slot TEXT PRIMARY KEY CHECK (slot IN ('active','draft')),\n  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0,1)),\n  issuer TEXT NOT NULL,\n  client_id TEXT NOT NULL,\n  client_auth TEXT NOT NULL\n    CHECK (client_auth IN ('none','client_secret_basic','client_secret_post')),\n  client_secret_enc TEXT,\n  secret_version INTEGER NOT NULL DEFAULT 0,\n  extra_scopes TEXT NOT NULL DEFAULT '',\n  redirect_uri TEXT,\n  role_claim_path TEXT NOT NULL,\n  role_rules_json TEXT NOT NULL,\n  tenant_mode TEXT NOT NULL CHECK (tenant_mode IN ('none','claim','role_grant_scope')),\n  tenant_claim_path TEXT,\n  tenant_values_json TEXT NOT NULL DEFAULT '[]',\n  jit_enabled INTEGER NOT NULL DEFAULT 0 CHECK (jit_enabled IN (0,1)),\n  attestation_max_age_hours INTEGER NOT NULL DEFAULT 12\n    CHECK (attestation_max_age_hours BETWEEN 1 AND 24),\n  allow_private_network INTEGER NOT NULL DEFAULT 0 CHECK (allow_private_network IN (0,1)),\n  issuer_port INTEGER CHECK (issuer_port IS NULL OR issuer_port BETWEEN 1 AND 65535),\n  pinned_endpoints_json TEXT,\n  discovery_flags_json TEXT,\n  runtime_fault TEXT,\n  config_hash TEXT NOT NULL,\n  draft_version INTEGER NOT NULL DEFAULT 0,\n  version INTEGER NOT NULL DEFAULT 0,\n  updated_at INTEGER,\n  updated_by INTEGER\n)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TABLE IF NOT EXISTS sso_test_results (\n  id TEXT PRIMARY KEY CHECK (length(id) = 43),\n  owner_user_id INTEGER NOT NULL,\n  config_hash TEXT NOT NULL,\n  result_json TEXT NOT NULL,\n  created_at INTEGER NOT NULL,\n  consumed_at INTEGER\n)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TABLE IF NOT EXISTS sso_apply_proofs (\n  id INTEGER PRIMARY KEY,\n  owner_user_id INTEGER NOT NULL,\n  config_hash TEXT NOT NULL,\n  draft_version INTEGER NOT NULL,\n  kind TEXT NOT NULL CHECK (kind IN ('discovery','sign_in')),\n  passed INTEGER NOT NULL CHECK (passed IN (0,1)),\n  shape_flags TEXT,\n  created_at INTEGER NOT NULL\n)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_sso_apply_proofs_binding\n  ON sso_apply_proofs (owner_user_id, config_hash, draft_version, kind)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TABLE IF NOT EXISTS user_harness_files_mode (\n  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,\n  mode TEXT NOT NULL CHECK (mode IN ('shared','private')),\n  updated_at INTEGER NOT NULL\n)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TABLE IF NOT EXISTS login_throttle (\n  key_hash TEXT PRIMARY KEY,\n  failures INTEGER NOT NULL,\n  first_failure_at INTEGER NOT NULL,\n  locked_until INTEGER,\n  lock_count INTEGER NOT NULL DEFAULT 0,\n  updated_at INTEGER NOT NULL\n)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_login_throttle_updated_at ON login_throttle(updated_at)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TABLE IF NOT EXISTS revoked_token_sids (\n  sid TEXT PRIMARY KEY,\n  user_id INTEGER NOT NULL,\n  revoked_at INTEGER NOT NULL,\n  expires_at INTEGER NOT NULL\n)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_revoked_token_sids_expires_at ON revoked_token_sids(expires_at)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "all",
    "sql": "PRAGMA table_info(users)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "ALTER TABLE users ADD COLUMN token_epoch INTEGER NOT NULL DEFAULT 0 CHECK (token_epoch >= 0)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TABLE IF NOT EXISTS shell_oneshot_runs (\n  user_id INTEGER NOT NULL,\n  run_id TEXT NOT NULL,\n  consumed_at INTEGER NOT NULL,\n  state TEXT NOT NULL DEFAULT 'started' CHECK (state IN ('started', 'finished', 'refused')),\n  exit_code INTEGER,\n  ended_at INTEGER,\n  PRIMARY KEY (user_id, run_id)\n)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_shell_oneshot_runs_ended_at ON shell_oneshot_runs(ended_at)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "all",
    "sql": "PRAGMA table_info(push_subscriptions)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "ALTER TABLE push_subscriptions ADD COLUMN event_level TEXT NOT NULL DEFAULT 'all' CHECK (event_level IN ('all', 'important', 'none'))",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TABLE IF NOT EXISTS push_outbox (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  endpoint TEXT NOT NULL REFERENCES push_subscriptions(endpoint) ON DELETE CASCADE,\n  payload_json TEXT NOT NULL,\n  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),\n  next_attempt_at INTEGER NOT NULL,\n  expires_at INTEGER NOT NULL,\n  created_at INTEGER NOT NULL\n)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_push_outbox_next_attempt_at ON push_outbox(next_attempt_at)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_push_outbox_endpoint ON push_outbox(endpoint)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TABLE IF NOT EXISTS reminders (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,\n  origin_project TEXT,\n  body TEXT NOT NULL CHECK (length(body) BETWEEN 1 AND 1000),\n  due_at INTEGER NOT NULL,\n  created_at INTEGER NOT NULL,\n  fired_at INTEGER,\n  toasted_at INTEGER,\n  push_checked_at INTEGER,\n  read_at INTEGER\n)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_reminders_due ON reminders(due_at) WHERE fired_at IS NULL",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TABLE IF NOT EXISTS run_liveness (\n  session_id TEXT NOT NULL,\n  provider TEXT NOT NULL,\n  boot_id TEXT NOT NULL,\n  cli_pid INTEGER NOT NULL,\n  cli_start_ticks TEXT NOT NULL,\n  run_tag TEXT,\n  starter_user_id INTEGER,\n  server_pid INTEGER NOT NULL,\n  server_start_ticks TEXT NOT NULL,\n  recorded_at INTEGER NOT NULL,\n  PRIMARY KEY (session_id, boot_id, cli_pid, cli_start_ticks)\n)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TABLE IF NOT EXISTS sso_device_sessions (\n  refresh_sid TEXT PRIMARY KEY,\n  user_id INTEGER NOT NULL,\n  issuer TEXT NOT NULL,\n  login_hint TEXT,\n  owner_tier INTEGER NOT NULL DEFAULT 0 CHECK (owner_tier IN (0, 1)),\n  created_at INTEGER NOT NULL,\n  last_seen_at INTEGER NOT NULL,\n  last_recheck_at INTEGER NOT NULL,\n  privileged_until INTEGER,\n  prune_after INTEGER NOT NULL\n)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_sso_device_sessions_prune_after ON sso_device_sessions(prune_after)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TABLE IF NOT EXISTS sso_device_session_idp_sids (\n  issuer TEXT NOT NULL,\n  idp_sid TEXT NOT NULL,\n  refresh_sid TEXT NOT NULL,\n  added_at INTEGER NOT NULL,\n  PRIMARY KEY (issuer, idp_sid, refresh_sid)\n)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_sso_device_session_idp_sids_refresh_sid ON sso_device_session_idp_sids(refresh_sid)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TABLE IF NOT EXISTS oidc_logout_jtis (\n  issuer TEXT NOT NULL,\n  jti TEXT NOT NULL,\n  expires_at INTEGER NOT NULL,\n  PRIMARY KEY (issuer, jti)\n)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_oidc_logout_jtis_expires_at ON oidc_logout_jtis(expires_at)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TABLE IF NOT EXISTS peer_messages (\n  id TEXT PRIMARY KEY NOT NULL,\n  ref_token TEXT NOT NULL UNIQUE,\n  chain_id TEXT NOT NULL,\n  from_user_id INTEGER NOT NULL,\n  from_session_id TEXT NOT NULL,\n  from_agent_id TEXT,\n  from_mode TEXT NOT NULL,\n  stamped_mode TEXT,\n  to_user_id INTEGER,\n  to_session_id TEXT NOT NULL,\n  project_id TEXT,\n  body TEXT NOT NULL,\n  body_sha256 TEXT NOT NULL,\n  body_bytes INTEGER NOT NULL CHECK (body_bytes >= 0),\n  summary TEXT,\n  hop INTEGER NOT NULL CHECK (hop >= 1),\n  parent_id TEXT,\n  notify_when_idle INTEGER NOT NULL DEFAULT 0,\n  state TEXT NOT NULL CHECK (state IN ('queued', 'delivering', 'delivered', 'refused', 'deferred_quota', 'failed')),\n  cause TEXT,\n  delivery_path TEXT,\n  approval_text_hash TEXT,\n  approval_target_mode TEXT,\n  approved_by INTEGER,\n  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),\n  next_attempt_at INTEGER,\n  proof_scan_offset INTEGER,\n  cost_usd_charged REAL,\n  created_at INTEGER NOT NULL,\n  updated_at INTEGER NOT NULL,\n  delivered_at INTEGER\n)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_peer_messages_to_user_state ON peer_messages(to_user_id, state)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_peer_messages_to_session ON peer_messages(to_session_id, state, created_at)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_peer_messages_from_session ON peer_messages(from_session_id, created_at)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_peer_messages_from_user ON peer_messages(from_user_id, created_at)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TABLE IF NOT EXISTS peer_session_cost_totals (\n  session_id TEXT PRIMARY KEY NOT NULL,\n  total_cost_usd REAL NOT NULL CHECK (total_cost_usd >= 0),\n  updated_at INTEGER NOT NULL\n)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TABLE IF NOT EXISTS peer_agent_origin_hops (\n  session_id TEXT NOT NULL,\n  agent_id TEXT NOT NULL,\n  origin_hop INTEGER NOT NULL CHECK (origin_hop >= 0),\n  created_at INTEGER NOT NULL,\n  PRIMARY KEY (session_id, agent_id)\n)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TABLE IF NOT EXISTS session_permission_modes (\n  session_id TEXT NOT NULL,\n  owner_user_id INTEGER NOT NULL,\n  permission_mode TEXT NOT NULL,\n  updated_at INTEGER NOT NULL,\n  PRIMARY KEY (session_id, owner_user_id)\n)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "all",
    "sql": "PRAGMA table_info(session_permission_modes)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "ALTER TABLE session_permission_modes ADD COLUMN peer_parked_at INTEGER",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "all",
    "sql": "PRAGMA table_info(peer_messages)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "ALTER TABLE peer_messages ADD COLUMN run_user_id INTEGER",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TABLE IF NOT EXISTS peer_holds (\n  id TEXT PRIMARY KEY NOT NULL,\n  chain_id TEXT NOT NULL,\n  from_user_id INTEGER NOT NULL,\n  from_session_id TEXT NOT NULL,\n  from_agent_id TEXT,\n  from_mode TEXT NOT NULL,\n  to_user_id INTEGER NOT NULL,\n  to_session_id TEXT NOT NULL,\n  project_id TEXT,\n  body TEXT NOT NULL,\n  body_sha256 TEXT NOT NULL,\n  body_bytes INTEGER NOT NULL CHECK (body_bytes >= 0),\n  summary TEXT,\n  hop INTEGER NOT NULL CHECK (hop >= 1),\n  parent_id TEXT,\n  hold_causes TEXT NOT NULL CHECK (hold_causes IN ('cross_member', 'mode_mismatch', 'cross_member+mode_mismatch')),\n  state TEXT NOT NULL CHECK (state IN ('held', 'promoted', 'rejected', 'expired', 'cancelled')),\n  hold_version INTEGER NOT NULL DEFAULT 1 CHECK (hold_version >= 1),\n  cause TEXT,\n  target_mode_shown TEXT,\n  decided_by INTEGER,\n  decided_auth_kind TEXT,\n  decided_at INTEGER,\n  reject_reason TEXT,\n  message_id TEXT,\n  expires_at INTEGER NOT NULL,\n  created_at INTEGER NOT NULL,\n  updated_at INTEGER NOT NULL\n)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_peer_holds_to_user_state ON peer_holds(to_user_id, state, created_at)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_peer_holds_to_session_state ON peer_holds(to_session_id, state)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_peer_holds_from_to_state ON peer_holds(from_user_id, to_user_id, state)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_peer_holds_state_expires ON peer_holds(state, expires_at)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "all",
    "sql": "PRAGMA table_info(peer_messages)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "ALTER TABLE peer_messages ADD COLUMN hold_id TEXT",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TABLE IF NOT EXISTS session_creation_ledger (\n  user_id INTEGER NOT NULL,\n  source_session_id TEXT NOT NULL,\n  request_hash TEXT NOT NULL CHECK (length(request_hash) = 64),\n  item_index INTEGER NOT NULL CHECK (item_index BETWEEN 0 AND 5),\n  batch_hash TEXT NOT NULL CHECK (length(batch_hash) = 64),\n  client_msg_id TEXT NOT NULL UNIQUE,\n  session_id TEXT UNIQUE,\n  accepted INTEGER NOT NULL DEFAULT 0 CHECK (accepted IN (0,1)),\n  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','created','accepted','completed','failed')),\n  code TEXT,\n  created_at INTEGER NOT NULL,\n  PRIMARY KEY (user_id, source_session_id, request_hash, item_index)\n)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_session_creation_rate ON session_creation_ledger(user_id, created_at)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TABLE IF NOT EXISTS session_purge_queue (\n  queued_session_ref TEXT PRIMARY KEY NOT NULL,\n  reason TEXT NOT NULL CHECK (reason IN ('transcript_absent_prune', 'transcript_unlinked')),\n  queued_at_ms INTEGER NOT NULL CHECK (queued_at_ms >= 0)\n)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_pending_server_actions_session ON pending_server_actions(session_id)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_peer_holds_from_session ON peer_holds(from_session_id)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_starred_sessions_session ON starred_sessions(session_id)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_session_outcome_reads_session ON session_outcome_reads(session_id)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "DROP TRIGGER IF EXISTS trg_api_keys_authorization_generation_insert",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "DROP TRIGGER IF EXISTS trg_api_keys_authorization_generation_update",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "DROP TRIGGER IF EXISTS trg_api_keys_authorization_generation_delete",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "ALTER TABLE message_coordination_ingress ADD COLUMN claude_user_uuid TEXT",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "ALTER TABLE message_coordination_ingress ADD COLUMN claude_payload_sha256 TEXT",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "all",
    "sql": "PRAGMA table_info(message_coordination_ingress)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "ALTER TABLE message_coordination_ingress ADD COLUMN mention_origin TEXT",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "ALTER TABLE message_coordination_ingress ADD COLUMN mention_resolved_at TEXT",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "ALTER TABLE message_coordination_ingress ADD COLUMN delivery_kind TEXT NOT NULL\n      DEFAULT 'message' CHECK (delivery_kind IN ('message', 'steer'))",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "ALTER TABLE message_coordination_ingress ADD COLUMN turn_id TEXT",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "ALTER TABLE message_coordination_ingress ADD COLUMN delivery_status TEXT\n      CHECK (delivery_status IS NULL OR delivery_status IN ('queued', 'delivered', 'unconfirmed', 'rejected'))",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE UNIQUE INDEX IF NOT EXISTS idx_coordination_claude_uuid\n       ON message_coordination_ingress(provider, claude_user_uuid) WHERE claude_user_uuid IS NOT NULL",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_coordination_claude_owner_session\n       ON message_coordination_ingress(user_id, provider, session_id) WHERE claude_user_uuid IS NOT NULL",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_coordination_steer_session\n     ON message_coordination_ingress(session_id, turn_id) WHERE delivery_kind = 'steer'",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "ALTER TABLE message_coordination_ingress ADD COLUMN delivered_content TEXT",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "ALTER TABLE message_coordination_ingress ADD COLUMN excerpt_refs_json TEXT",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TABLE IF NOT EXISTS session_excerpt_audit (\n    id INTEGER PRIMARY KEY AUTOINCREMENT,\n    requester_session_id TEXT,\n    source_session_id TEXT NOT NULL,\n    sender_user_id INTEGER NOT NULL,\n    client_msg_id TEXT,\n    turns_included INTEGER NOT NULL DEFAULT 0,\n    turns_omitted INTEGER NOT NULL DEFAULT 0,\n    token_estimate INTEGER NOT NULL DEFAULT 0,\n    outcome TEXT NOT NULL,\n    created_at TEXT NOT NULL\n)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_session_excerpt_audit_source\n     ON session_excerpt_audit(source_session_id)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "ALTER TABLE permission_launch_decisions ADD COLUMN device_session_id TEXT",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "ALTER TABLE permission_launch_decisions ADD COLUMN device_slot_id TEXT",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "ALTER TABLE permission_launch_decisions ADD COLUMN device_generation INTEGER CHECK (device_generation IS NULL OR device_generation > 0)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "ALTER TABLE webauthn_credentials ADD COLUMN step_up_eligible INTEGER NOT NULL DEFAULT 0",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "ALTER TABLE user_identities ADD COLUMN last_attested_at INTEGER",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "ALTER TABLE user_identities ADD COLUMN owner_sso_opt_in_at INTEGER",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_user_identities_user_id ON user_identities(user_id)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE UNIQUE INDEX IF NOT EXISTS idx_user_identities_user_issuer ON user_identities(user_id, issuer)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "ALTER TABLE projects ADD COLUMN link_url TEXT",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "\nCREATE TABLE IF NOT EXISTS provider_credential_grants (\n    owner_user_id INTEGER NOT NULL,\n    grantee_user_id INTEGER NOT NULL,\n    provider TEXT NOT NULL,\n    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,\n    declined_at DATETIME,\n    PRIMARY KEY (owner_user_id, grantee_user_id, provider),\n    CHECK (owner_user_id <> grantee_user_id),\n    FOREIGN KEY (owner_user_id) REFERENCES users(id) ON DELETE CASCADE,\n    FOREIGN KEY (grantee_user_id) REFERENCES users(id) ON DELETE CASCADE\n)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_provider_credential_grants_grantee ON provider_credential_grants(grantee_user_id, provider)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "\nCREATE TABLE IF NOT EXISTS provider_credential_selections (\n    grantee_user_id INTEGER NOT NULL,\n    provider TEXT NOT NULL,\n    owner_user_id INTEGER,\n    selected_at DATETIME DEFAULT CURRENT_TIMESTAMP,\n    PRIMARY KEY (grantee_user_id, provider),\n    CHECK (owner_user_id IS NULL OR owner_user_id <> grantee_user_id),\n    FOREIGN KEY (grantee_user_id) REFERENCES users(id) ON DELETE CASCADE\n)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "\nINSERT OR IGNORE INTO provider_credential_selections (grantee_user_id, provider, owner_user_id)\nSELECT k.grantee_user_id, k.provider, COALESCE(\n  (SELECT g.owner_user_id FROM provider_credential_grants g JOIN users u ON u.id = g.owner_user_id\n    WHERE g.grantee_user_id = k.grantee_user_id AND g.provider = k.provider AND g.declined_at IS NULL\n      AND u.is_active = 1 AND u.status = 'active'\n    ORDER BY g.created_at ASC, g.owner_user_id ASC LIMIT 1),\n  (SELECT g.owner_user_id FROM provider_credential_grants g\n    WHERE g.grantee_user_id = k.grantee_user_id AND g.provider = k.provider AND g.declined_at IS NULL\n    ORDER BY g.created_at ASC, g.owner_user_id ASC LIMIT 1))\nFROM (SELECT DISTINCT grantee_user_id, provider FROM provider_credential_grants) k",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "\nCREATE TABLE IF NOT EXISTS credentials (\n    id TEXT PRIMARY KEY,\n    owner_user_id INTEGER NOT NULL,\n    unit TEXT NOT NULL,\n    kind TEXT,\n    seq INTEGER NOT NULL,\n    is_primary INTEGER NOT NULL DEFAULT 0,\n    display_name TEXT,\n    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,\n    removed_at DATETIME,\n    CHECK (is_primary IN (0, 1)),\n    CHECK (is_primary = 1 OR kind IN ('subscription', 'api_key')),\n    CHECK (display_name IS NULL OR length(display_name) BETWEEN 1 AND 64),\n    UNIQUE (owner_user_id, unit, seq),\n    FOREIGN KEY (owner_user_id) REFERENCES users(id) ON DELETE CASCADE\n)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE UNIQUE INDEX IF NOT EXISTS idx_credentials_one_primary ON credentials(owner_user_id, unit) WHERE is_primary = 1 AND removed_at IS NULL",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE UNIQUE INDEX IF NOT EXISTS idx_credentials_display_name ON credentials(owner_user_id, unit, display_name) WHERE display_name IS NOT NULL AND removed_at IS NULL",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "\nCREATE TABLE IF NOT EXISTS credential_grants (\n    credential_id TEXT NOT NULL,\n    grantee_user_id INTEGER NOT NULL,\n    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,\n    declined_at DATETIME,\n    PRIMARY KEY (credential_id, grantee_user_id),\n    FOREIGN KEY (credential_id) REFERENCES credentials(id) ON DELETE CASCADE,\n    FOREIGN KEY (grantee_user_id) REFERENCES users(id) ON DELETE CASCADE\n)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_credential_grants_grantee ON credential_grants(grantee_user_id)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "\nCREATE TABLE IF NOT EXISTS credential_defaults (\n    user_id INTEGER NOT NULL,\n    unit TEXT NOT NULL,\n    credential_id TEXT NOT NULL,\n    selected_at DATETIME DEFAULT CURRENT_TIMESTAMP,\n    PRIMARY KEY (user_id, unit),\n    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE\n)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "\nCREATE TABLE IF NOT EXISTS session_credential_pins (\n    session_id TEXT NOT NULL,\n    user_id INTEGER NOT NULL,\n    unit TEXT NOT NULL,\n    credential_id TEXT NOT NULL,\n    pinned_at DATETIME DEFAULT CURRENT_TIMESTAMP,\n    PRIMARY KEY (session_id, user_id, unit)\n)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "run",
    "sql": "INSERT OR IGNORE INTO credentials\n  (id, owner_user_id, unit, kind, seq, is_primary)\n  SELECT 'p' || u.id || '-' || ?, u.id, ?, NULL, 1, 1 FROM users u",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "run",
    "sql": "INSERT OR IGNORE INTO credentials\n  (id, owner_user_id, unit, kind, seq, is_primary)\n  SELECT 'p' || u.id || '-' || ?, u.id, ?, NULL, 1, 1 FROM users u",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "run",
    "sql": "INSERT OR IGNORE INTO credentials\n  (id, owner_user_id, unit, kind, seq, is_primary)\n  SELECT 'p' || u.id || '-' || ?, u.id, ?, NULL, 1, 1 FROM users u",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "run",
    "sql": "INSERT OR IGNORE INTO credentials\n  (id, owner_user_id, unit, kind, seq, is_primary)\n  SELECT 'p' || u.id || '-' || ?, u.id, ?, NULL, 1, 1 FROM users u",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "run",
    "sql": "INSERT OR IGNORE INTO credentials\n  (id, owner_user_id, unit, kind, seq, is_primary)\n  SELECT 'p' || u.id || '-' || ?, u.id, ?, NULL, 1, 1 FROM users u",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "run",
    "sql": "INSERT OR IGNORE INTO credentials\n  (id, owner_user_id, unit, kind, seq, is_primary)\n  SELECT 'p' || u.id || '-' || ?, u.id, ?, NULL, 1, 1 FROM users u",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "run",
    "sql": "INSERT OR IGNORE INTO credentials\n  (id, owner_user_id, unit, kind, seq, is_primary)\n  SELECT 'p' || u.id || '-' || ?, u.id, ?, NULL, 1, 1 FROM users u",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TABLE IF NOT EXISTS local_model_servers (\n    id TEXT PRIMARY KEY,\n    owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,\n    provider_id TEXT NOT NULL UNIQUE,\n    name TEXT NOT NULL,\n    base_url TEXT NOT NULL,\n    runtime TEXT NOT NULL,\n    models_json TEXT NOT NULL DEFAULT '[]',\n    created_at TEXT NOT NULL DEFAULT (datetime('now')),\n    updated_at TEXT NOT NULL DEFAULT (datetime('now'))\n  )",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_local_model_servers_owner ON local_model_servers(owner_id)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "ALTER TABLE local_model_servers ADD COLUMN verified_address TEXT",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TABLE IF NOT EXISTS connector_provisioning_attempts (\n  provisioning_id TEXT PRIMARY KEY,\n  installation_id TEXT NOT NULL,\n  provider_id TEXT NOT NULL,\n  request_key_hash TEXT NOT NULL,\n  nonce_hash TEXT NOT NULL,\n  state TEXT NOT NULL CHECK (state IN ('planned','verifying_origin','registering_dcr','ready','blocked','manual_recovery','cancelled')),\n  origin TEXT,\n  origin_revision INTEGER,\n  trust_generation TEXT,\n  trust_digest TEXT,\n  evidence_json TEXT NOT NULL DEFAULT '{}',\n  external_receipt_digest TEXT,\n  reason_code TEXT,\n  created_at_ms INTEGER NOT NULL,\n  updated_at_ms INTEGER NOT NULL,\n  UNIQUE (installation_id, request_key_hash)\n)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TABLE IF NOT EXISTS connector_provisioning_locks (\n  installation_id TEXT NOT NULL,\n  provider_id TEXT NOT NULL,\n  provisioning_id TEXT NOT NULL,\n  owner_token_hash TEXT NOT NULL,\n  expires_at_ms INTEGER NOT NULL,\n  PRIMARY KEY (installation_id, provider_id)\n)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TABLE IF NOT EXISTS connector_provisioning_installation_eligibility (\n  installation_id TEXT PRIMARY KEY,\n  eligible INTEGER NOT NULL CHECK (eligible = 1),\n  created_at_ms INTEGER NOT NULL\n)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TABLE IF NOT EXISTS connector_provisioning_provider_effects (\n  installation_id TEXT NOT NULL,\n  provider_id TEXT NOT NULL,\n  provisioning_id TEXT NOT NULL,\n  nonce_hash TEXT NOT NULL,\n  state TEXT NOT NULL CHECK (state IN ('dcr_reserved','dcr_possible_effect','dcr_registered')),\n  created_at_ms INTEGER NOT NULL,\n  updated_at_ms INTEGER NOT NULL,\n  PRIMARY KEY (installation_id, provider_id),\n  UNIQUE (provisioning_id)\n)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_connector_provisioning_attempt_state\n  ON connector_provisioning_attempts(installation_id, state, updated_at_ms)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TABLE IF NOT EXISTS usage_root_authority_v3 (\n    root_session_id TEXT PRIMARY KEY NOT NULL CHECK (length(root_session_id) BETWEEN 1 AND 512),\n    authority_token INTEGER NOT NULL DEFAULT 0 CHECK (authority_token >= 0),\n    active_run_id TEXT CHECK (active_run_id IS NULL OR length(active_run_id) BETWEEN 1 AND 512),\n    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP\n)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TABLE IF NOT EXISTS usage_statistics_runs (\n    run_id TEXT PRIMARY KEY NOT NULL CHECK (length(run_id) BETWEEN 1 AND 512),\n    session_id TEXT NOT NULL CHECK (length(session_id) BETWEEN 1 AND 512),\n    root_session_id TEXT NOT NULL CHECK (length(root_session_id) BETWEEN 1 AND 512),\n    provider TEXT NOT NULL CHECK (length(provider) BETWEEN 1 AND 128),\n    status TEXT NOT NULL CHECK (status IN ('building', 'ready', 'superseded', 'incomplete', 'quarantined', 'failed')),\n    manifest_fingerprint TEXT NOT NULL CHECK (length(manifest_fingerprint) BETWEEN 1 AND 512),\n    scope_fingerprint TEXT NOT NULL CHECK (length(scope_fingerprint) BETWEEN 1 AND 512),\n    attribution_fingerprint TEXT NOT NULL CHECK (length(attribution_fingerprint) BETWEEN 1 AND 512),\n    metrics_fingerprint TEXT NOT NULL CHECK (length(metrics_fingerprint) BETWEEN 1 AND 512),\n    pricing_version TEXT NOT NULL CHECK (length(pricing_version) BETWEEN 1 AND 256),\n    generation INTEGER NOT NULL CHECK (generation >= 0),\n    authority_token INTEGER NOT NULL DEFAULT 0 CHECK (authority_token >= 0),\n    parent_run_id TEXT CHECK (parent_run_id IS NULL OR length(parent_run_id) BETWEEN 1 AND 512),\n    lease_owner TEXT CHECK (lease_owner IS NULL OR length(lease_owner) BETWEEN 1 AND 512),\n    lease_expires_at_ms INTEGER CHECK (lease_expires_at_ms IS NULL OR lease_expires_at_ms >= 0),\n    fenced_by_generation INTEGER NOT NULL DEFAULT 0 CHECK (fenced_by_generation >= 0),\n    evidence_json TEXT NOT NULL DEFAULT '{}' CHECK (length(CAST(evidence_json AS BLOB)) <= 4096),\n    fact_bytes INTEGER NOT NULL DEFAULT 0 CHECK (fact_bytes >= 0 AND fact_bytes <= 268435456),\n    source_bytes INTEGER NOT NULL DEFAULT 0 CHECK (source_bytes >= 0 AND source_bytes <= 268435456),\n    fact_count INTEGER NOT NULL DEFAULT 0 CHECK (fact_count >= 0 AND fact_count <= 500000),\n    source_count INTEGER NOT NULL DEFAULT 0 CHECK (source_count >= 0 AND source_count <= 256),\n    lineage_count INTEGER NOT NULL DEFAULT 0 CHECK (lineage_count >= 0 AND lineage_count <= 4096),\n    work_duration_ms INTEGER CHECK (work_duration_ms IS NULL OR (work_duration_ms >= 0 AND work_duration_ms <= 9007199254740991)),\n    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,\n    completed_at TEXT,\n    failure_code TEXT CHECK (failure_code IS NULL OR length(failure_code) BETWEEN 1 AND 128),\n    accounted_io_bytes INTEGER NOT NULL DEFAULT 0 CHECK (accounted_io_bytes BETWEEN 0 AND 268435456),\n    io_budget_reserved INTEGER NOT NULL DEFAULT 0 CHECK (io_budget_reserved IN (0, 1)),\n    CHECK (fact_bytes + source_bytes <= 268435456),\n    FOREIGN KEY(parent_run_id) REFERENCES usage_statistics_runs(run_id)\n)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TABLE IF NOT EXISTS usage_statistics_facts (\n    run_id TEXT NOT NULL,\n    event_key TEXT NOT NULL CHECK (length(event_key) = 64),\n    occurred_at TEXT NOT NULL CHECK (length(occurred_at) BETWEEN 1 AND 64),\n    model TEXT NOT NULL CHECK (length(model) BETWEEN 1 AND 512),\n    input_tokens INTEGER NOT NULL CHECK (input_tokens >= 0 AND input_tokens <= 9007199254740991),\n    output_tokens INTEGER NOT NULL CHECK (output_tokens >= 0 AND output_tokens <= 9007199254740991),\n    cached_input_tokens INTEGER NOT NULL CHECK (cached_input_tokens >= 0 AND cached_input_tokens <= 9007199254740991),\n    request_count INTEGER NOT NULL CHECK (request_count >= 0 AND request_count <= 1000000),\n    is_subagent INTEGER NOT NULL CHECK (is_subagent IN (0, 1)),\n    evidence_json TEXT NOT NULL CHECK (length(CAST(evidence_json AS BLOB)) <= 4096),\n    PRIMARY KEY (run_id, event_key),\n    FOREIGN KEY(run_id) REFERENCES usage_statistics_runs(run_id) ON DELETE CASCADE\n)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TABLE IF NOT EXISTS usage_statistics_lineage (\n    run_id TEXT NOT NULL,\n    root_session_id TEXT NOT NULL CHECK (length(root_session_id) BETWEEN 1 AND 512),\n    parent_thread_id TEXT NOT NULL CHECK (length(parent_thread_id) BETWEEN 1 AND 512),\n    spawn_call_id TEXT NOT NULL CHECK (length(spawn_call_id) BETWEEN 1 AND 512),\n    agent_thread_id TEXT NOT NULL CHECK (length(agent_thread_id) BETWEEN 1 AND 512),\n    child_generation INTEGER NOT NULL CHECK (child_generation >= 0),\n    source_key TEXT NOT NULL CHECK (length(source_key) = 64),\n    PRIMARY KEY (run_id, root_session_id, parent_thread_id, spawn_call_id, agent_thread_id, child_generation),\n    FOREIGN KEY(run_id) REFERENCES usage_statistics_runs(run_id) ON DELETE CASCADE\n)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TABLE IF NOT EXISTS usage_source_snapshots_v3 (\n    run_id TEXT NOT NULL,\n    source_identity_hash TEXT NOT NULL CHECK (length(source_identity_hash) = 64),\n    source_generation INTEGER NOT NULL CHECK (source_generation >= 0),\n    content_sha256 TEXT NOT NULL CHECK (length(content_sha256) = 64),\n    size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0 AND size_bytes <= 268435456),\n    fact_count INTEGER NOT NULL CHECK (fact_count >= 0 AND fact_count <= 100000),\n    terminal_vector_sha256 TEXT NOT NULL CHECK (length(terminal_vector_sha256) = 64),\n    manifest_fingerprint TEXT NOT NULL CHECK (length(manifest_fingerprint) BETWEEN 1 AND 512),\n    PRIMARY KEY (run_id, source_identity_hash, source_generation),\n    FOREIGN KEY(run_id) REFERENCES usage_statistics_runs(run_id) ON DELETE CASCADE\n)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TABLE IF NOT EXISTS usage_run_events_v3 (\n    run_id TEXT NOT NULL,\n    event_key_hash TEXT NOT NULL CHECK (length(event_key_hash) = 64),\n    source_identity_hash TEXT NOT NULL CHECK (length(source_identity_hash) = 64),\n    source_generation INTEGER NOT NULL CHECK (source_generation >= 0),\n    byte_start INTEGER NOT NULL CHECK (byte_start >= 0 AND byte_start <= 268435456),\n    fact_payload_sha256 TEXT NOT NULL CHECK (length(fact_payload_sha256) = 64),\n    PRIMARY KEY (run_id, event_key_hash),\n    FOREIGN KEY(run_id) REFERENCES usage_statistics_runs(run_id) ON DELETE CASCADE\n)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE UNIQUE INDEX IF NOT EXISTS idx_usage_statistics_one_ready_root\n  ON usage_statistics_runs(root_session_id, scope_fingerprint, attribution_fingerprint)\n  WHERE status = 'ready' AND parent_run_id IS NULL",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE UNIQUE INDEX IF NOT EXISTS idx_usage_statistics_one_ready_per_root_v3\n  ON usage_statistics_runs(root_session_id) WHERE status = 'ready'",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_usage_statistics_runs_lease\n  ON usage_statistics_runs(status, lease_expires_at_ms)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_usage_statistics_facts_occurred\n  ON usage_statistics_facts(run_id, occurred_at)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_usage_source_snapshots_v3_run\n  ON usage_source_snapshots_v3(run_id, source_identity_hash)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TRIGGER IF NOT EXISTS trg_usage_v3_run_fact_count_bound_insert\n  BEFORE INSERT ON usage_statistics_runs WHEN NEW.fact_count > 500000\n  BEGIN SELECT RAISE(ABORT, 'usage_v3_fact_count_limit'); END",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TRIGGER IF NOT EXISTS trg_usage_v3_run_fact_count_bound_update\n  BEFORE UPDATE OF fact_count ON usage_statistics_runs WHEN NEW.fact_count > 500000\n  BEGIN SELECT RAISE(ABORT, 'usage_v3_fact_count_limit'); END",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TRIGGER IF NOT EXISTS trg_usage_v3_run_source_count_bound_insert\n  BEFORE INSERT ON usage_statistics_runs WHEN NEW.source_count > 256\n  BEGIN SELECT RAISE(ABORT, 'usage_v3_source_count_limit'); END",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TRIGGER IF NOT EXISTS trg_usage_v3_run_source_count_bound_update\n  BEFORE UPDATE OF source_count ON usage_statistics_runs WHEN NEW.source_count > 256\n  BEGIN SELECT RAISE(ABORT, 'usage_v3_source_count_limit'); END",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TRIGGER IF NOT EXISTS trg_usage_v3_fact_rows_bound\n  BEFORE INSERT ON usage_statistics_facts\n  WHEN (SELECT COUNT(*) FROM usage_statistics_facts WHERE run_id = NEW.run_id) >= 500000\n  BEGIN SELECT RAISE(ABORT, 'usage_v3_fact_count_limit'); END",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TRIGGER IF NOT EXISTS trg_usage_v3_source_rows_bound\n  BEFORE INSERT ON usage_source_snapshots_v3\n  WHEN (SELECT COUNT(*) FROM usage_source_snapshots_v3 WHERE run_id = NEW.run_id) >= 256\n  BEGIN SELECT RAISE(ABORT, 'usage_v3_source_count_limit'); END",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TRIGGER IF NOT EXISTS trg_usage_v3_source_fact_count_bound\n  BEFORE INSERT ON usage_source_snapshots_v3 WHEN NEW.fact_count > 100000\n  BEGIN SELECT RAISE(ABORT, 'usage_v3_source_fact_count_limit'); END",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TABLE IF NOT EXISTS usage_retention_v3 (\n    retention_id TEXT PRIMARY KEY NOT NULL CHECK (length(retention_id) BETWEEN 1 AND 512),\n    run_id TEXT NOT NULL CHECK (length(run_id) BETWEEN 1 AND 512),\n    manifest_fingerprint TEXT NOT NULL CHECK (length(manifest_fingerprint) BETWEEN 1 AND 512),\n    retain_until_ms INTEGER NOT NULL CHECK (retain_until_ms >= 0),\n    reason TEXT NOT NULL CHECK (length(CAST(reason AS BLOB)) <= 4096),\n    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,\n    UNIQUE(run_id, manifest_fingerprint)\n)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_usage_retention_v3_expiry ON usage_retention_v3(retain_until_ms)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TABLE IF NOT EXISTS usage_v3_process_identities (\n    process_identity_id TEXT PRIMARY KEY NOT NULL CHECK (length(process_identity_id) BETWEEN 1 AND 128),\n    host_boot_id TEXT NOT NULL CHECK (length(host_boot_id) BETWEEN 1 AND 128),\n    pid INTEGER NOT NULL CHECK (pid > 0),\n    proc_start_ticks TEXT NOT NULL CHECK (length(proc_start_ticks) BETWEEN 1 AND 64),\n    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,\n    UNIQUE(host_boot_id, pid, proc_start_ticks)\n)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TABLE IF NOT EXISTS usage_v3_preflight_authorities (\n    authority_id TEXT PRIMARY KEY NOT NULL CHECK (length(authority_id) BETWEEN 1 AND 128),\n    owner_user_id INTEGER NOT NULL,\n    provider TEXT NOT NULL CHECK (length(provider) BETWEEN 1 AND 128),\n    root_session_id TEXT NOT NULL CHECK (length(root_session_id) BETWEEN 1 AND 512),\n    scope_fingerprint TEXT NOT NULL CHECK (length(scope_fingerprint) BETWEEN 1 AND 128),\n    attribution_fingerprint TEXT NOT NULL CHECK (length(attribution_fingerprint) BETWEEN 1 AND 128),\n    status TEXT NOT NULL CHECK (status IN ('idle', 'preflighting', 'preflight_passed', 'running', 'ready', 'superseded')),\n    active_preflight_id TEXT,\n    active_run_id TEXT,\n    token INTEGER NOT NULL DEFAULT 0 CHECK (token >= 0),\n    owner_process_identity_id TEXT,\n    lease_deadline_monotonic_ns TEXT,\n    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,\n    UNIQUE(owner_user_id, provider, root_session_id, scope_fingerprint, attribution_fingerprint),\n    FOREIGN KEY(owner_process_identity_id) REFERENCES usage_v3_process_identities(process_identity_id)\n)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TABLE IF NOT EXISTS usage_v3_preflight_receipts (\n    receipt_id TEXT PRIMARY KEY NOT NULL CHECK (length(receipt_id) BETWEEN 1 AND 128),\n    authority_id TEXT NOT NULL,\n    attempt_no INTEGER NOT NULL CHECK (attempt_no >= 1),\n    parent_receipt_id TEXT,\n    owner_user_id INTEGER NOT NULL,\n    root_session_id TEXT NOT NULL CHECK (length(root_session_id) BETWEEN 1 AND 512),\n    status TEXT NOT NULL CHECK (status IN ('building', 'passed', 'quarantined', 'failed', 'superseded')),\n    source_root_hex TEXT,\n    topology_root_hex TEXT,\n    root_source_identity_hash TEXT,\n    envelope_json TEXT NOT NULL DEFAULT '{}' CHECK (length(CAST(envelope_json AS BLOB)) <= 4096),\n    retain_until_ms INTEGER,\n    created_at_ms INTEGER NOT NULL DEFAULT 0 CHECK (created_at_ms >= 0),\n    failure_code TEXT CHECK (failure_code IS NULL OR length(failure_code) BETWEEN 1 AND 128),\n    terminal_at TEXT,\n    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,\n    UNIQUE(authority_id, attempt_no),\n    FOREIGN KEY(authority_id) REFERENCES usage_v3_preflight_authorities(authority_id),\n    FOREIGN KEY(parent_receipt_id) REFERENCES usage_v3_preflight_receipts(receipt_id)\n)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TABLE IF NOT EXISTS usage_v3_preflight_sources (\n    receipt_id TEXT NOT NULL,\n    source_identity_hash TEXT NOT NULL CHECK (length(source_identity_hash) = 64),\n    generation INTEGER NOT NULL CHECK (generation >= 0),\n    descriptor_json TEXT NOT NULL CHECK (length(CAST(descriptor_json AS BLOB)) <= 4096),\n    parent_source_identity_hash TEXT,\n    edge_type TEXT CHECK (edge_type IS NULL OR edge_type = 'spawn'),\n    PRIMARY KEY(receipt_id, source_identity_hash),\n    FOREIGN KEY(receipt_id) REFERENCES usage_v3_preflight_receipts(receipt_id)\n)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TABLE IF NOT EXISTS usage_v3_canonical_runs (\n    run_id TEXT PRIMARY KEY NOT NULL CHECK (length(run_id) BETWEEN 1 AND 128),\n    authority_id TEXT NOT NULL,\n    preflight_receipt_id TEXT NOT NULL,\n    owner_user_id INTEGER NOT NULL,\n    root_session_id TEXT NOT NULL CHECK (length(root_session_id) BETWEEN 1 AND 512),\n    status TEXT NOT NULL CHECK (status IN ('running', 'ready', 'failed', 'quarantined', 'superseded')),\n    retain_until_ms INTEGER NOT NULL CHECK (retain_until_ms >= 0),\n    failure_code TEXT CHECK (failure_code IS NULL OR length(failure_code) BETWEEN 1 AND 128),\n    metrics_fingerprint TEXT NOT NULL DEFAULT '' CHECK (length(metrics_fingerprint) <= 512),\n    pricing_version TEXT NOT NULL DEFAULT '' CHECK (length(pricing_version) <= 256),\n    envelope_json TEXT NOT NULL DEFAULT '{}' CHECK (length(CAST(envelope_json AS BLOB)) <= 4096),\n    work_duration_ms INTEGER CHECK (work_duration_ms IS NULL OR (work_duration_ms >= 0 AND work_duration_ms <= 9007199254740991)),\n    fact_count INTEGER NOT NULL DEFAULT 0 CHECK (fact_count BETWEEN 0 AND 500000),\n    fact_bytes INTEGER NOT NULL DEFAULT 0 CHECK (fact_bytes BETWEEN 0 AND 268435456),\n    lineage_count INTEGER NOT NULL DEFAULT 0 CHECK (lineage_count BETWEEN 0 AND 512),\n    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,\n    completed_at TEXT,\n    FOREIGN KEY(authority_id) REFERENCES usage_v3_preflight_authorities(authority_id),\n    FOREIGN KEY(preflight_receipt_id) REFERENCES usage_v3_preflight_receipts(receipt_id)\n)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TABLE IF NOT EXISTS usage_v3_canonical_facts (\n    run_id TEXT NOT NULL,\n    event_key TEXT NOT NULL CHECK (length(event_key) = 64),\n    source_identity_hash TEXT NOT NULL CHECK (length(source_identity_hash) = 64),\n    source_generation INTEGER NOT NULL CHECK (source_generation >= 0),\n    byte_start INTEGER NOT NULL CHECK (byte_start >= 0),\n    occurred_at TEXT NOT NULL CHECK (length(occurred_at) BETWEEN 1 AND 64),\n    model TEXT NOT NULL CHECK (length(model) BETWEEN 1 AND 512),\n    input_tokens INTEGER NOT NULL CHECK (input_tokens >= 0),\n    output_tokens INTEGER NOT NULL CHECK (output_tokens >= 0),\n    cached_input_tokens INTEGER NOT NULL CHECK (cached_input_tokens >= 0),\n    request_count INTEGER NOT NULL CHECK (request_count >= 0),\n    is_subagent INTEGER NOT NULL CHECK (is_subagent IN (0, 1)),\n    evidence_json TEXT NOT NULL CHECK (length(CAST(evidence_json AS BLOB)) <= 4096),\n    PRIMARY KEY(run_id, event_key),\n    FOREIGN KEY(run_id) REFERENCES usage_v3_canonical_runs(run_id)\n)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TABLE IF NOT EXISTS usage_v3_canonical_lineage (\n    run_id TEXT NOT NULL,\n    parent_source_identity_hash TEXT NOT NULL CHECK (length(parent_source_identity_hash) = 64),\n    child_source_identity_hash TEXT NOT NULL CHECK (length(child_source_identity_hash) = 64),\n    edge_type TEXT NOT NULL CHECK (edge_type = 'spawn'),\n    PRIMARY KEY(run_id, parent_source_identity_hash, child_source_identity_hash),\n    FOREIGN KEY(run_id) REFERENCES usage_v3_canonical_runs(run_id)\n)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_usage_v3_canonical_facts_time ON usage_v3_canonical_facts(run_id, occurred_at)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_usage_v3_receipts_cleanup\n  ON usage_v3_preflight_receipts(retain_until_ms, status)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_usage_v3_runs_receipt\n  ON usage_v3_canonical_runs(preflight_receipt_id, status)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "ALTER TABLE usage_v3_preflight_receipts ADD COLUMN accounted_io_bytes INTEGER NOT NULL DEFAULT 0 CHECK (accounted_io_bytes BETWEEN 0 AND 268435456)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "ALTER TABLE usage_v3_preflight_receipts ADD COLUMN io_budget_reserved INTEGER NOT NULL DEFAULT 0 CHECK (io_budget_reserved IN (0, 1))",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username_lower ON users(lower(username))",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TABLE IF NOT EXISTS session_internal_rooms (\n  session_id TEXT PRIMARY KEY NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,\n  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,\n  membership_state TEXT NOT NULL DEFAULT 'active' CHECK (membership_state IN ('active','revalidation_required')),\n  next_sequence INTEGER NOT NULL DEFAULT 1 CHECK (next_sequence > 0),\n  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,\n  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,\n  last_message_at TEXT,\n  version INTEGER NOT NULL DEFAULT 1\n)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TABLE IF NOT EXISTS session_internal_room_members (\n  session_id TEXT NOT NULL REFERENCES session_internal_rooms(session_id) ON DELETE CASCADE,\n  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,\n  role TEXT NOT NULL CHECK (role IN ('owner','member','viewer')),\n  added_by INTEGER REFERENCES users(id) ON DELETE SET NULL,\n  added_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,\n  last_read_sequence INTEGER NOT NULL DEFAULT 0 CHECK (last_read_sequence >= 0),\n  PRIMARY KEY(session_id,user_id)\n)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TABLE IF NOT EXISTS session_internal_messages (\n  id TEXT PRIMARY KEY NOT NULL,\n  session_id TEXT NOT NULL REFERENCES session_internal_rooms(session_id) ON DELETE CASCADE,\n  sequence INTEGER NOT NULL,\n  author_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,\n  body TEXT NOT NULL CHECK (length(body) BETWEEN 1 AND 8000),\n  client_message_id TEXT NOT NULL,\n  request_fingerprint TEXT NOT NULL,\n  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,\n  edited_at TEXT,\n  deleted_at TEXT,\n  UNIQUE(session_id,sequence),\n  UNIQUE(session_id,author_user_id,client_message_id)\n)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TABLE IF NOT EXISTS session_internal_message_mentions (\n  message_id TEXT NOT NULL REFERENCES session_internal_messages(id) ON DELETE CASCADE,\n  mentioned_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,\n  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,\n  PRIMARY KEY(message_id,mentioned_user_id)\n)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_internal_messages_session_sequence ON session_internal_messages(session_id, sequence DESC)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_internal_members_user_session ON session_internal_room_members(user_id, session_id)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_internal_mentions_user_message ON session_internal_message_mentions(mentioned_user_id, message_id DESC)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TABLE IF NOT EXISTS session_internal_notifications (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,\n  kind TEXT NOT NULL,\n  room_session_id TEXT NOT NULL REFERENCES session_internal_rooms(session_id) ON DELETE CASCADE,\n  message_id TEXT NOT NULL REFERENCES session_internal_messages(id) ON DELETE CASCADE,\n  actor_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,\n  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,\n  read_at TEXT,\n  UNIQUE(user_id, kind, message_id)\n)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_internal_notifications_user_id ON session_internal_notifications(user_id, id DESC)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_internal_notifications_unread ON session_internal_notifications(user_id, room_session_id) WHERE read_at IS NULL",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_internal_notifications_message ON session_internal_notifications(message_id)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_internal_notifications_sender_cap ON session_internal_notifications(user_id, actor_user_id, created_at)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TABLE IF NOT EXISTS session_chat_notes (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  note_session TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,\n  author_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,\n  body TEXT NOT NULL CHECK (length(body) BETWEEN 1 AND 8000),\n  client_msg_id TEXT NOT NULL,\n  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,\n  UNIQUE(author_user_id, client_msg_id)\n)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_chat_notes_session_id ON session_chat_notes(note_session, id)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "pragma",
    "sql": "foreign_key_check(session_internal_notifications)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "DROP TABLE IF EXISTS session_internal_notifications__new",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TABLE session_internal_notifications__new (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,\n  kind TEXT NOT NULL,\n  room_session_id TEXT REFERENCES session_internal_rooms(session_id) ON DELETE CASCADE,\n  message_id TEXT REFERENCES session_internal_messages(id) ON DELETE CASCADE,\n  ingress_id INTEGER REFERENCES message_coordination_ingress(id) ON DELETE CASCADE,\n  actor_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,\n  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,\n  read_at TEXT,\n  note_id INTEGER REFERENCES session_chat_notes(id) ON DELETE CASCADE,\n  UNIQUE(user_id, kind, message_id),\n  CHECK ((kind='internal_mention' AND message_id IS NOT NULL AND room_session_id IS NOT NULL AND ingress_id IS NULL\n        AND note_id IS NULL)\n      OR (kind='chat_mention' AND message_id IS NULL AND room_session_id IS NULL AND ingress_id IS NOT NULL\n        AND note_id IS NULL)\n      OR (kind='chat_note' AND message_id IS NULL AND room_session_id IS NULL AND ingress_id IS NULL\n        AND note_id IS NOT NULL))\n)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "run",
    "sql": "INSERT INTO session_internal_notifications__new(id,user_id,kind,room_session_id,message_id,ingress_id,\n      actor_user_id,created_at,read_at)\n    SELECT o.id,o.user_id,o.kind,o.room_session_id,o.message_id,NULL,\n      CASE WHEN EXISTS(SELECT 1 FROM users a WHERE a.id=o.actor_user_id) THEN o.actor_user_id END,\n      o.created_at,o.read_at\n    FROM session_internal_notifications o WHERE o.kind='internal_mention'\n      AND EXISTS(SELECT 1 FROM users u WHERE u.id=o.user_id)\n      AND EXISTS(SELECT 1 FROM session_internal_rooms r WHERE r.session_id=o.room_session_id)\n      AND EXISTS(SELECT 1 FROM session_internal_messages m WHERE m.id=o.message_id)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "DROP TABLE session_internal_notifications",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "ALTER TABLE session_internal_notifications__new RENAME TO session_internal_notifications",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_internal_notifications_user_id ON session_internal_notifications(user_id, id DESC)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_internal_notifications_unread ON session_internal_notifications(user_id, room_session_id) WHERE read_at IS NULL",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_internal_notifications_message ON session_internal_notifications(message_id)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_internal_notifications_sender_cap ON session_internal_notifications(user_id, actor_user_id, created_at)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE UNIQUE INDEX IF NOT EXISTS idx_internal_notifications_ingress_user ON session_internal_notifications(user_id, ingress_id) WHERE ingress_id IS NOT NULL",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_internal_notifications_ingress ON session_internal_notifications(ingress_id) WHERE ingress_id IS NOT NULL",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE UNIQUE INDEX IF NOT EXISTS idx_internal_notifications_note_user ON session_internal_notifications(user_id, note_id) WHERE note_id IS NOT NULL",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE INDEX IF NOT EXISTS idx_internal_notifications_note ON session_internal_notifications(note_id) WHERE note_id IS NOT NULL",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "pragma",
    "sql": "foreign_key_check(session_internal_notifications)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "exec",
    "sql": "CREATE TABLE IF NOT EXISTS provider_sharing_retirement ( id INTEGER PRIMARY KEY CHECK (id = 1), retired_at TEXT NOT NULL, raw_policy TEXT, shared_providers TEXT NOT NULL, org_key_providers TEXT NOT NULL, members_at_retirement TEXT NOT NULL, notice_acknowledged_at TEXT, notice_acknowledged_by INTEGER )",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "run",
    "sql": "UPDATE connector_runtime_anchor SET\n    maximum_fencing_token = ?, maximum_writer_epoch = ?, clock_high_water_ms = ?, authority_mac = ?\n    WHERE singleton = 1 AND authority_mac = ?",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "run",
    "sql": "UPDATE connector_runtime_control SET\n    last_fencing_token = ?, last_clock_ms = ?, authority_mac = ?\n    WHERE singleton = 1 AND authority_mac = ?",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "run",
    "sql": "INSERT INTO connector_runtime_writer_lease (\n    singleton, owner_token, acquisition_nonce, lease_generation, fencing_token,\n    writer_epoch, expires_at_ms, authority_mac\n  ) VALUES (1, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(singleton) DO UPDATE SET\n    owner_token = excluded.owner_token, acquisition_nonce = excluded.acquisition_nonce,\n    lease_generation = excluded.lease_generation, fencing_token = excluded.fencing_token,\n    writer_epoch = excluded.writer_epoch, expires_at_ms = excluded.expires_at_ms,\n    authority_mac = excluded.authority_mac",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "run",
    "sql": "INSERT INTO app_config (key, value) VALUES (?, ?)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "run",
    "sql": "INSERT INTO audit_log (user_id, action, metadata, ip_address, user_agent) VALUES (?, ?, ?, ?, ?)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "run",
    "sql": "UPDATE message_coordination_ingress SET delivery_status = 'unconfirmed' WHERE delivery_kind = 'steer' AND delivery_status = 'queued'",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "run",
    "sql": "DELETE FROM sso_test_results WHERE created_at <= ?",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "run",
    "sql": "DELETE FROM sso_apply_proofs WHERE created_at <= ?",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "run",
    "sql": "INSERT INTO app_config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "run",
    "sql": "INSERT INTO audit_log (user_id, action, metadata, ip_address, user_agent) VALUES (?, ?, ?, ?, ?)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "run",
    "sql": "INSERT INTO audit_log (user_id, action, metadata, ip_address, user_agent) VALUES (?, ?, ?, ?, ?)",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "run",
    "sql": "INSERT OR IGNORE INTO turn_supervisor_recovery (run_id)\n       SELECT run_id FROM turn_supervisor_runs WHERE state != 'terminal'",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "run",
    "sql": "INSERT OR IGNORE INTO turn_supervisor_recovery (run_id)\n       SELECT run_id FROM turn_supervisor_runs WHERE state != 'terminal'",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "run",
    "sql": "UPDATE turn_resource_leases SET heartbeat_at_ms = ? WHERE owner_id = ? AND status = 'active'",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "run",
    "sql": "UPDATE turn_resource_leases SET heartbeat_at_ms = ? WHERE owner_id = ? AND status = 'active'",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "run",
    "sql": "UPDATE peer_holds SET state = 'expired', cause = ?, hold_version = hold_version + 1,\n      updated_at = ? WHERE state = 'held'",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "run",
    "sql": "UPDATE peer_messages SET state = 'queued', cause = NULL, next_attempt_at = NULL,\n      updated_at = ? WHERE state = 'deferred_quota'",
    "shadow": null
  },
  {
    "phase": "security_startup_authorized",
    "method": "run",
    "sql": "UPDATE message_coordination_ingress SET mention_resolved_at=?\n      WHERE mention_origin='interactive' AND mention_resolved_at IS NULL AND accepted_at IS NOT NULL\n        AND accepted_at < ?",
    "shadow": null
  }
];
const normalize = sql => sql.replace(/\s+/g, ' ').trim();
const expected = reviewedEffects.map(row => ({...row, sql:normalize(row.sql)}));
const phases = new Set(['claimed','security_startup_authorized','serving']);
const withoutLiterals = sql => sql.replace(/'(?:''|[^'])*'/g, "''");
const reviewedMultiStatement = new Set(expected
  .filter(row => row.method === 'exec' && withoutLiterals(row.sql).includes(';'))
  .map(row => row.sql));

/** Assert the finite pre-serving SQL contract, including connection-local PRAGMA effects. */
export function assertStartupSqlTrace(rows) {
  assert.ok(Array.isArray(rows) && rows.length > 0, 'missing SQL trace');
  const effects=[];
  let serving=false;
  for(const row of rows) {
    assert.ok(phases.has(row.phase), 'unknown SQL phase');
    assert.equal(row.shadow,null,'application reloaded changed .env');
    if(row.phase==='serving') {serving=true;continue;}
    assert.equal(serving,false,'SQL phase regressed');
    const sql=normalize(row.sql);
    // Values inside SQL literals are removed before checking for extra statements.
    const tokens=withoutLiterals(sql);
    const reviewedExec=row.method==='exec' && reviewedMultiStatement.has(sql);
    assert.equal(tokens.includes(';') && !reviewedExec,false,'multiple/unreviewed SQL statements');
    if(/^SELECT\b/i.test(sql)) {
      assert.ok(['get','all','iterate'].includes(row.method),'unreviewed SELECT execution method');
      assert.equal(/\b(INSERT|UPDATE|DELETE|REPLACE|CREATE|ALTER|DROP|ATTACH|DETACH|VACUUM|PRAGMA)\b/i.test(tokens),false,'unreviewed SELECT effects');
      continue;
    }
    // journal_mode without assignment is a read; foreign_keys=ON is a reviewed
    // connection-local setting, not a license for journal/checkpoint/schema changes.
    // ADR-241 D12: secure_delete and the WAL size limit are connection-local too.
    if(row.method==='pragma' && ['journal_mode','foreign_keys = ON','secure_delete = ON','secure_delete',
      'journal_size_limit = 8388608'].includes(sql)) continue;
    if(row.phase==='security_startup_authorized' && row.method==='all'
      && ['PRAGMA table_info(turn_supervisor_hosted_results)','PRAGMA table_info(turn_supervisor_hosted_context)'].includes(sql)) continue;
    assert.equal(row.phase,'security_startup_authorized','SQL effect before security admission');
    effects.push({...row,sql});
  }
  assert.deepEqual(effects,expected,'unreviewed startup SQL effects, order, count or phase');
  return rows.filter(row => row.phase==='security_startup_authorized' && row.method==='run');
}
