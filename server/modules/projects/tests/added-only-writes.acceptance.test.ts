/* eslint-disable boundaries/dependencies, boundaries/no-unknown -- walks the real gates end to end. */
/**
 * T-2278 / ADR-282 acceptance: «شخص غير مضاف في مشروع لا يمكنه الكتابه فيه … لا بحسابه ولا
 * بحساب غيره … ولا يستطيع التوجيه». Whoever is not the project's creator or in
 * project_members starts, sends, steers, stops, schedules, answers and changes nothing in it,
 * in both visibility modes, and keeps reading as before.
 *
 * Real schema, repositories, chat socket, /shell handler, terminal registry, scheduler and
 * git router. Faked: node-pty, provider env resolution, the workspace binder, the launcher.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, beforeEach, mock } from 'node:test';

import express from 'express';

// B-1544 / B-1551: must stay the first app-side import.
import { removeSandbox, sandboxRoot } from '@/modules/providers/tests/helpers/hermetic-sandbox.js';
import { installFakeHarnessOverrides } from '@/shared/__tests__/harness-binary-fixtures.js';

const ptySpawns: string[] = [];
mock.module('node-pty', {
  defaultExport: {
    spawn: (_shell: string, _args: string[], options: { cwd: string }) => {
      ptySpawns.push(options.cwd);
      return { onData() {}, onExit() {}, write() {}, resize() {}, kill() {} };
    },
  },
});
const realProviderEnv = await import('@/services/isolation/resolve-provider-env.js');
mock.module('@/services/isolation/resolve-provider-env.js', {
  namedExports: { ...realProviderEnv, resolveProviderEnv: (_user: unknown, _provider: string, base: Record<string, string>) => ({ ...base }) },
});
const realWorkspaces = await import('@/modules/session-workspaces/index.js');
const workspaceOf = (input: { projectPath: string }) => ({
  cwd: input.projectPath, logicalProjectPath: input.projectPath, isolation: 'overlay' as const, generation: 't2278',
});
mock.module('@/modules/session-workspaces/index.js', {
  namedExports: { ...realWorkspaces, resolveSessionWorkspaceForLaunch: workspaceOf, bindSessionWorkspace: workspaceOf },
});

process.env.CLAUDE_CLI_PATH = process.execPath;
const restoreHarnesses = installFakeHarnessOverrides(fs.mkdtempSync(path.join(sandboxRoot, 't2278-harness-')));

const {
  closeConnection, getConnection, initializeDatabase, invalidateProjectFormsCache, projectMembersDb,
  projectsDb, scheduledMessagesDb, sessionsDb, userDb,
} = await import('@/modules/database/index.js');
const { __resetProjectFenceStateForTests } = await import('@/modules/database/repositories/project-access.js');
const {
  handleChatConnection, isProjectPathWritableByUser, isSessionVisibleToUser, isSessionWritableByUser,
  isSharedSessionWriter, dispatchProviderCommand, __resetBtwFloodStateForTests,
} = await import('@/modules/websocket/services/chat-websocket.service.js');
const { WebSocketWriter } = await import('@/modules/websocket/services/websocket-writer.service.js');
const { addSessionMirror, listSessionMirrorSubscriptions } = await import('@/modules/websocket/services/websocket-writer.service.js');
const { pendingTurnStarts } = await import('@/modules/websocket/services/pending-turn-starts.js');
const { __registerShellSessionForTests, handleShellConnection } = await import('@/modules/websocket/services/shell-websocket.service.js');
const {
  handleProjectAccessLost, isLateRunProjectAccessLost,
} = await import('@/modules/websocket/services/project-membership-revocation.service.js');
const { onProjectAccessLost } = await import('@/modules/projects/services/project-access-events.js');
const { addMember: addMemberAs, removeMember } = await import('@/modules/projects/services/project-visibility-management.service.js');
const { createProject } = await import('@/modules/projects/services/project-management.service.js');
const { getProjectsWithSessions } = await import('@/modules/projects/services/projects-with-sessions-fetch.service.js');
const { isSessionAccessibleByUser } = await import('@/modules/providers/services/session-access.js');
const { createScheduledMessagesService } = await import('@/modules/scheduled-messages/scheduled-messages.service.js');
const { createStandaloneTerminal, resetStandaloneTerminalsForTest } = await import(
  '@/services/standalone-terminals/standalone-terminal-registry.js'
);
const monitor = await import('@/services/session-process-monitor.js');
const { default: gitRouter } = await import('@/routes/git.js');

type Mode = 'all' | 'members';
type User = { id: number; role: string };
type Frame = Record<string, any>;
type Who = 'creator' | 'added' | 'stranger' | 'starter' | 'owner' | 'removed';

const MODES: Mode[] = ['all', 'members'];
const ALLOWED: Record<Who, boolean> = {
  creator: true, added: true, owner: true, stranger: false, starter: false, removed: false,
};
/** Stopping a run in the chat one started oneself needs only that one still sees it (ADR-282 §8). */
const allowedFor = (mode: Mode, action: string): Record<Who, boolean> => (
  mode === 'all' && action === 'stop' ? { ...ALLOWED, starter: true, removed: true } : ALLOWED);
