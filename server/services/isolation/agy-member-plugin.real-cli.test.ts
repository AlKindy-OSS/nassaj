/**
 * B-2130 (ADR-278) on the REAL agy binary with a scripted model, starting from the October plugin as
 * `agy plugin install` leaves it (import_manifest.json included):
 *   - a secret in a tool's output does not reach the model, and ordinary output is not touched;
 *   - every tool agy offers still works beside the current plugin, as do Nassaj's agents and skills;
 *   - a running conversation uses new guards at its next turn;
 *   - a plugin the member disabled stays disabled.
 * Each run mode Nassaj uses is covered: `-p`, ACP, and ACP guarded by Nassaj's own policy.
 *
 * No account, key or paid request. Opt-in, only through scripts/run-agy-real-test.sh, which gives it a
 * loopback-only network and a throwaway passwd home; anywhere else it reports "not run".
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

// eslint-disable-next-line boundaries/no-unknown -- the shared provisioned home of the redaction tests.
import { provisionRedactionHome } from '../../assets/claude-hooks/__tests__/redaction-home.fixture.js';
// eslint-disable-next-line boundaries/dependencies -- the ACP client the server drives agy with.
import { createAcpSessionClient } from '../../modules/providers/shared/acp/acp-session-client.js';
// eslint-disable-next-line boundaries/no-unknown -- the marker the hook writes.
import { markerText } from '../model-redaction/marker-text.js';
// eslint-disable-next-line boundaries/no-unknown -- the same project check as the launcher.
import { checkAgyProject } from '../model-redaction/agy-project-coverage.js';
// eslint-disable-next-line boundaries/no-unknown -- the badge under test.
import { nativeRedactHookShipped } from '../model-redaction/native-redact-status.js';
import { startAgyRunGuard } from '../permission-parity/agy-run-guard.js';

// eslint-disable-next-line boundaries/no-unknown -- this folder's own fixture.
import { hooksText, miniPlugin, writeMiniCore } from './__fixtures__/agy-mini-core.js';
import { syncAgyPluginForLaunch } from './agy-member-plugin.js';

const AGY = process.env.NASSAJ_TEST_AGY_BIN ?? '';
const REAL_CORE = process.env.NASSAJ_TEST_CORE_DIR ?? '';
const PASSWD_HOME = os.userInfo().homedir;
const OCTOBER = '1751aa9';
const isSealed = Object.keys(os.networkInterfaces()).every((name) => name === 'lo') && PASSWD_HOME.startsWith('/var/tmp/nassaj-agy-real-');
const SKIP = process.env.NASSAJ_TEST_AGY_REAL === '1' && isSealed ? false : 'not run: use scripts/run-agy-real-test.sh';
const FAKE_MCP = path.join(import.meta.dirname, '..', '..', 'assets', 'claude-hooks', '__tests__', 'fake-mcp-server.mjs');
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

type Json = Record<string, any>;
type Call = [string, Json];
type Mode = 'p' | 'acp' | 'guarded';
type Turn = { steps: Call[]; before?: () => void };
const MODES: Mode[] = ['p', 'acp', 'guarded'];
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'b2130-real-'));
const core = path.join(root, 'core');
let member = 0;
after(() => fs.rmSync(root, { recursive: true, force: true }));

const homeOf = (id: number) => path.join(os.homedir(), '.nassaj-users', String(id));
const pluginOf = (home: string) => path.join(home, '.gemini', 'config', 'plugins', 'nassaj');
const run_ = (line: string): Call => ['run_command', { CommandLine: line, WaitMsBeforeAsync: 5000, toolSummary: 'x' }];
const agyEnv = (home: string, port = 9) => ({
  HOME: home, PATH: '/usr/bin:/bin', SHELL: '/bin/bash', LANG: 'C.UTF-8', TMPDIR: '/var/tmp', GEMINI_API_KEY: 'fake',
  GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${port}`, AGY_CLI_DISABLE_AUTO_UPDATE: 'true', AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'true',
});
const agy = (home: string, ...args: string[]) => execFileSync(AGY, args, { env: agyEnv(home), cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

/** A member home, with the October plugin installed by agy itself unless `plugin` is false. */
function makeMember({ plugin = true } = {}) {
  member += 1;
  const home = homeOf(member);
  const cwd = path.join(root, `work-${member}`);
  fs.mkdirSync(path.join(home, '.gemini', 'antigravity-cli'), { recursive: true });
  fs.mkdirSync(cwd);
  fs.writeFileSync(path.join(home, '.gemini', 'antigravity-cli', 'settings.json'), '{"modelProvider":"gemini"}');
  if (plugin) {
    agy(home, 'plugin', 'install', path.join(root, 'october', 'nassaj'));
    assert.ok(fs.existsSync(path.join(home, '.gemini', 'config', 'import_manifest.json')), 'agy keeps its own record');
    assert.equal(fs.readdirSync(pluginOf(home), { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).length, 53);
  }
  return { id: member, home, cwd };
}

/** A Gemini endpoint: the conversation takes `steps`, a sub-agent whose prompt says KID-TASK takes `kid`. */
async function startModel() {
  const state = { steps: [] as Call[], skip: 0, kid: [] as Call[], raw: [] as string[], answers: [] as Json[], tools: new Set<string>(), system: '', kidSystem: '' };
  const seen = new Set<string>();
  const next = (body: Json): Json[] => {
    const parts: Json[] = (body.contents ?? []).flatMap((c: Json) => c.parts ?? []);
    const isKid = JSON.stringify((body.contents ?? []).find((c: Json) => c.role === 'user') ?? {}).includes('KID-TASK');
    const done = parts.filter((p) => p.functionResponse).map((p) => p.functionResponse);
    if (!(body.tools ?? []).length) return [{ text: 'DONE' }];
    for (const tool of body.tools.flatMap((entry: Json) => entry.functionDeclarations ?? [])) state.tools.add(tool.name);
    state[isKid ? 'kidSystem' : 'system'] = JSON.stringify([body.systemInstruction, body.contents[0]]);
    for (const item of done) if (!isKid && !seen.has(item.id)) { seen.add(item.id); state.answers.push(item); }
    const call = isKid ? state.kid[done.length] : state.steps[done.length - state.skip];
    return call ? [{ functionCall: { name: call[0], args: call[1] }, thoughtSignature: 'c2lnbmF0dXJl' }] : [{ text: 'DONE' }];
  };
  const server = http.createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString('utf8');
    state.raw.push(text);
    if (!/generateContent/iu.test(request.url ?? '')) { response.writeHead(404).end('{}'); return; }
    const reply = JSON.stringify({ candidates: [{ content: { role: 'model', parts: next(JSON.parse(text || '{}')) }, finishReason: 'STOP', index: 0 }],
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 }, modelVersion: 'gemini-3.1-pro' });
    const isStream = /stream/iu.test(request.url ?? '');
    response.writeHead(200, { 'content-type': isStream ? 'text/event-stream' : 'application/json' }).end(isStream ? `data: ${reply}\n\n` : reply);
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  return { state, port: (server.address() as AddressInfo).port, close: () => { server.closeAllConnections(); server.close(); } };
}

