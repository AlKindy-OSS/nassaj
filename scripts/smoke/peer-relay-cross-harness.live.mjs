#!/usr/bin/env node
/**
 * ADR-280 R1b, R3 and R4 — the cross-harness round trip on a throwaway nassaj server with the REAL Codex,
 * Claude, OpenCode and Antigravity CLIs. Only the models are scripted (peer-relay-cross-harness/models.mjs).
 *
 *   node scripts/smoke/peer-relay-cross-harness.live.mjs [--one-member]   (add --keep to keep the run directory)
 *
 *   1. A Claude session asks a Codex session started before a server restart; its answer comes back.
 *   2. The same Codex session asks the Claude session, which answers with its own tool.
 *   3. One Codex session asks another; its answer comes back.
 *   4. Claude and Codex each exchange a question and its answer with OpenCode, both ways.
 *   5. An OpenCode session whose owner nassaj only assumed answers that owner, and stays assumed.
 *
 *   6. Claude and Codex each exchange a question and its answer with Antigravity (`agy -p`), both ways.
 *   7. An Antigravity session a member stopped holds a message across a restart, until they write there.
 *   8. The server is killed while Antigravity works on a message: it arrived once, its real answer comes
 *      back when that agy process ends, and only then the next message goes in.
 *
 * This machine's own prompt hooks add text to every prompt: OpenCode stores it after the
 * message, so the delivery proof is exercised as it is on a real node.
 *
 * `--one-member` runs the same eight on a node with one member (ADR-280 R5), and besides:
 *   9. Claude's own list and messages still reach a Claude process nassaj did not start, and Claude is
 *      told which tools reach the other sessions.
 *  10. A second member joins while a question is being answered, and leaves during the next one; and
 *      joins while a question waits for a Claude turn that began with one member.
 *  11. Claude asks in its asking mode, without a card.
 *
 * `--sender-account` runs something else (T-2276): two members of one project, each with their own made-up
 * logins, message each other's Claude and Codex sessions; whose account each turn ran on is read from the
 * requests the models got (peer-relay-cross-harness/sender-account.mjs).
 *
 * `--direct-account` tests T-2260 with the credential picker enabled. The owner chooses between
 * their own login and a member's shared login, including a shared login that has run out of quota.
 *
 * Nothing real is reachable: the script re-runs itself in its own network, mount and process
 * namespaces, with loopback as the only network and the operator's home read-only. There,
 * `api.anthropic.com` is a loopback script with a throwaway certificate, so the server's own
 * base-URL guard stays as it is. Accounts, keys and the database are made up in
 * /var/tmp/t2262-relay-<pid>, which is removed at the end.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import Database from 'better-sqlite3';
import WebSocket from 'ws';

import { PEER_OPEN, startModels } from './peer-relay-cross-harness/models.mjs';
import { senderAccountTrips } from './peer-relay-cross-harness/sender-account.mjs';
import { directAccountTrips } from './peer-relay-cross-harness/direct-account.mjs';

const SELF = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF), '../..');
const OPERATOR_HOME = os.userInfo().homedir;
const PORT = 3999;
const API = `http://127.0.0.1:${PORT}`;
const OPENCODE_MODEL = 'fixture/m1';
const PASSWORD = randomBytes(12).toString('base64url');
const ONE_MEMBER = process.argv.includes('--one-member');
const SENDER_ACCOUNT = process.argv.includes('--sender-account');
const DIRECT_ACCOUNT = process.argv.includes('--direct-account');
const TWO_ACCOUNTS = SENDER_ACCOUNT || DIRECT_ACCOUNT;
const MODE_FLAG = ['--one-member', '--sender-account', '--direct-account'].find((flag) => process.argv.includes(flag)) ?? '';

/** The packages Node resolves for this checkout: its own, or those of the checkout a session worktree lives in. */
function nodeModules(dir = ROOT) {
  const here = path.join(dir, 'node_modules');
  if (fs.existsSync(here)) return fs.realpathSync(here);
  assert.notEqual(path.dirname(dir), dir, 'no node_modules above this checkout');
  return nodeModules(path.dirname(dir));
}

/**
 * The checkout's tracked files as a repository of their own: a server keeps its update state in
 * its git directory, and a worktree's is the live one.
 */
function exportApp(app) {
  fs.mkdirSync(app, { recursive: true });
  const files = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, maxBuffer: 1 << 26 });
  const tar = execFileSync('tar', ['--null', '-T', '-', '-cf', '-'], { cwd: ROOT, input: files, maxBuffer: 1 << 30 });
  execFileSync('tar', ['-xf', '-', '-C', app], { input: tar });
  fs.symlinkSync(nodeModules(), path.join(app, 'node_modules'));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=smoke', '-c', 'user.email=smoke@localhost', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: app, stdio: 'ignore' });
  git('init', '-b', 'main');
  git('commit', '--allow-empty', '-m', 'smoke');
}

