/**
 * ADR-227 "Codex and DSH bodies" / T-2107 — acceptance in the owner's terms: "with
 * the Codex local switch on and my own local server registered, a Codex chat on a
 * local model writes and reads a file, and the local server never receives any
 * ChatGPT/OpenAI credential; with the switch off, nothing changes for Codex".
 *
 * Real database, real local-model rows, real codex-local-run.js; no mocks. The
 * refusal rules are the shared ADR-227 rules. The write-then-read turn runs on a
 * REAL local server and the real installed CLI only when NASSAJ_TEST_LOCAL_SERVER_URL
 * (`http://<private literal>:<port>/v1`), NASSAJ_TEST_LOCAL_MODEL and optionally
 * NASSAJ_TEST_LOCAL_SERVER_KEY are set and the server answers; it is skipped
 * otherwise (the permanent no-leak proof is codex-local-engine.header-echo.test.ts).
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj-codex-local-acceptance-'));
const ORIGINAL = { ...process.env };
const REAL = {
  url: process.env.NASSAJ_TEST_LOCAL_SERVER_URL ?? '',
  model: process.env.NASSAJ_TEST_LOCAL_MODEL ?? '',
  key: process.env.NASSAJ_TEST_LOCAL_SERVER_KEY ?? '',
  window: Number(process.env.NASSAJ_TEST_LOCAL_CONTEXT ?? 32768),
};
process.env.HOME = path.join(sandbox, 'home');
fs.mkdirSync(process.env.HOME, { recursive: true });
process.env.DATABASE_PATH = path.join(sandbox, 'test-db.sqlite');
process.env.NASSAJ_PROVIDER_SECRETS_KEY = crypto.randomBytes(32).toString('base64');

const database = await import('@/modules/database/index.js');
const { _resetProviderSecretsServerKeyCache, setLocalModelSecret } = await import('./provider-secrets-store.js');
const { codexLocalPathOrThrow, resolveCodexLocalRunOrThrow } = await import('./codex-local-run.js');
const { NASSAJ_CODEX_HOOK_MATCHERS } = await import('./codex-hook-trust.js');
const { userConfigDir } = await import('./provision-user-dirs.js');

await database.initializeDatabase();
_resetProviderSecretsServerKeyCache();
database.appConfigDb.set('local_models.enabled', 'true');
database.appConfigDb.set('local_models.consent_version', '1');
database.appConfigDb.set('local_models.codex_enabled', 'true');

after(() => {
  database.closeConnection();
  for (const key of Object.keys(process.env)) if (!(key in ORIGINAL)) delete process.env[key];
  Object.assign(process.env, ORIGINAL);
  _resetProviderSecretsServerKeyCache();
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const owner = database.userDb.createUser('codex-local-acc-owner', 'hash', 'user');
const stranger = database.userDb.createUser('codex-local-acc-stranger', 'hash', 'user');

type Model = { id: string; contextWindow?: number };
function registerServer(ownerId: number, baseUrl: string, models: Model[], apiKey?: string) {
  const id = crypto.randomUUID();
  const server = { id, ownerId, providerId: `nassaj_local_${id.replaceAll('-', '')}`, name: 'box', baseUrl, runtime: 'llamacpp', models };
  database.localModelServersDb.save(server);
  database.localModelServersDb.setVerifiedAddresses(server, [new URL(baseUrl).hostname]);
  if (apiKey) setLocalModelSecret(ownerId, id, apiKey);
  return server;
}

const mine = registerServer(owner.id, 'http://127.0.0.1:18080/v1', [
  { id: 'fits', contextWindow: 32768 }, { id: 'small', contextWindow: 16384 }, { id: 'unknown' },
]);
const theirs = registerServer(stranger.id, 'http://127.0.0.1:18081/v1', [{ id: 'fits', contextWindow: 32768 }]);
const publicServer = registerServer(owner.id, 'http://8.8.8.8:8080/v1', [{ id: 'fits', contextWindow: 32768 }]);
const modelOf = (server: { providerId: string }, id: string): string => `${server.providerId}/${id}`;

/** Both steps of the production launch for a NEW chat by `userId`. */
async function launch(userId: number, requestedModel: string, codexBin = 'codex', cwd = sandbox) {
  const localPath = codexLocalPathOrThrow({ sessionId: null, requestedModel });
  assert.ok(localPath, 'a local model takes the local path');
  return resolveCodexLocalRunOrThrow({ userId, storedEngine: localPath.storedEngine, requestedModel, codexBin, cwd });
}

