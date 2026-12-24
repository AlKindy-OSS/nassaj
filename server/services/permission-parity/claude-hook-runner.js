/**
 * claude-hook-runner — runs Claude's command hooks for a non-Claude harness exactly as
 * Claude Code does (T-2089 S3, ADR-225). Provider-neutral.
 *
 * Claude semantics mirrored:
 *  - matcher: empty, `*` or absent matches every tool; otherwise an anchored regex;
 *  - the hook gets Claude's JSON payload on stdin and runs through /bin/sh with the
 *    member's Claude env (same HOME as his Claude launch), CLAUDE_PROJECT_DIR, and
 *    CLAUDE_PLUGIN_ROOT for plugin hooks; host secrets are stripped last;
 *  - `timeout` is in seconds (default 600; 30 for UserPromptSubmit, 1.5 for SessionEnd); matching hooks of one event run in parallel;
 *  - exit 2 blocks with stderr as the reason; any other failure (non-zero exit, crash,
 *    timeout) is a non-blocking error reported as a notice;
 *  - a hook defined more than once runs once per event, with its last definition's timeout;
 *  - exit 0 JSON: `continue:false` (it ends the turn: before a tool, after that tool; nothing for a
 *    failed tool; the caller does the ending), `decision:"block"`, hookSpecificOutput
 *    permissionDecision / decision.behavior / additionalContext; for UserPromptSubmit plain
 *    stdout is context.
 * T-1801 M3 (ADR-236 R5): on this path redaction is in-server, so the PostToolUse hook tagged
 * `# nassaj-service-gate:secret-redact` (Claude's own redaction hook) does not run, and a
 * third-party `updatedToolOutput` is ignored with a notice (it would be an injection channel).
 * T-1801 M6: the tagged PreToolUse write guard is skipped too; the parity engine applies the same
 * rule in-server (model-write-guard.js).
 * Nassaj-stricter rules: a hook that rewrites input (updatedInput) is refused; a hook whose
 * output exceeds the cap blocks; a timeout (or the output cap) kills the hook's process group; hooks never
 * run in tmpfs (cwd refused, TMPDIR moved to /var/tmp); concurrency caps apply per run, per member and per
 * server; `abort()` (the turn was stopped) kills the running hooks' process groups and starts no more.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { sanitizeHostSecretEnv } from '../isolation/sanitize-vendor-agent-env.js';
import { enabledPluginInstalls, pluginHookValues } from './claude-hooks.js';

export const HOOK_CODES = Object.freeze({
  typeUnsupported: 'parity_hook_type_unsupported',
  sourceUnreadable: 'parity_hook_source_unreadable',
  malformed: 'parity_hook_malformed',
  tmpfs: 'parity_hook_tmpfs',
});
const DEFAULT_TIMEOUT_S = 600;
/** Claude's own limits where they differ (measured on 2.1.355). */
const EVENT_TIMEOUT_S = Object.freeze({ UserPromptSubmit: 30, SessionEnd: 1.5 });
const MANAGED_LABEL = 'managed policy settings';
const STDOUT_CAP = 1024 * 1024;
const SAFE_TMPDIR = '/var/tmp';
/** Claude's redaction hook (ADR-236 M4) and write guard (M6); skipped where both run in-server (R5). */
export const SECRET_REDACT_HOOK_TAG = '# nassaj-service-gate:secret-redact';
const SECRET_REDACT_EVENTS = new Set(['PostToolUse', 'PreToolUse']);

/** Events whose input carries no permission_mode. */
const NO_PERMISSION_MODE = new Set(['SessionStart', 'SessionEnd', 'StopFailure']);