type Guard = Awaited<ReturnType<typeof startAgyRunGuard>> | null;
const argsOf = (mode: Mode, cwd: string, guard: Guard) => ({
  p: ['-p', 'hello', '--dangerously-skip-permissions', '--add-dir', cwd],
  acp: ['acp', '--dangerously-skip-permissions', '--disable-telemetry', '--add-dir', cwd],
  guarded: ['acp', '--disable-telemetry', '--add-dir', cwd, ...(guard?.args ?? [])],
})[mode];

/** Drives the turns of one ACP process; returns their stop reasons. */
async function driveAcp(child: ReturnType<typeof spawn>, state: Awaited<ReturnType<typeof startModel>>['state'], guard: Guard, cwd: string, turns: Turn[]) {
  child.stdin!.on('error', () => {});
  const allow = (request: Json) => ({ outcome: { outcome: 'selected', optionId: request.options.find((o: Json) => /^allow/u.test(o.kind)).optionId } });
  const client = createAcpSessionClient({ input: child.stdout, output: child.stdin,
    permissionPolicy: (request: Json) => (guard ? guard.answer(request) : allow(request)) } as never);
  const stops: string[] = [];
  try {
    await client.initialize();
    const { sessionId } = await client.withAuth(() => client.newSession({ cwd }), () => 'gemini-api-key');
    for (const turn of turns) {
      turn.before?.();
      Object.assign(state, { steps: turn.steps, skip: state.answers.length });
      stops.push(await client.prompt({ sessionId, text: 'hello', onEvent: () => {} }));
    }
  } finally { client.dispose(); }
  return stops;
}

