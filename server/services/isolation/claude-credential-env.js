/**
 * claude-credential-env — the ONLY place an EXTRA Anthropic key (own or shared) enters a
 * Claude spawn env (ADR-273 §3.4): `ANTHROPIC_API_KEY`, and only into the verified derived
 * dir of this `(actor, credentialId)`, after the four assertions. Reached through
 * `claudeCredentialEnv` (claude-grant-spawn.js) on every run and by the catalog probe.
 *
 * The caller has already decided the engine is official Anthropic. Any failed assertion
 * refuses the run; nothing is ever written to the member's real config dir.
 */

import fs from 'node:fs';
import path from 'node:path';

import { AppError } from '../../shared/utils.js';

import { extraHandleKey, isExtraCredentialId, memberTreeDir } from './credential-extras.js';
import * as gate from './credential-gate.js';
import {
  ENGINE_ANTHROPIC_CREDENTIAL_CODE,
  assertNoAnthropicCredentialForEngine,
  isEngineRoutedEnv,
  readJsonObject,
} from './engine-anthropic-credential-guard.js';
import { derivedConfigDirFor, prepareEnginePinConfigDir, verifyDerivedConfigDir } from './engine-pin-config-dir.js';

export const CREDENTIAL_PROJECT_KEY_CONFLICT = 'CREDENTIAL_PROJECT_KEY_CONFLICT';
export const CREDENTIAL_DERIVED_DIR_INVALID = 'CREDENTIAL_DERIVED_DIR_INVALID';

/** `.claude.json` keys that name the primary account (M2): never present in a credential dir. */
const ACCOUNT_IDENTITY_KEYS = Object.freeze(['oauthAccount']);

/** Name of the derived dir of one credential, a sibling of the actor's own `.claude`. */
export function claudeCredentialDirName(credentialId) {
  if (!isExtraCredentialId(credentialId)) throw new TypeError('invalid credential id');
  return `.claude-cred-${credentialId}`;
}

function invariantError(reason) {
  return new AppError(`Could not prepare an isolated Claude config for this credential; the run was refused. (${reason})`, {
    code: CREDENTIAL_DERIVED_DIR_INVALID,
    statusCode: 500,
    details: { code: CREDENTIAL_DERIVED_DIR_INVALID, provider: 'claude',
      messageAr: 'تعذّر تجهيز إعداد معزول لهذا الاعتماد، فرُفض التشغيل حمايةً له.' },
  });
}

/** Assertion 4 (M3): names the file whose Anthropic credential would override the injected one. */
function projectConflictError(findings) {
  const files = [...new Set(findings.map((finding) => finding.file || finding.source))];
  return new AppError(`An Anthropic credential in a settings file would override the credential you chose. Remove it from: ${files.join(', ')}`, {
    code: CREDENTIAL_PROJECT_KEY_CONFLICT,
    statusCode: 409,
    details: { code: CREDENTIAL_PROJECT_KEY_CONFLICT, provider: 'claude', files,
      messageAr: `يوجد مفتاح Anthropic في ملف إعدادات سيتجاوز الاعتماد الذي اخترته. أزله من: ${files.join('، ')}` },
  });
}

/**
 * The §3.4 invariant, checked immediately before the value is added.
 * @param {NodeJS.ProcessEnv} env already on the derived dir
 * @param {{ actorId: number, credentialId: string }} handle
 * @param {{ cwd?: string|null, managedSettingsDir?: string }} ctx
 */
export function assertDerivedDelivery(env, handle, ctx = {}) {
  if (isEngineRoutedEnv(env)) throw invariantError('not an official Anthropic run');
  const expected = derivedConfigDirFor(memberTreeDir(handle.actorId, '.claude'), claudeCredentialDirName(handle.credentialId));
  if (env.CLAUDE_CONFIG_DIR !== expected) throw invariantError('unexpected config dir');
  if (fs.lstatSync(expected, { throwIfNoEntry: false })?.isDirectory() !== true) throw invariantError('config dir missing');
  verifyDerivedConfigDir(expected);
  const config = readJsonObject(path.join(expected, '.claude.json'), 'derived global config') ?? {};
  if (ACCOUNT_IDENTITY_KEYS.some((key) => key in config)) throw invariantError('account identity present');
  if (env.ANTHROPIC_AUTH_TOKEN) throw invariantError('another Anthropic token is set');
  try {
    assertNoAnthropicCredentialForEngine(env, ctx);
  } catch (error) {
    if (error?.code === ENGINE_ANTHROPIC_CREDENTIAL_CODE) throw projectConflictError(error.findings ?? []);
    throw error;
  }
}

/**
 * Moves `env` (mutated) to the derived dir of an extra Anthropic key and adds the key.
 * @param {NodeJS.ProcessEnv} env the official-engine env on the actor's OWN config dir
 * @param {import('./credential-choice.js').CredentialHandle} handle an extra handle
 * @param {{ cwd?: string|null, managedSettingsDir?: string }} [ctx] the child's cwd (its
 *   project and local settings are checked); managedSettingsDir is a test seam
 * @returns {Promise<void>}
 */
export async function injectExtraClaudeKey(env, handle, ctx = {}) {
  const key = extraHandleKey(handle);
  if (key === null) throw gate.credentialNotLinkedError('claude', handle);
  if (env.CLAUDE_CONFIG_DIR !== memberTreeDir(handle.actorId, '.claude')) throw invariantError('source is not the own config dir');
  env.CLAUDE_CONFIG_DIR = await prepareEnginePinConfigDir(env, {
    derivedName: claudeCredentialDirName(handle.credentialId), stripGlobalKeys: ACCOUNT_IDENTITY_KEYS,
  });
  assertDerivedDelivery(env, handle, ctx);
  env.ANTHROPIC_API_KEY = key;
}
