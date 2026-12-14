/* eslint-disable boundaries/dependencies -- the launch is proven on the real dispatch, DB and env resolver. */
/**
 * T-2212 launch proof (the ADR-255 spike, kept): a row ANOTHER member sent is
 * delivered through the REAL dispatchProviderCommand as the TARGET OWNER —
 * internal_service principal `peer-message:<id>`, the run fence armed for the
 * owner, the real permission gateway and the real credential gate — and the Claude
 * spawn env is built from `ws.userId` exactly as claude-sdk.js does
 * (`claudeSpawnEnvFor(assertModelRunActor(ws.userId))`), so the turn runs on the
 * owner's own CLAUDE_CONFIG_DIR, never the sender's.
 *
 * Real: database (migrated), project registry and members, participants, the
 * git workspace overlay binder, WebSocketWriter, the turn runner, the gateway.
 * Stand-in: only the Claude CLI (queryClaudeSDK), which records what it was given.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test, { after, before } from 'node:test';

// B-1544: the first app-side import (every path-bearing env var points into a private sandbox).
import { removeSandbox, sandboxRoot } from '@/modules/providers/tests/helpers/hermetic-sandbox.js';

const {
  getConnection, initializeDatabase, projectMembersDb, projectsDb, sessionsDb, userDb,
} = await import('@/modules/database/index.js');
const { dispatchProviderCommand } = await import('@/modules/websocket/services/chat-websocket.service.js');
const { WebSocketWriter } = await import('@/modules/websocket/services/websocket-writer.service.js');
const { authorizeRuntimeProviderExecution } = await import('@/modules/execution-permissions/runtime-gateway.js');
const { admitCredentialTurn } = await import('../../../services/isolation/credential-gate.js');
const { claudeSpawnEnvFor } = await import('../../../services/isolation/claude-spawn-env.js');
const { assertModelRunActor } = await import('../../../services/isolation/credential-actor.js');
const { resolveClaudeRequestedPermissionMode } = await import('../../../services/isolation/claude-permission-mode.js');
const { userConfigDir } = await import('../../../services/isolation/provision-user-dirs.js');
const { createPeerDeliveryTurn, peerRunUserId, readPeerDeliveryTurn } = await import('../peer-run.js');
const { createPeerTurnRunner } = await import('../peer-turn-runner.js');

type Frame = Record<string, unknown>;
type Launch = { userId: unknown; configDir: string | undefined; options: Frame; mode: string; parity: boolean };

const SESSION_ID = 'sw-launch-session-1';
let owner = 0;
let writerUser = 0;
let repo = '';
const launches: Launch[] = [];

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
}

/** The Claude CLI stand-in: the env and mode exactly as claude-sdk.js builds them from the writer it gets. */
async function queryClaudeSDK(_command: string, options: Frame, ws: { userId?: unknown; send(frame: unknown): void }) {
  const env = claudeSpawnEnvFor(assertModelRunActor(ws.userId), { ...process.env }) as NodeJS.ProcessEnv;
  const { mode, parityEnforced } = resolveClaudeRequestedPermissionMode(options as never);
  launches.push({ userId: ws.userId, configDir: env.CLAUDE_CONFIG_DIR, options, mode, parity: parityEnforced });
  const delivery = readPeerDeliveryTurn(options);
  if (delivery) delivery.consumed = true;
  ws.send({ kind: 'session_created', sessionId: SESSION_ID, provider: 'claude' });
  ws.send({ kind: 'complete', success: true, sessionId: SESSION_ID, provider: 'claude' });
}

const chatDependencies = {
  getSessionProvider: (sessionId: string | null) => (sessionId ? sessionsDb.getSessionById(sessionId)?.provider ?? null : null),
  authorizeProviderExecution: authorizeRuntimeProviderExecution,
  admitCredentialTurn,
  queryClaudeSDK,
  getActiveClaudeSDKSessions: () => [],
};

/** A Claude login on disk for the member's own tree (the credential gate's evidence). */
function linkClaudeCredential(userId: number): void {
  const dir = userConfigDir(userId, '.claude');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({
    claudeAiOauth: { accessToken: 'test-token', refreshToken: 'test-refresh', expiresAt: Date.now() + 3_600_000,
      refreshTokenExpiresAt: Date.now() + 86_400_000, scopes: ['user:inference'] },
  }));
}

/** The real runner, called as the dispatcher calls it: with the row's single run user (qa H1). */
function runner() {
  const run = createPeerTurnRunner({
    getUser: (id) => userDb.getUserById(id) as never,
    getSession: (id) => sessionsDb.getSessionById(id),
    createWriter: (userId, sessionId) => {
      const writer = new WebSocketWriter({ readyState: 1, send() {} } as never, userId);
      writer.setSessionId(sessionId);
      return writer;
    },
    dispatchProviderCommand: (type, data, writer, userId, principal) => dispatchProviderCommand(
      type, data as never, writer as never, chatDependencies as never, userId, principal),
    acquireWriterLease: async () => ({ release: () => undefined }),
    runOutsideWriterContext: (fn) => fn(),
    isUnsupportedPath: () => false,
    abortSession: () => undefined,
  });
  return (row: never, turn: ReturnType<typeof newTurn>, mode: string) => run(row, turn, mode, peerRunUserId(row));
}

