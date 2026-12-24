/**
 * ADR-275 S7 (T-2261) around the ACP switch, with a stand-in agy that records how it was started:
 *   - switch off (today's default): `agy -p` starts exactly as before for every mode, with Claude
 *     deny rules present, and no chat is refused;
 *   - switch on: a turn whose policy is refused starts nothing, and a tool that ran without a
 *     decision stops the process.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, mock, test } from 'node:test';

import { AGY_POLICY_CODES, AgyPolicyRefusal } from './modules/providers/list/antigravity/agy-policy-refusal.js';
import { installFakeHarnessBinary } from './shared/__tests__/harness-binary-fixtures.js';

const root = fs.mkdtempSync(path.join(process.env.TMPDIR ?? '/var/tmp', 'agy-rules-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
mock.method(os, 'homedir', () => root);
const LOG = path.join(root, 'launches.log');
const agent = path.resolve(import.meta.dirname, 'modules/providers/shared/acp/__tests__/fake-acp-agent.mjs');
const agyBin = installFakeHarnessBinary(root, 'antigravity');
fs.writeFileSync(agyBin, `#!${process.execPath}
const fs = require('fs');
if (process.argv[2] === 'acp') import(${JSON.stringify(agent)});
else { fs.appendFileSync(${JSON.stringify(LOG)}, JSON.stringify({ argv: process.argv.slice(2), env: process.env, cwd: process.cwd() }) + '\\n'); process.stdout.write('hi'); }
`, { mode: 0o755 });

const childEnv = { HOME: root, PATH: process.env.PATH ?? '', MARK: '1' };
const named = (url: string, exports: Record<string, unknown>) => mock.module(url, { namedExports: exports });
mock.module('./sessionManager.js', { defaultExport: { getSession: () => null, createSession() {}, saveSession() {}, addMessage() {} } });
// ADR-280: the session relay is not under test here (its own suite: agy-cli.peer-relay.acceptance.test.ts).
named('./modules/peer-relay/index.js', {
  attachRelayToRun: async () => null, relayAddressFor: async () => null, openRelayProcess: () => null, readPeerDeliveryTurn: () => null, recordSessionMode: () => undefined, carryPeerStop: () => undefined,
});
named('./modules/database/index.js', {
  sessionsDb: { getSessionById: () => null, recordDiscoveredSession() {}, adoptRuntimeSessionId() {} },
  participantsDb: { recordSpawn() {} }, messageAuthorsDb: { recordUserMessage() {} },
  credentialGrantsDb: { listUsableForGrantee: () => [] },
  providerRunFailuresDb: { getFailure: () => null, clearFailure() {}, recordFailure() {}, setFailure() {} },
});
named('./modules/providers/services/provider-models.service.js', { providerModelsService: {
  getProviderModels: async () => ({ models: { OPTIONS: [{ value: 'g-3', label: 'G 3' }] } }), getChangedActiveModel: async () => null,
} });
named('./services/isolation/resolve-provider-env.js', { resolveProviderEnv: () => ({ ...childEnv }) });
named('./services/isolation/provider-cage-wiring.js', {
  buildCagedSdkSpawn: () => { throw new Error('unexpected SDK spawn during an agy turn'); },
  resolveCagedLaunch: (value: unknown) => value,
});
named('./services/provider-run-presence.js', { beginProviderRun: ({ launchReservation }: any) => ({ end() { launchReservation?.(); }, rekey() {}, setPid() {} }) });
named('./services/notification-orchestrator.js', { notifyRunFailed() {}, notifyRunStopped() {} });
named('./modules/providers/services/turn-timing.service.js', {
  createTurnTimer: () => ({ markModelActivity() {}, startedAt: () => new Date().toISOString() }),
  settleTurnTiming: (value: any) => ({ assistantMessageId: value.assistantMessageId }),
});
named('./modules/providers/services/provider-auth.service.js', { providerAuthService: { isProviderInstalled: async () => true } });
named('./modules/session-workspaces/index.js', { logicalProjectPathForWorkspace: (value: string) => value });
named('./services/isolation/sanitize-vendor-agent-env.js', { sanitizeVendorAgentEnv: (value: unknown) => value });
named('./services/assistant-image-dir.js', { withAssistantImageDir: (value: unknown) => value });
named('./services/isolation/provision-user-dirs.js', { userConfigDir: () => root });
named('./modules/providers/list/antigravity/antigravity-project-registry.js', { registerAntigravityProjectPath() {}, clearAntigravityProjectPath() {} });

/** What openAgyRunPolicy does in one test; `opened` counts every call. */
let openPolicy: (input: any) => Promise<any> = async () => { throw new Error('the policy was opened'); };
let opened = 0;
named('./modules/providers/list/antigravity/agy-run-policy.js', { openAgyRunPolicy: (input: any) => { opened += 1; return openPolicy(input); } });

