/**
 * local-engine-credential-free — the pre-launch assertion of a local-model run
 * (ADR-269 G2). Every harness version runs on a local model server, so what is
 * checked is the launch itself, not the version: the derived config dir holds no
 * credential file and the child env carries no vendor credential. A violation is
 * an observed fact, so the launch is refused (`credential_present`); nothing runs
 * anywhere else.
 */

import fs from 'node:fs';
import path from 'node:path';

import { localEngineUnavailableError } from './apply-claude-local-engine-env.js';
import { LOCAL_ENGINE } from './local-engine-pin.js';

/** Per body: credential files a derived dir may not hold, and env names that carry a vendor credential. */
const BODY_RULES = Object.freeze({
  claude: Object.freeze({
    files: Object.freeze(['.credentials.json', '.config.json']),
    env: Object.freeze([
      'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_REFRESH_TOKEN', 'CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR',
      'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR', 'ANTHROPIC_CUSTOM_HEADERS',
    ]),
    // Set to '' by the local env on purpose; any other value is a vendor key.
    emptyEnv: Object.freeze(['ANTHROPIC_API_KEY']),
  }),
  codex: Object.freeze({
    files: Object.freeze(['auth.json']),
    env: Object.freeze(['OPENAI_API_KEY', 'CODEX_API_KEY']),
    emptyEnv: Object.freeze([]),
  }),
  dsh: Object.freeze({
    files: Object.freeze([]),
    env: Object.freeze(['DEEPSEEK_API_KEY']),
    emptyEnv: Object.freeze([]),
  }),
});

/** Shapes of vendor subscription tokens and keys; never a local server key we set. */
const VENDOR_TOKEN_PATTERN = /\bsk-ant-(?:oat|ort|api)\d*-/u;

/**
 * Names of what makes the launch unsafe; empty when it is credential-free.
 * @param {'claude'|'codex'|'dsh'} body
 * @param {{ env: Record<string, string|undefined>, configDir?: string|null }} launch
 * @returns {string[]}
 */
export function localLaunchCredentialFindings(body, { env, configDir = null }) {
  const rules = BODY_RULES[body];
  if (!rules) throw new Error(`Unknown local-engine body: ${body}`);
  const findings = [];
  for (const key of rules.env) if (typeof env[key] === 'string' && env[key] !== '') findings.push(`env:${key}`);
  for (const key of rules.emptyEnv) if (typeof env[key] === 'string' && env[key] !== '') findings.push(`env:${key}`);
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === 'string' && VENDOR_TOKEN_PATTERN.test(value)) findings.push(`env:${key}`);
  }
  if (configDir) {
    for (const name of rules.files) {
      if (fs.lstatSync(path.join(configDir, name), { throwIfNoEntry: false })) findings.push(`file:${name}`);
    }
  }
  return [...new Set(findings)];
}

/**
 * Throws ENGINE_PROVIDER_UNAVAILABLE (`credential_present`) unless the launch is
 * credential-free. The error names what was found, never its value.
 * @param {'claude'|'codex'|'dsh'} body
 * @param {{ env: Record<string, string|undefined>, configDir?: string|null }} launch
 * @param {Readonly<Record<string, string>>} [bodyDetail]
 * @returns {void}
 */
export function assertLocalLaunchCredentialFree(body, launch, bodyDetail) {
  const findings = localLaunchCredentialFindings(body, launch);
  if (findings.length === 0) return;
  const error = localEngineUnavailableError({ status: 'unavailable', provider: LOCAL_ENGINE, reason: 'credential_present' }, bodyDetail);
  throw Object.assign(error, { findings });
}
