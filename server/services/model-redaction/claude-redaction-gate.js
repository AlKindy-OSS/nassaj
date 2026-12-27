/**
 * claude-redaction-gate (T-2273): the check before every Claude start. Claude's redaction hook is silent
 * when it breaks, and Claude then gives the model the raw tool output; so the server proves the hook
 * works before it starts Claude, and does not start it when the proof fails.
 *
 *  1. The owner switch, from the database. Off: start.
 *  2. The launch's settings, the deployed bundle and the host set. Something broken is repaired once:
 *     bundle, host set, then this launch's settings. Chats that start together share the repair.
 *  3. The self-test (redaction-self-test.js), with one more try when it fails.
 *  4. The verdict. Anything but a warning (WARNINGS) refuses with `claude_redaction_unavailable`.
 *
 * A node refuses only once it is armed: from its first passing check, kept in the database, or from
 * server start when no member has launched Claude on it yet. Until then the chat starts with a warning.
 * What one member's own settings do (`disableAllHooks`, `env.HOME`) refuses that member and says nothing about the node.
 *
 * Nothing is cached between starts. Logs and audit carry codes, repairs and ids only.
 */
import os from 'node:os';
import path from 'node:path';

import { windowsRedactionCallbacks, windowsRedactionProblems } from '../../platform/windows-redaction.js';
import { applyOperatorPolicy } from '../isolation/claude-managed-settings.js';

import {
  inspectClaudeHookForSpawn, launchedMemberConfigDirs, modelRedactionSwitchOn, recordClaudeHookDrift,
} from './claude-hook-drift.js';
import { defaultRedactionDir, readHostSet } from './host-fingerprint-set.js';
import { lastRedactionBundle, refreshRedactionBundle } from './redaction-bundle-deploy.js';
import { SELF_TEST_LIMIT_MS, runRedactionSelfTest } from './redaction-self-test.js';

export const CLAUDE_REDACTION_UNAVAILABLE = 'claude_redaction_unavailable';

/** Problems that leak nothing, or that the server cannot judge: the chat starts with a warning. */
const WARNINGS = new Set(['foreign_output_hook', 'host_set_stale', 'self_test:deadline']);
const MANAGED_LABEL = 'managed policy settings';
const LOG_TAG = '[model-redaction]';

const blocking = (problems) => problems.filter((problem) => !WARNINGS.has(problem));
/** A cause in the settings of the member or the project: `disableAllHooks`, or a value under `env` that blinds the hook. */
const isTheirs = (problem, disabledBy) => problem === 'settings_env' || (problem === 'hooks_disabled' && disabledBy !== MANAGED_LABEL);
/** What stops the hook on this node itself, for every member. */
const nodeProblems = ({ problems, disabledBy }) => blocking(problems).filter((problem) => !isTheirs(problem, disabledBy));

/** `known` true: this node refuses. `stored`: the database has it. Never goes back within a process. */
const armed = { known: false, stored: false };

function log(logger, level, record) {
  try {
    logger[level](`${LOG_TAG} ${JSON.stringify(record)}`);
  } catch { /* a broken logger must not decide whether a chat starts */ }
}

/** The database, loaded on first use so that importing this module does not open it; null when it cannot load. */
async function loadDatabase() {
  try {
    const { auditLogDb, modelRedactionDb } = await import('../../modules/database/index.js');
    return { auditLogDb, modelRedactionDb };
  } catch {
    return null;
  }
}

/** Whether this node refuses. A flag that cannot be read counts as set, for this start only; an absent one does not. */
function isArmed(db) {
  if (armed.known) return true;
  try {
    armed.stored = db.modelRedactionDb.getArmedAt() !== null;
    armed.known = armed.stored;
    return armed.known;
  } catch {
    return true;
  }
}

