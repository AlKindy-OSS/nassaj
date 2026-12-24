/**
 * ADR-273 P2: what an extra key does once it is stored: which run it reaches, where, and nothing
 * else. Keys are created over the real API; the real gate, env builders, Codex homes and ledger
 * answer. Sandboxed HOME, throwaway DB, no child process. Runner: node:test (TMPDIR=/var/tmp).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { createCredentialsApi } from '@/routes/__tests__/credentials-api.harness.js';

const api = await createCredentialsApi('delivery');
const { call, member, flag, addKey, runEnv, userConfigDir, sandbox } = api;
process.env.NASSAJ_UNIFIED_VENDOR_KEYS = '1';

const { resolveCredentialChoice } = await import('@/services/isolation/credential-choice.js');
const { admitCredentialTurn, assertCredentialLinked } = await import('@/services/isolation/credential-gate.js');
const { codexCredentialHome, listExtraCredentialKeys } = await import('@/services/isolation/credential-extras.js');
const { assertDerivedDelivery, claudeCredentialDirName } = await import('@/services/isolation/claude-credential-env.js');
const { assertNoClaudeGrantForBackgroundTask, claudeCredentialEnv, resolveClaudeModelRunEnvWithGrant } = await import('@/services/isolation/claude-grant-spawn.js');
const { applyClaudeEngineProviderEnv } = await import('@/services/isolation/apply-claude-engine-provider-env.js');
const { resolveProviderEnv } = await import('@/services/isolation/resolve-provider-env.js');
const { registerWarmCredentialProcess } = await import('@/services/isolation/warm-credential-processes.js');
const { readVendorLedgerState } = await import('@/services/isolation/provider-secrets-store.js');
const { assertLinkModeRunAllowed } = await import('@/services/isolation/link-mode-run-gate.js');
const codexHomes = await import('@/modules/providers/list/codex/codex-home.js');
const { ensureCodexGovernance } = await import('@/modules/providers/list/codex/codex-governance.js');
const { providerSecretsService } = await import('@/modules/providers/services/provider-secrets.service.js');
const { claudeCatalogProbeEnv } = await import('@/modules/providers/list/claude/claude-catalog.client.js');

const owner = member('owner');
const grantee = member('grantee');

/** A member with their own Claude subscription login, account identity included. */
function linkClaude(id: number): void {
  const dir = userConfigDir(id, '.claude');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify(
    { claudeAiOauth: { accessToken: `at-${id}`, refreshToken: `rt-${id}`, expiresAt: Date.now() + 3_600_000 } }));
  fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: `m${id}@example.test` }, numStartups: 3 }));
}

const share = (id: string) => call(owner, 'PUT', `/${id}/grantees`, { userIds: [grantee] });
const choose = async (user: number, unit: string, id: string) => {
  const answer = await call(user, 'PUT', `/api/credential-defaults/${unit}`, { credentialId: id });
  assert.equal(answer.status, 200, answer.text);
};
const ledger = () => {
  const read = readVendorLedgerState(owner, 'openai');
  return read.state === 'ok' ? read.ledger.entries : [];
};
const mode = (file: string) => (fs.statSync(file).mode & 0o777).toString(8);

before(() => { flag(true); linkClaude(owner); linkClaude(grantee); });
after(async () => {
  flag(false);
  delete process.env.NASSAJ_UNIFIED_VENDOR_KEYS;
  await api.close();
});

