/**
 * B-1825: live-credential detection and the admin-only gate for project secret
 * files.
 *   - `containsLiveCredential` recognises GitHub, Anthropic/OpenAI, Slack and
 *     AWS access keys and PEM private keys, and ignores placeholders.
 *   - `isDotenvLikeFileName` matches every dotenv spelling, templates included,
 *     backup variants (`app.env.bak`, `env.local`) and normalized names.
 *   - `openReadableProjectFile` serves a project secret file only to a secret
 *     reader (platform owner/admin) that confirmed; anyone else gets
 *     SECRET_ADMIN_ONLY. ANY file carrying a live credential, and any file with
 *     more than one hard link, is a project secret.
 *
 * Token-shaped values are assembled at run time so the repository holds no
 * credential-looking literal. Fixtures live under /var/tmp with a throwaway $HOME.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { after, before } from 'node:test';

import {
  containsLiveCredential,
  isDotenvLikeFileName,
  isSecretFileName,
  normalizeSecretFileName,
  resetSecretPathGuardCache,
} from '@/shared/secret-path-guard.js';

import { MAX_INSPECTED_FILE_BYTES, isProjectSecretFileAt, openReadableProjectFile } from '../utils/path-guard.js';

/** Joins parts at run time (see the header). */
const token = (...parts: string[]): string => parts.join('');

const BODY36 = 'A1b2C3d4E5f6G7h8' + 'I9j0K1l2M3n4O5p6' + 'Q7r8';
const LIVE = {
  githubClassic: token('gh', 'p_', BODY36),
  githubOauth: token('gh', 'o_', BODY36),
  githubServer: token('gh', 's_', BODY36),
  githubFineGrained: token('github', '_pat_', '11ABCDEFG0', 'a1B2c3D4e5F6g7H8' + 'i9J0k1L2m3N4o5P6' + 'q7R8s9T0u1V2w3X4' + 'y5Z6a7B8c9D0e1F2'),
  anthropic: token('sk', '-ant-api03-', 'Zx9Yw8Vu7Ts6Rq5P' + 'o4Nm3Lk2Ji1Hg0Fe', '-AbCdEfGh12'),
  openai: token('sk', '-proj-', 'Qw3Er4Ty5Ui6Op7A' + 's8Df9Gh0Jk1Lz2Xc' + '3'),
  slack: token('xo', 'xb-', '1234567890-0987654321-', 'AbCdEfGhIjKlMnOpQrStUvWx'),
  aws: token('AK', 'IA', 'Q3EGX7ZK2M9WB4TR'),
  pem: token('-----BEGIN RSA ', 'PRIVATE KEY-----\n',
    'MIIEowIBAAKCAQEA' + '0Z3VS5JJcds3xfn/' + 'ygWyF8PbnGy0AHB7' + 'MaNe1Kz3X8sTq9vP\n', '-----END RSA PRIVATE KEY-----\n'),
  stripeSecret: token('sk', '_live_', '51Hx8Yz2Kq7Lm3Np9Rs4Tv6Wx'),
  stripeRestricted: token('rk', '_live_', '51Hx8Yz2Kq7Lm3Np9Rs4Tv6Wx'),
  google: token('AI', 'za', 'SyB3x9K2m7Qp4Rt8' + 'Vw1Yz6Ab5Cd0Ef3G' + 'h7J'),
  jwt: token('eyJ', 'hbGciOiJIUzI1NiJ9', '.', 'eyJzdWIiOiIxMjM0' + 'NTY3ODkwIn0', '.', 'dBjftJeZ4CVPmB92' + 'K27uhbUJU1p1r_wW' + '1gFWFOEjXk'),
  npm: token('np', 'm_', 'Q7w3E9r2T5y8U1i4' + 'O6p0A2s7D9f3G5h8' + 'J1k4'),
  gitlab: token('gl', 'pat-', 'Zx9Yw8Vu7Ts6Rq5Po4Nm'),
  huggingFace: token('h', 'f_', 'Qw3Er4Ty5Ui6Op7A' + 's8Df9Gh0Jk1Lz2Xc' + '3'),
  slackWebhook: token('https://hooks.', 'slack.com/services/', 'T01ABCDEF/B02GHIJKL/', 'a1B2c3D4e5F6g7H8i9J0k1L2'),
  urlPassword: token('postgres://app:', 'Gx7#kP2v!Lq9', '@db.internal:5432/app'),
  assignment: token('DB_PASS', 'WORD=', 'h7Gk2Lm9Pq4Rs8Tv1Wx5Yz3Ab'),
};

