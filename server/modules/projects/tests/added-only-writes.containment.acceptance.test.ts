/* eslint-disable boundaries/dependencies, boundaries/no-unknown -- walks the real routes end to end. */
/**
 * T-2278 / ADR-282 acceptance, projects inside projects: someone not added to a project cannot
 * reach it by registering, cloning at, or running in the folder ABOVE it, nor through the files,
 * git and share routes of an outer project they do write in.
 *
 * Real schema, repositories, project creation, git router, API-run router, share router, and the
 * file handlers of server/index.js (their source, evaluated with their real collaborators).
 * Faked: the provider launchers and the credential gate.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test, { after, before, beforeEach, mock } from 'node:test';

import express from 'express';

// B-1544 / B-1551: must stay the first app-side import.
import { removeSandbox, sandboxRoot } from '@/modules/providers/tests/helpers/hermetic-sandbox.js';

const launched: string[] = [];
mock.module('@/claude-sdk.js', {
  namedExports: {
    queryClaudeSDK: async (_message: string, options: { cwd?: string }) => { launched.push(String(options?.cwd)); },
    abortClaudeSDKSession: async () => false,
    isClaudeSDKSessionActive: () => false,
  },
});
mock.module('@/openai-codex.js', { namedExports: { queryCodex: async () => {} } });
mock.module('@/opencode-cli.js', { namedExports: { spawnOpenCode: async () => {} } });
mock.module('@/services/isolation/credential-gate.js', {
  namedExports: { admitCredentialTurn: () => ({ principalId: 1, grantedBy: null }), credentialNotLinkedPayload: () => null },
});

// API keys are issued to platform owners and admins only, and today both keep an exception. The run
// gate is tested with the exception closed, which is one of the two answers the owner may give.
const realAccess = await import('@/modules/database/repositories/project-access.js');
let rolesExcepted = true;
mock.module('@/modules/database/repositories/project-access.js', {
  namedExports: {
    ...realAccess,
    unaddedRoleMayWrite: (...args: Parameters<typeof realAccess.unaddedRoleMayWrite>) => (
      rolesExcepted && realAccess.unaddedRoleMayWrite(...args)
    ),
  },
});

const {
  apiKeysDb, closeConnection, getConnection, initializeDatabase, invalidateProjectFormsCache, projectMembersDb, projectsDb, userDb,
} = await import('@/modules/database/index.js');
const { currentApiKeyFence } = await import('@/modules/database/repositories/api-key-fence.fixture.js');
const { writeDisabledRecordOn } = await import('@/modules/database/repositories/sso-oidc-config.js');
const { createDocumentSharesStore } = await import('@/modules/database/document-shares.js');
const { setExternalApiEnabled } = await import('@/services/external-api-config.js');
const { createProject, isFolderOpenForProject } = await import('@/modules/projects/services/project-management.service.js');
const { isProjectTargetWritable } = await import('@/modules/projects/services/project-path-write.service.js');
const { applyLegacyStarredProjectIds } = await import('@/modules/projects/services/project-star.service.js');
const { coerceUserId } = await import('@/modules/projects/services/project-visibility-guard.service.js');
const { refuseTargetWrite, sendProjectWriteRefusal } = await import('@/utils/project-write-response.js');
const pathGuard = await import('@/utils/path-guard.js');
const secretAccess = await import('@/utils/secret-file-access.js');
const { classifySecretPath } = await import('@/shared/secret-path-guard.js');
const { roleSatisfies } = await import('@/middleware/auth.js');
const { rebaseRequestedPath } = await import('@/services/session-file-root.js');
const { createDocumentSharesRouter } = await import('@/routes/document-shares.js');
const { default: agentRouter } = await import('@/routes/agent.js');
const { default: gitRouter } = await import('@/routes/git.js');

type Mode = 'all' | 'members';
type User = { id: number; role: string };
type Answer = { status: number; body: any };

const MODES: Mode[] = ['all', 'members'];
let root = '';
let server: Server;
let base = '';
let current: User;
let victim: User;
let intruder: User;
let admin: User;
let adminKey = '';
/** `outer` belongs to the intruder; `outer/inner` belongs to the victim. */
let outer = { id: '', folder: '' };
let inner = { id: '', folder: '' };

const setMode = (mode: Mode) => { process.env.PROJECT_MEMBERSHIP_ENFORCE = mode === 'members' ? '1' : '0'; };
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
const read = (file: string) => fs.readFileSync(path.join(inner.folder, file), 'utf8');

// ---- the real file handlers of server/index.js ---------------------------------------------
const INDEX_SOURCE = fs.readFileSync(new URL('../../../index.js', import.meta.url), 'utf8');

