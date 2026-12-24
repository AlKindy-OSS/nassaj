/**
 * git.guards.test.ts — security regression tests for server/routes/git.js
 * (B-GIT-SEC-1 … B-GIT-SEC-4).
 *
 * Drives the REAL router over a real express server, with only the two edges
 * mocked: `child_process.spawn` (so no git process ever runs) and the database
 * barrel (so visibility/writability are scripted). Nothing from git.js is
 * re-implemented here — the guards under test are imported from the module.
 *
 * What is proven:
 *   (a) B-GIT-SEC-1 read gate  — a non-member cannot read the diff of a project
 *       that is not visible to him: 404, body identical to a missing project,
 *       and NOT ONE git process is spawned (the guard runs before execution).
 *   (b) B-GIT-SEC-1 write gate — a user who may READ a public project (visible)
 *       but is not a member (not writable) is refused POST /discard with 403
 *       and the reason (ADR-282), again before any spawn; the writable user
 *       goes through, so the gate is not a blanket deny.
 *   (c) B-GIT-SEC-2 traversal — the path guard that used to be dead code (the
 *       caller passed one argument, so the whole block was skipped) now rejects
 *       `../../../etc/passwd`, rejects a symlink escaping the project, rejects a
 *       candidate that resolves above the project into the wider repository, and
 *       refuses to run at all without a project root (fail-closed).
 *   (d) B-GIT-SEC-3 token    — a failing push answers WITHOUT any
 *       `https://…@…` credential and without the token, the token is absent from
 *       the push argv, and it is delivered through the git config ENVIRONMENT
 *       instead; the stderr-based error branch that never matched before now
 *       resolves to "Authentication failed".
 *
 * Framework: node:test + module mocking (--experimental-test-module-mocks) via
 * tsx, matching server/routes/tests/system-actions.test.ts. Mocks are registered
 * BEFORE the router is imported (node:test mocks are not hoisted).
 */

import assert from 'node:assert/strict';
import * as realChildProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { after, beforeEach, mock } from 'node:test';

import express from 'express';

import { GIT_READ_ONLY_ARGS, GIT_SAFE_CONFIG_ARGS, gitHardeningArgs } from '../../shared/git-safety.js';

// ── real directories: the guards call fs.realpath, so the tree must exist ─────
const WORKSPACE = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'git-guards-')));
const PROJECT_DIR = path.join(WORKSPACE, 'repo', 'project');
const OUTSIDE_DIR = path.join(WORKSPACE, 'outside');
fs.mkdirSync(PROJECT_DIR, { recursive: true });
fs.mkdirSync(OUTSIDE_DIR, { recursive: true });
fs.writeFileSync(path.join(OUTSIDE_DIR, 'secret.txt'), 'TOP SECRET\n');
fs.writeFileSync(path.join(WORKSPACE, 'repo', 'sibling.txt'), 'sibling of the project\n');
fs.symlinkSync(OUTSIDE_DIR, path.join(PROJECT_DIR, 'escape'));

const REPO_ROOT = path.join(WORKSPACE, 'repo'); // git toplevel ABOVE the project

// ── spawn mock ────────────────────────────────────────────────────────────────
type SpawnCall = { cmd: string; args: string[]; options: { env?: NodeJS.ProcessEnv } };
type ScriptedResult = { stdout?: string; stderr?: string; code?: number };

let spawnCalls: SpawnCall[] = [];
/** Per-test override; falls back to defaultGitScript. */
let gitScript: (args: string[]) => ScriptedResult | undefined = () => undefined;
/** `git rev-parse --show-toplevel` answer (a test moves it above the project). */
let toplevel = PROJECT_DIR;

// Construct the provider-shaped prefix at runtime so the public source never
// contains a string that secret scanners can mistake for a usable credential.
const SECRET_TOKEN = ['gh', 'p_', 'SyntheticRedactionFixture012345'].join('');
const TOKEN_PUSH_URL = `https://${SECRET_TOKEN}@github.com/owner/repo.git`;
let askpassCleanupCalls = 0;

