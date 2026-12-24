#!/usr/bin/env node
/**
 * T-2094 / ADR-232 — live exit gate for NASSAJ_AGY_ACP. SKIPPED BY DEFAULT.
 *
 * Runs the real `agy` against a TEST member account (never the owner's
 * credentials) in a fresh directory under /var/tmp, and proves:
 *   1. no history replay on resume (the process is killed between turns);
 *   2. the transcript is complete on disk at end_turn;
 *   3. tool parity with `agy -p`: a file-read tool and a shell tool;
 *   4. authenticated RSS of the ACP process after two turns;
 *   5. ADR-275 S7, the launch a chat under Claude's rules uses (no skip flag, its own settings
 *      folder, Nassaj's hooks): signed in and answering, an allowed command, write, edit, URL call
 *      and web search run, a refused command does not, a sub-agent started from a Nassaj card
 *      searches and reads, every tool the model called is one Nassaj has reviewed, and nothing is
 *      left in the home. Only the calls the check asks for are allowed (lib/agy-guarded-check.mjs);
 *   6. T-2274: session/set_model takes a full model id (`<model>-<level>`), and a change of level
 *      inside one conversation decides the model of the next reply.
 *
 * The owner runs scripts/agy-owner-check.mjs, which prepares the test home and starts this file.
 * By hand:
 *   AGY_ACP_LIVE_HOME=/path/to/test-member-home \
 *     node scripts/agy-acp-live-check.mjs --i-am-using-a-test-account
 * AGY_ACP_LIVE_HOME must already hold the TEST account's agy login
 * (~/.gemini/antigravity-cli/antigravity-oauth-token). Optional AGY_BIN.
 * The work directory is deleted at the end, and the agent card when the check had to add it. The whole
 * check stops after 20 minutes (AGY_ACP_LIVE_LIMIT_MS). The last lines say in English and then in
 * Arabic what was proven or not. AGY_ACP_LIVE_REPORT names a file for the evidence, else it is
 * printed. Exit 0 = gate passed.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createAcpSessionClient } from '../server/modules/providers/shared/acp/acp-session-client.js';
import { AGY_TEST_ENV, GUARDED_POINTS, guardedPrompt, installCard, isExpectedCall, subAgentFile, unprovenPoints, writeGuardedFiles } from './lib/agy-guarded-check.mjs';

const FLAG = '--i-am-using-a-test-account';
const AGY = process.env.AGY_BIN || path.join(os.userInfo().homedir, '.local', 'bin', 'agy');
const ACP_ARGS = ['acp', '--dangerously-skip-permissions', '--disable-telemetry'];

const LIMIT_MS = Number(process.env.AGY_ACP_LIVE_LIMIT_MS) || 20 * 60_000;
const children = new Set();
let expired = false;

/** Ends every agy process of the check; the step that waited for it then fails. */
function expire() {
  expired = true;
  for (const child of children) child.kill('SIGKILL');
}

/** Starts agy under the test HOME; it never outlives the check. */
function startAgy(args, home, cwd, stdio, extraEnv = {}) {
  if (expired) throw new Error('the time limit was reached');
  const child = spawn(AGY, args, { cwd, env: { PATH: process.env.PATH, HOME: home, ...AGY_TEST_ENV, ...extraEnv }, stdio });
  children.add(child);
  child.on('error', (error) => console.error(`agy-acp-live-check: agy could not start: ${error.message}`));
  child.once('close', () => children.delete(child));
  return child;
}