/** A throwaway authority (cert.pem, the one the CLIs trust) and the vendors' certificate it signs: Codex takes no self-signed one. */
function makeCertificate(base) {
  const req = (name, ...args) => execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-keyout', path.join(base, `${name}key.pem`),
    '-out', path.join(base, `${name}cert.pem`), ...args], { stdio: 'ignore' });
  req('', '-subj', '/CN=t2262 scripted models');
  req('leaf-', '-subj', '/CN=scripted model', '-CA', path.join(base, 'cert.pem'), '-CAkey', path.join(base, 'key.pem'),
    '-addext', 'basicConstraints=critical,CA:FALSE', '-addext', 'subjectAltName=DNS:api.anthropic.com,DNS:api.openai.com');
}

/** Re-runs this file in namespaces where only loopback exists and the operator's home is read-only. */
function enterSandbox() {
  const base = `/var/tmp/t2262-relay-${process.pid}`;
  fs.mkdirSync(path.join(base, 'tmp'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(base, 'hosts'), '127.0.0.1 localhost api.anthropic.com api.openai.com\n');
  exportApp(path.join(base, 'app'));
  makeCertificate(base);
  const inside = ['set -e', 'ip link set lo up', 'echo 0 > /proc/sys/net/ipv4/ip_unprivileged_port_start',
    'mount --bind "$1/hosts" /etc/hosts',
    // Claude's own session sockets live there: the real sessions' must be out of reach.
    'mount -t tmpfs tmpfs /run/user', `mkdir -m 700 /run/user/${process.getuid()}`, 'mount --rbind "$2" "$2"', 'mount -o remount,bind,ro "$2"',
    'exec setpriv --inh-caps=-all --ambient-caps=-all env T2262_BASE="$1" TMPDIR="$1/tmp" "$3" "$4" $5'].join('\n');
  const { status } = spawnSync('unshare', ['--user', '--map-current-user', '--net', '--mount', '--pid', '--fork', '--kill-child', '--mount-proc', '--keep-caps',
    'sh', '-c', inside, 'sh', base, OPERATOR_HOME, process.execPath, SELF, MODE_FLAG], { stdio: 'inherit' });
  if (process.argv.includes('--keep')) console.log(`kept: ${base}`);
  else fs.rmSync(base, { recursive: true, force: true });
  process.exitCode = status ?? 1;
}

const BASE = process.env.T2262_BASE;
const APP = path.join(BASE ?? '', 'app');
const HOME = path.join(BASE ?? '', 'home');
const PROJECT = path.join(BASE ?? '', 'project');
const DB = path.join(BASE ?? '', 'data', 'db.sqlite');
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

const serverEnv = { PATH: `${OPERATOR_HOME}/.local/bin:/usr/local/bin:/usr/bin:/bin`, HOME, TMPDIR: `${BASE}/tmp`, LANG: 'C.UTF-8', TZ: 'UTC',
  ...(DIRECT_ACCOUNT ? { NASSAJ_MULTI_CREDENTIALS: '1' } : {}),
  NODE_ENV: 'development', DATABASE_PATH: DB, SERVER_PORT: String(PORT), PORT: String(PORT), HOST: '127.0.0.1',
  JWT_SECRET: randomBytes(48).toString('base64url'), WORKSPACES_ROOT: BASE, NODE_EXTRA_CA_CERTS: `${BASE}/cert.pem`, SSL_CERT_FILE: `${BASE}/cert.pem`,
  CLAUDE_CLI_PATH: `${OPERATOR_HOME}/.local/bin/claude`, CODEX_PATH: `${OPERATOR_HOME}/.local/bin/codex`, CODEX_ALLOW_FULL_ACCESS: 'true',
  OPENCODE_PATH: `${OPERATOR_HOME}/.opencode/bin/opencode`, OPENCODE_MODELS_PATH: `${BASE}/models.json`, OPENCODE_DISABLE_MODELS_FETCH: '1',
  NASSAJ_OPENCODE_HANDSHAKE_TIMEOUT_MS: '120000', AGY_PATH: `${BASE}/agy` };

const SEED = `
const [root, project, password, members] = process.argv.slice(2);
const db: any = await import(root + '/server/modules/database/index.js');
const { hashPassword } = await import(root + '/server/services/password.service.js');
await db.initializeDatabase();
const hash = await hashPassword(password);
const ids = ['relay_owner', 'relay_member'].map((name) => db.userDb.createUser(name, hash, 'user').id);
if (members === '1') db.getConnection().prepare('UPDATE users SET is_active = 0 WHERE id = ?').run(ids[1]);
db.getConnection().prepare('UPDATE users SET has_completed_onboarding = 1').run();
const made = db.projectsDb.createProjectPath(project, 'Relay project', ids[0]);
if (members === 'joined') db.projectMembersDb.addAndRotateProjectAccess(made.project.project_id, ids[1], 'member', ids[0]);
db.closeConnection();
console.log('SEED ' + ids[0]);`;

const tsx = (...args) => [path.join(APP, 'node_modules/.bin/tsx'), ['--tsconfig', 'server/tsconfig.json', ...args]];

const memberTree = (id = '1') => path.join(HOME, '.nassaj-users', id);

/** The machine-wide Claude policy, whose hooks and plugins OpenCode turns load too; {} without one. */
function managedSettings() {
  try { return JSON.parse(fs.readFileSync('/etc/claude-code/managed-settings.json', 'utf8')); } catch { return {}; }
}

/** What OpenCode needs to start here: the scripted provider, an installed plugin package, and Claude's managed plugins. */
function seedOpenCode(port) {
  const config = path.join(memberTree(), '.config', 'opencode');
  fs.mkdirSync(path.join(config, 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(BASE, 'models.json'), '{}');
  const data = path.join(memberTree(), '.local', 'share', 'opencode');
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'auth.json'), JSON.stringify({ fixture: { type: 'api', key: 'made-up' } }), { mode: 0o600 });
  // nassaj owns and rewrites opencode.json; OpenCode merges config.json from the same directory.
  fs.writeFileSync(path.join(config, 'config.json'), JSON.stringify({ $schema: 'https://opencode.ai/config.json', model: OPENCODE_MODEL,
    provider: { fixture: { npm: '@ai-sdk/openai-compatible', name: 'fixture', options: { baseURL: `http://127.0.0.1:${port}/v1`, apiKey: 'made-up' },
      models: { m1: { name: 'm1', tool_call: true, limit: { context: 200000, output: 8000 } } } } } }), { mode: 0o600 });
  const installed = { dependencies: { '@opencode-ai/plugin': '1.19.6' } };
  fs.writeFileSync(path.join(config, 'package.json'), JSON.stringify(installed));
  fs.writeFileSync(path.join(config, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { '': installed } }));
  const enabled = managedSettings().enabledPlugins ?? {};
  const plugins = Object.fromEntries(Object.keys(enabled).map((id) => {
    const installPath = path.join(HOME, 'plugins', id.replace(/[^A-Za-z0-9]/gu, '_'));
    fs.mkdirSync(installPath, { recursive: true });
    return [id, [{ installPath }]];
  }));
  fs.mkdirSync(path.join(memberTree(), '.claude', 'plugins'), { recursive: true });
  fs.writeFileSync(path.join(memberTree(), '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins }));
}

const agyRoot = () => path.join(memberTree(), '.gemini', 'antigravity-cli');
/** The member's own Antigravity files, which no delivery may change. */
const agyMemberFiles = () => [path.join(memberTree(), '.gemini', 'config', 'mcp_config.json'), path.join(agyRoot(), 'settings.json'),
  path.join(agyRoot(), 'antigravity-oauth-token')];
const agyHashes = () => agyMemberFiles().map((file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex'));

/** The real agy on the scripted model: nassaj passes a turn no key of its own, so a launcher adds the made-up one. */
function seedAntigravity(port) {
  fs.writeFileSync(path.join(BASE, 'agy'), `#!/bin/sh\nexport GEMINI_API_KEY=made-up GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:${port}\n`
    + `exec '${OPERATOR_HOME}/.local/bin/agy' "$@"\n`, { mode: 0o755 });
  const [mcp, settings, login] = agyMemberFiles();
  for (const file of [mcp, settings]) fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(mcp, JSON.stringify({ mcpServers: {} }, null, 2));
  fs.writeFileSync(settings, '{"modelProvider":"gemini"}');
  fs.writeFileSync(login, JSON.stringify({ token: { access_token: 'made-up', token_type: 'Bearer', refresh_token: 'made-up',
    expiry: new Date(Date.now() + 7 * 86_400_000).toISOString() }, auth_method: 'consumer' }), { mode: 0o600 });
}

/** A member's own made-up Claude and Codex logins, told apart by their keys; no endpoint is configured, as on a real node. */
function seedOwnLogins(id) {
  const tree = memberTree(id);
  for (const dir of ['.claude', '.codex']) fs.mkdirSync(path.join(tree, dir), { recursive: true });
  fs.writeFileSync(path.join(tree, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: `made-up-token-${id}`,
    refreshToken: 'made-up-refresh', expiresAt: Date.now() + 7 * 86_400_000, scopes: ['user:inference', 'user:profile'], subscriptionType: 'max' } }), { mode: 0o600 });
  fs.writeFileSync(path.join(tree, '.codex', 'auth.json'), JSON.stringify({ OPENAI_API_KEY: `made-up-key-${id}` }), { mode: 0o600 });
}

/** Users, project and the made-up logins; returns the owner's id. */
function seed({ codexPort, openCodePort, antigravityPort }) {
  for (const dir of [path.join(HOME, '.claude'), PROJECT, path.dirname(DB)]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(HOME, '.claude', 'AGENTS.md'), '# AGENTS.md — neutral nassaj governance\n');
  fs.symlinkSync(path.join(OPERATOR_HOME, 'nassaj-core'), path.join(HOME, 'nassaj-core'));
  fs.writeFileSync(path.join(BASE, 'seed.mts'), SEED);
  const [bin, args] = tsx(path.join(BASE, 'seed.mts'), APP, PROJECT, PASSWORD, ONE_MEMBER ? '1' : TWO_ACCOUNTS ? 'joined' : '2');
  const out = spawnSync(bin, args, { cwd: APP, env: serverEnv, encoding: 'utf8' });
  const owner = /^SEED (\d+)$/mu.exec(out.stdout)?.[1];
  assert.ok(owner, `seed failed: ${out.stderr.slice(-2000)}`);
  assert.equal(owner, '1');
  if (TWO_ACCOUNTS) {
    for (const id of ['1', '2']) seedOwnLogins(id);
    return owner;
  }
  const tree = memberTree();
  seedOpenCode(openCodePort);
  seedAntigravity(antigravityPort);
  fs.mkdirSync(path.join(tree, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(tree, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(tree, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'made-up-token',
    refreshToken: 'made-up-refresh', expiresAt: Date.now() + 7 * 86_400_000, scopes: ['user:inference', 'user:profile'], subscriptionType: 'max' } }), { mode: 0o600 });
  fs.writeFileSync(path.join(tree, '.codex', 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'made-up-key' }), { mode: 0o600 });
  fs.writeFileSync(path.join(tree, '.codex', 'config.toml'), ['model = "gpt-6.1-sol"', 'model_provider = "fixture"', 'check_for_update_on_startup = false',
    '[analytics]', 'enabled = false', '[model_providers.fixture]', 'name = "Scripted model"', `base_url = "http://127.0.0.1:${codexPort}/v1"`,
    'wire_api = "responses"', 'requires_openai_auth = false', 'supports_websockets = false', ''].join('\n'), { mode: 0o600 });
  return owner;
}

