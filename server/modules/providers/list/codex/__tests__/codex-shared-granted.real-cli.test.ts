/**
 * B-2139 on the REAL Codex CLI with a scripted loopback model: Nader starts a chat, Jamil (no
 * login, Nader's grant) continues it, Nader continues after. The model endpoint records whose
 * account each request carried. The logins are synthetic; no account, key or paid request.
 *
 * Jamil's turn also has to refresh the login: its access token has expired and its refresh token
 * works once (a second use is answered 401, as OpenAI does). Nader must end with the refreshed one.
 * Only an expired token is scripted: in a loopback-only namespace Codex 0.179.0 also saves a refresh
 * made after a rejected (401) request, but its retry then fails, on App Server and `codex exec` alike.
 *
 * B-2147, the other way round: Jamil starts a chat on Nader's account (its record is in Nader's
 * home), Nader continues it, Jamil continues after.
 *
 * Opt-in (skipped otherwise), from the repo root:
 *   unshare --user --map-current-user --net --keep-caps sh -c 'ip link set lo up && exec setpriv \
 *     --inh-caps=-all --ambient-caps=-all env TMPDIR=/var/tmp NASSAJ_TEST_CODEX_REAL=1 \
 *     bash scripts/run-without-core.sh node scripts/run-isolated-node-tests.mjs server <this file>'
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createServer } from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, it } from 'node:test';

const CORE = process.env.NASSAJ_TEST_CORE_DIR ?? path.join(os.userInfo().homedir, 'nassaj-core');
const CODEX = process.env.NASSAJ_TEST_CODEX_BIN ?? path.join(os.userInfo().homedir, '.local', 'bin', 'codex');

/** ENETUNREACH to a public address = no route beyond loopback. */
async function loopbackOnly(): Promise<boolean> {
  return new Promise(resolve => {
    const socket = net.connect({ host: '1.1.1.1', port: 443, timeout: 2000 });
    socket.on('connect', () => { socket.destroy(); resolve(false); });
    socket.on('timeout', () => { socket.destroy(); resolve(false); });
    socket.on('error', error => resolve((error as NodeJS.ErrnoException).code === 'ENETUNREACH'));
  });
}

const SKIP = process.env.NASSAJ_TEST_CODEX_REAL !== '1' ? 'opt-in: NASSAJ_TEST_CODEX_REAL=1 inside a loopback-only namespace'
  : !fs.existsSync(CODEX) ? `no Codex CLI at ${CODEX}`
    : !fs.existsSync(path.join(CORE, 'dist', 'codex', 'hooks.json')) ? 'nassaj-core dist not on this host'
      : !(await loopbackOnly()) ? 'not in a loopback-only network namespace' : false;

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'b2139-real-'));
const ORIGINAL = { ...process.env };
const home = path.join(sandbox, 'home');
const cwd = path.join(sandbox, 'project');

const jwt = (claims: object) => [{ alg: 'none' }, claims].map(part => Buffer.from(JSON.stringify(part)).toString('base64url')).join('.') + '.sig';
/** Synthetic ChatGPT tokens, the `n`th refresh; `exp` is the end of the access token (epoch seconds). */
function tokens(account: string, n = 1, exp = 4102444800) {
  const claims = { exp, n, 'https://api.openai.com/auth': { chatgpt_account_id: account, chatgpt_plan_type: 'pro' } };
  return { id_token: jwt({ ...claims, email: 'synthetic@example.invalid' }), access_token: jwt(claims), refresh_token: `rt-${n}` };
}

type Seen = { account: string; authorization: string; body: string };
/** A scripted Responses endpoint (every reply is REPLY_<n>) and a token endpoint that takes each refresh token once. */
async function openAiFixture(account: string) {
  const seen: Seen[] = [];
  const refreshes: string[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString('utf8');
    if (req.url === '/token') {
      const used = JSON.parse(body).refresh_token as string;
      const status = refreshes.includes(used) ? 401 : 200;
      refreshes.push(used);
      res.writeHead(status, { 'Content-Type': 'application/json' })
        .end(JSON.stringify(status === 200 ? tokens(account, refreshes.length + 1) : { error: { code: 'refresh_token_reused' } }));
      return;
    }
    if (!req.url?.endsWith('/responses')) { res.writeHead(404).end(); return; }
    seen.push({ account: String(req.headers['chatgpt-account-id']), authorization: String(req.headers.authorization), body });
    const item = { type: 'message', id: `msg_${seen.length}`, role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: `REPLY_${seen.length}`, annotations: [] }] };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const event = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    event('response.created', { response: { id: `r${seen.length}`, status: 'in_progress', output: [] } });
    event('response.output_item.done', { output_index: 0, item });
    event('response.completed', { response: { id: `r${seen.length}`, status: 'completed', output: [item],
      usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 } } });
    res.end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  return { seen, refreshes, port, close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }) };
}