let sandbox = '';
let project = '';
const saved: Record<string, string | undefined> = {};

/** Writes `content` at `relative` below the project, creating parents. */
function put(relative: string, content: string): string {
  const target = path.join(project, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  return target;
}

before(() => {
  sandbox = fs.realpathSync(fs.mkdtempSync(path.join('/var/tmp', 'live-credentials-')));
  project = path.join(sandbox, 'home', 'work', 'app');
  put('.env.bak-20260905-boot-b', `GITHUB_OAUTH_TOKEN=${LIVE.githubOauth}\n`);
  put('a/b/c/.Env.Production', 'NODE_ENV=production\n');
  put('.env.example', 'GITHUB_TOKEN=ghp_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\nOPENAI_API_KEY=sk-your-api-key-here\n');
  put('leaky/.env.sample', `AWS_ACCESS_KEY_ID=${LIVE.aws}\n`);
  put('keys/deploy.pem', LIVE.pem);
  put('docs/README.md', `Token format: ${LIVE.githubClassic.slice(0, 8)}...\n`);
  put('src/app.ts', `const key = '${LIVE.githubClassic}';\n`);
  put('src/plain.ts', 'export const answer = 42;\n');
  put('config/settings.json', `{"token": "${LIVE.gitlab}"}\n`);
  put('.env ', 'NODE_ENV=production\n');
  put('notes/linked-original.txt', 'plain words\n');
  fs.linkSync(path.join(project, 'notes/linked-original.txt'), path.join(project, 'notes/linked-alias.txt'));
  put('big/.env.example', 'A'.repeat(MAX_INSPECTED_FILE_BYTES + 1));
  fs.symlinkSync(path.join(project, '.env.bak-20260905-boot-b'), path.join(project, 'innocent.txt'));
  for (const key of ['HOME', 'DATABASE_PATH', 'NASSAJ_SERVICE_SECRET_ROOTS']) saved[key] = process.env[key];
  process.env.HOME = path.join(sandbox, 'home');
  delete process.env.DATABASE_PATH;
  delete process.env.NASSAJ_SERVICE_SECRET_ROOTS;
  resetSecretPathGuardCache();
});

after(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetSecretPathGuardCache();
  if (sandbox) fs.rmSync(sandbox, { recursive: true, force: true });
});

test('containsLiveCredential recognises every supported credential family', () => {
  for (const [name, value] of Object.entries(LIVE)) {
    assert.equal(containsLiveCredential(`KEY=${value}\n`), true, name);
    assert.equal(containsLiveCredential(Buffer.from(`export X="${value}"`)), true, `${name} as bytes`);
  }
});

test('containsLiveCredential ignores placeholders, truncations and embedded look-alikes', () => {
  for (const text of [
    '', 'GITHUB_TOKEN=', 'GITHUB_TOKEN=ghp_your_token_here', 'GITHUB_TOKEN=<your github token>',
    'GITHUB_TOKEN=ghp_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', 'GITHUB_TOKEN=ghp_XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
    'OPENAI_API_KEY=sk-your-api-key-here', 'OPENAI_API_KEY=sk-...', 'ANTHROPIC_API_KEY=sk-ant-REPLACE_ME',
    `AWS_ACCESS_KEY_ID=${token('AK', 'IA', 'IOSFODNN7EXAMPLE')}`, 'SLACK=xoxb-your-bot-token',
    `T=${token('gh', 'p_', 'A1b2C3d4')}`, 'mask-sk-1234567890abcdef', `PREFIX${token('AK', 'IA', 'Q3EGX7ZK2M9WB4TR')}`,
    '-----BEGIN PUBLIC KEY-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA\n-----END PUBLIC KEY-----',
    token('-----BEGIN ', 'PRIVATE KEY-----\n...\n-----END ', 'PRIVATE KEY-----'),
  ]) {
    assert.equal(containsLiveCredential(text), false, text);
  }
  assert.equal(containsLiveCredential(undefined as unknown as string), false);
});

