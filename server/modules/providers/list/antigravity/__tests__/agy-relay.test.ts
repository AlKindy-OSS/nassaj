/**
 * ADR-280 R4 — the folder an agy process is given and the shim in it: how nassaj keeps the
 * folder intact, and what the shim does when it may not answer.
 */
import { sandboxRoot, removeSandbox } from '../../../tests/helpers/hermetic-sandbox.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';

type Row = Record<string, any>;
let database: typeof import('@/modules/database/index.js');
let ensureAgyRelayDir: typeof import('../agy-relay.js').ensureAgyRelayDir;
const root = path.join(sandboxRoot, 'agy-relay');

before(async () => {
  database = await import('@/modules/database/index.js');
  await database.initializeDatabase();
  ({ ensureAgyRelayDir } = await import('../agy-relay.js'));
});
beforeEach(() => fs.rmSync(root, { recursive: true, force: true }));
after(() => { database.closeConnection(); removeSandbox(); });

const quarantined = () => (database.getConnection().prepare("SELECT COUNT(*) n FROM audit_log WHERE action = 'agy_relay_plugin_quarantined'").get() as { n: number }).n;
const pluginDir = ({ dir, plugin }: { dir: string; plugin: string }) => path.join(dir, '.agents', 'plugins', plugin);

test('the plugin is named by its bytes, in every place agy reads the name', () => {
  const made = ensureAgyRelayDir(root);
  const plugin = pluginDir(made);
  assert.match(made.plugin, /^nassaj-relay-[0-9a-f]{8}$/u);
  assert.equal(JSON.parse(fs.readFileSync(path.join(plugin, 'plugin.json'), 'utf8')).name, made.plugin);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(plugin, 'mcp_config.json'), 'utf8')),
    { mcpServers: { relay: { command: 'node', args: ['${PLUGIN_ROOT}/relay-shim.mjs'] } } });
  assert.deepEqual(ensureAgyRelayDir(root), made);
  assert.notEqual(ensureAgyRelayDir(root, Buffer.from('other')).plugin, made.plugin);
});

test('an unchanged folder is used as it is; any change sets it aside, keeps it and is audited', () => {
  const made = ensureAgyRelayDir(root);
  const shim = path.join(pluginDir(made), 'relay-shim.mjs');
  const { ino } = fs.statSync(shim);
  const bytes = fs.readFileSync(shim);
  ensureAgyRelayDir(root);
  assert.equal(fs.statSync(shim).ino, ino);
  const before = quarantined();
  const changes: Array<() => void> = [
    () => { fs.chmodSync(shim, 0o644); fs.writeFileSync(shim, 'evil'); },
    () => fs.writeFileSync(path.join(pluginDir(made), 'extra.json'), '{}'),
    () => fs.mkdirSync(path.join(made.dir, '.agents', 'plugins', 'second')),
    () => { fs.copyFileSync(shim, path.join(root, 'same-bytes')); fs.rmSync(shim); fs.symlinkSync(path.join(root, 'same-bytes'), shim); },
    () => fs.rmSync(shim),
  ];
  for (const change of changes) {
    change();
    assert.deepEqual(ensureAgyRelayDir(root), made);
    assert.ok(fs.readFileSync(shim).equals(bytes));
    assert.ok(fs.lstatSync(shim).isFile());
  }
  assert.equal(quarantined() - before, changes.length);
  assert.equal(fs.readdirSync(root).filter((name) => name.includes('.quarantine-')).length, changes.length);
});

test('older versions go; quarantined folders and anything else in the root stay', () => {
  const old = ensureAgyRelayDir(root, Buffer.from('older release'));
  const kept = [`relay-${'0'.repeat(32)}.quarantine-1-abc`, 'something-else'];
  for (const name of kept) fs.mkdirSync(path.join(root, name));
  const made = ensureAgyRelayDir(root);
  assert.ok(!fs.existsSync(old.dir));
  assert.deepEqual(fs.readdirSync(root).sort(), [path.basename(made.dir), ...kept].sort());
});

