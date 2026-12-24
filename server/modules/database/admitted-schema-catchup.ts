/**
 * ADR-242: the admitted (forward-profile) boot's schema catch-up. The admitted
 * path never runs runMigrations, so each group below brings one feature's
 * objects to the ordinary-path shape on the measured forward snapshot.
 *
 * Rules (ADR-242 D1/D2): DDL text comes only from the constants the ordinary
 * migrations execute; one statement per exec behind idempotent probes; no
 * rebuild, no backfill. Each group runs in its own immediate transaction and
 * never throws: a failure rolls the group back, records it in the registry
 * (its repositories then refuse with 503) and logs one code-only line.
 */
import type { Database } from 'better-sqlite3';

import {
  INGRESS_CLAUDE_OWNER_SESSION_INDEX_SQL,
  INGRESS_CLAUDE_RECEIPT_COLUMNS,
  INGRESS_CLAUDE_UUID_INDEX_SQL,
  INGRESS_DELIVERY_COLUMNS,
  INGRESS_EXCERPT_COLUMNS,
  INGRESS_STEER_SESSION_INDEX_SQL,
  PENDING_ACTIONS_SETTLED_AT_COLUMN,
  PROJECTS_LINK_URL_COLUMN,
  migrateCredentialRegistry,
  migrateProviderCredentialSelections,
  migrateSourceUpdateDeferral,
  SESSION_EXCERPT_AUDIT_SOURCE_INDEX_SQL,
  SESSION_EXCERPT_AUDIT_TABLE_SQL,
  SOURCE_UPDATE_AUTO_ACTIVATE_COLUMN,
  SOURCE_UPDATE_DEFERRAL_COLUMNS,
  sourceUpdateJobsDeferralCheckPresent,
} from './migrations.js';
import { markForeignKeysUnverified } from './session-row-deletion.js';
import {
  LOCAL_MODEL_SERVERS_OWNER_INDEX_SQL,
  LOCAL_MODEL_SERVERS_TABLE_SQL,
  LOCAL_MODEL_SERVERS_VERIFIED_ADDRESS_COLUMN,
} from './local-model-servers.migration.js';
import { CONNECTOR_PROVISIONING_STATEMENTS } from './connector-provisioning.migration.js';
import { CREDENTIAL_REGISTRY_STATEMENTS } from './credential-registry.migration.js';
import { PERMISSION_DEVICE_COLUMNS } from './permission-execution.migration.js';
import {
  USAGE_STATISTICS_V3_COLUMN_TOPUPS,
  USAGE_STATISTICS_V3_OWNED_OBJECTS,
  USAGE_STATISTICS_V3_STATEMENTS,
} from './usage-statistics-v3.migration.js';
import { migrateUsernameLowerUniqueIndex } from './users-username-lower.migration.js';
import {
  PROVIDER_CREDENTIAL_GRANTS_GRANTEE_INDEX_SQL,
  PROVIDER_CREDENTIAL_GRANTS_TABLE_SCHEMA_SQL,
  PROVIDER_CREDENTIAL_SELECTIONS_TABLE_SCHEMA_SQL,
  USER_IDENTITIES_USER_ID_INDEX_SQL,
  USER_IDENTITIES_USER_ISSUER_UNIQUE_INDEX_SQL,
} from './schema.js';
import {
  isSchemaGroupAvailable, markSchemaGroupFailed, markSchemaGroupReady, type SchemaGroup,
} from './schema-catchup-registry.js';
import { addColumnSql, type ColumnSpec } from './schema-statements.js';
import { DUPLICATE_USER_ISSUER_COUNT_SQL, USER_IDENTITIES_ATTESTATION_COLUMNS } from './user-identities.migration.js';
import { WEBAUTHN_STEP_UP_ELIGIBLE_COLUMN } from './webauthn-step-up.migration.js';

type Db = Database;

/** SQLite's own error code only: a message can quote schema text or row values. */
const errorCodeOf = (error: unknown): string => {
  const code = (error as { code?: unknown })?.code;
  if (typeof code === 'string' && /^[A-Z0-9_]{1,64}$/.test(code)) return code;
  return error instanceof Error && /^[A-Za-z]{1,64}$/.test(error.name) ? error.name : 'unknown';
};

/**
 * Runs one group atomically. Never throws: a failure marks the group failed
 * for this process and logs `ADMITTED_SCHEMA_CATCHUP_FAILED group=<g> code=<c>`.
 */
export const runCatchupGroup = (db: Db, group: SchemaGroup, step: (db: Db) => void): boolean => {
  try {
    db.transaction(() => step(db)).immediate();
    markSchemaGroupReady(group);
    return true;
  } catch (error) {
    markSchemaGroupFailed(group);
    console.error(`ADMITTED_SCHEMA_CATCHUP_FAILED group=${group} code=${errorCodeOf(error)}`);
    return false;
  }
};