/** A launch-time refusal of the hook runner. */
export class HookRefusal extends Error {
  /** @param {string} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.name = 'HookRefusal';
    this.code = code;
  }
}

/** Claude's matcher test. */
export function matcherMatches(matcher, name) {
  if (matcher === undefined || matcher === null || matcher === '' || matcher === '*') return true;
  try {
    return new RegExp(`^(?:${matcher})$`).test(name);
  } catch {
    return matcher === name;
  }
}

/** Adds one hooks value (`{ Event: [{ matcher, hooks: [...] }] }`) to `into`. */
function addHooks(into, value, pluginRoot) {
  if (value === undefined || value === null) return;
  if (typeof value !== 'object' || Array.isArray(value)) throw new HookRefusal(HOOK_CODES.malformed, 'A hooks value is malformed.');
  for (const [event, groups] of Object.entries(value)) {
    if (groups === undefined || groups === null) continue;
    if (!Array.isArray(groups)) throw new HookRefusal(HOOK_CODES.malformed, `Hooks for ${event} are malformed.`);
    for (const group of groups) {
      for (const hook of Array.isArray(group?.hooks) ? group.hooks : [null]) {
        if (hook?.type !== 'command' || typeof hook.command !== 'string') {
          throw new HookRefusal(HOOK_CODES.typeUnsupported, `A ${event} hook of type "${hook?.type}" cannot run outside Claude.`);
        }
        const timeout = Number.isFinite(hook.timeout) && hook.timeout > 0 ? hook.timeout : EVENT_TIMEOUT_S[event] ?? DEFAULT_TIMEOUT_S;
        (into[event] ??= []).push({ matcher: group.matcher, command: hook.command, timeout, pluginRoot });
      }
    }
  }
}

/**
 * Every command hook Claude loads for these sources: settings, then enabled plugins.
 * @param {Array<{ status: string, settings: object|null }>} sources readClaudeSpawnSettings()
 * @param {NodeJS.ProcessEnv} env Claude's env for the member (plugin registry location)
 * @returns {Record<string, Array<{ matcher?: string, command: string, timeout: number, pluginRoot: string|null }>>}
 */
export function collectClaudeHooks(sources, env) {
  const loaded = sources.filter((source) => source.status === 'ok');
  const hooks = {};
  // allowManagedHooksOnly (managed policy): only managed hooks run, no user/project/plugin hook.
  const managedOnly = loaded.some((s) => s.label === MANAGED_LABEL && s.settings?.allowManagedHooksOnly === true);
  for (const { label, settings } of loaded) {
    if (!managedOnly || label === MANAGED_LABEL) addHooks(hooks, settings?.hooks, null);
  }
  if (managedOnly) return hooks;
  let installs;
  try {
    installs = enabledPluginInstalls(loaded, env).map((install) => ({ ...install, values: pluginHookValues(install.installPath, install.entryHooks) }));
  } catch (error) {
    throw new HookRefusal(HOOK_CODES.sourceUnreadable, `An enabled Claude plugin cannot be read: ${error?.message ?? error}.`);
  }
  for (const { installPath, values } of installs) for (const value of values) addHooks(hooks, value, installPath);
  return hooks;
}

/** Mount points of tmpfs filesystems (read once). */
let tmpfsMounts = null;
function isTmpfsPath(file) {
  if (tmpfsMounts === null) {
    try {
      tmpfsMounts = fs.readFileSync('/proc/mounts', 'utf8').split('\n').map((line) => line.split(' '))
        .filter((fields) => fields[2] === 'tmpfs' || fields[2] === 'ramfs').map((fields) => fields[1]);
    } catch { tmpfsMounts = ['/tmp', '/dev/shm']; }
  }
  const resolved = path.resolve(file);
  return tmpfsMounts.some((mount) => mount !== '/' && (resolved === mount || resolved.startsWith(`${mount}/`)));
}

/** A FIFO limiter of `max` concurrent tasks. */
function limiter(max) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= max || queue.length === 0) return;
    active += 1;
    const { task, resolve } = queue.shift();
    task().then(resolve, resolve).finally(() => { active -= 1; next(); });
  };
  return (task) => new Promise((resolve) => { queue.push({ task, resolve }); next(); });
}
const globalSlot = limiter(16);
/** Of the server's slots, how many one member may hold: his slow hooks never stop another member's tools. */
const MEMBER_SLOTS = 8;
const memberSlots = new Map();
/** @param {unknown} owner the member; without one the run stands alone */
function memberSlot(owner) {
  if (owner === undefined || owner === null) return limiter(MEMBER_SLOTS);
  const key = String(owner);
  if (!memberSlots.has(key)) memberSlots.set(key, limiter(MEMBER_SLOTS));
  return memberSlots.get(key);
}
/** What still runs after `abort()`. */
const AFTER_ABORT = new Set(['StopFailure', 'SessionEnd']);
const ABORTED = Object.freeze({ kind: 'aborted' });
const STOPPED_BY_HOOK = 'A hook stopped the turn.';
const ABORTED_REASON = 'Nassaj: the turn was stopped.';

