import fs from 'node:fs';
import path from 'node:path';

import { linkSharedCodexTranscript } from '@/modules/providers/shared/session-transcript-reader.js';
import { resolveCredentialChoice, type CredentialHandle } from '@/services/isolation/credential-choice.js';
import { codexCredentialHome, isExtraHandle } from '@/services/isolation/credential-extras.js';
import { userConfigDir } from '@/services/isolation/provision-user-dirs.js';

import { codexCredentialIdForSessionFile, codexHomeForSessionFile } from './codex-home.js';

/** `credential`: the handle the turn was admitted on; `credentialHome`: the CODEX_HOME its env was built with. */
type Launch = { sessionId: string; projectPath: string; cwd: string; userId: number; credential: CredentialHandle | null; credentialHome: string };
type Grant = Pick<Launch, 'sessionId' | 'projectPath' | 'userId'> & { ownerId: number; jsonlPath: string };
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

function requireSafe(condition: unknown): asserts condition {
  if (!condition) throw new Error('CODEX_SHARED_RESUME_UNSAFE');
}

function checkedFile(file: string) {
  requireSafe(fs.realpathSync(file) === file);
  const stat = fs.lstatSync(file);
  requireSafe(stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid?.());
  return stat;
}

function validate(grant: Grant, launch: Launch) {
  const { ownerId, sessionId, userId } = grant;
  requireSafe(Number.isSafeInteger(ownerId) && ownerId > 0 && ownerId !== userId);
  requireSafe(Number.isSafeInteger(userId) && userId > 0 && userId === launch.userId);
  requireSafe(uuid.test(sessionId) && sessionId === launch.sessionId && grant.projectPath === launch.projectPath);
}

/**
 * B-2139: the one home the turn's login may come from, named by the admitted handle and never by a
 * caller's path: the writer's own, a grantor's under a live grant, or an extra key's (ADR-273).
 * A shared or extra credential is judged again on every call, so one revoked, declined or removed
 * since admission is refused. The writer's own primary needs nobody's leave.
 */
function admittedHome({ userId, sessionId, credential }: Launch) {
  requireSafe(credential && credential.actorId === userId && credential.unit === 'codex');
  const { ownerId, credentialId, grantedBy } = credential;
  requireSafe(ownerId === (grantedBy ?? userId));
  const extra = isExtraHandle(credential);
  if (extra || grantedBy !== null) {
    const now = resolveCredentialChoice({ user: userId, unit: 'codex', sessionId, requestedCredentialId: credentialId });
    requireSafe(now && !now.selectionLost && !now.pinMismatch && now.credentialId === credentialId && now.grantedBy === grantedBy);
  }
  return extra ? codexCredentialHome(ownerId, credentialId) : userConfigDir(ownerId, '.codex');
}

/**
 * B-2147: the Codex home that holds the chat's record: the account the creator ran on (their own, a
 * grantor's, an extra key's), not always the creator's. Only a home Nassaj manages for a member counts,
 * rebuilt from its parts; the operator's ~/.codex does not. No live grant is asked for: who may continue
 * a chat is the project's decision (`authorize`), and discovery never moves a record to another tree.
 */
function recordHomeOf(jsonlPath: string) {
  requireSafe(codexCredentialIdForSessionFile(jsonlPath));
  return codexHomeForSessionFile(jsonlPath);
}

function privateRoot(memberRoot: string) {
  const root = path.join(memberRoot, '.codex-shared-turns');
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(root);
  requireSafe(fs.realpathSync(root) === root && stat.isDirectory()
    && stat.uid === process.getuid?.() && (stat.mode & 0o777) === 0o700);
  for (const name of fs.readdirSync(root)) {
    const match = /^turn-([1-9]\d{0,8})-[a-zA-Z0-9]{6}$/.exec(name);
    if (!match) continue;
    try { process.kill(Number(match[1]), 0); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
        fs.rmSync(path.join(root, name), { recursive: true, force: true });
      }
    }
  }
  return root;
}

/** The WRITER's own hooks, copied: a grantor's hooks and config stay theirs. */
function copyHooks(source: string, home: string) {
  if (!fs.lstatSync(source, { throwIfNoEntry: false })) return;
  const stat = checkedFile(source);
  requireSafe(stat.size <= 1024 * 1024);
  const fd = fs.openSync(source, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const opened = fs.fstatSync(fd);
    requireSafe(opened.ino === stat.ino && opened.dev === stat.dev);
    fs.writeFileSync(path.join(home, 'hooks.json'), fs.readFileSync(fd), { mode: 0o600, flag: 'wx' });
  } finally { fs.closeSync(fd); }
}

/**
 * Links the turn to the admitted account's own login file, never a copy: a refresh token works once,
 * so a second copy would leave one side with a spent login (B-2139). Codex reads and refreshes it
 * through the link, as an ordinary turn on that account does; removing the home removes the link only.
 * Returns the check that it is still that link to that plain file; an account without a login has none.
 */
function linkLogin(source: string, home: string) {
  if (!fs.lstatSync(source, { throwIfNoEntry: false })) return () => {};
  const link = path.join(home, 'auth.json');
  fs.symlinkSync(source, link);
  return () => {
    checkedFile(source);
    requireSafe(fs.readlinkSync(link) === source);
  };
}

/**
 * ADR-272: temporary, unindexed home in the writer's own tree, whoever's login it runs on.
 * Of any other member's home only the one rollout and the one login file are linked in.
 */
export function createSharedTurn(authorize: () => Grant, launch: Launch) {
  const grant = { ...authorize() };
  const { sessionId, ownerId, jsonlPath } = grant;
  validate(grant, launch);
  const credentialHome = admittedHome(launch);
  requireSafe(launch.credentialHome === credentialHome && fs.realpathSync(credentialHome) === credentialHome);
  const memberRoot = userConfigDir(launch.userId, '');
  const home = fs.mkdtempSync(path.join(privateRoot(memberRoot), 'turn-' + process.pid + '-'));
  const cleanup = () => fs.rmSync(home, { recursive: true, force: true });
  try {
    copyHooks(path.join(userConfigDir(launch.userId, '.codex'), 'hooks.json'), home);
    const verifyLogin = linkLogin(path.join(credentialHome, 'auth.json'), home);
    const { verifyFile, link } = linkSharedCodexTranscript({
      recordHome: recordHomeOf(jsonlPath), home, jsonlPath, sessionId,
      cwd: launch.cwd, projectPath: launch.projectPath,
    });
    const verify = () => {
      const current = authorize();
      requireSafe(current.sessionId === sessionId && current.userId === launch.userId && current.ownerId === ownerId
        && current.projectPath === launch.projectPath && current.jsonlPath === jsonlPath);
      requireSafe(admittedHome(launch) === credentialHome);
      verifyLogin();
      verifyFile();
    };
    verify();
    return {
      home, memberRoot, path: jsonlPath, cleanup, verify,
      resumed(id: unknown, file: unknown) {
        requireSafe(id === sessionId && file === jsonlPath && fs.readlinkSync(link) === file);
        verify();
        fs.unlinkSync(link);
      },
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}