const { spawnAntigravity } = await import('./agy-cli.js');
const { withDesignSkill } = await import('./services/design-skill.js');
const { agyAcpPool } = await import('./modules/providers/list/antigravity/agy-acp-runner.js');
after(() => agyAcpPool.shutdown());
afterEach(() => { delete process.env.NASSAJ_AGY_ACP; opened = 0; fs.rmSync(LOG, { force: true }); });

const cwd = path.join(root, 'work');
fs.mkdirSync(path.join(cwd, '.claude'), { recursive: true });
fs.writeFileSync(path.join(cwd, '.claude', 'settings.json'), JSON.stringify({ permissions: { deny: ['Bash', 'Write'], ask: ['Read'] } }));

async function turn(options: object, text = 'hello') {
  const sent: any[] = [];
  const result: any = await spawnAntigravity(text, { cwd, ...options }, { userId: 7, setSessionId() {}, send: (frame: any) => sent.push(frame) });
  const launches = fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];
  return { sent, result, launches, errors: sent.filter((frame) => frame.kind === 'error') };
}

for (const permissionMode of [undefined, 'default', 'auto', 'acceptEdits', 'plan', 'bypassPermissions', 'nonsense']) {
  test(`ACP switch off, mode ${permissionMode}: agy -p starts exactly as before, and nothing is refused`, async () => {
    const { launches, errors, result } = await turn({ permissionMode, model: 'g-3', toolsSettings: { disallowedTools: ['Bash'], skipPermissions: false } });
    assert.equal(launches.length, 1);
    // B-2183: a new chat only adds the log file its conversation is read from, in agy's own log folder.
    const logFile = launches[0].argv.at(-1);
    assert.deepEqual(launches[0].argv, ['-p', launches[0].argv[1], '--dangerously-skip-permissions', '--add-dir', cwd, '--model', 'G 3', '--log-file', logFile]);
    assert.match(path.relative(path.join(root, '.gemini', 'antigravity-cli', 'log'), logFile), /^cli-\d{8}_\d{6}-[0-9a-f]{8}\.log$/u);
    assert.match(launches[0].argv[1], /hello$/u);
    assert.deepEqual(Object.fromEntries(Object.entries(launches[0].env).filter(([key]) => !['_', 'PWD', 'SHLVL', 'OLDPWD'].includes(key))), withDesignSkill({ ...childEnv }));
    assert.deepEqual([errors, result.code, opened], [[], 0, 0]);
    assert.equal(fs.existsSync(path.join(root, '.gemini', 'antigravity-cli')), false, 'no folder of ours in the home');
  });
}

test('ACP switch on: a refused policy starts nothing and tells the member why, in both languages', async () => {
  process.env.NASSAJ_AGY_ACP = '1';
  for (const code of Object.values(AGY_POLICY_CODES)) {
    openPolicy = async () => { throw new AgyPolicyRefusal(code); };
    const { sent, launches, result } = await turn({ permissionMode: 'plan' });
    assert.deepEqual([sent.length, sent[0].kind, sent[0].code, launches.length, result.code], [1, 'error', code, 0, 1]);
    assert.match(sent[0].content, /[؀-ۿ].* \/ .*[a-z]/u);
  }
  assert.equal(agyAcpPool.size(), 0);
});

