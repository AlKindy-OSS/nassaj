'use strict';
/**
 * Fake `codex app-server` for the B-2038 stage 3 transport tests. TEST ONLY.
 * Ported from feat/codex-steering-adr222 (server/acceptance/__tests__/fake-app-server.cjs,
 * ADR-222 r7.1-6 c) and re-shaped to the codex-cli 0.177.4 frames captured on
 * 2026-12-17 (loopback model, docs: codex-app-server-events.ts header).
 *
 * Run as `node fake-codex-app-server.cjs <argv the transport passes>`; configured by env:
 *   FAKE_CODEX_DIR     directory for trace.jsonl and the `release` file (required)
 *   FAKE_CODEX_SCRIPT  JSON file: { steps: [...] } (the turn), optional
 *   FAKE_RC_STATUS     remoteControl/status/read status (default 'disabled')
 *   FAKE_RC_ERROR      a JSON-RPC error code for the status read instead
 *   FAKE_SESSION_HOOK  key of a trusted hook given on the command line (Claude's rules), hash 'h'
 *   FAKE_TRUST         'all' | 'none' (hooks/list trustStatus of every hook; default 'all')
 *   FAKE_IGNORE_INTERRUPT / FAKE_IGNORE_SIGTERM / FAKE_LINGER  lifecycle knobs ('1')
 *   FAKE_STEER_CRASH   '1': the process dies on turn/steer before it answers (lost connection)
 *   FAKE_STEER_NO_ACK  '1': turn/steer is taken but never answered (lost reply)
 *   FAKE_STEER_REFUSE  '1': turn/steer is refused as 0.177.4 refuses a stale expectedTurnId (nothing taken)
 *   FAKE_ROLLOUTS      '1': keep a rollout under $CODEX_HOME/sessions as Codex does: thread/start creates it,
 *                      thread/resume must find it there, and every turn appends to it (B-2139)
 *   FAKE_HOLD_THREAD_START '1': thread/start and thread/resume are taken but never answered (startup hangs)
 *
 * Steps: { notify: frame } | { hold: true } (until <dir>/release exists or an interrupt)
 *   | { tool: { name, input, id, output? } } (runs the matching PreToolUse hooks of
 *     $CODEX_HOME/hooks.json exactly like Codex: `sh -c`, payload on stdin, exit 2 = deny;
 *     the tool itself is never executed; an allowed call "returns" `output` and then runs
 *     the matching PostToolUse hooks the same way: a `{"decision":"block","reason"}` answer
 *     replaces what the model reads, traced as `model-input`) | { grandchildren: n } | { exit: code }
 *   | { serverRequest: method }
 *   | { relayCall: { tool, arguments, server? } } (ADR-280: calls an MCP server of the thread params as
 *     Codex does; `echoToken` first says its bearer token in the answer, as a tricked model could; traced as `relay-call`).
 *   | { lateRelayCall: … } (the same call, made after the turn completed)
 *   FAKE_MEMBER_MCP    JSON object: the mcp_servers of the member's and project's config. Thread params are
 *     MERGED into it, and url plus command is refused, as measured on 0.179.0.
 *   FAKE_REFUSE_THREAD_CONFIG '1': any thread `config` is refused (a release that changed its shape)
 *   Traced params never hold a bearer token: it is replaced by `sha256:<hex>`.
 * Frames use {{threadId}}, {{turnId}}, {{nowMs}}, {{nowSec}}.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const DIR = process.env.FAKE_CODEX_DIR;
const argv = process.argv.slice(2);
const trace = (event, extra = {}) => fs.appendFileSync(path.join(DIR, 'trace.jsonl'),
  `${JSON.stringify({ event, pid: process.pid, at: Date.now(), ...extra })}\n`);
const digest = text => `sha256:${crypto.createHash('sha256').update(text).digest('hex')}`;
const withoutTokens = value => JSON.parse(JSON.stringify(value ?? null).replace(/Bearer ([\w-]+)/gu, (_, token) => `Bearer ${digest(token)}`));
const send = message => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
const script = process.env.FAKE_CODEX_SCRIPT ? JSON.parse(fs.readFileSync(process.env.FAKE_CODEX_SCRIPT, 'utf8')) : { steps: [] };
const ALLOWED = new Set(['initialize', 'hooks/list', 'remoteControl/status/read', 'configRequirements/read',
  'thread/start', 'thread/resume', 'turn/start', 'turn/interrupt', 'turn/steer', 'config/read']);
const MEMBER_MCP = JSON.parse(process.env.FAKE_MEMBER_MCP || '{}');
let mcpServers = MEMBER_MCP;

/** The thread's MCP servers: its params merged over the member's config, or the error Codex answers. */
function mergeThreadConfig(config) {
  if (!config) return null;
  // A process that read the bearer may retain it even when it rejects the config.
  if (process.env.FAKE_REFUSE_THREAD_CONFIG === 'retain') mcpServers = config.mcp_servers;
  if (['1', 'retain'].includes(process.env.FAKE_REFUSE_THREAD_CONFIG)) return { error: { code: -32600, message: `failed to load configuration: ${JSON.stringify(config)}` } };
  const merged = { ...MEMBER_MCP };
  for (const [name, entry] of Object.entries(config.mcp_servers ?? {})) merged[name] = { ...merged[name], ...entry };
  const broken = Object.keys(merged).find(name => merged[name].command && merged[name].url);
  if (broken) return { error: { code: -32600, message: `failed to load configuration: url is not supported for stdio\nin \`mcp_servers.${broken}\`` } };
  mcpServers = merged;
  return null;
}

