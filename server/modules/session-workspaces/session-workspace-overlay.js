import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { hardenGitArgs } from '../../../shared/git-safety.js';

const OVERLAY_SCHEMA = 1;
const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));
const DEFAULT_REAP_AGE_MS = 24 * 60 * 60_000;
const DEFAULT_REAP_BATCH = 20;
const CANONICAL_OVERLAY_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function runGit(cwd, args, { allowFailure = false, encoding = 'utf8' } = {}) {
  const result = spawnSync('git', hardenGitArgs(['-C', cwd, ...args]), {
    encoding,
    env: { ...process.env, LANG: 'C', LC_ALL: 'C' },
  });
  if (result.status !== 0 && !allowFailure) {
    const detail = Buffer.isBuffer(result.stderr) ? result.stderr.toString() : result.stderr;
    throw new Error(`git ${args.join(' ')} failed: ${detail.trim() || `exit ${result.status}`}`);
  }
  return result;
}

function gitText(cwd, args) {
  return runGit(cwd, args).stdout.trim();
}

function digest(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function atomicJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, file);
}

function resolveProjectPath(projectPath) {
  if (typeof projectPath !== 'string' || !projectPath.trim()) {
    throw new Error('logical project path is required');
  }
  const inputProjectPath = path.resolve(projectPath.trim());
  const logicalProjectPath = fs.realpathSync(inputProjectPath);
  if (!fs.statSync(logicalProjectPath).isDirectory()) {
    throw new Error('logical project path must be a directory');
  }
  return { inputProjectPath, logicalProjectPath };
}

