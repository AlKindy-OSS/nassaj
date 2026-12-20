/**
 * T-2200 (port of upstream siteboon/claudecodeui#1805): request bodies are
 * parsed only after authentication. An unauthenticated client must not make
 * the server buffer or parse a JSON/urlencoded body; only the reviewed public
 * routes that need a body before any credential exists parse one up front.
 *
 * The app below is composed like server/index.js after the change: NO
 * app-wide body parser. Every router and middleware under test is the real
 * production one; only the agent launchers are mocked (nothing is spawned).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test, { after, before, mock } from 'node:test';

import express from 'express';

const launched: string[] = [];
const recorder = (name: string) => async () => { launched.push(name); };
mock.module('@/claude-sdk.js', {
  namedExports: {
    queryClaudeSDK: recorder('claude'),
    abortClaudeSDKSession: async () => false,
    isClaudeSDKSessionActive: () => false,
  },
});
mock.module('@/cursor-cli.js', { namedExports: { spawnCursor: recorder('cursor') } });
mock.module('@/openai-codex.js', { namedExports: { queryCodex: recorder('codex') } });
mock.module('@/opencode-cli.js', { namedExports: { spawnOpenCode: recorder('opencode') } });

const { apiKeysDb, closeConnection, getConnection, initializeDatabase, userDb } = await import('@/modules/database/index.js');
const { currentApiKeyFence } = await import('@/modules/database/repositories/api-key-fence.fixture.js');
const { writeDisabledRecordOn } = await import('@/modules/database/repositories/sso-oidc-config.js');
const { setExternalApiEnabled } = await import('@/services/external-api-config.js');
const { hashPassword } = await import('@/services/password.service.js');
const bodyLimits = await import('@/middleware/global-body-limits.js');

const PASSWORD = 'correct horse battery staple';
const OVERSIZED = JSON.stringify({ value: 'x'.repeat(2 * 1024 * 1024) });

let server: Server;
let baseUrl = '';
let bearer = '';
let apiKey = '';
let authRouter: express.Router;

before(async () => {
  assert.ok(process.env.DATABASE_PATH, 'Use the isolated node test runner');
  closeConnection();
  await initializeDatabase();
  writeDisabledRecordOn(getConnection(), 'owner', Date.now());
  setExternalApiEnabled(true);
  const owner = userDb.createUser('body_after_auth_owner', await hashPassword(PASSWORD), 'owner');
  apiKey = apiKeysDb.createApiKey(owner.id, 'body-after-auth', currentApiKeyFence(owner.id)).apiKey;

  ({ default: authRouter } = await import('./auth.js'));
  const { default: agentRouter } = await import('./agent.js');
  const { authenticateToken, generateToken } = await import('../middleware/auth.js');
  bearer = generateToken(userDb.getUserById(owner.id));

  const app = express();
  app.use('/api/auth', authRouter);
  app.post('/api/protected/echo', authenticateToken, (req, res) => {
    res.json({ body: req.body ?? null });
  });
  app.use('/api/agent', agentRouter);
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const answer = bodyLimits.bodyParserErrorResponse(err);
    if (answer) return res.status(answer.status).json(answer.body);
    return res.status(500).json({ error: 'unexpected' });
  });
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  closeConnection();
});

function post(route: string, body: string, headers: Record<string, string> = {}) {
  return fetch(`${baseUrl}${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body,
    signal: AbortSignal.timeout(10_000),
  });
}

test('unauthenticated malformed JSON to a protected route is refused 401, never parsed', async () => {
  const response = await post('/api/protected/echo', '{"broken":');
  assert.equal(response.status, 401);
});

test('unauthenticated oversized body to a protected route is refused 401, not 413', async () => {
  const response = await post('/api/protected/echo', OVERSIZED);
  assert.equal(response.status, 401);
});

test('authenticated JSON and urlencoded bodies reach a protected route parsed', async () => {
  const json = await post('/api/protected/echo', JSON.stringify({ hello: 'world' }), {
    Authorization: `Bearer ${bearer}`,
  });
  assert.equal(json.status, 200);
  assert.deepEqual((await json.json()).body, { hello: 'world' });
  const form = await post('/api/protected/echo', 'a=1&b=two', {
    Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/x-www-form-urlencoded',
  });
  assert.deepEqual((await form.json()).body, { a: '1', b: 'two' });
});

test('authenticated malformed or oversized bodies keep their 400/413 client errors', async () => {
  const malformed = await post('/api/protected/echo', '{"broken":', { Authorization: `Bearer ${bearer}` });
  assert.equal(malformed.status, 400);
  assert.equal((await malformed.json()).error.code, 'INVALID_REQUEST_BODY');
  const oversized = await post('/api/protected/echo', OVERSIZED, { Authorization: `Bearer ${bearer}` });
  assert.equal(oversized.status, 413);
  assert.equal((await oversized.json()).error.code, 'PAYLOAD_TOO_LARGE');
});

test('public POST /api/auth/login still parses its JSON body', async () => {
  const response = await post('/api/auth/login', JSON.stringify({ username: 'body_after_auth_owner', password: PASSWORD }));
  assert.equal(response.status, 200);
  assert.equal(typeof (await response.json()).token, 'string');
});

test('public POST /api/auth/login keeps the 1 MB cap', async () => {
  const response = await post('/api/auth/login', OVERSIZED);
  assert.equal(response.status, 413);
});

test('POST /api/auth/refresh still renews a bearer', async () => {
  const response = await post('/api/auth/refresh', '{}', { Authorization: `Bearer ${bearer}` });
  assert.equal(response.status, 200);
  assert.equal(typeof (await response.json()).token, 'string');
});

test('public POST /api/auth/invite/accept receives its body', async () => {
  const response = await post('/api/auth/invite/accept', JSON.stringify({
    token: 'a'.repeat(43), username: 'invited_user', password: PASSWORD,
  }));
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error, 'Invite is invalid, expired, or already used');
});

test('public POST /api/auth/webauthn/login/verify receives its body', async () => {
  const response = await post('/api/auth/webauthn/login/verify', JSON.stringify({ response: { id: 'unknown' } }));
  const answer = await response.json();
  assert.notEqual(answer.error, 'An authentication response is required');
});

test('/api/agent refuses a missing key before parsing and parses after a valid key', async () => {
  const refused = await post('/api/agent', '{"broken":');
  assert.equal(refused.status, 401);
  const accepted = await post('/api/agent', JSON.stringify({ projectPath: '/x', message: 'hi', provider: 'nope' }), {
    'x-api-key': apiKey,
  });
  assert.equal(accepted.status, 400);
  assert.match((await accepted.json()).error, /provider must be/u);
  assert.deepEqual(launched, []);
});

/** Collects `METHOD path` for every route whose own chain carries `handler`. */
function routesCarrying(router: express.Router, handler: unknown, prefix = ''): string[] {
  const found: string[] = [];
  for (const layer of (router as unknown as { stack: Array<Record<string, any>> }).stack) {
    if (layer.route) {
      if (layer.route.stack.some((entry: { handle: unknown }) => entry.handle === handler)) {
        for (const method of Object.keys(layer.route.methods)) found.push(`${method.toUpperCase()} ${prefix}${layer.route.path}`);
      }
    } else if (layer.handle?.stack) {
      const mount = String(layer.regexp).match(/\^\\\/([\w-]+)/u)?.[1];
      found.push(...routesCarrying(layer.handle, handler, `${prefix}/${mount}`));
    }
  }
  return found.sort();
}

