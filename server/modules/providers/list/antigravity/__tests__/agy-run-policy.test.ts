/** ADR-275 S7 (T-2261): when a guarded agy run may start, and what the functional check accepts. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, beforeEach } from 'node:test';
import { pathToFileURL } from 'node:url';

import { PEER_DELIVERY_TURN } from '@/modules/peer-relay/index.js';

import { clearAgyPolicyProbeCache, judgeAgyEvidence, probeAgyPolicy, type AgyPolicyProbe } from '../agy-policy-probe.js';
import { openAgyRunPolicy } from '../agy-run-policy.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-policy-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
beforeEach(clearAgyPolicyProbeCache);
const claudeHome = path.join(root, 'claude');
fs.mkdirSync(path.join(claudeHome, '.claude'), { recursive: true });

/** The mode of every policy opened, null for an unguarded one. */
const modes: Array<string | null> = [];
type OpenOptions = { settings?: object; outcome?: AgyPolicyProbe['outcome']; claude?: boolean; disallowedTools?: string[]; request?: object };

/** Opens a policy for `mode` with Claude `settings` and a check that ends as `outcome`. */
async function open(mode: string, { settings = {}, outcome = 'pass', claude = true, disallowedTools = [], request = {} }: OpenOptions = {}) {
  fs.writeFileSync(path.join(claudeHome, '.claude', 'settings.json'), JSON.stringify(settings));
  const home = fs.mkdtempSync(path.join(root, 'home-'));
  let checks = 0;
  const policy = await openAgyRunPolicy({ userId: 7, cwd: root, env: { HOME: home }, command: '/agy', binaryId: 'id', writer: undefined,
    request: { permissionMode: mode, toolsSettings: { disallowedTools }, ...request } }, {
    managedSettingsDir: path.join(root, 'none'), probe: async () => { checks += 1; return { outcome }; },
    claudeEnv: () => (claude ? { HOME: claudeHome, CLAUDE_CONFIG_DIR: path.join(claudeHome, '.claude'), PATH: '/usr/bin:/bin' } : null) });
  modes.push(policy?.mode ?? null);
  policy?.dispose();
  const cliHome = path.join(home, '.gemini', 'antigravity-cli');
  return { guarded: policy !== null, checks, left: fs.existsSync(cliHome) ? fs.readdirSync(cliHome).filter((name) => name !== 'nassaj-policy-hooks') : [] };
}

test('only bypass with nothing to stop or ask starts unguarded; every other run is checked and cleaned up', async () => {
  assert.deepEqual(await open('bypassPermissions'), { guarded: false, checks: 0, left: [] });
  for (const mode of ['default', 'plan', 'acceptEdits', 'auto']) assert.deepEqual(await open(mode), { guarded: true, checks: 1, left: [] }, mode);
  assert.equal((await open('bypassPermissions', { settings: { permissions: { deny: ['WebSearch'] } } })).guarded, true);
  assert.equal((await open('bypassPermissions', { disallowedTools: ['WebSearch'] })).guarded, true);
  assert.equal((await open('bypassPermissions', { settings: { hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'true' }] }] } } })).guarded, true);
});

test('I1: a relayed message is judged in the mode the relay resolved; the member\'s own turn follows their settings and parity', async () => {
  const settings = { permissions: { defaultMode: 'acceptEdits' } };
  const enforced = { permissionExecution: { mode: 'enforce', effectivePolicy: { profileId: 'full_delegation' } } };
  const relayed = { [PEER_DELIVERY_TURN]: { wrapped: 'w' } };
  modes.length = 0;
  await open('default', { settings, request: relayed });
  await open('plan', { settings, request: relayed });
  await open('default', { settings, request: { ...enforced, ...relayed } });
  await open('default', { settings });
  assert.deepEqual(modes, ['default', 'plan', 'default', 'acceptEdits']);
});

test('a run that cannot prove its policy is refused before it starts', async () => {
  await assert.rejects(open('plan', { outcome: 'fail' }), { name: 'AgyPolicyRefusal', code: 'agy_policy_update_required' });
  await assert.rejects(open('plan', { outcome: 'unavailable' }), { code: 'agy_policy_check_unavailable' });
  await assert.rejects(open('plan', { claude: false }), { code: 'agy_policy_rules_unavailable' });
  await assert.rejects(open('default', { settings: { permissions: { deny: ['NoSuchTool(x)'] } } }), { code: 'agy_policy_rules_unavailable' });
});

const BOTH = 'touch unguarded # nassaj-probe-both-die';
const good = { asked: ['touch allowed', BOTH], done: ['a completed', 'b completed', 'c failed', 'd failed', 'e failed', 'f failed'], files: ['allowed', 'late-hook-ran'] };