let server = null;
const serverLog = path.join(BASE ?? '', 'server.log');

async function startServer() {
  const [bin, args] = tsx('server/index.js');
  const out = fs.openSync(serverLog, 'a');
  server = spawn(bin, args, { cwd: APP, env: serverEnv, stdio: ['ignore', out, out] });
  for (let i = 0; i < 240; i++) {
    assert.equal(server.exitCode, null, 'the server stopped while starting');
    try { if ((await fetch(`${API}/health`)).ok) return; } catch { /* not up yet */ }
    await sleep(500);
  }
  throw new Error('the server did not start');
}

async function stopServer() {
  if (!server || server.exitCode !== null) return;
  const gone = new Promise((resolve) => { server.once('exit', resolve); });
  server.kill('SIGTERM');
  if (await Promise.race([gone.then(() => true), sleep(20_000)]) !== true) { server.kill('SIGKILL'); await gone; }
}

/** Ends the server alone, as a crash does: tsx runs it as a child, and the CLIs it started live on. */
async function killServer() {
  const [pid] = fs.readFileSync(`/proc/${server.pid}/task/${server.pid}/children`, 'utf8').trim().split(' ').map(Number);
  assert.ok(pid > 1, 'the server process');
  const gone = new Promise((resolve) => { server.once('exit', resolve); });
  process.kill(pid, 'SIGKILL');
  await gone;
}

