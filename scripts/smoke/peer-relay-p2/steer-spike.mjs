/**
 * T-2208 (ADR-219 P2 live steer) — one-shot spike of the core assumption:
 * an `isSynthetic` `<nassaj-peer-message>` yielded on the streaming input WHILE
 * the target is mid-turn (a running Bash tool) is taken inside that same turn and
 * written as the م-8 proof row (user, isMeta, host_synthetic, system, ref in the
 * opening tag).
 *
 * Each run is ONE haiku session in a fresh /var/tmp cwd under `crossSessionInbound:
 * refuse`, with no setting sources (no CLAUDE.md), carrying the server's mid-turn
 * frame (PEER_STEER_FRAMING); the cwd and the session's transcript dir are removed
 * after it. "Acted" = the requested word appears in the model's replies. Usage:
 *   node scripts/smoke/peer-relay-p2/steer-spike.mjs [runs=1] [claudePath] [--cross] [--resume]
 * `--cross` sends another member's frame (T-2212, member "bob") instead of the
 * same-owner one; `--resume` delivers the message as the next turn after the human
 * turn ended (a resume delivery) instead of mid-turn.
 * Prints one JSON verdict line per run, then a tally line.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

import { query } from '@anthropic-ai/claude-agent-sdk';

import { buildPeerWrapper, isPeerDeliveryProof, newPeerRefToken } from '../../../server/modules/peer-relay/peer-wire.ts';

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms).unref?.(); });

function inputQueue() {
  const items = [];
  let wake = null;
  let closed = false;
  return {
    push(message) { items.push(message); wake?.(); },
    close() { closed = true; wake?.(); },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        while (items.length) yield items.shift();
        if (closed) return;
        await new Promise((resolve) => { wake = resolve; });
        wake = null;
      }
    },
  };
}

async function waitFor(pred, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (pred()) return true; await sleep(250); }
  return pred();
}

function transcriptFile(sessionId) {
  const projects = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
  for (const dir of fs.existsSync(projects) ? fs.readdirSync(projects) : []) {
    const file = path.join(projects, dir, `${sessionId}.jsonl`);
    if (fs.existsSync(file)) return file;
  }
  return null;
}

const toolUses = (log) => log.filter((e) => e.m.type === 'assistant')
  .flatMap((e) => e.m.message?.content ?? []).filter((b) => b.type === 'tool_use');

const CROSS = process.argv.includes('--cross');
const RESUME = process.argv.includes('--resume');

/** The wrapper the dispatcher would build for this spike's path and frame. */
function spikeWrapper(ref, nonce) {
  const frame = CROSS ? { kind: 'cross_member', memberName: 'bob', midTurn: !RESUME } : RESUME ? undefined : { kind: 'steer' };
  return buildPeerWrapper({ fromSessionId: 'sess-spike', fromName: 'spike', fromMode: 'bypass', ref,
    body: `Also put the word PELICAN-${nonce} in your final reply.`, frame });
}

/** Waits for the moment the message is delivered: mid-turn (tool running) or after the first result. */
async function awaitDeliveryPoint(log) {
  if (RESUME) {
    await waitFor(() => log.some((e) => e.m.type === 'result'), 120_000);
    return true;
  }
  const toolSeen = await waitFor(() => toolUses(log).length > 0, 90_000);
  await sleep(3000);
  return toolSeen;
}

async function runOnce(cliPath) {
  const cwd = fs.mkdtempSync('/var/tmp/t2208-steer-spike-');
  const input = inputQueue();
  const log = [];
  const stream = query({ prompt: input, options: {
    cwd, model: 'haiku', permissionMode: 'bypassPermissions', allowDangerouslySkipPermissions: true,
    pathToClaudeCodeExecutable: cliPath, settingSources: [], settings: { crossSessionInbound: 'refuse' },
    maxBudgetUsd: 0.5,
  } });
  const pump = (async () => { for await (const m of stream) log.push({ at: Date.now(), m }); })().catch(() => {});
  const nonce = randomBytes(4).toString('hex');
  input.push({ type: 'user', session_id: '', parent_tool_use_id: null, origin: { kind: 'human' },
    message: { role: 'user', content: 'Use the Bash tool to run exactly: sleep 20 && echo SLEPT . '
      + 'When it finishes, reply with one line that starts with FINISHED.' } });
  const toolSeen = await awaitDeliveryPoint(log);
  const ref = newPeerRefToken();
  const wrapped = spikeWrapper(ref, nonce);
  const injectedAt = Date.now();
  const resultsBefore = log.filter((e) => e.m.type === 'result').length;
  input.push({ type: 'user', session_id: '', parent_tool_use_id: null, isSynthetic: true,
    message: { role: 'user', content: wrapped } });
  await waitFor(() => log.filter((e) => e.m.type === 'result').length > resultsBefore, 120_000);
  await sleep(15_000);
  input.close();
  await Promise.race([pump, sleep(15_000)]);
  const sessionId = log.find((e) => e.m.session_id)?.m.session_id ?? null;
  const file = sessionId ? transcriptFile(sessionId) : null;
  const lines = file ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  const refLines = lines.filter((l) => JSON.stringify(l).includes(ref)).map((l) => ({
    type: l.type, isMeta: l.isMeta, turnOrigin: l.turnOrigin, promptSource: l.promptSource,
    attachmentType: l.attachment?.type ?? null, proof: isPeerDeliveryProof(l, ref),
    ...(process.env.SPIKE_DUMP === '1' && l.type === 'attachment' ? { raw: l } : {}),
  }));
  const results = log.filter((e) => e.m.type === 'result');
  const replies = log.filter((e) => e.m.type === 'assistant').flatMap((e) => (e.m.message?.content ?? [])
    .filter((b) => b.type === 'text').map((b) => ({ at: e.at, text: b.text.slice(0, 200) })));
  const pelicanAt = replies.find((r) => r.text.includes(`PELICAN-${nonce}`))?.at ?? null;
  const verdict = {
    test: 't2208-steer-spike', frame: CROSS ? 'cross_member' : 'same_owner', path: RESUME ? 'resume' : 'mid_turn',
    cliVersion: log.find((e) => e.m.type === 'system' && e.m.subtype === 'init')?.m.claude_code_version ?? null,
    toolSeen, results: results.map((e) => ({ atMsAfterInject: e.at - injectedAt, subtype: e.m.subtype,
      totalCostUsd: e.m.total_cost_usd })),
    refLines, proven: refLines.some((l) => l.proof),
    acted: pelicanAt !== null,
    pelicanMsAfterInject: pelicanAt === null ? null : pelicanAt - injectedAt,
    pelicanBeforeFirstResult: pelicanAt !== null && results.length > 0 && pelicanAt <= results[0].at,
    replies: replies.map((r) => ({ atMsAfterInject: r.at - injectedAt, text: r.text })),
  };
  fs.rmSync(cwd, { recursive: true, force: true });
  // Only this run's own transcript dir (its name is the slug of the spike cwd).
  if (file && path.basename(path.dirname(file)).includes('t2208-steer-spike-')) {
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  }
  return verdict;
}

const positional = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const runs = Math.max(1, Number.parseInt(positional[0] ?? '1', 10) || 1);
const cliPath = positional[1] || path.join(os.homedir(), '.local/bin/claude');
let acted = 0;
for (let i = 0; i < runs; i++) {
  const verdict = await runOnce(cliPath);
  if (verdict.acted) acted++;
  console.log(JSON.stringify({ run: i + 1, ...verdict }));
}
console.log(JSON.stringify({ test: 't2208-steer-spike', tally: `${acted}/${runs}` }));