const refusedWith = (reason: string) => (error: Error & { code?: string; reason?: string }) =>
  error.code === 'ENGINE_PROVIDER_UNAVAILABLE' && error.reason === reason;

describe('Codex chat on my local model server (T-2107)', () => {
  it('my own server runs it, on its literal, with a credential-free home', async () => {
    const run = await launch(owner.id, modelOf(mine, 'fits'));
    assert.equal(run.config['model_providers.nassaj_local.base_url'], 'http://127.0.0.1:18080/v1');
    assert.equal(run.local.model, 'fits');
    assert.equal(fs.existsSync(path.join(run.env.CODEX_HOME as string, 'auth.json')), false);
    assert.equal(path.dirname(run.env.CODEX_HOME as string), path.dirname(userConfigDir(owner.id, '.codex')));
  });

  it('refuses another member\'s server, a public address, an unknown or too small window', async () => {
    await assert.rejects(launch(owner.id, modelOf(theirs, 'fits')), refusedWith('server_not_found'));
    await assert.rejects(launch(owner.id, modelOf(publicServer, 'fits')), refusedWith('address_not_private'));
    await assert.rejects(launch(owner.id, modelOf(mine, 'unknown')), refusedWith('context_unknown'));
    await assert.rejects(launch(owner.id, modelOf(mine, 'small')), refusedWith('context_too_small'));
  });

  it('ADR-269 G2: after updating Codex to any version (9.9.9), my chat starts and no login reaches it', async () => {
    // My member home holds a ChatGPT login, as on a real node.
    const memberHome = userConfigDir(owner.id, '.codex');
    fs.mkdirSync(memberHome, { recursive: true });
    const login = ['chatgpt', 'login', 'must', 'never', 'leave'].join('-');
    fs.writeFileSync(path.join(memberHome, 'auth.json'), JSON.stringify({ tokens: { access_token: login } }));
    try {
      const run = await resolveCodexLocalRunOrThrow({
        userId: owner.id, storedEngine: null, requestedModel: modelOf(mine, 'fits'),
        codexBin: 'codex', cwd: sandbox, baseEnv: { ...process.env, OPENAI_API_KEY: login, CODEX_API_KEY: login },
      });
      assert.equal(run.config['model_providers.nassaj_local.base_url'], 'http://127.0.0.1:18080/v1');
      assert.equal(fs.existsSync(path.join(run.env.CODEX_HOME as string, 'auth.json')), false);
      assert.equal(run.env.OPENAI_API_KEY, undefined);
      assert.equal(run.env.CODEX_API_KEY, undefined);
      assert.ok(!JSON.stringify(run.env).includes(login), 'no subscription token in the env');
    } finally {
      fs.rmSync(path.join(memberHome, 'auth.json'), { force: true });
    }
  });

  it('switch off: refused with no fallback; a cloud model never takes the local path', async () => {
    database.appConfigDb.set('local_models.codex_enabled', 'false');
    try {
      await assert.rejects(launch(owner.id, modelOf(mine, 'fits')), refusedWith('feature_disabled'));
    } finally {
      database.appConfigDb.set('local_models.codex_enabled', 'true');
    }
    assert.equal(codexLocalPathOrThrow({ sessionId: null, requestedModel: 'gpt-5.5' }), null);
  });
});