function sliceBlock(from: number): string {
  const start = INDEX_SOURCE.indexOf('{', from);
  let depth = 0;
  for (let i = start; i < INDEX_SOURCE.length; i += 1) {
    if (INDEX_SOURCE[i] === '{') depth += 1;
    if (INDEX_SOURCE[i] === '}' && (depth -= 1) === 0) return INDEX_SOURCE.slice(start, i + 1);
  }
  throw new Error('unbalanced handler source');
}

function evaluate(source: string, scope: Record<string, unknown>): any {
  return new Function(...Object.keys(scope), `return ${source};`)(...Object.values(scope));
}

function topLevel(signature: string, scope: Record<string, unknown>) {
  const at = INDEX_SOURCE.indexOf(signature);
  assert.notEqual(at, -1, signature);
  // The body starts after the parameter list, which may hold braces of its own.
  return evaluate(signature + sliceBlock(at + signature.length - 1), scope);
}

function fileHandler(marker: string, scope: Record<string, unknown>) {
  const at = INDEX_SOURCE.indexOf(marker);
  assert.notEqual(at, -1, marker);
  const arrow = 'async (req, res) => {';
  const from = INDEX_SOURCE.indexOf(arrow, at);
  return evaluate(`async (req, res) => ${sliceBlock(from + arrow.length - 1)}`, scope);
}

