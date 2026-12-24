/**
 * codex-app-server-launch (B-2038 stage 3): what one App Server run is started
 * with, and the two entry checks it must pass before any thread exists.
 *
 * Parity rule (reviewer condition I-2): the App Server child gets the SAME config
 * lines `codex exec` gets from @openai/codex-sdk for this run (the SDK's own
 * serializer, copied byte for byte and pinned by the parity test against the
 * installed SDK), the same env plus one lever, and the thread runs with the
 * sandbox and approval policy mapPermissionModeToCodexOptions chose.
 *
 * Measured on codex-cli 0.177.4 (2026-12-17, loopback model): with
 * `approval_policy = on-request`, `codex exec` fails an escalation with
 * "approval request failed" under workspace-write and runs it under
 * danger-full-access. The App Server with the same policy does the same when
 * nassaj answers its approval request with a JSON-RPC error, so the policy is
 * passed unchanged and every server request gets -32601 (ADR-222 r4.5 measured
 * the opposite on 0.165.0; that no longer holds).
 */
import path from 'node:path';

type AnyRecord = Record<string, any>;

/** ADR-222 r4.1: stops the boot-time remote-control connection (spike item 4, 0.177.4). */
export const CODEX_REMOTE_CONTROL_LEVER = Object.freeze({ CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED: '1' });
/** Fixed argv tail: stdio only, never a socket or TCP listener. */
export const CODEX_APP_SERVER_SUBCOMMAND = Object.freeze(['app-server', '--listen', 'stdio://']);
/** clientInfo of every nassaj App Server child (the same name the existing spawns use). */
export const CODEX_APP_SERVER_CLIENT_INFO = Object.freeze({ name: 'nassaj', title: 'Nassaj', version: '1' });
/** Notifications this run never reads; opting out keeps the pipe small. */
export const CODEX_APP_SERVER_OPT_OUT = Object.freeze([
  'item/agentMessage/delta', 'item/plan/delta', 'item/reasoning/summaryTextDelta', 'item/reasoning/summaryPartAdded',
  'item/reasoning/textDelta', 'item/commandExecution/outputDelta', 'item/fileChange/outputDelta',
  'command/exec/outputDelta', 'process/outputDelta', 'thread/sample/textDelta',
]);

/** Thread options exactly as openai-codex.js hands them to `startThread`/`resumeThread`. */
export type CodexRunThreadOptions = {
  workingDirectory: string;
  skipGitRepoCheck?: boolean;
  sandboxMode: string;
  approvalPolicy: string;
  model?: string;
  webSearchEnabled?: boolean;
  webSearchMode?: string;
  networkAccessEnabled?: boolean;
  modelReasoningEffort?: string;
};

// ---- @openai/codex-sdk serializeConfigOverrides, byte for byte (pinned by test) ----

const TOML_BARE_KEY = /^[A-Za-z0-9_-]+$/u;
const isPlainObject = (value: unknown): value is AnyRecord => typeof value === 'object' && value !== null && !Array.isArray(value);
const formatTomlKey = (key: string) => (TOML_BARE_KEY.test(key) ? key : JSON.stringify(key));

function toTomlValue(value: unknown, at: string): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`Codex config override at ${at} must be a finite number`);
    return `${value}`;
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (Array.isArray(value)) return `[${value.map((item, index) => toTomlValue(item, `${at}[${index}]`)).join(', ')}]`;
  if (isPlainObject(value)) {
    const parts = Object.entries(value).filter(([, child]) => child !== undefined)
      .map(([key, child]) => `${formatTomlKey(key)} = ${toTomlValue(child, `${at}.${key}`)}`);
    return `{${parts.join(', ')}}`;
  }
  throw new Error(`Unsupported Codex config override value at ${at}`);
}

function flatten(value: unknown, prefix: string, out: string[]): void {
  if (!isPlainObject(value)) {
    out.push(`${prefix}=${toTomlValue(value, prefix)}`);
    return;
  }
  const entries = Object.entries(value);
  if (prefix && entries.length === 0) { out.push(`${prefix}={}`); return; }
  for (const [key, child] of entries) {
    if (child === undefined) continue;
    const at = prefix ? `${prefix}.${key}` : key;
    if (isPlainObject(child)) flatten(child, at, out);
    else out.push(`${at}=${toTomlValue(child, at)}`);
  }
}

/** The `--config` lines the SDK derives from `new Codex({ config })`. */
export function serializeCodexConfigOverrides(config: AnyRecord | undefined): string[] {
  if (!config) return [];
  const out: string[] = [];
  flatten(config, '', out);
  return out;
}

/** The `--config` lines the SDK adds per thread (CodexExec.run order). */
export function codexThreadConfigLines(options: CodexRunThreadOptions): string[] {
  const lines: string[] = [];
  if (options.modelReasoningEffort) lines.push(`model_reasoning_effort="${options.modelReasoningEffort}"`);
  if (options.networkAccessEnabled !== undefined) lines.push(`sandbox_workspace_write.network_access=${options.networkAccessEnabled}`);
  if (options.webSearchMode) lines.push(`web_search="${options.webSearchMode}"`);
  else if (options.webSearchEnabled === true) lines.push('web_search="live"');
  else if (options.webSearchEnabled === false) lines.push('web_search="disabled"');
  if (options.approvalPolicy) lines.push(`approval_policy="${options.approvalPolicy}"`);
  return lines;
}

/**
 * argv of the App Server child: every SDK config line as `--config`, then the run policy's own
 * lines (codex-run-policy.ts; last, so nothing before them can switch the hook off), then the subcommand.
 */