mock.module('@/modules/projects/services/git-transport-security.service.js', {
  namedExports: {
    appendBoundedDiagnostic: (current: string, chunk: unknown) =>
      `${current}${String(chunk ?? '')}`.slice(-16 * 1024),
    parseCanonicalGitHubUrl: (raw: unknown) => {
      if (raw !== 'https://github.com/owner/repo.git') throw new Error('INVALID_GITHUB_URL');
      return { owner: 'owner', repo: 'repo', cloneUrl: String(raw) };
    },
    createGitAskpassLease: async (_token: string | null) => ({
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        GIT_ASKPASS: '/workspace/synthetic-askpass',
        GIT_ASKPASS_REQUIRE: 'force',
        NASSAJ_GIT_ASKPASS_SECRET_FILE: '/workspace/synthetic-secret-file',
      },
      cleanup: async () => { askpassCleanupCalls += 1; },
    }),
  },
});

function defaultGitScript(args: string[]): ScriptedResult {
  const [verb] = args;
  if (verb === 'rev-parse' && args.includes('--is-inside-work-tree')) return { stdout: 'true\n' };
  if (verb === 'rev-parse' && args.includes('--show-toplevel')) return { stdout: `${toplevel}\n` };
  // No upstream configured — the realistic default, which sends push/pull down
  // the `origin` + current-branch fallback.
  if (verb === 'rev-parse' && args.some((arg) => arg.includes('@{upstream}'))) {
    return { code: 128, stderr: 'fatal: no upstream configured for branch\n' };
  }
  if (verb === 'rev-parse') return { stdout: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n' };
  if (verb === 'symbolic-ref') return { stdout: 'main\n' };
  if (verb === 'status') return { stdout: args.includes('-z') ? ' M a.txt\0' : ' M a.txt\n' };
  if (verb === 'remote' && args[1] === 'get-url') return { stdout: 'https://github.com/owner/repo.git\n' };
  return { stdout: '' };
}

/** B-1691 (qa F2/F12): every git child carries the shared prefix its verb calls for. */
let unhardenedGitSpawns = 0;

function stripGitHardening(rawArgs: string[]): string[] | null {
  for (const prefix of [GIT_READ_ONLY_ARGS, GIT_SAFE_CONFIG_ARGS]) {
    if (!prefix.every((value, index) => rawArgs[index] === value)) continue;
    const args = rawArgs.slice(prefix.length);
    return gitHardeningArgs(args) === prefix ? args : null;
  }
  return null;
}

function fakeSpawn(cmd: string, rawArgs: string[], options: { env?: NodeJS.ProcessEnv }) {
  // Strip the hardening prefix so the scripts below key on the git verb.
  const stripped = cmd === 'git' ? stripGitHardening(rawArgs) : rawArgs;
  if (stripped === null) unhardenedGitSpawns += 1;
  const args = stripped ?? rawArgs;
  spawnCalls.push({ cmd, args: [...args], options: options ?? {} });

  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
  };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();

  const result = gitScript(args) ?? defaultGitScript(args);
  process.nextTick(() => {
    if (result.stdout) child.stdout.emit('data', Buffer.from(result.stdout));
    if (result.stderr) child.stderr.emit('data', Buffer.from(result.stderr));
    child.emit('close', result.code ?? 0);
  });
  return child;
}

mock.module('child_process', {
  namedExports: { ...realChildProcess, spawn: fakeSpawn },
});

// ── database mock: scripted visibility / writability ──────────────────────────
const PUBLIC_PROJECT = 'proj-public';   // visible to everyone, writable by member only
const PRIVATE_PROJECT = 'proj-private'; // invisible to a non-member

let currentUserId: number | null = 7;
let identityCurrent = true;
/** userId → { visible, writable } per project id. */
const ACCESS: Record<string, Record<number, { visible: boolean; writable: boolean }>> = {
  [PUBLIC_PROJECT]: {
    7: { visible: true, writable: false }, // reader: sees the public project, not a member
    9: { visible: true, writable: true },  // member
  },
  [PRIVATE_PROJECT]: {
    7: { visible: false, writable: false },
    9: { visible: true, writable: true },
  },
};

function accessFor(projectId: string, userId: number | null) {
  if (userId === null) return { visible: false, writable: false };
  return ACCESS[projectId]?.[userId] ?? { visible: false, writable: false };
}

let storedGithubToken: string | null = null;
/** B-1373: per-test override of the project root the DB returns. */
let projectDirOverride: string | null = null;

