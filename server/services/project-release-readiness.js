import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { userInfo } from 'node:os';
import path from 'node:path';

import { GIT_READ_ONLY_ARGS } from '../../shared/git-safety.js';

const SHA = /^[a-f0-9]{40}$/;
const VERSION = /^\d{1,10}(?:\.\d{1,10}){3}$/;
const MAX_BYTES = 4096;

function validProof(p, now) {
  return p?.schema === 'nassaj-project-readiness/v1' && p.product === 'nassaj-dev'
    && [p.sha, p.treeOid, p.previousTagSha].every(id => typeof id === 'string' && SHA.test(id))
    && typeof p.version === 'string' && VERSION.test(p.version)
    && typeof p.previousTag === 'string' && p.previousTag.startsWith('v') && VERSION.test(p.previousTag.slice(1))
    && Number.isSafeInteger(p.checkedAt) && Number.isSafeInteger(p.expiresAt)
    && p.checkedAt <= now && now < p.expiresAt && p.expiresAt - p.checkedAt <= 900_000;
}

async function readPrivateProof(parent) {
  const dir = await lstat(parent);
  if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o077)) return null;
  const file = await open(path.join(parent, 'project-readiness.json'),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.uid !== dir.uid || (stat.mode & 0o777) !== 0o600
      || stat.nlink !== 1 || stat.size > MAX_BYTES) return null;
    const bytes = Buffer.alloc(MAX_BYTES + 1);
    const { bytesRead } = await file.read(bytes);
    if (bytesRead !== stat.size) return null;
    return JSON.parse(bytes.toString('utf8', 0, bytesRead));
  } finally {
    await file.close();
  }
}

// The route supplies its hardened Git runner. Never inherit Git settings or
// locate the executable from a caller-controlled path.
function reader(root, run) {
  const deadline = Date.now() + 2000;
  const env = {
    PATH: '/usr/bin:/bin', HOME: '/nonexistent', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0',
    GIT_DIR: path.join(root, '.git'), GIT_WORK_TREE: root,
  };
  return async (...args) => {
    const timeout = deadline - Date.now();
    if (timeout <= 0) throw new Error('Readiness check timed out');
    const { stdout } = await run('git', [...GIT_READ_ONLY_ARGS, ...args],
      { cwd: root, env, timeout, maxOutputBytes: 16384 });
    if (Buffer.byteLength(stdout) >= 16384) throw new Error('Readiness output too large');
    return stdout.trim();
  };
}

async function matchesMain(git, proof) {
  const refs = () => git('rev-parse', 'HEAD', 'refs/heads/main', 'HEAD^{tree}',
    'refs/tags/' + proof.previousTag + '^{commit}');
  const expected = [proof.sha, proof.sha, proof.treeOid, proof.previousTagSha].join('\n');
  if (await refs() !== expected) return false;
  const manifest = JSON.parse(await git('cat-file', 'blob', proof.sha + ':package.json'));
  if (manifest.version !== proof.version) return false;
  const config = await git('config', '--name-only', '--list');
  if (/^(filter\.|submodule\.|core\.sparsecheckout)/im.test(config)) return false;
  if (await git('status', '--porcelain=v1', '--untracked-files=no', '--ignore-submodules=all')) return false;
  const tags = (await git('tag', '--list', 'v*.*.*.*', '--sort=-v:refname')).split('\n');
  return tags[0] === proof.previousTag && !tags.includes('v' + proof.version)
    && await git('symbolic-ref', 'HEAD') === 'refs/heads/main' && await refs() === expected;
}

/** Optional owner-only metadata for an already authorized remote-status request (ADR-270). */
export async function projectReleaseReadiness({ role, projectPath, run, home }) {
  if (role !== 'owner') return {};
  try {
    const base = home ?? userInfo().homedir;
    const root = path.join(base, 'Project', 'nassaj-dev');
    if (projectPath !== root || await realpath(root) !== root) return {};
    const gitDir = await lstat(path.join(root, '.git'));
    if (!gitDir.isDirectory() || gitDir.uid !== process.getuid() || (gitDir.mode & 0o022)) return {};
    const proof = await readPrivateProof(path.join(base, '.nassaj-release-work'));
    if (!validProof(proof, Date.now()) || !await matchesMain(reader(root, run), proof)) return {};
    return validProof(proof, Date.now()) ? { releaseReadyVersion: proof.version } : {};
  } catch {
    // Unavailable, invalid or expired evidence must not break normal Git status.
    return {};
  }
}
