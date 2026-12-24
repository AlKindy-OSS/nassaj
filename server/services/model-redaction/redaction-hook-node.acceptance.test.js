/**
 * T-2273 acceptance: the public one-line installer puts Node in its own folder, so a server without
 * `/usr/bin/node` must still hide secrets from Claude. The entries the server renders are run by
 * `/bin/sh` exactly as written, in a throwaway HOME with a made-up token.
 *
 * The real /usr/bin/node is never touched: `systemNode` is a seam for the path the server checks, and
 * onMachine() rewrites that path in the command, which is what another machine's disk would give.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { CLAUDE_HOOK_ENTRIES, NATIVE_REDACT_ENTRIES } from './claude-hook-bundle-pin.js';
import { checkClaudeHookDrift } from './claude-hook-drift.js';
import { buildHostSetDocument, ensureHostKey, writeHostSet, writeProvisionedMarker } from './host-fingerprint-set.js';
import { markerText } from './marker-text.js';
import { ensureRedactionBundle } from './redaction-bundle-deploy.js';
import { renderEntry, shellQuote, withRedactionEntries, SYSTEM_NODE as pinnedNode } from './redaction-entries.js';

const repo = path.resolve(import.meta.dirname, '..', '..', '..');
const SRC = path.join(repo, 'server/assets/claude-hooks/model-secret-redact');
const SYSTEM_NODE = '/usr/bin/node';
it('the default Node remains the reviewed binary across all pinned hooks', () => {
  assert.equal(pinnedNode, SYSTEM_NODE);
  for (const entry of [...CLAUDE_HOOK_ENTRIES, ...Object.values(NATIVE_REDACT_ENTRIES)]) {
    assert.ok(entry.command.includes(`; n=${pinnedNode};`));
  }
});

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 't2273-node-')));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const quiet = { warn() {} };
const fresh = (name) => fs.mkdtempSync(path.join(root, `${name}-`));

/** A working Node at `<new dir>/<folder>/node` (a link to the one running this test). */
function nodeIn(folder) {
  const dir = path.join(fresh('node'), folder);
  fs.mkdirSync(dir);
  fs.symlinkSync(process.execPath, path.join(dir, 'node'));
  return path.join(dir, 'node');
}

/** An executable `node` that is a shell script with `body`. */
function fakeNode(body) {
  const file = path.join(fresh('fake'), 'node');
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return file;
}

const missingNode = () => path.join(fresh('none'), 'node');
const deploy = (options) => ensureRedactionBundle({ root: path.join(fresh('data'), 'model-secret-redact'), sourceDir: SRC,
  logger: quiet, ...options });
/** `command` as it runs on a machine whose /usr/bin/node is `systemNode`. */
const onMachine = (command, systemNode) => command.replaceAll(SYSTEM_NODE, systemNode);

/** A provisioned HOME, by the project's own writers. */
function provisionedHome() {
  const home = fresh('home');
  const dir = path.join(home, '.config', 'nassaj', 'redaction');
  writeHostSet(dir, buildHostSetDocument({ key: ensureHostKey(dir), values: [] }));
  writeProvisionedMarker(dir);
  return home;
}

const sh = (command, input) => spawnSync('/bin/sh', ['-c', command], { input: JSON.stringify(input), encoding: 'utf8',
  env: { PATH: '/usr/bin:/bin', HOME: provisionedHome() }, timeout: 15000 });

/** Runs the rendered PostToolUse command on a tool result with a made-up token; asserts it is hidden. */
function assertHidesToken(command) {
  const token = `ghp_${crypto.randomBytes(18).toString('hex')}`;
  const out = sh(command, { hook_event_name: 'PostToolUse', session_id: 's', tool_name: 'Bash', tool_input: { command: 'cat .env' },
    tool_response: { stdout: `GITHUB_TOKEN=${token}\n`, stderr: '', interrupted: false, isImage: false, noOutputExpected: false } });
  assert.equal(out.status, 0, out.stderr);
  assert.notEqual(out.stdout, '', `no replacement was returned, so the raw result reaches the model: ${out.stderr}`);
  assert.ok(!out.stdout.includes(token), 'the token is not in the output');
  assert.equal(JSON.parse(out.stdout).hookSpecificOutput.updatedToolOutput.stdout, `GITHUB_TOKEN=${markerText('github-token', 1)}\n`);
}