// ADR-282: the write gate looks for projects around and inside the files; this database has none.
const { initializeDatabase } = await import('@/modules/database/init-db.js');
await initializeDatabase();

mock.module('@/modules/database/index.js', {
  namedExports: {
    projectsDb: {
      isProjectVisibleToUser: (projectId: string, userId: number | null) =>
        accessFor(projectId, userId).visible,
      isProjectWritableByUser: (projectId: string, userId: number | null) =>
        accessFor(projectId, userId).writable,
      getProjectPathById: (projectId: string) =>
        projectId === PUBLIC_PROJECT || projectId === PRIVATE_PROJECT ? (projectDirOverride ?? PROJECT_DIR) : null,
      getProjectPath: (candidate: string) =>
        candidate === PROJECT_DIR ? { project_id: PUBLIC_PROJECT } : null,
    },
    userDb: { getGitConfig: () => null },
    githubTokensDb: { getActiveGithubToken: () => storedGithubToken },
  },
});

// The AI helpers are never exercised here; keep their heavy graphs out.
mock.module('@/claude-sdk.js', { namedExports: { queryClaudeSDK: async () => undefined } });
// ADR-152 A1 §3.5: the gate itself is covered by credential-gate.entry-points.test.ts.
mock.module('@/services/isolation/credential-gate.js', {
  namedExports: { admitCredentialTurn: () => ({ principalId: 1, grantedBy: null }), credentialNotLinkedPayload: () => null },
});

// ── import the REAL router after the mocks ────────────────────────────────────
const gitModule = await import('./git.js');
const gitRouter = gitModule.default;
const { validateFilePath, redactCredentials, spawnAsync } = gitModule;

// ── test server ───────────────────────────────────────────────────────────────
const app = express();
/** B-1076: per-test permission authorizer behind app.locals, as server/index.js wires it. */
let authorizeProviderExecution: (...args: unknown[]) => unknown = () => {
  throw new Error('authorizer not scripted');
};
app.locals.authorizeProviderExecution = (...args: unknown[]) => authorizeProviderExecution(...args);
app.use(express.json());
app.use((req, _res, next) => {
  if (currentUserId !== null) {
    (req as express.Request & { user: unknown }).user = { id: currentUserId, role: 'user' };
  }
  (req as express.Request & { assertCurrentIdentity?: () => boolean }).assertCurrentIdentity = () => identityCurrent;
  next();
});
app.use('/api/git', gitRouter);

const server = app.listen(0);
await new Promise<void>((resolve) => server.once('listening', resolve));
const { port } = server.address() as AddressInfo;

async function request(method: string, urlPath: string, body?: unknown) {
  const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    /* non-JSON body */
  }
  return { status: res.status, json, text };
}

beforeEach(() => {
  spawnCalls = [];
  gitScript = () => undefined;
  toplevel = PROJECT_DIR;
  currentUserId = 7;
  storedGithubToken = null;
  projectDirOverride = null;
  askpassCleanupCalls = 0;
  identityCurrent = true;
});

after(async () => {
  assert.equal(unhardenedGitSpawns, 0, 'B-1691: every git spawn carries the hardening config');
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(WORKSPACE, { recursive: true, force: true });
});

// ── (a) read gate ─────────────────────────────────────────────────────────────

test('B-GIT-SEC-1: a non-member cannot read the diff of a project he cannot see', async () => {
  currentUserId = 7; // not a member of the private project
  const res = await request('GET', `/api/git/diff?project=${PRIVATE_PROJECT}&file=a.txt`);

  assert.equal(res.status, 404);
  assert.deepEqual(res.json, { error: 'Project not found' });
  assert.equal(spawnCalls.length, 0, 'the guard must run BEFORE any git process is spawned');
});

test('B-GIT-SEC-1: the denial is indistinguishable from an unknown project id', async () => {
  currentUserId = 7;
  const hidden = await request('GET', `/api/git/diff?project=${PRIVATE_PROJECT}&file=a.txt`);
  const unknown = await request('GET', '/api/git/diff?project=does-not-exist&file=a.txt');

  assert.equal(hidden.status, unknown.status);
  assert.equal(hidden.text, unknown.text, 'no existence oracle: identical body');
});

