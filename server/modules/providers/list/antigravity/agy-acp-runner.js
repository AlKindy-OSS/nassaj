/**
 * Antigravity over ACP (T-2094, ADR-232) — the agy specifics on top of the
 * generic shared/acp client and pool. Behind NASSAJ_AGY_ACP (off by default,
 * read on every turn); agy-cli.js keeps the `agy -p` path as the fallback.
 *
 * One turn is three phases, so agy-cli.js can keep its run-fence contract
 * (no await between the last fence check and the spawn):
 *   A. prepareAgyAcpLaunch (async): member env, caged launch, binary identity,
 *      cached capability probe, env fingerprint. May answer `fallback`.
 *   B. admitAgyAcpTurn (sync): beginHarnessLaunch + pool acquire (lazy spawn).
 *   C. driveAgyAcpTurn (async): initialize, new/resume/load, set_model,
 *      prompt with live text, stopReason → exit code.
 */

import { spawn } from 'child_process';
import { createHash, randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';
import { StringDecoder } from 'string_decoder';

import { resolveProviderEnv } from '../../../../services/isolation/resolve-provider-env.js';
// eslint-disable-next-line boundaries/no-unknown
import { withAssistantImageDir } from '../../../../services/assistant-image-dir.js';
// eslint-disable-next-line boundaries/no-unknown
import { withDesignSkill } from '../../../../services/design-skill.js';
import { resolveCagedLaunch } from '../../../../services/isolation/provider-cage-wiring.js';
import { turnCredentialHandle } from '../../../../services/isolation/credential-choice.js';
import { registerWarmCredentialProcess } from '../../../../services/isolation/warm-credential-processes.js';
import { assertModelRunActor, isMemberActor } from '../../../../services/isolation/credential-actor.js';
import { resolveHarnessBinary } from '../../../../shared/harness-binaries.js';
import { beginHarnessLaunch } from '../../harness-update/spawn-admission.js';
import { openRelayProcess } from '../../../peer-relay/index.js';
import { computeAcpCapacity, createAcpProcessPool } from '../../shared/acp/acp-process-pool.js';
import { createAcpSessionClient, createAutoAllowPermissionPolicy, isAcpAuthRequired } from '../../shared/acp/acp-session-client.js';

import { AGY_POLICY_CODES, agyPolicyText } from './agy-policy-refusal.js';
import { agyRelayEnv } from './agy-relay.js';

/** Spawn argv after the binary; `--add-dir <cwd>` is appended per launch. */
export const AGY_ACP_ARGS = Object.freeze(['acp', '--dangerously-skip-permissions', '--disable-telemetry']);
/** The same for a run under Claude's rules (ADR-275 S7); the policy's own arguments follow. */
export const AGY_GUARDED_ACP_ARGS = Object.freeze(['acp', '--disable-telemetry']);
/** One of the member's hooks blocked the message (S13). */
const AGY_PROMPT_BLOCKED = 'agy_prompt_blocked';
const PROMPT_BLOCKED_TEXT = 'منع أحد خطّافات Claude هذه الرسالة، فلم تُرسل.'
  + ' / One of Claude\'s hooks blocked this message; nothing was sent to the model.';
const KILL_GRACE_MS = 5000;
const CANCEL_WAIT_MS = 5000;
const PROBE_TIMEOUT_MS = 15_000;

let capacityOverride = null;
export const agyAcpPool = createAcpProcessPool({
  provider: 'antigravity',
  capacity: () => (capacityOverride ? capacityOverride() : computeAcpCapacity()),
});

/** Test seam: pin the pool capacity (null restores the memory-derived cap). */
export function _setAgyAcpCapacityForTests(fn) {
  capacityOverride = fn;
}

/** NASSAJ_AGY_ACP, re-read on every turn (QA 5). */
export function isAgyAcpEnabled(env = process.env) {
  return ['1', 'true', 'on', 'yes'].includes(String(env.NASSAJ_AGY_ACP ?? '').trim().toLowerCase());
}

/**
 * Pool key: one process per member per conversation (brain UUID). A missing
 * member is refused (ADR-152 A1): there is no operator process to share.
 */
export function agyAcpPoolKey(userId, brainUUID) {
  return `${assertModelRunActor(userId)}:${brainUUID}`;
}

/** QA 5: a `-p` run on a conversation first kills its pooled ACP process. */
export function killPooledAgyForConversation(userId, brainUUID) {
  if (!brainUUID || !isMemberActor(userId)) return false;
  return agyAcpPool.killKey(agyAcpPoolKey(userId, brainUUID), 'print_mode_run');
}

/** Grant revocation / member removal: kill the member's processes now. */
export function killPooledAgyForMember(userId, options = {}) {
  return agyAcpPool.killMember(userId, options);
}

/** ADR-233: kills every pooled process whose { userId, cwd } fails `shouldKill`'s check. */
export function killPooledAgyWhere(shouldKill, options = {}) {
  return agyAcpPool.killWhere(shouldKill, options);
}

/** Server shutdown. */
export function shutdownAgyAcp() {
  agyAcpPool.shutdown();
}

/** realpath + inode + mtime of the binary (QA 2): a replaced binary is a new identity. */
export function agyBinaryIdentity(binaryPath, deps = fs) {
  try {
    const real = deps.realpathSync(binaryPath);
    const stat = deps.statSync(real);
    return `${real}:${stat.ino}:${stat.mtimeMs}`;
  } catch {
    return `unresolved:${binaryPath}`;
  }
}

/**
 * QA 3: what a pooled process was started with. Credential identity is the
 * principal/grant ids only — never a token or a token hash. Never logged.
 */
export function fingerprintAgyLaunch({ env, principal, binaryId, launch }) {
  return createHash('sha256').update(JSON.stringify({
    home: env?.HOME ?? null,
    principalId: principal?.principalId ?? null,
    grantedBy: principal?.grantedBy ?? null,
    binaryId,
    cmd: launch.cmd,
    args: launch.args,
  })).digest('hex');
}

/** The auth method whose credential exists in the member HOME, else null (never a browser login). */
export function resolveAgyAuthMethod(env, exists = fs.existsSync) {
  const home = env?.HOME;
  if (home && exists(path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'))) return 'oauth-personal';
  if (typeof env?.GEMINI_API_KEY === 'string' && env.GEMINI_API_KEY.trim()) return 'gemini-api-key';
  return null;
}

/**
 * Questions from agy (`interaction_*` tool calls) are not permissions. The
 * `-p` path cannot answer them either (stdin is closed); here they are
 * cancelled and logged. See ADR-232 for the unverified behavioural difference.
 */
export const agyPermissionPolicy = createAutoAllowPermissionPolicy({
  isQuestion: (toolCall) => String(toolCall?.toolCallId ?? '').startsWith('interaction_'),
  onQuestion: (params) => {
    console.warn(JSON.stringify({ event: 'agy_acp_question_cancelled', sessionId: params?.sessionId ?? null }));
    return { outcome: { outcome: 'cancelled' } };
  },
});

const capabilityCache = new Map();

/** Clears the capability cache (tests). */
export function _resetAgyAcpCapability() {
  capabilityCache.clear();
}

/** Runs one short probe child for `member`; resolves { code, output } (child for initialize). `stderr` is read on request. */
function runProbeChild(launch, { member, env, cwd, stdin = 'ignore', stderr = 'ignore' }) {
  assertModelRunActor(member);
  const release = beginHarnessLaunch('antigravity');
  const child = spawn(launch.cmd, launch.args, { cwd, env, stdio: [stdin, 'pipe', stderr] });
  const timer = setTimeout(() => child.kill('SIGKILL'), PROBE_TIMEOUT_MS);
  timer.unref?.();
  const done = new Promise((resolve) => {
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream?.on('data', (b) => { if (output.length < 65536) output += b; });
    child.on('error', () => resolve({ code: null, output }));
    child.on('close', (code) => resolve({ code, output }));
  }).finally(() => { clearTimeout(timer); release(); });
  return { child, done };
}

/** `agy acp --help` succeeds AND initialize answers protocol 1. Definitive answers are cached. */
async function probeCapability({ member, helpLaunch, launch, env, cwd }) {
  // agy 1.6.1 prints its help on stderr.
  const help = await runProbeChild(helpLaunch, { member, env, cwd, stderr: 'pipe' }).done;
  if (help.code === null) return { ok: false, cache: false };
  if (help.code !== 0 || !/Agent Client Protocol/i.test(help.output)) return { ok: false, cache: true };
  const probe = runProbeChild(launch, { member, env, cwd, stdin: 'pipe' });
  probe.child.stdin.on('error', () => {});
  const client = createAcpSessionClient({ input: probe.child.stdout, output: probe.child.stdin });
  // A probe child that dies must end the probe now, not at the initialize timeout.
  probe.done.then(() => client.dispose());
  try {
    await client.initialize();
    return { ok: true, cache: true };
  } catch (error) {
    return { ok: false, cache: error?.code === 'acp_protocol_unsupported' };
  } finally {
    client.dispose();
    probe.child.kill('SIGKILL');
    await probe.done;
  }
}

/** Cached per binary identity; a failed probe sends the turn to `-p`. */
function isAgyAcpCapable(binaryId, spec) {
  if (!capabilityCache.has(binaryId)) {
    const pending = probeCapability(spec).then((verdict) => {
      if (!verdict.cache) capabilityCache.delete(binaryId);
      return verdict.ok;
    }, () => {
      capabilityCache.delete(binaryId);
      return false;
    });
    capabilityCache.set(binaryId, pending);
  }
  return capabilityCache.get(binaryId);
}

/**
 * Phase A. Recomputed on EVERY turn (QA 3): env, credential identity, binary
 * identity and the caged launch feed the fingerprint the pool compares.
 * Throws when the member's env is refused (no spawn happens).
 * `openPolicy` (ADR-275 S7) returns the run's policy, or null when Claude would stop nothing. A
 * plan with a `policy` is one process for one turn; whoever drops the plan disposes the policy.
 * @returns {Promise<{fallback: string}|{key: string, env: object, launch: object, fingerprint: string, cwd: string, policy: object|null}>}
 */
export async function prepareAgyAcpLaunch({ userId, cwd, brainUUID, relay = null, credential = null, openPolicy = async () => null }) {
  // ADR-152 A1 (T-2083): a model run names a real member, as the `-p` path does.
  const member = assertModelRunActor(userId);
  // ADR-273 PIN: one handle feeds the env and the launch fingerprint.
  const handle = credential ?? turnCredentialHandle(null, member, 'agy', null);
  // T-2175: plus the same servable image dir a Claude spawn gets (B-1930).
  // T-2179: plus the pinned design skill folder.
  const env = withDesignSkill(withAssistantImageDir(resolveProviderEnv(member, 'agy', process.env, 'chat', { credential: handle }), cwd));
  const cmd = resolveHarnessBinary('antigravity');
  const binaryId = agyBinaryIdentity(cmd);
  const policy = await openPolicy({ userId: member, cwd, env, command: cmd, binaryId, conversationId: brainUUID ?? null });
  try {
    return await planAgyAcpLaunch({ member, cwd, brainUUID, env, cmd, binaryId, policy, handle, relay });
  } catch (error) {
    policy?.dispose();
    throw error;
  }
}

/** The launch itself. A guarded one needs no capability probe: the policy's own check ran this binary over ACP. */
async function planAgyAcpLaunch({ member, cwd, brainUUID, env, cmd, binaryId, policy, handle, relay }) {
  const folders = ['--add-dir', cwd, ...(relay ? ['--add-dir', relay.dir] : [])];
  const args = policy ? [...AGY_GUARDED_ACP_ARGS, ...folders, ...policy.args] : [...AGY_ACP_ARGS, ...folders];
  const launch = resolveCagedLaunch({ userId: member, provider: 'agy', cmd, args, cwd });
  const helpLaunch = resolveCagedLaunch({ userId: member, provider: 'agy', cmd, args: ['acp', '--help'], cwd });
  if (!policy && !(await isAgyAcpCapable(binaryId, { member, helpLaunch, launch, env, cwd }))) return { fallback: 'capability' };
  const fingerprint = fingerprintAgyLaunch({ env, principal: handle, binaryId, launch });
  const key = agyAcpPoolKey(member, brainUUID ?? `new:${randomUUID()}`);
  return { key, env: { ...env, ...policy?.env }, launch, fingerprint, cwd, member, credentialId: handle.credentialId, unit: handle.unit, relay, policy };
}

/** Keeps the last `Error:` line of agy's stderr for the failure reason (B-394). */
function watchStderr(child, state) {
  const decoder = new StringDecoder('utf8');
  child.stderr?.on('data', (chunk) => {
    const msg = decoder.write(chunk);
    if (!msg || msg.includes('DeprecationWarning') || msg.includes('[DEP')) return;
    console.error('[agy acp stderr]', msg.trim());
    const line = msg.split('\n').map((l) => l.trim()).filter((l) => /^error:/i.test(l)).pop();
    if (line) state.lastStderrError = line;
  });
}

/** Spawns one `agy acp` child and wraps it as a pool handle. */
function spawnAgyAcpChild(plan, state) {
  // ADR-280: one relay credential per process; each turn attaches to it (agy-cli.js).
  state.relay = plan.relay ? openRelayProcess() : null;
  const env = state.relay ? { ...plan.env, ...agyRelayEnv(plan.relay, state.relay) } : plan.env;
  const child = spawn(plan.launch.cmd, plan.launch.args, { cwd: plan.cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdin?.on('error', () => {});
  const exits = [];
  let exited = false;
  const onGone = () => {
    if (exited) return;
    exited = true;
    state.relay?.close();
    state.client?.dispose(Object.assign(new Error('agy ACP process exited'), { code: 'acp_process_exited' }));
    exits.forEach((cb) => cb());
  };
  child.on('exit', onGone);
  child.on('error', (err) => { state.spawnError = err; onGone(); });
  watchStderr(child, state);
  state.client = createAcpSessionClient({
    input: child.stdout,
    output: child.stdin,
    permissionPolicy: plan.policy ? plan.policy.answer : agyPermissionPolicy,
    onFatal: (error) => { state.fatal = error; handle.kill('SIGTERM'); },
  });
  const handle = {
    pid: child.pid ?? null,
    child,
    kill(signal = 'SIGTERM') {
      if (exited) return;
      state.relay?.close();
      try { child.kill(signal); } catch { /* already gone */ }
      const timer = setTimeout(() => { if (!exited) child.kill('SIGKILL'); }, KILL_GRACE_MS);
      timer.unref?.();
    },
    onExit: (cb) => exits.push(cb),
  };
  state.policy = plan.policy;
  if (plan.policy) handle.onExit(plan.policy.dispose);
  return handle;
}

/**
 * ADR-152 A1 §3.5: a pooled process outlives its turn on the credential it was
 * spawned on, so it is a warm credential process. A revoked or declined grant,
 * or a disabled grant owner, terminates it through warm-credential-processes.
 * Registered under its handle's unit ('gemini', the unit the admission gate sweeps)
 * and credential id (ADR-273 H4), and unregistered when the process exits.
 */
function registerWarmAgyProcess(entry, plan) {
  const unregister = registerWarmCredentialProcess({
    userId: plan.member,
    unit: plan.unit,
    credentialId: plan.credentialId,
    terminate: (reason) => agyAcpPool.kill(entry, reason),
  });
  entry.handle.onExit(unregister);
}

/**
 * Phase B (synchronous: no await between the caller's fence check and the
 * spawn). Reserves the launch for this turn, then takes the pooled process.
 * @returns {{status:'full'|'busy'}|{status:'ready', entry:any, releaseLaunch:() => void}}
 */
export function admitAgyAcpTurn(plan, namedModel = false) {
  const releaseLaunch = beginHarnessLaunch('antigravity');
  let acquired;
  try {
    const state = {};
    acquired = agyAcpPool.acquire({
      // ACP has no reset-to-default RPC. Never reuse a named model for an auto turn.
      key: plan.key, userId: plan.member, fingerprint: namedModel ? plan.fingerprint + ':named' : plan.fingerprint, cwd: plan.cwd,
      spawn: () => spawnAgyAcpChild(plan, state),
    });
    if (acquired.status === 'spawned') {
      acquired.entry.state.live = state;
      registerWarmAgyProcess(acquired.entry, plan);
    }
  } catch (error) {
    releaseLaunch();
    throw error;
  }
  if (acquired.status !== 'spawned' && acquired.status !== 'reused') {
    releaseLaunch();
    return { status: acquired.status };
  }
  const live = acquired.entry.state.live;
  live.lastStderrError = null;
  live.fatal = null;
  return { status: 'ready', entry: acquired.entry, releaseLaunch };
}

/** Opens (or reuses) the conversation inside this process; returns the brain UUID. */
async function ensureAgySession(entry, turn) {
  const live = entry.state.live;
  const client = live.client;
  const authMethod = () => resolveAgyAuthMethod(turn.env);
  if (!live.initialized) {
    await client.initialize();
    live.initialized = true;
  }
  if (turn.brainUUID && live.sessionId === turn.brainUUID) return { brainUUID: turn.brainUUID, isNew: false };
  if (turn.brainUUID) {
    await client.withAuth(() => client.openExistingSession({ sessionId: turn.brainUUID, cwd: turn.cwd }), authMethod);
    live.sessionId = turn.brainUUID;
    return { brainUUID: turn.brainUUID, isNew: false };
  }
  const created = await client.withAuth(() => client.newSession({ cwd: turn.cwd }), authMethod);
  if (typeof created?.sessionId !== 'string' || !created.sessionId) throw new Error('agy ACP session/new returned no sessionId');
  live.sessionId = created.sessionId;
  agyAcpPool.rekey(entry, agyAcpPoolKey(turn.userId, created.sessionId));
  return { brainUUID: created.sessionId, isNew: true };
}

/** Best effort: agy keeps its brain model when this fails (like an unknown `--model`). */
async function applyAgyModel(client, brainUUID, turn) {
  if (!turn.modelLabel) return;
  try {
    await client.setModel(brainUUID, turn.modelValue || turn.modelLabel);
  } catch {
    if (!turn.isRevoked()) turn.onModelRefused?.(brainUUID);
    console.warn(JSON.stringify({ event: 'agy_acp_set_model_failed' }));
  }
}

/** User-facing failure text for a failed turn (stderr wins, as in B-394). */
function agyAcpFailureReason(live, error, killReason) {
  if (live.lastStderrError) return live.lastStderrError;
  if (killReason) return `agy run was stopped (${killReason}).`;
  if (live.fatal) return 'agy ACP output exceeded the line limit; the process was stopped.';
  if (isAcpAuthRequired(error)) return 'agy authentication required for this account. Sign in to Antigravity and try again.';
  if (error?.code === 'acp_process_exited' || live.spawnError) return 'agy ACP process exited unexpectedly.';
  return String(error?.message || error || 'agy ACP turn failed');
}

/** ADR-275 S7: a tool ran without a decision, so the checks do not work here: stop agy at once. */
function stopBreachedAgy(entry, { toolCallId }) {
  const live = entry.state.live;
  if (live.breached) return;
  live.breached = true;
  console.error('[policy] agy ran a call without a decision; stopping it', { userId: entry.userId, toolCallId });
  live.policy.end();
  entry.handle.kill('SIGKILL');
}

/** The end of a turn that `stopBreachedAgy` stopped. */
const breachOutcome = (brainUUID, stopReason) => ({
  code: 1, brainUUID, stopReason, failureCode: AGY_POLICY_CODES.breach, failureReason: agyPolicyText(AGY_POLICY_CODES.breach),
});

/** Streams one prompt; text goes to `turn.onText` until the run fence is revoked. */
async function promptAgy(entry, brainUUID, turn) {
  const live = entry.state.live;
  let cancelSent = false;
  const onEvent = (event) => {
    if (event.type === 'tool' && live.policy?.observe(event) === false) {
      stopBreachedAgy(entry, event);
      return;
    }
    if (turn.isRevoked()) {
      if (!cancelSent) { cancelSent = true; live.policy?.end(); live.client.cancel(brainUUID); }
      return;
    }
    if (event.type === 'text' && event.text) turn.onText(event.text);
    else if (event.type !== 'text') console.debug?.(JSON.stringify({ event: 'agy_acp_update', type: event.type }));
  };
  return live.client.prompt({ sessionId: brainUUID, text: turn.text, onEvent });
}

/** ADR-275 S13: the member's SessionStart and UserPromptSubmit hooks, on his own words, before anything is sent. */
const openAgyTurn = (live, brainUUID, turn) => live.policy?.open({
  conversationId: brainUUID, prompt: turn.prompt ?? turn.text, cancel: () => live.client.cancel(brainUUID),
});

/**
 * Phase C. `turn`: { userId, env, cwd, brainUUID, text, prompt (the member's own words), modelValue, modelLabel,
 * isRevoked(), onText(text), onSessionReady({brainUUID,isNew}) }.
 * Never throws: every failure becomes `{ code: 1, failureReason }`.
 * @returns {Promise<{code: number, brainUUID: string|null, stopReason: string|null, failureReason: string|null, failureCode?: string}>}
 */
export async function driveAgyAcpTurn(entry, turn) {
  const { live } = entry.state;
  const outcome = await runAcpTurn(entry, turn);
  live.policy?.finish(turn.isRevoked() || outcome.failureCode === AGY_PROMPT_BLOCKED ? null : outcome.failureReason);
  return outcome;
}

async function runAcpTurn(entry, turn) {
  const live = entry.state.live;
  live.turnId = (live.turnId ?? 0) + 1;
  live.turnSettled = false;
  let brainUUID = turn.brainUUID ?? null;
  try {
    const session = await ensureAgySession(entry, turn);
    brainUUID = session.brainUUID;
    turn.onSessionReady(session);
    await applyAgyModel(live.client, brainUUID, turn);
    if (turn.isRevoked()) return { code: 1, brainUUID, stopReason: null, failureReason: null };
    const gate = await openAgyTurn(live, brainUUID, turn);
    if (turn.isRevoked()) return { code: 1, brainUUID, stopReason: null, failureReason: null };
    if (gate?.blocked) return { code: 1, brainUUID, stopReason: null, failureCode: AGY_PROMPT_BLOCKED, failureReason: gate.reason || PROMPT_BLOCKED_TEXT };
    const conflict = turn.projectRefusal?.(brainUUID);
    if (conflict) return { code: 1, brainUUID, stopReason: null, failureCode: conflict.code, failureReason: conflict.message };
    const stopReason = await promptAgy(entry, brainUUID, turn);
    // agy can end the turn before the kill arrives: a breach is still a breach.
    if (live.breached) return breachOutcome(brainUUID, stopReason);
    const finished = stopReason === 'end_turn' || (stopReason === 'cancelled' && !turn.isRevoked() && live.policy?.endedByHook() === true);
    const code = finished && !live.fatal ? 0 : 1;
    return { code, brainUUID, stopReason, failureReason: code === 0 || stopReason === 'cancelled' ? null : `agy stopped: ${stopReason}` };
  } catch (error) {
    if (live.breached) return breachOutcome(brainUUID, null);
    return { code: 1, brainUUID, stopReason: null, failureReason: agyAcpFailureReason(live, error, entry.killReason) };
  } finally {
    live.turnSettled = true;
    // A guarded process ends with its turn: agy wakes up by itself when a daemon command finishes.
    live.policy?.end();
    agyAcpPool.release(entry, { keep: !live.policy && !live.fatal && !live.client.closed });
  }
}

/**
 * Abort: session/cancel, wait ≤5 s for the turn to settle (stopReason
 * cancelled), then SIGTERM → SIGKILL. Returns synchronously. The kill is bound
 * to the turn that was aborted: if it settled and the same process started
 * another turn within the wait, the stale timer leaves that turn alone.
 */
export function abortAgyAcpTurn(entry) {
  const live = entry?.state?.live;
  if (!live?.client) return false;
  const abortedTurnId = live.turnId;
  live.policy?.end();
  if (live.sessionId) live.client.cancel(live.sessionId);
  const timer = setTimeout(() => {
    if (live.turnId === abortedTurnId && !live.turnSettled) agyAcpPool.kill(entry, 'abort_timeout');
  }, CANCEL_WAIT_MS);
  timer.unref?.();
  return true;
}