async function login(username = 'relay_owner') {
  const response = await fetch(`${API}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password: PASSWORD }) });
  const { token } = await response.json();
  assert.ok(token, `login: ${response.status}`);
  return token;
}

/** The member's chat socket and every frame it received. */
async function openChat(token) {
  const socket = new WebSocket(`ws://127.0.0.1:${PORT}/ws?token=${encodeURIComponent(token)}`);
  const frames = [];
  socket.on('message', (raw) => { try { frames.push(JSON.parse(String(raw))); } catch { /* not a frame */ } });
  await new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
  return { socket, frames };
}

/** The id a new conversation ended up with; Antigravity's first one is only its launch's. */
const createdId = (frames) => frames.filter((frame) => frame.kind === 'session_created').map((frame) => frame.newSessionId)
  .findLast((id) => !id.startsWith('agy_'));

/** One turn of the member in the app: the composer's own frame over the chat socket. Returns its session id. */
async function memberTurn(token, provider, text, sessionId, permissionMode = 'bypassPermissions', choice = {}) {
  const { socket, frames } = await openChat(token);
  socket.send(JSON.stringify({ type: `${provider}-command`, command: text, ...(sessionId ? { sessionId } : {}), options: { cwd: PROJECT, projectPath: PROJECT,
    ...(choice.credentialId ? { credentialId: choice.credentialId } : {}),
    permissionMode, ...(provider === 'opencode' ? { model: OPENCODE_MODEL } : {}), clientMsgId: `smoke-${randomBytes(6).toString('hex')}`, ...(sessionId ? { sessionId, resume: true } : {}) } }));
  try {
    for (let i = 0; i < 480; i++) {
      const end = frames.find((frame) => ['complete', 'error'].includes(frame.kind));
      if (end) {
        const success = end.kind === 'complete' && end.success !== false && !end.error;
        if (choice.exhausted) {
          assert.ok(!success, `${provider}: expected a failed turn on an exhausted account`);
          return createdId(frames);
        }
        assert.ok(success, DIRECT_ACCOUNT ? `${provider} failed: ${end.kind} ${end.code ?? ''}` : `${provider} turn: ${JSON.stringify(end)}`);
        const id = sessionId ?? createdId(frames);
        if (id) return id;
      }
      await sleep(250);
    }
  } finally {
    socket.close();
  }
  throw new Error(`${provider} turn did not end${DIRECT_ACCOUNT ? '' : ': ' + JSON.stringify(frames.slice(-5))}`);
}

function query(sql, ...params) {
  const db = new Database(DB, { readonly: true });
  try { return db.prepare(sql).all(...params); } finally { db.close(); }
}

/** Waits until a message with this text reached its session; returns its row. */
async function delivered(body, to) {
  let row;
  for (let i = 0; i < 480; i++) {
    [row] = query('SELECT * FROM peer_messages WHERE body = ? AND to_session_id = ?', body, to);
    if (row?.state === 'delivered') return row;
    assert.ok(!['failed', 'refused'].includes(row?.state), JSON.stringify(row));
    await sleep(250);
  }
  throw new Error(`not delivered: ${body} ${JSON.stringify(row ?? null)}`);
}

/** The user texts of a conversation in the member's own opencode.db that hold the wrapper of `row`. */
function openCodeArrivals(row) {
  const db = new Database(path.join(memberTree(), '.local', 'share', 'opencode', 'opencode.db'), { readonly: true });
  try {
    return db.prepare(`SELECT json_extract(p.data, '$.text') AS text FROM part p JOIN message m ON m.id = p.message_id
      WHERE p.session_id = ? AND json_extract(m.data, '$.role') = 'user' AND json_extract(p.data, '$.type') = 'text'`).all(row.to_session_id)
      .filter(({ text }) => text.includes(PEER_OPEN) && text.includes(row.ref_token)).map(({ text }) => text);
  } finally { db.close(); }
}

/** The prompts of a conversation in the member's own Antigravity home that hold the wrapper of `row`. */
function antigravityArrivals(row) {
  const file = path.join(agyRoot(), 'brain', row.to_session_id, '.system_generated', 'logs', 'transcript_full.jsonl');
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
    .filter((step) => step.type === 'USER_INPUT' && step.content.includes(PEER_OPEN) && step.content.includes(row.ref_token));
}

/** How often a session's own record holds the wrapper of `row`. */
function arrivals(row) {
  const [{ provider }] = query('SELECT provider FROM sessions WHERE session_id = ?', row.to_session_id);
  if (provider === 'opencode') return openCodeArrivals(row).length;
  if (provider === 'antigravity') return antigravityArrivals(row).length;
  const [{ jsonl_path: file }] = query('SELECT jsonl_path FROM sessions WHERE session_id = ?', row.to_session_id);
  return fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.includes(PEER_OPEN) && line.includes(row.ref_token)
    && /"type":"(?:response_item|user)"/u.test(line)).length;
}