/** From now on this node refuses. A failed write is tried again at the next passing check. */
function arm(db, reason) {
  armed.known = true;
  if (armed.stored) return;
  try {
    db.modelRedactionDb.setArmedAt(Date.now());
    armed.stored = true;
    db.auditLogDb.record('model_redaction_armed', { metadata: { reason } });
  } catch { /* armed in this process; stored later */ }
}

/**
 * Server start: a Linux node on which no member launched Claude yet refuses from its first chat.
 * Never throws.
 * @param {{auditLogDb: object, modelRedactionDb: object}} db
 */
export function armUnusedNode(db) {
  try {
    if (process.platform === 'linux' && !isArmed(db) && launchedMemberConfigDirs(os.homedir()).length === 0) arm(db, 'unused_node');
  } catch { /* an unlistable members folder is not an unused node */ }
}

/** The host set's problem codes, as the hook will read the set. */
function hostSetProblems(home) {
  const { state, code, enabled } = readHostSet(defaultRedactionDir(home));
  if (state === 'error') return [`host_set_${code}`];
  if (state !== 'ok') return [`host_set_${state}`];
  // Only reached with the owner switch on in the database: the set would make the hook pass everything.
  return enabled ? [] : ['host_set_off'];
}

/** What this launch will load: every problem code, the redaction command, who turned hooks off. */
function inspect({ env, cwd, userId }, { managedSettingsDir }) {
  const found = inspectClaudeHookForSpawn(env, cwd, { userId, managedSettingsDir });
  // Without a bundle result this process is not the server (a script, a test): it has no host set to judge.
  const hostSet = lastRedactionBundle() ? hostSetProblems(env.HOME || os.homedir()) : [];
  return { ...found, problems: [...found.result.problems, ...hostSet] };
}

let repairInFlight = null;

/** Deploys the bundle and writes the managed entries and the host set again; chats starting together share one. */
function repairNode() {
  repairInFlight ??= (async () => {
    const { getKnownValueService } = await import('./known-value-runtime.js');
    refreshRedactionBundle();
    getKnownValueService().refresh('chat_start');
  })().catch(() => { /* the next look at the node says what is still broken */ }).finally(() => { repairInFlight = null; });
  return repairInFlight;
}

/** Repairs the node, then writes the entries into this launch's own settings; returns what was tried. */
async function repair({ env }) {
  if (!lastRedactionBundle()) return [];
  await repairNode();
  const operatorDir = path.join(os.homedir(), '.claude');
  if (!env.CLAUDE_CONFIG_DIR || path.resolve(env.CLAUDE_CONFIG_DIR) === operatorDir) return ['bundle', 'host_set'];
  applyOperatorPolicy(env.CLAUDE_CONFIG_DIR);
  return ['bundle', 'host_set', 'settings'];
}

/** Whether a repair could help: a member's own disableAllHooks is theirs to remove. */
const repairable = ({ problems }) => problems.some((problem) => problem === 'host_set_stale'
  || (problem !== 'hooks_disabled' && !WARNINGS.has(problem)));

/**
 * The self-test's problem codes for `state`: [] when the token came back masked. The hook gets the env Claude
 * gives it: the launch's, then `env` of the member's settings, then of the managed ones. When it fails only
 * with the member's part, that part is the problem (`settings_env`) and the node is fine.
 */
async function selfTest(launch, state, { spawnShell, limitMs }) {
  const run = (env) => runRedactionSelfTest({ ...launch, env, command: state.command }, { limitMs, spawnShell });
  const outcome = await run({ ...launch.env, ...state.memberEnv, ...state.managedEnv });
  if (outcome === 'masked') return [];
  const problem = `self_test:${outcome}`;
  if (WARNINGS.has(problem) || Object.keys(state.memberEnv).length === 0) return [problem];
  return await run({ ...launch.env, ...state.managedEnv }) === 'masked' ? ['settings_env'] : [problem];
}

/**
 * Inspects, repairs at most once and tests at most twice.
 * @returns {Promise<{state: object, repairs: string[], masked: boolean}>} `state.problems` with the self-test's code
 */
