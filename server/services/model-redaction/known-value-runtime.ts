/**
 * known-value-runtime (T-1801 M2): the server's one known-value service, wired to
 * the production sources. Sources (ADR-236 §2), every member included:
 *  - the running service's secrets (secret-named env, JWT secret) and app_config `jwt_secret`;
 *  - the live-root `.env` (secret-named entries only);
 *  - the VAPID private key;
 *  - every member's vendor keys and the organisation's shared vendor keys;
 *  - every member's stored credentials (GitHub and other tokens);
 *  - provider credential files of the host home and every member home (Claude,
 *    Codex, agy, OpenCode, Cursor, legacy kimi/hermes) and Claude settings env.
 * Each source is isolated: one unreadable store never empties the set.
 */
import os from 'node:os';
import path from 'node:path';

import {
  appConfigDb, auditLogDb, credentialsDb, modelRedactionDb, userDb, vapidKeysDb,
} from '@/modules/database/index.js';
import { providerSecretsService } from '@/modules/providers/services/provider-secrets.service.js';
import { getSharedVendorKey } from '@/services/isolation/provider-secrets-store.js';
import { listServiceSecretValues } from '@/shared/secret-path-guard.js';
import { findAppRoot, getModuleDir } from '@/utils/runtime-paths.js';

import { armUnusedNode } from './claude-redaction-gate.js';
import { defaultRedactionDir } from './host-fingerprint-set.js';
import {
  collectClaudeSettingsValues, collectCredentialFileValues, collectHostSecretValues,
  credentialWatchTargets, memberRoots, readEnvFileSecretValues,
} from './known-value-sources.js';
import {
  createKnownValueService, type KnownMatcher, type KnownSubstringMatcher, type KnownValueService,
  type KnownValueStatus,
} from './known-value.service.js';
import { readStoredSwitch } from './model-redaction-switch.js';
import { refreshRedactionBundle, startRedactionBundleDeploy } from './redaction-bundle-deploy.js';

const SHARED_VENDORS = ['kimi', 'deepseek', 'glm'] as const;

function roots(): string[] {
  const home = os.homedir();
  return memberRoots({ homeDir: home, usersRoot: path.join(home, '.nassaj-users') });
}

function sharedVendorValues(): string[] {
  return SHARED_VENDORS.flatMap((provider) => {
    try {
      const key = getSharedVendorKey(provider) as unknown;
      return typeof key === 'string' && key ? [key] : [];
    } catch {
      return [];
    }
  });
}

/** Every known secret value on this host. Values go to fingerprinting only. */
function collectValues(): string[] {
  const envPath = path.join(findAppRoot(getModuleDir(import.meta.url)), '.env');
  return collectHostSecretValues({
    service: () => listServiceSecretValues(),
    jwt: () => [appConfigDb.get('jwt_secret') ?? ''],
    envFile: () => readEnvFileSecretValues(envPath),
    vapid: () => [vapidKeysDb.getVapidKeys()?.privateKey ?? ''],
    memberVendor: () => userDb.listUsers().flatMap((row: { id: number }) =>
      providerSecretsService.getVendorRedactionSecrets(row.id)),
    sharedVendor: sharedVendorValues,
    storedCredentials: () => credentialsDb.listActiveValuesForRedaction(),
    credentialFiles: () => collectCredentialFileValues(roots()),
    claudeSettings: () => collectClaudeSettingsValues(roots()),
  });
}

let service: KnownValueService | null = null;

/** The process-wide known-value service (created on first use; started by the server lifecycle). */
export function getKnownValueService(): KnownValueService {
  service ??= createKnownValueService({
    dir: defaultRedactionDir(os.homedir()),
    collectValues,
    watchTargets: () => credentialWatchTargets(roots()),
    readSwitch: (key) => readStoredSwitch(key),
    provisioning: {
      isRecorded: () => modelRedactionDb.getProvisionedAt() !== null,
      record: (atMs) => modelRedactionDb.setProvisionedAt(atMs),
    },
    audit: (action, metadata) => auditLogDb.record(action, { metadata }),
    // T-2147: the 60 s sweep re-verifies the deployed hook bundle (restores a removed one); idempotent.
    onSweep: () => { refreshRedactionBundle(); },
  });
  return service;
}

/**
 * T-2147 (ADR-236 Addendum U3), at server start: deploy or verify the Claude redaction hook bundle
 * and put its entries into the managed tier; every later Claude spawn re-verifies it. Never throws.
 * T-2273: a node nobody used yet refuses, from its first chat, a Claude start whose check fails.
 */
export function startModelRedactionBundle(): void {
  try {
    startRedactionBundleDeploy({
      audit: (action, metadata) => auditLogDb.record(action as 'redaction_bundle_restored',
        { metadata: metadata as Record<string, unknown> }),
    });
  } catch (error) {
    console.warn('[model-redaction] redaction_bundle_start_failed', { error: (error as Error)?.name ?? 'unknown' });
  }
  armUnusedNode({ auditLogDb, modelRedactionDb });
}

/** `{has(token)}` for redactForModel's `knownFingerprints`. */
export function getKnownMatcher(): KnownMatcher {
  return getKnownValueService().getKnownMatcher();
}

/** In-server raw substring matcher (review gap I6). */
export function getKnownSubstringMatcher(): KnownSubstringMatcher {
  return getKnownValueService().getKnownSubstringMatcher();
}

/** {provisioned, stale, macOk, enabled, updatedAt, count, lastError}. */
export function getModelRedactionStatus(): KnownValueStatus {
  return getKnownValueService().getStatus();
}

/** Test seam: stops and forgets the singleton so the next call builds a fresh one. */
export function resetModelRedactionRuntimeForTests(): void {
  void service?.stop();
  service = null;
}
