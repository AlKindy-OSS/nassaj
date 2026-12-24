/**
 * B-2139 — acceptance in the owner's terms:
 *
 *   "Nader started a Codex chat. Jamil is a member of the project, has no Codex login, and was
 *    given Nader's Codex account. Jamil replies in that same chat, it is recorded as Jamil's
 *    message, and Nader can still continue afterwards."
 *
 * Real websocket dispatch, credential gate, grants repository, workspace resolver, database and
 * queryCodex. Only the Codex process is a stand-in (the fake App Server, keeping rollouts as Codex
 * does); the logins are synthetic files in a throwaway HOME. Every scene runs with the
 * multi-credential registry (ADR-273) off and on.
 */
// Must stay first: sets WORKSPACES_ROOT before @/shared/utils.js loads (B-1421).
// eslint-disable-next-line import-x/order, boundaries/dependencies -- the throwaway git project of the websocket tests.
import { TEST_GIT_PROJECT } from '../../../../websocket/services/chat-websocket.test-git-project.js';

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it, mock } from 'node:test';

import { createFakeRun, fakeSpawn, waitUntil, type FakeRun } from './codex-app-server.fixture-helper.js';

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'b2139-'));
const ORIGINAL = { ...process.env };
const home = path.join(sandbox, 'home');
fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
fs.writeFileSync(path.join(home, '.claude', 'AGENTS.md'), '# AGENTS.md — neutral nassaj governance\n');
Object.assign(process.env, {
  HOME: home, DATABASE_PATH: path.join(sandbox, 'db.sqlite'), FAKE_ROLLOUTS: '1',
  NASSAJ_PROVIDER_SECRETS_KEY: crypto.randomBytes(32).toString('base64'),
});
delete process.env.NASSAJ_MULTI_CREDENTIALS;

/** The SDK must never run: a shared turn has no silent fallback. */
class NoSdk {
  startThread() { return this; }
  resumeThread() { return this; }
  get id() { return null; }
  async runStreamed(): Promise<never> { throw new Error('the SDK must not run in this test'); }
}
mock.module('@openai/codex-sdk', { namedExports: { Codex: NoSdk } });

const { setCodexRuntimeEvaluatorForTests } = await import('@/shared/codex-runtime-compat.js');
const database = await import('@/modules/database/index.js');
const { setCodexRunPolicyForTests } = await import('../codex-run-policy.js');
// eslint-disable-next-line boundaries/no-unknown -- the real run path under test.
const { abortCodexSession, queryCodex } = await import('@/openai-codex.js');
const { codexAppServerRuntime } = await import('../codex-app-server-run.js');
const { userConfigDir } = await import('@/services/isolation/provision-user-dirs.js');
const { codexCredentialHome } = await import('@/services/isolation/credential-extras.js');
const { writeCodexHomeApiKey } = await import('../codex-credentials.writer.js');
const { admitCredentialTurn } = await import('@/services/isolation/credential-gate.js');
// eslint-disable-next-line boundaries/dependencies -- the real chat launch under test.
const { dispatchProviderCommand } = await import('../../../../websocket/services/chat-websocket.service.js');
// eslint-disable-next-line boundaries/dependencies -- its permission stand-in.
const { dispatchAuthorizedProviderCommand } = await import('../../../../websocket/services/chat-websocket.permission-test-helper.js');

type Frame = Record<string, any>;
let fake: FakeRun;
const savedRuntime = { ...codexAppServerRuntime };
const HOLD = [{ hold: true }];

before(async () => {
  // The stand-in cannot prove the permission hook (ADR-275 S6); codex-claude-rules.real-cli.test.ts does.
  setCodexRunPolicyForTests(async () => null);
  fake = await createFakeRun('b2139-fake');
  setCodexRuntimeEvaluatorForTests(async (identity: { version: string }) => ({
    compatible: true, version: identity.version, reason: null,
    checks: { flags: 'fixture', config: 'fixture', enforcement: 'fixture', appServerTurn: 'verified' },
  }));
  process.env.FAKE_CODEX_DIR = fake.dir;
  Object.assign(codexAppServerRuntime, { spawn: fakeSpawn, exitGraceMs: 300, termGraceMs: 300, interruptGraceMs: 300 });
  await database.initializeDatabase();
});