async function examine(launch, deps, refuses) {
  const { testLimitMs = SELF_TEST_LIMIT_MS, spawnShell } = deps;
  let state = inspect(launch, deps);
  let repairs = [];
  if (repairable(state)) {
    repairs = await repair(launch);
    state = inspect(launch, deps);
  }
  // Nothing to test on a broken node, or when the start is refused anyway.
  const untestable = () => !state.command || nodeProblems(state).length > 0 || (refuses && blocking(state.problems).length > 0);
  if (untestable()) return { state, repairs, masked: false };
  const test = () => selfTest(launch, state, { spawnShell, limitMs: testLimitMs });
  let found = await test();
  if (nodeProblems({ problems: found }).length > 0) {
    if (repairs.length === 0) {
      repairs = await repair(launch);
      state = inspect(launch, deps);
      if (untestable()) return { state, repairs, masked: false };
    }
    found = await test();
  }
  return { state: { ...state, problems: [...state.problems, ...found] }, repairs,
    masked: found.every((problem) => problem === 'settings_env') };
}

/** The refusal: what happened and what to do, in English and Arabic (a client translates the code). */
function refusal({ problems, disabledBy, memberEnv }) {
  const cause = ['hooks_disabled', 'settings_env'].find((problem) => problems.includes(problem));
  const setting = cause === 'hooks_disabled' ? `disableAllHooks (${disabledBy})` : `${memberEnv?.HOME ? 'env.HOME' : 'env'} (user settings)`;
  const message = cause
    ? `Claude was not started and nothing was sent: ${setting} turns off the check that hides secrets from the model. `
      + 'Remove that setting, then send again. '
      + `لم يبدأ Claude ولم يُرسَل شيء: الإعداد ${setting} يوقف فحص إخفاء الأسرار عن النموذج. احذف هذا الإعداد ثم أعد الإرسال.`
    : `Claude was not started and nothing was sent: the check that hides secrets from the model does not work on this server (${problems.join(', ')}). `
      + 'Try again in a minute; if it happens again, tell the owner. '
      + 'لم يبدأ Claude ولم يُرسَل شيء: فحص إخفاء الأسرار عن النموذج لا يعمل على هذا الخادم. حاول بعد دقيقة، وإن تكرر فأخبر المالك.';
  // The member's own setting is the whole cause: the client names it instead of sending them to the owner.
  const theirs = nodeProblems({ problems, disabledBy }).length === 0;
  return Object.assign(new Error(message), { code: CLAUDE_REDACTION_UNAVAILABLE, problems, ...(theirs ? { reason: cause } : {}) });
}

/** Why a chat that starts is warned, worst first: the client has one text for each. */
function warningReason({ problems }) {
  if (blocking(problems).length > 0) return 'unprotected';
  if (problems.includes('foreign_output_hook')) return 'foreign_hook';
  if (problems.includes('host_set_stale')) return 'stale';
  return problems.includes('self_test:deadline') ? 'busy' : 'unprotected';
}

/** Keeps the member's state for the status views; true when it is new and worth a chat warning. */
function recordState(userId, { result, problems }, logger) {
  const extra = problems.length > result.problems.length;
  const recorded = extra ? { ...result, state: 'drift', problems } : result;
  const changed = recordClaudeHookDrift(userId, recorded);
  if (!changed || recorded.state === 'ok') return false;
  log(logger, 'warn', { event: 'claude_hook_drift', state: recorded.state, problems });
  return recorded.state !== 'not_installed';
}

