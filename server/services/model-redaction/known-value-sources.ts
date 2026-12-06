/**
 * known-value-sources (T-1801 M2, ADR-236 §2): where the host's known secret
 * values come from. All members share one uid, so the set covers EVERY member:
 * a secret of member A can surface in member B's session.
 *
 * File-backed sources here are pure fs reads (credential files of the host home
 * and of each `~/.nassaj-users/<id>/` tree, and the live-root `.env`). Database
 * and service-held sources are composed by known-value-runtime.ts through
 * `collectHostSecretValues`, which isolates each source so one unreadable store
 * never empties the set. Values are returned to the fingerprinting code only;
 * nothing here logs or returns a value to a client.
 */
import fs from 'node:fs';
import path from 'node:path';

import {
  PROVIDER_CREDENTIAL_FILES,
  valuesAt,
  type CredentialFileSpec,
} from '@/modules/providers/services/provider-credential-files.js';
import { isSecretName } from '@/services/secret-patterns.js';
import { isDeniedHostSecretEnvKey } from '@/services/isolation/sanitize-vendor-agent-env.js';
import { parseEnvLine } from '@/utils/env-file.js';

const MEMBER_DIR = /^\d+$/u;
const MAX_FILE_BYTES = 1024 * 1024;
/** Presence fields that are metadata, not credentials. */
const NON_VALUE_FIELD = /expire/i;
/** The vendor-key store is ciphertext; its plaintext comes from the vendor service. */
const SKIPPED_PROVIDERS = new Set(['provider-secrets']);

export type WatchTarget = { dir: string; files: string[] };

/** The host home plus every numeric member root under `usersRoot`. */
export function memberRoots({ homeDir, usersRoot }: { homeDir: string; usersRoot: string }): string[] {
  let members: string[] = [];
  try {
    members = fs.readdirSync(usersRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && MEMBER_DIR.test(entry.name))
      .map((entry) => path.join(usersRoot, entry.name));
  } catch {
    members = [];
  }
  return [homeDir, ...members];
}

function credentialSpecs(specs: ReadonlyArray<CredentialFileSpec>): CredentialFileSpec[] {
  return specs.filter((spec) => !SKIPPED_PROVIDERS.has(spec.provider));
}

function readJsonFile(file: string): unknown {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Credential strings of one parsed file: the spec's value fields only, never expiry or scopes. */
function valuesOfSpec(spec: CredentialFileSpec, data: unknown): string[] {
  const out: string[] = [];
  for (const [name, field] of Object.entries(spec.fields)) {
    if (typeof field !== 'string' || NON_VALUE_FIELD.test(name)) continue;
    for (const value of valuesAt(data, field)) {
      if (typeof value === 'string' && value !== '') out.push(value);
    }
  }
  return out;
}

/**
 * Token values in every root's provider credential files (Claude, Codex, agy,
 * OpenCode, Cursor, legacy kimi/hermes). A missing or malformed file adds nothing.
 */
export function collectCredentialFileValues(
  roots: readonly string[],
  specs: ReadonlyArray<CredentialFileSpec> = PROVIDER_CREDENTIAL_FILES,
): string[] {
  const values: string[] = [];
  for (const root of roots) {
    for (const spec of credentialSpecs(specs)) {
      const data = readJsonFile(path.join(root, spec.dir, spec.file));
      if (data) values.push(...valuesOfSpec(spec, data));
    }
  }
  return [...new Set(values)];
}

/** Directories to watch (parent dir, so an atomic rename stays visible) and the file names in each. */
export function credentialWatchTargets(
  roots: readonly string[],
  specs: ReadonlyArray<CredentialFileSpec> = PROVIDER_CREDENTIAL_FILES,
): WatchTarget[] {
  const byDir = new Map<string, Set<string>>();
  for (const root of roots) {
    for (const spec of credentialSpecs(specs)) {
      const dir = path.join(root, spec.dir);
      const files = byDir.get(dir) ?? new Set<string>();
      files.add(spec.file);
      byDir.set(dir, files);
    }
  }
  return [...byDir].map(([dir, files]) => ({ dir, files: [...files] }));
}

/** Secret-named `env` entries of `.claude/settings.json` in every root (API keys, setup tokens). */
export function collectClaudeSettingsValues(roots: readonly string[]): string[] {
  const values: string[] = [];
  for (const root of roots) {
    const env = (readJsonFile(path.join(root, '.claude', 'settings.json')) as { env?: unknown } | null)?.env;
    if (!env || typeof env !== 'object') continue;
    for (const [name, value] of Object.entries(env as Record<string, unknown>)) {
      if (typeof value === 'string' && value && isSecretEnvName(name)) values.push(value);
    }
  }
  return [...new Set(values)];
}

/** True when an env name labels a credential (and is not a public key). */
export function isSecretEnvName(name: string): boolean {
  if (/PUBLIC/i.test(name)) return false;
  return isSecretName(name) || isDeniedHostSecretEnvKey(name);
}

/** Values of secret-named entries of `.env` content. */
export function envFileSecretValues(content: string): string[] {
  const values: string[] = [];
  for (const line of String(content).split('\n')) {
    const entry = parseEnvLine(line);
    // A path under a credential-like name (DATABASE_PATH) is a location, not a secret.
    if (entry && entry.value && !path.isAbsolute(entry.value) && isSecretEnvName(entry.key)) values.push(entry.value);
  }
  return values;
}

/** Secret values of the `.env` file at `envPath`; nothing when it is unreadable. */
export function readEnvFileSecretValues(envPath: string): string[] {
  try {
    const stat = fs.statSync(envPath);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return [];
    return envFileSecretValues(fs.readFileSync(envPath, 'utf8'));
  } catch {
    return [];
  }
}

/**
 * Runs every named source, dropping a source that throws and every non-string or
 * empty value. Returns the unique values; the caller fingerprints and discards them.
 */
export function collectHostSecretValues(sources: Readonly<Record<string, () => readonly string[]>>): string[] {
  const values = new Set<string>();
  for (const read of Object.values(sources)) {
    let batch: readonly unknown[] = [];
    try {
      batch = read();
    } catch {
      batch = [];
    }
    for (const value of batch) if (typeof value === 'string' && value !== '') values.add(value);
  }
  return [...values];
}