before(async () => {
  process.env.PROJECT_MEMBERSHIP_ENFORCE = '1';
  await initializeDatabase();
  owner = (userDb.createUser('sw_owner', 'hash', 'user') as { id: number }).id;
  writerUser = (userDb.createUser('sw_writer', 'hash', 'user') as { id: number }).id;
  repo = fs.realpathSync(fs.mkdtempSync(path.join(sandboxRoot, 'sw-repo-')));
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.name', 'Peer Spike');
  git(repo, 'config', 'user.email', 'peer-spike@example.test');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  git(repo, 'add', 'a.txt');
  git(repo, 'commit', '-m', 'chore: base');
  const projectId = projectsDb.createProjectPath(repo, 'PeerSpike', owner).project?.project_id ?? '';
  projectMembersDb.addAndRotateProjectAccess(projectId, writerUser, 'member', owner);
  for (const id of [owner, writerUser]) linkClaudeCredential(id);
  // The owner starts the conversation (a fresh turn binds the session's overlay).
  const ownerWriter = new WebSocketWriter({ readyState: 1, send() {} } as never, owner);
  await dispatchProviderCommand('claude-command', { type: 'claude-command', command: 'start',
    options: { cwd: repo, clientMsgId: 'owner-start-1' } } as never, ownerWriter, chatDependencies as never, owner,
  Object.freeze({ id: owner, role: 'user', authenticationKind: 'session', authorizationGeneration: 1 }));
  assert.equal(launches.length, 1, 'the owner\'s first turn launched');
  const transcript = path.join(sandboxRoot, `${SESSION_ID}.jsonl`);
  fs.writeFileSync(transcript, '');
  sessionsDb.createSession(SESSION_ID, 'claude', repo, 'Spike', undefined, undefined, transcript);
  getConnection().prepare(`INSERT INTO session_participants (session_id, user_id, role, attribution)
    VALUES (?, ?, 'owner', 'spawn')`).run(SESSION_ID, owner);
});

after(() => {
  delete process.env.PROJECT_MEMBERSHIP_ENFORCE;
  try { git(repo, 'worktree', 'prune'); } catch { /* the sandbox goes anyway */ }
  removeSandbox();
});

function deliveryRow(overrides: Frame) {
  return {
    id: `pm_${overrides.tag as string}`, to_session_id: SESSION_ID, to_user_id: owner, from_user_id: owner,
    attempts: 1, updated_at: Date.now(), from_mode: 'prompting', ...overrides,
  } as never;
}

const newTurn = (id: string) => createPeerDeliveryTurn({ peerMessageId: id, chainId: 'pc', hop: 1, ref: 'REF',
  fromMode: 'prompting', wrapped: 'peer wrapper', onResult: () => undefined });

test('T-2212: a row another member sent launches as the target owner (identity, tree, principal), never the sender', async () => {
  launches.length = 0;
  const outcome = await runner()(deliveryRow({ tag: 'x1', from_user_id: writerUser }), newTurn('pm_x1'), 'default');
  assert.equal(launches.length, 1, `not launched: ${JSON.stringify(outcome)}`);
  const [launch] = launches;
  assert.equal(launch!.userId, owner, 'ws.userId at launch is the target owner');
  assert.equal(launch!.configDir, userConfigDir(owner, '.claude'), 'the owner\'s own CLAUDE_CONFIG_DIR');
  assert.notEqual(launch!.configDir, userConfigDir(writerUser, '.claude'));
  assert.notEqual(launch!.options.sharedResume, true, 'the owner resumes their own session');
  const principal = launch!.options.authenticatedPrincipal as Frame;
  assert.equal(principal.authenticationKind, 'internal_service');
  assert.equal(principal.authenticationCredentialId, 'peer-message:pm_x1');
  assert.equal(principal.id, owner);
  assert.ok(launch!.options.permissionExecution, 'the gateway admitted the owner (run fence armed first)');
  assert.equal(launch!.mode, 'default', 'the gate\'s mode survives the parity resolver');
  assert.deepEqual(outcome, { started: true, code: null, permanent: false });
});

test('an owner\'s own row runs the same way', async () => {
  launches.length = 0;
  await runner()(deliveryRow({ tag: 'o1' }), newTurn('pm_o1'), 'default');
  assert.equal(launches[0]?.userId, owner);
  assert.equal(launches[0]?.configDir, userConfigDir(owner, '.claude'));
});

test('the stand-in derives the env as the real spawn does (claude-sdk.js source guard)', () => {
  const source = fs.readFileSync(new URL('../../../claude-sdk.js', import.meta.url), 'utf8');
  assert.match(source, /sdkOptions\.env = claudeSpawnEnvFor\(assertModelRunActor\(ws\?\.userId\), sdkOptions\.env\);/u);
});