const columnNames = (db: Db, table: string): Set<string> => new Set(
  (db.prepare('SELECT name FROM pragma_table_info(?)').all(table) as Array<{ name: string }>).map(row => row.name));

/** Adds the missing columns of one table, in spec order (one probe, one ALTER each). */
const addMissingColumns = (db: Db, specs: readonly ColumnSpec[]): void => {
  if (specs.length === 0) return;
  const present = columnNames(db, specs[0].table);
  if (present.size === 0) throw Object.assign(new Error('table missing'), { code: 'ADMITTED_TABLE_MISSING' });
  for (const spec of specs) if (!present.has(spec.column)) db.exec(addColumnSql(spec));
};

/** Group 7 (first part): the T-1751 consent column. */
export const catchUpUpdateJobs = (db: Db): void => addMissingColumns(db, [SOURCE_UPDATE_AUTO_ACTIVATE_COLUMN]);

const logGroupFailure = (group: SchemaGroup, error: unknown): void => {
  console.error(`ADMITTED_SCHEMA_CATCHUP_FAILED group=${group} code=${errorCodeOf(error)}`);
};

/**
 * ADR-242 A1: group 7 deferral, the second reviewed rebuild exception. It runs
 * the ordinary migrateSourceUpdateDeferral (VACUUM INTO backup, foreign keys OFF
 * outside the transaction and proven off, child-count and integrity proof). On
 * failure the widened states are refused (update_jobs_deferral) while immediate
 * updates keep working: if the rebuild did not land, the four columns are added
 * by ALTER with the same definitions; only if even that fails is update_jobs
 * refused too. Foreign keys must read back ON, or hard delete is switched off.
 */
export const runAdmittedUpdateJobsDeferral = (db: Db): void => {
  if (!isSchemaGroupAvailable('update_jobs')) {
    markSchemaGroupFailed('update_jobs_deferral');
    console.error('ADMITTED_SCHEMA_CATCHUP_FAILED group=update_jobs_deferral code=UPDATE_JOBS_UNAVAILABLE');
    return;
  }
  try {
    migrateSourceUpdateDeferral(db);
    markSchemaGroupReady('update_jobs_deferral');
  } catch (error) {
    markSchemaGroupFailed('update_jobs_deferral');
    logGroupFailure('update_jobs_deferral', error);
    // S-4 fallback: a failed fallback marks update_jobs failed (and logs it) through runCatchupGroup.
    if (!sourceUpdateJobsDeferralCheckPresent(db)) {
      runCatchupGroup(db, 'update_jobs', (database) => addMissingColumns(database, SOURCE_UPDATE_DEFERRAL_COLUMNS));
    }
  } finally {
    if (db.pragma('foreign_keys', { simple: true }) !== 1) {
      markForeignKeysUnverified();
      console.error('ADMITTED_SCHEMA_CATCHUP_FAILED group=update_jobs_deferral code=FOREIGN_KEYS_NOT_ON');
    }
  }
};

/** Group 8: command board settle time (no backfill, ADR-242 D1). */
export const catchUpCommandBoard = (db: Db): void => addMissingColumns(db, [PENDING_ACTIONS_SETTLED_AT_COLUMN]);

/** Group 1a: Claude receipt identity columns (before the ADR-239 mention columns). */
export const catchUpIngressReceipt = (db: Db): void => addMissingColumns(db, INGRESS_CLAUDE_RECEIPT_COLUMNS);

/** Group 1b: steer delivery columns, then the three ingress indexes. */
export const catchUpIngressDelivery = (db: Db): void => {
  addMissingColumns(db, INGRESS_DELIVERY_COLUMNS);
  db.exec(INGRESS_CLAUDE_UUID_INDEX_SQL);
  db.exec(INGRESS_CLAUDE_OWNER_SESSION_INDEX_SQL);
  db.exec(INGRESS_STEER_SESSION_INDEX_SQL);
};

/** ADR-249: excerpt ingress columns, then the audit table and its index. */
export const catchUpSessionExcerpt = (db: Db): void => {
  addMissingColumns(db, INGRESS_EXCERPT_COLUMNS);
  db.exec(SESSION_EXCERPT_AUDIT_TABLE_SQL);
  db.exec(SESSION_EXCERPT_AUDIT_SOURCE_INDEX_SQL);
};

/** Group 2: device binding of permission launch decisions (B-1536). */
export const catchUpPermissionDevice = (db: Db): void => addMissingColumns(db, PERMISSION_DEVICE_COLUMNS);

/** Group 4: passkey step-up eligibility. */
export const catchUpWebAuthnStepUp = (db: Db): void => addMissingColumns(db, [WEBAUTHN_STEP_UP_ELIGIBLE_COLUMN]);

