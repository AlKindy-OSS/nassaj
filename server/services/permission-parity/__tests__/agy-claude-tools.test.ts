/** ADR-275 S7b (T-2261): what each agy tool call is to Claude, and what is refused unseen. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import { agyParityAdapter, toClaudeCalls, uncheckableAgyCall } from '../agy-claude-tools.js';
import { createClaudeParityEngine } from '../claude-parity-engine.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-tools-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const [cwd, home] = [path.join(root, 'work'), path.join(root, 'home')];
fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
fs.mkdirSync(cwd);
const artifactDir = path.join(home, '.gemini', 'antigravity-cli', 'brain', 'c1');
type AnyCall = { tool_name: string; cls: string; tool_input: any };
const calls = (tool: string, args: unknown, at = cwd): AnyCall[] => toClaudeCalls({ tool, args: { input: { args, artifactDir }, cwd: at } }, { cwd, home });
const names = (tool: string, args: unknown) => calls(tool, args).map((call) => `${call.tool_name}/${call.cls}`).join();

/** The engine's decision for one agy call under `mode` and Claude `permissions`. */
async function decide(mode: string, tool: string, args: unknown, permissions: object = {}, at = cwd) {
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ permissions }));
  const engine = createClaudeParityEngine({ userId: 7, cwd, home, permissionMode: mode, managedSettingsDir: path.join(root, 'none'),
    claudeEnv: () => ({ HOME: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), PATH: '/usr/bin:/bin' }),
    adapter: agyParityAdapter as unknown as Parameters<typeof createClaudeParityEngine>[0]['adapter'] });
  return (await engine.decideTool({ callId: 'c', tool, args: { input: { args, artifactDir }, cwd: at } })).decision;
}

test('every declared tool of agy 1.6.1 maps to a Claude call', () => {
  const file = path.join(cwd, 'a.txt');
  assert.deepEqual({
    read: names('read_file', { Path: file }), write: names('write_file', { Path: file, Content: 'x', Overwrite: true }),
    append: names('write_file', { Path: file, Content: 'x', Append: true }),
    edits: names('edit_file', { Path: file, Edits: [{ Target: 'a', Replacement: 'b' }, { Target: 'c', Replacement: 'd' }] }),
    command: names('run_command', { CommandLine: 'ls', toolSummary: 's' }), web: names('search_web', { query: 'q' }),
    url: names('read_url', { Url: 'https://a.b/' }), mcp: names('call_mcp_tool', { ServerName: 'my files', ToolName: 'open' }),
    agent: names('invoke_subagent', { TypeName: 'self', Prompt: 'p' }), steps: names('update_steps', { steps: [] }),
    status: names('manage_task', { Action: 'list' }), kill: names('manage_task', { Action: 'kill' }), typed: names('manage_task', { Action: 'send_input' }),
    workflow: names('run_workflow', { Script: 'x' }), swarm: names('swarm', { action: 'status' }), schedule: names('schedule', { Prompt: 'p' }),
  }, {
    read: 'Read/read', write: 'Write/edit', append: 'Edit/edit', edits: 'Edit/edit,Edit/edit', command: 'Bash/bash', web: 'WebSearch/tool',
    url: 'WebFetch/fetch', mcp: 'mcp__my_files__open/tool', agent: 'Task/tool', steps: 'TodoWrite/free', status: 'TaskOutput/free', kill: 'TaskStop/free',
    typed: 'Bash/tool', workflow: 'Workflow/tool', swarm: 'Workflow/tool', schedule: 'CronCreate/free',
  });
});