/** The refusal on Windows, with a reason where the general text of the client would be wrong or useless. */
function windowsRefusal(problems) {
  const reason = ['claude_not_found', 'hooks_unconfirmed', 'callbacks_not_run'].find((problem) => problems.includes(problem));
  const texts = {
    claude_not_found: 'Claude was not started and nothing was sent: Claude Code was not found on this computer. Install it from its official page, then send again. '
      + 'لم يبدأ Claude ولم يُرسَل شيء: لم نجد Claude Code على هذا الجهاز. ثبّته من صفحته الرسمية ثم أعد الإرسال.',
    hooks_unconfirmed: 'Your message was not sent. Claude Code on Windows did not confirm the protection checks. Update it and try again. '
      + 'لم تُرسل رسالتك. لم يؤكّد Claude Code على ويندوز تفعيل فحوص الحماية. حدّثه ثم أعد المحاولة.',
    callbacks_not_run: 'Claude was stopped. Your message was sent, but Claude did not run the check that hides secrets from the model. '
      + 'Update Claude Code; if it happens again, report it. '
      + 'أُوقف Claude. أُرسلت رسالتك، لكن Claude لم يشغّل فحص إخفاء الأسرار عن النموذج. حدّث Claude Code، وإن تكرر فأبلغ عنه.',
  };
  const message = texts[reason]
    ?? `Claude was not started: the check that hides secrets from the model does not work on this computer (${problems.join(', ')}). `
      + 'Restart Nassaj, then send again. '
      + 'لم يبدأ Claude: فحص إخفاء الأسرار عن النموذج لا يعمل على هذا الجهاز. أعد تشغيل نسّاج ثم أعد الإرسال.';
  return Object.assign(new Error(message), { code: CLAUDE_REDACTION_UNAVAILABLE, problems, ...(reason ? { reason } : {}) });
}

/**
 * The SDK can consume the stream before initialize answers. Hold the entire stream (including receipt
 * binding and steering) until this query explicitly confirms both capabilities. A late reply cannot
 * reverse a denial. Even a CLI that supports onFailure may ignore a particular set of hooks.
 */
function windowsPromptGate(refuse, timeoutMs = 15_000) {
  const decision = Promise.withResolvers();
  async function* holdPrompt(input) {
    if (await decision.promise) yield* input;
  }
  async function confirmHooks(query, signal) {
    let confirmed = false;
    const deadline = Promise.withResolvers();
    const timer = setTimeout(deadline.resolve, timeoutMs, null);
    signal?.addEventListener('abort', deadline.resolve, { once: true });
    try {
      const reply = await Promise.race([query.initializationResult(), deadline.promise]);
      confirmed = reply?.hook_on_failure_supported === true && reply?.hooks_applied === true;
    } catch { /* No proof. The SDK error may contain private data. */ }
    finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', deadline.resolve);
    }
    if (confirmed && !signal?.aborted) return decision.resolve(true);
    decision.resolve(false);
    try { query.close?.(); } catch { /* The SDK may have closed on its own refusal. */ }
    signal?.throwIfAborted();
    await refuse(['hooks_unconfirmed']);
  }
  return { holdPrompt, confirmHooks };
}

/** Windows always verifies the actual query, including when the owner's masking switch is off. */
async function prepareOnWindows({ env, userId, sessionId }, { logger, windows = {} }) {
  const redactionOn = await modelRedactionSwitchOn(env.HOME);
  const refuse = async (problems) => {
    recordClaudeHookDrift(userId, { state: 'drift', problems, checkedAt: new Date().toISOString() });
    const facts = { problems, repairs: [], sessionId };
    log(logger, 'warn', { event: 'claude_start_refused', userId, ...facts });
    (await loadDatabase())?.auditLogDb.record('model_redaction_start_refused', { userId, metadata: facts });
    throw windowsRefusal(problems);
  };
  const problems = await windowsRedactionProblems({ ...windows, redactionOn });
  if (problems.length > 0) await refuse(problems);
  const { hooks, hasRun } = windowsRedactionCallbacks();
  const gate = windowsPromptGate(refuse, windows.initializationTimeoutMs);
  const prepared = { warn: false, hooks, holdPrompt: gate.holdPrompt, confirmHooks: async (query, signal) => {
    await gate.confirmHooks(query, signal);
    recordClaudeHookDrift(userId, { state: 'ok', problems: [], checkedAt: new Date().toISOString() });
  } };
  if (!redactionOn) return prepared;
  return { ...prepared, assertCallbacksRan: async (message, claude) => {
    if (hasRun() || !isModelReply(message)) return;
    claude?.close?.();
    await refuse(['callbacks_not_run']);
  } };
}