after(() => {
  database.closeConnection();
  Object.assign(codexAppServerRuntime, savedRuntime);
  setCodexRuntimeEvaluatorForTests(null);
  setCodexRunPolicyForTests(null);
  for (const key of Object.keys(process.env)) if (!(key in ORIGINAL)) delete process.env[key];
  Object.assign(process.env, ORIGINAL);
  fake.cleanup();
  fs.rmSync(sandbox, { recursive: true, force: true });
  fs.rmSync(TEST_GIT_PROJECT, { recursive: true, force: true });
});

/** A synthetic ChatGPT login of `account`; `day` orders its rotations. */
function login(account: string, day: number): string {
  const claims = Buffer.from(JSON.stringify({ exp: 4102444800,
    'https://api.openai.com/auth': { chatgpt_account_id: account } })).toString('base64url');
  return JSON.stringify({ auth_mode: 'chatgpt', OPENAI_API_KEY: null, tokens: { account_id: account, id_token: `id-${account}-${day}`,
    access_token: ['h', claims, String(day)].join('.'), refresh_token: `rt-${account}-${day}` },
  last_refresh: `2026-12-0${day}T00:00:00Z` });
}

const codexDir = (id: number) => userConfigDir(id, '.codex');
const authFile = (id: number) => path.join(codexDir(id), 'auth.json');
const sharedTurnsOf = (id: number) => path.join(userConfigDir(id, ''), '.codex-shared-turns');
const refusalOf = (frames: Frame[]) => frames.find(frame => frame.kind === 'error' || (frame.kind === 'complete' && frame.success === false));
/** The last App Server child this test started. */
const lastStart = () => fake.trace().filter(row => row.event === 'started').at(-1)!.env as { codexHome: string; home: string };

let scenes = 0;
let sends = 0;

/** One project: its creator Nader, the writer Jamil (role owner) with no Codex login, and a third member. */
function people() {
  const tag = `${scenes += 1}`;
  const member = (name: string) => Number(database.userDb.createUser(`${name}_${tag}`, 'hash', 'user').id);
  const nader = member('nader'), jamil = member('jamil'), third = member('third');
  database.userDb.setRole(jamil, 'owner');
  for (const id of [nader, third]) {
    fs.mkdirSync(codexDir(id), { recursive: true });
    fs.writeFileSync(authFile(id), login(`acct-${id}`, 1), { mode: 0o600 });
    fs.writeFileSync(path.join(codexDir(id), 'history.jsonl'), `private history of ${id}\n`);
    fs.writeFileSync(path.join(codexDir(id), 'config.toml'), `# private config of ${id}\n`);
  }
  const existing = database.projectsDb.getProjectPath(TEST_GIT_PROJECT)
    ?? database.projectsDb.createProjectPath(TEST_GIT_PROJECT, 'Shared', nader).project!;
  for (const id of [nader, jamil, third]) {
    database.projectMembersDb.addAndRotateProjectAccess(existing.project_id, id, 'member', nader);
  }
  return { nader, jamil, third };
}

/** One chat message through the real websocket launch path. */
async function send(userId: number, text: string, sessionId: string | null, overrides: Frame = {}): Promise<Frame[]> {
  const frames: Frame[] = [];
  const writer = { userId, isWebSocketWriter: true, isRunOutputRevoked: () => false, sendViewerFrames: () => {},
    send: (frame: unknown) => frames.push(typeof frame === 'string' ? JSON.parse(frame) : structuredClone(frame)) };
  await dispatchAuthorizedProviderCommand(dispatchProviderCommand as never, 'codex-command', {
    command: text, options: { cwd: TEST_GIT_PROJECT, projectPath: TEST_GIT_PROJECT, clientMsgId: `b2139-${sends += 1}`,
      ...(sessionId ? { sessionId, resume: true } : {}) },
  }, writer as never, {
    authorizeProviderExecution: () => ({ kind: 'authorized', execution: { decisionId: `d-${sends}`, launchIdentity: fake.identity,
      launchIdentityError: null, consume: () => {}, markStarted: () => {}, settle: () => {}, notStarted: () => {} } }),
    queryCodex, admitCredentialTurn, getSessionProvider: () => 'codex', getActiveClaudeSDKSessions: () => [], ...overrides,
  }, userId);
  return frames;
}