const actors = {} as Record<Who | 'admin', User>;
/** A chat each person started inside the project. */
const chats: Partial<Record<Who | 'admin', string>> = {};
let root = '';
let projectId = '';
let projectPath = '';
let gitServer: Server;
let gitUser: User | null = null;

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const settle = async () => { for (let i = 0; i < 5; i += 1) await tick(); };

function setMode(mode: Mode): void {
  process.env.PROJECT_MEMBERSHIP_ENFORCE = mode === 'members' ? '1' : '0';
}

function socketDouble(userId: number) {
  const received: Frame[] = [];
  const closes: number[] = [];
  const listeners: Record<string, Array<(arg: unknown) => unknown>> = {};
  return {
    readyState: 1, userId, received, closes,
    send: (frame: string) => { received.push(JSON.parse(frame)); },
    close: (code: number) => { closes.push(code); },
    on: (event: string, callback: (arg: unknown) => unknown) => { (listeners[event] ||= []).push(callback); },
    emit: (event: string, arg: unknown) => Promise.all((listeners[event] || []).map((callback) => callback(arg))),
  };
}

const principalOf = (user: User) => ({
  id: user.id, role: user.role, authenticationKind: 'session', authorizationGeneration: 1,
});

/** Chat dependencies that record every provider effect instead of running it. */
function recordingDependencies(user: User, effects: string[]) {
  return {
    getSessionProvider: (id: string) => sessionsDb.getSessionById(id)?.provider ?? null,
    admitCredentialTurn: () => ({ principalId: user.id, grantedBy: null }),
    authorizeProviderExecution: () => ({
      kind: 'authorized',
      execution: {
        decisionId: 'd', leaseId: 'l', mode: 'legacy',
        consume: () => ({}), markStarted() {}, settle() {}, notStarted() {},
      },
    }),
    acquireWriterLease: async () => ({ release() {} }),
    queryClaudeSDK: async () => { effects.push('launch'); },
    abortClaudeSDKSession: async (id: string) => { effects.push('stop'); return { aborted: true, reason: 'ok', sessionId: id }; },
    spawnClaudeSideQuery: async () => { effects.push('btw'); },
    getActiveClaudeSDKSessions: () => [],
    isClaudeSDKSessionActive: () => true,
  };
}

/** One chat message on a fresh socket. */
async function chat(user: User, message: Frame) {
  const socket = socketDouble(user.id);
  const effects: string[] = [];
  const dependencies = recordingDependencies(user, effects);
  handleChatConnection(socket as never, { user: principalOf(user) } as never, dependencies as never);
  await socket.emit('message', JSON.stringify(message));
  await settle();
  return { effects, received: socket.received, refusal: socket.received.find((frame) => frame.success === false) };
}

async function shell(user: User, init: Frame) {
  ptySpawns.length = 0;
  const socket = socketDouble(user.id);
  handleShellConnection(socket as never, { user: { id: user.id, role: user.role } } as never, {
    acquireWriterLease: () => ({ release() {} }),
    getSessionById: (id: string) => sessionsDb.getSessionById(id),
    stripAnsiSequences: (text: string) => text,
    normalizeDetectedUrl: () => null,
    extractUrlsFromText: () => [],
    shouldAutoOpenUrlFromOutput: () => false,
  } as never);
  await socket.emit('message', JSON.stringify({
    type: 'init', provider: 'claude', sessionId: null, hasSession: false, initialCommand: null,
    isPlainShell: false, cols: 80, rows: 24, ...init,
  }));
  await settle();
  return { spawned: [...ptySpawns], received: socket.received, closes: socket.closes };
}

