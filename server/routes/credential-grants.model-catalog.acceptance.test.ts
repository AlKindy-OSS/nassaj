/**
 * B-2133 acceptance, in the owner's words: the moment a member moves to another account in the
 * settings page, the model picker shows the models of THAT account. Not the list of the account
 * they left, not the short fallback list cached before the switch, and not after five minutes.
 *
 * Drives the REAL grants router, repositories, account resolution, Antigravity adapter and catalog
 * service. Only the `agy models` command is faked: it answers for the account whose tree it runs
 * under. Sandboxed HOME, throwaway database. Runner: node:test.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, it, mock } from 'node:test';

import express from 'express';

const sandbox = mkdtempSync(path.join(os.tmpdir(), 'nassaj-grant-catalog-'));
const sandboxHome = path.join(sandbox, 'home');
mkdirSync(sandboxHome, { recursive: true });
const ORIGINAL_ENV = {
  HOME: process.env.HOME,
  DATABASE_PATH: process.env.DATABASE_PATH,
  NASSAJ_PROVIDER_SECRETS_KEY: process.env.NASSAJ_PROVIDER_SECRETS_KEY,
};
process.env.HOME = sandboxHome;
process.env.DATABASE_PATH = path.join(sandbox, 'test-db.sqlite');
process.env.NASSAJ_PROVIDER_SECRETS_KEY = crypto.randomBytes(32).toString('base64');
assert.equal(os.homedir(), sandboxHome);

// The launch-permission gateway has its own suites (it needs a sealed release manifest).
mock.module('@/modules/execution-permissions/runtime-catalog.js', {
  namedExports: {
    runAuthorizedProviderCatalog: (_provider: unknown, _user: unknown, _principal: unknown, load: () => unknown) => load(),
  },
});

const { initializeDatabase, closeConnection, userDb } = await import('@/modules/database/index.js');
const { registerGrantorPresenceProbe } = await import('@/services/isolation/credential-principal.js');
const { providerModelsService } = await import('@/modules/providers/index.js');
const { __resetAgyModelsCliCircuit, __setAgyModelsRunnerForTests } = await import(
  '@/modules/providers/list/antigravity/antigravity-models-cli.client.js');
const { __resetAntigravityCatalogCircuit } = await import(
  '@/modules/providers/list/antigravity/antigravity-catalog.client.js');
const { default: grantsRouter } = await import('./credential-grants.js');

await initializeDatabase();
registerGrantorPresenceProbe(() => true);

const idOf = (name: string): number => Number(userDb.createUser(name, 'hash', 'user').id);
const first = idOf('grantor-first');
const second = idOf('grantor-second');
const member = idOf('member');
const bystander = idOf('bystander');

const CACHE_FILE = path.join(sandboxHome, '.cloudcli', 'provider-models-cache.json');

/** What `agy models` answers for each account (null: the command fails). */
const accounts = new Map<number, () => Promise<string | null>>();
const answers = (account: number, model: string | null): void => {
  accounts.set(account, async () => (model === null ? null : `${model}\t${model}`));
};
/** Makes the next answers of an account wait until the returned function is called. */
const holds = (account: number): { started: Promise<void>; finish: (model: string | null) => void } => {
  let finish: (model: string | null) => void = () => {};
  let start: () => void = () => {};
  const started = new Promise<void>((resolve) => { start = resolve; });
  const answer = new Promise<string | null>((resolve) => {
    finish = (model) => resolve(model === null ? null : `${model}\t${model}`);
  });
  accounts.set(account, () => { start(); return answer; });
  return { started, finish };
};

let server: Server;
let baseUrl = '';
let caller = 0;
let requests = 0;
const realFetch = globalThis.fetch;

/** Each request comes from its own address: the write limiter has its own tests. */
const headers = (): Record<string, string> => {
  requests += 1;
  return { 'content-type': 'application/json', 'cf-connecting-ip': `10.0.0.${requests}` };
};

const put = async (user: number, url: string, body: unknown): Promise<void> => {
  caller = user;
  const answer = await fetch(`${baseUrl}${url}`, {
    method: 'PUT', headers: headers(), body: JSON.stringify(body),
  });
  assert.equal(answer.status, 200, await answer.text());
};
const use = (ownerUserId: number | null): Promise<void> => put(member, '/gemini/use', { ownerUserId });

const load = (user = member, bypassCache = false) =>
  providerModelsService.getProviderModels('antigravity', { bypassCache }, user, { id: user });
/** A read that must answer at once: one that waits for a held account has joined the old read. */
const read = async (user = member, bypassCache = false) => {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('joined the read of the old account')), 2_000);
  });
  try {
    return await Promise.race([load(user, bypassCache), late]);
  } finally {
    clearTimeout(timer);
  }
};
/** The picker's list: the live models only, or 'fallback' for the degraded list. */
const picker = async (user = member): Promise<string> => {
  const { models } = await read(user);
  if (models.degraded) return 'fallback';
  return models.OPTIONS.map((option) => option.value).filter((value) => value !== 'auto').join(',');
};