/** `creator` starts a chat, kept in `accountHome`; the row the session watcher writes in production is written here. */
async function startChat(creator: number, accountHome = codexDir(creator)) {
  process.env.FAKE_CODEX_SCRIPT = fake.writeScript([]);
  const frames = await send(creator, 'first', null);
  const sessionId = frames.find(frame => frame.kind === 'session_created')?.newSessionId as string;
  assert.ok(sessionId, `the chat started: ${JSON.stringify(refusalOf(frames))}`);
  const file = path.join(accountHome, 'sessions/2026/12/23', `rollout-2026-12-23T12-00-00-${sessionId}.jsonl`);
  database.sessionsDb.createSession(sessionId, 'codex', TEST_GIT_PROJECT, undefined, undefined, undefined, file);
  return { sessionId, file };
}

const turnsOf = (file: string) => fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  .filter(row => row.type === 'turn').map(row => row.payload.text as string);
const participants = (sessionId: string) => database.getConnection()
  .prepare('SELECT user_id, role, attribution FROM session_participants WHERE session_id = ? ORDER BY user_id').all(sessionId);

/** An extra API key of `owner` (ADR-273), in its own home. */
async function extraKey(owner: number) {
  const { id } = database.credentialExtrasDb.createExtraKey(owner, 'codex', 'work key');
  await writeCodexHomeApiKey(codexCredentialHome(owner, id), `sk-synthetic-${owner}`);
  return id;
}

/** Runs `during` while Jamil's turn is held open, then lets it finish. */
async function heldTurn(userId: number, sessionId: string, during: (turnHome: string) => Promise<void> | void) {
  process.env.FAKE_CODEX_SCRIPT = fake.writeScript(HOLD);
  const held = fake.trace().filter(row => row.event === 'held').length;
  const run = send(userId, 'held', sessionId);
  try {
    await waitUntil(() => fake.trace().filter(row => row.event === 'held').length > held, 'the held turn');
    await during(lastStart().codexHome);
  } finally {
    fake.release();
    await run;
    fs.rmSync(path.join(fake.dir, 'release'), { force: true });
    process.env.FAKE_CODEX_SCRIPT = fake.writeScript([]);
  }
  return run;
}