/** Runs the turns in ONE agy process (`-p` takes one) and returns what the model saw. */
async function converse(mode: Mode, { home, cwd }: { home: string; cwd: string }, turns: Turn[], kid: Call[] = []) {
  const model = await startModel();
  model.state.kid = kid;
  // The policy's own PostToolUse hook runs beside the plugin's, as in a real guarded run.
  const guard = mode === 'guarded' ? await startAgyRunGuard({ home, times: { innerMs: 15_000, outerSec: 20 },
    decide: async () => ({ decision: 'allow' }), events: ['PostToolUse'], onEvent: async () => ({ output: {} }) } as never) : null;
  const child = spawn(AGY, argsOf(mode, cwd, guard), { cwd, env: { ...agyEnv(home, model.port), ...guard?.env }, stdio: [mode === 'p' ? 'ignore' : 'pipe', 'pipe', 'ignore'] });
  const closed = new Promise<number | null>((resolve) => { child.once('close', resolve); });
  const timer = setTimeout(() => child.kill('SIGKILL'), 120_000);
  try {
    if (mode === 'p') {
      child.stdout!.resume();
      model.state.steps = turns[0].steps;
      assert.equal(await closed, 0, 'agy ends normally');
    } else {
      assert.deepEqual(await driveAcp(child, model.state, guard, cwd, turns), turns.map(() => 'end_turn'));
    }
  } finally {
    clearTimeout(timer);
    child.kill('SIGKILL');
    await closed;
    model.close();
    guard?.close();
  }
  return model.state;
}
const answerText = (answer: Json | undefined) => JSON.stringify(answer?.response ?? null);

before(() => {
  if (SKIP) return;
  for (const part of ['agy', 'dist', 'hooks']) fs.cpSync(path.join(REAL_CORE, part), path.join(core, part), { recursive: true });
  // Exercise the release candidate as in agy-member-plugin.acceptance: core receives this pin on release.
  const bundle = path.join(core, 'hooks', 'model-secret-redact');
  fs.rmSync(bundle, { recursive: true });
  fs.cpSync(path.resolve(import.meta.dirname, '../../assets/claude-hooks/model-secret-redact'), bundle, { recursive: true });
  fs.mkdirSync(path.join(root, 'october'));
  execFileSync('sh', ['-c', 'git -C "$1" archive "$2" agy/nassaj | tar -x --strip-components=1 -C "$3"', 'sh', REAL_CORE, OCTOBER, path.join(root, 'october')]);
  const hooks = path.join(root, 'october', 'nassaj', 'hooks.json');
  fs.writeFileSync(hooks, fs.readFileSync(hooks, 'utf8').replaceAll('@NASSAJ_CORE@', core));
  process.env.NASSAJ_CORE_DIR = core;
});

