/**
 * ADR-280 §9 (T-2262): the relay's two tools run without a card on Codex and Antigravity, after the
 * member's hooks, deny rules and ask rules; nothing that only looks like them does. The same on the
 * real binaries: codex-claude-rules.real-cli.test.ts and agy-peer-relay.real-binary.test.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { agyParityAdapter } from '@/services/permission-parity/agy-claude-tools.js';
import { createClaudeParityEngine } from '@/services/permission-parity/claude-parity-engine.js';
import { codexParityAdapter } from '@/services/permission-parity/codex-claude-tools.js';
import { relayToolName, withRelayTools } from '@/services/permission-parity/relay-tool-allowance.js';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-allow-')));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const SERVER = 'nassaj-relay-0cfb047b_relay';
const TOOLS = ['list_sessions', 'send_message'];

type Judge = { mode: string; settings?: object };
const harnesses = {
  codex: {
    call: (server: string, tool: string) => ({ tool: `mcp__${server}__${tool}`, args: { input: {} } }),
    adapter: withRelayTools(codexParityAdapter, ({ tool }) => (TOOLS.some((name) => tool === relayToolName(name)) ? tool : null)),
    server: 'nassaj_relay', twins: ['nassaj_relay_evil', 'nassaj_relay_2', 'nassaj', 'files'],
  },
  antigravity: {
    call: (server: string, tool: string) => ({ tool: 'call_mcp_tool', args: { input: { args: { ServerName: server, ToolName: tool, Arguments: {} } } } }),
    adapter: withRelayTools(agyParityAdapter, ({ args }) => (args.input.args.ServerName === SERVER && TOOLS.includes(args.input.args.ToolName)
      ? relayToolName(args.input.args.ToolName) : null)),
    server: SERVER, twins: ['nassaj_relay', `${SERVER}_evil`, SERVER.replaceAll('-', '_'), ` ${SERVER}`],
  },
};

for (const [name, { call, adapter, server, twins }] of Object.entries(harnesses)) {
  const decide = async ({ mode, settings = {} }: Judge, own: string, tool: string) => {
    const home = fs.mkdtempSync(path.join(root, 'home-'));
    fs.mkdirSync(path.join(home, '.claude'));
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify(settings));
    const engine = createClaudeParityEngine({ userId: 7, cwd: root, home, permissionMode: mode, managedSettingsDir: path.join(root, 'managed'),
      claudeEnv: () => ({ HOME: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), PATH: '/usr/bin:/bin' }), adapter: adapter as never });
    return (await engine.decideTool({ callId: 'c', ...call(own, tool) })).decision;
  };
  const others: Record<string, string> = { default: 'ask', acceptEdits: 'ask', plan: 'ask', dontAsk: 'deny', bypassPermissions: 'allow' };

  describe(name, () => {
    for (const [mode, other] of Object.entries(others)) {
      it(`${mode}: exactly the two tools of this run's server run without asking`, async () => {
        for (const tool of TOOLS) assert.equal(await decide({ mode }, server, tool), 'allow', tool);
        assert.equal(await decide({ mode }, server, 'send_message_all'), other, 'a third tool');
        for (const twin of twins) assert.equal(await decide({ mode }, twin, 'send_message'), other, twin);
      });
    }

    it('a deny rule, an ask rule and a PreToolUse hook of the member decide first', async () => {
      const rule = relayToolName('send_message');
      for (const mode of ['default', 'bypassPermissions']) {
        assert.equal(await decide({ mode, settings: { permissions: { deny: [rule] } } }, server, 'send_message'), 'deny');
        assert.equal(await decide({ mode, settings: { permissions: { deny: ['mcp__nassaj_relay'] } } }, server, 'list_sessions'), 'deny', 'the whole server');
        assert.equal(await decide({ mode, settings: { permissions: { ask: [rule] } } }, server, 'send_message'), 'ask');
        const hooks = { PreToolUse: [{ matcher: rule, hooks: [{ type: 'command', command: 'exit 2' }] }] };
        assert.equal(await decide({ mode, settings: { hooks } }, server, 'send_message'), 'deny');
        assert.equal(await decide({ mode, settings: { hooks } }, server, 'list_sessions'), 'allow', 'the hook names the other tool');
      }
    });
  });
}
