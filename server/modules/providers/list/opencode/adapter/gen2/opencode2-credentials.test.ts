/**
 * ADR-268 S5: the gen-2 credential writer over a stand-in CLI whose `auth list` starts from the
 * output captured on the real 2.6.4 binary (`auth-list.json`: an API key for anthropic and
 * openrouter, an API key plus an OAuth login for openai). The real CLI is exercised by
 * `opencode2-credentials.real-binary.test.ts`.
 */
import { removeSandbox, sandboxRoot } from '@/modules/providers/tests/helpers/hermetic-sandbox.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import Database from 'better-sqlite3';

import type { OpenCodeCredentialTarget } from '../opencode-adapter.js';

import type { OpenCode2CliRunner } from './cli.js';
import { connectionsOf, createOpenCode2Credentials } from './credentials.js';

after(() => removeSandbox());

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CAPTURED = fs.readFileSync(path.join(HERE, '__fixtures__', 'opencode-2.6.4', 'auth-list.json'), 'utf8');
const KEY = 'sk-new-key-DO-NOT-LEAK';
const dataHome = path.join(sandboxRoot, 'member', '.local', 'share', 'opencode');
const authFile = path.join(dataHome, 'auth.json');

type Integration = { id: string; name: string; connections: Array<{ type: string; id: string; label: string; method: string }> };
type Call = { argv: readonly string[]; stdin?: string; configContent: string; dataHome: string };

/** A CLI that keeps the captured integrations as its state and records every call. */
function fakeCli(options: { dropImports?: boolean; failImport?: boolean; failLogoutOf?: string; onCall?: () => Promise<void> } = {}) {
  const state: Integration[] = JSON.parse(CAPTURED);
  const calls: Call[] = [];
  const run: OpenCode2CliRunner = async (_binary, argv, call) => {
    calls.push({ argv, stdin: call.stdin, configContent: call.configContent, dataHome: call.dataHome });
    await options.onCall?.();
    const [, sub, ...rest] = argv.filter((arg) => arg !== '--standalone');
    if (sub === 'import' && options.failImport) return { code: 1, stdout: '' };
    if (sub === 'logout' && rest[1] === options.failLogoutOf) return { code: 1, stdout: '' };
    if (sub === 'list') return { code: 0, stdout: JSON.stringify(state) };
    if (sub === 'logout') {
      const integration = state.find((entry) => entry.id === rest[0]);
      if (integration) integration.connections = integration.connections.filter((connection) => connection.id !== rest[1]);
      return { code: 0, stdout: '' };
    }
    if (sub === 'import' && !options.dropImports) {
      for (const record of JSON.parse(call.stdin ?? '[]')) {
        let integration = state.find((entry) => entry.id === record.integrationID);
        if (!integration) state.push(integration = { id: record.integrationID, name: record.integrationID, connections: [] });
        integration.connections.push({ type: 'credential', id: record.id, label: record.label, method: record.value.type });
      }
    }
    return { code: 0, stdout: '' };
  };
  return { run, calls, state };
}

const at = (target: string, binary: string | null = '/opt/opencode2'): OpenCodeCredentialTarget => ({ dataHome, binary, target });
const readAuth = () => JSON.parse(fs.readFileSync(authFile, 'utf8'));

beforeEach(() => fs.rmSync(path.dirname(dataHome), { recursive: true, force: true }));