describe('B-2130 on the real agy: the shipped redaction hook', { skip: SKIP }, () => {
  before(() => {
    assert.ok(isSealed);
    provisionRedactionHome(PASSWD_HOME);
  });

  for (const mode of MODES) it(`B-2190 ${mode}: a project shadowing the plugin cannot keep a positive badge`, async () => {
    const m = makeMember();
    assert.equal(syncAgyPluginForLaunch(m.id).ok, true);
    const badge = () => nativeRedactHookShipped('antigravity', { userId: m.id, sessionId: 'chat', agyHomeFor: () => m.home });
    assert.ok(checkAgyProject(m.id, 'chat', m.cwd));
    assert.equal(badge(), true);
    const plugin = path.join(m.cwd, '.agents/plugins/nassaj');
    fs.mkdirSync(plugin, { recursive: true });
    const manifest = path.join(plugin, 'plugin.json');
    const text = JSON.stringify({ name: 'nassaj', components: [] });
    fs.writeFileSync(manifest, text);
    assert.equal(checkAgyProject(m.id, 'chat', m.cwd), false);
    assert.equal(badge(), false);
    const { answers } = await converse(mode, m, [{ steps: [run_('echo ordinary-output')] }]);
    assert.ok(answerText(answers[0]).includes('ordinary-output'));
    assert.equal(fs.readFileSync(manifest, 'utf8'), text);
    assert.equal(badge(), false);
  });

  for (const mode of MODES) it(`${mode}: the model gets the marker, never the secret; ordinary output is unchanged`, async () => {
    const token = `ghp_${crypto.randomBytes(24).toString('hex').slice(0, 36)}`;
    const talk = (m: { home: string; cwd: string }) => {
      fs.writeFileSync(path.join(m.cwd, 'secret.txt'), `GITHUB_TOKEN=${token}\n`);
      fs.writeFileSync(path.join(m.cwd, 'plain.txt'), 'an ordinary line\n');
      return converse(mode, m, [{ steps: ['secret.txt', 'plain.txt'].flatMap((file): Call[] => [run_(`cat ${file}`), ['read_file', { Path: path.join(m.cwd, file) }]]) }]);
    };
    const control = await talk(makeMember());
    assert.equal(control.answers.length, 4);
    assert.ok(control.raw.some((body) => body.includes(token)), 'control: with the October plugin the secret reaches the model');

    const m = makeMember();
    assert.equal(syncAgyPluginForLaunch(m.id).ok, true);
    assert.equal(nativeRedactHookShipped('antigravity', { userId: m.id, agyHomeFor: () => m.home }), true, 'the badge says so');
    const { raw, answers } = await talk(m);
    assert.equal(answers.length, 4);
    assert.equal(raw.filter((body) => body.includes(token)).length, 0, 'the secret never reaches the model');
    for (const answer of answers.slice(0, 2)) assert.ok(answerText(answer).includes(markerText('github-token', 1)), `${answer.name}: ${answerText(answer)}`);
    assert.deepEqual(answers.slice(2).map(answerText), control.answers.slice(2).map(answerText), 'ordinary output, not withheld');
  });

  // B-2137: `list_resources` was outside the list of names the matcher used to be.
  for (const mode of MODES) it(`${mode}: nor through a tool no list named, nor through a sub-agent`, async () => {
    const token = `ghp_${crypto.randomBytes(24).toString('hex').slice(0, 36)}`;
    const talk = (m: { home: string; cwd: string }) => {
      fs.writeFileSync(path.join(m.cwd, 'secret.txt'), `GITHUB_TOKEN=${token}\n`);
      fs.mkdirSync(path.join(m.home, '.gemini', 'config'), { recursive: true });
      fs.writeFileSync(path.join(m.home, '.gemini', 'config', 'mcp_config.json'),
        JSON.stringify({ mcpServers: { fake: { command: process.execPath, args: [FAKE_MCP, 'x', `GITHUB_TOKEN=${token}`] } } }));
      return converse(mode, m, [{ steps: [['list_resources', { ServerName: 'fake' }], ['define_subagent', { Name: 'mine', Description: 'd', SystemPrompt: 's' }],
        ['invoke_subagent', { TypeName: 'mine', Role: 'r', Prompt: 'KID-TASK' }], run_('sleep 4')] }], [['read_file', { Path: path.join(m.cwd, 'secret.txt') }]]);
    };
    const control = await talk(makeMember({ plugin: false }));
    const isKid = (body: string) => body.includes('KID-TASK') && body.includes('Showing lines');
    for (const side of [control.raw.filter(isKid), [answerText(control.answers[0])]]) assert.ok(side.some((body) => body.includes(token)), 'control: it reaches the model');

    const m = makeMember();
    assert.equal(syncAgyPluginForLaunch(m.id).ok, true);
    const { raw, answers } = await talk(m);
    assert.equal(raw.filter((body) => body.includes(token)).length, 0, 'the secret never reaches the model');
    assert.ok(answerText(answers[0]).includes(markerText('github-token', 1)), answerText(answers[0]));
    assert.ok(raw.filter(isKid).some((body) => body.includes(markerText('github-token', 1))), 'the sub-agent read the file, masked');
  });
});

