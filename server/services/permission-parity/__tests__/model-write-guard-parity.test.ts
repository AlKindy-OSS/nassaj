/**
 * T-1801 M6 (ADR-236 §6, R5): on the OpenCode and dsh path the write guard runs in-server, before
 * Claude's rules and modes (bypassPermissions and an allow rule included), and the tagged Claude
 * PreToolUse entry does not run there. Every home is a temp dir under /var/tmp.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { createClaudeParityEngine } from '@/services/permission-parity/claude-parity-engine.js';
import { opencodeParityAdapter } from '@/services/permission-parity/opencode-claude-tools.js';
import { markerText } from '@/services/model-redaction/marker-text.js';

type Row = Record<string, any>;
const root = fs.realpathSync(fs.mkdtempSync(path.join('/var/tmp', 'm6-parity-')));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const cwd = path.join(root, 'ws');
const home = path.join(root, 'oc-home');
const claudeHome = path.join(root, 'claude-home');
const hostFp = path.join(claudeHome, '.config/nassaj/redaction/host.fp');
for (const dir of [cwd, home, path.dirname(hostFp)]) fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(hostFp, 'x');
const MARK = `${markerText('github-token', 1)}`;

function engine(mode: string, settings: Row = {}, adapter: Row | null = opencodeParityAdapter) {
  const managed = fs.mkdtempSync(path.join(root, 'managed-'));
  fs.writeFileSync(path.join(managed, 'managed-settings.json'), JSON.stringify(settings));
  return createClaudeParityEngine({ userId: 1, cwd, home, sessionId: 's', transcriptPath: path.join(root, 't.jsonl'), permissionMode: mode,
    managedSettingsDir: managed, claudeEnv: () => ({ HOME: claudeHome, PATH: '/usr/bin:/bin' }), ...(adapter ? { adapter } : {}) });
}
let seq = 0;
const decide = (eng: Row, tool: string, args: Row) => eng.decideTool({ callId: `c${(seq += 1)}`, sessionID: 'ses', tool, args });

describe('T-1801 M6 write guard on the parity path', () => {
  it('OpenCode write/edit/bash with a marker are denied, even in bypassPermissions with an allow rule', async () => {
    const eng = engine('bypassPermissions', { permissions: { allow: ['Write', 'Edit', 'Bash'] } });
    for (const [tool, args] of [
      ['write', { filePath: '.env', content: `TOKEN=${MARK}\n` }],
      ['edit', { filePath: '.env', oldString: 'TOKEN=', newString: `TOKEN=${MARK}` }],
      ['bash', { command: `sed -i 's/x/${MARK}/' .env`, description: 'u' }],
    ] as const) {
      const verdict = await decide(eng, tool, args);
      assert.equal(verdict.decision, 'deny', tool);
      assert.match(verdict.reason, /model-redaction guard/);
    }
  });

  it('removing the deployed host set is denied; an ordinary write is allowed', async () => {
    const eng = engine('bypassPermissions');
    const denied = await decide(eng, 'bash', { command: `rm ${hostFp}`, description: 'u' });
    assert.equal(denied.decision, 'deny');
    assert.match(denied.reason, /deployed copy/);
    assert.equal((await decide(eng, 'write', { filePath: 'notes.md', content: 'the value is redacted' })).decision, 'allow');
  });

  it('T1: a relative path is resolved against the bash workdir', async () => {
    const eng = engine('bypassPermissions');
    const verdict = await decide(eng, 'bash', { command: 'rm host.fp', workdir: path.dirname(hostFp), description: 'u' });
    assert.equal(verdict.decision, 'deny');
    assert.match(verdict.reason, /model-redaction guard/);
  });

  it('T1: dsh `~` and workdir are the harness HOME (bashCwd), not the Claude HOME', async () => {
    fs.symlinkSync(path.dirname(hostFp), path.join(home, 'w'));
    const eng = engine('bypassPermissions', {}, null);
    const verdict = await decide(eng, 'bash', { command: 'rm host.fp', workdir: '~/w', description: 'u' });
    assert.equal(verdict.decision, 'deny');
    assert.match(verdict.reason, /model-redaction guard/);
  });

  it('dsh (default adapter): a marker write is denied', async () => {
    const eng = engine('bypassPermissions', {}, null);
    const verdict = await decide(eng, 'write', { file_path: '.env', content: `A=${MARK}` });
    assert.equal(verdict.decision, 'deny');
  });

  it('the tagged Claude PreToolUse entry does not run here (the rule runs in-server instead)', async () => {
    const witness = path.join(root, 'pre-ran');
    const eng = engine('bypassPermissions', { hooks: { PreToolUse: [{ matcher: '*', hooks: [
      { type: 'command', command: `touch ${witness}; exit 2 # nassaj-service-gate:secret-redact` }] }] } });
    assert.equal((await decide(eng, 'write', { filePath: 'ok.txt', content: 'fine' })).decision, 'allow');
    assert.equal(fs.existsSync(witness), false);
  });
});