before(async () => {
  __setAgyModelsRunnerForTests(async (env) => {
    const home = String(env.HOME);
    const account = Number(path.basename(home));
    assert.ok(accounts.has(account), `unexpected account tree ${path.relative(sandboxHome, home)}`);
    return accounts.get(account)!();
  });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    assert.match(String(input instanceof Request ? input.url : input), /^http:\/\/127\.0\.0\.1/, 'no outside call');
    return realFetch(input, init);
  }) as typeof fetch;
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as express.Request & { user?: unknown }).user = { id: caller, role: 'user' };
    next();
  });
  app.use(grantsRouter);
  app.use((error: Error & { statusCode?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(error.statusCode ?? 500).json({ error: error.message });
  });
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((resolve) => { server.close(() => resolve()); });
  globalThis.fetch = realFetch;
  __setAgyModelsRunnerForTests(null);
  closeConnection();
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(sandbox, { recursive: true, force: true });
});

/** The member runs on `first`; both grants are offered; no catalog is cached and no breaker is open. */
beforeEach(async () => {
  answers(first, 'model-of-first');
  answers(second, 'model-of-second');
  answers(member, 'model-of-member');
  answers(bystander, 'model-of-bystander');
  await put(first, '/gemini/grantees', { userIds: [member] });
  await put(second, '/gemini/grantees', { userIds: [member] });
  await use(first);
  providerModelsService.clearCache();
  rmSync(CACHE_FILE, { force: true });
  __resetAgyModelsCliCircuit();
  __resetAntigravityCatalogCircuit();
});

describe('B-2133: switching the account switches the model list', () => {
  it('PUT /gemini/use replaces the fallback list cached before the switch', async () => {
    answers(first, null);
    assert.equal(await picker(), 'fallback');
    await use(second);
    assert.equal(await picker(), 'model-of-second');
  });

  it('replaces the live list of the account they left, and going back works too', async () => {
    assert.equal(await picker(), 'model-of-first');
    await use(second);
    assert.equal(await picker(), 'model-of-second');
    await use(null);
    assert.equal(await picker(), 'model-of-member');
  });

  it('forgets the old list on disk, so a restart does not bring it back', async () => {
    assert.equal(await picker(), 'model-of-first');
    assert.match(readFileSync(CACHE_FILE, 'utf8'), /model-of-first/);
    await use(second);
    assert.ok(!existsSync(CACHE_FILE) || !readFileSync(CACHE_FILE, 'utf8').includes('model-of-first'));
  });

  for (const [name, late] of [['a list', 'model-of-first'], ['a failure', null]] as const) {
    it(`a read of the old account that ends last with ${name} changes nothing`, async () => {
      const old = holds(first);
      const pending = load();
      await old.started;
      await use(second);
      assert.equal(await picker(), 'model-of-second');
      old.finish(late);
      await pending;
      assert.equal(await picker(), 'model-of-second');
      assert.ok(!readFileSync(CACHE_FILE, 'utf8').includes('model-of-first'));
    });
  }

  it('a manual refresh after the switch does not join the old read either', async () => {
    const old = holds(first);
    const pending = load();
    await old.started;
    await use(second);
    const refreshed = await read(member, true);
    old.finish('model-of-first');
    await pending;
    assert.ok(refreshed.models.OPTIONS.some((option) => option.value === 'model-of-second'));
  });

  it('three failures of the old account do not silence the new one', async () => {
    answers(first, null);
    for (let attempt = 0; attempt < 3; attempt += 1) await read(member, true);
    await use(second);
    assert.equal(await picker(), 'model-of-second');
  });

  it('a late failure of the old account is not counted against the new one', async () => {
    const old = holds(first);
    const pending = load();
    await old.started;
    await use(second);
    answers(second, null);
    await read(member, true);
    await read(member, true);
    old.finish(null);
    await pending;
    answers(second, 'model-of-second');
    const { models } = await read(member, true);
    assert.notEqual(models.degraded, true, 'two failures of its own must not open the breaker');
  });

  it('the owner ending the share moves the member to their own list, both ways of ending it', async () => {
    assert.equal(await picker(), 'model-of-first');
    await put(first, '/gemini/grantees', { userIds: [] });
    assert.equal(await picker(), 'model-of-member');

    await use(second);
    assert.equal(await picker(), 'model-of-second');
    caller = second;
    assert.equal((await fetch(`${baseUrl}/gemini/grantees/${member}`, { method: 'DELETE', headers: headers() })).status, 200);
    assert.equal(await picker(), 'model-of-member');
  });

  it('a first share, which becomes the choice at once, brings its list', async () => {
    assert.equal(await picker(bystander), 'model-of-bystander');
    await put(first, '/gemini/grantees', { userIds: [member, bystander] });
    assert.equal(await picker(bystander), 'model-of-first');
    await put(first, '/gemini/grantees', { userIds: [member] });
  });

  it('nobody else\'s list is dropped', async () => {
    assert.equal(await picker(bystander), 'model-of-bystander');
    answers(bystander, 'reloaded');
    await use(second);
    assert.equal(await picker(bystander), 'model-of-bystander');
  });

  it('a switch that was saved still succeeds when forgetting the old list fails', async () => {
    const target = providerModelsService as unknown as Record<string, unknown>;
    const failing = mock.method(target as never, 'providerAccountChanged' as never,
      (async () => { throw new Error('disk gone'); }) as never);
    const logged = mock.method(console, 'error', () => {});
    try {
      await use(second);
      assert.equal(failing.mock.callCount(), 1);
      assert.match(JSON.stringify(logged.mock.calls.map((call) => call.arguments)), /disk gone/);
    } finally {
      failing.mock.restore();
      logged.mock.restore();
    }
  });
});