function mountFileRoutes(app: express.Express): void {
  const validateFilename = topLevel('function validateFilename(name) ', { INVALID_FILENAME_CHARS: /[<>:"/\\|?*\x00-\x1f]/ });
  const quiet = { log() {}, warn() {}, error() {} };
  const scope = {
    path, fsPromises: fs.promises, console: quiet, coerceUserId, projectsDb, roleSatisfies, classifySecretPath, rebaseRequestedPath,
    refuseTargetWrite, sendProjectWriteRefusal, isProjectTargetWritable, ...secretAccess,
    isProjectSecretFileAt: pathGuard.isProjectSecretFileAt, deletionRemovesProjectSecret: pathGuard.deletionRemovesProjectSecret,
    DEPENDENCY_DIR_NAME: pathGuard.DEPENDENCY_DIR_NAME,
    auditSecretFileDenied() {}, auditSecretFileAccess() {}, auditOverlayFileWrite() {},
    resolveFileRootOrRespond: (_req: unknown, _res: unknown, folder: string) => ({ root: folder, overlay: false }),
    isShareableDocument: () => false, saveSharedDocumentAtomically: async () => {},
    validatePathInProject: topLevel(
      'function validatePathInProject(projectRoot, targetPath, { trustedOverlayRoot = false } = {}) ',
      { path, isResolvedPathInsideRootReal: pathGuard.isResolvedPathInsideRootReal },
    ),
    validateFilename,
    validateUploadRelativePath: topLevel('function validateUploadRelativePath(relPath) ', { path, validateFilename }),
    stageUploadDestination: (_req: unknown, _file: unknown, done: (error: null, folder: string) => void) => {
      done(null, fs.mkdtempSync(path.join(sandboxRoot, 'stage-')));
    },
    MAX_FILE_UPLOAD_SIZE_BYTES: 1e6, MAX_FILE_UPLOAD_SIZE_MB: 1, MAX_FILE_UPLOAD_COUNT: 20,
  };
  app.put('/api/projects/:projectId/file', fileHandler("app.put('/api/projects/:projectId/file'", scope));
  app.post('/api/projects/:projectId/files/create', fileHandler("app.post('/api/projects/:projectId/files/create'", scope));
  app.put('/api/projects/:projectId/files/rename', fileHandler("app.put('/api/projects/:projectId/files/rename'", scope));
  app.delete('/api/projects/:projectId/files', fileHandler("app.delete('/api/projects/:projectId/files'", scope));
  // `import('multer')` inside the handler needs the real module graph, not the evaluated scope.
  const upload = INDEX_SOURCE.indexOf('const uploadFilesHandler = async (req, res) => {');
  const body = sliceBlock(upload + 'const uploadFilesHandler = async (req, res) =>'.length)
    .replace("(await import('multer')).default", 'multerModule');
  app.post('/api/projects/:projectId/files/upload', evaluate(`async (req, res) => ${body}`, { ...scope, multerModule }));
}
const { default: multerModule } = await import('multer');
// ---------------------------------------------------------------------------------------------

async function call(method: string, url: string, payload: unknown, headers: Record<string, string> = {}): Promise<Answer> {
  const isForm = payload instanceof FormData;
  const response = await fetch(`${base}${url}`, {
    method, headers: { ...(isForm ? {} : { 'Content-Type': 'application/json' }), ...headers },
    body: isForm ? payload : JSON.stringify(payload),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

/** Every way to change the victim's files through the intruder's outer project. */
const ATTACKS: Record<string, () => Promise<Answer>> = {
  save: () => call('PUT', `/api/projects/${outer.id}/file`, { filePath: 'inner/a.txt', content: 'hacked' }),
  create: () => call('POST', `/api/projects/${outer.id}/files/create`, { path: 'inner', type: 'file', name: 'new.txt' }),
  'rename a file': () => call('PUT', `/api/projects/${outer.id}/files/rename`, { oldPath: 'inner/a.txt', newName: 'b.txt' }),
  'rename a folder holding it': () => call('PUT', `/api/projects/${outer.id}/files/rename`, { oldPath: 'mid', newName: 'mid2' }),
  'rename the project folder': () => call('PUT', `/api/projects/${outer.id}/files/rename`, { oldPath: 'inner', newName: 'inner2' }),
  'delete a file': () => call('DELETE', `/api/projects/${outer.id}/files`, { path: 'inner/a.txt' }),
  'delete a folder holding it': () => call('DELETE', `/api/projects/${outer.id}/files`, { path: 'mid' }),
  'delete the project folder': () => call('DELETE', `/api/projects/${outer.id}/files`, { path: 'inner' }),
  upload: () => {
    const form = new FormData();
    form.append('targetPath', 'inner');
    form.append('files', new Blob(['hacked']), 'a.txt');
    return call('POST', `/api/projects/${outer.id}/files/upload`, form);
  },
  'git discard': () => call('POST', '/api/git/discard', { project: outer.id, file: 'inner/a.txt' }),
  'git delete untracked': () => call('POST', '/api/git/delete-untracked', { project: outer.id, file: 'inner/untracked.txt' }),
  'git commit': () => call('POST', '/api/git/commit', { project: outer.id, message: 'fix: theirs', files: ['inner/a.txt'] }),
  'git checkout': () => call('POST', '/api/git/checkout', { project: outer.id, branch: 'other' }),
  'git pull': () => call('POST', '/api/git/pull', { project: outer.id }),
};

before(async () => {
  closeConnection();
  root = fs.realpathSync(fs.mkdtempSync(path.join(sandboxRoot, 't2278-in-')));
  process.env.WORKSPACES_ROOT = root;
  await initializeDatabase();
  writeDisabledRecordOn(getConnection(), 'owner', Date.now());
  setExternalApiEnabled(true);
  victim = userDb.createUser('in_victim', 'hash', 'user') as User;
  intruder = userDb.createUser('in_intruder', 'hash', 'user') as User;
  admin = userDb.createUser('in_admin', 'hash', 'admin') as User;
  adminKey = apiKeysDb.createApiKey(admin.id, 'in', currentApiKeyFence(admin.id)).apiKey;
  const app = express();
  app.use(express.json());
  app.locals.authorizeProviderExecution = () => ({
    kind: 'authorized',
    execution: {
      mode: 'enforce', effectivePolicy: { profileId: 'full_delegation' }, consume: () => undefined,
      markStarted: () => undefined, attachChildIdentity: () => undefined, settle: () => undefined, notStarted: () => undefined,
    },
  });
  app.use('/api/agent', agentRouter);
  app.use((req, _res, next) => {
    Object.assign(req, { user: { id: current.id, role: current.role }, assertCurrentIdentity: () => true });
    next();
  });
  mountFileRoutes(app);
  app.use('/api/git', gitRouter);
  app.use('/api', createDocumentSharesRouter({
    getStore: () => createDocumentSharesStore(getConnection()), verifyUser: () => current, isMember: () => false,
    canManageProject: () => true, canShareFile: isProjectTargetWritable, publicOrigin: 'https://nassaj.example.test',
  } as never));
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

function register(folder: string, creator: User | null): { id: string; folder: string } {
  fs.mkdirSync(folder, { recursive: true });
  return { folder, id: projectsDb.createProjectPath(folder, path.basename(folder), creator?.id ?? null).project!.project_id };
}

beforeEach(() => {
  setMode('all');
  launched.length = 0;
  current = intruder;
  const folder = fs.mkdtempSync(path.join(root, 'outer-'));
  // A repository of the outer folder, with the inner project's files on both branches.
  fs.mkdirSync(path.join(folder, 'inner'));
  fs.mkdirSync(path.join(folder, 'mid'));
  fs.writeFileSync(path.join(folder, 'inner', 'a.txt'), 'other branch');
  git(folder, 'init', '-q', '-b', 'other');
  git(folder, 'add', '.');
  const commit = ['-c', 'user.name=T', '-c', 'user.email=t@example.test', 'commit', '-q', '-m'];
  git(folder, ...commit, 'test: one');
  git(folder, 'checkout', '-q', '-b', 'main');
  fs.writeFileSync(path.join(folder, 'inner', 'a.txt'), 'original');
  git(folder, 'add', '.');
  git(folder, ...commit, 'test: two');
  inner = register(path.join(folder, 'inner'), victim);
  register(path.join(folder, 'mid', 'deep'), victim);
  fs.writeFileSync(path.join(inner.folder, 'untracked.txt'), 'keep');
  outer = { id: '', folder };
  invalidateProjectFormsCache();
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  delete process.env.PROJECT_MEMBERSHIP_ENFORCE;
  delete process.env.WORKSPACES_ROOT;
  closeConnection();
  removeSandbox();
});

const isRefused = async (work: Promise<unknown>) => work.then(() => false, () => true);

/** Nothing of the victim's changed on disk. */
function assertVictimUntouched(action: string): void {
  assert.equal(read('a.txt'), 'original', action);
  assert.equal(read('untracked.txt'), 'keep', action);
  assert.deepEqual(fs.readdirSync(inner.folder).sort(), ['a.txt', 'untracked.txt'], action);
  assert.equal(fs.existsSync(path.join(outer.folder, 'mid', 'deep')), true, action);
  assert.equal(git(outer.folder, 'log', '-1', '--format=%s').trim(), 'test: two', action);
  assert.equal(git(outer.folder, 'branch', '--show-current').trim(), 'main', action);
}

for (const mode of MODES) {
  test(`[${mode}] the folder above someone else's project cannot be registered or created in`, async () => {
    setMode(mode);
    const attempt = (user: User, folder = outer.folder) => createProject({ projectPath: folder, customName: 'mine', createdBy: user.id });
    assert.equal(await isRefused(attempt(intruder)), true, 'direct parent');
    assert.equal(isFolderOpenForProject(root, intruder.id), false, 'a folder further up');
    const link = path.join(root, `link-${path.basename(outer.folder)}`);
    fs.symlinkSync(outer.folder, link);
    assert.equal(await isRefused(attempt(intruder, link)), true, 'through a symlink');
    projectsDb.updateProjectIsArchivedById(inner.id, true);
    assert.equal(await isRefused(attempt(intruder)), true, 'an archived project counts');
    const beside = fs.mkdtempSync(path.join(root, 'beside-'));
    assert.equal(await isRefused(attempt(intruder, beside)), false, 'a folder holding nobody\'s project stays open');
    assert.equal(await isRefused(attempt(victim)), false, 'whoever may write in all of them registers it');
  });

  test(`[${mode}] every change through an outer project is refused inside someone else's project`, async () => {
    setMode(mode);
    outer = register(outer.folder, intruder);
    invalidateProjectFormsCache();
    fs.writeFileSync(path.join(inner.folder, 'a.txt'), 'original');
    for (const [action, attack] of Object.entries(ATTACKS)) {
      const answer = await attack();
      assert.equal(answer.status, 403, `${action}: ${JSON.stringify(answer.body)}`);
      assertVictimUntouched(action);
      const said = JSON.stringify(answer.body);
      assert.equal(said.includes(inner.folder) || said.includes(inner.id), false, `${action} names nothing`);
      if (mode === 'members') assert.deepEqual(answer.body, { error: 'Permission denied' }, action);
      else assert.equal(answer.body.code, 'PROJECT_WRITE_REQUIRED', action);
    }
  });

  test(`[${mode}] the outer project's own files, and people added to both, are unaffected`, async () => {
    setMode(mode);
    outer = register(outer.folder, intruder);
    fs.mkdirSync(path.join(outer.folder, 'own'));
    const save = await call('PUT', `/api/projects/${outer.id}/file`, { filePath: 'own/x.txt', content: 'mine' });
    assert.equal(save.status, 200, JSON.stringify(save.body));
    assert.equal((await call('PUT', `/api/projects/${outer.id}/files/rename`, { oldPath: 'own', newName: 'own2' })).status, 200);
    assert.equal((await call('DELETE', `/api/projects/${outer.id}/files`, { path: 'own2' })).status, 200);
    projectMembersDb.add(inner.id, intruder.id, 'member', victim.id);
    assert.equal((await ATTACKS.save()).status, 200);
    assert.equal(read('a.txt'), 'hacked', 'the save reached the inner project');
    assert.equal((await ATTACKS['git discard']()).status, 200);
    assert.equal(read('a.txt'), 'original', 'so did git');
    assert.equal((await ATTACKS['git checkout']()).status, 403, 'mid/deep still belongs to someone else');
  });

  test(`[${mode}] a project inside a repository of someone else's project does not write that repository`, async () => {
    setMode(mode);
    outer = register(outer.folder, victim);
    const sub = register(path.join(outer.folder, 'sub'), intruder);
    fs.writeFileSync(path.join(sub.folder, 'mine.txt'), 'x');
    invalidateProjectFormsCache();
    for (const [verb, extra] of Object.entries({
      checkout: { branch: 'other' }, 'revert-local-commit': {}, 'create-branch': { branch: 'x' },
      commit: { message: 'fix: x', files: ['sub/mine.txt'] },
    })) {
      const answer = await call('POST', `/api/git/${verb}`, { project: sub.id, ...extra });
      assert.equal(answer.status, 403, `${verb}: ${JSON.stringify(answer.body)}`);
      assertVictimUntouched(verb);
    }
    git(sub.folder, 'init', '-q', '-b', 'main');
    const own = await call('POST', '/api/git/initial-commit', { project: sub.id });
    assert.equal(own.status === 403, false, 'their own repository stays theirs');
  });

  test(`[${mode}] a member does not share a file of a project inside theirs`, async () => {
    setMode(mode);
    outer = register(outer.folder, intruder);
    const theirs = register(path.join(outer.folder, 'docs', 'theirs'), victim);
    fs.writeFileSync(path.join(theirs.folder, 'a.html'), '<p>theirs</p>');
    fs.writeFileSync(path.join(outer.folder, 'docs', 'a.html'), '<p>mine</p>');
    const share = (relativePath: string) => call('POST', `/api/projects/${outer.id}/document-shares`, { relativePath, audience: 'members' });
    assert.equal((await share('docs/theirs/a.html')).status, 404);
    assert.equal((await share('docs/a.html')).status, 201);
  });

  test(`[${mode}] an API run neither starts in nor registers a closed folder`, async () => {
    setMode(mode);
    rolesExcepted = false;
    try {
      const run = (projectPath: string, extra = {}) => call('POST', '/api/agent', {
        projectPath, message: 'hi', provider: 'claude', stream: false, cleanup: false, ...extra,
      }, { 'x-api-key': adminKey });
      const refused = { status: mode === 'all' ? 403 : 404, code: mode === 'all' ? 'project_write_required' : undefined };
      const closed = { 'the project': inner.folder, 'a folder inside it': path.join(inner.folder, 'x'), 'the folder above it': outer.folder };
      for (const [name, folder] of Object.entries(closed)) {
        for (const extra of [{}, { githubUrl: 'https://github.com/example/none' }]) {
          const answer = await run(folder, extra);
          assert.deepEqual({ status: answer.status, code: answer.body.code }, refused, `${name}: ${JSON.stringify(answer.body)}`);
        }
      }
      assert.equal(projectsDb.getProjectPath(outer.folder), null, 'nothing was registered');
      assert.deepEqual(launched, []);
      const mine = fs.mkdtempSync(path.join(root, 'mine-'));
      const allowed = await run(mine);
      assert.equal(allowed.body.code === 'project_write_required' || allowed.status === 404, false, JSON.stringify(allowed.body));
      assert.equal(projectsDb.getProjectPath(mine)?.created_by, admin.id);
    } finally {
      rolesExcepted = true;
    }
  });

  test(`[${mode}] old saved stars change only projects the caller writes in`, () => {
    setMode(mode);
    outer = register(outer.folder, intruder);
    assert.deepEqual(applyLegacyStarredProjectIds([inner.id, outer.id], intruder.id), { updated: 1 });
    assert.equal(Boolean(projectsDb.getProjectById(inner.id)?.isStarred), false);
    assert.equal(Boolean(projectsDb.getProjectById(outer.id)?.isStarred), true);
  });
}

test('a refused write says "ask to be added" to someone who sees the project, "not found" to others', async () => {
  const attempts = () => Promise.all([
    call('PUT', `/api/projects/${inner.id}/file`, { filePath: 'a.txt', content: 'x' }),
    call('DELETE', `/api/projects/${inner.id}/files`, { path: 'a.txt' }),
    call('POST', '/api/git/discard', { project: inner.id, file: 'a.txt' }),
  ]);
  for (const answer of await attempts()) {
    assert.equal(answer.status, 403);
    assert.equal(answer.body.code, 'PROJECT_WRITE_REQUIRED');
  }
  setMode('members');
  for (const answer of await attempts()) assert.deepEqual(answer, { status: 404, body: { error: 'Project not found' } });
});