test('B-GIT-SEC-1: a member DOES read the diff (the gate is not a blanket deny)', async () => {
  currentUserId = 9;
  gitScript = (args) => (args[0] === 'diff' ? { stdout: '@@ -1 +1 @@\n-a\n+b\n' } : undefined);

  const res = await request('GET', `/api/git/diff?project=${PRIVATE_PROJECT}&file=a.txt`);

  assert.equal(res.status, 200);
  assert.match(String(res.json.diff), /\+b/);
  assert.ok(spawnCalls.length > 0, 'the authorized request reaches git');
});

// ── (b) write gate ────────────────────────────────────────────────────────────

test('B-GIT-SEC-1: read-only user is refused POST /discard on a project he can READ', async () => {
  currentUserId = 7; // visible: true, writable: false on the public project
  const readable = await request('GET', `/api/git/status?project=${PUBLIC_PROJECT}`);
  assert.equal(readable.status, 200, 'precondition: the same user CAN read this project');

  spawnCalls = [];
  const res = await request('POST', '/api/git/discard', { project: PUBLIC_PROJECT, file: 'a.txt' });

  assert.equal(res.status, 403, 'he sees the project, so the refusal says why (ADR-282 section 10)');
  assert.equal(res.json.code, 'PROJECT_WRITE_REQUIRED');
  assert.equal(spawnCalls.length, 0, 'no git process for an unauthorized mutation');
  const hidden = await request('POST', '/api/git/discard', { project: PRIVATE_PROJECT, file: 'a.txt' });
  assert.deepEqual([hidden.status, hidden.json], [404, { error: 'Project not found' }], 'a hidden one is not disclosed');
});

test('B-GIT-SEC-1: every mutating endpoint is covered by the write gate', async () => {
  currentUserId = 7; // read-only on the public project
  const mutations: Array<[string, Record<string, unknown>]> = [
    ['/api/git/commit', { message: 'm', files: ['a.txt'] }],
    ['/api/git/initial-commit', {}],
    ['/api/git/revert-local-commit', {}],
    ['/api/git/checkout', { branch: 'main' }],
    ['/api/git/create-branch', { branch: 'feat' }],
    ['/api/git/delete-branch', { branch: 'feat' }],
    ['/api/git/generate-commit-message', { files: ['a.txt'] }],
    ['/api/git/fetch', {}],
    ['/api/git/pull', {}],
    ['/api/git/push', {}],
    ['/api/git/publish', { branch: 'main' }],
    ['/api/git/discard', { file: 'a.txt' }],
    ['/api/git/delete-untracked', { file: 'a.txt' }],
  ];

  for (const [route, body] of mutations) {
    spawnCalls = [];
    const res = await request('POST', route, { project: PUBLIC_PROJECT, ...body });
    assert.equal(res.status, 403, `${route} must refuse a non-writable caller`);
    assert.equal(res.json.code, 'PROJECT_WRITE_REQUIRED', `${route} body`);
    assert.equal(spawnCalls.length, 0, `${route} must not spawn git`);
  }
});

test('B-GIT-SEC-1: a writable member goes through /discard', async () => {
  currentUserId = 9;
  const res = await request('POST', '/api/git/discard', { project: PUBLIC_PROJECT, file: 'a.txt' });

  assert.equal(res.status, 200);
  assert.equal(res.json.success, true);
  assert.ok(
    spawnCalls.some((call) => call.args[0] === 'restore'),
    'the authorized discard reaches `git restore`',
  );
});

test('B-GIT-SEC-1: an anonymous request (no req.user) is refused', async () => {
  currentUserId = null;
  const res = await request('GET', `/api/git/status?project=${PUBLIC_PROJECT}`);

  assert.equal(res.status, 404);
  assert.equal(spawnCalls.length, 0);
});

// ── (c) path traversal ────────────────────────────────────────────────────────