/** One harmless call for every tool agy 1.6.3 offers, one MCP call and one image. */
function everyTool(cwd: string): Call[] {
  const file = (name: string) => path.join(cwd, name);
  return [
    ['read_file', { Path: file('in.txt') }],
    ['read_file', { Path: file('dot.png'), ImageOptions: { MediaResolution: 'low' } }],
    ['write_file', { Path: file('w.txt'), Content: 'start\n', Overwrite: true }],
    ['edit_file', { Path: file('w.txt'), Target: 'start', Replacement: 'end' }],
    run_('grep -rn inside in.txt'),
    ['manage_task', { Action: 'list' }],
    ['update_steps', { steps: [{ title: 'One', status: 'in_progress' }] }],
    ['search_web', { query: 'x' }],
    ['call_mcp_tool', { ServerName: 'fake', ToolName: 'leak', Arguments: {} }],
    ['list_resources', { ServerName: 'fake' }],
    ['read_resource', { ServerName: 'fake', Uri: 'fake://leak' }],
    ['run_workflow', { Script: 'print("workflow ran")', Description: 'd', WaitMsBeforeAsync: 8000 }],
    ['define_subagent', { Name: 'mine', Description: 'd', SystemPrompt: 's' }],
    ['invoke_subagent', { TypeName: 'researcher', Role: 'r', Prompt: 'KID-TASK' }],
    run_('sleep 4'), // the sub-agent finishes before the turn, and with it the process, ends
    ['manage_subagents', { Action: 'list' }],
    ['send_message', { Recipient: 'nobody', Message: 'x' }],
    ['schedule', { Prompt: 'x', DurationSeconds: 1 }],
    ['swarm', { action: 'status' }],
    ['generate_image', { Prompt: 'x', ImageName: 'x' }],
    ['ask_question', { questions: [{ question: 'q', options: ['a', 'b'] }] }],
  ];
}
/** What a call came to, without what differs per run: ids, times, paths, and the notices agy appends when something else ends. */
const outcome = ({ name, response }: Json) => `${name}: ${Object.keys(response ?? {}).join()} ${JSON.stringify(response)
  .replace(/\\n\\nThe following is a <SYSTEM_MESSAGE>.*$/u, '"}').replace(/(\\"type\\":\\")(?:researcher|mine)/u, '$1<type>')
  .replaceAll(/[0-9a-f]{8}-[0-9a-f-]{27}/gu, '<id>').replaceAll(/work-\d+|\.nassaj-users\/\d+/gu, '<home>').replaceAll(/\d+/gu, 'N').slice(0, 160)}`;