/** A reply of the model itself; `/cost` and its like answer without it, and without any callback. */
const isModelReply = ({ type, message }) => type === 'assistant' && message?.model !== '<synthetic>';

/**
 * Proves that secrets are hidden from the model for the Claude process about to start.
 * @param {{env: NodeJS.ProcessEnv, cwd: string|null, userId?: string|number|null, sessionId?: string|null,
 *   sideQuestion?: boolean}} launch the final spawn env and folder; `sideQuestion`: a `/btw` question, which cannot
 *   show a warning and so leaves it to the member's next chat
 * @param {{logger?: {warn: Function, info: Function}, managedSettingsDir?: string, spawnShell?: Function,
 *   testLimitMs?: number, windows?: object}} [deps] test seams (`managedSettingsDir` replaces /etc/claude-code)
 * @returns {Promise<{warn: boolean, reason?: 'unprotected'|'foreign_hook'|'stale'|'busy', hooks?: object,
 *   holdPrompt?: Function, confirmHooks?: Function, assertCallbacksRan?: Function}>} `warn`: start, and tell the member that protection is incomplete and why.
 *   Windows only: pass `hooks` and `holdPrompt(stream)` into query, then await `confirmHooks(query)`.
 *   When enabled, `assertCallbacksRan(message, query)` gets every message.
 * @throws a refusal (isClaudeRedactionRefusal): Claude must not start
 */
export async function prepareClaudeRedaction({ env, cwd = null, userId = null, sessionId = null, sideQuestion = false }, deps = {}) {
  const { logger = console } = deps;
  if (process.platform === 'win32') return prepareOnWindows({ env, userId, sessionId }, { logger, ...deps });
  const launch = { env, cwd, userId };
  if (!await modelRedactionSwitchOn(env.HOME)) {
    if (!sideQuestion) {
      recordClaudeHookDrift(userId, inspectClaudeHookForSpawn(env, cwd, { userId, managedSettingsDir: deps.managedSettingsDir }).result);
    }
    return { warn: false };
  }
  const db = await loadDatabase();
  const refuses = isArmed(db);
  const { state, repairs, masked } = await examine(launch, deps, refuses);
  const starts = !refuses || blocking(state.problems).length === 0;
  const warn = !(sideQuestion && starts) && recordState(userId, state, logger);
  if (masked && nodeProblems(state).length === 0) arm(db, 'check_passed');
  if (starts) return warn ? { warn, reason: warningReason(state) } : { warn };
  const facts = { problems: state.problems, repairs, sessionId };
  log(logger, 'warn', { event: 'claude_start_refused', userId, ...facts });
  db?.auditLogDb.record('model_redaction_start_refused', { userId, metadata: facts });
  throw refusal(state);
}

/**
 * Whether secrets are hidden on this server and whether it refuses Claude when they are not; the
 * update tests the new version by it (services/candidate-redaction-preflight.js).
 * @returns {Promise<{enabled: boolean, armed: boolean}>}
 */
export async function readRedactionPolicy() {
  if (process.platform === 'win32') return { enabled: await modelRedactionSwitchOn(), armed: true };
  return { enabled: await modelRedactionSwitchOn(), armed: isArmed(await loadDatabase()) };
}

/** True for the error prepareClaudeRedaction throws. */
export function isClaudeRedactionRefusal(error) {
  return error?.code === CLAUDE_REDACTION_UNAVAILABLE;
}

/** Test hook: forgets what this process knows, as a restart does. */
export function resetClaudeRedactionGateForTests() {
  armed.known = false;
  armed.stored = false;
}