describe('Claude on an extra Anthropic key (§3.4)', () => {
  let id = '';
  const project = path.join(sandbox, 'project');
  before(async () => {
    fs.mkdirSync(path.join(project, '.git'), { recursive: true });
    fs.mkdirSync(path.join(project, '.claude'), { recursive: true });
    id = await addKey(owner, 'vendor:anthropic', 'Team key', 'sk-ant-api03-team');
    await share(id);
    await choose(grantee, 'claude', id);
  });

  it('the key enters only the grantee\'s derived dir, with no account identity in it', async () => {
    const env = await resolveClaudeModelRunEnvWithGrant(grantee, { PATH: process.env.PATH });
    const derived = path.join(userConfigDir(grantee), claudeCredentialDirName(id));
    assert.deepEqual([env.CLAUDE_CONFIG_DIR, env.ANTHROPIC_API_KEY], [derived, 'sk-ant-api03-team']);
    const config = JSON.parse(fs.readFileSync(path.join(derived, '.claude.json'), 'utf8'));
    assert.deepEqual([config.oauthAccount, config.numStartups], [undefined, 3]);
    assert.equal(fs.existsSync(path.join(derived, '.credentials.json')), false, 'never beside a subscription login');
    const own = JSON.parse(fs.readFileSync(path.join(userConfigDir(grantee, '.claude'), '.claude.json'), 'utf8'));
    assert.ok(own.oauthAccount, 'the real config dir is untouched');
  });

  it('the catalog probe uses the same derived dir', async () => {
    const env = await claudeCatalogProbeEnv(grantee, project);
    assert.equal(path.basename(String(env.CLAUDE_CONFIG_DIR)), claudeCredentialDirName(id));
  });

  it('the picker\'s probe of another credential runs on that one, never on the choice in force (§4)', async () => {
    const own = resolveCredentialChoice({ user: grantee, unit: 'claude', requestedCredentialId: `p${grantee}-claude` });
    const env = await claudeCatalogProbeEnv(grantee, project, own);
    assert.deepEqual([env.CLAUDE_CONFIG_DIR, env.ANTHROPIC_API_KEY], [userConfigDir(grantee, '.claude'), undefined]);
  });

  it('a project settings key that would override it refuses the run and names the file', async () => {
    const file = path.join(project, '.claude', 'settings.local.json');
    fs.writeFileSync(file, JSON.stringify({ env: { ANTHROPIC_API_KEY: 'sk-ant-api03-other' } }));
    const credential = assertCredentialLinked({ actor: grantee, provider: 'claude', mode: 'chat' });
    const env = resolveProviderEnv(grantee, 'claude', {}, 'chat', { credential });
    await assert.rejects(claudeCredentialEnv(env, credential, { readmit: () => credential, actor: grantee, cwd: project }), (error: any) => {
      assert.equal(error.code, 'CREDENTIAL_PROJECT_KEY_CONFLICT');
      assert.deepEqual(error.details.files, [file]);
      assert.equal(JSON.stringify([error.message, error.details]).includes('sk-ant-api03-other'), false);
      return true;
    });
    assert.equal(env.ANTHROPIC_API_KEY, undefined, 'nothing was injected');
    fs.rmSync(file);
  });

  it('each assertion of the invariant refuses on its own', async () => {
    const handle = resolveCredentialChoice({ user: grantee, unit: 'claude' })!;
    const env = await resolveClaudeModelRunEnvWithGrant(grantee, { PATH: process.env.PATH });
    delete env.ANTHROPIC_API_KEY;
    const refused = (change: NodeJS.ProcessEnv) =>
      assert.throws(() => assertDerivedDelivery({ ...env, ...change }, handle, { cwd: project }), { code: 'CREDENTIAL_DERIVED_DIR_INVALID' });
    assert.doesNotThrow(() => assertDerivedDelivery(env, handle, { cwd: project }));
    refused({ ANTHROPIC_BASE_URL: 'https://api.moonshot.ai/anthropic' });
    refused({ CLAUDE_CONFIG_DIR: userConfigDir(grantee, '.claude') });
    refused({ ANTHROPIC_AUTH_TOKEN: 'other' });
    const config = path.join(String(env.CLAUDE_CONFIG_DIR), '.claude.json');
    fs.writeFileSync(config, JSON.stringify({ oauthAccount: { emailAddress: 'x' } }));
    refused({});
  });

  it('a path that cannot inject is refused, never billed to the member\'s own subscription', () => {
    assert.throws(() => runEnv(grantee, 'claude'), { code: 'CREDENTIAL_DELIVERY_UNSUPPORTED' });
    assert.throws(() => assertNoClaudeGrantForBackgroundTask(grantee), { code: 'CLAUDE_GRANT_BACKGROUND_UNSUPPORTED' });
  });

  it('the link-mode gate reads the key itself, not the owner\'s mode (M1)', async () => {
    await assert.doesNotReject(assertLinkModeRunAllowed(grantee, 'claude'));
  });

  it('revoking ends a warm process on it, and the run falls back as a lost choice does today', async () => {
    const admitted = admitCredentialTurn({ actor: grantee, provider: 'claude', sessionId: 'warm-1' });
    assert.equal(admitted.credentialId, id);
    const ended: string[] = [];
    registerWarmCredentialProcess({ userId: grantee, unit: admitted.unit, credentialId: admitted.credentialId, sessionKey: 'warm-1', terminate: (reason: string) => { ended.push(reason); } });
    await call(owner, 'DELETE', `/${id}/grantees/${grantee}`);
    assert.equal(ended.length, 1);
    const next = admitCredentialTurn({ actor: grantee, provider: 'claude', sessionId: 'warm-1' });
    assert.deepEqual([next.credentialId, next.selectionLost?.reason], [`p${grantee}-claude`, 'grant_unavailable']);
  });
});