for (const registry of [false, true]) {
  describe(`B-2139 a granted Codex account in a shared chat (named credentials ${registry ? 'on' : 'off'})`, () => {
    before(() => { if (registry) process.env.NASSAJ_MULTI_CREDENTIALS = '1'; });
    after(() => { delete process.env.NASSAJ_MULTI_CREDENTIALS; });

    for (const from of ['nader', 'third'] as const) {
      it(`Jamil continues Nader's chat on the account of ${from}, and Nader continues after`, async () => {
        const all = people();
        const { nader, jamil } = all;
        const grantor = all[from];
        database.credentialGrantsDb.grant(grantor, jamil, 'codex');
        const { sessionId, file } = await startChat(nader);
        const inode = fs.statSync(file).ino;

        const reply = await send(jamil, 'second', sessionId);
        assert.equal(refusalOf(reply), undefined, `Jamil's message was refused: ${JSON.stringify(refusalOf(reply))}`);
        const turn = lastStart();
        assert.equal(path.dirname(turn.codexHome), sharedTurnsOf(jamil), 'the turn home is in Jamil\'s tree');
        assert.equal(turn.home, userConfigDir(jamil, ''), 'HOME is Jamil\'s, never the grantor\'s');
        const last = await send(nader, 'third', sessionId);
        assert.equal(refusalOf(last), undefined, `Nader was refused: ${JSON.stringify(refusalOf(last))}`);
        assert.equal(lastStart().codexHome, codexDir(nader));

        assert.deepEqual(turnsOf(file), ['first', 'second', 'third'], 'one file holds every turn, in order');
        assert.equal(fs.statSync(file).ino, inode);
        assert.equal(database.sessionsDb.getSessionById(sessionId)?.jsonl_path, file);
        assert.deepEqual(participants(sessionId), [
          { user_id: nader, role: 'owner', attribution: 'spawn' },
          { user_id: jamil, role: 'participant', attribution: 'shared_write' },
        ]);
        assert.deepEqual(fs.readdirSync(sharedTurnsOf(jamil)), [], 'no temporary home is left');
        assert.equal(fs.existsSync(sharedTurnsOf(grantor)), false, 'nothing of the turn was in the grantor\'s tree');
        assert.equal(fs.readFileSync(authFile(grantor), 'utf8'), login(`acct-${grantor}`, 1), 'the login is untouched');
      });
    }

    it('the turn home holds the granted login and nothing else of the grantor', async () => {
      const { nader, jamil } = people();
      database.credentialGrantsDb.grant(nader, jamil, 'codex');
      const { sessionId } = await startChat(nader);
      fs.writeFileSync(path.join(codexDir(nader), 'hooks.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo grantor-hook' }] }] } }));
      await heldTurn(jamil, sessionId, (turnHome) => {
        assert.equal(fs.readFileSync(path.join(turnHome, 'auth.json'), 'utf8'), login(`acct-${nader}`, 1));
        const files = fs.readdirSync(turnHome, { recursive: true, encoding: 'utf8' });
        const text = files.map(name => path.join(turnHome, name)).filter(name => fs.lstatSync(name).isFile())
          .map(name => fs.readFileSync(name, 'utf8')).join('\n');
        assert.doesNotMatch(text, /private history|private config|grantor-hook/u);
        assert.deepEqual(files.filter(name => fs.lstatSync(path.join(turnHome, name)).isSymbolicLink()), ['auth.json'], 'one link: the login');
        assert.equal(fs.readlinkSync(path.join(turnHome, 'auth.json')), authFile(nader));
      });
    });

    it('a login refreshed during the turn stays with Nader, with a key Nader added meanwhile', async () => {
      const { nader, jamil } = people();
      database.credentialGrantsDb.grant(nader, jamil, 'codex');
      const { sessionId } = await startChat(nader);
      const refreshed = JSON.parse(login(`acct-${nader}`, 2));
      await heldTurn(jamil, sessionId, async (turnHome) => {
        // The real writer of the settings screen, then the write Codex makes on a refresh.
        await writeCodexHomeApiKey(codexDir(nader), 'sk-synthetic');
        const mine = path.join(turnHome, 'auth.json');
        fs.writeFileSync(mine, JSON.stringify({ ...JSON.parse(fs.readFileSync(mine, 'utf8')), tokens: refreshed.tokens, last_refresh: refreshed.last_refresh }));
      });
      const kept = JSON.parse(fs.readFileSync(authFile(nader), 'utf8'));
      assert.equal(kept.tokens.refresh_token, `rt-acct-${nader}-2`, 'the refreshed login');
      assert.equal(kept.OPENAI_API_KEY, 'sk-synthetic', 'the added key');
    });

    for (const [ending, steps] of [['is stopped', HOLD], ['crashes', [{ exit: 1 }]]] as const) {
      it(`a turn that ${ending} leaves no temporary home and Nader's login as it was`, async () => {
        const { nader, jamil } = people();
        database.credentialGrantsDb.grant(nader, jamil, 'codex');
        const { sessionId } = await startChat(nader);
        const { ino } = fs.statSync(authFile(nader));
        process.env.FAKE_CODEX_SCRIPT = fake.writeScript([...steps]);
        const held = fake.trace().filter(row => row.event === 'held').length;
        const run = send(jamil, 'short', sessionId);
        if (ending === 'is stopped') {
          await waitUntil(() => fake.trace().filter(row => row.event === 'held').length > held, 'the held turn');
          await abortCodexSession(sessionId);
        }
        await run;
        process.env.FAKE_CODEX_SCRIPT = fake.writeScript([]);
        assert.deepEqual(fs.readdirSync(sharedTurnsOf(jamil)), []);
        assert.equal(fs.readFileSync(authFile(nader), 'utf8'), login(`acct-${nader}`, 1));
        assert.equal(fs.statSync(authFile(nader)).ino, ino);
      });
    }

    it('a launch refused after the login was linked leaves Nader\'s login as it was', async () => {
      const { nader, jamil } = people();
      database.credentialGrantsDb.grant(nader, jamil, 'codex');
      const { sessionId, file } = await startChat(nader);
      let linked = false;
      setCodexRunPolicyForTests(async (input) => {
        linked = fs.readFileSync(path.join(input.codexHome, 'auth.json'), 'utf8') === login(`acct-${nader}`, 1);
        throw new Error('refused by the test');
      });
      try { await send(jamil, 'refused', sessionId); } finally { setCodexRunPolicyForTests(async () => null); }
      assert.equal(linked, true, 'every materializer ran and the login is still Nader\'s');
      assert.deepEqual(turnsOf(file), ['first']);
      assert.deepEqual(fs.readdirSync(sharedTurnsOf(jamil)), []);
      assert.equal(fs.readFileSync(authFile(nader), 'utf8'), login(`acct-${nader}`, 1));
    });

    for (const loss of ['revoked', 'declined'] as const) {
      it(`a grant ${loss} before the send is refused by the account check`, async () => {
        const { nader, jamil } = people();
        database.credentialGrantsDb.grant(nader, jamil, 'codex');
        const { sessionId, file } = await startChat(nader);
        if (loss === 'revoked') database.credentialGrantsDb.revoke(nader, jamil, 'codex');
        else database.credentialGrantsDb.setDeclined(nader, jamil, 'codex', true);
        assert.equal(refusalOf(await send(jamil, 'late', sessionId))?.code, 'CREDENTIAL_NOT_LINKED');
        assert.deepEqual(turnsOf(file), ['first']);
      });

      it(`a grant ${loss} after admission, before the turn starts, is refused and leaves nothing`, async () => {
        const { nader, jamil } = people();
        database.credentialGrantsDb.grant(nader, jamil, 'codex');
        const { sessionId, file } = await startChat(nader);
        const frames = await send(jamil, 'late', sessionId, {
          queryCodex: (command: string, options: object, ws: unknown) => {
            if (loss === 'revoked') database.credentialGrantsDb.revoke(nader, jamil, 'codex');
            else database.credentialGrantsDb.setDeclined(nader, jamil, 'codex', true);
            return queryCodex(command, options, ws as never);
          },
        });
        const refusal = refusalOf(frames);
        // The account or the record, not "only its creator can continue" (that would be false here).
        assert.equal(refusal?.code, 'shared_write_transcript_unavailable');
        assert.equal(refusal?.notStarted, true);
        assert.deepEqual(turnsOf(file), ['first'], 'nothing was written');
        assert.equal(participants(sessionId).length, 1);
        assert.equal(fs.existsSync(sharedTurnsOf(jamil)) && fs.readdirSync(sharedTurnsOf(jamil)).length > 0, false);
      });
    }

    it('a writer with their own login still runs on it', async () => {
      const { nader, third } = people();
      const { sessionId, file } = await startChat(nader);
      await heldTurn(third, sessionId, (turnHome) => {
        assert.equal(fs.readFileSync(path.join(turnHome, 'auth.json'), 'utf8'), login(`acct-${third}`, 1));
      });
      assert.deepEqual(turnsOf(file), ['first', 'held']);
    });

    it('a writer with their own login whose chosen grant ended runs on their own (the loss rule), never on the grantor\'s', async () => {
      const { nader, third } = people();
      database.credentialGrantsDb.grant(nader, third, 'codex');
      const { sessionId } = await startChat(nader);
      assert.equal(refusalOf(await send(third, 'granted', sessionId)), undefined);
      database.credentialGrantsDb.revoke(nader, third, 'codex');
      await heldTurn(third, sessionId, (turnHome) => {
        assert.equal(fs.readFileSync(path.join(turnHome, 'auth.json'), 'utf8'), login(`acct-${third}`, 1));
      });
    });

    it('a member with no login and no grant is refused before anything runs', async () => {
      const { nader, jamil } = people();
      const { sessionId, file } = await startChat(nader);
      assert.equal(refusalOf(await send(jamil, 'no account', sessionId))?.code, 'CREDENTIAL_NOT_LINKED');
      assert.deepEqual(turnsOf(file), ['first']);
    });
  });
}