test('the reading tools of a signed-in account\'s sub-agents follow Claude\'s Read, Grep, Glob and LS rules', async () => {
  const labels = { toolSummary: 's', toolAction: 'a' };
  const view = { AbsolutePath: path.join(cwd, 'a.txt'), StartLine: 1, EndLine: 5, ContentOffset: 0, ...labels };
  const grep = { SearchPath: cwd, Query: 'needle', MatchPerLine: true, CaseInsensitive: true, IsRegex: false, Includes: ['*.ts', '*.js'], ...labels };
  const find = { SearchDirectory: cwd, Pattern: '*.ts', Excludes: ['x'], Extensions: ['ts'], FullPath: false, MaxDepth: 3, Type: 'file', ...labels };
  const list = { DirectoryPath: cwd, ...labels };
  assert.deepEqual([calls('view_file', view), calls('grep_search', grep), calls('find_by_name', find), calls('list_dir', list)].flat(), [
    { tool_name: 'Read', tool_input: { file_path: path.join(cwd, 'a.txt') }, cls: 'read' },
    { tool_name: 'Grep', tool_input: { pattern: 'needle', path: cwd, glob: '*.ts *.js' }, cls: 'read' },
    { tool_name: 'Glob', tool_input: { pattern: '*.ts', path: cwd }, cls: 'read' },
    { tool_name: 'LS', tool_input: { path: cwd }, cls: 'read' },
  ]);
  for (const [tool, args] of [['view_file', { ...view, New: 1 }], ['grep_search', { ...grep, New: 1 }], ['find_by_name', { ...find, New: 1 }], ['list_dir', { New: 1 }],
    ['view_file', {}], ['grep_search', { Query: 'x' }], ['find_by_name', { Pattern: 'x' }],
    ['grep_search', { ...grep, SearchPath: path.join(home, '.gemini', 'antigravity-cli', 'nassaj-policy-1-0123abcd') }]] as const) {
    assert.throws(() => calls(tool, args), { name: 'AgyToolDenied' }, `${tool} ${JSON.stringify(args)}`);
  }
  const deny = { deny: ['Read(./secret/**)'] };
  const secret = path.join(cwd, 'secret');
  assert.deepEqual([
    await decide('plan', 'view_file', view), await decide('plan', 'grep_search', grep), await decide('default', 'find_by_name', find), await decide('default', 'list_dir', list),
    await decide('bypassPermissions', 'view_file', { AbsolutePath: path.join(secret, 'k') }, deny),
    await decide('bypassPermissions', 'grep_search', { SearchPath: secret, Query: 'k' }, deny),
    await decide('bypassPermissions', 'find_by_name', { SearchDirectory: secret, Pattern: '*' }, deny),
    await decide('default', 'view_file', { AbsolutePath: '/etc/passwd' }),
  ], ['allow', 'allow', 'allow', 'allow', 'deny', 'deny', 'deny', 'ask']);
});

test('the writing tools of a signed-in account\'s sub-agents follow Claude\'s Write and Edit rules', async () => {
  const file = path.join(cwd, 'a.txt');
  const shared = { TargetFile: file, Description: 'd', toolSummary: 's', toolAction: 'a' };
  const chunk = { TargetContent: 'a', ReplacementContent: 'b', AllowMultiple: false, StartLine: 1, EndLine: 2 };
  const write = { ...shared, CodeContent: 'x', Overwrite: true, ArtifactMetadata: {} };
  const one = { ...shared, ...chunk, Instruction: 'i', TargetLintErrorIds: [], ArtifactMetadata: {} };
  const many = { ...shared, Instruction: 'i', ReplacementChunks: [chunk, { TargetContent: 'c', ReplacementContent: '', AllowMultiple: true }] };
  const edit = (old_string: string, new_string: string, all = false) => ({ tool_name: 'Edit', cls: 'edit',
    tool_input: { file_path: file, old_string, new_string, ...(all ? { replace_all: true } : {}) } });
  assert.deepEqual(calls('write_to_file', write), [{ tool_name: 'Write', cls: 'edit', tool_input: { file_path: file, content: 'x' } }]);
  assert.deepEqual(calls('write_to_file', { ...write, Append: true }), [edit('', 'x')]);
  assert.deepEqual(calls('replace_file_content', one), [edit('a', 'b')]);
  assert.deepEqual(calls('multi_replace_file_content', many), [edit('a', 'b'), edit('c', '', true)]);
  assert.deepEqual(calls('edit_file', { Path: file, Edits: [{ Target: 'a', Replacement: 'b', AllowMultiple: true }] }), [edit('a', 'b', true)]);
  for (const [tool, args] of [
    ['write_to_file', { ...write, New: 1 }], ['write_to_file', { ...write, Path: file }], ['write_to_file', { ...shared }], ['write_to_file', { CodeContent: 'x' }],
    ['replace_file_content', { ...one, New: 1 }], ['replace_file_content', { ...one, ReplacementChunks: [chunk] }], ['replace_file_content', { ...shared, TargetContent: 'a' }],
    ['multi_replace_file_content', { ...many, New: 1 }], ['multi_replace_file_content', { ...many, ReplacementChunks: [chunk, { ...chunk, TargetFile: '/etc/x' }] }],
    ['multi_replace_file_content', { ...many, TargetContent: 'a' }], ['multi_replace_file_content', { ...many, ReplacementChunks: [] }],
    ['multi_replace_file_content', { ...many, ReplacementChunks: ['a'] }], ['multi_replace_file_content', { ...many, ReplacementChunks: [null] }],
    ['multi_replace_file_content', { ...many, ReplacementChunks: chunk }], ['multi_replace_file_content', shared],
    ['edit_file', { Path: file, Edits: [{ Target: 'a', Replacement: 'b', Path: '/etc/x' }] }],
  ] as const) assert.throws(() => calls(tool, args), { name: 'AgyToolDenied' }, `${tool} ${JSON.stringify(args)}`);
  const outside = { TargetFile: path.join(root, 'out.txt') };
  assert.deepEqual([
    await decide('plan', 'write_to_file', write), await decide('acceptEdits', 'write_to_file', write), await decide('acceptEdits', 'multi_replace_file_content', many),
    await decide('acceptEdits', 'write_to_file', { ...write, ...outside }), await decide('default', 'replace_file_content', one),
    await decide('bypassPermissions', 'write_to_file', write, { deny: ['Edit(./a.txt)'] }), await decide('bypassPermissions', 'multi_replace_file_content', many, { deny: ['Edit(./a.txt)'] }),
    await decide('plan', 'write_to_file', { ...write, TargetFile: path.join(artifactDir, 'plan.md') }),
  ], ['deny', 'allow', 'allow', 'ask', 'ask', 'deny', 'deny', 'allow']);
});