describe('T-2273: a server without /usr/bin/node hides secrets with its own Node', () => {
  for (const folder of ['data', "it's my data"]) {
    it(`Node in a folder named: ${folder}`, () => {
      const systemNode = missingNode();
      const result = deploy({ systemNode, execPath: nodeIn(folder) });
      assert.equal(result.verified, true, JSON.stringify(result));
      const [redact, guard] = result.entries.map((entry) => onMachine(entry.hook.command, systemNode));
      assertHidesToken(redact);
      const denied = sh(guard, { hook_event_name: 'PreToolUse', session_id: 's', cwd: '/', tool_name: 'Write',
        tool_input: { file_path: '.env', content: `T=${markerText('github-token', 1)}` } });
      assert.equal(denied.status, 2);
      assert.match(denied.stderr, /model-redaction guard/, 'the engine itself answered, not the wrapper');
    });
  }

  it('an old, too new, broken or silent /usr/bin/node is not used', () => {
    for (const body of ['echo 18.20.4', 'echo 25.0.0', 'exit 1', 'echo not-a-version']) {
      const systemNode = fakeNode(body);
      const result = deploy({ systemNode, execPath: nodeIn('data') });
      assertHidesToken(onMachine(result.entries[0].hook.command, systemNode));
    }
  });

  it('when the rendered Node later disappears, the command falls back to /usr/bin/node', () => {
    const execPath = nodeIn('nvm-22');
    const result = deploy({ systemNode: missingNode(), execPath });
    assert.ok(result.entries[0].hook.command.includes(execPath));
    fs.rmSync(execPath);
    assertHidesToken(onMachine(result.entries[0].hook.command, nodeIn('system')));
  });

  it('a Node path with a control character is never rendered', () => {
    const result = deploy({ systemNode: missingNode(), execPath: '/opt/a\nb/node' });
    assert.equal(result.verified, false);
    assert.equal(result.entries, null);
    assert.equal(result.cause, 'path_unsafe');
  });
});

describe('T-2273: a working /usr/bin/node keeps the entries as they were', () => {
  it('byte-identical entries, whatever Node the server itself runs', () => {
    const result = deploy({ systemNode: nodeIn('system'), execPath: nodeIn('nvm-22') });
    const before = CLAUDE_HOOK_ENTRIES.map(({ event, matcher, command, timeout }) => renderEntry(
      { event, matcher, hook: { type: 'command', command, timeout } }, shellQuote(result.dir)));
    assert.equal(JSON.stringify(result.entries), JSON.stringify(before));
    assert.ok(result.entries.every((entry) => entry.hook.command.includes(`; n=${SYSTEM_NODE}; `)));
  });

  it('a server that itself runs /usr/bin/node keeps it even when the check fails', () => {
    const broken = fakeNode('exit 1');
    const result = deploy({ systemNode: broken, execPath: broken });
    assert.ok(result.entries[0].hook.command.includes(`; n=${SYSTEM_NODE}; `));
  });

  it('is checked once per file: a second deploy starts nothing, a replaced file is checked again', () => {
    const count = path.join(fresh('count'), 'runs');
    const systemNode = fakeNode(`echo x >>'${count}'; echo 22.1.0`);
    const execPath = nodeIn('nvm-22');
    const runs = () => fs.readFileSync(count, 'utf8').trim().split('\n').length;
    for (let i = 0; i < 3; i += 1) assert.ok(!deploy({ systemNode, execPath }).entries[0].hook.command.includes(execPath));
    assert.equal(runs(), 1);
    fs.writeFileSync(`${systemNode}.new`, `#!/bin/sh\necho x >>'${count}'; echo 18.0.0\n`, { mode: 0o755 });
    fs.renameSync(`${systemNode}.new`, systemNode);
    assert.ok(deploy({ systemNode, execPath }).entries[0].hook.command.includes(execPath));
    assert.equal(runs(), 2);
  });

  it('the supported versions are the ones package.json declares', async () => {
    const { SUPPORTED_NODE_RANGE } = await import('./hook-node.js');
    assert.equal(SUPPORTED_NODE_RANGE, JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')).engines.node);
  });
});

describe('T-2273: the drift check judges the Node the entry runs', () => {
  const problems = (redaction, isExecutable) => checkClaudeHookDrift({ home: root, redaction, isExecutable,
    sources: [{ label: 'user settings', status: 'ok', settings: { hooks: withRedactionEntries({}, redaction.entries) } }] }).problems;

  it('entries on the server\'s Node: fine without /usr/bin/node, reported once both are gone', () => {
    const execPath = nodeIn('data');
    const redaction = deploy({ systemNode: missingNode(), execPath });
    assert.deepEqual(problems(redaction, (file) => file !== SYSTEM_NODE), []);
    assert.deepEqual(problems(redaction, (file) => file !== execPath), [], 'the fallback runs');
    assert.deepEqual(problems(redaction, (file) => file !== execPath && file !== SYSTEM_NODE), ['binary_missing:node']);
  });

  it('entries on /usr/bin/node: another Node on the machine does not count', () => {
    const redaction = deploy({ systemNode: nodeIn('system'), execPath: nodeIn('data') });
    assert.deepEqual(problems(redaction, (file) => file !== SYSTEM_NODE), ['binary_missing:node']);
  });
});