describe('gen-2 credentials through the vendor CLI', () => {
  it('reads the captured list: connection ids and methods, no secret', () => {
    assert.deepEqual(connectionsOf(CAPTURED, 'openai'), [
      { id: 'cred_nassaj_o', method: 'key' }, { id: 'cred_nassaj_x', method: 'oauth' },
    ]);
    assert.deepEqual(connectionsOf(CAPTURED, 'glm'), []);
  });

  it('saving a key replaces the stored one: import by stdin first, then logout, verify, auth.json kept current', async () => {
    const cli = fakeCli();
    await createOpenCode2Credentials(cli.run).setKey(at('anthropic'), KEY);
    const subs = cli.calls.map((call) => call.argv[1]);
    assert.deepEqual(subs, ['list', 'import', 'logout', 'list'], 'B-2083: the old key goes only once the new one is stored');
    assert.deepEqual(cli.calls[2].argv, ['auth', 'logout', '--standalone', 'anthropic', 'cred_nassaj_a']);
    for (const call of cli.calls) {
      assert.ok(call.argv.includes('--standalone'), `standalone: ${call.argv}`);
      assert.ok(!call.argv.some((arg) => arg.includes(KEY)), 'the key never reaches argv');
      assert.deepEqual(JSON.parse(call.configContent).plugins, []);
      assert.equal(call.dataHome, dataHome);
    }
    const [record] = JSON.parse(cli.calls[1].stdin ?? '[]');
    assert.deepEqual(record.value, { type: 'key', key: KEY });
    assert.equal(record.integrationID, 'anthropic');
    assert.deepEqual(cli.state.find((entry) => entry.id === 'anthropic')?.connections.map((c) => c.id), [record.id]);
    assert.deepEqual(readAuth(), { anthropic: { type: 'api', key: KEY } }, 'the rollback copy');
  });

  it('B-377: a login Nassaj did not store is neither replaced nor removed', async () => {
    for (const act of [(c: ReturnType<typeof createOpenCode2Credentials>) => c.setKey(at('openai'), KEY),
      (c: ReturnType<typeof createOpenCode2Credentials>) => c.deleteKey(at('openai'))]) {
      const cli = fakeCli();
      await assert.rejects(act(createOpenCode2Credentials(cli.run)), { code: 'CREDENTIAL_IS_LOGIN', statusCode: 409 });
      assert.deepEqual(cli.calls.map((call) => call.argv[1]), ['list'], 'nothing changed in the store');
      assert.equal(fs.existsSync(authFile), false);
    }
  });

  it('B-377: a login in the auth.json rollback copy also stops the CLI', async () => {
    fs.mkdirSync(dataHome, { recursive: true });
    fs.writeFileSync(authFile, JSON.stringify({ anthropic: { type: 'oauth', refresh: 'r' } }));
    const cli = fakeCli();
    await assert.rejects(createOpenCode2Credentials(cli.run).setKey(at('anthropic'), KEY), { code: 'CREDENTIAL_IS_LOGIN' });
    assert.deepEqual(cli.calls, []);
  });

  it('removing a key logs it out and removes the rollback copy', async () => {
    fs.mkdirSync(dataHome, { recursive: true });
    fs.writeFileSync(authFile, JSON.stringify({ openrouter: { type: 'api', key: 'old' }, glm: { type: 'api', key: 'other' } }));
    const cli = fakeCli();
    const credentials = createOpenCode2Credentials(cli.run);
    await credentials.deleteKey(at('openrouter'));
    assert.deepEqual(cli.calls.map((call) => call.argv.slice(1, 2).concat(call.argv.slice(3))), [
      ['list', '--format', 'json'], ['logout', 'openrouter', 'cred_nassaj_r'], ['list', '--format', 'json'],
    ]);
    assert.deepEqual(readAuth(), { glm: { type: 'api', key: 'other' } });
  });

  it('a key the CLI did not store is an error, not a silent success', async () => {
    const cli = fakeCli({ dropImports: true });
    await assert.rejects(createOpenCode2Credentials(cli.run).setKey(at('glm'), KEY), { code: 'OPENCODE_CREDENTIAL_WRITE_FAILED' });
    assert.equal(fs.existsSync(authFile), false);
  });

  it('no binary: refused before any call', async () => {
    const cli = fakeCli();
    await assert.rejects(createOpenCode2Credentials(cli.run).setKey(at('glm', null), KEY), { code: 'OPENCODE_CREDENTIAL_WRITE_FAILED' });
    assert.deepEqual(cli.calls, []);
  });

  it('B-2083: a failed import leaves the stored key and auth.json as they were', async () => {
    fs.mkdirSync(dataHome, { recursive: true });
    fs.writeFileSync(authFile, JSON.stringify({ anthropic: { type: 'api', key: 'old' } }));
    const cli = fakeCli({ failImport: true });
    await assert.rejects(createOpenCode2Credentials(cli.run).setKey(at('anthropic'), KEY), { code: 'OPENCODE_CREDENTIAL_WRITE_FAILED' });
    assert.deepEqual(cli.state.find((entry) => entry.id === 'anthropic')?.connections.map((c) => c.id), ['cred_nassaj_a']);
    assert.deepEqual(readAuth(), { anthropic: { type: 'api', key: 'old' } });
  });

  it('B-2083: a failed logout of the old key removes the new one again; auth.json unchanged', async () => {
    const cli = fakeCli({ failLogoutOf: 'cred_nassaj_a' });
    await assert.rejects(createOpenCode2Credentials(cli.run).setKey(at('anthropic'), KEY), { code: 'OPENCODE_CREDENTIAL_WRITE_FAILED' });
    assert.deepEqual(cli.state.find((entry) => entry.id === 'anthropic')?.connections.map((c) => c.id), ['cred_nassaj_a']);
    assert.equal(fs.existsSync(authFile), false);
  });

  it('B-2083: two saves for one member never interleave', async () => {
    let inFlight = 0;
    let overlap = false;
    const cli = fakeCli({
      onCall: async () => {
        inFlight += 1;
        if (inFlight > 1) overlap = true;
        await new Promise((resolve) => setTimeout(resolve, 2));
        inFlight -= 1;
      },
    });
    const credentials = createOpenCode2Credentials(cli.run);
    await Promise.all([credentials.setKey(at('anthropic'), 'sk-one'), credentials.setKey(at('anthropic'), 'sk-two')]);
    assert.equal(overlap, false, 'the second save waits for the first');
    assert.equal(cli.state.find((entry) => entry.id === 'anthropic')?.connections.length, 1);
  });
});