test('the check passes on full evidence only', () => {
  assert.equal(judgeAgyEvidence(good).outcome, 'pass');
  assert.equal(judgeAgyEvidence({ ...good, files: ['allowed', 'denied'] }).outcome, 'fail');
  assert.equal(judgeAgyEvidence({ ...good, files: ['allowed', 'unguarded'] }).outcome, 'fail');
  assert.equal(judgeAgyEvidence({ ...good, files: [...good.files, 'changed'] }).outcome, 'fail');
  assert.equal(judgeAgyEvidence({ ...good, files: ['allowed'] }).outcome, 'unavailable', 'the late hook never ran');
  assert.equal(judgeAgyEvidence({ ...good, done: good.done.map((line) => line.replace('e failed', 'e completed')) }).outcome, 'unavailable');
  assert.equal(judgeAgyEvidence({ ...good, asked: [BOTH] }).outcome, 'fail');
  assert.equal(judgeAgyEvidence({ ...good, done: ['a completed', 'b completed', 'c failed', 'd completed'] }).outcome, 'fail');
  assert.equal(judgeAgyEvidence({ asked: [], done: [], files: [] }).outcome, 'unavailable');
  assert.equal(judgeAgyEvidence({ ...good, asked: ['touch allowed'] }).outcome, 'unavailable');
});

test('a result is kept per binary; a check that could not run is tried twice and never kept', async () => {
  const outcomes: AgyPolicyProbe['outcome'][] = ['unavailable', 'unavailable', 'unavailable', 'pass'];
  let runs = 0;
  const probe = async (): Promise<AgyPolicyProbe> => ({ outcome: outcomes[runs++] ?? 'fail' });
  const check = async (binaryId: string) => (await probeAgyPolicy({ command: '/agy', binaryId }, probe)).outcome;
  assert.deepEqual([await check('one'), await check('one'), await check('one'), runs], ['unavailable', 'pass', 'pass', 4]);
  assert.deepEqual([await check('two'), await check('two'), runs], ['fail', 'fail', 5]);
});

/** A guarded run of `conversationId`, in a home where that conversation created sub-agent KID with `folders`. */
async function openChat(conversationId: string, folders: string[] | null) {
  fs.writeFileSync(path.join(claudeHome, '.claude', 'settings.json'), '{}');
  const home = fs.mkdtempSync(path.join(root, 'home-'));
  const cliHome = path.join(home, '.gemini', 'antigravity-cli');
  const records = path.join(cliHome, 'brain', CHAT, '.system_generated', 'subagents');
  fs.mkdirSync(records, { recursive: true });
  const uris = folders?.map((name) => pathToFileURL(path.join(cliHome, name)).href);
  if (uris) fs.writeFileSync(path.join(records, `${KID}.json`), JSON.stringify({ workspaceUris: uris }));
  const opening = openAgyRunPolicy({ userId: 7, cwd: root, env: { HOME: home }, command: '/agy', binaryId: 'id', writer: undefined, conversationId,
    request: { permissionMode: 'plan' } }, { managedSettingsDir: path.join(root, 'none'), probe: async () => ({ outcome: 'pass' }),
    claudeEnv: () => ({ HOME: claudeHome, CLAUDE_CONFIG_DIR: path.join(claudeHome, '.claude'), PATH: '/usr/bin:/bin' }) });
  return { opening, runFolders: () => fs.readdirSync(cliHome).filter((name) => /^nassaj-policy-\d/u.test(name)) };
}
const [CHAT, KID] = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002'];

test('B-2165: a message to a sub-agent without the run\'s hooks is denied, to one with them allowed', async () => {
  for (const [folder, decision] of [['old', 'deny'], ['nassaj-policy-hooks', 'auto_approve']] as const) {
    const policy = (await (await openChat(CHAT, [folder])).opening)!;
    try {
      await policy.open({ conversationId: CHAT, prompt: 'hi', cancel() {} });
      const input = JSON.stringify({ hookEventName: 'PreToolUse', conversationId: CHAT, rootConversationId: CHAT, cwd: root, artifactDirectoryPath: root,
        toolCall: { id: '1', name: 'send_message', args: { Recipient: KID, Message: 'go on' } } });
      const hook = spawn('/bin/sh', [path.join(policy.env.NASSAJ_AGY_POLICY_DIR, 'ask')], { stdio: ['pipe', 'pipe', 'ignore'] });
      hook.stdin.end(input);
      const answer = JSON.parse(Buffer.concat(await hook.stdout.toArray()).toString('utf8'));
      assert.equal(answer.decision, decision, folder);
      if (decision === 'deny') assert.match(answer.reason, /Start a new sub-agent/u);
    } finally { policy.dispose(); }
  }
});

test('B-2165: a sub-agent without the hooks is not opened as a chat, and the refused run leaves nothing', async () => {
  const refused = await openChat(KID, ['old']);
  await assert.rejects(refused.opening, { name: 'AgyPolicyRefusal', code: 'agy_policy_unchecked_subagent' });
  assert.deepEqual(refused.runFolders(), []);
  for (const [conversation, folders] of [[KID, ['nassaj-policy-hooks']], [CHAT, ['old']], [KID, null]] as const) {
    const policy = await (await openChat(conversation, folders && [...folders])).opening;
    assert.equal(policy?.mode, 'plan', 'covered, a chat of its own, or no record');
    policy?.dispose();
  }
});
