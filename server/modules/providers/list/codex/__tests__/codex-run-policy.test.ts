/** ADR-275 S6a (T-2261): which Codex runs are guarded, refused or left alone, and with what text. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import { codexEventHookKey } from '@/services/permission-parity/codex-policy-flags.js';

import { openCodexRunPolicy, type CodexRunPolicyInput } from '../codex-run-policy.js';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 's6-run-')));
const HOME = process.env.HOME;
process.env.HOME = root;
after(() => { process.env.HOME = HOME; fs.rmSync(root, { recursive: true, force: true }); });

type Input = {
  mode: string; deny?: string[]; ask?: string[]; hooks?: object; settings?: string; disallowedTools?: string[];
  outcome?: 'pass' | 'fail' | 'unavailable'; transport?: 'sdk'; transportReason?: CodexRunPolicyInput['transportReason'];
  trust?: typeof TRUST; notices?: string[]; unattended?: boolean;
};
const TRUST = [{ key: 'k', hash: `sha256:${'a'.repeat(64)}` }];
let members = 0;

/** The real run policy of a throwaway member, with a stand-in for the Codex check. */
function open(input: Input) {
  const home = path.join(root, `m${members += 1}`);
  for (const dir of ['.claude', 'managed', 'codex']) fs.mkdirSync(path.join(home, dir), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), input.settings
    ?? JSON.stringify({ permissions: { deny: input.deny ?? [], ask: input.ask ?? [] }, ...(input.hooks ? { hooks: input.hooks } : {}) }));
  const outcome = input.outcome ?? 'pass';
  return openCodexRunPolicy({
    identity: { executablePath: '/codex' }, userId: 7, cwd: home, env: { HOME: home, SHELL: '/bin/bash' }, codexHome: path.join(home, 'codex'),
    request: { permissionMode: input.mode, toolsSettings: { disallowedTools: input.disallowedTools ?? [] } },
    notice: (text: string) => { input.notices?.push(text); }, unattended: input.unattended, transport: input.transport, transportReason: input.transportReason,
  }, {
    claudeEnv: () => ({ HOME: home, PATH: '/usr/bin:/bin' }), managedSettingsDir: path.join(home, 'managed'),
    probe: async () => ({ outcome, trust: outcome === 'pass' ? input.trust ?? TRUST : [] }),
  });
}
const refused = (wanted: string, text: RegExp) => (error: { code?: string; message: string }) => error.code === wanted && text.test(error.message);

test('bypass with no rule needs no check: an old Codex or the earlier transport still runs', async () => {
  const mode = 'bypassPermissions';
  assert.equal(await open({ mode, outcome: 'fail' }), null);
  assert.equal(await open({ mode, outcome: 'unavailable' }), null);
  assert.equal(await open({ mode, transport: 'sdk' }), null);
  const guarded = await open({ mode });
  assert.equal(guarded?.unrestricted, true);
  guarded?.end();
});

test('a deny rule, an ask rule, a Claude hook, a blocked tool or an asking mode must be guarded', async () => {
  const hooks = { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'exit 0' }] }] };
  for (const input of [{ mode: 'default' }, { mode: 'acceptEdits' }, { deny: ['Bash(ls:*)'] }, { ask: ['Bash(ls:*)'] }, { hooks }, { disallowedTools: ['WebSearch'] }]) {
    const request = { mode: 'bypassPermissions', ...input };
    await assert.rejects(open({ ...request, outcome: 'fail' }), refused('codex_policy_update_required', /حدّث Codex من الإعدادات.*Update Codex in Settings/su));
    await assert.rejects(open({ ...request, outcome: 'unavailable' }), refused('codex_policy_check_unavailable', /أعد المحاولة بعد قليل.*Try again/su));
    await assert.rejects(open({ ...request, transport: 'sdk' }), refused('codex_policy_transport', /مطفأ.*The owner can turn it on in Settings/su));
  }
  await assert.rejects(open({ mode: 'default', transport: 'sdk', transportReason: 'release_unverified' }), refused('codex_policy_update_required', /Update Codex/u));
});