function tryResolveOverlayRepository(projectPath) {
  const { inputProjectPath, logicalProjectPath } = resolveProjectPath(projectPath);
  const rootProbe = runGit(logicalProjectPath, ['rev-parse', '--show-toplevel'], {
    allowFailure: true,
  });
  if (rootProbe.status !== 0) {
    const detail = Buffer.isBuffer(rootProbe.stderr)
      ? rootProbe.stderr.toString()
      : String(rootProbe.stderr ?? '');
    if (/\bfatal: not a git repository\b/.test(detail)) {
      return {
        kind: 'non_repository',
        logicalProjectPath,
        canonicalInput: inputProjectPath === logicalProjectPath,
      };
    }
    throw new Error(`git rev-parse --show-toplevel failed: ${detail.trim() || `exit ${rootProbe.status}`}`);
  }
  const repositoryRoot = fs.realpathSync(rootProbe.stdout.trim());
  if (logicalProjectPath !== repositoryRoot) {
    return {
      kind: 'repository_subdirectory',
      logicalProjectPath,
      repositoryRoot,
      canonicalInput: inputProjectPath === logicalProjectPath,
    };
  }
  const commonDirText = gitText(repositoryRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const commonGitDir = fs.realpathSync(commonDirText);
  return {
    kind: 'exact_repository',
    logicalProjectPath,
    repository: { logicalProjectPath, repositoryRoot, commonGitDir },
  };
}

function resolveRepository(projectPath) {
  const resolved = tryResolveOverlayRepository(projectPath);
  if (resolved.kind !== 'exact_repository') {
    throw new Error('session overlays currently require the project path to be the repository root');
  }
  return resolved.repository;
}

function stateRoot(repository) {
  return path.join(repository.commonGitDir, 'nassaj-session-overlays');
}

function withStateLock(root, operation, timeoutMs = 15_000) {
  const lock = path.join(root, '.lock');
  fs.mkdirSync(root, { recursive: true });
  const deadline = Date.now() + timeoutMs;
  while (true) {
    try {
      fs.mkdirSync(lock);
      fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({
        pid: process.pid, at: Date.now(), startTicks: processStartTicks(process.pid), bootId: currentBootId(),
      }));
      break;
    } catch (error) {
      if (error.code !== 'EEXIST' || Date.now() >= deadline) {
        throw new Error('session overlay lock timeout');
      }
      if (staleLockIsAbandoned(lock, timeoutMs * 2)) fs.rmSync(lock, { recursive: true, force: true });
      Atomics.wait(sleepBuffer, 0, 0, 20);
    }
  }
  try {
    return operation();
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
}

/** Field 22 of /proc/<pid>/stat (start time in clock ticks), or null when unreadable. */
function processStartTicks(pid, procRoot = '/proc') {
  try {
    const stat = fs.readFileSync(path.join(procRoot, String(pid), 'stat'), 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return /^\d+$/.test(fields[19] ?? '') ? fields[19] : null;
  } catch {
    return null;
  }
}

/** This boot's id, or null when unreadable. */
function currentBootId(procRoot = '/proc') {
  try {
    return fs.readFileSync(path.join(procRoot, 'sys', 'kernel', 'random', 'boot_id'), 'utf8').trim() || null;
  } catch {
    return null;
  }
}

/** Last resort: no overlay state operation legitimately holds the lock this long. */
const STATE_LOCK_MAX_AGE_MS = 10 * 60_000;

/**
 * True only when the recorded owner provably no longer holds the lock: the pid is
 * gone, it is this very process (the lock is synchronous and not re-entrant, so
 * finding our own pid means we leaked it), the machine rebooted (boot_id differs),
 * or the pid was reused (its start time differs). A live, matching or unprobeable
 * owner is alive.
 */
function lockOwnerIsGone(owner, { procRoot } = {}) {
  if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0) return true;
  if (owner.pid === process.pid) return true;
  const bootId = currentBootId(procRoot);
  if (owner.bootId && bootId && owner.bootId !== bootId) return true;
  try {
    process.kill(owner.pid, 0);
  } catch (error) {
    if (error?.code === 'ESRCH') return true;
  }
  const startTicks = processStartTicks(owner.pid, procRoot);
  return Boolean(owner.startTicks && startTicks && owner.startTicks !== startTicks);
}

/**
 * B-914: an old lock may be taken over only when its owner is gone (see
 * lockOwnerIsGone); age alone used to be enough, so a slow but live owner could
 * lose its lock mid-operation. A lock with no readable owner file (a crash between
 * mkdir and the owner write) is abandoned once the dir is old, and any lock older
 * than STATE_LOCK_MAX_AGE_MS is abandoned as a last resort.
 */
function staleLockIsAbandoned(lock, maxAgeMs, options = {}) {
  let owner = null;
  try { owner = JSON.parse(fs.readFileSync(path.join(lock, 'owner.json'), 'utf8')); } catch { owner = null; }
  if (owner && Number.isFinite(owner.at)) {
    const age = Date.now() - owner.at;
    return age > STATE_LOCK_MAX_AGE_MS || (age > maxAgeMs && lockOwnerIsGone(owner, options));
  }
  try {
    return Date.now() - fs.lstatSync(lock).mtimeMs > maxAgeMs;
  } catch {
    return false;
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function readJsonNoFollow(file) {
  let descriptor;
  try {
    descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile()) throw new Error('workspace metadata is not a regular file');
    return JSON.parse(fs.readFileSync(descriptor, 'utf8'));
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}

function aliasFile(root, kind, key) {
  return path.join(root, 'aliases', kind, `${digest(key)}.json`);
}

function manifestFile(root, overlayId) {
  return path.join(root, 'instances', overlayId, 'manifest.json');
}

function readAliasedManifest(root, kind, key) {
  const alias = readJson(aliasFile(root, kind, key));
  if (!alias || typeof alias.overlayId !== 'string') return null;
  const manifest = readJson(manifestFile(root, alias.overlayId));
  if (!manifest || manifest.schema !== OVERLAY_SCHEMA) return null;
  return manifest;
}

const OVERLAY_ACCESS = new Set(['owner', 'session_writer']);

/** Validates a resolver access mode; anything but the two known modes fails closed. */
function normalizeOverlayAccess(access) {
  if (!OVERLAY_ACCESS.has(access)) throw new Error('invalid overlay access');
  return access;
}

/**
 * ADR-173: 'owner' requires principal equality. 'session_writer' (granted only by
 * the server's isSharedSessionWriter predicate) skips that equality alone, and
 * still needs an identified writer and a determinable creator (qa condition 4).
 * 'none' is the structural probe used by callers that authorize separately.
 */
function assertOverlayPrincipal(manifest, principalId, principalCheck) {
  if (principalCheck === 'none') return;
  if (principalCheck === 'owner') {
    if (manifest.ownerPrincipalId !== principalId) throw new Error('session overlay principal mismatch');
    return;
  }
  if (principalCheck !== 'session_writer') throw new Error('invalid overlay access');
  if (principalId === null) throw new Error('a shared writer must be identified');
  if (typeof manifest.ownerPrincipalId !== 'string' || !manifest.ownerPrincipalId) {
    throw new Error('session overlay creator is undeterminable');
  }
}

const HOOKS_MARKER = 'hooks.json';
const HOOK_FILE_LIMIT = 64;
const HOOK_FILE_BYTES = 256 * 1024;
const HOOK_STAGING_MAX_AGE_MS = 60 * 60_000;
const HOOK_OPEN_FLAGS = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;

/** Relative core.hooksPath the overlay sees, or '' when unset or unsafe. */
function configuredHooksPath(cwd) {
  // runGit pins core.hooksPath=/dev/null for read-only calls; skip that
  // command-scope override and keep the last configured (winning) value.
  const probe = runGit(cwd, ['config', '--show-scope', '--get-all', 'core.hooksPath'], { allowFailure: true });
  const configured = probe.status === 0 ? probe.stdout.split('\n')
    .map((line) => line.match(/^(\w+)\t(.*)$/))
    .filter((match) => match && match[1] !== 'command') : [];
  const hooksPath = configured.at(-1)?.[2].trim() ?? '';
  if (!hooksPath || path.isAbsolute(hooksPath) || hooksPath.split(/[\\/]/).includes('..')) return '';
  return hooksPath;
}

/**
 * Cheap change detector for a refused hooks source (B-1843): the directory's own
 * mtime/ctime catch added, removed and renamed entries; per-entry size, mtime and
 * ctime catch in-place edits (ctime also those with a restored mtime), and are
 * read only when the count is within the limit (past it, the refusal depends on
 * the count alone).
 */
function hookSourceFingerprint(source) {
  const entries = fs.readdirSync(source);
  const dir = fs.lstatSync(source);
  const fingerprint = {
    entries: entries.length, dirMtimeMs: dir.mtimeMs, dirCtimeMs: dir.ctimeMs,
    maxMtimeMs: 0, maxCtimeMs: 0, maxSize: 0,
  };
  if (entries.length > HOOK_FILE_LIMIT) return fingerprint;
  for (const name of entries) {
    const stat = fs.lstatSync(path.join(source, name));
    fingerprint.maxMtimeMs = Math.max(fingerprint.maxMtimeMs, stat.mtimeMs);
    fingerprint.maxCtimeMs = Math.max(fingerprint.maxCtimeMs, stat.ctimeMs);
    fingerprint.maxSize = Math.max(fingerprint.maxSize, stat.size);
  }
  return fingerprint;
}

/**
 * True when an earlier call settled this overlay's hooks and that still holds:
 * the copied directory is present, or the recorded refusal (B-1843) is for a
 * source that has not changed since.
 */
function overlayHooksSettled(repositoryRoot, cwd) {
  try {
    const marker = JSON.parse(fs.readFileSync(path.join(path.dirname(cwd), HOOKS_MARKER), 'utf8'));
    if (typeof marker.hooksPath !== 'string' || marker.hooksPath === '') return false;
    if (marker.refused) {
      const current = hookSourceFingerprint(path.join(repositoryRoot, marker.hooksPath));
      return JSON.stringify(current) === JSON.stringify(marker.refused.fingerprint);
    }
    return Boolean(fs.lstatSync(path.join(cwd, marker.hooksPath), { throwIfNoEntry: false })?.isDirectory());
  } catch {
    return false;
  }
}

/**
 * Top-level regular hook files to copy, or the reason the whole copy is refused:
 * more than HOOK_FILE_LIMIT entries, or any file over HOOK_FILE_BYTES.
 * @returns {{ names: string[] } | { refused: 'too_many_entries' | 'file_too_large' }}
 */
function listHookFiles(source) {
  const entries = fs.readdirSync(source, { withFileTypes: true });
  if (entries.length > HOOK_FILE_LIMIT) return { refused: 'too_many_entries' };
  const files = entries.filter((entry) => entry.isFile());
  if (files.some((entry) => fs.lstatSync(path.join(source, entry.name)).size > HOOK_FILE_BYTES)) {
    return { refused: 'file_too_large' };
  }
  return { names: files.map((entry) => entry.name) };
}

/** Whether `pid` names a live process (EPERM: alive under another user). */
function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/**
 * B-1843: removes staging directories a crashed copy left beside `target`. Only
 * `<target>.<pid>.<uuid v4>.tmp` directories match, and only when the owning
 * process is gone or the directory is older than HOOK_STAGING_MAX_AGE_MS.
 */
function removeStaleHookStaging(target) {
  const parent = path.dirname(target);
  const prefix = `${path.basename(target)}.`;
  const pattern = /^(\d+)\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/;
  for (const name of fs.readdirSync(parent)) {
    const owner = name.startsWith(prefix) ? name.slice(prefix.length).match(pattern) : null;
    if (!owner) continue;
    const staging = path.join(parent, name);
    const stat = fs.lstatSync(staging, { throwIfNoEntry: false });
    if (!stat?.isDirectory()) continue;
    if (processAlive(Number(owner[1])) && Date.now() - stat.mtimeMs < HOOK_STAGING_MAX_AGE_MS) continue;
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

/**
 * B-1843: copies one hook through a descriptor opened without following a
 * symlink (and without blocking on a FIFO), re-checking on that descriptor that
 * it is still a regular file within HOOK_FILE_BYTES. Throws otherwise.
 */
function copyHookFile(from, to) {
  const fd = fs.openSync(from, HOOK_OPEN_FLAGS);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > HOOK_FILE_BYTES) throw new Error('hook file changed while copying');
    const content = fs.readFileSync(fd);
    if (content.length > HOOK_FILE_BYTES) throw new Error('hook file changed while copying');
    fs.writeFileSync(to, content, { flag: 'wx', mode: 0o600 });
    fs.chmodSync(to, stat.mode & 0o777);
  } finally {
    fs.closeSync(fd);
  }
}

/** Copies the listed files into a private sibling, then renames it into place (never half-copied). */
function copyHookFiles(source, target, names) {
  try {
    removeStaleHookStaging(target);
  } catch (error) {
    // Cleanup is housekeeping: a failure here must never cost the copy itself.
    console.warn('session overlay hooks staging cleanup failed', { code: error?.code ?? 'unknown' });
  }
  const staging = `${target}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.mkdirSync(staging, { mode: 0o755 });
  try {
    for (const name of names) copyHookFile(path.join(source, name), path.join(staging, name));
    fs.renameSync(staging, target);
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

/** Overlay hooks directory to create, or null when the source or target rules it out. */
function hookCopyTarget(source, target, cwd) {
  if (!fs.lstatSync(source, { throwIfNoEntry: false })?.isDirectory()) return null;
  const workspace = fs.realpathSync(cwd);
  const parent = fs.realpathSync(path.dirname(target));
  if (parent !== workspace && !parent.startsWith(`${workspace}${path.sep}`)) return null;
  return path.join(parent, path.basename(target));
}

/**
 * B-1835: a relative core.hooksPath (husky's `.husky/_`) resolves against the
 * worktree top, and that directory is generated and gitignored, so a fresh
 * linked worktree silently runs no hooks. Copy it from the repository root into
 * the overlay. The shared git config is never changed. Best effort: a missing
 * or unexpected hooks directory never blocks a launch.
 *
 * B-1839: this runs on every resume, so once the hooks are in place a marker in
 * the instance root lets later calls skip the git probe. A hooksPath changed
 * after that is picked up only when the copied directory goes missing; an unset
 * hooksPath writes no marker, so it is probed again on each resume. The copy
 * takes top-level regular files only, and nothing at all (one warning) past
 * HOOK_FILE_LIMIT entries or when any file exceeds HOOK_FILE_BYTES.
 *
 * B-1843: a refusal is recorded in the marker with a source fingerprint, so an
 * unchanged refused source is neither re-probed nor re-warned; a changed one is
 * evaluated again. Files are copied through O_NOFOLLOW descriptors, and stale
 * staging directories from a crashed copy are removed first.
 * @param {string} repositoryRoot
 * @param {string} cwd overlay workspace
 * @returns {boolean} true when hooks were copied into the overlay
 */
function ensureOverlayHooks(repositoryRoot, cwd) {
  try {
    if (overlayHooksSettled(repositoryRoot, cwd)) return false;
    const hooksPath = configuredHooksPath(cwd);
    const settle = (extra = {}) => atomicJson(path.join(path.dirname(cwd), HOOKS_MARKER), { hooksPath, ...extra });
    if (!hooksPath) return false;
    const source = path.join(repositoryRoot, hooksPath);
    const target = path.join(cwd, hooksPath);
    if (fs.lstatSync(target, { throwIfNoEntry: false })) { settle(); return false; }
    const copyTarget = hookCopyTarget(source, target, cwd);
    if (!copyTarget) return false;
    const fingerprint = hookSourceFingerprint(source);
    const listing = listHookFiles(source);
    if (listing.refused) {
      console.warn('session overlay hooks not copied', { reason: listing.refused, hooksPath });
      settle({ refused: { reason: listing.refused, fingerprint } });
      return false;
    }
    copyHookFiles(source, copyTarget, listing.names);
    settle();
    return true;
  } catch {
    return false;
  }
}

/** Public binding of a resumed overlay; a session_writer read also says whether the sender is not its creator. */
function resumedBinding(manifest, principalId, access) {
  ensureOverlayHooks(manifest.repositoryRoot, manifest.cwd);
  if (access !== 'session_writer') return publicBinding(manifest);
  return Object.freeze({ ...publicBinding(manifest), sharedWriter: manifest.ownerPrincipalId !== principalId });
}

/**
 * Reads one overlay instance manifest through no-follow checks: the instance
 * directory must be a real child of the trusted instances root and the
 * manifest's cwd must be that instance's own workspace directory.
 */
function readTrustedInstanceManifest(root, overlayId) {
  const instancesRoot = path.join(root, 'instances');
  const instanceRoot = path.join(instancesRoot, overlayId);
  let trustedInstancesRoot;
  let trustedInstanceRoot;
  try {
    const instancesStat = fs.lstatSync(instancesRoot);
    const instanceStat = fs.lstatSync(instanceRoot);
    if (!instancesStat.isDirectory() || instancesStat.isSymbolicLink()
        || !instanceStat.isDirectory() || instanceStat.isSymbolicLink()) {
      throw new Error('unsafe overlay instance node');
    }
    trustedInstancesRoot = fs.realpathSync(instancesRoot);
    trustedInstanceRoot = fs.realpathSync(instanceRoot);
  } catch {
    throw new Error('session overlay instance is malformed');
  }
  if (path.dirname(trustedInstanceRoot) !== trustedInstancesRoot
      || path.basename(trustedInstanceRoot) !== overlayId) {
    throw new Error('session overlay instance escaped its trusted root');
  }
  let manifest;
  try {
    manifest = readJsonNoFollow(path.join(trustedInstanceRoot, 'manifest.json'));
  } catch (error) {
    if (error?.code === 'ENOENT') throw new Error('session overlay alias is dangling');
    throw new Error('session overlay manifest is malformed');
  }
  if (!manifest) throw new Error('session overlay alias is dangling');
  let workspace;
  try {
    const workspaceStat = fs.lstatSync(manifest.cwd);
    if (!workspaceStat.isDirectory() || workspaceStat.isSymbolicLink()) {
      throw new Error('unsafe workspace node');
    }
    workspace = fs.realpathSync(manifest.cwd);
  } catch {
    throw new Error('session overlay workspace is unavailable');
  }
  const expected = path.join(trustedInstanceRoot, 'workspace');
  if (workspace !== fs.realpathSync(expected)) throw new Error('session overlay cwd mismatch');
  return manifest;
}

/**
 * Resume-time alias reader. Unlike the idempotent creation helper above, this
 * distinguishes a genuinely absent alias from corrupt or dangling state. Only
 * genuine absence may cross the one-time legacy compatibility boundary.
 */
function readStrictSessionManifest(root, sessionId, repository, ownerPrincipalId, principalCheck = 'owner') {
  const file = aliasFile(root, 'session', sessionId);
  try {
    const aliasStat = fs.lstatSync(file);
    if (!aliasStat.isFile() || aliasStat.isSymbolicLink()) {
      throw new Error('unsafe alias node');
    }
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw new Error('session overlay alias is malformed');
  }
  let alias;
  try {
    alias = readJsonNoFollow(file);
  } catch {
    throw new Error('session overlay alias is malformed');
  }
  if (!alias || alias.schema !== OVERLAY_SCHEMA || typeof alias.overlayId !== 'string'
      || !CANONICAL_OVERLAY_ID.test(alias.overlayId)) {
    throw new Error('session overlay alias is malformed');
  }
  const manifest = readTrustedInstanceManifest(root, alias.overlayId);
  if (manifest.schema !== OVERLAY_SCHEMA || manifest.overlayId !== alias.overlayId
      || manifest.sessionId !== sessionId || manifest.state !== 'active'
      || manifest.logicalProjectPath !== repository.logicalProjectPath
      || manifest.repositoryRoot !== repository.repositoryRoot) {
    throw new Error('session overlay manifest mismatch');
  }
  assertOverlayPrincipal(manifest, ownerPrincipalId, principalCheck);
  return manifest;
}

/** Boot-only structural probe used to ratchet pre-existing valid aliases in the ledger. */
export function probeSessionWorkspaceAlias({ projectPath, sessionId }) {
  const resolved = tryResolveOverlayRepository(projectPath);
  // Overlay creation requires an exact repository root. Therefore a declared
  // shared workspace (non-repository or repository subdirectory) cannot own an
  // alias at this logical path; absence is the only valid state. Canonical-path
  // enforcement keeps aliases/symlink substitutions deny-fenced.
  if (resolved.kind === 'non_repository' || resolved.kind === 'repository_subdirectory') {
    return resolved.canonicalInput ? 'absent' : 'present_invalid';
  }
  const { repository } = resolved;
  const root = stateRoot(repository);
  const file = aliasFile(root, 'session', sessionId);
  try {
    fs.lstatSync(file);
  } catch (error) {
    if (error?.code === 'ENOENT') return 'absent';
    return 'present_invalid';
  }
  try {
    return readStrictSessionManifest(root, sessionId, repository, null, 'none')
      ? 'present_valid'
      : 'present_invalid';
  } catch {
    return 'present_invalid';
  }
}

/**
 * B-1689: the active overlay of `sessionId` for project-scoped file access, or
 * null when the session never got one (non-repository project, legacy shared
 * session). The manifest is read through the same strict, no-follow checks as
 * every other overlay consumer, but WITHOUT the owner-principal match: callers
 * authorize the requester against the session first (ADR-089 project-level
 * read/write), so a teammate who may read the session sees the same files.
 * A malformed or dangling alias throws (fail closed), never falls back.
 * @param {{projectPath: string, sessionId: string}} input
 * @returns {Readonly<{cwd: string, overlayId: string}>|null}
 */
export function findSessionOverlayWorkspace({ projectPath, sessionId }) {
  const resolved = tryResolveOverlayRepository(projectPath);
  if (resolved.kind !== 'exact_repository') return null;
  const manifest = readStrictSessionManifest(
    stateRoot(resolved.repository), sessionId, resolved.repository, null, 'none',
  );
  if (!manifest) return null;
  return Object.freeze({ cwd: fs.realpathSync(manifest.cwd), overlayId: manifest.overlayId });
}

/**
 * T-2095: re-read one overlay instance for a turn checkpoint without spawning
 * git. The common git dir is derived from the server-produced binding's cwd
 * (<commonGitDir>/nassaj-session-overlays/instances/<overlayId>/workspace) and
 * then proven by the same no-follow instance checks every overlay consumer
 * uses: the manifest must be active, name this overlay and this logical
 * project, and its cwd must be the instance's own workspace. Returns null when
 * the instance is gone; a malformed instance throws (fail closed).
 * @param {{cwd: string, overlayId: string, logicalProjectPath: string}} binding
 * @returns {Readonly<{overlayId: string, cwd: string, baseOid: string, sessionId: string|null,
 *   generation: string|null, ownerPrincipalId: string|null, commonGitDir: string}>|null}
 */
export function readOverlayInstance(binding) {
  const overlayId = binding?.overlayId;
  if (typeof overlayId !== 'string' || !CANONICAL_OVERLAY_ID.test(overlayId) || typeof binding.cwd !== 'string') {
    throw new Error('invalid overlay binding');
  }
  const workspace = path.resolve(binding.cwd);
  const instanceRoot = path.dirname(workspace);
  const root = path.dirname(path.dirname(instanceRoot));
  if (path.basename(workspace) !== 'workspace' || path.basename(instanceRoot) !== overlayId
      || path.basename(path.dirname(instanceRoot)) !== 'instances'
      || path.basename(root) !== 'nassaj-session-overlays') {
    throw new Error('overlay binding is not an instance workspace');
  }
  const commonGitDir = path.dirname(root);
  if (!overlayInstancePresent(commonGitDir, overlayId)) return null;
  const manifest = readTrustedInstanceManifest(root, overlayId);
  if (manifest.schema !== OVERLAY_SCHEMA || manifest.overlayId !== overlayId || manifest.state !== 'active'
      || manifest.logicalProjectPath !== binding.logicalProjectPath) {
    throw new Error('session overlay manifest mismatch');
  }
  return Object.freeze({
    overlayId,
    cwd: fs.realpathSync(manifest.cwd),
    baseOid: manifest.baseOid,
    sessionId: manifest.sessionId ?? null,
    generation: manifest.generation ?? null,
    ownerPrincipalId: manifest.ownerPrincipalId ?? null,
    commonGitDir: fs.realpathSync(commonGitDir),
  });
}

/**
 * T-2095: true while the overlay instance manifest still exists under the
 * repository's common git dir (the checkpoint orphan sweep keys on this).
 * @param {string} commonGitDir
 * @param {string} overlayId
 */
export function overlayInstancePresent(commonGitDir, overlayId) {
  if (typeof overlayId !== 'string' || !CANONICAL_OVERLAY_ID.test(overlayId)) return false;
  try {
    return fs.lstatSync(path.join(commonGitDir, 'nassaj-session-overlays', 'instances', overlayId, 'manifest.json'))
      .isFile();
  } catch {
    return false;
  }
}

function publicBinding(manifest, isolation = 'overlay') {
  return Object.freeze({
    isolation,
    logicalProjectPath: manifest.logicalProjectPath,
    cwd: manifest.cwd,
    baseOid: manifest.baseOid,
    overlayId: manifest.overlayId,
    sessionId: manifest.sessionId ?? null,
    generation: manifest.generation ?? null,
  });
}

/**
 * Declared non-overlay binding for a project that cannot host a linked
 * worktree. A non-git folder or a repository subdirectory degrades onto its own
 * canonical directory instead of failing the launch. The `isolation` tag is
 * always explicit — never 'overlay' — so upper layers can surface the reduced
 * isolation to the user, log it, and record resume eligibility, while every
 * overlay-only API (patch capture, durable submit) keeps rejecting it
 * fail-closed. The cwd is the realpath-resolved logical path, so no symlink can
 * substitute the directory after resolution.
 * @param {'legacy_shared'} isolation
 * @param {string} logicalProjectPath canonical (realpath-resolved) directory
 * @param {string|null} sessionId
 */
function sharedWorkspaceBinding(isolation, logicalProjectPath, sessionId) {
  return Object.freeze({
    isolation,
    logicalProjectPath,
    cwd: logicalProjectPath,
    baseOid: null,
    overlayId: null,
    sessionId: sessionId ?? null,
    generation: null,
  });
}

function normalizePrincipalId(principalId) {
  if (principalId == null) return null;
  if ((typeof principalId !== 'string' && typeof principalId !== 'number')
      || !String(principalId).trim() || String(principalId).length > 128) {
    throw new Error('invalid overlay principal');
  }
  return String(principalId);
}

/**
 * Creates an immutable-HEAD linked worktree for a new launch. The linked
 * worktree lives on disk under the repository's common `.git` directory; no
 * tmpfs path and no shared working-tree file is used.
 * @param {{projectPath: string, launchKey: string, baseRef?: string, principalId?: string|number|null}} input
 */
export function createSessionWorkspace({ projectPath, launchKey, baseRef = 'HEAD', principalId = null }) {
  if (typeof launchKey !== 'string' || !launchKey.trim() || launchKey.length > 512) {
    throw new Error('a bounded launch key is required');
  }
  const repository = resolveRepository(projectPath);
  const root = stateRoot(repository);
  const ownerPrincipalId = normalizePrincipalId(principalId);
  return withStateLock(root, () => {
    const existing = readAliasedManifest(root, 'launch', launchKey);
    if (existing) {
      if (existing.logicalProjectPath !== repository.logicalProjectPath) {
        throw new Error('launch key is already bound to another project');
      }
      if (existing.ownerPrincipalId !== ownerPrincipalId) {
        throw new Error('launch key is already bound to another principal');
      }
      return publicBinding(existing);
    }

    const baseOid = gitText(repository.repositoryRoot, ['rev-parse', `${baseRef}^{commit}`]);
    const overlayId = crypto.randomUUID();
    const instanceRoot = path.join(root, 'instances', overlayId);
    const cwd = path.join(instanceRoot, 'workspace');
    fs.mkdirSync(instanceRoot, { recursive: true });
    try {
      runGit(repository.repositoryRoot, ['worktree', 'add', '--detach', cwd, baseOid]);
      ensureOverlayHooks(repository.repositoryRoot, cwd);
      const manifest = {
        schema: OVERLAY_SCHEMA,
        overlayId,
        logicalProjectPath: repository.logicalProjectPath,
        repositoryRoot: repository.repositoryRoot,
        cwd,
        baseOid,
        sessionId: null,
        generation: crypto.randomUUID(),
        ownerPrincipalId,
        state: 'active',
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
        launchAliasDigest: digest(launchKey),
      };
      atomicJson(manifestFile(root, overlayId), manifest);
      atomicJson(aliasFile(root, 'launch', launchKey), { schema: OVERLAY_SCHEMA, overlayId });
      return publicBinding(manifest);
    } catch (error) {
      runGit(repository.repositoryRoot, ['worktree', 'remove', '--force', cwd], { allowFailure: true });
      fs.rmSync(instanceRoot, { recursive: true, force: true });
      throw error;
    }
  });
}

/**
 * Bind the provider's durable id to the already-created launch overlay.
 * @param {{projectPath: string, launchKey: string, sessionId: string, principalId?: string|number|null}} input
 */
export function bindSessionWorkspace({ projectPath, launchKey, sessionId, principalId = null }) {
  if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > 512) {
    throw new Error('a bounded session id is required');
  }
  const repository = resolveRepository(projectPath);
  const root = stateRoot(repository);
  const ownerPrincipalId = normalizePrincipalId(principalId);
  return withStateLock(root, () => {
    const manifest = readAliasedManifest(root, 'launch', launchKey);
    if (!manifest || manifest.logicalProjectPath !== repository.logicalProjectPath) {
      throw new Error('launch overlay was not found');
    }
    if (manifest.ownerPrincipalId !== ownerPrincipalId) {
      throw new Error('launch overlay principal mismatch');
    }
    const existing = readAliasedManifest(root, 'session', sessionId);
    if (existing && existing.overlayId !== manifest.overlayId) {
      throw new Error('session id is already bound to another overlay');
    }
    const bound = { ...manifest, sessionId, lastUsedAt: new Date().toISOString() };
    atomicJson(manifestFile(root, manifest.overlayId), bound);
    atomicJson(aliasFile(root, 'session', sessionId), {
      schema: OVERLAY_SCHEMA,
      overlayId: manifest.overlayId,
    });
    return publicBinding(bound);
  });
}

function assertAliasAbsent(file) {
  try {
    fs.lstatSync(file);
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    throw new Error('handover target alias state is unreadable');
  }
  throw new Error('handover target is already bound to a workspace');
}

/**
 * Moves an overlay's session binding from a provider's transient launch id to
 * its durable id (declared handover). Additive first (qa M2), all under the
 * state lock:
 *   1. write the `to` alias, then the manifest keyed to `to`;
 *   2. `commitLedger()` — the caller's DB transaction (checks + rekey); it
 *      throws to refuse;
 *   3. only then remove the `from` alias.
 * A failure before step 3 restores the manifest and removes the `to` alias
 * (and rethrows). A crash that skips the restore leaves the `from` alias
 * pointing at a manifest keyed to `to`, which strict resume rejects — fail
 * closed, never two live aliases without a ledger row. A failure of step 3
 * alone is logged: the leftover `from` alias is inert for the same reason.
 * `onStep` is a fault-injection seam for tests.
 * @param {{projectPath: string, launchKey: string, fromSessionId: string, toSessionId: string,
 *   principalId?: string|number|null, commitLedger: () => void,
 *   onStep?: (step: 'workspace_written'|'ledger_committed') => void}} input
 */
export function rebindSessionWorkspace({
  projectPath, launchKey, fromSessionId, toSessionId, principalId = null, commitLedger, onStep,
}) {
  for (const id of [fromSessionId, toSessionId]) {
    if (typeof id !== 'string' || !id.trim() || id.length > 512) {
      throw new Error('a bounded session id is required');
    }
  }
  if (fromSessionId === toSessionId) throw new Error('handover requires two distinct ids');
  if (typeof commitLedger !== 'function') throw new Error('handover requires a ledger commit');
  const repository = resolveRepository(projectPath);
  const root = stateRoot(repository);
  const ownerPrincipalId = normalizePrincipalId(principalId);
  return withStateLock(root, () => {
    const launch = readAliasedManifest(root, 'launch', launchKey);
    const manifest = readStrictSessionManifest(root, fromSessionId, repository, ownerPrincipalId);
    if (!manifest || !launch || launch.overlayId !== manifest.overlayId) {
      throw new Error('handover source is not this launch overlay');
    }
    const toAlias = aliasFile(root, 'session', toSessionId);
    assertAliasAbsent(toAlias);
    const manifestPath = manifestFile(root, manifest.overlayId);
    const rebound = { ...manifest, sessionId: toSessionId, lastUsedAt: new Date().toISOString() };
    let ledgerCommitted = false;
    try {
      atomicJson(toAlias, { schema: OVERLAY_SCHEMA, overlayId: manifest.overlayId });
      atomicJson(manifestPath, rebound);
      onStep?.('workspace_written');
      commitLedger();
      ledgerCommitted = true;
      onStep?.('ledger_committed');
    } catch (error) {
      if (!ledgerCommitted) {
        try {
          atomicJson(manifestPath, manifest);
          fs.rmSync(toAlias, { force: true });
        } catch (revertError) {
          console.error('session overlay handover revert failed; resume stays fail-closed', {
            overlayId: manifest.overlayId,
            error: revertError instanceof Error ? revertError.message : String(revertError),
          });
        }
      }
      throw error;
    }
    try {
      fs.rmSync(aliasFile(root, 'session', fromSessionId), { force: true });
    } catch (error) {
      console.error('session overlay handover left an inert source alias', {
        overlayId: manifest.overlayId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return publicBinding(rebound);
  });
}

/**
 * Resolves a launch cwd. Unknown resumed sessions are deliberately quarantined
 * on the legacy shared cwd; they are never silently migrated mid-conversation.
 * `access` 'session_writer' (ADR-173) skips only the owner-principal equality on
 * a resumed overlay; a new launch always creates a sender-owned overlay.
 * @param {{projectPath: string, sessionId?: string|null, launchKey?: string|null,
 *   principalId?: string|number|null, access?: 'owner'|'session_writer'}} input
 */
export function resolveSessionWorkspace({
  projectPath, sessionId = null, launchKey = null, principalId = null, access = 'owner',
}) {
  const accessMode = normalizeOverlayAccess(access);
  const repository = resolveRepository(projectPath);
  const root = stateRoot(repository);
  const ownerPrincipalId = normalizePrincipalId(principalId);
  if (sessionId) {
    const manifest = readStrictSessionManifest(
      root, sessionId, repository, ownerPrincipalId, accessMode,
    );
    if (!manifest) {
      throw new Error('legacy session has no isolated workspace');
    }
    return resumedBinding(manifest, ownerPrincipalId, accessMode);
  }
  return createSessionWorkspace({
    projectPath: repository.logicalProjectPath,
    launchKey,
    principalId: ownerPrincipalId,
  });
}

/**
 * Launch-only resolver used at the provider boundary.
 *
 * - new launch on a repository root: creates an isolated overlay;
 * - new launch on a non-git folder or a repository subdirectory: cannot host a
 *   linked worktree, so it degrades onto the canonical project directory as a
 *   declared `legacy_shared` binding — graceful, never silent, so the launch is never
 *   blocked merely because the project is not a git repository root;
 * - resumed valid alias: returns its overlay (overlay always wins);
 * - resumed, genuinely missing alias + migration eligibility: returns the
 *   trusted legacy project directory as `legacy_shared`;
 * - every malformed/dangling/mismatched alias throws fail-closed.
 *
 * Non-overlay shapes are trusted only at their canonical physical path, closing
 * alias substitution uniformly for new launch and resume. The resume
 * eligibility bit must come from the server's migration ledger; the resolver
 * never re-derives it. A missing project directory throws ENOENT and must be
 * refused before provider launch. Client cwd is deliberately not accepted by
 * this API.
 * @param {{projectPath: string, sessionId?: string|null, launchKey?: string|null,
 *   principalId?: string|number|null, legacyEligible?: boolean,
 *   access?: 'owner'|'session_writer'}} input
 */
export function resolveSessionWorkspaceForLaunch({
  projectPath,
  sessionId = null,
  launchKey = null,
  principalId = null,
  legacyEligible = false,
  access = 'owner',
}) {
  const accessMode = normalizeOverlayAccess(access);
  const resolved = tryResolveOverlayRepository(projectPath);
  // Alias-substitution guard for every non-overlay shape (non-git folder or
  // repository subdirectory): trust it only at its canonical physical path. An
  // exact repository root is already canonicalized by the Git probe.
  if (resolved.kind !== 'exact_repository' && resolved.canonicalInput !== true) {
    throw new Error('legacy project path must be its canonical physical path');
  }
  const repository = resolved.kind === 'exact_repository' ? resolved.repository : null;
  const ownerPrincipalId = normalizePrincipalId(principalId);

  if (!sessionId) {
    if (repository) {
      return createSessionWorkspace({
        projectPath: repository.logicalProjectPath,
        launchKey,
        principalId: ownerPrincipalId,
      });
    }
    // A non-git folder or a repository subdirectory cannot own a linked
    // worktree. Degrade explicitly onto the canonical directory; the declared
    // `legacy_shared` isolation preserves the existing cross-layer contract and
    // lets the upper layer persist resume eligibility. It is deliberately not
    // 'overlay', so patch capture and
    // durable submit keep rejecting it.
    return sharedWorkspaceBinding('legacy_shared', resolved.logicalProjectPath, null);
  }

  // Resume is driven solely by the exact migration/runtime ledger binding.
  // Repository subdirectories never own overlay aliases, but a ledger-attested
  // shared session resumes on that same canonical subdirectory.
  const manifest = repository
    ? readStrictSessionManifest(
      stateRoot(repository), sessionId, repository, ownerPrincipalId, accessMode,
    )
    : null;
  if (manifest) return resumedBinding(manifest, ownerPrincipalId, accessMode);
  if (legacyEligible !== true) throw new Error('session has no isolated workspace');
  // This compatibility path is shared by definition. Canonicalization narrows
  // alias substitution, while filesystem TOCTOU remains bounded to legacy use.
  return sharedWorkspaceBinding('legacy_shared', resolved.logicalProjectPath, sessionId);
}

/**
 * Resolve an exact, generation-bound session overlay. Default 'owner' access is the
 * production-submit rule; 'session_writer' serves ADR-173 shared-writer reads only.
 */
export function requireBoundSessionWorkspace({
  projectPath, sessionId, generation, principalId, access = 'owner',
}) {
  if (typeof generation !== 'string' || !generation.trim() || generation.length > 128) {
    throw new Error('invalid overlay generation');
  }
  const binding = resolveSessionWorkspace({ projectPath, sessionId, principalId, access });
  if (binding.isolation !== 'overlay' || !binding.overlayId) {
    throw new Error('session overlay not found');
  }
  if (binding.generation !== generation) throw new Error('stale overlay generation');
  return binding;
}

/** Validates a repository-relative overlay path (no absolute, `..`, `.` or empty segment). */
export function normalizeOverlayPath(candidate) {
  if (typeof candidate !== 'string' || !candidate || path.isAbsolute(candidate)
      || candidate.includes('\0')) throw new Error('invalid overlay path');
  const ownedPath = candidate.replaceAll('\\', '/').replace(/^\.\//, '');
  const segments = ownedPath.split('/');
  if (segments.some((segment) => !segment || segment === '..' || segment === '.')) {
    throw new Error('invalid overlay path');
  }
  return { ownedPath, segments };
}

/**
 * Read immutable bytes through a held directory-descriptor chain. `/proc/self/fd`
 * gives Node an openat-like resolution anchor: replacing any pathname parent
 * after it is opened cannot redirect the final read outside that directory.
 */
export function readSessionFileBlob(binding, candidate, options = {}) {
  if (!binding || binding.isolation !== 'overlay' || typeof binding.cwd !== 'string') {
    throw new Error('an active overlay binding is required');
  }
  const { ownedPath, segments } = normalizeOverlayPath(candidate);
  const tracked = runGit(binding.cwd, ['cat-file', '-e', `${binding.baseOid}:${ownedPath}`], {
    allowFailure: true,
  }).status === 0;
  const descriptors = [];
  try {
    let parentFd = fs.openSync(
      fs.realpathSync(binding.cwd),
      fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW,
    );
    descriptors.push(parentFd);
    for (const segment of segments.slice(0, -1)) {
      parentFd = fs.openSync(
        `/proc/self/fd/${parentFd}/${segment}`,
        fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW,
      );
      descriptors.push(parentFd);
    }
    options.beforeTargetOpen?.();
    let targetFd;
    try {
      targetFd = fs.openSync(
        `/proc/self/fd/${parentFd}/${segments.at(-1)}`,
        fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
      );
    } catch (error) {
      if (error.code === 'ENOENT' && tracked) return { path: ownedPath, deleted: true };
      throw error;
    }
    descriptors.push(targetFd);
    const stat = fs.fstatSync(targetFd);
    if (!stat.isFile()) throw new Error(`overlay path is not a safe file: ${ownedPath}`);
    const body = fs.readFileSync(targetFd);
    const mode = stat.mode & 0o111 ? '100755' : '100644';
    const base = runGit(binding.cwd, ['show', `${binding.baseOid}:${ownedPath}`], {
      allowFailure: true,
      encoding: null,
    });
    if (tracked && base.status === 0 && Buffer.compare(base.stdout, body) === 0) {
      throw new Error(`overlay path has no change: ${ownedPath}`);
    }
    return { path: ownedPath, body, mode };
  } finally {
    for (const descriptor of descriptors.reverse()) fs.closeSync(descriptor);
  }
}

/** Capture several immutable tracked, added, deleted, or rename-side blobs. */
export function readSessionSubmittedBlobs(binding, ownedPaths) {
  if (!Array.isArray(ownedPaths) || ownedPaths.length === 0) {
    throw new Error('at least one overlay path is required');
  }
  const unique = [...new Set(ownedPaths)];
  if (unique.length !== ownedPaths.length) throw new Error('duplicate overlay path');
  return unique.map((ownedPath) => readSessionFileBlob(binding, ownedPath));
}

function removeOverlayRefs(repositoryRoot, overlayId) {
  const prefix = `refs/nassaj/requests/overlay-${overlayId}/`;
  const listed = gitText(repositoryRoot, ['for-each-ref', '--format=%(refname)', prefix]);
  for (const ref of listed.split('\n').filter(Boolean)) {
    runGit(repositoryRoot, ['update-ref', '-d', ref], { allowFailure: true });
  }
}

/** True when any readable process has its working directory inside `directory`. */
function directoryHasLiveProcess(directory, procRoot = '/proc') {
  let real;
  try { real = fs.realpathSync(directory); } catch { return false; }
  let entries = [];
  try { entries = fs.readdirSync(procRoot); } catch { return true; }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    let cwd;
    try { cwd = fs.readlinkSync(path.join(procRoot, entry, 'cwd')); } catch { continue; }
    if (cwd === real || cwd.startsWith(`${real}${path.sep}`)) return true;
  }
  return false;
}

/**
 * Why an unbound overlay must NOT be removed, or null when it is safe (B-914):
 * the workspace must be the manifest's own worktree, still at its base commit,
 * with no tracked or untracked change (a `node_modules` symlink is the only
 * tolerated entry), and no live process working inside it.
 */
function overlayRemovalBlocker(instanceRoot, manifest, { procRoot } = {}) {
  const expected = path.join(instanceRoot, 'workspace');
  if (manifest.cwd !== expected) return 'cwd_mismatch';
  if (!fs.existsSync(expected)) return null;
  const head = runGit(expected, ['rev-parse', '--verify', 'HEAD^{commit}'], { allowFailure: true });
  if (head.status !== 0) return 'head_unreadable';
  if (head.stdout.trim() !== manifest.baseOid) return 'head_moved';
  const status = runGit(expected, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], {
    allowFailure: true,
  });
  if (status.status !== 0) return 'status_unreadable';
  const changes = status.stdout.split('\0').filter(Boolean).filter((record) => {
    if (record !== '?? node_modules') return true;
    try { return !fs.lstatSync(path.join(expected, 'node_modules')).isSymbolicLink(); } catch { return true; }
  });
  if (changes.length) return 'dirty_tree';
  if (directoryHasLiveProcess(expected, procRoot)) return 'in_use';
  return null;
}

/**
 * Reap stale unbound overlay worktrees, aliases, request refs and manifests, and
 * report what was kept and why. Bounded and fail-closed (B-914): at most
 * `maxBatch` removals per run, each only after overlayRemovalBlocker passes, and
 * the run stops at the first removal git refuses, leaving that instance intact.
 * @returns {{reaped: string[], skipped: Array<{overlayId: string, reason: string}>,
 *   stopped: null | {overlayId: string, reason: string}}}
 */
export function reapSessionWorkspacesReport({
  projectPath, maxAgeMs = DEFAULT_REAP_AGE_MS, now = Date.now(), maxBatch = DEFAULT_REAP_BATCH, procRoot,
  lockTimeoutMs = 15_000,
}) {
  if (!Number.isFinite(maxAgeMs) || maxAgeMs < 0) throw new Error('invalid overlay reap age');
  if (!Number.isSafeInteger(maxBatch) || maxBatch < 1) throw new Error('invalid overlay reap batch');
  const repository = resolveRepository(projectPath);
  const root = stateRoot(repository);
  return withStateLock(root, () => {
    const instancesRoot = path.join(root, 'instances');
    const reaped = [];
    const skipped = [];
    let stopped = null;
    for (const entry of fs.existsSync(instancesRoot) ? fs.readdirSync(instancesRoot).sort() : []) {
      const manifest = readJson(manifestFile(root, entry));
      const lastUsed = Date.parse(manifest?.lastUsedAt ?? manifest?.createdAt ?? '');
      // A durable provider session owns its worktree until an explicit session
      // lifecycle action removes it. Age-based cleanup is only for launches
      // that never reached a provider session id.
      if (!manifest || manifest.sessionId || !Number.isFinite(lastUsed)
          || now - lastUsed < maxAgeMs) continue;
      if (manifest.overlayId !== entry) { skipped.push({ overlayId: entry, reason: 'manifest_mismatch' }); continue; }
      if (reaped.length >= maxBatch) { skipped.push({ overlayId: entry, reason: 'batch_cap' }); continue; }
      const blocker = overlayRemovalBlocker(path.join(instancesRoot, entry), manifest, { procRoot });
      if (blocker) { skipped.push({ overlayId: entry, reason: blocker }); continue; }
      if (fs.existsSync(manifest.cwd)) {
        const removed = runGit(repository.repositoryRoot, ['worktree', 'remove', '--force', manifest.cwd], {
          allowFailure: true,
        });
        if (removed.status !== 0) { stopped = { overlayId: entry, reason: 'worktree_remove_failed' }; break; }
      }
      removeOverlayRefs(repository.repositoryRoot, manifest.overlayId);
      if (manifest.sessionId) {
        fs.rmSync(aliasFile(root, 'session', manifest.sessionId), { force: true });
      }
      if (manifest.launchAliasDigest) {
        fs.rmSync(path.join(root, 'aliases', 'launch', `${manifest.launchAliasDigest}.json`), {
          force: true,
        });
      }
      fs.rmSync(path.join(instancesRoot, entry), { recursive: true, force: true });
      reaped.push(manifest.overlayId);
    }
    runGit(repository.repositoryRoot, ['worktree', 'prune'], { allowFailure: true });
    return { reaped, skipped, stopped };
  }, lockTimeoutMs);
}

/** Reap stale overlays (see reapSessionWorkspacesReport); returns the reaped ids. */
export function reapSessionWorkspaces(options) {
  return reapSessionWorkspacesReport(options).reaped;
}

/** Map a physical overlay cwd back to the project identity used by auth/history. */
export function logicalProjectPathForWorkspace(cwd) {
  if (typeof cwd !== 'string' || !cwd.trim()) return cwd;
  try {
    const workspace = fs.realpathSync(cwd.trim());
    const commonGitDir = fs.realpathSync(
      gitText(workspace, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
    );
    const trustedInstancesRoot = path.join(commonGitDir, 'nassaj-session-overlays', 'instances');
    const instanceRoot = path.dirname(workspace);
    if (path.basename(workspace) !== 'workspace'
        || path.dirname(instanceRoot) !== trustedInstancesRoot) return cwd;

    const manifest = readJson(path.join(instanceRoot, 'manifest.json'));
    if (!manifest || manifest.schema !== OVERLAY_SCHEMA
        || manifest.overlayId !== path.basename(instanceRoot)
        || fs.realpathSync(manifest.cwd) !== workspace
        || typeof manifest.logicalProjectPath !== 'string') return cwd;

    const logicalRepository = resolveRepository(manifest.logicalProjectPath);
    if (logicalRepository.commonGitDir !== commonGitDir) return cwd;
    return logicalRepository.logicalProjectPath;
  } catch {
    return cwd;
  }
}