export function codexAppServerArgs(config: AnyRecord | undefined, options: CodexRunThreadOptions, policyLines: readonly string[] = []): string[] {
  const lines = [...serializeCodexConfigOverrides(config), ...codexThreadConfigLines(options), ...policyLines];
  return [...lines.flatMap(line => ['--config', line]), ...CODEX_APP_SERVER_SUBCOMMAND];
}

/** The child env: the run's env (credential isolation, B-395 tag) plus the remote-control lever. */
export function codexAppServerEnv(env: Record<string, string | undefined>): Record<string, string | undefined> {
  return { ...env, ...CODEX_REMOTE_CONTROL_LEVER };
}

/** `thread/start` or `thread/resume` params for this run (the relay's `config` is added in codex-app-server-run.ts). */
export function codexThreadParams(options: CodexRunThreadOptions, resumeThreadId: string | null): AnyRecord {
  return {
    ...(resumeThreadId ? { threadId: resumeThreadId, excludeTurns: true } : {}),
    cwd: options.workingDirectory,
    ...(options.model ? { model: options.model } : {}),
    sandbox: options.sandboxMode,
    approvalPolicy: options.approvalPolicy,
  };
}

/** SDK input (string, or text/local_image parts) → App Server UserInput[]. */
export function codexAppServerInput(input: unknown): AnyRecord[] {
  if (typeof input === 'string') return [{ type: 'text', text: input, text_elements: [] }];
  if (!Array.isArray(input)) return [];
  const texts = input.filter(part => part?.type === 'text').map(part => String(part.text ?? ''));
  const images = input.filter(part => part?.type === 'local_image' && typeof part.path === 'string')
    .map(part => ({ type: 'localImage', path: part.path }));
  // The SDK joins every text part with a blank line into one prompt (normalizeInput); an
  // image-only turn is native here, so an empty prompt is not sent (B-990 is exec-only).
  const prompt = texts.join('\n\n');
  return [...(prompt || images.length === 0 ? [{ type: 'text', text: prompt, text_elements: [] }] : []), ...images];
}

// ---- entry checks ----

export const CODEX_APP_SERVER_REMOTE_CONTROL_CODE = 'CODEX_APP_SERVER_REMOTE_CONTROL';

/**
 * ADR-222 r7 §3 / r5.4: remote control counts as off only when the status read
 * says `disabled`, or it fails with the managed -32600 AND the requirements say
 * `allowRemoteControl === false`. Anything else refuses, even after a
 * `remoteControl/status/changed` that said disabled.
 */
export function remoteControlVerdict(input: {
  status?: unknown;
  readErrorCode?: unknown;
  allowRemoteControl?: unknown;
}): 'disabled' | 'refused' {
  if (input.readErrorCode === undefined) return input.status === 'disabled' ? 'disabled' : 'refused';
  return input.readErrorCode === -32600 && input.allowRemoteControl === false ? 'disabled' : 'refused';
}

export type CodexHookTrustEntry = { key: string; hash: string };

const NASSAJ_HOOK_TAG = /# nassaj-service-gate(?::[a-z-]+)?$/u;

/**
 * Reviewer condition I-1: Codex skips an untrusted hook silently, so this run's
 * own process must list every nassaj hook as trusted, or the run is refused
 * before a thread exists. `expected` is what ensureCodexHomeHookTrust trusted;
 * every other nassaj-tagged hook of the home's hooks.json must be trusted too.
 * Returns the problem text, or null when all are trusted.
 */
export function codexHookTrustProblem(list: AnyRecord | null, codexHome: string, expected: readonly CodexHookTrustEntry[],
  disabledRedaction?: CodexHookTrustEntry | null): string | null {
  const own = path.join(codexHome, 'hooks.json');
  const hooks: AnyRecord[] = Array.isArray(list?.data) ? list!.data.flatMap((entry: AnyRecord) => entry?.hooks ?? []) : [];
  const ownHooks = hooks.filter(hook => hook?.sourcePath === own);
  const trusted = (hook: AnyRecord) => hook.trustStatus === 'trusted' && hook.enabled !== false;
  for (const entry of expected) {
    if (entry.key === disabledRedaction?.key && entry.hash === disabledRedaction.hash) continue;
    const listed = ownHooks.find(hook => hook.key === entry.key);
    if (!listed) return `a nassaj guard hook (${entry.key}) is not loaded by this Codex process`;
    if (listed.currentHash !== entry.hash || !trusted(listed)) return `a nassaj guard hook (${entry.key}) is not trusted by this Codex process`;
  }
  const untagged = ownHooks.find(hook => NASSAJ_HOOK_TAG.test(String(hook.command ?? '')) && !trusted(hook)
    && !(disabledRedaction && hook.key === disabledRedaction.key && hook.currentHash === disabledRedaction.hash
      && String(hook.command).endsWith('# nassaj-service-gate:secret-redact')));
  if (untagged) return `a nassaj guard hook (${untagged.key}) is not trusted by this Codex process`;
  return null;
}

/**
 * ADR-275 F1: the permission hook this run was started with must be loaded and trusted by THIS
 * process, whatever the member's files, the project's config or nassaj-core say. Returns the
 * problem text, or null.
 */
export function codexPolicyHookProblem(list: AnyRecord | null, expected: CodexHookTrustEntry | undefined): string | null {
  if (!expected) return 'the run was started without the permission check';
  const hooks: AnyRecord[] = Array.isArray(list?.data) ? list!.data.flatMap((entry: AnyRecord) => entry?.hooks ?? []) : [];
  const listed = hooks.find(hook => hook?.source === 'sessionFlags' && hook.key === expected.key);
  if (!listed) return 'the permission check is not loaded by this Codex process';
  if (listed.currentHash !== expected.hash || listed.trustStatus !== 'trusted' || listed.enabled === false) {
    return 'the permission check is not trusted by this Codex process';
  }
  return null;
}