test('guard: the pre-authentication body routes are exactly the reviewed allowlist', () => {
  assert.deepEqual(routesCarrying(authRouter, bodyLimits.parsePublicBody), [
    'POST /invite/accept',
    'POST /login',
    'POST /oidc/exchange',
    'POST /webauthn/login/verify',
  ]);
});

test('guard: parsePublicBody is imported only by the three reviewed auth routers', () => {
  const serverRoot = path.join(import.meta.dirname, '..');
  const users = (fs.readdirSync(serverRoot, { recursive: true }) as string[])
    .filter((file) => /\.(?:[cm]?js|ts)$/u.test(file) && !/(?:\.test\.|__tests__|node_modules)/u.test(file))
    .filter((file) => /import\s*\{[^}]*\bparsePublicBody\b[^}]*\}\s*from|import\([^)]*global-body-limits/u
      .test(fs.readFileSync(path.join(serverRoot, file), 'utf8')))
    .sort();
  assert.deepEqual(users, ['routes/auth.js', 'routes/oidc.js', 'routes/webauthn.js']);
});

test('guard: the only route-owned pre-authentication parser is the OIDC back-channel logout', () => {
  const ownParsers = new Set<unknown>();
  const collect = (router: express.Router) => {
    for (const layer of (router as unknown as { stack: Array<Record<string, any>> }).stack) {
      if (layer.route) {
        for (const entry of layer.route.stack) {
          if (['jsonParser', 'urlencodedParser', 'rawParser', 'textParser'].includes(entry.handle?.name)) {
            ownParsers.add(entry.handle);
          }
        }
      } else if (layer.handle?.stack) collect(layer.handle);
    }
  };
  collect(authRouter);
  const routes = [...ownParsers].flatMap((parser) => routesCarrying(authRouter, parser));
  assert.deepEqual(routes, ['POST /oidc/backchannel-logout']);
});

test('guard: server/index.js installs no app-wide body parser', () => {
  const source = fs.readFileSync(path.join(import.meta.dirname, '..', 'index.js'), 'utf8');
  assert.equal(/installGlobalBodyParsers\s*\(/u.test(source), false, 'global parser install is back');
  assert.equal(/app\.use\(\s*(?:express\.(?:json|urlencoded)|bodyParser)/u.test(source), false,
    'an app-wide express.json/urlencoded is back');
});