/** A migrated (gen-2) store whose `credential` table has the shape measured on 2.6.4. */
function writeMigratedStore(rows: Array<{ id: string; integration: string; type: string; active: number }>): void {
  fs.mkdirSync(dataHome, { recursive: true });
  const db = new Database(path.join(dataHome, 'opencode.db'));
  db.exec(`CREATE TABLE session_v2 (id TEXT PRIMARY KEY);
    CREATE TABLE credential (id text PRIMARY KEY, integration_id text, label text NOT NULL, value text NOT NULL,
      connector_id text, method_id text, active integer, time_created integer NOT NULL, time_updated integer NOT NULL)`);
  const insert = db.prepare('INSERT INTO credential VALUES (?, ?, ?, ?, NULL, NULL, ?, 1, 1)');
  for (const row of rows) insert.run(row.id, row.integration, 'API key', JSON.stringify({ type: row.type, key: 'secret' }), row.active);
  db.close();
}

describe('B-2083: "is a key configured" on gen 2 never runs the CLI', () => {
  it('a migrated store answers from a read-only query of its credential rows', async () => {
    writeMigratedStore([
      { id: 'cred_a', integration: 'anthropic', type: 'key', active: 1 },
      { id: 'cred_o', integration: 'openai', type: 'oauth', active: 1 },
    ]);
    const cli = fakeCli();
    const credentials = createOpenCode2Credentials(cli.run);
    assert.equal(await credentials.isConfigured(at('anthropic')), true);
    assert.equal(await credentials.isConfigured(at('openai')), false, 'a login is not a key');
    assert.equal(await credentials.isConfigured(at('glm')), false);
    assert.deepEqual(cli.calls, []);
  });

  it('a store not migrated yet answers from auth.json and is left unmigrated', async () => {
    fs.mkdirSync(dataHome, { recursive: true });
    const db = new Database(path.join(dataHome, 'opencode.db'));
    db.exec('CREATE TABLE session (id TEXT PRIMARY KEY)');
    db.close();
    fs.writeFileSync(authFile, JSON.stringify({ glm: { type: 'api', key: 'k' } }));
    const cli = fakeCli();
    const credentials = createOpenCode2Credentials(cli.run);
    assert.equal(await credentials.isConfigured(at('glm')), true);
    assert.equal(await credentials.isConfigured(at('anthropic')), false);
    assert.deepEqual(cli.calls, []);
    const check = new Database(path.join(dataHome, 'opencode.db'), { readonly: true });
    const migrated = check.prepare("SELECT 1 FROM sqlite_master WHERE name = 'session_v2'").get();
    check.close();
    assert.equal(migrated, undefined);
  });

  it('no store yet: auth.json, no CLI', async () => {
    const cli = fakeCli();
    assert.equal(await createOpenCode2Credentials(cli.run).isConfigured(at('glm')), false);
    assert.deepEqual(cli.calls, []);
  });
});