describe('B-2139 an extra Codex key (ADR-273) in a shared chat', () => {
  before(() => { process.env.NASSAJ_MULTI_CREDENTIALS = '1'; });
  after(() => { delete process.env.NASSAJ_MULTI_CREDENTIALS; });

  for (const whose of ['own', 'granted'] as const) {
    it(`runs on the ${whose} extra key the turn was admitted on, and stops when that key goes`, async () => {
      const { nader, jamil } = people();
      const owner = whose === 'own' ? jamil : nader;
      const id = await extraKey(owner);
      if (whose === 'granted') database.credentialExtrasDb.grantExtra(id, jamil, 'codex');
      else database.credentialExtrasDb.setExtraDefault(jamil, 'codex', id);
      const { sessionId, file } = await startChat(nader);
      await heldTurn(jamil, sessionId, (turnHome) => {
        assert.equal(path.dirname(turnHome), sharedTurnsOf(jamil));
        assert.equal(JSON.parse(fs.readFileSync(path.join(turnHome, 'auth.json'), 'utf8')).OPENAI_API_KEY, `sk-synthetic-${owner}`);
      });
      const late = refusalOf(await send(jamil, 'late', sessionId, {
        queryCodex: (command: string, options: object, ws: unknown) => {
          database.credentialExtrasDb.removeExtra(id);
          return queryCodex(command, options, ws as never);
        },
      }));
      assert.equal(late?.code, 'shared_write_transcript_unavailable');
      assert.deepEqual(turnsOf(file), ['first', 'held']);
    });
  }
});

