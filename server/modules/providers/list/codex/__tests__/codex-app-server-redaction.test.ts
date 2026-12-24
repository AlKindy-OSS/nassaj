/**
 * B-2038 transport review (redaction parity, ADR-236 §2): on the App Server transport a
 * secret in a tool's output reaches the model only as a marker, exactly as on the SDK
 * (`codex exec`) path, because the same nassaj-core PostToolUse hook
 * (`# nassaj-service-gate:secret-redact`) runs from the member's Codex home.
 *
 * The fake App Server runs the member home's PostToolUse hooks the way Codex does
 * (`sh -c`, the recorded codex-cli PostToolUse payload on stdin, a `block` decision's
 * reason replaces what the model reads) under the env this transport hands the child.
 * The hook is nassaj-core's real wrapper and engine; the one line swapped in the test
 * copy is the passwd home lookup, so the test reads and writes a provisioned fixture
 * redaction store and never the operator's. The real-CLI proof is the
 * `redaction` case of codex-app-server-transport.real-cli.test.ts.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

// eslint-disable-next-line boundaries/no-unknown -- the deployed redaction bundle provisions the fixture store.
import { buildHostSetDocument, ensureHostKey, writeHostSet, writeProvisionedMarker } from '../../../../../assets/claude-hooks/model-secret-redact/lib/services/model-redaction/host-fingerprint-set.js';
// eslint-disable-next-line boundaries/no-unknown -- the marker the engine writes (same import as the M7 tests).
import { markerText } from '../../../../../services/model-redaction/marker-text.js';

import { createFakeRun, fakeSpawn, sdkThreadStub, type FakeRun } from './codex-app-server.fixture-helper.js';

const { codexAppServerRuntime, createCodexAppServerThread } = await import('../codex-app-server-run.js');

const CORE = process.env.NASSAJ_TEST_CORE_DIR ?? path.join(os.userInfo().homedir, 'nassaj-core');
const DIST = path.join(CORE, 'dist', 'codex', 'hooks.json');
const PASSWD_HOME = 'h=$(getent passwd "$(id -u)" | cut -d: -f6);';
type HookGroup = { matcher: string; hooks: Array<{ command: string }> };
type HooksFile = { hooks: Record<string, HookGroup[]> };
const readDist = (): HooksFile => JSON.parse(fs.readFileSync(DIST, 'utf8').replaceAll('@NASSAJ_CORE@', CORE));
const redactCommand = (file: HooksFile) => (file.hooks.PostToolUse ?? []).flatMap(group => group.hooks)
  .find(handler => handler.command.endsWith('# nassaj-service-gate:secret-redact'))?.command;
const SKIP = !fs.existsSync(DIST) ? 'nassaj-core dist/codex/hooks.json not on this host'
  : !redactCommand(readDist())?.includes(PASSWD_HOME) ? 'the secret-redact wrapper changed its home lookup; update this test' : false;

let fake: FakeRun;
let codexHome: string;
let redactionHome: string;
const saved = { ...codexAppServerRuntime };
const ghToken = () => `ghp_${crypto.randomBytes(24).toString('hex').slice(0, 36)}`;

/** A passwd-home stand-in with a provisioned redaction store (as the operator's node has). */
function provisionedHome(dir: string, enabled = true): void {
  const store = path.join(dir, '.config', 'nassaj', 'redaction');
  const key = ensureHostKey(store);
  writeHostSet(store, buildHostSetDocument({ key, values: [], enabled, now: Date.now() }));
  writeProvisionedMarker(store, Date.now());
}

before(async () => {
  fake = await createFakeRun('b2038-redaction');
  codexHome = path.join(fake.dir, 'codex-home');
  redactionHome = path.join(fake.dir, 'passwd-home');
  fs.mkdirSync(codexHome);
  if (!SKIP) {
    provisionedHome(redactionHome);
    const hooks = readDist();
    for (const group of Object.values(hooks.hooks).flat()) {
      for (const handler of group.hooks) handler.command = handler.command.replace(PASSWD_HOME, `h='${redactionHome}';`);
    }
    fs.writeFileSync(path.join(codexHome, 'hooks.json'), JSON.stringify(hooks, null, 2));
  }
  Object.assign(codexAppServerRuntime, { spawn: fakeSpawn, termGraceMs: 300, interruptGraceMs: 300, exitGraceMs: 300 });
});
after(() => { Object.assign(codexAppServerRuntime, saved); fake.cleanup(); });