test('B-1825 IMP-1: token boundaries keep CSS classes, URL paths and env references out', () => {
  for (const text of [
    '.sk-Abc123Def456G' + 'hi789Jkl012 { color: red }', 'https://example.test/sk-12345678' + '90abcdef1234-pag' + 'e',
    'path/hf_Qw3Er4Ty' + '5Ui6Op7As8Df9Gh0' + 'Jk1Lz2Xc3', 'DATABASE_URL=postgres://app:${DB_PASSWORD}@db:5432/app',
    'postgres://user:password@localhost/db', 'API_KEY=process.env.API_KEY', 'TOKEN_TTL=360000000000000000000',
    'SECRET_KEY=aaaaaaaaaaaaaaaaaaaaaaaa1',
  ]) {
    assert.equal(containsLiveCredential(text), false, text);
  }
});

test('B-1825 HIGH-1: real configuration lines from this repository are not secrets', () => {
  const realLines: Array<[string, string]> = [
    ['server/mcp-servers/canva.ts', "const CLIENT_SECRET = process.env.NASSAJ_OAUTH_CANVA_CLIENT_SECRET ?? '';"],
    ['server/mcp-servers/canva.ts', "const V2_SECRET_REF = process.env.NASSAJ_OAUTH_V2_SECRET_REF ?? '';"],
    ['src/components/auth/accountIdentityBarrier.ts', "const STORAGE_KEY = 'nassaj_identity_barrier_v1';"],
    ['src/components/chat/utils/messageOutbox.ts', "const AUTOMATIC_RECOVERY_KEY = 'nassaj_ob2_automatic_recovery';"],
    ['server/modules/providers/list/codex/codex-multi-agent.ts',
      "export const CODEX_V2_THREADS_KEY = 'features.multi_agent_v2.max_concurrent_threads_per_session';"],
    ['server/modules/connectors/connector-auth-vault.crypto.ts',
      "const KEYRING_FORMAT = 'nassaj-connector-auth-keyring-v1';"],
  ];
  for (const [file, line] of realLines) {
    assert.equal(containsLiveCredential(line, { fileName: file }), false, `${file}: ${line}`);
    // The value filters alone also clear them (callers that know no file name).
    assert.equal(containsLiveCredential(line), false, `unnamed: ${line}`);
  }
  for (const value of ['import.meta.env.VITE_PUBLIC_TOKEN_VALUE', 'os.environ.DATABASE_PASSWORD_VALUE']) {
    assert.equal(containsLiveCredential(`API_TOKEN=${value}`), false, value);
  }
});

test('B-1825 HIGH-1: the assignment rule is for config files; vendor prefixes apply everywhere', () => {
  const assigned = `SESSION_SECRET=${LIVE.assignment.split('=')[1]}`;
  assert.equal(containsLiveCredential(assigned, { fileName: 'deploy/app.conf' }), true, 'config file');
  assert.equal(containsLiveCredential(assigned, { fileName: '.env.production' }), true, 'dotenv file');
  assert.equal(containsLiveCredential(assigned), true, 'unnamed text');
  assert.equal(containsLiveCredential(`const ${assigned};`, { fileName: 'src/config.ts' }), false, 'source code');
  assert.equal(containsLiveCredential(`const t = '${LIVE.githubOauth}';`, { fileName: 'src/config.ts' }), true,
    'a vendor-prefixed token in source code still counts');
});

test('B-1825: a pathological file is scanned in bounded time', () => {
  const started = Date.now();
  for (const filler of ['A', 'a', 'eyJ', 'K']) containsLiveCredential(filler.repeat(1_000_000));
  assert.ok(Date.now() - started < 5_000, `took ${Date.now() - started} ms`);
});