test('bypass with a hook on messages never runs where that hook cannot: the refusal names the hook', async () => {
  const hooks = { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'exit 2' }] }] };
  const run = { mode: 'bypassPermissions', hooks };
  await assert.rejects(open({ ...run, transport: 'sdk' }), refused('codex_policy_transport', /UserPromptSubmit.*\n?.*UserPromptSubmit/su));
  await assert.rejects(open({ ...run, outcome: 'fail' }), refused('codex_policy_update_required', /UserPromptSubmit/u));
  await assert.rejects(open({ ...run, outcome: 'unavailable' }), refused('codex_policy_check_unavailable', /UserPromptSubmit/u));
  await assert.rejects(open(run), refused('codex_policy_update_required', /UserPromptSubmit/u), 'this Codex did not trust the hook');
  const guarded = await open({ ...run, trust: [...TRUST, { key: codexEventHookKey('UserPromptSubmit'), hash: TRUST[0].hash }] });
  assert.equal(guarded?.unrestricted, false, 'nor may it fall back to the earlier transport');
  guarded?.end();
});

test('bypass whose hooks can stop or continue the work never runs without them; for the others the member gets one line', async () => {
  const hook = [{ hooks: [{ type: 'command', command: 'exit 0' }] }];
  const ways = [[{ transport: 'sdk' }, 'codex_policy_transport'], [{ outcome: 'fail' }, 'codex_policy_update_required'], [{ outcome: 'unavailable' }, 'codex_policy_check_unavailable']] as const;
  for (const event of ['PreToolUse', 'Stop', 'SubagentStop', 'PostToolUse']) {
    const run = { mode: 'bypassPermissions', hooks: { [event]: hook, SessionEnd: hook } };
    for (const [way, code] of ways) {
      await assert.rejects(open({ ...run, ...way }), (error: any) => error.code === code && error.message.includes(event) && !error.message.includes('SessionEnd'), `${event} ${code}`);
    }
  }
  for (const event of ['Stop', 'SubagentStop', 'PostToolUse']) {
    await assert.rejects(open({ mode: 'bypassPermissions', hooks: { [event]: hook } }), refused('codex_policy_update_required', new RegExp(event, 'u')), 'this Codex did not install it');
    const guarded = await open({ mode: 'bypassPermissions', hooks: { [event]: hook }, trust: [...TRUST, { key: codexEventHookKey(event), hash: TRUST[0].hash }] });
    assert.equal(guarded?.unrestricted, false);
    assert.throws(() => { throw guarded?.lateRefusal(new Error('x')); }, refused('codex_policy_check_unavailable', new RegExp(event, 'u')));
    guarded?.end();
  }
  const rest = { mode: 'bypassPermissions', hooks: { SessionStart: hook, SessionEnd: hook } };
  for (const [way] of ways) {
    const notices: string[] = [];
    assert.equal(await open({ ...rest, ...way, notices }), null);
    assert.equal(notices.length, 1);
    assert.match(notices[0], /SessionStart, SessionEnd.* \/ .*SessionStart, SessionEnd/u);
  }
  const notices: string[] = [];
  const late = await open({ ...rest, notices, trust: [...TRUST, { key: codexEventHookKey('SessionStart'), hash: TRUST[0].hash }] });
  assert.deepEqual([late?.unrestricted, notices.length], [true, 0]);
  late?.ranUnguarded();
  late?.end();
  assert.equal(notices.length, 1, 'the App Server failed before the turn');
  const none: string[] = [];
  for (const [way] of ways) assert.equal(await open({ mode: 'bypassPermissions', ...way, notices: none }), null);
  (await open({ mode: 'bypassPermissions', hooks: { Stop: hook, SessionEnd: hook }, unattended: true, notices: none }))?.end();
  assert.deepEqual(none, []);
});

test('rules that cannot be read refuse the run', async () => {
  await assert.rejects(open({ mode: 'default', settings: '{broken' }), refused('codex_policy_rules_unavailable', /could not be read/u));
});

test('one run cannot change what the next one is started with, and leaves nothing behind', async () => {
  const first = await open({ mode: 'default' });
  assert.ok(first);
  const before = { ...first.expectedHook };
  first.expectedHook.hash = 'changed';
  first.end();
  const second = await open({ mode: 'default' });
  assert.ok(second);
  assert.deepEqual(second.expectedHook, before);
  second.end();
  assert.equal(fs.existsSync(second.env.NASSAJ_CODEX_POLICY_SOCKET), false);
});