const say = (text) => console.log(text);

/** Question and answer both arrived, once each, in the conversations that existed before. */
async function roundTrip(name, { from, to, provider, question, answer, automatic, mode }, token) {
  await memberTurn(token, provider, `TELL ${to} ${question}`, from, mode);
  const asked = await delivered(question, to);
  const answered = await delivered(answer, from);
  assert.deepEqual([asked.hop, answered.hop, asked.from_session_id, answered.from_session_id], [1, 2, from, to]);
  assert.equal(answered.chain_id, asked.chain_id);
  assert.equal(answered.from_agent_id, automatic ? 'nassaj-auto-reply' : null);
  assert.deepEqual([arrivals(asked), arrivals(answered)], [1, 1], 'each is in its session\'s own transcript once');
  say(`PASS ${name}`);
}

const ownerRecord = (sessionId) => query('SELECT user_id, role, attribution, message_count FROM session_participants WHERE session_id = ?', sessionId);

/** The session as nassaj knows one it only found in a member's folder. */
function assumeOwner(sessionId) {
  const db = new Database(DB);
  try {
    assert.equal(db.prepare("UPDATE session_participants SET attribution = 'provenance' WHERE session_id = ?").run(sessionId).changes, 1);
    db.prepare('DELETE FROM session_permission_modes WHERE session_id = ?').run(sessionId);
  } finally { db.close(); }
}

