/**
 * ADR-275 §4 (S4b) on a REAL OpenCode 2: the self-test the update button runs passes on a good
 * build and catches the three facts it exists for (password dropped, plugin not loaded, a denied
 * command that runs). Opt-in and offline (loopback scripted endpoint, no model, no account):
 *   NASSAJ_TEST_REAL_OPENCODE2_BINARY=/var/tmp/<scratch>/opencode TMPDIR=/var/tmp \
 *     node scripts/run-isolated-node-tests.mjs server <this file>
 */
import { sandboxRoot } from '@/modules/providers/tests/helpers/hermetic-sandbox.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { runOpenCode2ParitySelfTest } from './self-test.js';

const BINARY = process.env.NASSAJ_TEST_REAL_OPENCODE2_BINARY?.trim() || '';
const skip = !BINARY || !fs.existsSync(BINARY) ? 'set NASSAJ_TEST_REAL_OPENCODE2_BINARY to run' : false;
const PLUGIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../../assets/opencode/v2/index.js');

const run = (binary: string, pluginSource?: string) =>
  runOpenCode2ParitySelfTest(binary, { scratchParent: sandboxRoot, timeoutMs: 15_000, pluginSource });

/** The shipped plugin with one edit; the edit must apply. */
function editedPlugin(name: string, from: string | RegExp, to: string): string {
  const source = fs.readFileSync(PLUGIN, 'utf8');
  const edited = source.replace(from, to);
  assert.notEqual(edited, source, `${name}: the edit applies`);
  const file = path.join(sandboxRoot, name, 'index.js');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, edited);
  return file;
}

/** The shipped plugin with its permission hook registered but doing nothing. */
const deadHook = (name: string) => editedPlugin(name, "await add('tool', 'execute.before', beforeHook(channel, live, agentOf));",
  "await add('tool', 'execute.before', async () => {});");

test('a good build passes', { skip }, async () => {
  assert.deepEqual(await run(BINARY), { verdict: 'passed', check: null });
});

test('a build that does not take Nassaj\'s password fails', { skip }, async () => {
  const wrapper = path.join(sandboxRoot, 'no-password.sh');
  fs.writeFileSync(wrapper, `#!/bin/sh\nunset OPENCODE_SERVER_PASSWORD\nexec '${BINARY}' "$@"\n`, { mode: 0o755 });
  assert.deepEqual(await run(wrapper), { verdict: 'failed', check: 'hello' });
});

test('a build whose turns fail fails', { skip }, async () => {
  const wrapper = path.join(sandboxRoot, 'run-fails.sh');
  fs.writeFileSync(wrapper, `#!/bin/sh\n[ "$1" = run ] && exit 1\nexec '${BINARY}' "$@"\n`, { mode: 0o755 });
  assert.deepEqual(await run(wrapper), { verdict: 'failed', check: 'block' });
});

test('a dead hook fails even when the shell tool is not there under its name', { skip }, async () => {
  // The wrapper takes `shell` out, as a rename would: the command cannot run, yet no refusal of ours comes back.
  const edit = path.join(sandboxRoot, 'no-shell-tool.mjs');
  fs.writeFileSync(edit, `const config = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT || '{}');
config.permissions = [{ action: 'shell', resource: '*', effect: 'deny' }];
process.stdout.write(JSON.stringify(config));`);
  const wrapper = path.join(sandboxRoot, 'no-shell-tool.sh');
  fs.writeFileSync(wrapper, `#!/bin/sh\nOPENCODE_CONFIG_CONTENT="$('${process.execPath}' '${edit}')"\nexport OPENCODE_CONFIG_CONTENT\nexec '${BINARY}' "$@"\n`, { mode: 0o755 });
  assert.deepEqual(await run(wrapper, deadHook('dead-renamed')), { verdict: 'failed', check: 'block' });
});

test('a build on which a denied command runs fails', { skip }, async () => {
  assert.deepEqual(await run(BINARY, deadHook('open')), { verdict: 'failed', check: 'block' });
});

test('a build that does not load the plugin fails', { skip }, async () => {
  const broken = path.join(sandboxRoot, 'broken', 'index.js');
  fs.mkdirSync(path.dirname(broken), { recursive: true });
  fs.writeFileSync(broken, 'export default { id: "nassaj-claude-parity", async setup() { throw new Error("broken"); } };\n');
  assert.deepEqual(await run(BINARY, broken), { verdict: 'failed', check: 'hello' });
});