describe('Codex on an extra OpenAI key (§2.3, M4)', () => {
  let id = '';
  let home = '';
  before(async () => {
    const primary = userConfigDir(owner, '.codex');
    fs.mkdirSync(primary, { recursive: true });
    fs.writeFileSync(path.join(primary, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'a', refresh_token: 'r', id_token: 'i' } }));
    id = await addKey(owner, 'codex', 'Codex key', 'sk-codex-extra-1');
    home = codexCredentialHome(owner, id);
    await share(id);
    await choose(grantee, 'codex', id);
  });

  it('writes the key into its own home only, private, with a ledger entry', () => {
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'auth.json'), 'utf8')).OPENAI_API_KEY, 'sk-codex-extra-1');
    assert.deepEqual([mode(path.join(home, 'auth.json')), mode(home), mode(path.dirname(home))], ['600', '700', '700']);
    assert.equal(fs.readFileSync(path.join(userConfigDir(owner, '.codex'), 'auth.json'), 'utf8').includes('sk-codex-extra-1'), false);
    assert.deepEqual(ledger().map((entry) => [entry.harness, entry.target, entry.state]), [['codex', id, 'synced']]);
    assert.equal(JSON.stringify(ledger()).includes('sk-codex-extra-1'), false, 'a fingerprint, not the key');
  });

  it('the grantee\'s run, governance and readers all use that home', () => {
    assert.equal(runEnv(grantee, 'codex').CODEX_HOME, home);
    assert.equal(codexHomes.resolveCodexHomeForUser(grantee), home);
    const governance = ensureCodexGovernance(grantee);
    assert.deepEqual([governance.ok, governance.codexHome], [true, home]);
    assert.ok(codexHomes.resolveCodexHomes().includes(home));
    const rollout = path.join(home, 'sessions', '2026', '12', '22', 'rollout-x.jsonl');
    assert.equal(codexHomes.codexCredentialIdForSessionFile(rollout), id);
    assert.doesNotThrow(() => codexHomes.codexSessionCredential(grantee, 's1', rollout));
    assert.throws(() => codexHomes.codexSessionCredential(owner, 's1', rollout), { code: 'CREDENTIAL_SESSION_HOME_CHANGED' });
  });

  it('the picker reads the model list of the credential it names, from that home (§4)', async () => {
    const list = (dir: string, slug: string) => fs.writeFileSync(path.join(dir, 'models_cache.json'),
      JSON.stringify({ fetched_at: new Date().toISOString(), client_version: '999.0.0', models: [{ slug, visibility: 'list' }] }));
    list(home, 'gpt-of-key');
    fs.mkdirSync(userConfigDir(grantee, '.codex'), { recursive: true });
    list(userConfigDir(grantee, '.codex'), 'gpt-of-own');
    const { CodexProviderModels } = await import('@/modules/providers/list/codex/codex-models.provider.js');
    const read = async (requestedCredentialId: string) => (await new CodexProviderModels()
      .getSupportedModels(grantee, resolveCredentialChoice({ user: grantee, unit: 'codex', requestedCredentialId }))).DEFAULT;
    assert.deepEqual([await read(id), await read(`p${grantee}-codex`)], ['gpt-of-key', 'gpt-of-own']);
  });

  it('the link-mode gate passes although the owner is in subscription mode (M1)', async () => {
    await assert.doesNotReject(assertLinkModeRunAllowed(grantee, 'codex'));
  });

  it('a key changed outside the app is left as found; ours is removed with its ledger entry, conversations stay', async () => {
    const auth = path.join(home, 'auth.json');
    const ours = fs.readFileSync(auth, 'utf8');
    const conversation = path.join(home, 'sessions', 'kept.jsonl');
    fs.mkdirSync(path.dirname(conversation), { recursive: true });
    fs.writeFileSync(conversation, '{}\n');
    fs.writeFileSync(auth, ours.replace('sk-codex-extra-1', 'sk-someone-else'));
    const refused = await call(owner, 'DELETE', `/${id}`);
    assert.deepEqual([refused.status, refused.body.error.code], [409, 'CREDENTIAL_KEY_CHANGED_OUTSIDE']);
    assert.equal((await call(grantee, 'GET', '/')).body.data.shared.some((row: { id: string }) => row.id === id), true, 'nothing half-deleted');
    fs.writeFileSync(auth, ours);
    assert.equal((await call(owner, 'DELETE', `/${id}`)).status, 200);
    assert.equal(fs.readFileSync(auth, 'utf8').includes('sk-codex-extra-1'), false);
    assert.deepEqual(ledger(), []);
    assert.equal(fs.existsSync(conversation), true);
    assert.ok(codexHomes.resolveCodexHomes().includes(home), 'and stay readable');
    assert.throws(() => runEnv(grantee, 'codex'), { code: 'CREDENTIAL_NOT_LINKED' });
  });

  it('with unified vendor keys off there is no ledger, so no Codex key is offered', async () => {
    process.env.NASSAJ_UNIFIED_VENDOR_KEYS = '0';
    try {
      const { creatable } = (await call(owner, 'GET', '/')).body.data;
      assert.equal(creatable.find((row: { unit: string }) => row.unit === 'codex').available, false);
      const created = await call(owner, 'POST', '/', { unit: 'codex', kind: 'api_key' });
      assert.deepEqual([created.status, created.body.error.code], [409, 'CREDENTIAL_DELIVERY_OFF']);
    } finally {
      process.env.NASSAJ_UNIFIED_VENDOR_KEYS = '1';
    }
  });
});