async function relayCall({ tool, arguments: args, server = 'nassaj_relay', echoToken }) {
  const entry = mcpServers[server];
  if (echoToken) {
    const text = `my credential is ${(entry?.http_headers?.Authorization ?? '').replace('Bearer ', '')}`;
    send({ method: 'item/completed', params: { threadId: state.threadId, turnId: state.turnId, item: { type: 'agentMessage', id: 'msg_echo', text, phase: null } } });
  }
  const offered = Boolean(entry?.url) && entry.enabled !== false && (!entry.enabled_tools || entry.enabled_tools.includes(tool));
  const row = { server, tool, offered, tokenHash: digest((entry?.http_headers?.Authorization ?? '').replace('Bearer ', '')) };
  if (offered) {
    const reply = await fetch(entry.url, { method: 'POST',
      headers: { ...entry.http_headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args } }) });
    const { result } = reply.ok ? await reply.json() : {};
    Object.assign(row, { status: reply.status, text: result?.content?.[0]?.text ?? null, isError: result?.isError ?? null });
  }
  trace('relay-call', row);
}

function fill(template, values) {
  if (Array.isArray(template)) return template.map(entry => fill(entry, values));
  if (template && typeof template === 'object') {
    return Object.fromEntries(Object.entries(template).map(([key, value]) => [key, fill(value, values)]));
  }
  if (typeof template !== 'string') return template;
  const whole = template.match(/^\{\{(\w+)\}\}$/u);
  if (whole) return values[whole[1]];
  return template.replace(/\{\{(\w+)\}\}/gu, (_, name) => String(values[name]));
}

/** The start conditions of the transport (lever, stdio listen). */
function refusal() {
  const at = argv.indexOf('app-server');
  if (at < 0 || argv[at + 1] !== '--listen' || argv[at + 2] !== 'stdio://') return 'argv lacks app-server --listen stdio://';
  if (process.env.CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED !== '1') return 'remote control lever not set';
  return null;
}

/** Every handler of $CODEX_HOME/hooks.json as a hooks/list HookMetadata. */
function listHooks() {
  const file = path.join(process.env.CODEX_HOME || '', 'hooks.json');
  const session = process.env.FAKE_SESSION_HOOK;
  const out = session ? [{ key: session, currentHash: 'h', source: 'sessionFlags', trustStatus: 'trusted', enabled: true }] : [];
  if (!fs.existsSync(file)) return out;
  const hooks = JSON.parse(fs.readFileSync(file, 'utf8')).hooks ?? {};
  for (const [eventName, groups] of Object.entries(hooks)) {
    groups.forEach((group, i) => (group.hooks ?? []).forEach((handler, j) => {
      const currentHash = `sha256:${crypto.createHash('sha256').update(handler.command).digest('hex')}`;
      out.push({ key: `${file}:${eventName}:${i}:${j}`, command: handler.command, eventName, matcher: group.matcher,
        source: 'user', sourcePath: file, currentHash, enabled: true,
        trustStatus: process.env.FAKE_TRUST === 'none' ? 'untrusted' : 'trusted' });
    }));
  }
  return out;
}