let api: Awaited<ReturnType<typeof openAiFixture>>;
const modelConfig = () => ['model = "gpt-6.1-sol"', 'model_provider = "fixture"', 'check_for_update_on_startup = false', ''].join('\n');
const providerConfig = () => ['', '[analytics]', 'enabled = false', '[model_providers.fixture]', 'name = "fixture"',
  `base_url = "http://127.0.0.1:${api.port}/v1"`, 'wire_api = "responses"', 'requires_openai_auth = true',
  'supports_websockets = false', ''].join('\n');

before(async () => {
  if (SKIP) return;
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'AGENTS.md'), '# AGENTS.md — neutral nassaj governance\n');
  api = await openAiFixture('acct-nader');
  Object.assign(process.env, {
    HOME: home, DATABASE_PATH: path.join(sandbox, 'db.sqlite'), CODEX_PATH: CODEX, NASSAJ_CORE_DIR: CORE,
    CODEX_ALLOW_FULL_ACCESS: 'true', CODEX_REFRESH_TOKEN_URL_OVERRIDE: `http://127.0.0.1:${api.port}/token`,
  });
});

after(async () => {
  if (!SKIP) await api.close();
  for (const key of Object.keys(process.env)) if (!(key in ORIGINAL)) delete process.env[key];
  Object.assign(process.env, ORIGINAL);
  fs.rmSync(sandbox, { recursive: true, force: true });
});