test('isDotenvLikeFileName covers every dotenv spelling, templates included', () => {
  for (const name of ['.env', '.ENV', '.env.example', '.env.bak-20260905-boot-b', '.Env.Production', '.envrc',
    'app.env', '.env~', 'app.env.bak', 'prod.env.old', 'env.local', 'env.bak-1', 'ENV.Production', 'site.env~',
    'x.env-backup', 'app.env.20260905']) {
    assert.equal(isDotenvLikeFileName(name), true, name);
  }
  for (const name of ['env', '.environment', 'environment.ts', 'README.md', '', 'env.ts', 'env.test.ts',
    'env.local.ts', 'vite-env.d.ts', 'app.env.d.ts', 'envoy.yaml']) {
    assert.equal(isDotenvLikeFileName(name), false, name);
  }
});

test('B-1825 CRIT-2: names are normalized before classification', () => {
  for (const name of ['.env ', '.env.', '.env. . ', '.env\u00a0', '.env\u3000', '.env\u200b', '\u200b.env',
    ' .env', '.ｅｎｖ', '.env.local\t']) {
    assert.equal(isSecretFileName(name), true, JSON.stringify(name));
  }
  assert.equal(normalizeSecretFileName('.env.example. '), '.env.example');
  assert.equal(isSecretFileName('.env.example '), false, 'a template stays a template');
});

/** Opens `relative` with `options`, closing any handle; returns the verdict. */
async function open(relative: string, options: { confirmSecret?: boolean; secretReader?: boolean }) {
  const guard = await openReadableProjectFile(project, relative, options);
  if (guard.valid) await guard.handle.close();
  return guard;
}

test('role gate: a member is refused every project secret file, confirmed or not', async () => {
  for (const relative of ['.env.bak-20260905-boot-b', 'a/b/c/.Env.Production', 'leaky/.env.sample',
    'keys/deploy.pem', 'innocent.txt', 'src/app.ts', 'config/settings.json', '.env ', 'notes/linked-alias.txt']) {
    for (const confirmSecret of [false, true]) {
      for (const options of [{ confirmSecret }, { confirmSecret, secretReader: false }]) {
        const guard = await open(relative, options);
        assert.equal(guard.valid, false, `${relative} ${JSON.stringify(options)}`);
        assert.equal(guard.valid === false && guard.code, 'SECRET_ADMIN_ONLY', relative);
      }
    }
  }
});

test('role gate: a secret reader confirms first, then is served and told it is secret', async () => {
  for (const relative of ['.env.bak-20260905-boot-b', 'leaky/.env.sample', 'keys/deploy.pem', 'innocent.txt']) {
    const asked = await open(relative, { secretReader: true });
    assert.equal(asked.valid === false && asked.code, 'SECRET_CONFIRMATION_REQUIRED', relative);
    const served = await open(relative, { secretReader: true, confirmSecret: true });
    assert.equal(served.valid, true, relative);
    assert.equal(served.valid && served.secretFile, true, relative);
  }
});

test('a dotenv-like file too large to inspect is refused with its own code', async () => {
  for (const options of [{}, { secretReader: true, confirmSecret: true }]) {
    const guard = await open('big/.env.example', options);
    assert.equal(guard.valid === false && guard.code, 'SECRET_TOO_LARGE');
  }
});

test('isProjectSecretFileAt judges name and content for mutate routes', async () => {
  for (const relative of ['.env.bak-20260905-boot-b', 'src/app.ts', 'config/settings.json', 'keys/deploy.pem',
    '.env ', 'notes/linked-alias.txt', 'big/.env.example', 'missing/.env']) {
    assert.equal(await isProjectSecretFileAt(path.join(project, relative)), true, relative);
  }
  for (const relative of ['.env.example', 'docs/README.md', 'src/plain.ts', 'src', 'missing/notes.txt']) {
    assert.equal(await isProjectSecretFileAt(path.join(project, relative)), false, relative);
  }
});

test('placeholder templates and ordinary files stay readable by members', async () => {
  for (const relative of ['.env.example', 'docs/README.md', 'src/plain.ts']) {
    const guard = await open(relative, {});
    assert.equal(guard.valid, true, relative);
    assert.equal(guard.valid && guard.secretFile, false, relative);
  }
});
