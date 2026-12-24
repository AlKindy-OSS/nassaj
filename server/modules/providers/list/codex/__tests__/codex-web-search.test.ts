/**
 * ADR-275 S9a (T-2261): Codex's own web search fires no hook, so it is on only when Claude would
 * run both WebSearch and WebFetch (Codex's live search also opens pages) in this turn without asking. Owner acceptance:
 * «إذا كان البحث يحتاج إذني في كلود فلا يعمل في Codex دون إذن».
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import { CODEX_MEMBER_EVENTS } from '@/services/permission-parity/codex-member-hooks.js';
import { codexEventHookKey } from '@/services/permission-parity/codex-policy-flags.js';

import { openCodexRunPolicy } from '../codex-run-policy.js';
import { codexTurnWebSearch, codexWebSearchNotice } from '../codex-web-search.js';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 's9a-')));
const HOME = process.env.HOME;
process.env.HOME = root;
after(() => { process.env.HOME = HOME; fs.rmSync(root, { recursive: true, force: true }); });

type Claude = { mode: string; permissions?: object; hooks?: object; disallowedTools?: string[]; unattended?: boolean };
let members = 0;

/** The search verdict of the real run policy of a throwaway member. */
async function search({ mode, permissions = {}, hooks, disallowedTools = [], unattended }: Claude) {
  const home = path.join(root, `m${members += 1}`);
  for (const dir of ['.claude', 'managed', 'codex']) fs.mkdirSync(path.join(home, dir), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ permissions, ...(hooks ? { hooks } : {}) }));
  const policy = await openCodexRunPolicy({
    identity: { executablePath: '/codex' }, userId: 7, cwd: home, env: { HOME: home }, codexHome: path.join(home, 'codex'),
    request: { permissionMode: mode, toolsSettings: { disallowedTools } }, unattended,
  }, {
    claudeEnv: () => ({ HOME: home, PATH: '/usr/bin:/bin' }), managedSettingsDir: path.join(home, 'managed'),
    // A Codex that installs every member event, as the real check reports a supported release.
    probe: async () => ({ outcome: 'pass', trust: ['k', ...CODEX_MEMBER_EVENTS.map(codexEventHookKey)].map((key) => ({ key, hash: `sha256:${'a'.repeat(64)}` })) }),
  });
  try { return codexTurnWebSearch(policy, false); } finally { policy?.end(); }
}
const hook = (matcher: string | undefined, command = 'exit 0') => [{ ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command }] }];
const ON = { webSearchEnabled: true, webSearchMode: 'live' };
const OFF = { webSearchEnabled: false, webSearchMode: 'disabled' };

test('search is on where Claude searches without asking', async () => {
  const allow = { allow: ['WebSearch', 'WebFetch'] };
  const cases: Claude[] = [
    { mode: 'bypassPermissions' }, { mode: 'default', permissions: allow }, { mode: 'acceptEdits', permissions: allow },
    { mode: 'dontAsk', permissions: allow }, { mode: 'plan', permissions: allow }, { mode: 'default', permissions: allow, unattended: true },
    { mode: 'bypassPermissions', permissions: { deny: ['Bash(ls:*)', 'Read(secret/**)'] } },
    { mode: 'bypassPermissions', hooks: { PreToolUse: hook('Bash'), PostToolUse: hook('Edit|Write'), UserPromptSubmit: hook(undefined) } },
    { mode: 'bypassPermissions', hooks: { PostToolUse: hook('*', 'exit 0 # nassaj-service-gate:secret-redact') } },
  ];
  for (const input of cases) {
    assert.deepEqual(await search(input), { options: ON, reason: null }, JSON.stringify(input));
  }
});