it('B-2139 real Codex: A starts, B continues on A\'s granted account, A continues; one id, one file', { skip: SKIP }, async () => {
  const database = await import('@/modules/database/index.js');
  // eslint-disable-next-line boundaries/no-unknown -- the real run path under test.
  const { queryCodex } = await import('@/openai-codex.js');
  const { admitCredentialTurn, CREDENTIAL_HANDLE } = await import('@/services/isolation/credential-gate.js');
  const { userConfigDir } = await import('@/services/isolation/provision-user-dirs.js');
  const { setCodexRunPolicyForTests } = await import('../codex-run-policy.js');
  const { writeJsonObjectAtomic } = await import('@/modules/providers/shared/credentials/atomic-json-file.js');
  await database.initializeDatabase();
  const member = (name: string) => Number(database.userDb.createUser(name, 'hash', 'user').id);
  const nader = member('nader'), jamil = member('jamil');
  const project = database.projectsDb.createProjectPath(cwd, 'Shared', nader).project!;
  database.projectMembersDb.addAndRotateProjectAccess(project.project_id, jamil, 'member', nader);
  const naderHome = userConfigDir(nader, '.codex');
  const auth = path.join(naderHome, 'auth.json');
  fs.mkdirSync(naderHome, { recursive: true });
  const signIn = (exp?: number) => fs.writeFileSync(auth, JSON.stringify({ auth_mode: 'chatgpt', OPENAI_API_KEY: null,
    tokens: { ...tokens('acct-nader', 1, exp), account_id: 'acct-nader' }, last_refresh: new Date(Date.now() - 60_000).toISOString() }), { mode: 0o600 });
  const kept = () => JSON.parse(fs.readFileSync(auth, 'utf8'));
  signIn();
  fs.writeFileSync(path.join(naderHome, 'config.toml'), modelConfig() + providerConfig());
  database.credentialGrantsDb.grant(nader, jamil, 'codex');
  let sharedHome = '';
  // The turn home carries no config.toml of anyone, so the fixture endpoint is named there by the test.
  setCodexRunPolicyForTests((input, real) => {
    if (input.codexHome !== naderHome) {
      sharedHome = input.codexHome;
      const file = path.join(sharedHome, 'config.toml');
      const own = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
      fs.writeFileSync(file, modelConfig() + own + providerConfig());
      // Nader's file changes, without a refresh, after the turn was linked to it.
      writeJsonObjectAtomic(auth, { ...kept(), OPENAI_API_KEY: 'sk-synthetic' });
    }
    return real({ managedSettingsDir: path.join(sandbox, 'managed') });
  });

  const chat = async (userId: number, text: string, extra: object = {}) => {
    const frames: Array<Record<string, any>> = [];
    const ws = { userId, isWebSocketWriter: true, isRunOutputRevoked: () => false, sendViewerFrames: () => {},
      send: (frame: unknown) => frames.push(structuredClone(frame) as Record<string, any>) };
    const credential = admitCredentialTurn({ actor: userId, provider: 'codex' });
    await queryCodex(text, { cwd, projectPath: cwd, permissionMode: 'bypassPermissions', [CREDENTIAL_HANDLE]: credential, ...extra }, ws as never);
    assert.ok(frames.some(frame => frame.kind === 'complete' && frame.success !== false), JSON.stringify(frames.filter(frame => frame.code)));
    return frames;
  };
  try {
    const sessionId = (await chat(nader, 'ALPHA')).find(frame => frame.kind === 'session_created')!.newSessionId as string;
    const files = () => fs.readdirSync(path.join(naderHome, 'sessions'), { recursive: true, encoding: 'utf8' }).filter(name => name.endsWith('.jsonl'));
    assert.equal(files().length, 1);
    const jsonlPath = path.join(naderHome, 'sessions', files()[0]);
    database.sessionsDb.createSession(sessionId, 'codex', cwd, undefined, undefined, undefined, jsonlPath);

    signIn(Math.floor(Date.now() / 1000) - 60);
    await chat(jamil, 'BETA', { sessionId, sharedResume: true,
      authorizeCodexSharedResume: () => ({ ownerId: nader, userId: jamil, sessionId, projectPath: cwd, jsonlPath }) });
    assert.deepEqual(api.refreshes, ['rt-1'], 'Codex refreshed the login once, in Jamil\'s turn');
    assert.equal(kept().tokens.refresh_token, 'rt-2', 'Nader holds the refreshed login');
    assert.equal(kept().OPENAI_API_KEY, 'sk-synthetic', 'and the other change of the file');
    assert.ok(fs.lstatSync(auth).isFile(), 'the login is still a plain file');
    assert.equal(path.dirname(sharedHome), path.join(userConfigDir(jamil, ''), '.codex-shared-turns'));
    assert.equal(fs.existsSync(sharedHome), false, 'no temporary home is left');

    await chat(nader, 'GAMMA', { sessionId });
    assert.deepEqual(api.refreshes, ['rt-1'], 'Nader did not have to refresh or sign in again');
    assert.equal(files().length, 1, 'still one file');
    const text = fs.readFileSync(jsonlPath, 'utf8');
    for (const word of ['ALPHA', 'REPLY_1', 'BETA', 'REPLY_2', 'GAMMA', 'REPLY_3']) assert.ok(text.includes(word), word);
    assert.deepEqual(api.seen.map(row => row.account), Array(3).fill('acct-nader'));
    assert.deepEqual(api.seen.slice(1).map(row => row.authorization), Array(2).fill(`Bearer ${tokens('acct-nader', 2).access_token}`));
    assert.ok(api.seen[2].body.includes('BETA') && api.seen[2].body.includes('REPLY_2'), 'Nader\'s next turn has Jamil\'s message');
    assert.deepEqual(database.getConnection().prepare('SELECT user_id, role, attribution FROM session_participants WHERE session_id = ? ORDER BY user_id').all(sessionId), [
      { user_id: nader, role: 'owner', attribution: 'spawn' }, { user_id: jamil, role: 'participant', attribution: 'shared_write' }]);

    const known = files();
    const second = (await chat(jamil, 'DELTA')).find(frame => frame.kind === 'session_created')!.newSessionId as string;
    const added = files().filter(name => !known.includes(name));
    assert.equal(added.length, 1, 'Jamil\'s chat is kept in Nader\'s home');
    const secondPath = path.join(naderHome, 'sessions', added[0]);
    database.sessionsDb.createSession(second, 'codex', cwd, undefined, undefined, undefined, secondPath);
    sharedHome = '';
    await chat(nader, 'EPSILON', { sessionId: second, sharedResume: true,
      authorizeCodexSharedResume: () => ({ ownerId: jamil, userId: nader, sessionId: second, projectPath: cwd, jsonlPath: secondPath }) });
    assert.equal(path.dirname(sharedHome), path.join(userConfigDir(nader, ''), '.codex-shared-turns'));
    assert.equal(fs.existsSync(sharedHome), false, 'no temporary home is left');
    await chat(jamil, 'ZETA', { sessionId: second });
    assert.equal(files().length, known.length + 1, 'still one file');
    const secondText = fs.readFileSync(secondPath, 'utf8');
    for (const word of ['DELTA', 'REPLY_4', 'EPSILON', 'REPLY_5', 'ZETA', 'REPLY_6']) assert.ok(secondText.includes(word), word);
    assert.ok(api.seen[5].body.includes('EPSILON') && !api.seen[5].body.includes('GAMMA'), 'the whole of this chat, nothing of the other');
  } finally {
    setCodexRunPolicyForTests(null);
    database.closeConnection();
  }
});