const scheduler = (dispatched: string[]) => createScheduledMessagesService({
  repository: scheduledMessagesDb,
  getActiveUser: (id: number) => userDb.getUserById(id),
  sessionExists: (id: string) => Boolean(sessionsDb.getSessionById(id)),
  getSessionProvider: (id: string) => sessionsDb.getSessionById(id)?.provider,
  canWriteSession: (id: string, userId: number) => isSessionWritableByUser(id, userId),
  dispatch: async (message: { id: string }) => {
    dispatched.push(message.id);
    return { success: true, retryable: false };
  },
  personNoteCheck: () => null,
  audit: () => undefined,
} as never);

const schedule = (user: User, sessionId: string, atMs = Date.now() + 3_600_000) => scheduler([]).create(user.id, {
  sessionId, content: 'later', options: {}, scheduledFor: new Date(atMs).toISOString(),
});

async function gitPost(user: User): Promise<boolean> {
  gitUser = user;
  const { port } = gitServer.address() as AddressInfo;
  const response = await fetch(`http://127.0.0.1:${port}/git/no-such-verb`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ project: projectId }),
  });
  // The guard answers JSON; past it, Express answers its own HTML 404.
  return !String(response.headers.get('content-type')).includes('json');
}

const isRefused = async (work: Promise<unknown>) => work.then(() => false, () => true);

function addMember(user: User): void {
  projectMembersDb.addAndRotateProjectAccess(projectId, user.id, 'member', actors.creator.id);
}

function startChat(id: string, user: User, folder: string): string {
  sessionsDb.createSession(id, 'claude', folder, id);
  getConnection().prepare("INSERT INTO session_participants (session_id, user_id, role, attribution) VALUES (?, ?, 'owner', 'spawn')")
    .run(id, user.id);
  return id;
}

function newProject(name: string, creator: User | null): { id: string; folder: string } {
  const folder = fs.mkdtempSync(path.join(root, `${name}-`));
  return { folder, id: projectsDb.createProjectPath(folder, name, creator?.id ?? null).project!.project_id };
}

/** Every way to act in a project: true when it went through. */
const ACTIONS: Record<string, (user: User, ownChat: string) => Promise<boolean> | boolean> = {
  'start a chat': async (user) => (await chat(user, {
    type: 'claude-command', command: 'hi', options: { cwd: projectPath },
  })).effects.includes('launch'),
  'send in a chat': async (user, id) => (await chat(user, {
    type: 'claude-command', command: 'hi', options: { cwd: projectPath, sessionId: id, resume: true },
  })).effects.includes('launch'),
  // No turn runs here, so a steer that passes the write gate ends at the next one.
  steer: async (user, id) => (await chat(user, {
    type: 'session-steer', sessionId: id, turnId: randomUUID(), clientMsgId: randomUUID(), text: 'go left',
  })).received.some((frame) => frame.code === 'turn_not_active'),
  stop: async (user, id) => (await chat(user, {
    type: 'abort-session', sessionId: id, provider: 'claude',
  })).effects.includes('stop'),
  'side question': async (user, id) => (await chat(user, {
    type: 'btw-query', btwId: 'b', sessionId: id, question: 'q',
  })).effects.includes('btw'),
  schedule: (user, id) => { try { return Boolean(schedule(user, id)); } catch { return false; } },
  'open a shell': async (user) => (await shell(user, { projectPath })).spawned.length === 1,
  'open a shell on a chat': async (user, id) => (await shell(user, {
    projectPath, sessionId: id, hasSession: true,
  })).spawned.length === 1,
  'open a terminal': (user) => createStandaloneTerminal({
    userId: user.id, cwd: projectPath, writerLease: { release() {} },
  } as never).ok,
  'scheduled new chat, API run': (user) => isProjectPathWritableByUser(projectPath, user.id),
  'rename or delete a chat': (user, id) => isSessionAccessibleByUser(id, projectPath, user.id, 'write'),
  'edit files': (user) => projectsDb.isProjectWritableByUser(projectId, user.id),
  'git write': (user) => gitPost(user),
  'register a sub-folder': async (user) => {
    const sub = fs.mkdtempSync(path.join(projectPath, 'sub-'));
    return !(await isRefused(createProject({ projectPath: sub, customName: 'sub', createdBy: user.id })));
  },
};

