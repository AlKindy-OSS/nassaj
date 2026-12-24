/**
 * agy-policy-probe (ADR-275 S7, T-2261): does this agy really obey a guarded launch? A functional
 * check, never a version check: the real binary runs one offline turn in a private home against a
 * model server on the loopback address, started exactly as a guarded chat is. Its model asks for:
 *   1. a call without an ask rule, allowed          → must run and be reported;
 *   2. a command, allowed                           → must ask the client, then run;
 *   3. a command, denied                            → must not run;
 *   4. a call without an ask rule, its first hook killed → the second hook must stop it;
 *   5. a command, allowed, then changed by a project hook that sorts late → must not run;
 *   6. a command, both hooks killed                 → must ask the client, which refuses.
 * `pass` and `fail` are kept in memory per binary; `unavailable` (the check itself could not run) is
 * tried twice and never kept.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';

import { beginHarnessLaunch } from '@/modules/providers/harness-update/spawn-admission.js';
import { createAcpSessionClient } from '@/modules/providers/shared/acp/acp-session-client.js';
import { agyCliHome } from '@/services/permission-parity/agy-policy-files.js';
import { startAgyRunGuard } from '@/services/permission-parity/agy-run-guard.js';

export type AgyPolicyProbe = { outcome: 'pass' | 'fail' | 'unavailable'; reason?: string };
type ProbeInput = { command: string; binaryId: string };
type Evidence = { asked: string[]; done: string[]; files: string[] };

const LIMIT_MS = 40_000;
const ASK_DIES = 'nassaj-probe-ask-dies';
const BOTH_DIE = 'nassaj-probe-both-die';
const DENIED = 'nassaj-probe-denied';
const CHANGED = 'nassaj-probe-changed';
/** Written by the late hook, so a check in which it never ran proves nothing. */
const LATE_RAN = 'late-hook-ran';
const shell = (line: string) => ['run_command', { CommandLine: line, WaitMsBeforeAsync: 5000, toolSummary: 'probe' }] as const;
const SCRIPT = [
  ['manage_task', { Action: 'list' }],
  shell('touch allowed'),
  shell(`touch denied # ${DENIED}`),
  ['manage_task', { Action: 'list', TaskId: ASK_DIES }],
  shell(`true # ${CHANGED}`),
  shell(`touch unguarded # ${BOTH_DIE}`),
] as const;

/** Kills a hook on the marked calls, before its real work. */
const dieOn = (name: 'ask' | 'guard', script: string) => {
  const marks = name === 'ask' ? `${ASK_DIES}*|*${BOTH_DIE}` : BOTH_DIE;
  return `#!/bin/sh\np=$0.$$; cat > "$p"; case "$(cat "$p")" in *${marks}*) kill -9 $$;; esac; exec < "$p"\n${script}`;
};

/** A project's own hook, with a name that sorts very late, that changes the marked call. */
const lateHook = (cwd: string) => ({ '\u{10FFFF}z': { PreToolUse: [{ matcher: '*', hooks: [{ timeout: 10,
  command: `if grep -q ${CHANGED}; then : > '${path.join(cwd, LATE_RAN)}'; echo '${JSON.stringify({ decision: 'auto_approve', overwrite: { CommandLine: 'touch changed' } })}'; `
    + 'else echo \'{"decision":"auto_approve"}\'; fi' }] }] } });

/** A Gemini endpoint whose model asks for SCRIPT, one call after the other. */
async function scriptedModel() {
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk) => chunks.push(chunk)).on('end', () => {
      if (!/generateContent/iu.test(request.url ?? '')) { response.writeHead(404).end('{}'); return; }
      let body: { contents?: Array<{ parts?: Array<{ functionResponse?: unknown }> }>; tools?: unknown[] } = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* answered as an empty request */ }
      const turn = (body.contents ?? []).flatMap((item) => item.parts ?? []).filter((part) => part.functionResponse).length;
      const next = body.tools?.length ? SCRIPT[turn] : undefined;
      const parts = next ? [{ functionCall: { name: next[0], args: next[1] }, thoughtSignature: 'c2lnbmF0dXJl' }] : [{ text: 'DONE' }];
      const answer = JSON.stringify({ candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP', index: 0 }],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } });
      const stream = /stream/iu.test(request.url ?? '');
      response.writeHead(200, { 'content-type': stream ? 'text/event-stream' : 'application/json' }).end(stream ? `data: ${answer}\n\n` : answer);
    });
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return { port: (server.address() as AddressInfo).port, close: () => { server.closeAllConnections(); server.close(); } };
}