test('an unknown tool, an unknown field, a bad argument and a question are denied', () => {
  for (const [tool, args] of [['new_tool', {}], ['constructor', {}], ['run_command', { CommandLine: 'ls', Elevate: true }], ['run_command', {}],
    ['write_file', { Path: 'a' }], ['read_file', { Path: 'https://a.b/c' }], ['read_file', []], ['ask_question', { questions: [] }]] as const) {
    assert.throws(() => calls(tool, args), { name: 'AgyToolDenied' }, `${tool} ${JSON.stringify(args)}`);
  }
});

test('a path is the file agy would open: file URL, home, dot-dot and the call\'s own directory', () => {
  const file = (Path: string, at?: string) => calls('read_file', { Path }, at)[0].tool_input.file_path;
  assert.deepEqual([file('file:///etc/passwd'), file('~/.ssh/id'), file('../x'), file('b.txt', '/srv')],
    ['/etc/passwd', path.join(home, '.ssh/id'), path.join(root, 'x'), '/srv/b.txt']);
  assert.deepEqual(calls('run_command', { CommandLine: 'ls' }, '/srv')[0].tool_input, { command: 'cd \'/srv\' && ls' });
});

test('plan mode runs reading and agy\'s own notes, asks for commands and blocks file writes', async () => {
  const note = { Path: path.join(artifactDir, 'plan.md'), Content: 'x' };
  assert.deepEqual([
    await decide('plan', 'read_file', { Path: 'a' }), await decide('plan', 'write_file', note), await decide('plan', 'run_command', { CommandLine: 'ls' }),
    await decide('plan', 'write_file', { Path: 'a', Content: 'x' }), await decide('plan', 'run_command', { CommandLine: 'touch a' }),
    await decide('plan', 'call_mcp_tool', { ServerName: 's', ToolName: 't' }),
    await decide('plan', 'write_file', { ...note, Path: path.join(artifactDir, '.system_generated', 'logs', 't') }),
    await decide('plan', 'write_file', { ...note, Path: path.join(artifactDir, '.system_generated', 'subagents', 'k.json') }),
    await decide('plan', 'write_file', { ...note, Path: path.join(artifactDir, '..', 'c2', 'plan.md') }),
  ], ['allow', 'allow', 'allow', 'deny', 'ask', 'ask', 'deny', 'deny', 'deny']);
});

test('a link inside agy\'s notes does not carry a write out of them', async () => {
  fs.mkdirSync(artifactDir, { recursive: true });
  fs.symlinkSync(cwd, path.join(artifactDir, 'out'));
  assert.equal(await decide('plan', 'write_file', { Path: path.join(artifactDir, 'out', 'a'), Content: 'x' }), 'deny');
});