before(async () => {
  closeConnection();
  root = fs.realpathSync(fs.mkdtempSync(path.join(sandboxRoot, 't2278-')));
  process.env.WORKSPACES_ROOT = root;
  await initializeDatabase();
  for (const who of ['creator', 'added', 'stranger', 'starter', 'removed'] as const) {
    actors[who] = userDb.createUser(`t2278_${who}`, 'hash', 'user') as User;
  }
  actors.owner = userDb.createUser('t2278_owner', 'hash', 'owner') as User;
  actors.admin = userDb.createUser('t2278_admin', 'hash', 'admin') as User;

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { (req as unknown as { user: User | null }).user = gitUser; next(); });
  app.use('/git', gitRouter);
  gitServer = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => gitServer.once('listening', resolve));
});

beforeEach(() => {
  setMode('all');
  __resetProjectFenceStateForTests();
  __resetBtwFloodStateForTests();
  ({ id: projectId, folder: projectPath } = newProject('proj', actors.creator));
  addMember(actors.added);
  for (const who of ['creator', 'added', 'starter', 'removed', 'owner'] as const) {
    chats[who] = startChat(`${projectId}-${who}`, actors[who], projectPath);
  }
  addMember(actors.removed);
  removeMember(projectId, actors.removed.id, actors.creator.id);
  invalidateProjectFormsCache();
});

after(async () => {
  await new Promise((resolve) => gitServer.close(resolve));
  resetStandaloneTerminalsForTest();
  restoreHarnesses();
  delete process.env.PROJECT_MEMBERSHIP_ENFORCE;
  delete process.env.WORKSPACES_ROOT;
  closeConnection();
  removeSandbox();
});

for (const mode of MODES) {
  for (const [action, run] of Object.entries(ACTIONS)) {
    test(`[${mode}] ${action}: only the creator, added people and the platform owner`, async () => {
      setMode(mode);
      const outcome = {} as Record<Who, boolean>;
      for (const who of Object.keys(ALLOWED) as Who[]) {
        outcome[who] = await run(actors[who], chats[who] ?? chats.creator!);
      }
      assert.deepEqual(outcome, allowedFor(mode, action));
    });
  }

  test(`[${mode}] someone not added does not stop a run in another person's chat`, async () => {
    setMode(mode);
    const stop = { type: 'abort-session', sessionId: chats.creator!, provider: 'claude' };
    for (const who of ['stranger', 'starter', 'removed'] as const) {
      for (const command of [{}, { commandId: randomUUID() }]) {
        assert.deepEqual((await chat(actors[who], { ...stop, ...command })).effects, [], who);
      }
    }
    const own = { ...stop, sessionId: chats.removed!, commandId: randomUUID() };
    assert.deepEqual((await chat(actors.removed, own)).effects, mode === 'all' ? ['stop'] : [], 'their own chat');
  });

  test(`[${mode}] answering another person's prompt needs being added`, () => {
    setMode(mode);
    const allowed = (who: Who) => isSharedSessionWriter(chats.creator!, actors[who].id);
    assert.equal(allowed('added'), true);
    for (const who of ['stranger', 'starter', 'removed'] as const) assert.equal(allowed(who), false, who);
  });

  test(`[${mode}] nobody outside the project can add themselves to it`, () => {
    setMode(mode);
    for (const who of ['stranger', 'starter', 'removed'] as const) {
      assert.throws(() => addMemberAs(projectId, actors[who].id, 'member', actors[who].id), /Project not found/u, who);
    }
  });

  test(`[${mode}] naming another folder does not get a removed person back into a chat`, async () => {
    setMode(mode);
    const own = newProject('own', actors.removed);
    const { effects, refusal } = await chat(actors.removed, {
      type: 'claude-command', command: 'hi', options: { cwd: own.folder, sessionId: chats.removed, resume: true },
    });
    assert.deepEqual(effects, []);
    assert.equal(refusal?.notStarted, true);
    const pty = await shell(actors.removed, { projectPath: own.folder, sessionId: chats.removed, hasSession: true });
    assert.deepEqual(pty.spawned, []);
    assert.deepEqual(pty.closes, [4404]);
  });

  test(`[${mode}] a message scheduled before the removal is not delivered after it`, async () => {
    setMode(mode);
    addMember(actors.starter);
    const { id } = schedule(actors.starter, chats.starter!);
    getConnection().prepare("UPDATE scheduled_messages SET available_at = ?, scheduled_for = ? WHERE id = ?")
      .run('2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z', id);
    removeMember(projectId, actors.starter.id, actors.creator.id);
    const dispatched: string[] = [];
    await scheduler(dispatched).tick();
    assert.equal(dispatched.includes(id), false);
    assert.equal(scheduledMessagesDb.getOwned(id, actors.starter.id)?.lastErrorCode, 'session_write_revoked');
  });

  test(`[${mode}] a server-started turn follows the rule of the chat's own project`, async () => {
    setMode(mode);
    const run = async (who: Who) => {
      const effects: string[] = [];
      const own = newProject('elsewhere', actors[who]);
      const primary = socketDouble(actors[who].id);
      await dispatchProviderCommand('claude-command', {
        type: 'claude-command', command: 'hi', options: { cwd: own.folder, sessionId: chats[who], resume: true },
      } as never, new WebSocketWriter(primary as never, actors[who].id), recordingDependencies(actors[who], effects) as never,
      actors[who].id, principalOf(actors[who]) as never);
      return { effects, code: primary.received.at(-1)?.code, error: primary.received.at(-1)?.error };
    };
    assert.deepEqual((await run('added')).effects, ['launch']);
    const removed = await run('removed');
    assert.deepEqual(removed.effects, []);
    if (mode === 'all') assert.equal(removed.code, 'project_write_required');
    else assert.equal(removed.error, 'Project not found');
  });

  test(`[${mode}] account linking works for someone added to nothing, and only that`, async () => {
    setMode(mode);
    const link = await shell(actors.stranger, { projectPath: '', isPlainShell: true, initialCommand: 'claude auth login' });
    assert.equal(link.spawned.length, 1, JSON.stringify(link.received));
    assert.equal(link.spawned[0], path.join(fs.realpathSync(os.homedir()), '.nassaj-account-link'));
    assert.equal(fs.statSync(link.spawned[0]).mode & 0o777, 0o700);
    for (const initialCommand of ['claude auth login; id', 'id', 'claude auth login && id']) {
      const free = await shell(actors.stranger, { projectPath: '', isPlainShell: true, initialCommand });
      assert.deepEqual(free.spawned, [], initialCommand);
    }
    const inside = await shell(actors.stranger, { projectPath, isPlainShell: true, initialCommand: 'claude auth login' });
    assert.notEqual(inside.spawned[0], projectPath, 'never inside a project the person was not added to');
  });
}