/** The trust entries ensureCodexHomeHookTrust would hand the run (the fake's key/hash form). */
function expectedTrust() {
  const file = path.join(codexHome, 'hooks.json');
  const hooks = JSON.parse(fs.readFileSync(file, 'utf8')).hooks as Record<string, Array<{ hooks: Array<{ command: string }> }>>;
  return Object.entries(hooks).flatMap(([event, groups]) => groups.flatMap((group, i) => group.hooks.map((handler, j) => ({
    key: `${file}:${event}:${i}:${j}`, hash: `sha256:${crypto.createHash('sha256').update(handler.command).digest('hex')}`,
  }))));
}

/** One App Server turn whose only step is a Bash call returning `output`; what the model read. */
async function modelReadsAfter(output: string) {
  const before = fake.trace().length;
  const thread = createCodexAppServerThread({
    policy: null,
    identity: fake.identity,
    env: { PATH: '/usr/bin:/bin', HOME: fake.dir, CODEX_HOME: codexHome, FAKE_CODEX_DIR: fake.dir,
      FAKE_CODEX_SCRIPT: fake.writeScript([{ tool: { name: 'Bash', input: { command: 'cat fixture.env' }, id: 'call_r1', output } }]) },
    config: { mcp_servers: {} },
    relay: { url: 'http://127.0.0.1:9/mcp', token: 'nprt_fixture', toolNames: ['list_sessions', 'send_message'] },
    threadOptions: { workingDirectory: fake.dir, sandboxMode: 'workspace-write', approvalPolicy: 'on-request' },
    resumeThreadId: null,
    codexHome,
    expectedHookTrust: expectedTrust(),
    sdkThread: sdkThreadStub(),
  });
  const events: Array<Record<string, any>> = [];
  for await (const event of (await thread.runStreamed('go')).events) events.push(event);
  const reads = fake.trace().slice(before).filter(row => row.event === 'model-input');
  assert.equal(reads.length, 1, 'one tool result reached the model');
  const start = fake.trace().slice(before).find(row => row.method === 'thread/start');
  assert.deepEqual(Object.keys(start?.params.config.mcp_servers), ['nassaj_relay'], 'ADR-134 A2: the same hooks run with the relay');
  assert.equal(events.at(-1)?.type, 'turn.completed');
  return reads[0] as { text: string; postHooks: Array<{ tag: string; status: number; decision: string | null }> };
}

describe('B-2038: redaction parity on the App Server transport', { skip: SKIP }, () => {
  it('the dist still routes Bash output through the secret-redact PostToolUse hook', () => {
    const redact = readDist().hooks.PostToolUse.find(group => group.hooks.some(handler => handler.command.endsWith('# nassaj-service-gate:secret-redact')));
    assert.ok(redact && new RegExp(`^(?:${redact.matcher})$`, 'u').test('Bash'));
  });

  it('a secret in a Bash result reaches the model as a marker; the rest of the output is kept', async () => {
    const token = ghToken();
    const read = await modelReadsAfter(`APP_NAME=demo\nGITHUB_TOKEN=${token}\n`);
    assert.deepEqual(read.postHooks.map(hook => [hook.tag, hook.status, hook.decision]),
      [['nassaj-service-gate:secret-redact', 0, 'block']], 'the hook ran under the transport env and answered');
    assert.ok(!read.text.includes(token), 'the raw secret never reached the model');
    assert.ok(read.text.includes(`GITHUB_TOKEN=${markerText('github-token', 1)}`), read.text);
    assert.ok(read.text.includes('APP_NAME=demo'));
  });

  it('a clean result reaches the model unchanged', async () => {
    const read = await modelReadsAfter('hello\n');
    assert.equal(read.text, 'hello\n');
  });

  it('a broken secret check on a provisioned node withholds the output instead of passing it', async () => {
    const store = path.join(redactionHome, '.config', 'nassaj', 'redaction', 'host.fp');
    const good = fs.readFileSync(store);
    fs.writeFileSync(store, 'not a host set');
    try {
      const token = ghToken();
      const read = await modelReadsAfter(`GITHUB_TOKEN=${token}\n`);
      assert.ok(!read.text.includes(token));
      assert.match(read.text, /withheld/u);
    } finally {
      fs.writeFileSync(store, good);
    }
  });
});