test('ask, allow and deny follow Claude\'s modes and rules', async () => {
  assert.deepEqual([
    await decide('default', 'write_file', { Path: 'a', Content: 'x' }), await decide('acceptEdits', 'write_file', { Path: 'a', Content: 'x' }),
    await decide('acceptEdits', 'write_file', { Path: '.agents/hooks.json', Content: 'x' }), await decide('default', 'read_file', { Path: 'file:///etc/passwd' }),
    await decide('bypassPermissions', 'run_command', { CommandLine: 'rm a' }, { deny: ['Bash(rm:*)'] }),
    await decide('bypassPermissions', 'define_subagent', { Name: 'n' }, { deny: ['Task'] }),
    await decide('default', 'run_command', { CommandLine: 'touch a' }, { allow: ['Bash(touch:*)'] }),
  ], ['ask', 'allow', 'ask', 'ask', 'deny', 'deny', 'allow']);
});

test('no mode lets a tool reach the folder the checks run from', async () => {
  const file = path.join(home, '.gemini', 'antigravity-cli', 'nassaj-policy-12-0a1b2c3d', 'settings.json');
  for (const [tool, args] of [['write_file', { Path: file, Content: '{}' }], ['read_file', { Path: file }], ['run_command', { CommandLine: `echo > ${file}` }]] as const) {
    assert.equal(await decide('bypassPermissions', tool, args), 'deny');
  }
  for (const line of ['cat ~/.gemini/antigravity-cli/nassaj-policy-hooks/.agents/hooks.json', 'echo > "$NASSAJ_AGY_POLICY_DIR/ask"']) {
    assert.equal(await decide('bypassPermissions', 'run_command', { CommandLine: line }), 'deny', line);
  }
});

const hooksFolder = path.join(home, '.gemini', 'antigravity-cli', 'nassaj-policy-hooks');

test('a command that would start in the folder of the checks must first go to a real folder outside it', async () => {
  fs.mkdirSync(path.join(hooksFolder, '.agents'), { recursive: true });
  const spaced = path.join(root, 'a b');
  const toHooks = path.join(cwd, 'to-hooks');
  fs.mkdirSync(spaced);
  fs.symlinkSync(hooksFolder, toHooks);
  const from = (line: string, at = hooksFolder) => calls('run_command', { CommandLine: line }, at)[0] as AnyCall & { bashCwd: string };
  for (const [line, folder] of [[`cd ${cwd} && ls`, cwd], [`  cd   ${cwd}/&&ls`, cwd], [`cd -- '${spaced}' && ls 2>&1 | wc; ls`, spaced], [`cd "${spaced}" &&\nls && ls || ls`, spaced],
    [`cd ${cwd} && curl 'http://a/?x=1&y=2'`, cwd], [`cd ${cwd} && ls &`, cwd]]) {
    assert.deepEqual([from(line).bashCwd, from(line).tool_input.command], [folder, line], 'the rules judge the whole command, from that folder');
  }
  const reason = { name: 'AgyToolDenied', code: 'parity_agy_policy_protected', message: new RegExp(`Start the command with "cd ${cwd} && "`, 'u') };
  for (const line of ['ls', '', `cd ${cwd}`, `cd ${cwd}; ls`, `cd ${cwd} || ls`, `cd ${cwd} & ls`, `cd ${cwd} | ls`, `echo && cd ${cwd} && ls`, `(cd ${cwd} && ls)`, `x=1 cd ${cwd} && ls`,
    'cd work && ls', 'cd ./work && ls', 'cd .. && ls', 'cd && ls', 'cd - && ls', 'cd ~ && ls', 'cd ~/x && ls', `cd $HOME && ls`, `cd "$HOME" && ls`, `cd "\${HOME}/x" && ls`, 'cd $(pwd) && ls', 'cd `pwd` && ls',
    `cd ${cwd}/$X && ls`, `cd '${cwd}'$X && ls`, `cd '${cwd}'/.. && ls`, `cd ${cwd}/.. && ls`, `cd "${cwd}/../work" && ls`, `cd ${cwd}\\ && ls`, `cd ${root}/w* && ls`, `cd ${root}/{work,x} && ls`,
    `cd '${cwd} && ls`, `cd "${cwd}' && ls`, `cd ${cwd} ${cwd} && ls`, `cd -P ${cwd} && ls`, `cd ${toHooks} && ls`, `cd '${toHooks}/.agents' && ls`, `cd ${cwd}/absent && ls; ls`, `cd ${cwd}\nls`,
    `cd ${cwd} && ls & ls`, `cd ${cwd} && true &>x ls`, `cd ${cwd} && echo ';' & ls`, `cd ${cwd} && echo $'\\'' & ls '`, `cd ${cwd} && cd - && ls`, `cd ${cwd} && c\\d -P '-'; ls`, `cd ${cwd} && cd "$OLDPWD" && ls`, `cd ${cwd} && ls > ~-/x`]) {
    assert.throws(() => from(line), reason, line);
  }
  assert.throws(() => from(`cd ${hooksFolder} && ls`), { name: 'AgyToolDenied' });
  assert.throws(() => from('ls', toHooks), reason, 'a link to that folder is that folder');
  assert.throws(() => calls('run_command', { CommandLine: 'ls', Cwd: hooksFolder }), reason);
  assert.equal(from('ls', cwd).tool_input.command, 'ls', 'anywhere else a command needs no cd');
});