test('refusals say "ask to be added" only for a project the person can see', async () => {
  const start = { type: 'claude-command', command: 'hi', options: { cwd: projectPath } };
  const seen = await chat(actors.stranger, start);
  assert.equal(seen.refusal?.code, 'project_write_required');
  assert.equal((await shell(actors.stranger, { projectPath })).received.at(-1)?.code, 'project_write_required');
  setMode('members');
  const hidden = await chat(actors.stranger, start);
  assert.equal(hidden.refusal?.error, 'Project not found');
  assert.equal(hidden.refusal?.code, undefined);
});

test('reading is unchanged: everyone reads in mode all, only added people in mode members', async () => {
  const readers = (who: Who) => projectsDb.isProjectVisibleToUser(projectId, actors[who].id)
    && isSessionVisibleToUser(chats.creator!, actors[who].id) && isSessionAccessibleByUser(chats.creator!, projectPath, actors[who].id, 'read');
  for (const who of Object.keys(ALLOWED) as Who[]) assert.equal(readers(who), true, who);
  setMode('members');
  for (const who of Object.keys(ALLOWED) as Who[]) assert.equal(readers(who), ALLOWED[who], who);
});

test('the projects list tells each person whether they can write', async () => {
  const flagFor = async (who: Who) => (await getProjectsWithSessions({
    skipSynchronization: true, currentUserId: actors[who].id, reportProgress: false,
  })).find((project: any) => project.projectId === projectId) as { canWrite?: boolean } | undefined;
  for (const who of Object.keys(ALLOWED) as Who[]) assert.equal((await flagFor(who))?.canWrite, ALLOWED[who], who);
  setMode('members');
  assert.equal(await flagFor('stranger'), undefined, 'a hidden project stays hidden');
});

test('an unadded platform admin behaves as before in each mode', async () => {
  const admin = actors.admin;
  const mayWrite = () => projectsDb.isProjectWritableByUser(projectId, admin.id);
  assert.equal(isProjectPathWritableByUser(projectPath, admin.id), true, 'all: starts chats anywhere');
  assert.equal(mayWrite(), false, 'all: no writes before starting one');
  startChat(`${projectId}-admin`, admin, projectPath);
  assert.equal(mayWrite(), true, 'all: writes where they started a chat');
  setMode('members');
  assert.equal(mayWrite(), true, 'members: like an added person');
});