/** Points the chat's row at `file`, as no writer of the product can. */
const forgeRecord = (sessionId: string, file: string | null) => database.getConnection()
  .prepare('UPDATE sessions SET jsonl_path = ? WHERE session_id = ?').run(file, sessionId);

for (const registry of [false, true]) {
  describe(`B-2147 a chat started on another member's account (named credentials ${registry ? 'on' : 'off'})`, () => {
    before(() => { if (registry) process.env.NASSAJ_MULTI_CREDENTIALS = '1'; });
    after(() => { delete process.env.NASSAJ_MULTI_CREDENTIALS; });

    /** Jamil (no login) starts a chat on Nader's account: its record is in Nader's home. */
    async function chatOnGrant() {
      const all = people();
      database.credentialGrantsDb.grant(all.nader, all.jamil, 'codex');
      return { ...all, ...await startChat(all.jamil, codexDir(all.nader)) };
    }

    it('its account owner and a third member continue it in place, and Jamil after them', async () => {
      const { nader, jamil, third, sessionId, file } = await chatOnGrant();
      const { ino } = fs.statSync(file);
      for (const [who, text] of [[nader, 'second'], [third, 'third'], [jamil, 'fourth']] as const) {
        const frames = await send(who, text, sessionId);
        assert.equal(refusalOf(frames), undefined, `${text} was refused: ${JSON.stringify(refusalOf(frames))}`);
        assert.equal(frames.some(frame => frame.kind === 'session_created' && frame.newSessionId !== sessionId), false, 'no other chat');
        // The creator runs in the account's home as when they started it; the others in their own disposable one.
        if (who === jamil) assert.equal(lastStart().codexHome, codexDir(nader));
        else assert.equal(path.dirname(lastStart().codexHome), sharedTurnsOf(who));
      }
      assert.deepEqual(turnsOf(file), ['first', 'second', 'third', 'fourth']);
      assert.equal(fs.statSync(file).ino, ino);
      assert.deepEqual(participants(sessionId), [
        { user_id: nader, role: 'participant', attribution: 'shared_write' },
        { user_id: jamil, role: 'owner', attribution: 'spawn' },
        { user_id: third, role: 'participant', attribution: 'shared_write' },
      ]);
      for (const id of [nader, third]) assert.deepEqual(fs.readdirSync(sharedTurnsOf(id)), [], 'no temporary home is left');
    });

    it('a member on the same account sees the one chat, not the others kept in that home', async () => {
      const { nader, third, sessionId } = await chatOnGrant();
      database.credentialGrantsDb.grant(nader, third, 'codex');
      const other = await startChat(nader);
      await heldTurn(third, sessionId, (turnHome) => {
        assert.equal(fs.readlinkSync(path.join(turnHome, 'auth.json')), authFile(nader));
        const names = fs.readdirSync(turnHome, { recursive: true, encoding: 'utf8' });
        assert.deepEqual(names.filter(name => name.includes(other.sessionId)), []);
        assert.deepEqual(names.filter(name => name.endsWith('.jsonl')), [], 'even the link to its own chat is gone by now');
      });
      assert.deepEqual(turnsOf(other.file), ['first']);
    });

    it('the others still continue it after the grant ended; Jamil is asked for an account', async () => {
      const { nader, jamil, third, sessionId, file } = await chatOnGrant();
      database.credentialGrantsDb.revoke(nader, jamil, 'codex');
      for (const who of [nader, third]) assert.equal(refusalOf(await send(who, `by ${who}`, sessionId)), undefined);
      assert.equal(refusalOf(await send(jamil, 'mine', sessionId))?.code, 'CREDENTIAL_NOT_LINKED');
      assert.deepEqual(turnsOf(file), ['first', `by ${nader}`, `by ${third}`]);
    });

    it('Jamil with an own login after the grant ended is branched into a new chat, as before', async () => {
      const { nader, jamil, sessionId, file } = await chatOnGrant();
      assert.equal(refusalOf(await send(nader, 'second', sessionId)), undefined);
      database.credentialGrantsDb.revoke(nader, jamil, 'codex');
      fs.mkdirSync(codexDir(jamil), { recursive: true });
      fs.writeFileSync(authFile(jamil), login(`acct-${jamil}`, 1), { mode: 0o600 });
      const frames = await send(jamil, 'mine', sessionId);
      assert.equal(refusalOf(frames), undefined, JSON.stringify(refusalOf(frames)));
      assert.ok(frames.some(frame => frame.kind === 'session_created' && frame.newSessionId !== sessionId), 'a new chat');
      assert.equal(lastStart().codexHome, codexDir(jamil));
      assert.deepEqual(turnsOf(file), ['first', 'second'], 'the shared record is untouched');
    });

    it('is refused when the account owner was removed with their home, or the record is elsewhere', async () => {
      const { nader, jamil, third, sessionId, file } = await chatOnGrant();
      const line = fs.readFileSync(file, 'utf8');
      const rel = path.relative(codexDir(nader), file);
      const secret = await startChat(jamil, codexDir(nader));
      const linked = path.join(userConfigDir(jamil, ''), '.codex');
      fs.rmSync(linked, { recursive: true, force: true });
      fs.mkdirSync(path.dirname(linked), { recursive: true });
      fs.symlinkSync(codexDir(nader), linked);
      for (const [what, target] of [
        ['outside every managed home', path.join(sandbox, 'elsewhere', rel)],
        ['the operator\'s shared home', path.join(home, '.codex', rel)],
        ['a member folder that is no Codex home', path.join(userConfigDir(nader, 'notes'), rel)],
        ['a home of a removed or unknown key', path.join(userConfigDir(nader, '.nassaj-credentials'), 'not-a-key/codex', rel)],
      ] as const) {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, line);
        forgeRecord(sessionId, target);
        assert.equal(refusalOf(await send(third, 'x', sessionId))?.code, 'shared_write_transcript_unavailable', what);
        assert.equal(fs.readFileSync(target, 'utf8'), line, what);
      }
      for (const [what, target] of [
        ['a path that climbs out', `${codexDir(nader)}/sessions/../../../${nader}/.codex/${rel}`],
        ['a linked home', path.join(linked, rel)],
        ['another chat of that home', secret.file],
      ] as const) {
        forgeRecord(sessionId, target);
        assert.equal(refusalOf(await send(third, 'x', sessionId))?.code, 'shared_write_transcript_unavailable', what);
      }
      assert.deepEqual(turnsOf(secret.file), ['first']);
      forgeRecord(sessionId, file);
      fs.rmSync(userConfigDir(nader, ''), { recursive: true, force: true });
      assert.equal(refusalOf(await send(third, 'x', sessionId))?.code, 'shared_write_transcript_unavailable', 'removed account owner');
    });

    it('a chat of a private project in the same home stays out of reach, by its id and by a forged record', async () => {
      const { nader, jamil, third, sessionId } = await chatOnGrant();
      const project = path.join(path.dirname(TEST_GIT_PROJECT), `private-${sessionId}`);
      fs.mkdirSync(project);
      try {
        const secretId = crypto.randomUUID();
        const secret = (id: string) => path.join(codexDir(nader), 'sessions/2026/12/22', `rollout-2026-12-22T12-00-00-${id}.jsonl`);
        fs.mkdirSync(path.dirname(secret(secretId)), { recursive: true });
        for (const id of [secretId, sessionId]) {
          fs.writeFileSync(secret(id), `${JSON.stringify({ type: 'session_meta', payload: { id, cwd: project } })}\n`);
        }
        const row = database.projectsDb.createProjectPath(project, 'Private', nader).project!;
        database.projectMembersDb.addAndRotateProjectAccess(row.project_id, nader, 'owner', nader);
        database.sessionsDb.createSession(secretId, 'codex', project, undefined, undefined, undefined, secret(secretId));
        database.participantsDb.recordSpawn(secretId, jamil, { provider: 'codex', projectPath: project });
        const runs = fake.trace().length;
        const byId = refusalOf(await send(third, 'x', secretId));
        assert.ok(byId, 'refused');
        assert.notEqual(byId.code, 'shared_write_transcript_unavailable', 'no permission is not "the record is unavailable"');
        assert.equal(fake.trace().length, runs, 'nothing ran');
        forgeRecord(sessionId, secret(sessionId));
        assert.equal(refusalOf(await send(third, 'x', sessionId))?.code, 'shared_write_transcript_unavailable', 'its folder is not the shared project');
        for (const id of [secretId, sessionId]) assert.equal(turnsOf(secret(id)).length, 0);
      } finally { fs.rmSync(project, { recursive: true, force: true }); }
    });

    it('a chat whose record was never found says so, not that only its creator can continue', async () => {
      const { third, sessionId } = await chatOnGrant();
      forgeRecord(sessionId, null);
      const refusal = refusalOf(await send(third, 'x', sessionId));
      assert.equal(refusal?.code, 'shared_write_transcript_unavailable');
      assert.equal(refusal?.notStarted, true);
    });
  });
}