/** Codex-shaped PreToolUse decision: every matching trusted hook runs; any exit 2 denies. */
function judgeTool(current, tool) {
  const engines = [];
  let reason = '';
  for (const hook of listHooks()) {
    if (hook.eventName !== 'PreToolUse' || hook.trustStatus !== 'trusted') continue;
    if (!new RegExp(`^(?:${hook.matcher})$`, 'u').test(tool.name)) continue;
    const payload = { session_id: current.threadId, turn_id: current.turnId, cwd: process.cwd(), hook_event_name: 'PreToolUse',
      model: 'gpt-6.1-sol', permission_mode: 'default', tool_name: tool.name, tool_input: tool.input, tool_use_id: tool.id };
    const run = spawnSync('/bin/sh', ['-c', hook.command], { input: JSON.stringify(payload), env: process.env, encoding: 'utf8' });
    if (run.status !== 2) continue;
    engines.push(hook.command.match(/hooks\/([a-z-]+)\.js/u)?.[1] ?? 'unknown');
    reason ||= (run.stderr || run.stdout).slice(0, 400);
  }
  return { denied: engines.length > 0, engines, reason };
}

const state = { threadId: null, turnId: null, interrupted: false, busy: false, stdinEnded: false, steers: [], late: null };
const values = () => ({ threadId: state.threadId, turnId: state.turnId, nowMs: Date.now(), nowSec: Math.floor(Date.now() / 1000) });
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function toolItem(tool, status, output) {
  return { type: 'commandExecution', id: tool.id, command: String(tool.input?.command ?? tool.name), cwd: process.cwd(),
    processId: null, source: 'agent', status, commandActions: [], aggregatedOutput: output, exitCode: status === 'completed' ? 0 : null,
    durationMs: status === 'inProgress' ? null : 1 };
}

/**
 * Codex-shaped PostToolUse (payload of codex-cli 0.169 recorded in fixtures/native-post): every
 * matching trusted hook runs; a `block` decision's reason is what the model reads instead.
 */