test('search is off where Claude asks, forbids it, or would run a hook on it', async () => {
  const allow = { allow: ['WebSearch', 'WebFetch'] };
  const cases: Array<[Claude, string]> = [
    [{ mode: 'default' }, 'asks'], [{ mode: 'acceptEdits' }, 'asks'], [{ mode: 'auto' }, 'asks'], [{ mode: 'dontAsk' }, 'asks'],
    [{ mode: 'default', permissions: { allow: ['WebFetch'] } }, 'asks'],
    [{ mode: 'default', permissions: { allow: ['WebSearch'] } }, 'asks'],
    [{ mode: 'default', permissions: { allow: ['WebSearch', 'WebFetch(domain:example.com)'] } }, 'asks'],
    [{ mode: 'bypassPermissions', permissions: { deny: ['Bash(ls:*)', 'WebFetch'] } }, 'denied'],
    [{ mode: 'bypassPermissions', permissions: { deny: ['WebFetch(domain:example.com)'] } }, 'denied'],
    [{ mode: 'default', permissions: { ...allow, deny: ['WebFetch(domain:*.example.com)'] } }, 'denied'],
    [{ mode: 'bypassPermissions', permissions: { ask: ['WebFetch'] } }, 'asks'],
    [{ mode: 'bypassPermissions', permissions: { ask: ['WebFetch(domain:example.com)'] } }, 'asks'],
    [{ mode: 'bypassPermissions', disallowedTools: ['WebFetch'] }, 'denied'],
    [{ mode: 'bypassPermissions', hooks: { PreToolUse: hook('WebFetch') } }, 'hook'],
    [{ mode: 'default', permissions: allow, hooks: { PostToolUse: hook('WebFetch|Edit') } }, 'hook'],
    [{ mode: 'bypassPermissions', unattended: true }, 'asks'],
    [{ mode: 'bypassPermissions', permissions: { ask: ['WebSearch'] } }, 'asks'],
    [{ mode: 'plan' }, 'asks'],
    [{ mode: 'bypassPermissions', permissions: { deny: ['WebSearch'], ...allow } }, 'denied'],
    [{ mode: 'bypassPermissions', disallowedTools: ['WebSearch'] }, 'denied'],
    [{ mode: 'bypassPermissions', hooks: { PreToolUse: hook('WebSearch') } }, 'hook'],
    [{ mode: 'bypassPermissions', hooks: { PreToolUse: hook(undefined) } }, 'hook'],
    [{ mode: 'default', permissions: allow, hooks: { PostToolUse: hook('Web.*') } }, 'hook'],
    [{ mode: 'default', permissions: allow, hooks: { PostToolBatch: hook(undefined) } }, 'hook'],
  ];
  for (const [input, reason] of cases) {
    assert.deepEqual(await search(input), { options: OFF, reason }, JSON.stringify(input));
  }
});

test('anything uncertain is off: no policy, a broken verdict, a local model', () => {
  assert.deepEqual(codexTurnWebSearch(null, false), { options: OFF, reason: 'unchecked' });
  assert.deepEqual(codexTurnWebSearch({ webSearch: () => { throw new Error('x'); } }, false), { options: OFF, reason: 'unchecked' });
  assert.deepEqual(codexTurnWebSearch({ webSearch: () => ({ unasked: true, reason: null }) }, true), { options: OFF, reason: null });
});

test('the member is told once per conversation why it is off, in Arabic and English', () => {
  const first = codexWebSearchNotice('chat-1', 'asks');
  assert.match(first ?? '', /البحث في الويب.*Web search is off in Codex.*WebSearch and WebFetch/su);
  assert.equal(first?.includes('\n'), false, 'one line for the UI');
  assert.equal(codexWebSearchNotice('chat-1', 'asks'), null, 'not on every turn');
  assert.match(codexWebSearchNotice('chat-1', 'denied') ?? '', /Web search/u, 'a new reason is news');
  assert.ok(codexWebSearchNotice('chat-2', 'asks'));
  assert.equal(codexWebSearchNotice('chat-3', null), null);
  assert.equal(codexWebSearchNotice(null, 'asks'), null, 'no conversation yet: said when it has an id');
});