test('ACP switch on: the policy gets the request, and a turn it guards never carries the skip flag', async () => {
  process.env.NASSAJ_AGY_ACP = '1';
  const calls: string[] = [];
  let seen: any = null;
  openPolicy = async (input) => {
    seen = input;
    return { args: ['--cli_dir_name', 'own'], answer: () => ({}), observe: () => true,
      setSession: (id: string) => calls.push(`session ${typeof id}`),
      open: async ({ conversationId, prompt }: any) => { calls.push(`open ${typeof conversationId} ${prompt}`); return { blocked: false }; },
      endedByHook: () => false, finish: (failure: unknown) => calls.push(`finish ${failure}`), end: () => calls.push('end'), dispose: () => calls.push('dispose') };
  };
  const toolsSettings = { skipPermissions: false, disallowedTools: ['WebFetch'] };
  const { result, errors } = await turn({ permissionMode: 'plan', toolsSettings });
  assert.deepEqual([result.code, errors], [0, []]);
  assert.deepEqual([seen.userId, seen.cwd, seen.env.HOME, seen.request.permissionMode, seen.request.toolsSettings], [7, cwd, root, 'plan', toolsSettings]);
  const spawned = fs.readFileSync(path.join(root, '.fake-acp.log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line)).find((line) => line.event === 'spawn');
  assert.deepEqual(spawned.argv, ['acp', '--disable-telemetry', '--add-dir', cwd, '--cli_dir_name', 'own']);
  for (let i = 0; i < 100 && !calls.includes('dispose'); i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(calls, ['session string', 'open string hello', 'end', 'finish null', 'dispose']);
  assert.equal(agyAcpPool.size(), 0, 'a guarded process ends with its turn');
});

test('ACP switch on: a tool that ran without a decision stops the turn', async () => {
  process.env.NASSAJ_AGY_ACP = '1';
  openPolicy = async () => ({ args: [], answer: () => ({}), observe: (event: any) => event.status !== 'completed', setSession() {},
    open: async () => ({ blocked: false }), endedByHook: () => false, finish() {}, end() {}, dispose() {} });
  for (const prompt of ['#tool', '#late-tool']) {
    const { result, errors } = await turn({ permissionMode: 'default' }, prompt);
    assert.deepEqual([result.code, errors.length, errors[0].code], [1, 1, 'agy_policy_breach'], prompt);
    assert.match(errors[0].content, /without the permission check/u);
    assert.equal(agyAcpPool.size(), 0);
  }
});

test('ACP switch on: a message one of the member\'s hooks blocks is never sent; one stopped while a hook runs neither', async () => {
  process.env.NASSAJ_AGY_ACP = '1';
  const log = path.join(root, '.fake-acp.log');
  const prompts = () => fs.readFileSync(log, 'utf8').split('\n').filter((line) => line.includes('"event":"prompt"')).length;
  const base = { args: [], answer: () => ({}), observe: () => true, setSession() {}, endedByHook: () => false, finish() {}, end() {}, dispose() {} };
  openPolicy = async () => ({ ...base, open: async () => ({ blocked: false }) });
  await turn({ permissionMode: 'default' });
  const before = prompts();
  assert.ok(before > 0, 'the stand-in records prompts');
  openPolicy = async () => ({ ...base, open: async () => ({ blocked: true, reason: 'not this' }) });
  const blocked = await turn({ permissionMode: 'default' });
  assert.deepEqual([blocked.result.code, blocked.errors.map(({ code, content }) => [code, content])], [1, [['agy_prompt_blocked', 'not this']]]);
  const writer: any = { userId: 7, setSessionId() {}, send() {} };
  openPolicy = async () => ({ ...base, open: async () => { writer.runFenceRevoked = true; return { blocked: false }; } });
  await spawnAntigravity('hello', { cwd, permissionMode: 'default' }, writer);
  assert.equal(prompts(), before);
});

test('ACP switch on: a chat that starts without some of the member\'s hooks says so once, in that chat', async () => {
  process.env.NASSAJ_AGY_ACP = '1';
  openPolicy = async (input) => { input.notice('HOOKS-DID-NOT-RUN'); return null; };
  const { sent, result } = await turn({ permissionMode: 'bypassPermissions' });
  const lines = sent.filter((frame) => frame.kind === 'status' && frame.text === 'HOOKS-DID-NOT-RUN');
  assert.deepEqual([result.code, lines.length, typeof lines[0]?.sessionId], [0, 1, 'string']);
});