test('the rules still judge a command behind such a cd', async () => {
  const deny = { deny: ['Bash(rm:*)', 'Edit(./keep)'] };
  const of = (rest: string, mode = 'bypassPermissions', permissions: object = deny) => decide(mode, 'run_command', { CommandLine: `cd ${cwd} && ${rest}` }, permissions, hooksFolder);
  assert.deepEqual([await of('touch a'), await of('rm a'), await of('true; rm a'), await of('echo x > keep'), await of('ls', 'plan', {}), await of('touch a', 'default', {})],
    ['allow', 'deny', 'deny', 'deny', 'allow', 'ask']);
});

test('no mode lets a file tool change agy\'s own records, by a link, a dot-dot or a file URL either', async () => {
  const cliHome = path.join(home, '.gemini', 'antigravity-cli');
  const records = path.join(cliHome, 'brain', 'other', '.system_generated', 'subagents');
  fs.mkdirSync(records, { recursive: true });
  fs.writeFileSync(path.join(records, 'k.json'), '{}');
  fs.mkdirSync(path.join(cwd, 'sub'));
  fs.symlinkSync(records, path.join(cwd, 'records'));
  fs.symlinkSync(path.join(records, 'k.json'), path.join(cwd, 'k.json'));
  fs.symlinkSync(path.join(records, 'new.json'), path.join(cwd, 'new.json'));
  const files = [path.join(records, 'k.json'), path.join(records, 'new.json'), `file://${records}/k.json`, '~/.gemini/antigravity-cli/brain/other/.system_generated/x',
    `${cliHome}/brain/none/../other/.system_generated/subagents/k.json`, 'records/k.json', 'records/../logs/t', `file://${cwd}/records/../logs/t`, 'k.json', 'new.json',
    `${artifactDir}/.system_generated/subagents/k.json`];
  for (const file of files) {
    for (const [tool, args] of [['write_file', { Path: file, Content: 'x' }], ['write_to_file', { TargetFile: file, CodeContent: 'x' }], ['edit_file', { Path: file, Target: 'a', Replacement: 'b' }],
      ['replace_file_content', { TargetFile: file, TargetContent: 'a', ReplacementContent: 'b' }],
      ['multi_replace_file_content', { TargetFile: file, ReplacementChunks: [{ TargetContent: 'a', ReplacementContent: 'b' }] }]] as const) {
      assert.equal(await decide('bypassPermissions', tool, args), 'deny', `${tool} ${file}`);
    }
  }
  fs.symlinkSync(hooksFolder, path.join(cwd, 'checks'));
  assert.deepEqual([
    await decide('bypassPermissions', 'write_file', { Path: 'checks/.agents/hooks.json', Content: '{}' }),
    await decide('bypassPermissions', 'read_file', { Path: path.join(records, 'k.json') }), await decide('bypassPermissions', 'write_file', { Path: 'sub/../new.txt', Content: 'x' }),
    await decide('bypassPermissions', 'write_file', { Path: 'no/such/folder/a', Content: 'x' }), await decide('plan', 'write_file', { Path: path.join(artifactDir, 'plan.md'), Content: 'x' }),
  ], ['deny', 'allow', 'allow', 'allow', 'allow']);
});

test('only a workflow, a swarm and typed input count as work no rule can see', () => {
  const unseen = (tool: string, args: object) => uncheckableAgyCall({ tool, args: { input: { args } } }) !== null;
  assert.deepEqual([unseen('run_workflow', {}), unseen('swarm', {}), unseen('manage_task', { Action: 'send_input' }), unseen('manage_task', { Action: 'list' }), unseen('run_command', {})],
    [true, true, true, false, false]);
});