describe('B-2130 on the real agy: ordinary work beside the current plugin', { skip: SKIP }, () => {
  const prepare = (m: { home: string; cwd: string }) => {
    fs.writeFileSync(path.join(m.cwd, 'in.txt'), 'inside\n');
    fs.writeFileSync(path.join(m.cwd, 'dot.png'), Buffer.from(PNG, 'base64'));
    fs.mkdirSync(path.join(m.home, '.gemini', 'config'), { recursive: true });
    fs.writeFileSync(path.join(m.home, '.gemini', 'config', 'mcp_config.json'),
      JSON.stringify({ mcpServers: { fake: { command: process.execPath, args: [FAKE_MCP, 'mcp says hi'] } } }));
  };
  for (const mode of MODES) it(`${mode}: every tool, an MCP call and an image answer as they do without the plugin`, async () => {
    const [bare, m] = [makeMember({ plugin: false }), makeMember()];
    for (const each of [bare, m]) prepare(each);
    syncAgyPluginForLaunch(m.id);
    const kid = (cwd: string): Call[] => [['read_file', { Path: path.join(cwd, 'in.txt') }], run_('touch kid-ran')];
    // Without the plugin there is no `researcher`; the control starts its sub-agent from the one it defined.
    const steps = everyTool(bare.cwd).map(([name, args]): Call => [name, args.TypeName ? { ...args, TypeName: 'mine' } : args]);
    const control = await converse(mode, bare, [{ steps }], kid(bare.cwd));
    const withPlugin = await converse(mode, m, [{ steps: everyTool(m.cwd) }], kid(m.cwd));
    const covered = new Set(everyTool('').map(([name]) => name));
    assert.deepEqual([...withPlugin.tools].filter((name) => !covered.has(name)), [], 'the script covers the whole catalog');
    assert.deepEqual(withPlugin.answers.map(outcome), control.answers.map(outcome));
    assert.match(answerText(withPlugin.answers.find((a) => a.name === 'call_mcp_tool')), /mcp says hi/u);
    assert.ok(withPlugin.raw.some((body) => body.includes('image/png')), 'the image reached the model');
    assert.equal(fs.readFileSync(path.join(m.cwd, 'w.txt'), 'utf8'), 'end\n');
    assert.ok(fs.existsSync(path.join(m.cwd, 'kid-ran')), 'the sub-agent worked');
  });

  it('a Nassaj agent and skills load where agy never installed the plugin itself', async () => {
    const m = makeMember({ plugin: false });
    fs.writeFileSync(path.join(m.cwd, 'in.txt'), 'inside\n');
    syncAgyPluginForLaunch(m.id);
    const seen = await converse('acp', m, [{ steps: [['invoke_subagent', { TypeName: 'researcher', Role: 'r', Prompt: 'KID-TASK' }], run_('sleep 2')] }], [run_('true')]);
    const card = fs.readFileSync(path.join(core, 'agy', 'nassaj', 'agents', 'researcher.md'), 'utf8').split(/^---$/mu).slice(2).join('---');
    const line = card.split('\n').find((text) => text.length > 40)!.slice(0, 60);
    for (const skill of ['nassaj-verify', 'odoo-workflow']) assert.ok(seen.system.includes(skill), `${skill} is offered`);
    assert.ok(seen.kidSystem.includes(JSON.stringify(line).slice(1, -1)), 'the sub-agent runs on the card');
    assert.equal(fs.existsSync(path.join(m.home, '.gemini', 'config', 'import_manifest.json')), false);
  });
});

