/** ADR-280 R3: the relay's server name, and which calls the parity engine lets run without asking. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { createClaudeParityEngine } from '@/services/permission-parity/claude-parity-engine.js';
import { opencodeParityAdapter, splitMcpToolName } from '@/services/permission-parity/opencode-claude-tools.js';

import { freeOpenCodeRelayName, openCodeMcpNamesInUse, withOpenCodeRelayTools } from './opencode-relay.js';

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-relay-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));
const TOOLS = ['list_sessions', 'send_message'];

describe('the relay server name', () => {
  for (const configured of [[], ['nassaj_relay'], ['nassaj'], ['nassaj_relay_x'], ['nassaj.relay'], ['nassaj', 'nassaj-relay'],
    ['nassaj_relay', 'nassaj-relay_b', 'nassaj-relay-2']]) {
    it(`cannot be confused with ${JSON.stringify(configured)}, nor they with it`, () => {
      const name = freeOpenCodeRelayName(configured);
      const all = [...configured, name];
      for (const tool of TOOLS) assert.deepEqual(splitMcpToolName(`${name}_${tool}`, all), [{ server: name, tool }]);
      for (const own of configured) {
        const id = `${own.replace('.', '_')}_ask`;
        assert.deepEqual(splitMcpToolName(id, all), splitMcpToolName(id, configured), 'a member\'s tool is read as before');
      }
    });
  }

  it('reads every file OpenCode merges, comments and disabled servers included', () => {
    fs.writeFileSync(path.join(scratch, 'opencode.json'), '{ "mcp": { "off": { "enabled": false } } }');
    fs.writeFileSync(path.join(scratch, 'opencode.jsonc'), '{ // mine\n "mcp": { "nassaj_relay": {}, }, }');
    assert.deepEqual(openCodeMcpNamesInUse(scratch, '{"mcp":{"inline":{}}}')?.sort(), ['inline', 'nassaj_relay', 'off']);
    assert.ok(openCodeMcpNamesInUse(scratch, '{"mcp":{"servers":{"nested":{"disabled":true}}}}')?.includes('nested'));
    assert.deepEqual(openCodeMcpNamesInUse(path.join(scratch, 'none')), []);
    assert.equal(openCodeMcpNamesInUse(scratch, '{broken'), null);
  });
});

describe('the parity rule for the relay\'s two tools', () => {
  const home = path.join(scratch, 'home');
  const relay = { server: 'nassaj_relay', toolNames: TOOLS };
  const decide = async (mode: string, tool: string, permissions: object = {}, servers = ['nassaj_relay', 'mine']) => {
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ permissions }));
    const engine = createClaudeParityEngine({ userId: 7, cwd: scratch, home, permissionMode: mode, managedSettingsDir: path.join(scratch, 'managed'),
      claudeEnv: () => ({ HOME: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), PATH: '/usr/bin:/bin' }),
      adapter: withOpenCodeRelayTools(opencodeParityAdapter, relay) as never, mcpServers: servers });
    return (await engine.decideTool({ callId: 'c', tool, args: {} })).decision;
  };

  for (const mode of ['default', 'acceptEdits', 'plan', 'dontAsk', 'bypassPermissions']) {
    it(`${mode}: both run without asking; every other MCP tool is decided as before`, async () => {
      const others = { default: 'ask', acceptEdits: 'ask', plan: 'ask', dontAsk: 'deny', bypassPermissions: 'allow' }[mode];
      for (const tool of TOOLS) assert.equal(await decide(mode, `nassaj_relay_${tool}`), 'allow');
      assert.equal(await decide(mode, 'mine_send_message'), others);
      assert.equal(await decide(mode, 'nassaj_relay_delete_everything'), others, 'only the two names');
    });
  }

  it('a member\'s own deny or ask rule still wins, and an ambiguous name is still refused', async () => {
    assert.equal(await decide('default', 'nassaj_relay_send_message', { deny: ['mcp__nassaj_relay__send_message'] }), 'deny');
    assert.equal(await decide('default', 'nassaj_relay_send_message', { ask: ['mcp__nassaj_relay__send_message'] }), 'ask');
    assert.equal(await decide('default', 'nassaj_relay_send_message', {}, ['nassaj_relay', 'nassaj']), 'deny');
  });
});