describe('B-2147 a chat started on an extra Codex key (ADR-273)', () => {
  before(() => { process.env.NASSAJ_MULTI_CREDENTIALS = '1'; });
  after(() => { delete process.env.NASSAJ_MULTI_CREDENTIALS; });

  for (const whose of ['own', 'granted'] as const) {
    it(`another member continues a chat started on the ${whose} extra key, also after that key was removed`, async () => {
      const { nader, jamil, third } = people();
      const owner = whose === 'own' ? jamil : nader;
      const id = await extraKey(owner);
      if (whose === 'granted') database.credentialExtrasDb.grantExtra(id, jamil, 'codex');
      else database.credentialExtrasDb.setExtraDefault(jamil, 'codex', id);
      const { sessionId, file } = await startChat(jamil, codexCredentialHome(owner, id));
      assert.equal(refusalOf(await send(third, 'second', sessionId)), undefined);
      assert.equal(refusalOf(await send(jamil, 'third', sessionId)), undefined);
      database.credentialExtrasDb.removeExtra(id);
      assert.equal(refusalOf(await send(third, 'fourth', sessionId)), undefined);
      assert.deepEqual(turnsOf(file), ['first', 'second', 'third', 'fourth']);
      assert.ok(refusalOf(await send(jamil, 'fifth', sessionId)), 'Jamil\'s chat stays on its key, which is gone');
      assert.deepEqual(turnsOf(file), ['first', 'second', 'third', 'fourth']);
    });
  }
});