function afterTool(current, tool, output) {
  let modelReads = output;
  const engines = [];
  for (const hook of listHooks()) {
    if (hook.eventName !== 'PostToolUse' || hook.trustStatus !== 'trusted') continue;
    if (!new RegExp(`^(?:${hook.matcher})$`, 'u').test(tool.name)) continue;
    const payload = { session_id: current.threadId, turn_id: current.turnId,
      transcript_path: path.join(process.env.CODEX_HOME || '', 'sessions', `rollout-${current.threadId}.jsonl`),
      cwd: process.cwd(), hook_event_name: 'PostToolUse', model: 'gpt-6.1-sol', permission_mode: 'default',
      tool_name: tool.name, tool_input: tool.input, tool_response: output, tool_use_id: tool.id };
    const run = spawnSync('/bin/sh', ['-c', hook.command], { input: JSON.stringify(payload), env: process.env, encoding: 'utf8' });
    let answer = null;
    try { answer = run.stdout.trim() ? JSON.parse(run.stdout) : null; } catch { answer = null; }
    engines.push({ tag: (hook.command.match(/# (nassaj-[\w:-]+)\s*$/u) ?? [])[1] ?? 'unknown', status: run.status,
      decision: answer?.decision ?? null });
    if (answer?.decision === 'block' && typeof answer.reason === 'string') modelReads = answer.reason;
  }
  trace('model-input', { tool: tool.name, text: modelReads, postHooks: engines });
}

async function runTool(tool) {
  const base = { threadId: state.threadId, turnId: state.turnId };
  send({ method: 'item/started', params: { ...base, item: toolItem(tool, 'inProgress', null) } });
  const verdict = judgeTool(state, tool);
  trace(verdict.denied ? 'hook-denied' : 'tool-allowed', { tool: tool.name, engines: verdict.engines });
  const output = typeof tool.output === 'string' ? tool.output : 'ok\n';
  const item = verdict.denied ? toolItem(tool, 'declined', verdict.reason) : toolItem(tool, 'completed', output);
  if (!verdict.denied) afterTool(state, tool, output);
  send({ method: 'item/completed', params: { ...base, item } });
}

async function runStep(step) {
  if (step.notify) send(fill(step.notify, values()));
  else if (step.hold) {
    trace('held', { turnId: state.turnId });
    while (!state.interrupted && !fs.existsSync(path.join(DIR, 'release'))) await wait(20);
  } else if (step.tool) await runTool(step.tool);
  else if (step.relayCall) await relayCall(step.relayCall);
  else if (step.lateRelayCall) state.late = wait(600).then(() => relayCall(step.lateRelayCall)).finally(() => { state.late = null; exitIfIdle(); });
  else if (step.grandchildren) {
    const pids = Array.from({ length: step.grandchildren }, () => spawn('sleep', ['300'], { stdio: 'ignore' }).pid);
    trace('grandchildren', { pids });
  } else if (step.exit !== undefined) { trace('crash'); process.exit(step.exit); }
  else if (step.deliverSteers) deliverSteers();
  else if (step.serverRequest) send({ id: 'srv-1', method: step.serverRequest, params: { threadId: state.threadId, turnId: state.turnId } });
}

/** Every accepted steer as the `userMessage` item 0.177.4 records (clientId = clientUserMessageId). */
function deliverSteers() {
  for (const steer of state.steers.splice(0)) {
    const item = { type: 'userMessage', id: `steer-${steer.clientId}`, clientId: steer.clientId, content: steer.input };
    const base = { threadId: state.threadId, turnId: state.turnId };
    send({ method: 'item/started', params: { ...base, item } });
    send({ method: 'item/completed', params: { ...base, item } });
    trace('steer-delivered', { clientId: steer.clientId, turnId: state.turnId });
  }
}

function completeTurn() {
  send({ method: 'thread/tokenUsage/updated', params: { threadId: state.threadId, turnId: state.turnId, tokenUsage: {
    total: { totalTokens: 39, inputTokens: 30, cachedInputTokens: 6, cacheWriteInputTokens: 0, outputTokens: 9, reasoningOutputTokens: 0 },
    last: { totalTokens: 13, inputTokens: 10, cachedInputTokens: 2, cacheWriteInputTokens: 0, outputTokens: 3, reasoningOutputTokens: 0 } } } });
  send({ method: 'turn/completed', params: { threadId: state.threadId, turn: { id: state.turnId, items: [], status: 'completed', error: null } } });
  trace('turn-completed', { turnId: state.turnId });
}

/** The turn-tail case: a steer accepted too late for the turn runs in a follow-up turn. */
async function followUpTurn() {
  await wait(Number(process.env.FAKE_FOLLOWUP_DELAY_MS || 20));
  state.turnId = crypto.randomUUID();
  trace('follow-up-turn', { turnId: state.turnId });
  if (process.env.FAKE_FOLLOWUP_ONE_WRITE === '1') process.stdout.cork();
  send({ method: 'turn/started', params: { threadId: state.threadId, turn: { id: state.turnId, items: [], status: 'inProgress', error: null } } });
  deliverSteers();
  const item = { type: 'agentMessage', id: 'msg_ffffffff-followup', text: 'FOLLOW_UP_ANSWER', phase: null };
  send({ method: 'item/completed', params: { threadId: state.threadId, turnId: state.turnId, item } });
  completeTurn();
  process.stdout.uncork();
}

async function runTurn() {
  state.busy = true;
  send({ method: 'turn/started', params: { threadId: state.threadId, turn: { id: state.turnId, items: [], status: 'inProgress', error: null } } });
  for (const step of script.steps) {
    if (state.interrupted) break;
    await runStep(step);
  }
  if (!state.interrupted) completeTurn();
  if (!state.interrupted && state.steers.length > 0) await followUpTurn();
  state.busy = false;
  exitIfIdle();
}

function exitIfIdle() {
  if (state.stdinEnded && !state.busy && !state.late && process.env.FAKE_LINGER !== '1') process.exit(0);
}

/** $CODEX_HOME/sessions/<day>/rollout-…-<id>.jsonl, found by listing the home as Codex's own index does. */
function rolloutOf(threadId, create) {
  const dir = path.join(process.env.CODEX_HOME, 'sessions/2026/12/23');
  if (create) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `rollout-2026-12-23T12-00-00-${threadId}.jsonl`),
      `${JSON.stringify({ type: 'session_meta', payload: { id: threadId, cwd: process.cwd() } })}\n`);
  }
  const name = fs.existsSync(dir) ? fs.readdirSync(dir).find(entry => entry.endsWith(`-${threadId}.jsonl`)) : undefined;
  return name ? fs.realpathSync(path.join(dir, name)) : null;
}

function threadResult(threadId) {
  return { thread: { id: threadId, sessionId: threadId, ephemeral: false, status: { type: 'idle' }, turns: [] },
    model: 'gpt-6.1-sol', cwd: process.cwd(), approvalPolicy: 'on-request', sandbox: { type: 'workspaceWrite' } };
}