test('a chat with no recorded project is continued and controlled only by whoever started it', async () => {
  const loose = fs.mkdtempSync(path.join(root, 'loose-'));
  const id = startChat(`loose-${projectId}`, actors.starter, loose);
  // Such rows come from before projects were recorded with sessions; discovery registers the rest.
  getConnection().prepare('UPDATE sessions SET project_path = NULL WHERE session_id = ?').run(id);
  assert.equal(isSessionWritableByUser(id, actors.starter.id), true);
  assert.equal(isSessionWritableByUser(id, actors.stranger.id), false);
  assert.deepEqual((await chat(actors.stranger, { type: 'abort-session', sessionId: id, provider: 'claude' })).effects, []);
  assert.deepEqual((await chat(actors.stranger, {
    type: 'claude-command', command: 'hi', options: { cwd: loose, sessionId: id, resume: true },
  })).effects, []);
});

test('a registered home folder does not stop people from creating their own projects below it', async () => {
  // The guard protects the service user's home; os.homedir() is this test's own HOME.
  const home = fs.realpathSync(os.homedir());
  projectsDb.createProjectPath(home, 'home', actors.creator.id);
  invalidateProjectFormsCache();
  const below = fs.mkdtempSync(path.join(home, 'mine-'));
  try {
    assert.equal(isProjectPathWritableByUser(below, actors.stranger.id), true, 'a new folder below home');
    assert.equal(isProjectPathWritableByUser(home, actors.stranger.id), false, 'the home project itself');
  } finally {
    getConnection().prepare('DELETE FROM projects WHERE project_path = ?').run(home);
    fs.rmSync(below, { recursive: true, force: true });
    invalidateProjectFormsCache();
  }
});

test('removal during a running turn stops that person only, and they keep reading', async () => {
  const aborted: string[] = [];
  const unsubscribe = onProjectAccessLost((event) => handleProjectAccessLost(event, {
    abortTurn: (sessionId: string) => { aborted.push(sessionId); },
  }));
  addMember(actors.starter);
  const running = [chats.starter!, chats.added!];
  monitor.registerSessionProcess(running[0], { provider: 'claude', writer: { userId: actors.starter.id, send() {} }, projectPath });
  monitor.registerSessionProcess(running[1], { provider: 'claude', writer: { userId: actors.added.id, send() {} }, projectPath });
  const terminal = createStandaloneTerminal({ userId: actors.starter.id, cwd: projectPath, writerLease: { release() {} } } as never);
  assert.equal(terminal.ok, true);
  const lateRun = { userId: actors.starter.id, sessionId: 'late', projectPath, admittedProjectPath: projectPath };
  assert.equal(isLateRunProjectAccessLost(lateRun), false);
  try {
    removeMember(projectId, actors.starter.id, actors.creator.id);
    await settle();
    assert.deepEqual(aborted, [chats.starter]);
    assert.equal(isLateRunProjectAccessLost(lateRun), true, 'a run that starts late is stopped too');
    assert.equal(isSessionVisibleToUser(chats.starter!, actors.starter.id), true, 'still reads');
  } finally {
    unsubscribe();
    for (const id of running) monitor.unregisterSessionProcess(id);
  }
});

/** Removes `who` and returns the turns that were asked to stop. */
async function turnsStoppedByRemoval(who: Who): Promise<string[]> {
  const aborted: string[] = [];
  const unsubscribe = onProjectAccessLost((event) => handleProjectAccessLost(event, {
    abortTurn: (sessionId: string) => { aborted.push(sessionId); },
  }));
  try {
    removeMember(projectId, actors[who].id, actors.creator.id);
    await settle();
    return aborted;
  } finally {
    unsubscribe();
  }
}

function runTurn(id: string, user: User, folder: string): string {
  startChat(id, user, folder);
  monitor.registerSessionProcess(id, { provider: 'claude', writer: { userId: user.id, send() {} }, projectPath: folder });
  return id;
}

/** A sub-folder registered only because a chat ran there: no creator, no members. */
function discoveredSubFolder(name: string): { id: string; folder: string } {
  const folder = path.join(projectPath, name);
  fs.mkdirSync(folder);
  return { folder, id: projectsDb.ensureProjectPathForSession(folder)! };
}