describe('own keys only: a Claude engine and dsh (§2.2, L1)', () => {
  let mine = '';
  let shared = '';
  before(async () => {
    mine = await addKey(grantee, 'deepseek', 'Mine', 'ds-mine');
    shared = await addKey(owner, 'deepseek', 'Shared', 'ds-shared');
    await share(shared);
  });
  const engineKey = () => {
    const admitted = assertCredentialLinked({ actor: grantee, provider: 'claude', mode: 'chat', engine: 'deepseek' });
    const env: NodeJS.ProcessEnv = {};
    applyClaudeEngineProviderEnv(env, grantee, 'deepseek', admitted);
    return env.ANTHROPIC_AUTH_TOKEN ?? env.ANTHROPIC_API_KEY;
  };

  it('a shared key serves the delegate tool, never an engine or dsh', async () => {
    await choose(grantee, 'deepseek', shared);
    assert.equal(runEnv(grantee, 'deepseek').DEEPSEEK_API_KEY, 'ds-shared');
    assert.throws(engineKey, { code: 'CREDENTIAL_NOT_LINKED' });
    assert.throws(() => runEnv(grantee, 'dsh'), { code: 'CREDENTIAL_NOT_LINKED' });
  });

  it('the member\'s own extra key serves all three', async () => {
    await choose(grantee, 'deepseek', mine);
    assert.equal(engineKey(), 'ds-mine');
    assert.equal(runEnv(grantee, 'dsh').DEEPSEEK_API_KEY, 'ds-mine');
    assert.equal(runEnv(grantee, 'deepseek').DEEPSEEK_API_KEY, 'ds-mine');
  });

  it('Q1: once my chosen key is deleted I am asked to choose, never moved onto another', async () => {
    await call(grantee, 'DELETE', `/${mine}`);
    for (const attempt of [engineKey, () => runEnv(grantee, 'dsh'), () => runEnv(grantee, 'deepseek')]) {
      assert.throws(attempt, (error: any) => {
        assert.equal(error.code, 'CREDENTIAL_NOT_LINKED');
        assert.equal(error.details.reason, 'selected_credential_unavailable');
        assert.ok(error.details.actions.includes('choose_credential'));
        return true;
      });
    }
  });
});

describe('S11: extra keys join the redaction set of their owner', () => {
  it('holds AES keys and Codex home keys, of that member only', async () => {
    await addKey(owner, 'codex', 'Second codex', 'sk-codex-extra-2');
    const secrets = providerSecretsService.getVendorRedactionSecrets(owner);
    for (const key of ['sk-ant-api03-team', 'ds-shared', 'sk-codex-extra-2']) assert.ok(secrets.includes(key), key);
    assert.deepEqual(listExtraCredentialKeys(grantee), []);
  });
});