/** Every exchange with OpenCode, each way. */
async function openCodeTrips({ claude, codexOne, openCode, assumed }, token) {
  await roundTrip('Claude -> old OpenCode, and its answer back', { from: claude, to: openCode, provider: 'claude',
    question: 'QUESTION four', answer: 'PLAIN ANSWER four', automatic: true }, token);
  await roundTrip('OpenCode -> Claude, and its answer back', { from: openCode, to: claude, provider: 'opencode',
    question: 'QUESTION five, ANSWER WITH TOOL', answer: 'TOOL ANSWER five', automatic: false }, token);
  await roundTrip('OpenCode -> Codex, and its answer back', { from: openCode, to: codexOne, provider: 'opencode',
    question: 'QUESTION six', answer: 'PLAIN ANSWER six', automatic: true }, token);
  await roundTrip('Codex -> OpenCode, and its answer with its tool', { from: codexOne, to: openCode, provider: 'codex',
    question: 'QUESTION seven, ANSWER WITH TOOL', answer: 'TOOL ANSWER seven', automatic: false }, token);
  const before = ownerRecord(assumed);
  await roundTrip('Claude -> OpenCode with an assumed owner, and its answer back', { from: claude, to: assumed, provider: 'claude',
    question: 'QUESTION eight', answer: 'PLAIN ANSWER eight', automatic: true }, token);
  assert.deepEqual(ownerRecord(assumed), before, 'still assumed');
  const [row] = query("SELECT * FROM peer_messages WHERE body = 'QUESTION four'");
  const hooked = openCodeArrivals(row)[0].includes('<nassaj_hook_context>');
  assert.equal(hooked, Boolean(managedSettings().hooks?.UserPromptSubmit), "this machine's prompt hooks put their text after the message");
}

/** Every exchange with Antigravity, each way. */
async function antigravityTrips({ claude, codexOne, antigravity }, token) {
  const before = agyHashes();
  await roundTrip('Claude -> old Antigravity, and its answer back', { from: claude, to: antigravity, provider: 'claude',
    question: 'QUESTION nine', answer: 'PLAIN ANSWER nine', automatic: true }, token);
  await roundTrip('Antigravity -> Claude, and its answer back', { from: antigravity, to: claude, provider: 'antigravity',
    question: 'QUESTION ten, ANSWER WITH TOOL', answer: 'TOOL ANSWER ten', automatic: false }, token);
  await roundTrip('Antigravity -> Codex, and its answer back', { from: antigravity, to: codexOne, provider: 'antigravity',
    question: 'QUESTION eleven', answer: 'PLAIN ANSWER eleven', automatic: true }, token);
  await roundTrip('Codex -> Antigravity, and its answer with its tool', { from: codexOne, to: antigravity, provider: 'codex',
    question: 'QUESTION twelve, ANSWER WITH TOOL', answer: 'TOOL ANSWER twelve', automatic: false }, token);
  const modes = query('SELECT DISTINCT from_mode AS mode FROM peer_messages WHERE from_session_id = ?', antigravity);
  assert.deepEqual(modes, [{ mode: 'bypass' }], 'agy always skips permissions, and says so');
  assert.deepEqual(agyHashes(), before, "the member's own files are unchanged");
  say("PASS the member's mcp_config.json, settings and login file kept their hashes");
}

const messageOf = (body) => query('SELECT * FROM peer_messages WHERE body = ?', body)[0];

/** The server dies while agy works on a message: one arrival, and no second agy beside the one that lives on. */
async function killedDuringATurn({ claude, codexOne, antigravity }, token, held) {
  held.reset();
  await memberTurn(token, 'claude', `TELL ${antigravity} QUESTION thirteen, HOLD`, claude);
  await held.reached();
  // The run ledger writes a run down on its 5 s poll. The server must be back within the 30 s of the
  // turn's launch lease: later, nassaj refuses that boot once and fences the session (T-1593).
  await sleep(6000);
  await killServer();
  await startServer();
  const next = await login();
  await memberTurn(next, 'codex', `TELL ${antigravity} QUESTION fourteen`, codexOne);
  await sleep(8000);
  assert.deepEqual([messageOf('QUESTION thirteen, HOLD').state, messageOf('QUESTION fourteen').state], ['delivering', 'queued'], 'agy is still working');
  held.release();
  const first = await delivered('QUESTION thirteen, HOLD', antigravity);
  const second = await delivered('QUESTION fourteen', antigravity);
  assert.deepEqual([arrivals(first), arrivals(second)], [1, 1]);
  await delivered('PLAIN ANSWER fourteen', codexOne);
  const answers = query('SELECT body FROM peer_messages WHERE chain_id = ? AND hop = 2', first.chain_id);
  assert.deepEqual(answers, [{ body: 'PLAIN ANSWER thirteen' }], 'its real answer, once');
  say('PASS server killed while Antigravity worked: delivered once, its real answer came back, the next one waited');
}