test('B-GIT-SEC-2: validateFilePath rejects the traversal that used to pass', () => {
  // Before the fix the single call site invoked validateFilePath(file) with ONE
  // argument, so `projectPath` was undefined and the whole traversal block was
  // skipped — only the NUL check survived. Both failure modes are closed now.
  assert.throws(
    () => validateFilePath('../../../etc/passwd', PROJECT_DIR),
    /path traversal detected/,
  );
  assert.throws(
    () => validateFilePath('/etc/passwd', PROJECT_DIR),
    /path traversal detected/,
  );
  assert.throws(
    () => validateFilePath('escape/secret.txt', PROJECT_DIR),
    /path traversal detected/,
    'a symlink inside the project that points outside must be rejected',
  );
  // Fail-closed: no root supplied -> error, never a silent bypass.
  assert.throws(() => validateFilePath('a.txt', ''), /project root is required/);
  // A legitimate in-project path still passes.
  assert.equal(validateFilePath('src/a.txt', PROJECT_DIR), 'src/a.txt');
});

test('B-GIT-SEC-2: GET /diff refuses a traversing file path before reading anything', async () => {
  currentUserId = 9;
  const res = await request(
    'GET',
    `/api/git/diff?project=${PUBLIC_PROJECT}&file=${encodeURIComponent('../../../etc/passwd')}`,
  );

  assert.match(String(res.json.error), /path traversal detected/);
  assert.ok(
    !spawnCalls.some((call) => call.args[0] === 'status' || call.args[0] === 'diff'),
    'rejected before any file-scoped git command',
  );
});

test('B-GIT-SEC-2: GET /file-with-diff refuses a symlink escaping the project', async () => {
  currentUserId = 9;
  const res = await request(
    'GET',
    `/api/git/file-with-diff?project=${PUBLIC_PROJECT}&file=${encodeURIComponent('escape/secret.txt')}`,
  );

  assert.match(String(res.json.error), /path traversal detected/);
  assert.ok(!res.text.includes('TOP SECRET'), 'the file outside the project is never read');
});

test('B-GIT-SEC-2: a candidate resolving above the project (wider repo) is refused', async () => {
  // git toplevel sits ABOVE the project, and `git status` "confirms" a file that
  // lives next to the project: resolving it would hand out a path the caller is
  // not authorized for. This is the second guard layer, inside
  // resolveRepositoryFilePath.
  currentUserId = 9;
  toplevel = REPO_ROOT;
  gitScript = (args) => (args[0] === 'status' ? { stdout: ' M sibling.txt\n' } : undefined);

  const res = await request(
    'GET',
    `/api/git/file-with-diff?project=${PUBLIC_PROJECT}&file=sibling.txt`,
  );

  assert.match(String(res.json.error), /path traversal detected/);
  assert.ok(!res.text.includes('sibling of the project'), 'content outside the project is not returned');
});

