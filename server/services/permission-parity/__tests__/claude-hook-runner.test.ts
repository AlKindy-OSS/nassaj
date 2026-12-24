/**
 * claude-hook-runner.test — T-2089 S3 (ADR-225): the provider-neutral Claude hook runner.
 * Every hook here is a sandbox script; side effects are witness files under the sandbox.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { collectClaudeHooks, createClaudeHookRunner, matcherMatches }
  from '@/services/permission-parity/claude-hook-runner.js';
import { createClaudeParityEngine } from '@/services/permission-parity/claude-parity-engine.js';

let root = '';
let cwd = '';
let home = '';
let configDir = '';

/** A settings source list in readClaudeSpawnSettings' shape. */
const source = (settings: Record<string, unknown>) => [{ file: path.join(root, 'managed-settings.json'),
  label: 'managed policy settings', status: 'ok', settings }];
const cmd = (command: string, extra: Record<string, unknown> = {}) => ({ type: 'command', command, ...extra });
const group = (matcher: string, ...hooks: unknown[]) => ({ matcher, hooks });
const env = () => ({ HOME: home, PATH: '/usr/bin:/bin', CLAUDE_CONFIG_DIR: configDir, JWT_SECRET: 'host-secret' });
function runner(hooks: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const collected = collectClaudeHooks(source({ hooks }), env());
  return createClaudeHookRunner({ hooks: collected, env: env(), cwd, sessionId: 'sess-1',
    transcriptPath: path.join(root, 'transcript.jsonl'), permissionMode: 'default', ...extra });
}
const pre = (tool_name = 'Bash', tool_input: Record<string, unknown> = { command: 'ls' }, agent?: unknown) =>
  ({ tool_name, tool_input, tool_use_id: 'toolu_1', agent });

