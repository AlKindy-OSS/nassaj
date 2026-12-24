/**
 * read-only-command.test — ADR-275 (T-2261): the shell commands Claude Code 2.1.355 runs
 * without a prompt (measured) run on every mirrored harness, and nothing beyond them does.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createClaudeParityEngine } from '@/services/permission-parity/claude-parity-engine.js';
import { codexParityAdapter } from '@/services/permission-parity/codex-claude-tools.js';
import { dshParityAdapter } from '@/services/permission-parity/dsh-claude-tools.js';
import { opencodeParityAdapter } from '@/services/permission-parity/opencode-claude-tools.js';

type Row = Record<string, any>;
let root = '';
let cwd = '';
let home = '';

/** What Claude itself answered, recorded offline. */
const CLAUDE = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'claude-live',
  'unprompted-2.1.355.json'), 'utf8')) as Record<'commands' | 'names' | 'gitLayouts', Record<string, 'run' | 'ask'>>;

const HARNESSES: Record<string, { adapter: Row; call: (command: string, dir?: string) => [string, Row] }> = {
  dsh: { adapter: dshParityAdapter, call: (command, dir) => ['bash', { command, description: 'unit', ...(dir ? { workdir: dir } : {}) }] },
  opencode: { adapter: opencodeParityAdapter, call: (command, dir) => ['bash', { command, description: 'unit', ...(dir ? { workdir: dir } : {}) }] },
  codex: { adapter: codexParityAdapter, call: (command, dir) => ['Bash', { input: { command }, ...(dir ? { cwd: dir } : {}) }] },
};

/** The decision of one command in one mode under one managed permissions object. */
async function decide(harness: string, mode: string, command: string, permissions: Row = {}, dir?: string, project = cwd): Promise<string> {
  const [tool, args] = HARNESSES[harness].call(command, dir);
  return (await engineOf(harness, mode, permissions, project).decideTool({ callId: 'c', tool, args })).decision;
}

function engineOf(harness: string, mode: string, permissions: Row, project: string) {
  const managed = fs.mkdtempSync(path.join(root, 'managed-'));
  fs.writeFileSync(path.join(managed, 'managed-settings.json'), JSON.stringify({ permissions }));
  return createClaudeParityEngine({ userId: 1, cwd: project, home, sessionId: 's', transcriptPath: '/t.jsonl', permissionMode: mode,
    managedSettingsDir: managed, claudeEnv: () => ({ HOME: home }), adapter: HARNESSES[harness].adapter as never });
}

/** The decision of the harness's own file-writing tool. */
async function write(harness: string, mode: string, name: string, permissions: Row = {}): Promise<string> {
  const file = path.join(cwd, name);
  const calls: Record<string, [string, Row]> = {
    dsh: ['write', { file_path: file, content: 'x' }],
    opencode: ['write', { filePath: file, content: 'x' }],
    codex: ['apply_patch', { input: { command: `*** Begin Patch\n*** Add File: ${file}\n+x\n*** End Patch` } }],
  };
  const [tool, args] = calls[harness];
  return (await engineOf(harness, mode, permissions, cwd).decideTool({ callId: 'c', tool, args })).decision;
}

/** A project whose `.git` is laid out as in the recorded cases. */
function gitLayout(layout: string, harness: string): string {
  const base = path.join(root, `git-${layout}-${harness}`);
  const dir = path.join(base, 'project');
  fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-C', dir, ...args]);
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'm');
  const dot = path.join(dir, '.git');
  if (layout === 'worktree') {
    git('worktree', 'add', '-q', path.join(base, 'tree'));
    return path.join(base, 'tree');
  }
  const target = layout === 'inside' ? path.join(dir, 'sub', 'repo') : path.join(base, 'repo');
  fs.renameSync(dot, target);
  if (layout === 'link') fs.symlinkSync(target, dot);
  else fs.writeFileSync(dot, `gitdir: ${layout === 'missing' ? path.join(base, 'nowhere') : target}\n`);
  return dir;
}