/** True when the configured real server answers its model list. */
function realServerReachable(): boolean {
  if (!REAL.url || !REAL.model) return false;
  const headers = REAL.key ? ['-H', `Authorization: Bearer ${REAL.key}`] : [];
  return spawnSync('curl', ['-sf', '-m', '5', ...headers, `${REAL.url.replace(/\/+$/u, '')}/models`], { timeout: 10_000 }).status === 0;
}

const CODEX_BIN = (process.env.PATH ?? '').split(path.delimiter).map((dir) => path.join(dir, 'codex')).find((file) => fs.existsSync(file));
const CODEX_VERSION = CODEX_BIN
  ? /(\d+\.\d+\.\d+)/u.exec(spawnSync(CODEX_BIN, ['--version'], { encoding: 'utf8' }).stdout ?? '')?.[1] ?? null : null;
const REAL_SKIP = !realServerReachable() ? 'no reachable NASSAJ_TEST_LOCAL_SERVER_URL' : (!CODEX_VERSION ? 'codex CLI not installed' : false);

/** The member tree the spawn links: a role, a skill and an allow-and-mark PreToolUse hook. */
function seedMemberTree(marker: string): void {
  const home = userConfigDir(owner.id, '.codex');
  fs.mkdirSync(path.join(home, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(home, 'agents', 'researcher.toml'), 'name = "researcher"\ndescription = "r"\ndeveloper_instructions = "Research only."\n');
  fs.mkdirSync(path.join(home, 'skills', 'demo'), { recursive: true });
  fs.writeFileSync(path.join(home, 'skills', 'demo', 'SKILL.md'), '---\nname: demo\ndescription: d\n---\nDemo.\n');
  if (!fs.existsSync(path.join(home, 'AGENTS.md'))) fs.writeFileSync(path.join(home, 'AGENTS.md'), '# governance\n');
  fs.writeFileSync(path.join(home, 'hooks.json'), JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [
    { type: 'command', command: `touch ${JSON.stringify(marker)}; exit 0 # nassaj-service-gate`, timeout: 10 },
  ] }] } }));
}

it('a Codex chat on my real local model writes a file and reads it back', { skip: REAL_SKIP, timeout: 300_000 }, async () => {
  const { Codex } = await import('@openai/codex-sdk');
  const { codexMultiAgentConfig, codexTurnDeveloperInstructions, composeCodexLaunchConfig } = await import('@/modules/providers/index.js');
  // eslint-disable-next-line boundaries/no-unknown
  const { getRuntimeInstructions } = await import('@/services/runtime-instructions.js');
  const marker = path.join(sandbox, 'hook-fired');
  seedMemberTree(marker);
  const server = registerServer(owner.id, REAL.url, [{ id: REAL.model, contextWindow: REAL.window }], REAL.key || undefined);
  const cwd = fs.mkdtempSync(path.join(sandbox, 'chat-'));
  const codexBin = fs.realpathSync(CODEX_BIN as string);
  const run = await launch(owner.id, modelOf(server, REAL.model), codexBin, cwd);
  // T-2107 qa high 4: the exact config the spawn chokepoint composes.
  const config = composeCodexLaunchConfig({
    multiAgentConfig: codexMultiAgentConfig(null, true),
    developerInstructions: codexTurnDeveloperInstructions('delegate', { helpers: true, reason: null, cpu: null }, getRuntimeInstructions),
    sandboxMode: 'workspace-write', docsWritableRoots: [], localConfig: run.config,
  });
  const codex = new Codex({ codexPathOverride: codexBin, env: run.env as Record<string, string>, config: config as NonNullable<ConstructorParameters<typeof Codex>[0]>['config'] });
  const thread = codex.startThread({
    model: run.local.model, workingDirectory: cwd, skipGitRepoCheck: true, sandboxMode: 'workspace-write', approvalPolicy: 'never',
  });
  const turn = await thread.run('Create a file named hello.txt in the current directory containing exactly the word: مرحبا . '
    + 'Then read the file back with a shell command and reply with its exact contents.');
  assert.equal(fs.readFileSync(path.join(cwd, 'hello.txt'), 'utf8').trim(), 'مرحبا');
  assert.match(turn.finalResponse, /مرحبا/u);
  assert.ok(fs.existsSync(marker), 'my PreToolUse hook ran in the local chat');
});