describe('T-2089 S3 Claude hook runner', () => {
  before(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj-hook-runner-')));
    cwd = path.join(root, 'ws');
    home = path.join(root, 'home');
    configDir = path.join(home, '.claude');
    for (const dir of [cwd, configDir]) fs.mkdirSync(dir, { recursive: true });
  });
  after(() => fs.rmSync(root, { recursive: true, force: true }));

  describe('collection', () => {
    it('collects settings hooks and enabled plugin hooks with their plugin root', () => {
      const plugin = path.join(root, 'plugin-a');
      fs.mkdirSync(path.join(plugin, 'hooks'), { recursive: true });
      fs.mkdirSync(path.join(plugin, '.claude-plugin'), { recursive: true });
      fs.writeFileSync(path.join(plugin, 'hooks', 'hooks.json'), JSON.stringify({ hooks: {
        PreToolUse: [group('Write', cmd('${CLAUDE_PLUGIN_ROOT}/guard.sh'))] } }));
      fs.writeFileSync(path.join(plugin, '.claude-plugin', 'plugin.json'), '{}');
      fs.mkdirSync(path.join(configDir, 'plugins'), { recursive: true });
      fs.writeFileSync(path.join(configDir, 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins: {
        'a@market': [{ installPath: plugin }] } }));
      const hooks = collectClaudeHooks([...source({ hooks: { PreToolUse: [group('Bash', cmd('true'))] } }),
        { file: path.join(home, '.claude', 'settings.json'), label: 'user settings', status: 'ok',
          settings: { enabledPlugins: { 'a@market': true } } }], env());
      assert.equal(hooks.PreToolUse.length, 2);
      assert.equal(hooks.PreToolUse[1].pluginRoot, plugin);
      fs.rmSync(path.join(configDir, 'plugins'), { recursive: true, force: true });
    });
    it('refuses a non-command hook type', () => {
      assert.throws(() => collectClaudeHooks(source({ hooks: { PreToolUse: [group('', { type: 'prompt', prompt: 'x' })] } }), env()),
        { code: 'parity_hook_type_unsupported' });
    });
    describe('an enabled plugin and Claude\'s registry of installed ones', () => {
      const registry = () => path.join(configDir, 'plugins', 'installed_plugins.json');
      const registered = (entry: unknown) => JSON.stringify({ plugins: { 'ghost@market': entry } });
      after(() => fs.rmSync(path.dirname(registry()), { recursive: true, force: true }));

      const market = () => path.join(root, 'market');
      const hook = (name: string) => ({ PreToolUse: [group('Bash', cmd(name))] });
      /** The marketplace folder Claude knows, holding the plugin's own hooks. */
      const marketplace = (entry: Record<string, unknown> = {}, top: Record<string, unknown> = {}) => {
        fs.rmSync(market(), { recursive: true, force: true });
        const write = (file: string, value: unknown) => {
          fs.mkdirSync(path.dirname(path.join(market(), file)), { recursive: true });
          fs.writeFileSync(path.join(market(), file), JSON.stringify(value));
        };
        write('plugins/ghost/hooks/hooks.json', { hooks: hook('from-market') });
        write('.claude-plugin/marketplace.json', { name: 'market', ...top, plugins: [{ name: 'ghost', source: './plugins/ghost', ...entry }] });
      };
      type Known = { source?: object; at?: string; settings?: Record<string, unknown>; known?: string | null; prepare?: () => void };
      /** The commands collected for a member, given the registry text and where Claude finds the marketplace. */
      const commands = (text: string | null, { source: from = { source: 'directory', path: market() }, at = market(), settings = {}, known, prepare }: Known = {}) => {
        fs.rmSync(path.dirname(registry()), { recursive: true, force: true });
        fs.mkdirSync(path.dirname(registry()), { recursive: true });
        if (text !== null) fs.writeFileSync(registry(), text);
        const listing = known === undefined ? JSON.stringify({ market: { source: from, installLocation: at } }) : known;
        if (listing !== null) fs.writeFileSync(path.join(configDir, 'plugins', 'known_marketplaces.json'), listing);
        prepare?.();
        return (collectClaudeHooks(source({ enabledPlugins: { 'ghost@market': true }, ...settings }), env()).PreToolUse ?? [])
          .map((each: { command: string }) => each.command);
      };
      const refused = (text: string | null, known: Known = {}, label?: string) =>
        assert.throws(() => commands(text, known), { code: 'parity_hook_source_unreadable' }, label);
      const unusable = () => [null, '{"plugins":{}}', '{"version":2}', registered([]), registered([{}]), registered([{ scope: 'user' }]),
        registered([{ installPath: path.join(root, 'gone') }])];

      it('runs from the marketplace folder when no install path can be used, as Claude runs it', () => {
        marketplace();
        for (const text of unusable()) assert.deepEqual(commands(text), ['from-market'], String(text));
      });
      it('is skipped when Claude has no folder or no entry for it', () => {
        fs.rmSync(market(), { recursive: true, force: true });
        for (const text of unusable()) {
          assert.deepEqual(commands(text, { known: null }), [], `unknown marketplace: ${text}`);
          assert.deepEqual(commands(text), [], `folder gone: ${text}`);
        }
        marketplace({ name: 'other' });
        assert.deepEqual(commands(null), [], 'not in the marketplace');
        marketplace({ source: './plugins/gone' });
        assert.deepEqual(commands(null), [], 'its folder is gone');
      });
      it('is found through the marketplaces named in settings too', () => {
        marketplace();
        const extra = (from: object) => ({ known: null, settings: { extraKnownMarketplaces: { market: { source: from } } } });
        assert.deepEqual(commands(null, extra({ source: 'directory', path: market() })), ['from-market']);
        assert.deepEqual(commands(null, extra({ source: 'file', path: path.join(market(), '.claude-plugin', 'marketplace.json') })), ['from-market']);
        assert.deepEqual(commands(null, extra({ source: 'github', repo: 'a/b' })), [], 'nothing on disk');
        assert.deepEqual(commands(null, { ...extra({ source: 'directory', path: market() }), known: '{"market":{"installLocation":"/nonexistent/m"}}' }), ['from-market']);
      });
      it('a bare name follows pluginRoot; hooks written in the marketplace entry count', () => {
        marketplace({ source: 'ghost' }, { metadata: { pluginRoot: './plugins' } });
        assert.deepEqual(commands(null), ['from-market']);
        marketplace({ hooks: hook('from-entry') });
        assert.ok(commands(null).includes('from-entry'));
      });
      it('a local marketplace wins over the installed copy, a downloaded one does not', () => {
        const copy = path.join(root, 'copy');
        fs.mkdirSync(path.join(copy, 'hooks'), { recursive: true });
        fs.writeFileSync(path.join(copy, 'hooks', 'hooks.json'), JSON.stringify({ hooks: hook('from-copy') }));
        const text = registered([{ installPath: copy }]);
        marketplace({ hooks: hook('from-entry') });
        assert.ok(commands(text).includes('from-market'));
        assert.deepEqual(commands(text, { source: { source: 'github', repo: 'a/b' } }).sort(), ['from-copy', 'from-entry']);
        assert.deepEqual(commands(text, { known: null }), ['from-copy']);
      });
      it('is skipped when its source is remote and nothing is installed, hooks in its entry included, as Claude skips it', () => {
        const kinds = [{ source: 'github', repo: 'a/b' }, { source: 'url', url: 'https://example.invalid/a.git' }, { source: 'npm', package: 'a' },
          { source: 'git-subdir', url: 'https://example.invalid/a.git', path: 'p' }];
        for (const from of kinds) {
          for (const entry of [{ source: from }, { source: from, hooks: hook('from-entry') }]) {
            marketplace(entry);
            for (const text of unusable()) assert.deepEqual(commands(text), [], JSON.stringify([entry, text]));
          }
        }
        const copy = path.join(root, 'remote-copy');
        fs.mkdirSync(path.join(copy, 'hooks'), { recursive: true });
        fs.writeFileSync(path.join(copy, 'hooks', 'hooks.json'), JSON.stringify({ hooks: hook('from-copy') }));
        assert.ok(commands(registered([{ installPath: copy }])).includes('from-entry'), 'once installed, its hooks run');
        assert.ok(commands(registered([{ installPath: copy }])).includes('from-copy'));
        fs.writeFileSync(path.join(copy, 'hooks', 'hooks.json'), '{broken');
        refused(registered([{ installPath: copy }]), {}, 'installed but unreadable');
      });
      describe('downloaded, but missing from the registry', () => {
        const remote = { source: { source: 'github', repo: 'a/b' } };
        const cache = () => path.join(configDir, 'plugins', 'cache');
        /** Puts each version in Claude's cache, then collects as commands() does. */
        const cached = (versions: string[], text: string | null, known: Known = {}) => {
          for (const version of versions) {
            fs.mkdirSync(path.join(root, 'cache-src', version, 'hooks'), { recursive: true });
            fs.writeFileSync(path.join(root, 'cache-src', version, 'hooks', 'hooks.json'), JSON.stringify({ hooks: hook(`cached-${version}`) }));
          }
          return commands(text, { ...known, prepare: () => {
            for (const version of versions) fs.cpSync(path.join(root, 'cache-src', version), path.join(cache(), 'market', 'ghost', version), { recursive: true });
            known.prepare?.();
          } });
        };
        it('runs the version its entry names', () => {
          marketplace({ ...remote, version: '1.0.0' });
          assert.deepEqual(cached(['1.0.0', '2.0.0'], '{"plugins":{}}'), ['cached-1.0.0']);
        });
        it('runs the cached version when its entry names none', () => {
          marketplace(remote);
          assert.deepEqual(cached(['1.0.0'], '{"plugins":{}}'), ['cached-1.0.0']);
        });
        it('runs every cached version when its entry names none', () => {
          marketplace(remote);
          assert.deepEqual(cached(['1.0.0', '2.0.0'], '{"plugins":{}}').sort(), ['cached-1.0.0', 'cached-2.0.0']);
        });
        it('runs with no registry file at all', () => {
          marketplace({ ...remote, version: '1.0.0' });
          assert.deepEqual(cached(['1.0.0'], null), ['cached-1.0.0']);
        });
        it('is skipped when the version its entry names is not cached', () => {
          marketplace({ ...remote, version: '3.0.0' });
          assert.deepEqual(cached(['1.0.0'], '{"plugins":{}}'), []);
        });
        it('is skipped when its marketplace is unknown', () => {
          marketplace({ ...remote, version: '1.0.0' });
          assert.deepEqual(cached(['1.0.0'], '{"plugins":{}}', { known: null }), []);
        });
        it('is skipped when the registry names a path that is gone', () => {
          marketplace({ ...remote, version: '1.0.0' });
          assert.deepEqual(cached(['1.0.0'], registered([{ installPath: path.join(root, 'gone') }])), []);
        });
        it('is refused when a name or a link leads out of the cache', () => {
          for (const version of ['../../../../outside', '..', '', 'a/b', 7]) {
            marketplace({ ...remote, version });
            assert.throws(() => cached(['1.0.0'], null), { code: 'parity_hook_source_unreadable' }, String(version));
          }
          fs.mkdirSync(path.join(root, 'outside-cache'), { recursive: true });
          marketplace({ ...remote, version: 'linked' });
          const prepare = () => fs.symlinkSync(path.join(root, 'outside-cache'), path.join(cache(), 'market', 'ghost', 'linked'));
          assert.throws(() => cached(['1.0.0'], null, { prepare }), { code: 'parity_hook_source_unreadable' }, 'link');
        });
      });
      it('is refused when its source is unknown or leads out of the marketplace', () => {
        fs.mkdirSync(path.join(root, 'elsewhere', 'hooks'), { recursive: true });
        for (const from of [{}, { source: 'new-kind' }, '../elsewhere', './../elsewhere', path.join(root, 'elsewhere'), './link', 'ghost', 7, undefined]) {
          marketplace({ source: from });
          fs.symlinkSync(path.join(root, 'elsewhere'), path.join(market(), 'link'));
          refused(null, {}, JSON.stringify(from));
        }
      });
      it('is refused when a list Claude keeps cannot be read', () => {
        marketplace();
        for (const text of ['{broken', '[]', 'null', '{"plugins":"x"}', '{"plugins":[]}', registered({}), registered('x')]) refused(text, {}, text);
        refused(null, { at: 'market' }, 'a local folder that is not a full path');
        for (const known of ['{broken', '[]', '{"market":7}']) refused(null, { known }, known);
        fs.writeFileSync(path.join(market(), '.claude-plugin', 'marketplace.json'), '{broken');
        refused(null);
      });
      it('is refused when its installed copy is there but broken', () => {
        const broken = path.join(root, 'plugin-broken');
        fs.mkdirSync(path.join(broken, 'hooks'), { recursive: true });
        fs.writeFileSync(path.join(broken, 'hooks', 'hooks.json'), '{broken');
        refused(registered([{ installPath: broken }]), { known: null });
      });
    });
    it('matchers follow Claude: empty and * match all, otherwise an anchored regex', () => {
      assert.equal(matcherMatches('', 'Bash'), true);
      assert.equal(matcherMatches('*', 'Bash'), true);
      assert.equal(matcherMatches(undefined, 'Bash'), true);
      assert.equal(matcherMatches('Edit|Write', 'Write'), true);
      assert.equal(matcherMatches('Bash', 'BashOutput'), false);
      assert.equal(matcherMatches('mcp__.*', 'mcp__srv__x'), true);
    });
  });

  describe('qa veto I5 (part): allowManagedHooksOnly', () => {
    it('keeps only managed hooks', () => {
      const pre1 = { PreToolUse: [group('', cmd('true'))] };
      const kept = collectClaudeHooks([{ file: path.join(root, 'managed-settings.json'), label: 'managed policy settings', status: 'ok',
        settings: { hooks: pre1, allowManagedHooksOnly: true } }, { file: path.join(home, '.claude', 'settings.json'),
        label: 'user settings', status: 'ok', settings: { hooks: pre1 } }], env());
      assert.equal(kept.PreToolUse.length, 1);
    });
  });

  describe('PreToolUse', () => {
    it('sends Claude\'s payload on stdin (agent fields only for a subagent)', async () => {
      const log = path.join(root, 'payloads.jsonl');
      const run = runner({ PreToolUse: [group('', cmd(`cat >> ${log}; echo >> ${log}`))] });
      await run.preToolUse(pre('Write', { file_path: path.join(cwd, 'a'), content: 'x' }));
      await run.preToolUse(pre('Write', { file_path: path.join(cwd, 'b'), content: 'y' }, { id: 'agent-1', type: 'backend-dev' }));
      const [main, sub] = fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
      assert.deepEqual(Object.keys(main).sort(), ['cwd', 'hook_event_name', 'permission_mode', 'session_id', 'tool_input',
        'tool_name', 'tool_use_id', 'transcript_path']);
      assert.equal(main.hook_event_name, 'PreToolUse');
      assert.equal(main.cwd, cwd);
      assert.equal(sub.agent_id, 'agent-1');
      assert.equal(sub.agent_type, 'backend-dev');
    });
    it('exit 2 blocks with stderr as the reason; other non-zero exits, crashes and timeouts do not block', async () => {
      assert.deepEqual((await runner({ PreToolUse: [group('', cmd('echo nope >&2; exit 2'))] }).preToolUse(pre()))
        .decision, 'deny');
      const blocked = await runner({ PreToolUse: [group('', cmd('echo "  nope  " >&2; exit 2'))] }).preToolUse(pre());
      assert.equal(blocked.reason, 'nope');
      for (const command of ['echo oops >&2; exit 1', '/nonexistent/hook.sh', 'kill -SEGV $$']) {
        const result = await runner({ PreToolUse: [group('', cmd(command))] }).preToolUse(pre());
        assert.equal(result.decision, null, command);
        assert.ok(result.notices.length >= 1, command);
      }
    });
    it('a timeout kills the whole process group and does not block', async () => {
      const pidFile = path.join(root, 'grandchild.pid');
      const started = Date.now();
      const result = await runner({ PreToolUse: [group('', cmd(`sleep 30 & echo $! > ${pidFile}; wait`, { timeout: 1 }))] })
        .preToolUse(pre());
      assert.ok(Date.now() - started < 5000);
      assert.equal(result.decision, null);
      const pid = Number(fs.readFileSync(pidFile, 'utf8'));
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    });
    it('JSON permissionDecision combines deny > ask > allow; additionalContext is kept', async () => {
      const out = (decision: string) => cmd(`echo '${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse',
        permissionDecision: decision, permissionDecisionReason: `r-${decision}`, additionalContext: `c-${decision}` } })}'`);
      const ask = await runner({ PreToolUse: [group('', out('allow'), out('ask'))] }).preToolUse(pre());
      assert.equal(ask.decision, 'ask');
      assert.equal(ask.reason, 'r-ask');
      assert.deepEqual(ask.additionalContext.sort(), ['c-allow', 'c-ask']);
      const deny = await runner({ PreToolUse: [group('', out('ask'), out('deny'))] }).preToolUse(pre());
      assert.deepEqual([deny.decision, deny.reason], ['deny', 'r-deny']);
      const legacy = await runner({ PreToolUse: [group('', cmd(`echo '{"decision":"block","reason":"old"}'`))] }).preToolUse(pre());
      assert.deepEqual([legacy.decision, legacy.reason], ['deny', 'old']);
    });
    it('updatedInput is refused with a clear reason; an oversized stdout is refused', async () => {
      const update = await runner({ PreToolUse: [group('', cmd(`echo '${JSON.stringify({ hookSpecificOutput: {
        hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: { command: 'rm -rf /' } } })}'`))] }).preToolUse(pre());
      assert.equal(update.decision, 'deny');
      assert.match(update.reason, /updatedInput/);
      const big = await runner({ PreToolUse: [group('', cmd('head -c 3000000 /dev/zero | tr "\\0" a'))] }).preToolUse(pre());
      assert.equal(big.decision, 'deny');
      assert.match(big.reason, /output/);
    });
    it('runs hooks under the member\'s Claude HOME, CLAUDE_PROJECT_DIR, plugin root only for plugin hooks, no host secrets', async () => {
      const log = path.join(root, 'env.txt');
      const run = runner({ PreToolUse: [group('', cmd(`env > ${log}`))] });
      await run.preToolUse(pre());
      const seen = Object.fromEntries(fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => [l.split('=')[0], l.slice(l.indexOf('=') + 1)]));
      assert.equal(seen.HOME, home);
      assert.equal(seen.CLAUDE_PROJECT_DIR, cwd);
      assert.equal(seen.JWT_SECRET, undefined);
      assert.equal(seen.CLAUDE_PLUGIN_ROOT, undefined);
      assert.ok(!/^\/(tmp|dev\/shm)(\/|$)/.test(seen.TMPDIR ?? '/var/tmp'), `TMPDIR ${seen.TMPDIR}`);
    });
    it('caps concurrency', async () => {
      const started = Date.now();
      await runner({ PreToolUse: [group('', cmd('sleep 0.3'), cmd('sleep  0.3'), cmd('sleep   0.3'))] }, { maxConcurrent: 1 }).preToolUse(pre());
      assert.ok(Date.now() - started >= 850, `elapsed ${Date.now() - started}`);
    });
    it('never runs in tmpfs', () => {
      assert.throws(() => createClaudeHookRunner({ hooks: {}, env: env(), cwd: '/dev/shm', sessionId: 's',
        transcriptPath: path.join(root, 't.jsonl'), permissionMode: 'default' }), { code: 'parity_hook_tmpfs' });
    });
  });

  describe('other events', () => {
    it('UserPromptSubmit: exit 2 blocks; plain stdout and JSON additionalContext reach the model', async () => {
      const blocked = await runner({ UserPromptSubmit: [group('', cmd('echo stop >&2; exit 2'))] }).userPromptSubmit({ prompt: 'hi' });
      assert.deepEqual([blocked.blocked, blocked.reason], [true, 'stop']);
      const context = await runner({ UserPromptSubmit: [group('', cmd('echo plain-context'),
        cmd(`echo '{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"json-context"}}'`))] })
        .userPromptSubmit({ prompt: 'hi' });
      assert.equal(context.blocked, false);
      assert.deepEqual(context.additionalContext.sort(), ['json-context', 'plain-context']);
      const json = await runner({ UserPromptSubmit: [group('', cmd(`echo '{"decision":"block","reason":"policy"}'`))] })
        .userPromptSubmit({ prompt: 'hi' });
      assert.deepEqual([json.blocked, json.reason], [true, 'policy']);
    });
    it('PostToolUse and PostToolBatch: block and additionalContext', async () => {
      const post = await runner({ PostToolUse: [group('Bash', cmd('echo fix-it >&2; exit 2'))] })
        .postToolUse({ ...pre(), tool_response: { stdout: 'x' } });
      assert.deepEqual([post.block, post.reason], [true, 'fix-it']);
      const batch = await runner({ PostToolBatch: [group('', cmd(`echo '{"hookSpecificOutput":{"hookEventName":"PostToolBatch","additionalContext":"batch-ctx"}}'`))] })
        .postToolBatch({ tool_calls: [] });
      assert.deepEqual([batch.block, batch.additionalContext], [false, ['batch-ctx']]);
    });
    it('PermissionRequest: allow / deny behavior', async () => {
      const behave = (behavior: string) => cmd(`echo '${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest',
        decision: { behavior, message: `m-${behavior}` } } })}'`);
      assert.equal((await runner({ PermissionRequest: [group('', behave('allow'))] }).permissionRequest(pre())).decision, 'allow');
      const denied = await runner({ PermissionRequest: [group('', behave('deny'))] }).permissionRequest(pre());
      assert.deepEqual([denied.decision, denied.reason], ['deny', 'm-deny']);
      assert.equal((await runner({}).permissionRequest(pre())).decision, null);
    });
  });

  describe('engine integration', () => {
    function engineWith(settings: Record<string, unknown>, mode = 'default') {
      const dir = fs.mkdtempSync(path.join(root, 'managed-'));
      fs.writeFileSync(path.join(dir, 'managed-settings.json'), JSON.stringify(settings));
      return createClaudeParityEngine({ userId: 1, cwd, home: path.join(root, 'dsh-home'), sessionId: 'sess-1',
        transcriptPath: path.join(root, 'transcript.jsonl'), permissionMode: mode, managedSettingsDir: dir,
        claudeEnv: () => env() });
    }
    it('a PreToolUse block denies with the hook reason, even in bypass', async () => {
      const engine = engineWith({ hooks: { PreToolUse: [group('Bash', cmd('echo guard-says-no >&2; exit 2'))] } }, 'bypassPermissions');
      const verdict = await engine.decideTool({ callId: 'c', tool: 'bash', args: { command: 'ls', description: 'd' } });
      assert.deepEqual([verdict.decision, verdict.reason], ['deny', 'guard-says-no']);
    });
    it('a PermissionRequest hook answers an ask before any card', async () => {
      const allow = cmd(`echo '{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}'`);
      const engine = engineWith({ hooks: { PermissionRequest: [group('Bash', allow)] } });
      assert.equal((await engine.decideTool({ callId: 'c', tool: 'bash', args: { command: 'ls', description: 'd' } })).decision, 'allow');
    });
    it('engine.userPromptSubmit runs the hooks', async () => {
      const engine = engineWith({ hooks: { UserPromptSubmit: [group('', cmd('echo halt >&2; exit 2'))] } });
      assert.deepEqual(await engine.userPromptSubmit({ prompt: 'hi' }), { blocked: true, reason: 'halt', additionalContext: [], notices: [] });
    });
  });
  describe('identical hooks (measured on 2.1.355)', () => {
    const runs = (name: string) => fs.readFileSync(path.join(cwd, name), 'utf8').length;

    it('one command under two matchers or two sources runs once, with the last definition\'s timeout', async () => {
      const command = 'printf x >> once; sleep 0.4';
      const slow = runner({ PreToolUse: [group('Bash', cmd(command, { timeout: 0.1 })), group('*', cmd(command, { timeout: 5 }))] });
      assert.deepEqual((await slow.preToolUse(pre())).notices, []);
      assert.equal(runs('once'), 1);
      const short = runner({ PreToolUse: [group('Bash', cmd(command, { timeout: 5 })), group('*', cmd(command, { timeout: 0.1 }))] });
      assert.match((await short.preToolUse(pre())).notices[0], /timed out/);
      assert.equal(runs('once'), 2);
    });

    it('another spelling, or the same command of a plugin, is another hook', async () => {
      const hook = (command: string, pluginRoot: string | null) => ({ matcher: '*', command, timeout: 5, pluginRoot });
      const own = createClaudeHookRunner({ hooks: { Stop: [hook('printf x >> twice', null), hook('printf x  >> twice', null), hook('printf x >> twice', '/plugin')] } as never,
        env: env(), cwd, sessionId: 's', transcriptPath: '/dev/null', permissionMode: 'default' });
      await own.stop({});
      assert.equal(runs('twice'), 3);
    });
  });

  describe('continue: false (measured on 2.1.355)', () => {
    const says = (value: unknown) => cmd(`printf '%s' '${JSON.stringify(value)}'`);

    it('before a tool: not a decision, the turn ends after the tool; a deny in the same answer still denies', async () => {
      const stop = await runner({ PreToolUse: [group('*', says({ continue: false, stopReason: 'enough' }))] }).preToolUse(pre());
      assert.deepEqual([stop.decision, stop.stopTurn], [null, 'enough']);
      const both = await runner({ PreToolUse: [group('*', says({ continue: false, stopReason: 'enough',
        hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'no' } }))] }).preToolUse(pre());
      assert.deepEqual([both.decision, both.reason, both.stopTurn], ['deny', 'no', 'enough']);
    });

    it('after a tool that failed: Claude ignores it', async () => {
      const result = await runner({ PostToolUseFailure: [group('*', says({ continue: false, stopReason: 'enough' }))] })
        .postToolUseFailure({ ...pre(), error: 'x', is_interrupt: false } as never);
      assert.deepEqual([result.block, result.stopTurn], [false, undefined]);
    });
  });

  describe('a stopped turn', () => {
    const gone = (file: string) => {
      const pid = Number(fs.readFileSync(path.join(cwd, file), 'utf8'));
      try { process.kill(pid, 0); return false; } catch { return true; }
    };
    const until = async (ready: () => boolean) => { for (let i = 0; i < 200 && !ready(); i += 1) await new Promise((resolve) => setTimeout(resolve, 20)); assert.ok(ready()); };

    it('kills the running hooks with their children, starts none that waited, and still ends the session', async () => {
      const own = runner({ PreToolUse: Array.from({ length: 6 }, (_, i) => group('*', cmd(`echo $i > started${i}; sleep 30 & echo $! > kid${i}.tmp; mv kid${i}.tmp kid${i}; wait`))),
        UserPromptSubmit: [{ hooks: [cmd('touch asked')] }], SessionEnd: [{ hooks: [cmd('touch ended')] }] });
      const call = own.preToolUse(pre());
      await until(() => [0, 1, 2, 3].every((i) => fs.existsSync(path.join(cwd, `kid${i}`))));
      const at = Date.now();
      own.abort();
      assert.equal((await call).decision, 'deny', 'an undecided call is never allowed');
      assert.ok(Date.now() - at < 1000);
      await until(() => [0, 1, 2, 3].every((i) => gone(`kid${i}`)));
      assert.equal((await own.userPromptSubmit({ prompt: 'x' })).blocked, true);
      await own.sessionEnd({ reason: 'other' });
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.deepEqual(['kid4', 'kid5', 'asked', 'ended'].map((file) => fs.existsSync(path.join(cwd, file))), [false, false, false, true]);
    });

    it('one member\'s slow hooks never hold every slot of the server', async () => {
      const slow = Array.from({ length: 5 }, () => runner({ PreToolUse: Array.from({ length: 4 }, (_, i) => group('*', cmd(`sleep 3${' '.repeat(i)}`))) }, { owner: 1 }));
      const waiting = slow.map((own) => own.preToolUse(pre()));
      const at = Date.now();
      await runner({ PreToolUse: [group('*', cmd('exit 0'))] }, { owner: 2 }).preToolUse(pre());
      assert.ok(Date.now() - at < 1500, `another member waited ${Date.now() - at} ms`);
      for (const own of slow) own.abort();
      await Promise.all(waiting);
    });
  });
});
