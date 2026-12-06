export const ENGINE_RESTAMP_INTENT_PREFIX = 'engine_restamp.v1:';
/** ADR-194 D1: `sso.disabled` lifts SSO enforcement; only the SSO repository writes it. */
export const SSO_RESERVED_PREFIX = 'sso.';
/** ADR-194 D3: `installation.origin` is owner-confirmed; only its service writes it. */
export const INSTALLATION_RESERVED_PREFIX = 'installation.';
/** ADR-203: `harness_files.*` is owner/admin policy; only harness-files-mode.db writes it. */
export const HARNESS_FILES_RESERVED_PREFIX = 'harness_files.';
/** ADR-233: `project_visibility.*` is owner policy; only project-visibility-mode.db writes it. */
export const PROJECT_VISIBILITY_RESERVED_PREFIX = 'project_visibility.';
/** ADR-236 (T-1801): `model_redaction.*` is the owner switch and node provisioning; only model-redaction.db writes it. */
export const MODEL_REDACTION_RESERVED_PREFIX = 'model_redaction.';

/** Generic configuration writers must never mutate repository-owned namespaces. */
export function assertGenericAppConfigKey(key: string): void {
  if (key.startsWith(ENGINE_RESTAMP_INTENT_PREFIX) || key.startsWith(SSO_RESERVED_PREFIX)
    || key.startsWith(INSTALLATION_RESERVED_PREFIX) || key.startsWith(HARNESS_FILES_RESERVED_PREFIX)
    || key.startsWith(PROJECT_VISIBILITY_RESERVED_PREFIX) || key.startsWith(MODEL_REDACTION_RESERVED_PREFIX)) {
    throw new Error('APP_CONFIG_RESERVED_PREFIX');
  }
}