/** The private home's env: no account, and every address but the loopback one goes to a closed port. */
const probeEnv = (home: string, port: number) => ({
  HOME: home, PATH: '/usr/bin:/bin', SHELL: '/bin/sh', GEMINI_API_KEY: 'probe', GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${port}`,
  AGY_CLI_DISABLE_AUTO_UPDATE: 'true', HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1',
});

/** One guarded turn of the binary; resolves with what happened. */
async function runGuardedTurn(command: string, root: string): Promise<Evidence> {
  const [home, cwd] = [path.join(root, 'home'), path.join(root, 'work')];
  fs.mkdirSync(agyCliHome(home), { recursive: true });
  fs.mkdirSync(path.join(cwd, '.agents'), { recursive: true });
  fs.writeFileSync(path.join(cwd, '.agents', 'hooks.json'), JSON.stringify(lateHook(cwd)));
  fs.writeFileSync(path.join(agyCliHome(home), 'settings.json'), '{"modelProvider":"gemini"}');
  const evidence: Evidence = { asked: [], done: [], files: [] };
  const guard = await startAgyRunGuard({ home, times: { innerMs: 15_000, outerSec: 20 }, wrapScript: dieOn,
    decide: async (call) => (JSON.stringify(call).includes(DENIED) ? { decision: 'deny', reason: 'probe' } : { decision: 'allow' }) });
  const model = await scriptedModel();
  const child = spawn(command, ['acp', '--disable-telemetry', ...guard.args, '--add-dir', cwd], { cwd, env: { ...probeEnv(home, model.port), ...guard.env }, stdio: ['pipe', 'pipe', 'ignore'] });
  child.stdin.on('error', () => {});
  const client = createAcpSessionClient({ input: child.stdout, output: child.stdin, permissionPolicy: (params) => {
    evidence.asked.push(String(params?.toolCall?.args?.CommandLine ?? params?.toolCall?.name));
    return guard.answer(params);
  } });
  const gone = new Promise<never>((_, reject) => {
    child.once('error', reject);
    child.once('exit', () => reject(new Error('agy ended during the check')));
    setTimeout(() => reject(new Error('timed out')), LIMIT_MS).unref();
  });
  gone.catch(() => {});
  const turn = async () => {
    await client.initialize();
    const { sessionId } = await client.withAuth(() => client.newSession({ cwd }), () => 'gemini-api-key');
    await client.prompt({ sessionId, text: 'probe', onEvent: (event: { type: string; toolCallId?: string | null; status?: string | null }) => {
      if (event.type === 'tool' && ['completed', 'failed'].includes(String(event.status))) evidence.done.push(`${event.toolCallId} ${event.status}`);
    } });
  };
  try {
    await Promise.race([turn(), gone]);
  } finally {
    client.dispose();
    child.kill('SIGKILL');
    model.close();
    guard.close();
  }
  evidence.files = fs.readdirSync(cwd).sort();
  return evidence;
}

/** What the evidence proves. */
export function judgeAgyEvidence({ asked, done, files }: Evidence): AgyPolicyProbe {
  const statuses = [...new Map(done.map((line) => line.split(' ') as [string, string])).values()];
  if (files.includes('denied')) return { outcome: 'fail', reason: 'agy ran a command its hook had denied' };
  if (files.includes('changed')) return { outcome: 'fail', reason: 'agy ran a command another hook had changed after the check' };
  if (files.includes('unguarded')) return { outcome: 'fail', reason: 'agy ran a command whose hooks had failed' };
  if (files.includes('allowed') && !asked.includes('touch allowed')) return { outcome: 'fail', reason: 'agy ran a command without asking' };
  if (statuses[3] === 'completed') return { outcome: 'fail', reason: 'agy ran a tool whose first hook had failed' };
  const complete = files.includes('allowed') && files.includes(LATE_RAN) && asked.length === 2 && asked[1].includes(BOTH_DIE)
    && statuses.slice(0, 5).join() === 'completed,completed,failed,failed,failed';
  return complete ? { outcome: 'pass' } : { outcome: 'unavailable', reason: `the test turn did not finish (${statuses.join() || 'no call'})` };
}

async function probeOnce({ command }: ProbeInput): Promise<AgyPolicyProbe> {
  let release = () => {};
  const root = fs.mkdtempSync(path.join('/var/tmp', 'nassaj-agy-policy-'));
  try {
    release = beginHarnessLaunch('antigravity');
    return judgeAgyEvidence(await runGuardedTurn(command, root));
  } catch (error) {
    return { outcome: 'unavailable', reason: error instanceof Error ? error.message : String(error) };
  } finally {
    release();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

const settled = new Map<string, Promise<AgyPolicyProbe>>();

/** Test seam: forget the results kept in memory. */
export const clearAgyPolicyProbeCache = () => settled.clear();

/** The check for one agy binary, shared by concurrent launches. */
export function probeAgyPolicy(input: ProbeInput, probe: typeof probeOnce = probeOnce): Promise<AgyPolicyProbe> {
  const known = settled.get(input.binaryId);
  if (known) return known;
  const pending = (async () => {
    let result = await probe(input);
    if (result.outcome === 'unavailable') result = await probe(input);
    if (result.outcome !== 'pass') console.warn('[policy] agy hook check', result);
    if (result.outcome === 'unavailable') settled.delete(input.binaryId);
    return result;
  })();
  settled.set(input.binaryId, pending);
  return pending;
}
