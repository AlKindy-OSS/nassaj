/**
 * T-2179 stage B: the real upstream for the design-skill review. Fetches only from
 * GitHub (api.github.com, github.com; release and raw downloads redirect to GitHub's
 * own *.githubusercontent.com) and the npm registry, into one work dir under /var/tmp
 * that the caller removes. Archives are unpacked with the system unzip/tar into their
 * own empty dirs; nothing from them runs here (engines run later, checksum-gated).
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const REPO = 'pbakaus/impeccable';
const ALLOWED_HOSTS = new Set(['api.github.com', 'github.com', 'registry.npmjs.org']);
const SKILL_SUBDIR = '.claude/skills/impeccable';
const MAX_BYTES = 128 * 1024 * 1024;

/** Throws `host not allowed` unless `url` is https on an allowed host. */
export function assertAllowedUrl(url, { redirected = false } = {}) {
  const { protocol, hostname } = new URL(url);
  const ok = protocol === 'https:'
    && (ALLOWED_HOSTS.has(hostname) || (redirected && hostname.endsWith('.githubusercontent.com')));
  if (!ok) throw new Error(`host not allowed: ${hostname}`);
}

/** GET `url` (host-checked before and after redirects) as a Buffer. */
async function get(url) {
  assertAllowedUrl(url);
  const response = await fetch(url, { headers: { 'user-agent': 'nassaj-design-skill-review' } });
  assertAllowedUrl(response.url, { redirected: true });
  if (!response.ok) throw new Error(`fetch failed: ${response.status} ${url}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > MAX_BYTES) throw new Error(`download too large: ${url}`);
  return bytes;
}

/** A fresh empty directory under `work`. */
function freshDir(work, name) {
  const dir = path.join(work, name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** Unpack a release's universal.zip: the vendored skill folder and every hooks file. */
async function skillTree(work, tag) {
  const zip = path.join(work, `${tag}.zip`);
  const bytes = await get(`https://github.com/${REPO}/releases/download/${tag}/universal.zip`);
  fs.writeFileSync(zip, bytes);
  const dir = freshDir(work, `${tag}-unzipped`);
  execFileSync('unzip', ['-qq', zip, `${SKILL_SUBDIR}/*`, '*/hooks/*', '-d', dir], { stdio: 'ignore' });
  const hookTexts = [];
  const walk = rel => {
    for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const child = path.join(rel, entry.name);
      if (entry.isDirectory()) walk(child);
      else if (/(^|\/)hooks\//.test(child)) hookTexts.push(fs.readFileSync(path.join(dir, child), 'latin1'));
    }
  };
  walk('');
  return { dir: path.join(dir, SKILL_SUBDIR), hookTexts, zipSha256: createHash('sha256').update(bytes).digest('hex') };
}

/** One engine package: registry manifest, tarball verified by its sha512 integrity, unpacked (bin + LICENSE). */
async function engine(work, arch, version) {
  const name = `@impeccable/cli-linux-${arch}`;
  const manifest = JSON.parse((await get(`https://registry.npmjs.org/${name.replace('/', '%2f')}/${version}`)).toString());
  const tarball = await get(manifest.dist.tarball);
  const integrity = `sha512-${createHash('sha512').update(tarball).digest('base64')}`;
  if (integrity !== manifest.dist.integrity) throw new Error(`integrity mismatch: ${name}@${version}`);
  const dir = freshDir(work, `${arch}-${version}`);
  const file = path.join(work, `${arch}-${version}.tgz`);
  fs.writeFileSync(file, tarball);
  execFileSync('tar', ['-xzf', file, '-C', dir, '--no-same-owner'], { stdio: 'ignore' });
  const license = path.join(dir, 'package', 'LICENSE');
  const licenseText = fs.existsSync(license) && fs.lstatSync(license).isFile() ? fs.readFileSync(license, 'utf8') : null;
  return { manifest, binary: path.join(dir, 'package', 'bin', 'impeccable'), licenseText };
}

/**
 * The network-backed source runReview expects, caching per tag/arch/version.
 * @param {string} work an empty work dir the caller owns and removes
 */
export function createUpstreamSource(work) {
  const cache = new Map();
  const once = (key, load) => {
    if (!cache.has(key)) cache.set(key, load());
    return cache.get(key);
  };
  return {
    releases: () => once('releases', async () => JSON.parse(
      (await get(`https://api.github.com/repos/${REPO}/releases?per_page=100`)).toString())),
    skillTree: tag => once(`tree:${tag}`, () => skillTree(work, tag)),
    license: tag => once(`license:${tag}`, async () => (await get(`https://github.com/${REPO}/raw/${tag}/LICENSE`)).toString()),
    engine: (arch, version) => once(`engine:${arch}:${version}`, () => engine(work, arch, version)),
    notice: tag => once(`notice:${tag}`, async () => (await get(`https://github.com/${REPO}/raw/${tag}/NOTICE.md`)).toString()),
    tagCommit: tag => once(`commit:${tag}`, async () => JSON.parse(
      (await get(`https://api.github.com/repos/${REPO}/commits/${tag}`)).toString()).sha),
  };
}
