/**
 * ADR-242 D2: the in-process registry of admitted schema catch-up groups that
 * failed at this boot. A failed group never stops the node; the repositories
 * that touch its objects refuse with {@link SchemaGroupUnavailableError}
 * (503 SCHEMA_GROUP_UNAVAILABLE) instead of a SQLite 500, and the next boot
 * retries the group. Builtins-only: this module is on the startup closure.
 */

/** Every admitted catch-up group (ADR-242 D6 order). */
export const SCHEMA_GROUPS = Object.freeze([
  'update_jobs',
  'update_jobs_deferral',
  'command_board',
  'ingress_receipt',
  'ingress_delivery',
  'session_excerpt',
  'permission_device',
  'webauthn_step_up',
  'user_identities',
  'projects_link',
  'credential_grants',
  'local_models',
  'connector_provisioning',
  'usage_v3',
  'username_lower',
] as const);

export type SchemaGroup = typeof SCHEMA_GROUPS[number];

const failedGroups = new Set<SchemaGroup>();

/** Thrown by a guarded repository when its group did not complete at this boot. */
export class SchemaGroupUnavailableError extends Error {
  readonly code = 'SCHEMA_GROUP_UNAVAILABLE';
  readonly statusCode = 503;
  readonly group: SchemaGroup;

  constructor(group: SchemaGroup) {
    super(`schema group unavailable: ${group}`);
    this.name = 'SchemaGroupUnavailableError';
    this.group = group;
  }
}

/** Records a group as failed for this process. */
export const markSchemaGroupFailed = (group: SchemaGroup): void => {
  failedGroups.add(group);
};

/** Clears a group (it completed at this boot). */
export const markSchemaGroupReady = (group: SchemaGroup): void => {
  failedGroups.delete(group);
};

/** True when the group's schema is usable in this process. */
export const isSchemaGroupAvailable = (group: SchemaGroup): boolean => !failedGroups.has(group);

/** Repository guard: refuses with a typed 503 error when the group failed. */
export const assertSchemaGroup = (group: SchemaGroup): void => {
  if (failedGroups.has(group)) throw new SchemaGroupUnavailableError(group);
};

/** The `/health` field: ready plus the failed group names, in catch-up order. */
export const schemaCatchupStatus = (): { ready: boolean; failed: SchemaGroup[] } => {
  const failed = SCHEMA_GROUPS.filter(group => failedGroups.has(group));
  return { ready: failed.length === 0, failed };
};

/**
 * True only for this module's typed refusal whose group failed in THIS process
 * (qa S6 M-1). The code string alone is never enough: the server itself sends
 * `SCHEMA_GROUP_UNAVAILABLE` in 503 bodies, and a rethrown remote error carrying
 * it must not be swallowed as a local refusal on a healthy node.
 */
export const isSchemaGroupUnavailableError = (error: unknown): error is SchemaGroupUnavailableError =>
  error instanceof SchemaGroupUnavailableError && failedGroups.has(error.group);

const reportedRefusals = new Set<string>();

/**
 * C-2: when `error` is the typed refusal, logs one code-only line per
 * (source, group) and returns true; any other error returns false untouched.
 */
export const reportSchemaGroupRefusal = (source: string, error: unknown): boolean => {
  if (!isSchemaGroupUnavailableError(error)) return false;
  const { group } = error;
  const key = `${source}:${group}`;
  if (!reportedRefusals.has(key)) {
    reportedRefusals.add(key);
    console.error(`SCHEMA_GROUP_UNAVAILABLE_SKIPPED source=${source} group=${group}`);
  }
  return true;
};

/**
 * C-2 timer wrapper: runs one tick; a degraded-group refusal (sync or async)
 * is logged once and the timer continues. Other failures keep their behaviour.
 */
export const runSchemaGuardedTick = (source: string, tick: () => unknown): void => {
  try {
    const result = tick();
    if (result && typeof (result as Promise<unknown>).then === 'function') {
      (result as Promise<unknown>).catch((error: unknown) => {
        if (!reportSchemaGroupRefusal(source, error)) throw error;
      });
    }
  } catch (error) {
    if (!reportSchemaGroupRefusal(source, error)) throw error;
  }
};

/** Test-only reset of the process registry. */
export const resetSchemaCatchupRegistryForTests = (): void => {
  failedGroups.clear();
  reportedRefusals.clear();
};

/**
 * C-1 repository guard: returns `repository` with the named methods (all
 * function members when omitted) refusing first when `group` failed.
 */
export const guardSchemaGroup = <T extends object>(
  group: SchemaGroup, repository: T, methods?: readonly (keyof T)[],
): T => {
  const guarded = { ...repository } as Record<PropertyKey, unknown>;
  const names = methods ?? (Object.keys(repository) as Array<keyof T>)
    .filter(name => typeof guarded[name as PropertyKey] === 'function');
  for (const name of names) {
    const original = guarded[name as PropertyKey];
    if (typeof original !== 'function') throw new Error(`guardSchemaGroup: ${String(name)} is not a method`);
    guarded[name as PropertyKey] = function guardedMethod(this: unknown, ...args: unknown[]) {
      assertSchemaGroup(group);
      return (original as (...params: unknown[]) => unknown).apply(this, args);
    };
  }
  return guarded as T;
};