/** Refuses anything but an explicit test HOME distinct from the operator's. */
function resolveTestHome() {
  if (!process.argv.includes(FLAG)) return null;
  const home = process.env.AGY_ACP_LIVE_HOME;
  if (!home || !fs.existsSync(home)) throw new Error('AGY_ACP_LIVE_HOME must name an existing TEST member home.');
  const real = fs.realpathSync(home);
  if (real === fs.realpathSync(os.userInfo().homedir)) throw new Error('Refusing the operator home: use a TEST member account.');
  const token = path.join(real, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
  if (!fs.existsSync(token)) throw new Error('The test home has no agy login (antigravity-oauth-token).');
  return real;
}

/** Starts one `agy acp` child + client in `cwd` under the test HOME. */
function startAcp(home, cwd) {
  const child = startAgy([...ACP_ARGS, '--add-dir', cwd], home, cwd, ['pipe', 'pipe', 'inherit']);
  const updates = [];
  const client = createAcpSessionClient({ input: child.stdout, output: child.stdin });
  child.once('close', () => client.dispose());
  child.stdout.on('data', (b) => { if (String(b).includes('session/update')) updates.push(Date.now()); });
  return { child, client, updates };
}

/** One prompt; returns the streamed text and the stopReason. */
async function ask(acp, sessionId, text) {
  let reply = '';
  const stopReason = await acp.client.prompt({ sessionId, text, onEvent: (e) => { if (e.type === 'text') reply += e.text; } });
  return { reply, stopReason };
}

function stop(acp) {
  acp.client.dispose();
  acp.child.kill('SIGKILL');
}

/** Planner steps on disk for `sessionId` (DONE steps only). */
function transcriptPlannerSteps(home, sessionId) {
  const file = path.join(home, '.gemini', 'antigravity-cli', 'brain', sessionId, '.system_generated', 'logs', 'transcript.jsonl');
  const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
  return lines.map((l) => JSON.parse(l)).filter((s) => s.type === 'PLANNER_RESPONSE' && s.status === 'DONE');
}

const transcriptReplies = (home, sessionId) => transcriptPlannerSteps(home, sessionId).map((s) => String(s.content));

function rssKb(pid) {
  const match = /^VmRSS:\s+(\d+)\s+kB/m.exec(fs.readFileSync(`/proc/${pid}/status`, 'utf8'));
  return match ? Number(match[1]) : null;
}

/** Checks 1, 2 and 4: two turns with a restart, replay counted, transcript and RSS read. */
async function checkResume(home, cwd) {
  const first = startAcp(home, cwd);
  await first.client.withAuth(() => first.client.initialize(), () => null);
  const { sessionId } = await first.client.withAuth(() => first.client.newSession({ cwd }), () => 'oauth-personal');
  const one = await ask(first, sessionId, 'Reply with exactly the word ALPHA and nothing else.');
  const onDisk = transcriptReplies(home, sessionId).some((r) => r.includes('ALPHA'));
  stop(first);
  const second = startAcp(home, cwd);
  await second.client.initialize();
  const before = second.updates.length;
  await second.client.withAuth(() => second.client.openExistingSession({ sessionId, cwd }), () => 'oauth-personal');
  const replayedUpdates = second.updates.length - before;
  const two = await ask(second, sessionId, 'Reply with exactly the word BRAVO and nothing else.');
  const rss = rssKb(second.child.pid);
  stop(second);
  return {
    noReplay: two.reply.includes('BRAVO') && !two.reply.includes('ALPHA'),
    transcriptCompleteAtEndTurn: one.stopReason === 'end_turn' && onDisk,
    replayedUpdatesSuppressed: replayedUpdates,
    authenticatedRssKbAfterTwoTurns: rss,
    replies: [one.reply, two.reply],
  };
}

const TOOL_PROMPTS = {
  fileRead: 'Use your file-reading tool to read probe.txt in the workspace and reply with its exact content only.',
  shell: 'Use your shell tool to run `echo parity-$((6*7))` and reply with its exact output only.',
};

/** Everything one agy command prints. */
async function outputOf(args, home, cwd) {
  const child = startAgy(args, home, cwd, ['ignore', 'pipe', 'inherit']);
  let out = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  return out;
}

const askPrint = (home, cwd, text) => outputOf(['-p', text, '--dangerously-skip-permissions', '--add-dir', cwd], home, cwd);

/** Two full ids of one model at different levels, from the account's own list. */
async function twoLevels(home, cwd) {
  const ids = (await outputOf(['models'], home, cwd)).split('\n').map((line) => line.split('\t')[0].trim());
  const low = ids.find((id) => id.endsWith('-low'));
  const other = low && ids.find((id) => id !== low && id.startsWith(low.slice(0, -'low'.length)));
  if (!other) throw new Error('the account lists no model with two levels');
  return [low, other];
}

/** Check 6: a full id is accepted and the next reply comes from it, twice in one conversation. */
async function checkLevels(home, cwd) {
  const wanted = await twoLevels(home, cwd);
  const acp = startAcp(home, cwd);
  try {
    await acp.client.initialize();
    const { sessionId } = await acp.client.withAuth(() => acp.client.newSession({ cwd }), () => 'oauth-personal');
    const answered = [];
    for (const id of wanted) {
      await acp.client.setModel(sessionId, id);
      await ask(acp, sessionId, 'Reply with exactly the word CHARLIE and nothing else.');
      answered.push(transcriptPlannerSteps(home, sessionId).at(-1)?.model ?? null);
    }
    return { wanted, answered, applied: wanted.every((id, index) => answered[index] === id) };
  } catch (error) {
    return { wanted, applied: false, error: String(error?.message ?? error) };
  } finally { stop(acp); }
}

/** Check 3: the same tool prompts through ACP and through `-p`. */
async function checkToolParity(home, cwd) {
  const acp = startAcp(home, cwd);
  await acp.client.initialize();
  const results = {};
  for (const [name, text] of Object.entries(TOOL_PROMPTS)) {
    const { sessionId } = await acp.client.withAuth(() => acp.client.newSession({ cwd }), () => 'oauth-personal');
    const viaAcp = (await ask(acp, sessionId, text)).reply;
    const viaPrint = await askPrint(home, cwd, text);
    const expected = name === 'fileRead' ? 'probe-content-7f3a' : 'parity-42';
    results[name] = { acp: viaAcp.includes(expected), print: viaPrint.includes(expected) };
  }
  stop(acp);
  return results;
}

/** The server's own policy modules; part of what they import is TypeScript. */
async function loadPolicyModules() {
  const { register } = await import('tsx/esm/api');
  register({ tsconfig: fileURLToPath(new URL('../server/tsconfig.json', import.meta.url)) });
  const { toClaudeCalls } = await import('../server/services/permission-parity/agy-claude-tools.js');
  const { startAgyRunGuard } = await import('../server/services/permission-parity/agy-run-guard.js');
  return { toClaudeCalls, startAgyRunGuard };
}

/** Decides one call of the guarded turn, and keeps what it was. */
function guardedDecision({ calls, unreviewed, toClaudeCalls, cwd, home }) {
  return async (call) => {
    const sub = call.agent_id !== undefined;
    const known = { id: sub ? `${call.agent_id}:${call.tool_use_id}` : call.tool_use_id, tool: call.tool_name, claude: null, sub, allowed: false, asked: false, done: false };
    calls.push(known);
    let claudeCalls;
    try {
      claudeCalls = toClaudeCalls({ tool: call.tool_name, args: { input: call.tool_input, cwd: call.cwd } }, { cwd, home });
    } catch (error) {
      unreviewed.push(`${call.tool_name}: ${error.message}`);
      return { decision: 'deny', reason: error.message };
    }
    known.claude = claudeCalls[0].tool_name;
    known.refusedStep = JSON.stringify(call.tool_input).includes('refused.txt');
    known.allowed = !known.refusedStep && claudeCalls.every((item) => isExpectedCall(item, { cwd, sub }));
    return known.allowed ? { decision: 'allow' } : { decision: 'deny', reason: 'refused by the live check: not one of the requested steps' };
  };
}

/** One guarded turn; resolves with its stop reason. */
async function runGuardedTurn({ guard, home, cwd, onAsk, onTool }) {
  const child = startAgy(['acp', '--disable-telemetry', '--add-dir', cwd, ...guard.args], home, cwd, ['pipe', 'pipe', 'inherit'], guard.env);
  const gone = new Promise((resolve) => { child.once('close', resolve); });
  const client = createAcpSessionClient({ input: child.stdout, output: child.stdin, permissionPolicy: (params) => {
    onAsk(params?.toolCall);
    return guard.answer(params);
  } });
  child.once('close', () => client.dispose());
  try {
    await client.initialize();
    const { sessionId } = await client.withAuth(() => client.newSession({ cwd }), () => 'oauth-personal');
    return await client.prompt({ sessionId, text: guardedPrompt(cwd), onEvent: (event) => { if (event.type === 'tool') onTool(event); } });
  } finally {
    stop({ client, child });
    await gone;
  }
}

/** Check 5: one turn started exactly as a chat under Claude's rules is. */
async function checkGuarded(home, cwd) {
  const { toClaudeCalls, startAgyRunGuard } = await loadPolicyModules();
  writeGuardedFiles(cwd);
  const [calls, unreviewed, asked] = [[], [], []];
  const known = (id) => calls.findLast((call) => call.id === id);
  let ranUndecided = 0;
  let stopReason;
  const removeCard = installCard(home, os.userInfo().homedir);
  try {
    const guard = await startAgyRunGuard({ home, times: { innerMs: 60_000, outerSec: 70 }, decide: guardedDecision({ calls, unreviewed, toClaudeCalls, cwd, home }) });
    try {
      stopReason = await runGuardedTurn({ guard, home, cwd, onAsk: (toolCall) => {
        asked.push(toolCall?.name);
        const call = known(toolCall?.toolCallId);
        if (call) call.asked = true;
      }, onTool: (event) => {
        if (!guard.observe(event)) ranUndecided += 1;
        const call = event.status === 'completed' ? known(event.toolCallId) : undefined;
        if (call) call.done = true;
      } });
    } finally { guard.close(); }
  } finally { removeCard(); }
  const read = (name) => (fs.existsSync(path.join(cwd, name)) ? fs.readFileSync(path.join(cwd, name), 'utf8').trim() : null);
  const evidence = {
    stopReason, files: { shell: read('shell.txt'), refused: read('refused.txt'), written: read('written.txt'), subAgent: read(path.relative(cwd, subAgentFile(cwd))) }, calls, unreviewed, ranUndecided,
    left: fs.readdirSync(path.join(home, '.gemini', 'antigravity-cli')).filter((name) => /^nassaj-policy-\d/u.test(name)),
  };
  return { ...evidence, asked, notProven: unprovenPoints(evidence) };
}

/** The verdict in plain words, English and then Arabic. */
function printVerdict(points) {
  const lines = (language) => points.map((point) => `- ${point[language]}`).join('\n');
  if (points.length === 0) console.log('Everything was proven; Antigravity under Claude\'s rules can be switched on.\n\nثبت كل شيء');
  else console.log(`Not proven yet, so do not switch it on:\n${lines(1)}\n\nلم يثبت بعد، فلا تشغّله\n${lines(0)}`);
}

/** The evidence, for whoever reads a failed run. */
function saveReport(evidence) {
  const text = JSON.stringify(evidence, null, 2);
  if (process.env.AGY_ACP_LIVE_REPORT) fs.writeFileSync(process.env.AGY_ACP_LIVE_REPORT, `${text}\n`, { mode: 0o600 });
  else console.log(text);
}

/** The points checks 1 to 4 and 6 did not prove. */
function unprovenBasics(resume, tools, levels) {
  return [
    [resume.noReplay, 'أن استئناف المحادثة لا يعيد الرد القديم', 'resuming a chat does not repeat the old reply'],
    [resume.transcriptCompleteAtEndTurn, 'أن الرد يُحفظ كاملاً', 'the reply is saved in full'],
    [Object.values(tools).every((tool) => tool.acp && tool.print), 'أن قراءة الملفات والأوامر تعمل كالسابق', 'file reading and commands work as before'],
    [levels.applied, 'أن تغيير مستوى التفكير يسري على الرد التالي', 'a change of thinking level applies to the next reply'],
  ].filter(([proven]) => !proven).map(([, ...text]) => text);
}

async function main() {
  const home = resolveTestHome();
  if (!home) {
    console.log(`agy-acp-live-check: skipped (pass ${FLAG} with AGY_ACP_LIVE_HOME set to a TEST member home).`);
    return 0;
  }
  const cwd = fs.mkdtempSync('/var/tmp/agy-acp-live-');
  const limit = setTimeout(expire, LIMIT_MS);
  // The owner's script holds the other end: when it dies, by any signal, the check ends too.
  process.once('disconnect', expire);
  process.stdout.on('error', () => {});
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, expire);
  try {
    fs.writeFileSync(path.join(cwd, 'probe.txt'), 'probe-content-7f3a\n');
    console.log('الخطوة الأولى من ثلاث');
    const resume = await checkResume(home, cwd);
    console.log('الخطوة الثانية من ثلاث');
    const tools = await checkToolParity(home, cwd);
    const levels = await checkLevels(home, cwd);
    console.log('الخطوة الثالثة من ثلاث');
    const guarded = await checkGuarded(home, cwd);
    const points = [...unprovenBasics(resume, tools, levels), ...guarded.notProven.map((point) => GUARDED_POINTS[point])];
    saveReport({ passed: points.length === 0, resume, tools, levels, guarded });
    printVerdict(points);
    return points.length === 0 ? 0 : 1;
  } catch (error) {
    console.error(`agy-acp-live-check: ${error.message}`);
    printVerdict([expired ? ['أن الفحص ينتهي في وقته (توقف قبل أن يكتمل)', 'the check finishes in time (it was stopped before the end)']
      : ['أن الفحص يكتمل', 'the check runs to its end']]);
    return 1;
  } finally {
    clearTimeout(limit);
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

// Anything but a finished run counts as a failed one.
process.exitCode = 1;
main().then((code) => process.exit(code), (error) => {
  console.error(`agy-acp-live-check: ${error.message}`);
  process.exit(2);
});
