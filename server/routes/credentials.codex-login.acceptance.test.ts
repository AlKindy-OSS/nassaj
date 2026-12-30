/** ADR-273 P5: the real /shell dispatcher binds device login to an owned extra subscription. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, it, mock } from 'node:test';

import { createCredentialsApi } from '@/routes/__tests__/credentials-api.harness.js';
import { createCodexMachineFixture } from '@/shared/tests/codex-release-fixture.js';

type Exit = (event: { exitCode: number, signal?: number }) => void | Promise<void>;
type Terminal = { home: string, exit?: Exit, output?: (data: string) => void, killed?: boolean };
const terminals: Terminal[] = [];
mock.module('node-pty', {
  defaultExport: {
    spawn(_cmd: string, _args: string[], { env }: { env: NodeJS.ProcessEnv }) {
      const terminal: Terminal = { home: env.CODEX_HOME! };
      terminals.push(terminal);
      return { onData(cb: (data: string) => void) { terminal.output = cb; }, onExit(cb: Exit) { terminal.exit = cb; }, write() {}, resize() {}, kill() { terminal.killed = true; } };
    },
  },
});

const api = await createCredentialsApi('codex-login', { limitWrites: true });
const { call, member, userConfigDir } = api;
process.env.CODEX_PATH = createCodexMachineFixture(path.join(api.sandbox, 'machine')).launcher;
api.flag(true);
const { codexCredentialHome } = await import('@/services/isolation/credential-extras.js');
const { handleShellConnection, terminateShellSessionsForUser, terminateShellSessionsWhere } = await import('@/modules/websocket/services/shell-websocket.service.js');
after(async () => { api.flag(false); await api.close(); });

const deps = {
  acquireWriterLease: () => ({ release() {} }),
  getSessionById: () => null,
  stripAnsiSequences: (s: string) => s,
  normalizeDetectedUrl: () => null,
  extractUrlsFromText: () => [],
  shouldAutoOpenUrlFromOutput: () => false,
} as unknown as Parameters<typeof handleShellConnection>[2];

async function openLogin(user: number, credentialId: unknown, overrides = {}, dependencies = deps) {
  const sent: string[] = [];
  const listeners = new Map<string, (data: string) => Promise<void>>();
  const ws = {
    readyState: 1,
    send(data: string) { sent.push(data); },
    close() {},
    on(key: string, cb: (data: string) => Promise<void>) { listeners.set(key, cb); },
  };
  handleShellConnection(ws as never, { user: { id: user, role: 'user' } } as never, dependencies);
  const before = terminals.length;
  await listeners.get('message')!(JSON.stringify({
    type: 'init', provider: 'codex', isPlainShell: true, initialCommand: 'codex login --device-auth',
    projectPath: '', hasSession: false, credentialId, ...overrides,
  }));
  return { sent, terminal: terminals[before] as Terminal | undefined };
}

async function slot(owner: number) {
  const created = await call(owner, 'POST', '/', { unit: 'codex', kind: 'subscription' });
  assert.equal(created.status, 201, created.text);
  return created.body.data.credential.id as string;
}

const auth = (home: string) => path.join(home, 'auth.json');
const fakeLogin = JSON.stringify({ auth_mode: 'chatgpt', OPENAI_API_KEY: null, tokens: {
  access_token: 'test-access-token', refresh_token: 'test-refresh-token', id_token: 'test-id-token', account_id: 'test-account',
} });

it('only publishes the selected login on success and leaves the primary and sibling untouched', async () => {
  const owner = member('terminal-owner');
  const primary = userConfigDir(owner, '.codex');
  fs.mkdirSync(primary, { recursive: true });
  fs.writeFileSync(auth(primary), 'primary-login');
  const first = codexCredentialHome(owner, await slot(owner));
  const id = await slot(owner);
  const target = codexCredentialHome(owner, id);

  const { sent, terminal } = await openLogin(owner, id);
  assert.ok(terminal?.exit, sent.join());
  assert.ok(terminal.home.startsWith(api.home + path.sep));
  assert.notEqual(terminal.home, primary);
  assert.notEqual(terminal.home, target);
  fs.writeFileSync(auth(terminal.home), fakeLogin);
  assert.equal(fs.existsSync(auth(target)), false);
  await terminal.exit({ exitCode: 0 });

  assert.equal(JSON.parse(fs.readFileSync(auth(target), 'utf8')).tokens.account_id, 'test-account');
  assert.equal(fs.statSync(auth(target)).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(auth(terminal.home)), false);
  assert.equal(fs.existsSync(auth(first)), false);
  assert.equal(fs.readFileSync(auth(primary), 'utf8'), 'primary-login');
  assert.doesNotMatch(sent.join(), /test-(access|refresh|id)-token/);
});

it('refuses a grant recipient, an API key, a primary, malformed IDs and unrelated commands before PTY spawn', async () => {
  const owner = member('login-owner');
  const other = member('login-grantee');
  const id = await slot(owner);
  assert.equal((await call(owner, 'PUT', '/' + id + '/grantees', { userIds: [other] })).status, 200);
  const key = await call(owner, 'POST', '/', { unit: 'glm', kind: 'api_key' });
  assert.equal(key.status, 201);
  const denied = [
    [other, id], [owner, key.body.data.credential.id], [owner, 'p' + owner + '-codex'], [owner, '../' + id],
    [owner, id, { attachOnly: true }], [owner, id, { runId: 'not-a-login' }], [owner, id, { isPlainShell: false }],
    [owner, id, { initialCommand: 'codex login' }], [owner, id, { initialCommand: '' }],
    [owner, id, { hasSession: true, sessionId: '11111111-1111-4111-8111-111111111111' }],
    [owner, id, { provider: 'claude', initialCommand: 'claude auth login' }],
  ] as const;
  for (const [user, target, overrides] of denied) {
    const { sent, terminal } = await openLogin(user, target, overrides);
    assert.equal(terminal, undefined);
    assert.ok(sent.some((message) => JSON.parse(message).type === 'error'), sent.join());
  }
});

for (const scenario of ['login failed', 'slot removed during login']) {
  it('discards the staged login when ' + scenario, async () => {
    const owner = member(scenario === 'login failed' ? 'failed-login' : 'removed-login');
    const id = await slot(owner);
    const target = codexCredentialHome(owner, id);
    const { sent, terminal } = await openLogin(owner, id);
    assert.ok(terminal?.exit, sent.join());
    assert.ok(terminal.home.startsWith(api.home + path.sep));
    fs.writeFileSync(auth(terminal.home), fakeLogin);

    if (scenario !== 'login failed') assert.equal((await call(owner, 'DELETE', '/' + id)).status, 200);
    await terminal.exit({ exitCode: scenario === 'login failed' ? 1 : 0 });

    assert.equal(fs.existsSync(auth(target)), false);
    assert.equal(fs.existsSync(auth(terminal.home)), false);
    assert.doesNotMatch(sent.join(), /test-(access|refresh|id)-token/);
  });
}

it('an older device login finishing last cannot overwrite the newer account', async () => {
  const owner = member('two-attempts');
  const id = await slot(owner);
  const target = codexCredentialHome(owner, id);
  const { terminal: older, sent: previous } = await openLogin(owner, id);
  const { terminal: newer, sent: current } = await openLogin(owner, id);
  assert.ok(older?.exit && newer?.exit);
  assert.equal(older.killed, true);
  assert.equal(JSON.parse(previous.at(-1)!).type, 'error');
  assert.equal(JSON.parse(previous.at(-1)!).code, 'CREDENTIAL_LOGIN_REPLACED');
  const retiredFrames = previous.length;
  assert.doesNotMatch(current.join(), /CREDENTIAL_LOGIN_REPLACED/);
  assert.notEqual(older.home, newer.home);
  for (const attempt of [older, newer]) assert.ok(attempt.home.startsWith(api.home + path.sep));
  fs.writeFileSync(auth(older.home), fakeLogin.replace('test-account', 'older'));
  fs.writeFileSync(auth(newer.home), fakeLogin.replace('test-account', 'newer'));

  await newer.exit({ exitCode: 0 });
  await older.exit({ exitCode: 0 });
  assert.equal(previous.length, retiredFrames);

  assert.equal(JSON.parse(fs.readFileSync(auth(target), 'utf8')).tokens.account_id, 'newer');
  assert.equal(fs.existsSync(auth(older.home)) || fs.existsSync(auth(newer.home)), false);
});

it('only notifies the replaced primary device login, leaving other members connected', async () => {
  const owner = member('primary-again');
  const first = await openLogin(owner, undefined);
  const other = await openLogin(member('other-primary'), undefined);
  const next = await openLogin(owner, undefined);
  assert.ok(first.terminal?.exit && other.terminal?.exit && next.terminal?.exit);
  assert.equal(first.terminal.killed, true);
  assert.equal(other.terminal.killed, undefined);
  assert.equal(JSON.parse(first.sent.at(-1)!).code, 'CREDENTIAL_LOGIN_REPLACED');
  await first.terminal.exit({ exitCode: 1 });
  assert.doesNotMatch(next.sent.join() + other.sent.join(), /CREDENTIAL_LOGIN_REPLACED|Process exited/);
  await next.terminal.exit({ exitCode: 1 });
  await other.terminal.exit({ exitCode: 1 });
});

it('rejects a mixed login even if the CLI exits successfully, preserving the last good login', async () => {
  const owner = member('mixed-login');
  const id = await slot(owner);
  const target = codexCredentialHome(owner, id);
  const { terminal, sent } = await openLogin(owner, id);
  assert.ok(terminal?.exit && terminal.home.startsWith(api.home + path.sep));
  fs.writeFileSync(auth(target), fakeLogin);
  fs.writeFileSync(auth(terminal.home), JSON.stringify({ ...JSON.parse(fakeLogin), OPENAI_API_KEY: 'sk-unwanted' }));

  await terminal.exit({ exitCode: 0 });

  assert.equal(fs.readFileSync(auth(target), 'utf8'), fakeLogin);
  assert.equal(fs.existsSync(auth(terminal.home)), false);
  assert.ok(sent.some((message) => JSON.parse(message).code === 'CREDENTIAL_NOT_LINKED'));
  assert.doesNotMatch(sent.join(), /Process exited with code 0/);
  assert.doesNotMatch(sent.join(), /sk-unwanted|test-(access|refresh|id)-token/);
});

it('counts device logins and HTTP writes together before retiring the live PTY, independently per member', async () => {
  const owner = member('busy-login');
  const other = member('calm-login');
  const id = await slot(owner);
  const active = await openLogin(owner, id);
  assert.ok(active.terminal?.exit);
  for (let i = 0; i < 28; i += 1) assert.equal((await call(owner, 'POST', '/', { unit: 'nope', kind: 'api_key' })).status, 400);
  const blocked = await openLogin(owner, id);
  assert.match(blocked.sent.join(), /CREDENTIAL_RATE_LIMITED/);
  assert.equal(blocked.terminal, undefined);
  assert.equal(active.terminal.killed, undefined);
  assert.equal((await call(owner, 'POST', '/', {})).status, 429);
  const calm = await openLogin(other, await slot(other));
  assert.ok(calm.terminal?.exit);
  await calm.terminal.exit({ exitCode: 1 });
  await active.terminal.exit({ exitCode: 1 });
});

it('reserves an extra before waiting for a lease, and never routes the retired login output to its successor', async () => {
  const owner = member('overlapping-logins');
  const id = await slot(owner);
  const gate = Promise.withResolvers<void>();
  const waiting = Promise.withResolvers<void>();
  let acquired = 0;
  let released = 0;
  const delayed = { ...deps, acquireWriterLease: async () => {
    acquired += 1;
    waiting.resolve();
    await gate.promise;
    return { release() { released += 1; } };
  } };
  const first = openLogin(owner, id, {}, delayed);
  await waiting.promise;
  const second = openLogin(owner, id, {}, delayed);
  await new Promise(resolve => setTimeout(resolve, 25));
  gate.resolve();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(acquired, 1);
  assert.match(b.sent.join(), /CREDENTIAL_LOGIN_IN_PROGRESS/);
  assert.ok(a.terminal?.exit);
  const replacement = await openLogin(owner, id);
  assert.equal(released, 1);
  assert.ok(replacement.terminal?.exit);
  a.terminal.output?.('stale-code');
  await a.terminal.exit({ exitCode: 0 });
  assert.doesNotMatch(replacement.sent.join(), /stale-code/);
  assert.equal(released, 1);
  await replacement.terminal.exit({ exitCode: 1 });
});

for (const sweep of ['account', 'visibility']) {
  it('terminates the staged login on ' + sweep + ' revocation and ignores a late zero exit', async () => {
    const owner = member('terminated-' + sweep);
    const id = await slot(owner);
    const { terminal } = await openLogin(owner, id);
    assert.ok(terminal?.exit);
    fs.writeFileSync(auth(terminal.home), fakeLogin);
    if (sweep === 'account') api.database.userDb.setStatus(owner, 'disabled');
    const ended = sweep === 'account' ? terminateShellSessionsForUser(owner)
      : terminateShellSessionsWhere(session => session.userId === owner).length;
    await terminal.exit({ exitCode: 0 });
    assert.equal(ended, 1);
    assert.equal(terminal.killed, true);
    assert.equal(fs.existsSync(auth(codexCredentialHome(owner, id))), false);
    assert.equal(fs.existsSync(terminal.home), false);
  });
}

it('never reports a signalled exit with a zero code as a successful login', async () => {
  const owner = member('signalled');
  const id = await slot(owner);
  const { terminal, sent } = await openLogin(owner, id);
  assert.ok(terminal?.exit);
  fs.writeFileSync(auth(terminal.home), fakeLogin);
  await terminal.exit({ exitCode: 0, signal: 15 });
  assert.doesNotMatch(sent.join(), /Process exited with code 0/);
  assert.match(sent.join(), /CREDENTIAL_NOT_LINKED/);
  assert.equal(fs.existsSync(auth(codexCredentialHome(owner, id))), false);
});

it('cancels a pending login when the member is revoked while acquiring the PTY lease', async () => {
  const owner = member('revoked-pending');
  const id = await slot(owner);
  const gate = Promise.withResolvers<void>();
  const waiting = Promise.withResolvers<void>();
  let released = 0;
  const pending = openLogin(owner, id, {}, { ...deps, acquireWriterLease: async () => {
    waiting.resolve();
    await gate.promise;
    return { release() { released += 1; } };
  } });
  await waiting.promise;
  terminateShellSessionsForUser(owner);
  gate.resolve();
  const { terminal } = await pending;
  assert.equal(terminal, undefined);
  assert.equal(released, 1);
});
