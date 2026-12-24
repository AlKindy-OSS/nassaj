/**
 * T-2255 (ADR-276 W4): the parity engine on Windows. `process.platform` is imitated; names with a backslash are
 * tested as text here and with real files by desktop/windows-opencode.test.mjs on the Windows runner.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { createClaudeParityEngine } from '@/services/permission-parity/claude-parity-engine.js';
import { assertPlainPaths, opencodeParityAdapter } from '@/services/permission-parity/opencode-claude-tools.js';
import { opencode2ParityAdapter } from '@/services/permission-parity/opencode2-claude-tools.js';
import { formsMatch, pathMatchers } from '@/services/permission-parity/path-rule-match.js';

type Row = Record<string, any>;
const platform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
let root = '';
let cwd = '';

function engine(mode: string, permissions: Row = {}, adapter: Row = opencodeParityAdapter) {
  const managed = fs.mkdtempSync(path.join(root, 'managed-'));
  fs.writeFileSync(path.join(managed, 'managed-settings.json'), JSON.stringify({ permissions }));
  return createClaudeParityEngine({ userId: 1, cwd, home: root, permissionMode: mode, managedSettingsDir: managed,
    claudeEnv: () => ({ HOME: root }), adapter } as never);
}
const decide = (eng: Row, tool: string, args: Row) => eng.decideTool({ callId: 'c1', sessionID: 'ses', tool, args });
const run = (command: string) => ({ command, description: 'unit' });

describe('T-2255 the parity engine on Windows', () => {
  before(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj-windows-engine-')));
    cwd = path.join(root, 'ws');
    fs.mkdirSync(cwd);
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  });
  after(() => {
    Object.defineProperty(process, 'platform', platform);
    fs.rmSync(root, { recursive: true, force: true });
  });

  for (const [tool, adapter] of [['bash', opencodeParityAdapter], ['shell', opencode2ParityAdapter]] as const) {
    it(`${tool}: is PowerShell, runs unasked in bypass mode only, whatever a rule allows`, async () => {
      const args = tool === 'bash' ? run('git status') : { command: 'git status' };
      const allow = ['Bash', 'Bash(git status)', 'PowerShell', 'PowerShell(git *)'];
      for (const mode of ['default', 'acceptEdits', 'plan']) {
        const verdict = await decide(engine(mode, { allow }, adapter), tool, args);
        assert.deepEqual([verdict.decision, verdict.claude.tool_name], ['ask', 'PowerShell'], mode);
      }
      assert.equal((await decide(engine('bypassPermissions', {}, adapter), tool, args)).decision, 'allow');
    });

    it(`${tool}: the folder is part of the command`, async () => {
      const verdict = await decide(engine('default', {}, adapter), tool, { command: 'dir', workdir: "it's here" });
      assert.equal(verdict.claude.tool_input.command, "Set-Location -LiteralPath 'it''s here'; dir");
    });
  }

  it('the rules of Bash say nothing about PowerShell; its own rules do, in any letter case', async () => {
    const decision = async (deny: string[], command: string) => (await decide(engine('bypassPermissions', { deny }), 'bash', run(command))).decision;
    assert.equal(await decision(['Bash(git push:*)'], 'git push origin'), 'allow');
    assert.equal(await decision(['PowerShell'], 'dir'), 'deny');
    assert.equal(await decision(['PowerShell(Remove-Item *)'], 'cd x; remove-item y'), 'deny');
    assert.equal(await decision(['PowerShell(git push:*)'], 'git push origin'), 'deny');
  });

  it('a rule that a command could break unseen makes bypass mode ask', async () => {
    for (const deny of ['Read(.env)', 'PowerShell(Remove-Item *)']) {
      assert.equal((await decide(engine('bypassPermissions', { deny: [deny] }), 'bash', run('ri x'))).decision, 'ask', deny);
    }
  });

  it('a write to the redaction folder is denied in every mode, by file tool and by command', async () => {
    const eng = engine('bypassPermissions');
    const { defaultRedactionDir } = await import('../../model-redaction/host-fingerprint-set.js');
    const inside = path.join(defaultRedactionDir(), 'x');
    assert.equal((await decide(eng, 'write', { filePath: inside, content: 'x' })).decision, 'deny');
    assert.equal((await decide(eng, 'bash', run(`Set-Content -Path "${inside.replaceAll('/', '\\')}" -Value x`))).decision, 'deny');
    assert.equal((await decide(eng, 'bash', run('dir'))).decision, 'allow');
  });
});

describe('T-2255 Windows paths in rules', () => {
  const anchors = { cwd: 'C:\\Work\\App', settingsDir: 'C:\\Users\\me\\.claude', claudeHome: 'C:\\Users\\me', dshHome: 'D:\\home' };
  const hits = (rule: string, file: string, effect: 'deny' | 'allow' = 'deny') =>
    formsMatch({ normal: file, real: file }, pathMatchers(rule, effect, anchors, true), effect, true);

  it('one file is found under its drive, its home, its project and in any letter case', () => {
    const file = 'C:\\Users\\Me\\notes\\A.txt';
    for (const rule of ['//c/Users/me/notes/**', 'C:\\Users\\me\\notes\\**', 'c:/users/me/notes/*.TXT', '//**/notes/a.txt', '~/notes/**', '~\\notes\\a.txt', '//C:/Users/**']) {
      assert.ok(hits(rule, file), rule);
    }
    for (const rule of ['//d/Users/me/notes/**', '~/other/**', 'notes/**']) assert.ok(!hits(rule, file), rule);
  });

  it('a name without a folder covers every depth of the project, and a settings rule its own folder', () => {
    assert.ok(hits('.env', 'C:\\work\\app\\deep\\.ENV'));
    assert.ok(hits('/policy/**', 'C:\\Users\\me\\.claude\\policy\\x'));
    assert.ok(hits('src/**', 'C:\\Work\\App\\src\\a.ts', 'allow'));
    assert.ok(!hits('src/**', 'C:\\Work\\Other\\src\\a.ts', 'allow'));
  });

  it('a path that OpenCode reads in another way than the server is refused', () => {
    for (const odd of ['/c/Users/me/.env', '/mnt/c/x', '\\Users\\x', 'C:x', '\\\\?\\C:\\x']) assert.throws(() => assertPlainPaths([odd], true), /with its drive/, odd);
    assert.doesNotThrow(() => assertPlainPaths([undefined, 'src/a.ts', 'C:\\x', 'c:/x', '..\\y'], true));
    assert.doesNotThrow(() => assertPlainPaths(['/etc/hosts'], false));
  });
});