const RUNS = [
  'cat a.txt', 'cat -n a.txt sub/b.txt', 'ls', 'ls -la', 'ls -l sub', 'cat a.txt | head', 'head -n 5 a.txt', 'head -5 a.txt', 'tail -n +2 a.txt',
  'wc -l a.txt', 'pwd', 'echo plain', 'pwd; echo "two words"', 'grep -r x', 'grep -rn "two words" sub', 'grep -n -A2 -e x a.txt',
  "grep -rl --include='*.txt' x .", "sed -n 1p a.txt", "sed -n '1,20p' a.txt", 'find . -name a.txt', "find . -type f -name '*.txt' ! -empty",
  'find', 'git status', 'git status --short', 'git log --oneline -5', 'git diff --stat HEAD~1 -- a.txt', 'git show HEAD:a.txt', 'git show --stat HEAD',
  'git diff | head -20', 'ls && git status', 'cd sub && cat b.txt', 'cd sub; ls', 'cd . && git status', "cat 'a.txt'",
];
const ASKS = [
  // Writers and runners hidden behind a reader's name.
  'find . -delete', 'find . -exec rm {} +', 'find . -execdir touch q +', 'find . -ok rm q', 'find . -fprint out', 'find . -fprintf out x', 'find . -fls out',
  'find -L . -name x', 'sort -o out in', 'sed -i s/a/b/ a.txt', 'sed -n w a.txt', "sed -n '1w out' a.txt", "sed -n '1e touch z' a.txt", "sed '1p' a.txt",
  // Shell syntax that is not plain words.
  'cat $(touch z)', 'cat `touch z`', 'cat "$(touch z)"', 'cat <(touch z)', 'cat a.txt > z', 'cat a.txt >> z', 'cat a.txt 2>z', 'cat < a.txt',
  'cat a.txt &', '(cat a.txt)', '{ cat a.txt; }', 'cat *.txt', 'cat {a,b}.txt', 'cat a.tx?', 'cat [a].txt', 'cat ~/x', 'cat $HOME', 'cat "$HOME"',
  'FOO=1 cat a.txt', 'cat a.txt\ntouch z', 'cat a\\ b', 'cat "a', "cat 'a", 'cat a.txt ||', 'cat a.txt |& cat', 'cat a.txt ;; cat', '! cat a.txt', 'cat a.txt # x', "echo $'a'",
  // Commands and flags outside the reviewed list.
  '/bin/cat a.txt', 'cat --unknown a.txt', 'ls --hyperlink', 'tail -f a.txt', 'grep -f a.txt a.txt', 'env', 'node a.js', 'xargs cat', 'pwd -P',
  'git -C sub status', 'git -c core.pager=x log', 'git --git-dir=x status', 'git --work-tree=x status', 'git --exec-path=x status', 'git -p log',
  'git log --output=z', 'git diff --output z', 'git diff --ext-diff', 'git log --textconv', 'git diff --no-index a.txt sub/b.txt',
  'git commit -m x', 'git branch', 'git stash list', 'git status --out',
  // Paths outside the project, directly, through a link, or through a `cd`.
  'cat /etc/hostname', 'cat ../outside.txt', 'cat link.txt', 'cat linkdir/secret', 'cat back/../../outside.txt', 'ls ..', 'ls linkdir', 'find / -name x',
  'grep -r x /etc', 'git diff /etc/hostname', 'git diff ../outside.txt', 'cd /etc && ls', 'cd .. && ls', 'cd linkdir && ls', 'cd sub && cat ../a.txt', 'cd',
  'cd - && ls', 'cd sub && git status', 'cat a.txt | tee z', 'cat a.txt && touch z',
];