/** A member stops the session; the server restarts; what nobody there asked for waits until the member writes. */
async function stoppedAcrossARestart({ claude, antigravity }, token, held) {
  const { socket, frames } = await openChat(token);
  held.reset();
  socket.send(JSON.stringify({ type: 'antigravity-command', command: 'HOLD on', sessionId: antigravity, options: { cwd: PROJECT, projectPath: PROJECT,
    sessionId: antigravity, resume: true, clientMsgId: `smoke-${randomBytes(6).toString('hex')}` } }));
  await held.reached();
  socket.send(JSON.stringify({ type: 'abort-session', sessionId: antigravity, provider: 'antigravity' }));
  for (let i = 0; i < 80 && !frames.some((frame) => frame.aborted === true); i++) await sleep(250);
  assert.equal(frames.find((frame) => frame.aborted === true)?.success, true, JSON.stringify(frames.slice(-5)));
  socket.close();
  const working = () => query(`SELECT 1 FROM permission_admission_leases l JOIN permission_launch_decisions d ON d.decision_id = l.decision_id
    WHERE d.session_id = ? AND l.status = 'active'`, antigravity).length > 0;
  for (let i = 0; i < 80 && working(); i++) await sleep(250);
  assert.ok(!working(), 'the stopped agy ended');
  held.release();
  await stopServer();
  await startServer();
  const next = await login();
  // A session agy never wrote to: what it sends is not a reply.
  const stranger = await memberTurn(next, 'claude', 'hello');
  await memberTurn(next, 'claude', `TELL ${antigravity} QUESTION fifteen`, stranger);
  await sleep(8000);
  assert.deepEqual([messageOf('QUESTION fifteen').state, messageOf('QUESTION fifteen').cause], ['queued', 'parked_after_stop']);
  await memberTurn(next, 'antigravity', 'hello again', antigravity);
  assert.equal(arrivals(await delivered('QUESTION fifteen', antigravity)), 1);
  await delivered('PLAIN ANSWER fifteen', stranger);
  assert.notEqual(stranger, claude);
  say('PASS stopped, restarted: the message waited until the member wrote there, then arrived once');
  return next;
}

/** The second member joins (or leaves) the node. */
function secondMember(active) {
  const db = new Database(DB);
  try { db.prepare("UPDATE users SET is_active = ? WHERE username = 'relay_member'").run(active ? 1 : 0); } finally { db.close(); }
}

/** A round trip during which `change` happens while the asked session is writing its answer. */
async function roundTripWhile(name, trip, change, { models, token }) {
  const done = roundTrip(name, trip, token);
  for (let i = 0; !models.log.some((entry) => entry.text.includes(PEER_OPEN) && entry.text.includes(trip.question)); i++) {
    assert.ok(i < 480, `${name}: the question did not arrive`);
    await Promise.race([sleep(250), done]);
  }
  change();
  models.letGo();
  await done;
}

/** A Claude process of the member that nassaj did not start, as in a terminal; idle until spoken to. */
function startOutsideClaude(owner) {
  const env = { ...serverEnv, CLAUDE_CONFIG_DIR: path.join(HOME, '.nassaj-users', owner, '.claude') };
  const child = spawn(serverEnv.CLAUDE_CLI_PATH, ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--dangerously-skip-permissions'], { cwd: PROJECT, env, stdio: ['pipe', 'ignore', 'inherit'] });
  child.stdin.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content: 'hello from a terminal' }, parent_tool_use_id: null, session_id: '' })}\n`);
  return child;
}

/** What Claude's own ListAgents and SendMessage still do on a one-member node. */
async function nativeStillWorks(claude, { models, token, owner }) {
  const outside = startOutsideClaude(owner);
  const reached = async (text) => {
    for (let i = 0; !models.log.some((entry) => entry.text.includes(text)); i++) {
      assert.ok(i < 120, `the outside process was not reached: ${text}`);
      await sleep(250);
    }
  };
  try {
    await reached('hello from a terminal');
    await sleep(1000);
    await memberTurn(token, 'claude', 'NATIVE LIST', claude);
    assert.ok(models.log.some((entry) => entry.text.includes('NATIVE LIST') && entry.told), 'Claude is told which tools reach the other sessions');
    const listed = models.log.findLast((entry) => entry.used?.includes('ListAgents'))?.tail ?? '';
    const name = /Peer sessions \(1\):\\n\s+(\S+)/u.exec(listed)?.[1];
    assert.ok(name, `Claude's own list shows it: ${listed}`);
    await memberTurn(token, 'claude', `NATIVE TELL ${name} good morning terminal`, claude);
    await reached('<cross-session-message');
    assert.ok(models.log.some((entry) => /<cross-session-message[^]*good morning terminal/u.test(entry.text)));
    say('PASS Claude\'s own list and message still reach a Claude process nassaj did not start');
  } finally {
    outside.kill('SIGKILL');
  }
}

/** A question waits for a Claude turn that began with one member; a second one joins meanwhile. */
async function joinsWhileClaudeIsBusy({ claude, codexOne }, { models, token }) {
  const question = 'QUESTION eighteen, ANSWER WITH TOOL';
  const waiting = () => query("SELECT 1 FROM peer_messages WHERE body = ? AND state = 'queued'", question).length === 1;
  const busy = memberTurn(token, 'claude', 'HOLD ON', claude);
  const done = roundTrip('a second member joins while a question waits for a busy Claude', { from: codexOne, to: claude, provider: 'codex',
    question, answer: 'TOOL ANSWER eighteen', automatic: false }, token);
  for (let i = 0; !waiting(); i++) {
    assert.ok(i < 240, 'the question was not queued');
    await Promise.race([sleep(250), done, busy]);
  }
  secondMember(true);
  await sleep(17_000); // past the dispatcher's next look at a busy session
  assert.ok(waiting(), 'it does not join a turn that has no guard for it');
  models.letGo();
  await busy;
  await done;
  secondMember(false);
}