for (const mode of MODES) {
  test(`[${mode}] removal stops turns in sub-folders, under another name, and waiting to start`, async () => {
    setMode(mode);
    addMember(actors.starter);
    const link = path.join(root, `link-${projectId}`);
    fs.symlinkSync(projectPath, link);
    const own = newProject('kept', actors.starter);
    const sub = discoveredSubFolder('sub');
    fs.mkdirSync(path.join(projectPath, 'plain'));
    const running = {
      'recorded through a symlink': runTurn(`${projectId}-link`, actors.starter, link),
      'in a registered sub-folder': runTurn(`${projectId}-sub`, actors.starter, sub.folder),
      'in a plain sub-folder': runTurn(`${projectId}-plain`, actors.starter, path.join(projectPath, 'plain')),
    };
    const elsewhere = runTurn(`${projectId}-own`, actors.starter, own.folder);
    const waiting = (folder: string) => pendingTurnStarts.begin({
      sessionId: null, turnKey: null, starterUserId: actors.starter.id, connection: null, projectPath: folder,
    });
    const pending = [waiting(projectPath), waiting(sub.folder), waiting(link)];
    const pendingElsewhere = waiting(own.folder);
    try {
      const aborted = await turnsStoppedByRemoval('starter');
      for (const [name, id] of Object.entries(running)) assert.equal(aborted.includes(id), true, name);
      assert.equal(aborted.includes(elsewhere), false, 'work in their own project goes on');
      assert.deepEqual(pending.map((entry) => entry.stopped), [true, true, true]);
      assert.equal(pendingElsewhere.stopped, false);
    } finally {
      for (const id of [...Object.values(running), elsewhere]) monitor.unregisterSessionProcess(id);
      for (const entry of [...pending, pendingElsewhere]) pendingTurnStarts.end(entry);
    }
  });

  test(`[${mode}] removal keeps shells in a project inside it where the person is still added`, async () => {
    setMode(mode);
    addMember(actors.starter);
    const kept = { folder: path.join(projectPath, 'theirs'), id: '' };
    fs.mkdirSync(kept.folder);
    kept.id = projectsDb.createProjectPath(kept.folder, 'theirs', actors.creator.id).project!.project_id;
    projectMembersDb.addAndRotateProjectAccess(kept.id, actors.starter.id, 'member', actors.creator.id);
    const ended: string[] = [];
    const open = (name: string, folder: string, owner: string) => __registerShellSessionForTests(`${actors.starter.id}_${folder}_${name}`, {
      pty: { kill: () => ended.push(name) }, ws: { close() {} }, buffer: [], timeoutId: null,
      projectPath: folder, projectId: owner, sessionId: null, writerLease: { release() {} },
    } as never);
    open('outer', projectPath, projectId);
    open('inner', kept.folder, kept.id);
    await turnsStoppedByRemoval('starter');
    assert.deepEqual(ended, ['outer']);
  });

  test(`[${mode}] a sub-folder registered with nobody follows the project around it`, async () => {
    setMode(mode);
    const sub = discoveredSubFolder('sub');
    const deeper = discoveredSubFolder('sub/deeper');
    projectsDb.updateProjectIsArchivedById(deeper.id, true);
    for (const folder of [sub, deeper]) {
      for (const who of Object.keys(ALLOWED) as Who[]) {
        assert.equal(projectsDb.isProjectWritableByUser(folder.id, actors[who].id), ALLOWED[who], who);
        assert.equal(isProjectPathWritableByUser(folder.folder, actors[who].id), ALLOWED[who], who);
        assert.equal(projectsDb.isProjectVisibleToUser(folder.id, actors[who].id), mode === 'all' || ALLOWED[who], `${who} reads`);
      }
    }
    assert.equal(projectsDb.getVisibleProjectPaths(actors.added.id).includes(sub.folder), true);
    assert.equal(projectsDb.getVisibleProjectPaths(actors.stranger.id).includes(sub.folder), mode === 'all');
    const theirs = startChat(`${projectId}-in-sub`, actors.creator, sub.folder);
    assert.equal(isSharedSessionWriter(theirs, actors.added.id), true, 'chats there are shared like the project\'s own');
    projectMembersDb.add(sub.id, actors.stranger.id, 'member', actors.creator.id);
    assert.equal(projectsDb.isProjectWritableByUser(sub.id, actors.stranger.id), true);
    assert.equal(projectsDb.isProjectWritableByUser(projectId, actors.stranger.id), false, 'never upwards');
  });

  test(`[${mode}] a folder registered with nobody outside every project stays closed`, () => {
    setMode(mode);
    const alone = newProject('alone', null);
    for (const who of ['creator', 'added', 'stranger'] as const) {
      assert.equal(projectsDb.isProjectWritableByUser(alone.id, actors[who].id), false, who);
    }
  });

  test(`[${mode}] whoever starts a chat or a terminal in a new folder keeps it`, async () => {
    setMode(mode);
    const starts = {
      chat: async (folder: string) => (await chat(actors.stranger, {
        type: 'claude-command', command: 'hi', options: { cwd: folder },
      })).effects.length,
      shell: async (folder: string) => (await shell(actors.stranger, { projectPath: folder })).spawned.length,
    };
    for (const [name, start] of Object.entries(starts)) {
      const folder = fs.mkdtempSync(path.join(root, 'fresh-'));
      assert.equal(await start(folder), 1, name);
      assert.equal(projectsDb.getProjectPath(folder)?.created_by, actors.stranger.id, `${name}: registered to its starter`);
      const id = startChat(`${name}-${projectId}`, actors.stranger, folder);
      assert.equal(isSessionWritableByUser(id, actors.stranger.id), true, `${name}: the second message goes through`);
      assert.equal(isSessionWritableByUser(id, actors.starter.id), false, `${name}: and nobody else's`);
    }
  });

  test(`[${mode}] nothing starts in a folder that holds a project closed to the person`, async () => {
    setMode(mode);
    const above = fs.mkdtempSync(path.join(root, 'above-'));
    const held = path.join(above, 'a', 'held');
    fs.mkdirSync(held, { recursive: true });
    const { project_id: heldId } = projectsDb.createProjectPath(held, 'held', actors.creator.id).project!;
    const outcomes = async (user: User) => ({
      chat: (await chat(user, { type: 'claude-command', command: 'hi', options: { cwd: above } })).effects.length,
      shell: (await shell(user, { projectPath: above })).spawned.length,
      terminal: createStandaloneTerminal({ userId: user.id, cwd: above, writerLease: { release() {} } } as never).ok,
      'API run, scheduled chat': isProjectPathWritableByUser(above, user.id),
    });
    assert.deepEqual(await outcomes(actors.stranger), { chat: 0, shell: 0, terminal: false, 'API run, scheduled chat': false });
    const { refusal } = await chat(actors.stranger, { type: 'claude-command', command: 'hi', options: { cwd: above } });
    if (mode === 'members') assert.deepEqual([refusal?.error, refusal?.code], ['Project not found', undefined]);
    projectMembersDb.add(heldId, actors.stranger.id, 'member', actors.creator.id);
    assert.deepEqual(await outcomes(actors.stranger), { chat: 1, shell: 1, terminal: true, 'API run, scheduled chat': true });
  });
}