/**
 * Group 5: SSO attestation columns and the two identity indexes. As on the
 * ordinary path, the (user, issuer) unique index is skipped with a WARN when
 * legacy duplicates exist; that skip is not a failure.
 */
export const catchUpUserIdentities = (db: Db): void => {
  addMissingColumns(db, USER_IDENTITIES_ATTESTATION_COLUMNS);
  db.exec(USER_IDENTITIES_USER_ID_INDEX_SQL);
  const { n } = db.prepare(DUPLICATE_USER_ISSUER_COUNT_SQL).get() as { n: number };
  if (n === 0) {
    db.exec(USER_IDENTITIES_USER_ISSUER_UNIQUE_INDEX_SQL);
    return;
  }
  process.stderr.write(`${JSON.stringify({
    level: 'warn', scope: 'oidc', code: 'user_issuer_unique_index_skipped', duplicateUsers: n,
  })}\n`);
};

/** Group 3: the project external link. */
export const catchUpProjectsLink = (db: Db): void => addMissingColumns(db, [PROJECTS_LINK_URL_COLUMN]);

/**
 * Group 10: credential grants table, grantee index and explicit selections (T-2159),
 * then the ADR-273 credential registry reconciled with them (no snapshot inside the group).
 */
export const catchUpCredentialGrants = (db: Db): void => {
  db.exec(PROVIDER_CREDENTIAL_GRANTS_TABLE_SCHEMA_SQL);
  db.exec(PROVIDER_CREDENTIAL_GRANTS_GRANTEE_INDEX_SQL);
  migrateProviderCredentialSelections(db);
  migrateCredentialRegistry(db);
};

/** Group 9: local model servers table, owner index and verified address. */
export const catchUpLocalModels = (db: Db): void => {
  db.exec(LOCAL_MODEL_SERVERS_TABLE_SQL);
  db.exec(LOCAL_MODEL_SERVERS_OWNER_INDEX_SQL);
  addMissingColumns(db, [LOCAL_MODEL_SERVERS_VERIFIED_ADDRESS_COLUMN]);
};

/**
 * Group 11 (ADR-242 D3): the four provisioning tables and their index, schema
 * only. The eligibility row is never written here: an admitted node is never a
 * fresh installation, so it stays ineligible.
 */
export const catchUpConnectorProvisioning = (db: Db): void => {
  for (const statement of CONNECTOR_PROVISIONING_STATEMENTS) db.exec(statement);
};

/**
 * ADR-184 x ADR-242 D2 (owner decision pending): what a failed usage_v3 group
 * does on an admitted node. Default 'switch_off': v3 reads as off for this
 * process (v1/v2 stay authoritative) and the node keeps running. 'stop_boot'
 * is the ADR-184 letter; changing this one constant is the whole switch.
 */
export const USAGE_V3_FAILURE_POLICY = 'switch_off' as 'switch_off' | 'stop_boot';

/**
 * Group 12 (ADR-242 D4): all 30 v3 objects or none. All absent: every
 * statement, in this group's transaction. Then, as on the ordinary path, the
 * column top-ups (the blob's receipts table predates some of them). A partial
 * set is a failure (never completed by guesswork).
 */
export const catchUpUsageStatisticsV3 = (db: Db): void => {
  const present = USAGE_STATISTICS_V3_OWNED_OBJECTS.filter(name =>
    db.prepare('SELECT 1 FROM sqlite_schema WHERE name = ?').get(name) !== undefined).length;
  if (present === 0) {
    for (const statement of USAGE_STATISTICS_V3_STATEMENTS) db.exec(statement);
  } else if (present !== USAGE_STATISTICS_V3_OWNED_OBJECTS.length) {
    throw Object.assign(new Error('usage v3 partial'), { code: 'USAGE_V3_PARTIAL_SCHEMA' });
  }
  for (const table of new Set(USAGE_STATISTICS_V3_COLUMN_TOPUPS.map(spec => spec.table))) {
    addMissingColumns(db, USAGE_STATISTICS_V3_COLUMN_TOPUPS.filter(spec => spec.table === table));
  }
};

/**
 * Group 6 (ADR-242 D5): the ordinary migrateUsernameLowerUniqueIndex, unchanged.
 * Existing case-only duplicates skip the index with one audit row and a WARN;
 * that skip is not a failure and is retried at the next boot.
 */
export const catchUpUsernameLower = (db: Db): void => {
  migrateUsernameLowerUniqueIndex(db);
};

/** ADR-242 D6 step 2: the update path first, so a node degraded elsewhere still takes a fixing release. */
export const runAdmittedCatchupPart1 = (db: Db): void => {
  runCatchupGroup(db, 'update_jobs', catchUpUpdateJobs);
  runAdmittedUpdateJobsDeferral(db);
  runCatchupGroup(db, 'command_board', catchUpCommandBoard);
};