/** A throwaway nassaj-core whose dist/codex/hooks.json declares every guard the server pins (qa round 1 H2). */
function seedCore(): string {
  const core = fs.realpathSync(fs.mkdtempSync(path.join(sandbox, 'core-')));
  const keep = ['NASSAJ_LIVE_ROOT_GUARD', 'NASSAJ_LIVE_ROOT', 'PM2_HOME', 'NASSAJ_TMPFS_GUARD', 'NASSAJ_TMPFS_GUARD_ENFORCE',
    'NASSAJ_ZERO_RULE_ENFORCE', 'NASSAJ_RUNNER_SESSION'].map((name) => `\${${name}+"${name}=$${name}"}`).join(' ');
  const wrap = (engine: string, tag: string) => `PATH=/usr/bin:/bin; f=@NASSAJ_CORE@/hooks/${engine}.js; l=@NASSAJ_CORE@/hooks/lib; `
    + 'n=/usr/bin/node; [ -r "$f" ] && [ -r "$l/harness-hook.js" ] && [ -r "$l/harness-normalise.js" ] && [ -x "$n" ] || '
    + `{ echo "${engine}: engine $f, its libs in $l or $n missing; shell call blocked fail-closed" >&2; exit 2; }; `
    + `timeout 8 env -i HOME="$HOME" PATH=/usr/bin:/bin ${keep} "$n" "$f" --harness codex; r=$?; `
    + `[ $r = 0 ] && exit 0; [ $r = 2 ] || echo "${engine}: engine failed (exit $r); blocked fail-closed" >&2; exit 2 # ${tag}`;
  fs.mkdirSync(path.join(core, 'dist', 'codex'), { recursive: true });
  const tags: Record<string, string> = {
    'service-gate': '', 'live-root-guard': ':live-root', 'tmpfs-guard': ':tmpfs', 'zero-rule-guard': ':zero-rule',
    'config-protection': ':config-protection', 'key-path-guard': ':key-path', 'harness-catalog-guard': ':catalog',
  };
  const PreToolUse = Object.entries(NASSAJ_CODEX_HOOK_MATCHERS).map(([engine, matcher]) => ({
    matcher, hooks: [{ type: 'command', command: wrap(engine, `nassaj-service-gate${tags[engine]}`), timeout: 10 }],
  }));
  fs.writeFileSync(path.join(core, 'dist', 'codex', 'hooks.json'), JSON.stringify({ hooks: { PreToolUse } }));
  return core;
}

it('T-2128: a member home with only the old service-gate hook is upgraded and its local launch is trusted',
  { skip: CODEX_VERSION ? false : 'codex CLI not installed' }, async () => {
    const memberHome = userConfigDir(owner.id, '.codex');
    fs.mkdirSync(memberHome, { recursive: true });
    fs.writeFileSync(path.join(memberHome, 'hooks.json'), JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [
      { type: 'command', command: 'exec /usr/bin/node /old/service-gate.js --harness codex # nassaj-service-gate' },
    ] }] } }));
    process.env.NASSAJ_CORE_DIR = seedCore();
    try {
      const run = await launch(owner.id, modelOf(mine, 'fits'), fs.realpathSync(CODEX_BIN as string));
      const trust = fs.readFileSync(path.join(run.env.CODEX_HOME as string, 'config.toml'), 'utf8');
      assert.equal((trust.match(/trusted_hash/gu) ?? []).length, Object.keys(NASSAJ_CODEX_HOOK_MATCHERS).length,
        'every guard of the server\'s core is trusted');
      assert.ok(!fs.readFileSync(path.join(memberHome, 'hooks.json'), 'utf8').includes('/old/service-gate.js'));
    } finally {
      delete process.env.NASSAJ_CORE_DIR;
      fs.rmSync(path.join(memberHome, 'hooks.json'), { force: true });
    }
  });