test('one folder registered under two names needs both', async () => {
  const link = path.join(root, `alias-${projectId}`);
  fs.symlinkSync(projectPath, link);
  // `link` is the stranger's own row for the very same folder.
  projectsDb.createProjectPath(link, 'alias', actors.stranger.id);
  for (const folder of [projectPath, link, path.join(link, 'x')]) {
    assert.equal(isProjectPathWritableByUser(folder, actors.stranger.id), false, folder);
    assert.equal(isProjectPathWritableByUser(folder, actors.added.id), false, `${folder} for someone added to one`);
  }
  assert.equal((await chat(actors.stranger, { type: 'claude-command', command: 'hi', options: { cwd: link } })).effects.length, 0);
  assert.equal(isProjectPathWritableByUser(link, actors.owner.id), true);
});

test('[members] losing a project also ends following chats of its unclaimed sub-folders', async () => {
  setMode('members');
  addMember(actors.starter);
  const sub = discoveredSubFolder('sub');
  const id = startChat(`${projectId}-followed`, actors.creator, sub.folder);
  const follower = new WebSocketWriter(socketDouble(actors.starter.id) as never, actors.starter.id);
  addSessionMirror(id, follower as never);
  const following = () => listSessionMirrorSubscriptions().some((entry) => entry.sessionId === id);
  assert.equal(following(), true);
  await turnsStoppedByRemoval('starter');
  assert.equal(following(), false);
});