/** ADR-242 D6 step 4: group 1a, before the existing mention-column step. */
export const runAdmittedIngressReceipt = (db: Db): void => {
  runCatchupGroup(db, 'ingress_receipt', catchUpIngressReceipt);
};

/** ADR-242 D6 step 6: the remaining groups, in the reviewed order. */
export const runAdmittedCatchupPart2 = (db: Db): void => {
  runCatchupGroup(db, 'ingress_delivery', catchUpIngressDelivery);
  runCatchupGroup(db, 'session_excerpt', catchUpSessionExcerpt);
  runCatchupGroup(db, 'permission_device', catchUpPermissionDevice);
  runCatchupGroup(db, 'webauthn_step_up', catchUpWebAuthnStepUp);
  runCatchupGroup(db, 'user_identities', catchUpUserIdentities);
  runCatchupGroup(db, 'projects_link', catchUpProjectsLink);
  runCatchupGroup(db, 'credential_grants', catchUpCredentialGrants);
  runCatchupGroup(db, 'local_models', catchUpLocalModels);
  runCatchupGroup(db, 'connector_provisioning', catchUpConnectorProvisioning);
  if (!runCatchupGroup(db, 'usage_v3', catchUpUsageStatisticsV3) && USAGE_V3_FAILURE_POLICY === 'stop_boot') {
    throw new Error('existing_security_usage_v3_schema_failed');
  }
  runCatchupGroup(db, 'username_lower', catchUpUsernameLower);
};

/** The object a single CREATE statement names. */
const createdObjectName = (sql: string): string => {
  const match = /CREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX|TRIGGER)\s+(?:IF\s+NOT\s+EXISTS\s+)?(\w+)/i.exec(sql);
  if (!match) throw new Error('admitted_catchup_unnamed_statement');
  return match[1];
};

type GroupObjects = Readonly<{ columns: readonly ColumnSpec[]; names: readonly string[]; guarded: boolean }>;

/**
 * Per group, the objects its repositories touch, derived from the executed
 * constants (C-1 static guard input). Absent: groups whose loss never throws.
 */
export const ADMITTED_GROUP_OBJECTS: Readonly<Partial<Record<SchemaGroup, GroupObjects>>> = Object.freeze({
  update_jobs: { columns: [SOURCE_UPDATE_AUTO_ACTIVATE_COLUMN, ...SOURCE_UPDATE_DEFERRAL_COLUMNS], names: [], guarded: true },
  command_board: { columns: [PENDING_ACTIONS_SETTLED_AT_COLUMN], names: [], guarded: true },
  ingress_receipt: { columns: INGRESS_CLAUDE_RECEIPT_COLUMNS, names: [], guarded: true },
  ingress_delivery: {
    columns: INGRESS_DELIVERY_COLUMNS,
    names: [INGRESS_CLAUDE_UUID_INDEX_SQL, INGRESS_CLAUDE_OWNER_SESSION_INDEX_SQL, INGRESS_STEER_SESSION_INDEX_SQL]
      .map(createdObjectName),
    guarded: true,
  },
  session_excerpt: {
    columns: INGRESS_EXCERPT_COLUMNS,
    names: [SESSION_EXCERPT_AUDIT_TABLE_SQL, SESSION_EXCERPT_AUDIT_SOURCE_INDEX_SQL].map(createdObjectName),
    guarded: true,
  },
  permission_device: { columns: PERMISSION_DEVICE_COLUMNS, names: [], guarded: true },
  webauthn_step_up: { columns: [WEBAUTHN_STEP_UP_ELIGIBLE_COLUMN], names: [], guarded: true },
  user_identities: {
    columns: USER_IDENTITIES_ATTESTATION_COLUMNS,
    names: [USER_IDENTITIES_USER_ID_INDEX_SQL, USER_IDENTITIES_USER_ISSUER_UNIQUE_INDEX_SQL].map(createdObjectName),
    guarded: true,
  },
  projects_link: { columns: [PROJECTS_LINK_URL_COLUMN], names: [], guarded: true },
  credential_grants: {
    columns: [],
    names: [PROVIDER_CREDENTIAL_GRANTS_TABLE_SCHEMA_SQL, PROVIDER_CREDENTIAL_SELECTIONS_TABLE_SCHEMA_SQL,
      ...CREDENTIAL_REGISTRY_STATEMENTS].map(createdObjectName),
    guarded: true,
  },
  local_models: { columns: [], names: [createdObjectName(LOCAL_MODEL_SERVERS_TABLE_SQL)], guarded: true },
  connector_provisioning: { columns: [], names: CONNECTOR_PROVISIONING_STATEMENTS.map(createdObjectName), guarded: true },
  usage_v3: { columns: USAGE_STATISTICS_V3_COLUMN_TOPUPS, names: USAGE_STATISTICS_V3_STATEMENTS.map(createdObjectName),
    guarded: true },
});
