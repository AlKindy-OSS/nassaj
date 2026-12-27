/** T-2255 (ADR-276 W4): what the OpenCode child gets on Windows only: isolated temporary folders. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, beforeEach, test } from 'node:test';

import { runOpenCode2Cli } from './adapter/gen2/cli.js';
import { applyOpenCode2ParityEnv } from './adapter/gen2/env.js';
import { triggerPluginLoad } from './adapter/gen2/serve.js';
import { bareWindowsEnv } from './adapter/gen2/windows-env.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-windows-env-'));
const platform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
const member = { XDG_CACHE_HOME: root, OPENCODE_CONFIG_CONTENT: JSON.stringify({ shell: '/bin/zsh' }) };
const shellOf = (env: NodeJS.ProcessEnv) => JSON.parse(env.OPENCODE_CONFIG_CONTENT as string).shell;
const gen2 = (env: NodeJS.ProcessEnv) => applyOpenCode2ParityEnv(env, { l1Text: '{"agents":{}}', pluginFile: path.join(root, 'v2', 'index.js') });

beforeEach(() => { Object.defineProperty(process, 'platform', { ...platform, value: 'win32' }); });
afterEach(() => { Object.defineProperty(process, 'platform', platform); });
after(() => fs.rmSync(root, { recursive: true, force: true }));

test('OpenCode 2 gets the temp folder of the member under the names Windows uses', () => {
  const env = gen2(member);
  assert.deepEqual([env.TEMP, env.TMP], [env.TMPDIR, env.TMPDIR]);
  assert.ok(env.TMPDIR?.startsWith(root));
});

test('a short OpenCode 2 call keeps its files in its own folder and sees nothing of the member', async () => {
  const before = { root: process.env.SystemRoot, secret: process.env.MEMBER_SECRET };
  Object.assign(process.env, { SystemRoot: 'C:\\Windows', MEMBER_SECRET: 'x' });
  try {
    const env = bareWindowsEnv('C:\\scratch');
    assert.deepEqual([env.SystemRoot, env.USERPROFILE, env.TEMP, env.MEMBER_SECRET], ['C:\\Windows', 'C:\\scratch', 'C:\\scratch', undefined]);
    assert.match(env.PATH ?? '', /^C:\\Windows\\System32;/);
    if (platform.value === 'win32') return; // This stand-in uses a Unix shebang.
    const program = path.join(root, 'opencode-stand-in');
    fs.writeFileSync(program, `#!${process.execPath}\nprocess.stdout.write(JSON.stringify([process.cwd(), process.env.USERPROFILE, process.env.XDG_DATA_HOME]))`, { mode: 0o755 });
    const { code, stdout } = await runOpenCode2Cli(program, ['--standalone', 'auth', 'list'], { dataHome: path.join(root, 'data', 'opencode'), configContent: '{}' });
    const [cwd, home, data] = JSON.parse(stdout);
    assert.deepEqual([code, home, data], [0, cwd, path.join(root, 'data')]);
    assert.equal(path.dirname(cwd), os.tmpdir());
    assert.equal(fs.existsSync(cwd), false);
  } finally {
    if (before.root === undefined) delete process.env.SystemRoot; else process.env.SystemRoot = before.root;
    if (before.secret === undefined) delete process.env.MEMBER_SECRET; else process.env.MEMBER_SECRET = before.secret;
  }
});

test('elsewhere nothing of this is set', () => {
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
  const env = gen2(member);
  assert.equal(shellOf(env), '/bin/zsh');
  assert.equal(env.TEMP, undefined);
});

for (const [name, cwd] of [['win32', String.raw`C:\مشاريع\نساج 100%`], ['linux', '/srv/مشاريع/نساج 100%20']] as const) {
  test(`B-2210: an Arabic workspace survives the plugin location header (${name})`, async (t) => {
    Object.defineProperty(process, 'platform', { ...platform, value: name });
    let directory = '';
    t.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => {
      directory = new Headers(options.headers).get('x-opencode-directory') ?? '';
      return new Response(null);
    });
    assert.equal(await triggerPluginLoad('http://127.0.0.1:1', 'fixture', cwd), true);
    assert.equal(decodeURIComponent(directory), cwd);
  });
}