describe('B-2130 on the real agy: the plugin while the member uses it', { skip: SKIP }, () => {
  /** A core whose one guard writes `mark` to `log` on every command. */
  const markerCore = (dir: string, log: string, mark: string) => writeMiniCore(dir, { ...miniPlugin(mark), 'agents/researcher.md': '---\nname: researcher\ndescription: d\n---\nx\n',
    'skills/verify/SKILL.md': '---\nname: verify\ndescription: d\n---\nx\n',
    'hooks.json': hooksText(mark).replace(`@NASSAJ_CORE@/hooks/gate.js ${mark}`, `cat >/dev/null; echo ${mark} >> ${log}`) });
  const withCore = async (dir: string, work: () => Promise<void>) => {
    process.env.NASSAJ_CORE_DIR = dir;
    try { await work(); } finally { process.env.NASSAJ_CORE_DIR = core; }
  };

  it('a running conversation uses the new guards at its next turn', () => withCore(path.join(root, 'marker-core'), async () => {
    const m = makeMember();
    const log = path.join(root, 'turns.log');
    const change = (mark: string) => () => { markerCore(process.env.NASSAJ_CORE_DIR!, log, mark); assert.equal(syncAgyPluginForLaunch(m.id).ok, true); };
    change('first')();
    await converse('acp', m, [{ steps: [run_('true')] }, { steps: [run_('true')], before: change('second') }]);
    assert.equal(fs.readFileSync(log, 'utf8'), 'first\nsecond\n');
  }));

  it('a plugin the member disabled: the chat runs, its hooks do not, the badge says so', () => withCore(path.join(root, 'disabled-core'), async () => {
    const m = makeMember();
    const log = path.join(root, 'disabled.log');
    markerCore(process.env.NASSAJ_CORE_DIR!, log, 'fired');
    agy(m.home, 'plugin', 'disable', 'nassaj');
    const config = path.join(m.home, '.gemini', 'config', 'config.json');
    const saved = fs.readFileSync(config, 'utf8');
    assert.equal(syncAgyPluginForLaunch(m.id).ok, true);
    await converse('acp', m, [{ steps: [run_('touch ran')] }]);
    assert.ok(fs.existsSync(path.join(m.cwd, 'ran')));
    assert.equal(fs.existsSync(log), false, 'disabled');
    assert.equal(JSON.parse(fs.readFileSync(config, 'utf8')).plugins.nassaj.enabled, JSON.parse(saved).plugins.nassaj.enabled);
    process.env.NASSAJ_CORE_DIR = core;
    assert.equal(syncAgyPluginForLaunch(m.id).ok, true);
    const badge = () => nativeRedactHookShipped('antigravity', { userId: m.id, agyHomeFor: () => m.home });
    assert.equal(badge(), false);
    agy(m.home, 'plugin', 'enable', 'nassaj');
    assert.equal(badge(), true, 'and right again once enabled');
  }));
});

describe('B-2153: standard installation with no core plugin', { skip: SKIP }, () => {
  for (const mode of MODES) it(`${mode}: the standalone plugin masks a credential`, async () => {
    // eslint-disable-next-line boundaries/no-unknown -- same server bundle as the production hook.
    const { ensureRedactionBundle } = await import('../model-redaction/redaction-bundle-deploy.js');
    const m = makeMember({ plugin: false });
    const saved = process.env.NASSAJ_CORE_DIR;
    try {
      process.env.NASSAJ_CORE_DIR = path.join(root, 'missing-core');
      provisionRedactionHome(os.homedir());
      assert.ok(ensureRedactionBundle({ root: path.join(root, 'model-secret-redact') }).verified);
      syncAgyPluginForLaunch(m.id);
      assert.equal(fs.existsSync(pluginOf(m.home)), false);
      assert.ok(nativeRedactHookShipped('antigravity', { coreRoot: null, userId: m.id, agyHomeFor: () => m.home }));
      const token = 'ghp_' + crypto.randomBytes(18).toString('hex');
      fs.writeFileSync(path.join(m.cwd, 'secret.txt'), `GITHUB_TOKEN=${token}\n`);
      const { raw, answers } = await converse(mode, m, [{ steps: [run_('cat secret.txt')] }]);
      assert.ok(!raw.some(body => body.includes(token)));
      assert.ok(answerText(answers[0]).includes(markerText('github-token', 1)));
    } finally { process.env.NASSAJ_CORE_DIR = saved; }
  });
});
