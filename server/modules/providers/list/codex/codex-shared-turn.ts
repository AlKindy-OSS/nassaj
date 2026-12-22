import fs from 'node:fs';
import path from 'node:path';

import { writeJsonObjectAtomic } from '@/modules/providers/shared/credentials/atomic-json-file.js';
import { linkSharedCodexTranscript } from '@/modules/providers/shared/session-transcript-reader.js';
import { userConfigDir } from '@/services/isolation/provision-user-dirs.js';

type Launch = { sessionId: string; projectPath: string; cwd: string; userId: number; writer: string };
type Grant = Omit<Launch, 'cwd' | 'writer'> & { ownerId: number; jsonlPath: string };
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

function privateRoot(writer: string) {
  const root = path.join(path.dirname(writer), '.codex-shared-turns');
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

type Auth = { data: Buffer; stat: fs.Stats };

function currentAuth(file: string): Auth {
  const stat = checkedFile(file);
  requireSafe(stat.size <= 1024 * 1024);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const opened = fs.fstatSync(fd);
    requireSafe(opened.ino === stat.ino && opened.dev === stat.dev);
    return { data: fs.readFileSync(fd), stat };
  } finally { fs.closeSync(fd); }
}

function validRotation(before: Auth, after: Auth) {
  const old = JSON.parse(before.data.toString('utf8'));
  const next = JSON.parse(after.data.toString('utf8'));
  const tokens = next?.tokens;
  if (!old?.tokens?.account_id || old.tokens.account_id !== tokens?.account_id
    || !(Date.parse(next.last_refresh) > Date.parse(old.last_refresh))
    || Date.parse(next.last_refresh) > Date.now() + 60_000) return null;
  const { access_token, refresh_token, id_token } = tokens;
  if (![access_token, refresh_token, id_token].every(value => typeof value === 'string' && value.trim())) return null;
  const parts = access_token.split('.');
  if (parts.length !== 3 || !parts[2]) return null;
  const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  if (!Number.isFinite(claims.exp) || claims.exp * 1000 <= Date.now()
    || claims['https://api.openai.com/auth']?.chatgpt_account_id !== old.tokens.account_id) return null;
  return { ...old, last_refresh: next.last_refresh, tokens: { ...old.tokens, access_token, refresh_token, id_token } };
}

async function preserveWriterRefresh(writer: string, home: string, original?: Auth) {
  if (!original || fs.realpathSync(home) !== home) return;
  const after = currentAuth(path.join(home, 'auth.json'));
  if (after.data.equals(original.data)) return;
  const rotated = validRotation(original, after);
  if (!rotated || fs.realpathSync(writer) !== writer) return;
  const { withCodexAuthLock } = await import('./codex-credentials.writer.js');
  const target = path.join(writer, 'auth.json');
  await withCodexAuthLock(target, async () => {
    const now = currentAuth(target);
    if (now.stat.ino !== original.stat.ino || now.stat.dev !== original.stat.dev
      || !now.data.equals(original.data)) return;
    writeJsonObjectAtomic(target, rotated, { trailingNewline: original.data.at(-1) === 10 });
  });
}

function copyWriterFiles(writer: string, home: string) {
  let original: Auth | undefined;
  for (const name of ['auth.json', 'hooks.json']) {
    const source = path.join(writer, name);
    if (!fs.lstatSync(source, { throwIfNoEntry: false })) continue;
    const file = currentAuth(source);
    if (name === 'auth.json') original = file;
    fs.writeFileSync(path.join(home, name), file.data, { mode: 0o600, flag: 'wx' });
  }
  return original;
}

/** ADR-272: temporary, unindexed writer home. Never expose the creator's home or session directory. */
export function createSharedTurn(authorize: () => Grant, launch: Launch) {
  const grant = { ...authorize() };
  const { sessionId, ownerId, jsonlPath } = grant;
  validate(grant, launch);
  const writer = launch.writer;
  requireSafe(writer === userConfigDir(launch.userId, '.codex') && fs.realpathSync(writer) === writer);
  const home = fs.mkdtempSync(path.join(privateRoot(writer), 'turn-' + process.pid + '-'));
  const cleanup = () => fs.rmSync(home, { recursive: true, force: true });
  try {
    const original = copyWriterFiles(writer, home);
    const { verifyFile, link } = linkSharedCodexTranscript({
      ownerRoot: userConfigDir(ownerId, '.codex'), home, jsonlPath, sessionId,
      cwd: launch.cwd, projectPath: launch.projectPath,
    });
    const verify = () => {
      const current = authorize();
      requireSafe(current.sessionId === sessionId && current.userId === launch.userId && current.ownerId === ownerId
        && current.projectPath === launch.projectPath && current.jsonlPath === jsonlPath);
      verifyFile();
    };
    verify();
    return {
      home, path: jsonlPath, cleanup, verify,
      async finish() {
        try { await preserveWriterRefresh(writer, home, original); }
        catch { console.warn('[Codex] writer refresh unavailable'); }
        finally { cleanup(); }
      },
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