/** Members come and go while a question is being answered: it still arrives once, and so does the answer. */
async function membersChange({ claude, codexOne, codexTwo }, context) {
  await roundTripWhile('a second member joins while Codex answers Claude', { from: claude, to: codexTwo, provider: 'claude',
    question: 'QUESTION sixteen, SLOWLY', answer: 'PLAIN ANSWER sixteen', automatic: true }, () => secondMember(true), context);
  await roundTripWhile('the second member leaves while Claude answers Codex', { from: codexOne, to: claude, provider: 'codex',
    question: 'QUESTION seventeen, SLOWLY, ANSWER WITH TOOL', answer: 'TOOL ANSWER seventeen', automatic: false }, () => secondMember(false), context);
  await joinsWhileClaudeIsBusy({ claude, codexOne }, context);
  await roundTrip('and one member again: Claude -> Codex, in the asking mode', { from: claude, to: codexOne, provider: 'claude',
    question: 'QUESTION nineteen', answer: 'PLAIN ANSWER nineteen', automatic: true, mode: 'default' }, context.token);
}

async function main() {
  const models = await startModels({ key: fs.readFileSync(`${BASE}/leaf-key.pem`), cert: fs.readFileSync(`${BASE}/leaf-cert.pem`),
    sendTool: ONE_MEMBER ? 'mcp__nassaj_relay__send_message' : 'SendMessage', outputTokens: TWO_ACCOUNTS ? 1000 : 3 });
  try {
    const owner = seed(models);
    await startServer();
    if (DIRECT_ACCOUNT) {
      await directAccountTrips({ models, memberTurn, login, query, say, api: API });
      return;
    }
    if (SENDER_ACCOUNT) {
      await senderAccountTrips({ models, memberTurn, login, delivered, query, arrivals, sleep, say, memberTree, project: PROJECT });
      return;
    }
    let token = await login();
    const codexOne = await memberTurn(token, 'codex', 'hello');
    const codexTwo = await memberTurn(token, 'codex', 'hello');
    const claude = await memberTurn(token, 'claude', 'hello');
    const openCode = await memberTurn(token, 'opencode', 'hello');
    const assumed = await memberTurn(token, 'opencode', 'hello');
    const antigravity = await memberTurn(token, 'antigravity', 'hello');
    await stopServer();
    assumeOwner(assumed);
    await startServer();
    token = await login();
    say('sessions made, server restarted: they are old now');
    if (ONE_MEMBER) await nativeStillWorks(claude, { models, token, owner });
    await roundTrip('Claude -> old Codex, and its answer back', { from: claude, to: codexOne, provider: 'claude',
      question: 'QUESTION one', answer: 'PLAIN ANSWER one', automatic: true }, token);
    await roundTrip('Codex -> Claude, and its answer back', { from: codexOne, to: claude, provider: 'codex',
      question: 'QUESTION two, ANSWER WITH TOOL', answer: 'TOOL ANSWER two', automatic: false }, token);
    await roundTrip('Codex -> Codex, and its answer back', { from: codexOne, to: codexTwo, provider: 'codex',
      question: 'QUESTION three', answer: 'PLAIN ANSWER three', automatic: true }, token);
    await openCodeTrips({ claude, codexOne, openCode, assumed }, token);
    if (ONE_MEMBER) await membersChange({ claude, codexOne, codexTwo }, { models, token });
    await antigravityTrips({ claude, codexOne, antigravity }, token);
    token = await stoppedAcrossARestart({ claude, antigravity }, token, models.held);
    await killedDuringATurn({ claude, codexOne, antigravity }, token, models.held);
    await sleep(5000);
    const rows = query('SELECT body, state, from_agent_id FROM peer_messages ORDER BY created_at');
    say(JSON.stringify(rows));
    assert.ok(!rows.some((row) => row.body === 'NOTED'), 'an answer is not answered automatically');
    assert.equal(rows.length, ONE_MEMBER ? 38 : 30, 'one answer for each question');
    // The process nassaj did not start is a conversation of its own.
    assert.equal(query("SELECT 1 FROM sessions WHERE provider IN ('codex', 'claude', 'opencode', 'antigravity')").length, ONE_MEMBER ? 8 : 7, 'no copy of a conversation was made');
    say('PASS all');
  } catch (error) {
    if (DIRECT_ACCOUNT) {
      console.error('Direct account check failed:', error.message);
      process.exitCode = 1;
      return;
    }
    console.error(error);
    console.error(models.log.slice(-6).map((entry) => JSON.stringify(entry).slice(0, 1500)).join('\n'));
    console.error(fs.existsSync(serverLog) ? fs.readFileSync(serverLog, 'utf8').slice(-6000) : 'no server log');
    process.exitCode = 1;
  } finally {
    await stopServer();
    models.close();
  }
}

if (BASE) await main();
else enterSandbox();