/** Runs one hook command; resolves to its raw outcome (never rejects). */
function runCommand(hook, payload, { env, cwd, stdoutCap, signal }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn('/bin/sh', ['-c', hook.command], { cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ error: String(error?.message ?? error) });
      return;
    }
    const outcome = { stdout: '', stderr: '', oversize: false, timedOut: false };
    const killGroup = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ } };
    signal?.addEventListener('abort', killGroup, { once: true });
    const timer = setTimeout(() => { outcome.timedOut = true; killGroup(); }, hook.timeout * 1000);
    child.stdout.on('data', (chunk) => {
      outcome.stdout += chunk;
      if (outcome.stdout.length > stdoutCap) { outcome.oversize = true; killGroup(); }
    });
    child.stderr.on('data', (chunk) => { if (outcome.stderr.length < stdoutCap) outcome.stderr += chunk; });
    child.stdin.on('error', () => {});
    child.on('error', (error) => { outcome.error = String(error?.message ?? error); });
    child.on('close', (code, killedBy) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', killGroup);
      resolve({ ...outcome, code, signal: killedBy }); // like Claude, a normal close leaves the hook's own children alone
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

/** Classifies a raw outcome: block | ok | error. */
function classify(raw, hook) {
  const label = path.basename(hook.command.split(/\s+/).find((w) => /hooks?\//.test(w)) ?? hook.command.slice(0, 60));
  if (raw.oversize) return { kind: 'block', reason: `Hook ${label} output exceeded ${STDOUT_CAP} bytes; refused.` };
  if (raw.timedOut) return { kind: 'error', notice: `Hook ${label} timed out after ${hook.timeout}s.` };
  if (raw.error || raw.signal || (raw.code !== 0 && raw.code !== 2)) {
    return { kind: 'error', notice: (raw.stderr || raw.error || `Hook ${label} failed (${raw.signal ?? raw.code}).`).trim() };
  }
  if (raw.code === 2) return { kind: 'block', reason: raw.stderr.trim() };
  const text = raw.stdout.trim();
  let json = null;
  if (text.startsWith('{')) { try { json = JSON.parse(text); } catch { json = null; } }
  return { kind: 'ok', json: json && typeof json === 'object' ? json : null, stdout: json ? '' : text };
}

const RANK = { allow: 1, ask: 2, deny: 3 };
/** Keeps the strongest decision (deny > ask > allow); the first reason at that rank wins. */
function stronger(current, decision, reason) {
  if (!decision || (current.decision && RANK[current.decision] >= RANK[decision])) return current;
  return { decision, reason: reason ?? '' };
}

/** PreToolUse: the combined decision of every outcome; `stopTurn` (`continue: false`) is no decision: the turn ends after the tool. */
function combinePreToolUse(outcomes) {
  let stopTurn = null;
  let best = { decision: null, reason: '' };
  const additionalContext = [];
  const notices = [];
  for (const out of outcomes) {
    if (out.kind === 'error') { notices.push(out.notice); continue; }
    if (out.kind === 'aborted') { best = stronger(best, 'deny', ABORTED_REASON); continue; }
    if (out.kind === 'block') { best = stronger(best, 'deny', out.reason); continue; }
    const json = out.json ?? {};
    const specific = json.hookSpecificOutput ?? {};
    if (typeof specific.additionalContext === 'string') additionalContext.push(specific.additionalContext);
    if (json.continue === false) stopTurn ??= json.stopReason || STOPPED_BY_HOOK;
    if (specific.updatedInput !== undefined) {
      best = stronger(best, 'deny', 'A hook rewrote the tool input (updatedInput); Nassaj refuses rewritten calls.');
    }
    if (['allow', 'ask', 'deny'].includes(specific.permissionDecision)) {
      best = stronger(best, specific.permissionDecision, specific.permissionDecisionReason);
    } else if (json.decision === 'block') best = stronger(best, 'deny', json.reason);
    else if (json.decision === 'approve') best = stronger(best, 'allow', json.reason);
  }
  return { decision: best.decision, ...(best.decision ? { reason: best.reason } : {}), additionalContext, notices, ...(stopTurn === null ? {} : { stopTurn }) };
}

/** UserPromptSubmit / PostToolUse / PostToolBatch: block flag, reason, context. */
function combineBlocking(outcomes, { plainStdoutIsContext, stops = true }) {
  let reason = null;
  const additionalContext = [];
  const notices = [];
  let ignoredUpdatedToolOutput = false;
  let stopTurn = null;
  for (const out of outcomes) {
    if (out.kind === 'error') { notices.push(out.notice); continue; }
    if (out.kind === 'block') { reason ??= out.reason; continue; }
    const json = out.json ?? {};
    if (json.hookSpecificOutput?.updatedToolOutput !== undefined) {
      ignoredUpdatedToolOutput = true;
      notices.push('A hook returned updatedToolOutput; Nassaj ignores it on this harness (ADR-236 R5).');
    }
    const context = json.hookSpecificOutput?.additionalContext;
    if (typeof context === 'string') additionalContext.push(context);
    else if (plainStdoutIsContext && out.stdout) additionalContext.push(out.stdout);
    if (json.decision === 'block') reason ??= json.reason ?? 'Blocked by a hook.';
    if (stops && json.continue === false) {
      stopTurn ??= json.stopReason ?? STOPPED_BY_HOOK;
      reason ??= stopTurn;
    }
  }
  return { blocked: reason !== null, reason, additionalContext, notices, ...(stopTurn === null ? {} : { stopTurn }), ...(ignoredUpdatedToolOutput ? { ignoredUpdatedToolOutput } : {}) };
}

/** SessionStart: it blocks nothing; plain stdout and additionalContext reach the model under Claude's labels. */
function combineSessionStart(outcomes, source) {
  const additionalContext = outcomes.flatMap((out) => {
    const context = out.json?.hookSpecificOutput?.additionalContext;
    if (typeof context === 'string') return [`SessionStart hook additional context: ${context}`];
    return out.stdout ? [`SessionStart:${source} hook success: ${out.stdout}`] : [];
  });
  return { additionalContext, notices: failures(outcomes) };
}

/** What a failed hook, or one that cannot block here, said. */
const failures = (outcomes) => outcomes.flatMap((out) => (out.kind === 'error' ? [out.notice] : out.kind === 'block' ? [out.reason] : []));

/** Stop: reasons and context send the model on; `continue: false` ends the turn over both. */
function combineStop(outcomes) {
  const answers = outcomes.map((out) => out.json ?? {});
  const halt = answers.find((json) => json.continue === false);
  const reasons = outcomes.flatMap((out) => {
    if (out.kind === 'block') return [out.reason || 'Blocked by hook'];
    return out.json?.decision === 'block' ? [out.json.reason || 'Blocked by hook'] : [];
  });
  return {
    stopped: Boolean(halt), stopReason: halt?.stopReason ?? null, reasons,
    additionalContext: answers.map((json) => json.hookSpecificOutput?.additionalContext).filter((text) => typeof text === 'string'),
    messages: answers.map((json) => json.systemMessage).filter((text) => typeof text === 'string'),
    notices: outcomes.filter((out) => out.kind === 'error').map((out) => out.notice),
  };
}

/** PermissionRequest: allow / deny behavior (deny wins). */
function combinePermissionRequest(outcomes) {
  let best = { decision: null, reason: '' };
  const notices = [];
  for (const out of outcomes) {
    if (out.kind === 'error') { notices.push(out.notice); continue; }
    if (out.kind === 'aborted') { best = stronger(best, 'deny', ABORTED_REASON); continue; }
    if (out.kind === 'block') { best = stronger(best, 'deny', out.reason); continue; }
    const behavior = out.json?.hookSpecificOutput?.decision;
    if (behavior?.behavior === 'allow' || behavior?.behavior === 'deny') {
      best = stronger(best, behavior.behavior, behavior.message);
    }
  }
  return { decision: best.decision, ...(best.decision ? { reason: best.reason } : {}), notices };
}

/** The env one hook runs with. */
function hookEnv(base, cwd, pluginRoot) {
  const env = { ...base, CLAUDE_PROJECT_DIR: cwd };
  if (pluginRoot) env.CLAUDE_PLUGIN_ROOT = pluginRoot;
  else delete env.CLAUDE_PLUGIN_ROOT;
  if (!env.TMPDIR || isTmpfsPath(env.TMPDIR)) env.TMPDIR = SAFE_TMPDIR;
  return sanitizeHostSecretEnv(env);
}

/**
 * @param {{ hooks: ReturnType<typeof collectClaudeHooks>, env: NodeJS.ProcessEnv, cwd: string, sessionId: string,
 *   transcriptPath: string, permissionMode: string, owner?: unknown, maxConcurrent?: number, stdoutCap?: number }} input
 *   `owner` is the member whose slots these hooks take
 */
export function createClaudeHookRunner({ hooks, env, cwd, sessionId, transcriptPath, permissionMode, owner,
  maxConcurrent = 4, stdoutCap = STDOUT_CAP }) {
  if (isTmpfsPath(cwd)) throw new HookRefusal(HOOK_CODES.tmpfs, 'Claude hooks never run in a tmpfs directory.');
  const slot = limiter(Math.max(1, maxConcurrent));
  const ownerSlot = memberSlot(owner);
  const stop = new AbortController();
  const whenAborted = new Promise((resolve) => { stop.signal.addEventListener('abort', () => resolve(ABORTED), { once: true }); });
  // A new dsh session gets its id after session/new: setSession moves later hooks onto it.
  const session = { sessionId, transcriptPath };
  /** Hooks the harness runs itself, as `event\0command`. */
  let elsewhere = new Set();
  const base = (event, agent) => ({ session_id: session.sessionId, transcript_path: session.transcriptPath, cwd,
    ...(NO_PERMISSION_MODE.has(event) ? {} : { permission_mode: permissionMode }), hook_event_name: event, ...(agent?.id ? { agent_id: agent.id, agent_type: agent.type ?? 'general-purpose' } : {}) });

  /** Claude runs a hook defined more than once a single time, with its last definition's timeout (measured on 2.1.355). */
  const once = (matching) => [...new Map(matching.map((hook) => [`${hook.pluginRoot ?? ''}\0${hook.command}`, hook])).values()];
  const matchingHooks = (event, name) => once((hooks[event] ?? []).filter((hook) => (name === null || matcherMatches(hook.matcher, name))
    && !(SECRET_REDACT_EVENTS.has(event) && hook.command.includes(SECRET_REDACT_HOOK_TAG))
    && !(event !== 'PreToolUse' && elsewhere.has(`${event}\0${hook.command}`))));

  /** Runs every hook of `event` matching `name` (null: no matcher filter). */
  async function run(event, name, payload) {
    const signal = AFTER_ABORT.has(event) ? null : stop.signal;
    const one = async (hook) => {
      if (signal?.aborted) return ABORTED;
      const raw = await runCommand(hook, payload, { env: hookEnv(env, cwd, hook.pluginRoot), cwd, stdoutCap, signal });
      return signal?.aborted ? ABORTED : classify(raw, hook);
    };
    return Promise.all(matchingHooks(event, name).map((hook) => {
      const done = slot(() => ownerSlot(() => globalSlot(() => one(hook))));
      return signal ? Promise.race([done, whenAborted]) : done; // a queued hook is not waited for
    }));
  }
  const tool = (event, { tool_name, tool_input, tool_use_id, agent, ...rest }) => run(event, tool_name,
    { ...base(event, agent), tool_name, tool_input, tool_use_id, ...rest });

  return {
    /** How many hooks run before a tool (a harness with no enforcement may only start when it is 0). */
    preToolUseCount: (hooks.PreToolUse ?? []).length,
    /** Whether a member hook sees a call of `name` before or after it runs. */
    watchesTool: (name) => ['PreToolUse', 'PostToolUse', 'PostToolUseFailure'].some((event) => matchingHooks(event, name).length > 0)
      || matchingHooks('PostToolBatch', null).length > 0,
    /** Whether the member has any hook for `event`. */
    watches: (event) => matchingHooks(event, null).length > 0,
    /** Leaves `event\0command` hooks to the harness; a PreToolUse decision is always Claude's here. @param {Set<string>} commands */
    skip: (commands) => { elsewhere = commands; },
    /** The turn was stopped: a call still being decided is denied, and nothing but StopFailure and SessionEnd runs. */
    abort: () => stop.abort(),
    /** @param {{ sessionId: string, transcriptPath: string }} next */
    setSession: (next) => { Object.assign(session, next); },
    preToolUse: async (call) => combinePreToolUse(await tool('PreToolUse', call)),
    permissionRequest: async (call) => combinePermissionRequest(await tool('PermissionRequest', call)),
    postToolUse: async (call) => {
      const { blocked, ...rest } = combineBlocking(await tool('PostToolUse', call), { plainStdoutIsContext: false });
      return { block: blocked, ...rest };
    },
    /** A tool that ran and failed: `{ tool_name, tool_input, tool_use_id, error, is_interrupt, agent }`; Claude ignores `continue: false` here. */
    postToolUseFailure: async (call) => {
      const { blocked, ...rest } = combineBlocking(await tool('PostToolUseFailure', call), { plainStdoutIsContext: false, stops: false });
      return { block: blocked, ...rest };
    },
    sessionStart: async ({ source }) => combineSessionStart(await run('SessionStart', source, { ...base('SessionStart'), source }), source),
    stop: async (input) => combineStop(await run('Stop', null, { ...base('Stop'), ...input })),
    /** A finished sub-agent; its type is what a matcher tests. */
    subagentStop: async ({ agent, ...input }) => combineStop(await run('SubagentStop', agent.type ?? 'general-purpose', { ...base('SubagentStop', agent), ...input })),
    stopFailure: async (input) => ({ notices: failures(await run('StopFailure', null, { ...base('StopFailure'), ...input })) }),
    sessionEnd: async ({ reason }) => ({ notices: failures(await run('SessionEnd', reason, { ...base('SessionEnd'), reason })) }),
    postToolBatch: async (batch) => {
      const { blocked, ...rest } = combineBlocking(await run('PostToolBatch', null, { ...base('PostToolBatch'), ...batch }),
        { plainStdoutIsContext: false });
      return { block: blocked, ...rest };
    },
    userPromptSubmit: async ({ prompt }) => {
      const outcomes = await run('UserPromptSubmit', null, { ...base('UserPromptSubmit'), prompt });
      if (outcomes.includes(ABORTED) || stop.signal.aborted) {
        return { blocked: true, aborted: true, reason: ABORTED_REASON, additionalContext: [], notices: [] };
      }
      const { blocked, reason, ...rest } = combineBlocking(outcomes, { plainStdoutIsContext: true });
      return { blocked, ...(blocked ? { reason } : {}), ...rest };
    },
  };
}