describe('read-only shell commands, measured on Claude Code 2.1.355', () => {
  before(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj-read-only-')));
    cwd = path.join(root, 'ws');
    home = path.join(root, 'home');
    fs.mkdirSync(path.join(cwd, 'sub', 'deep'), { recursive: true });
    fs.mkdirSync(path.join(root, 'outside'));
    fs.mkdirSync(home);
    for (const file of ['ws/a.txt', 'ws/.env', 'ws/sub/b.txt', 'ws/sub/deep/.env', 'outside.txt', 'outside/secret']) fs.writeFileSync(path.join(root, file), 'x\n');
    fs.symlinkSync(path.join(root, 'outside.txt'), path.join(cwd, 'link.txt'));
    fs.symlinkSync(path.join(root, 'outside'), path.join(cwd, 'linkdir'));
    fs.symlinkSync(cwd, path.join(cwd, 'back'));
    fs.symlinkSync(path.join(root, 'not-yet'), path.join(cwd, 'dangling'));
    execFileSync('git', ['init', '-q', cwd]);
  });
  after(() => fs.rmSync(root, { recursive: true, force: true }));

  for (const harness of Object.keys(HARNESSES)) {
    describe(harness, () => {
      it('runs what Claude runs, in default, acceptEdits, dontAsk, auto and plan', async () => {
        for (const mode of ['default', 'acceptEdits', 'dontAsk', 'auto', 'plan']) {
          for (const command of RUNS) assert.equal(await decide(harness, mode, command), 'allow', `${mode}: ${command}`);
        }
      });
      it('still asks for everything else; dontAsk denies it', async () => {
        for (const command of ASKS) {
          assert.equal(await decide(harness, 'default', command), 'ask', command);
          assert.equal(await decide(harness, 'acceptEdits', command.replaceAll('touch z', 'rm z')), 'ask', command);
          assert.equal(await decide(harness, 'dontAsk', command), 'deny', command);
          assert.equal(await decide(harness, 'plan', command), 'ask', command);
        }
      });
      it('a Read deny rule stops every reader of the file, in every mode', async () => {
        const deny = { deny: ['Read(./.env)', 'Read(./sub/**)'] };
        const commands = ['cat .env', 'head .env', 'ls .env', 'grep x .env', "sed -n 1p .env", 'git diff .env', 'git diff -- .env', 'ls sub', 'find sub', 'grep -r x sub',
          'cat back/.env', 'cd sub && cat b.txt', 'cd sub && ls', 'cat a.txt | cat .env'];
        for (const mode of ['default', 'dontAsk', 'plan', 'bypassPermissions']) {
          for (const command of commands) assert.equal(await decide(harness, mode, command, deny), 'deny', `${mode}: ${command}`);
        }
        assert.equal(await decide(harness, 'default', 'cat a.txt', deny), 'allow');
        assert.equal(await decide(harness, 'bypassPermissions', 'cd sub && cd deep && cat .env', { deny: ['Read(./sub/deep/.env)'] }), 'deny');
      });
      it('Bash rules and an ask rule on the file still decide first', async () => {
        assert.equal(await decide(harness, 'default', 'cat a.txt', { deny: ['Bash(cat *)'] }), 'deny');
        assert.equal(await decide(harness, 'default', 'cat a.txt', { ask: ['Bash(cat *)'] }), 'ask');
        assert.equal(await decide(harness, 'default', 'ls .env', { ask: ['Read(./.env)'] }), 'ask');
      });
      it('a call that runs in another directory is judged there', async () => {
        assert.equal(await decide(harness, 'default', 'cat b.txt', {}, path.join(cwd, 'sub')), 'allow');
        assert.equal(await decide(harness, 'default', 'cat hostname', {}, '/etc'), 'ask');
        assert.equal(await decide(harness, 'default', 'git status', {}, path.join(cwd, 'sub')), 'ask');
      });
      it('git asks in a directory that holds a planted bare repository', async () => {
        fs.writeFileSync(path.join(cwd, 'HEAD'), 'ref: refs/heads/main\n');
        try {
          assert.equal(await decide(harness, 'default', 'git status'), 'ask');
        } finally { fs.rmSync(path.join(cwd, 'HEAD')); }
      });
      it('never runs what Claude recorded as a question; still runs the everyday forms', async () => {
        const stricter: string[] = [];
        for (const [command, claude] of Object.entries(CLAUDE.commands)) {
          const ours = await decide(harness, 'default', command);
          if (claude === 'ask') assert.equal(ours, 'ask', JSON.stringify(command));
          else if (ours !== 'allow') stricter.push(command);
        }
        const recorded = Object.values(CLAUDE.commands).filter((claude) => claude === 'run').length;
        assert.ok(stricter.length < recorded / 2, `asks too often: ${stricter.length} of ${recorded}`);
        for (const command of [`cat ${'./'.repeat(4_900)}a.txt`, `cat ${'./'.repeat(5_001)}a.txt`]) {
          assert.equal(await decide(harness, 'default', command), command.length > 10_000 ? 'ask' : 'allow', String(command.length));
        }
      });
      it('git runs only where `.git` is a directory or a real worktree, as in Claude', async () => {
        for (const [layout, claude] of Object.entries(CLAUDE.gitLayouts)) {
          const dir = gitLayout(layout, harness);
          for (const command of ['git status', 'git log --oneline']) {
            assert.equal(await decide(harness, 'default', command, {}, undefined, dir), claude === 'run' ? 'allow' : 'ask', `${layout}: ${command}`);
          }
        }
      });
      it('a protected name asks for every write to it, also over an allow rule, and not in bypass', async () => {
        const own = harness === 'dsh' ? /^$/u : harness === 'codex' ? /^\.codex\//u : /^\.opencode\//u;
        for (const [name, claude] of Object.entries(CLAUDE.names)) {
          const expected = claude === 'ask' || own.test(name) ? 'ask' : 'allow';
          assert.equal(await write(harness, 'acceptEdits', name), expected, name);
          assert.equal(await write(harness, 'bypassPermissions', name), 'allow', name);
          if (claude === 'run' || name.includes('/')) continue;
          for (const mode of ['default', 'acceptEdits']) {
            const allow = { allow: ['Bash(touch:*)', 'Bash(echo:*)', 'Edit(./**)'] };
            assert.equal(await write(harness, mode, name, allow), 'ask', `${mode}: ${name}`);
            assert.equal(await decide(harness, mode, `touch ${name}`, allow), 'ask', `${mode}: touch ${name}`);
          }
        }
        assert.equal(await decide(harness, 'default', 'touch .gitignore', { allow: ['Bash(touch:*)'] }), 'allow');
      });
      it('acceptEdits runs touch and mkdir inside the project, never on a protected name', async () => {
        for (const command of ['touch q', 'touch q sub/q', 'mkdir m', 'mkdir -p m/n', 'mkdir -m 755 m', 'mkdir m && touch m/x', 'touch q; ls']) {
          assert.equal(await decide(harness, 'acceptEdits', command), 'allow', command);
          for (const mode of ['default', 'auto', 'plan']) assert.equal(await decide(harness, mode, command), 'ask', `${mode}: ${command}`);
          assert.equal(await decide(harness, 'dontAsk', command), 'deny', command);
        }
        for (const command of ['touch -r a.txt q', 'touch -t 1 q', 'touch /srv/q', 'touch ../q', 'touch linkdir/q', 'touch dangling', 'mkdir back/../q', 'cd sub && touch q',
          'touch .git/x', 'mkdir .claude', 'touch .claude/x', 'touch .bashrc', 'touch sub/.bashrc', 'touch .mcp.json', 'mkdir -p .config/git', 'touch .npmrc', 'mkdir .husky', 'touch .env', 'touch .gitignore', 'mkdir .new', 'touch .BASHRC', 'mkdir .Git', 'touch lefthook.yml', 'touch Lefthook-ci.toml',
          'mkdir -p gradle/wrapper && touch gradle/wrapper/gradle-wrapper.properties',
          'touch $(rm q)', 'rm a.txt', 'mv a.txt q', 'cp a.txt q', 'ln -s a.txt q', 'chmod 755 a.txt', 'sed -i s/a/b/ a.txt']) {
          assert.equal(await decide(harness, 'acceptEdits', command), 'ask', command);
        }
        assert.equal(await decide(harness, 'acceptEdits', 'touch sub/q', { deny: ['Edit(./sub/**)'] }), 'deny');
        assert.equal(await decide(harness, 'acceptEdits', 'touch q', {}, path.join(cwd, 'sub')), 'ask');
      });
    });
  }

  it('the harness config set asks even where Claude has no such name', async () => {
    assert.equal(await decide('opencode', 'acceptEdits', 'touch opencode.json'), 'ask');
    assert.equal(await decide('codex', 'acceptEdits', 'mkdir .codex'), 'ask');
  });
  it('acceptEdits asks before a file edit inside .git: git runs programs its config names', async () => {
    const edit = async (file: string) => {
      const engine = createClaudeParityEngine({ userId: 1, cwd, home, permissionMode: 'acceptEdits', managedSettingsDir: path.join(root, 'none'),
        claudeEnv: () => ({ HOME: home }), adapter: opencodeParityAdapter as never });
      return (await engine.decideTool({ callId: 'c', tool: 'edit', args: { filePath: file, oldString: 'a', newString: 'b' } })).decision;
    };
    assert.equal(await edit('.git/config'), 'ask');
    assert.equal(await edit('a.txt'), 'allow');
  });
});