test('B-1825: GET /file-with-diff and /diff refuse content that is a project secret by content', async () => {
  currentUserId = 9;
  // Built at run time so no credential-shaped literal lives in the repository.
  const liveToken = ['gh', 'o_', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('');
  const privateKey = ['-----BEGIN OPENSSH ', 'PRIVATE KEY-----\n',
    'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW', '\n-----END OPENSSH PRIVATE KEY-----\n'].join('');
  const fixtures: Array<[string, string, boolean]> = [
    ['leaky/.env.example', `GITHUB_TOKEN=${liveToken}\n`, true],
    ['keys/deploy.txt', privateKey, true],
    ['templates/.env.example', 'GITHUB_TOKEN=ghp_your_token_here\n', false],
    ['src/fixture.ts', `const t = '${liveToken}';\n`, true],
    ['src/plain.ts', 'export const answer = 42;\n', false],
  ];
  for (const [relative, content, refused] of fixtures) {
    fs.mkdirSync(path.dirname(path.join(PROJECT_DIR, relative)), { recursive: true });
    fs.writeFileSync(path.join(PROJECT_DIR, relative), content);
    gitScript = (args) => (args[0] === 'status' ? { stdout: `?? ${relative}\n` } : undefined);
    for (const route of ['file-with-diff', 'diff']) {
      const res = await request('GET', `/api/git/${route}?project=${PUBLIC_PROJECT}&file=${encodeURIComponent(relative)}`);
      if (refused) {
        assert.equal(res.text.includes(liveToken) || res.text.includes('PRIVATE KEY-----'), false, relative);
        assert.match(String(res.json.error), /protected content/, `${route} ${relative}`);
      } else {
        assert.equal(res.json.error, undefined, `${route} ${relative} stays readable`);
      }
    }
  }
});

test('B-1581 acceptance: a member cannot read a project secret file through the git diff views', async () => {
  currentUserId = 9;
  const keyBytes = Buffer.from([0x30, 0x82, 0x04, 0xa4, 0x02, 0x01, 0x00, 0x02, 0x82, 0x01, 0x01, 0x00, 0xc3]);
  const fixtures: Array<[string, string | Buffer, boolean]> = [
    ['b1581/.env.bak', 'DB_PASSWORD=hunter2\n', true],
    ['b1581/config/.env', 'DB_PASSWORD=hunter2\n', true],
    ['b1581/keys/server.key', keyBytes, true],
    ['b1581/keys/id_ed25519', 'PuTTY-User-Key-File-3: ssh-ed25519\nhunter2\n', true],
    ['b1581/data/app.db-shm', 'hunter2', true],
    ['b1581/keys/id_ed25519.pub', 'ssh-ed25519 AAAA public@host\n', false],
    ['b1581/src/plain.ts', 'export const answer = 42;\n', false],
  ];
  for (const [relative, content, refused] of fixtures) {
    fs.mkdirSync(path.dirname(path.join(PROJECT_DIR, relative)), { recursive: true });
    fs.writeFileSync(path.join(PROJECT_DIR, relative), content);
    gitScript = (args) => (args[0] === 'status' ? { stdout: `?? ${relative}\n` } : undefined);
    for (const route of ['file-with-diff', 'diff']) {
      const res = await request('GET', `/api/git/${route}?project=${PUBLIC_PROJECT}&file=${encodeURIComponent(relative)}`);
      if (refused) {
        assert.equal(res.text.includes('hunter2'), false, `${route} ${relative} leaks content`);
        assert.equal(res.text.includes(keyBytes.toString('utf8')), false, `${route} ${relative} leaks key`);
        assert.match(String(res.json.error), /protected content|path traversal/, `${route} ${relative}`);
      } else {
        assert.equal(res.json.error, undefined, `${route} ${relative} stays readable`);
      }
    }
  }
  // Review veto: an innocently named link in front of a non-PEM key is judged by its real path.
  const link = path.join(PROJECT_DIR, 'b1581', 'notes.txt');
  if (!fs.existsSync(link)) fs.symlinkSync(path.join(PROJECT_DIR, 'b1581', 'keys', 'id_ed25519'), link);
  gitScript = (args) => (args[0] === 'status' ? { stdout: '?? b1581/notes.txt\n' } : undefined);
  for (const route of ['file-with-diff', 'diff']) {
    const res = await request('GET', `/api/git/${route}?project=${PUBLIC_PROJECT}&file=b1581%2Fnotes.txt`);
    assert.equal(res.text.includes('hunter2'), false, `${route} notes.txt -> id_ed25519 leaks the key`);
    assert.match(String(res.json.error), /protected content|path traversal/, `${route} notes.txt`);
  }
});

// ── (d) push credentials ──────────────────────────────────────────────────────

test('B-GIT-SEC-3: direct push fails closed before credentials or Git are reached', async () => {
  currentUserId = 9;
  storedGithubToken = SECRET_TOKEN;

  const res = await request('POST', '/api/git/push', { project: PUBLIC_PROJECT });

  assert.equal(res.status, 403);
  assert.match(String(res.json.error), /owner-authorized release broker/);
  assert.equal(spawnCalls.length, 0);
  assert.equal(askpassCleanupCalls, 0);
  assert.ok(!res.text.includes(SECRET_TOKEN));
});

test('B-GIT-SEC-3: direct publish also fails closed before credentials or Git', async () => {
  currentUserId = 9;
  storedGithubToken = SECRET_TOKEN;

  const res = await request('POST', '/api/git/publish', { project: PUBLIC_PROJECT, branch: 'main' });

  assert.equal(res.status, 403);
  assert.equal(spawnCalls.length, 0);
  assert.equal(askpassCleanupCalls, 0);
  assert.ok(!res.text.includes(SECRET_TOKEN));
});

test('B-GIT-SEC-3: spawnAsync never puts argv (hence a credential) in the error message', async () => {
  gitScript = () => ({ code: 1, stderr: `fatal: could not read from '${TOKEN_PUSH_URL}'\n` });

  await assert.rejects(
    () => spawnAsync('git', ['push', TOKEN_PUSH_URL, 'main'], {}),
    (error: Error & { stderr?: string; stdout?: string }) => {
      assert.ok(!error.message.includes(SECRET_TOKEN), 'message carries no token');
      assert.ok(!error.message.includes('@github.com'), 'message carries no credential URL');
      assert.equal(error.message, 'Command failed: git (exit code 1)');
      // git's own output is preserved for the error branches, but redacted.
      assert.ok(!String(error.stderr).includes(SECRET_TOKEN), 'stderr redacted');
      assert.match(String(error.stderr), /https:\/\/\*\*\*@github\.com/);
      return true;
    },
  );
});

test('B-GIT-SEC-3: redactCredentials strips credentials but keeps ordinary text', () => {
  assert.equal(
    redactCredentials(`fatal: repository '${TOKEN_PUSH_URL}' not found`),
    "fatal: repository 'https://***@github.com/owner/repo.git' not found",
  );
  assert.equal(redactCredentials(`token=${SECRET_TOKEN}`), 'token=***');
  // An email address has no scheme prefix and must survive untouched.
  assert.equal(
    redactCredentials('Author: Someone <someone@example.com>'),
    'Author: Someone <someone@example.com>',
  );
});

// ── option injection ──────────────────────────────────────────────────────────

test('B-GIT-SEC-4: dash-prefixed refs are rejected, and user values are fenced', async () => {
  currentUserId = 9;

  const checkout = await request('POST', '/api/git/checkout', {
    project: PUBLIC_PROJECT,
    branch: '--upload-pack=touch /tmp/pwned',
  });
  assert.equal(checkout.status, 500);
  assert.match(String(checkout.json.error), /Invalid branch name/);
  assert.ok(!spawnCalls.some((call) => call.args[0] === 'checkout'), 'no checkout was spawned');

  spawnCalls = [];
  const deleteBranch = await request('POST', '/api/git/delete-branch', {
    project: PUBLIC_PROJECT,
    branch: '-D',
  });
  assert.equal(deleteBranch.status, 500);
  assert.match(String(deleteBranch.json.error), /Invalid branch name/);

  // A legitimate branch is still fenced with --end-of-options on the wire.
  spawnCalls = [];
  await request('POST', '/api/git/checkout', { project: PUBLIC_PROJECT, branch: 'feature/x' });
  const checkoutCall = spawnCalls.find((call) => call.args[0] === 'checkout');
  assert.ok(checkoutCall, 'checkout ran for a valid branch');
  assert.deepEqual(checkoutCall.args, ['checkout', '--end-of-options', 'feature/x']);

  spawnCalls = [];
  await request('GET', `/api/git/commit-diff?project=${PUBLIC_PROJECT}&commit=HEAD`);
  const showCalls = spawnCalls.filter((call) => call.args.includes('show'));
  assert.ok(showCalls.length > 0, 'commit-diff ran');
  // B-1592: listing, header and patch calls all fence the peeled ref.
  for (const call of showCalls) {
    const refIndex = call.args.indexOf('HEAD^{commit}');
    assert.ok(refIndex > 0, call.args.join(' '));
    assert.equal(call.args[refIndex - 1], '--end-of-options', call.args.join(' '));
  }
});

test('every git spawn runs with literal pathspecs (no glob magic on user paths)', async () => {
  currentUserId = 9;
  spawnCalls = [];
  await request('GET', `/api/git/diff?project=${PUBLIC_PROJECT}&file=${encodeURIComponent('.en?')}`);
  const gitCalls = spawnCalls.filter((call) => call.cmd === 'git');
  assert.ok(gitCalls.length > 0, 'the diff route spawned git');
  for (const call of gitCalls) {
    assert.equal(call.options.env?.GIT_LITERAL_PATHSPECS, '1', call.args.join(' '));
  }
});

test('a wallet switch during async Git preflight prevents the first write effect', async () => {
  currentUserId = 9;
  gitScript = (args) => {
    if (args[0] === 'rev-parse' && args.includes('--is-inside-work-tree')) {
      identityCurrent = false;
      return { stdout: 'true\n' };
    }
    return undefined;
  };
  const res = await request('POST', '/api/git/fetch', { project: PUBLIC_PROJECT });
  assert.equal(res.status, 409);
  assert.equal(res.json.code, 'identity_changed');
  assert.ok(!spawnCalls.some((call) => call.args[0] === 'fetch'));
});

// ── B-1076: permission admission refusal mapping ─────────────────────────────

test('B-1076: a fenced scope refuses commit-message generation with 409 and a fence hint', async () => {
  currentUserId = 9;
  gitScript = (args) => (args[0] === 'diff' ? { stdout: '@@ -1 +1 @@\n-a\n+b\n' } : undefined);
  const { PermissionStateConflictError } = await import(
    '@/modules/database/repositories/permission-execution.js'
  );
  authorizeProviderExecution = () => {
    throw new PermissionStateConflictError('EFFECT_SCOPE_FENCED', {
      scopeKind: 'user_provider_purpose', reasonCode: 'RECONCILED_EFFECT_UNKNOWN',
    });
  };
  const warn = mock.method(console, 'warn', () => undefined);
  try {
    const res = await request('POST', '/api/git/generate-commit-message', {
      project: PUBLIC_PROJECT, files: ['a.txt'],
    });
    assert.equal(res.status, 409);
    assert.deepEqual(res.json, {
      error: 'Permission admission failed closed.',
      code: 'effect_scope_fenced',
      retryable: false,
      fence: { scopeKind: 'user_provider_purpose', reasonCode: 'RECONCILED_EFFECT_UNKNOWN' },
      notStarted: true,
    });
    const logged = warn.mock.calls.map((call) => String(call.arguments[0]))
      .filter((line) => line.includes('permission_admission_failed'));
    assert.equal(logged.length, 1);
    assert.equal(JSON.parse(logged[0]).entrypoint, 'rest.git.generate-commit-message');
  } finally {
    warn.mock.restore();
  }
});

test('B-1076: a blocked generation is 409 and an arbitrary storage code stays a retryable 503', async () => {
  currentUserId = 9;
  const { PermissionStateConflictError } = await import(
    '@/modules/database/repositories/permission-execution.js'
  );
  const warn = mock.method(console, 'warn', () => undefined);
  try {
    authorizeProviderExecution = () => {
      throw new PermissionStateConflictError('GENERATION_BLOCKED', {
        scopeKind: 'generation', reasonCode: 'START_EVIDENCE_WRITE_FAILED',
      });
    };
    const blocked = await request('POST', '/api/git/generate-commit-message', {
      project: PUBLIC_PROJECT, files: ['a.txt'],
    });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.json.code, 'generation_blocked');
    assert.equal(blocked.json.retryable, false);
    assert.deepEqual(blocked.json.fence, { scopeKind: 'generation', reasonCode: 'START_EVIDENCE_WRITE_FAILED' });

    authorizeProviderExecution = () => {
      throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
    };
    const busy = await request('POST', '/api/git/generate-commit-message', {
      project: PUBLIC_PROJECT, files: ['a.txt'],
    });
    assert.equal(busy.status, 503);
    assert.deepEqual(busy.json, {
      error: 'Permission admission failed closed.',
      code: 'permission_admission_unavailable',
      retryable: true,
      notStarted: true,
    });
  } finally {
    warn.mock.restore();
  }
});

// ── B-1373: no git reads over the service home or a hidden home entry ─────────

for (const label of ['the home directory', 'a hidden home entry'] as const) {
  test(`B-1373: GET /diff refuses a project rooted at ${label} before spawning git`, async () => {
    currentUserId = 9; // a member: the visibility gate passes
    const home = os.homedir();
    const root = label === 'the home directory' ? home : path.join(home, '.cloudflared');
    fs.mkdirSync(root, { recursive: true });
    projectDirOverride = root;
    gitScript = (args) => (args[0] === 'diff' ? { stdout: 'LEAK' } : undefined);

    const res = await request('GET', `/api/git/diff?project=${PRIVATE_PROJECT}&file=a.txt`);

    // The /diff error branch answers { error } (historically with 200), so the
    // proof is the refusal reason plus zero git processes, not the status code.
    assert.match(String(res.json.error), /protected location/);
    assert.equal(res.text.includes('LEAK'), false);
    assert.equal(spawnCalls.length, 0, 'validateProjectPath must refuse before any git process');
  });
}