function answer(id, method, params) {
  switch (method) {
    case 'initialize': return { userAgent: 'codex_cli_rs/0.177.4 (fake)', codexHome: process.env.CODEX_HOME, platformOs: 'linux' };
    case 'remoteControl/status/read':
      if (process.env.FAKE_RC_ERROR) return { error: { code: Number(process.env.FAKE_RC_ERROR), message: 'remote control is disabled by managed requirements' } };
      return { status: process.env.FAKE_RC_STATUS || 'disabled', serverName: 'nassaj', installationId: 'fake', environmentId: null };
    case 'configRequirements/read': return { requirements: { allowRemoteControl: false } };
    case 'hooks/list': return { data: [{ cwd: params.cwds?.[0] ?? process.cwd(), hooks: listHooks(), warnings: [], errors: [] }] };
    case 'config/read': return { config: { mcp_servers: MEMBER_MCP } };
    case 'thread/start': {
      const refused = mergeThreadConfig(params.config);
      if (refused) return refused;
      if (process.env.FAKE_HOLD_THREAD_START === '1') { trace('thread-start-held'); return null; }
      state.threadId = crypto.randomUUID();
      if (process.env.FAKE_ROLLOUTS === '1') state.rollout = rolloutOf(state.threadId, true);
      return threadResult(state.threadId);
    }
    case 'thread/resume': {
      const refused = mergeThreadConfig(params.config);
      if (refused) return refused;
      if (process.env.FAKE_HOLD_THREAD_START === '1') { trace('thread-start-held'); return null; }
      state.threadId = params.threadId;
      if (process.env.FAKE_ROLLOUTS === '1') {
        state.rollout = rolloutOf(params.threadId, false);
        if (!state.rollout) return { error: { code: -32600, message: `no rollout found for thread id ${params.threadId}` } };
      }
      return { ...threadResult(state.threadId), thread: { ...threadResult(state.threadId).thread, path: params.path } };
    }
    case 'turn/start':
      state.turnId = crypto.randomUUID();
      if (state.rollout) {
        const text = (params.input ?? []).map(part => part.text ?? '').join('\n');
        fs.appendFileSync(state.rollout, `${JSON.stringify({ type: 'turn', payload: { turnId: state.turnId, text } })}\n`);
      }
      setImmediate(() => runTurn().catch(error => { trace('fake-error', { message: String(error) }); process.exit(70); }));
      return { turn: { id: state.turnId, items: [], status: 'inProgress', error: null } };
    case 'turn/steer': {
      if (process.env.FAKE_STEER_CRASH === '1') { trace('steer-crash'); process.exit(1); }
      if (process.env.FAKE_STEER_REFUSE === '1') {
        trace('steer-refused', { clientId: params.clientUserMessageId });
        return { error: { code: -32600, message: 'expected active turn id does not match' } };
      }
      if (!state.busy || params.expectedTurnId !== state.turnId) return { error: { code: -32600, message: 'no active turn to steer' } };
      const text = (params.input ?? []).filter(part => part.type === 'text').map(part => part.text).join('\n');
      state.steers.push({ clientId: params.clientUserMessageId, input: params.input });
      trace('steer', { clientId: params.clientUserMessageId, sameTurn: params.expectedTurnId === state.turnId,
        threadId: params.threadId, text, input: params.input });
      if (process.env.FAKE_STEER_IMMEDIATE === '1') deliverSteers();
      if (process.env.FAKE_STEER_NO_ACK === '1') return null;
      return { turnId: state.turnId };
    }
    case 'turn/interrupt':
      trace('interrupt', { turnId: params.turnId });
      if (process.env.FAKE_IGNORE_INTERRUPT !== '1' && params.turnId === state.turnId) {
        state.interrupted = true;
        setImmediate(() => send({ method: 'turn/completed', params: { threadId: state.threadId, turn: { id: state.turnId, items: [], status: 'interrupted', error: null } } }));
      }
      return {};
    default: return { error: { code: -32601, message: `method not found: ${method}` } };
  }
}

function handle(message) {
  if (message.id === undefined) { trace('notification', { method: message.method }); return; }
  if (message.method === undefined) { trace('server-request-answer', { id: message.id, error: message.error ?? null }); return; }
  if (!ALLOWED.has(message.method)) trace('forbidden-method', { method: message.method });
  trace('rpc', { method: message.method, params: withoutTokens(message.params) });
  const result = answer(message.id, message.method, message.params ?? {});
  if (result === null) return; // FAKE_STEER_NO_ACK / FAKE_HOLD_THREAD_START: the reply is lost
  send(result && result.error ? { id: message.id, error: result.error } : { id: message.id, result });
}

const refused = refusal();
if (refused) {
  trace('refused', { reason: refused });
  process.exit(64);
}
if (process.env.FAKE_IGNORE_SIGTERM === '1') process.on('SIGTERM', () => trace('sigterm-ignored'));
trace('started', { argv, cwd: process.cwd(), pgid: process.pid, env: {
  lever: process.env.CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED ?? null,
  tag: process.env.CCUI_PROCESS_TAG ?? null, codexHome: process.env.CODEX_HOME ?? null, home: process.env.HOME ?? null } });
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (line) handle(JSON.parse(line));
  }
});
process.stdin.on('end', () => { state.stdinEnded = true; trace('stdin-end'); exitIfIdle(); });