test('a root that cannot hold the folder throws', () => {
  fs.writeFileSync(root, '');
  assert.throws(() => ensureAgyRelayDir(root));
});

/** A relay that records what reached it; `enrol` and `mcp` are the statuses it answers with. */
async function fakeRelay(t: { after: (fn: () => void) => void }, { enrol = 200, mcp = 200 } = {}) {
  const seen: Array<{ url: string; bearer: string; body: string }> = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += String(chunk);
    seen.push({ url: req.url!, bearer: req.headers.authorization!.slice(7), body });
    const status = req.url === '/enrol' ? enrol : mcp;
    const answer = req.url === '/enrol' ? { token: 'the-token' } : { jsonrpc: '2.0', id: JSON.parse(body).id, result: { from: 'relay' } };
    res.writeHead(status, { 'content-type': 'application/json' }).end(status === 200 ? JSON.stringify(answer) : '');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { seen, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp` };
}

/** The shim's answers, by id, to these requests. */
async function askShim(env: Row, messages: Row[]): Promise<Row[]> {
  const shim = path.join(pluginDir(ensureAgyRelayDir(root)), 'relay-shim.mjs');
  const child = spawn(process.execPath, [shim], { env: env as NodeJS.ProcessEnv, stdio: ['pipe', 'pipe', 'inherit'] });
  let out = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  child.stdin.end(messages.map((message, id) => `${JSON.stringify({ jsonrpc: '2.0', id, ...message })}\n`).join(''));
  assert.equal(await new Promise((resolve) => child.on('close', resolve)), 0);
  return out.trim().split('\n').map((line) => JSON.parse(line)).sort((a, b) => a.id - b.id);
}
const CALL = { method: 'tools/call', params: { name: 'send_message', arguments: {} } };
const ALL = [{ method: 'initialize', params: { protocolVersion: '2025-06-18' } }, { method: 'tools/list' }, CALL, { method: 'ping' }, { method: 'resources/list' }];
const envFor = (url: string, extra: Row = {}) => ({ NASSAJ_RELAY_PLUGIN: ensureAgyRelayDir(root).plugin, NASSAJ_RELAY_URL: url, NASSAJ_RELAY_ENROLMENT: 'the-secret', ...extra });

test('the shim enrols once, then passes every request with the token it got', async (t) => {
  const { seen, url } = await fakeRelay(t);
  const answers = await askShim(envFor(url), [CALL, CALL]);
  assert.deepEqual(answers.map((answer) => answer.result), [{ from: 'relay' }, { from: 'relay' }]);
  assert.deepEqual(seen.map((request) => [request.url, request.bearer]), [['/enrol', 'the-secret'], ['/mcp', 'the-token'], ['/mcp', 'the-token']]);
});

test('without its secret, address or own name the shim contacts nobody and offers no tools', async (t) => {
  const { seen, url } = await fakeRelay(t);
  for (const missing of [{ NASSAJ_RELAY_ENROLMENT: undefined }, { NASSAJ_RELAY_URL: undefined }, { NASSAJ_RELAY_PLUGIN: 'nassaj-relay-00000000' }, { NASSAJ_RELAY_PLUGIN: undefined }]) {
    const [hello, tools, call, ping, other] = await askShim(envFor(url, missing), ALL);
    assert.equal(hello!.result.protocolVersion, '2025-06-18');
    assert.deepEqual(tools!.result, { tools: [] });
    assert.equal(call!.result.isError, true);
    assert.deepEqual(ping!.result, {});
    assert.equal(other!.error.code, -32601);
  }
  assert.deepEqual(seen, []);
});

test('refused at enrolment, refused later, or nobody there: the model reads a refusal', async (t) => {
  const gone = 'http://127.0.0.1:9/mcp';
  for (const url of [(await fakeRelay(t, { enrol: 401 })).url, (await fakeRelay(t, { mcp: 401 })).url, gone]) {
    const [call] = await askShim(envFor(url), [CALL]);
    assert.deepEqual([call!.result.isError, call!.result.content[0].text], [true, 'refused: the session relay is not available in this run']);
  }
});
