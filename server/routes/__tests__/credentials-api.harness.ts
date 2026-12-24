/**
 * Test harness of the `/api/credentials` suites (ADR-273 P2): a sandboxed HOME, a throwaway DB and
 * the real router over HTTP, as any member. Never touches a real home or any database in use.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { mock } from 'node:test';

import express, { type NextFunction, type Request, type Response } from 'express';

export type ApiAnswer = { status: number, text: string, body: any };

/** Builds the sandbox and starts the router. One call per test file (HOME and DB are process-wide). */
export async function createCredentialsApi(label: string, { limitWrites = false, providerRoutes = false } = {}) {
  // The write limiter has its own suite; elsewhere one member writes far more than a real one.
  if (!limitWrites) {
    mock.module('@/middleware/rate-limit.js', {
      namedExports: { createRateLimiter: () => (_req: Request, _res: Response, next: NextFunction) => next() },
    });
  }
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), `nassaj-adr273-p2-${label}-`));
  const home = path.join(sandbox, 'home');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'AGENTS.md'), '# neutral governance\n');
  process.env.HOME = home;
  process.env.DATABASE_PATH = path.join(sandbox, 'test-db.sqlite');
  process.env.NASSAJ_PROVIDER_SECRETS_KEY = crypto.randomBytes(32).toString('base64');
  delete process.env.NASSAJ_MULTI_CREDENTIALS;
  delete process.env.NASSAJ_CLAUDE_GRANT_OWN_DIR;

  const database = await import('@/modules/database/index.js');
  await database.initializeDatabase();
  const { default: router, credentialDefaultsRouter } = await import('@/routes/credentials.js');
  const { resolveModelRunEnv } = await import('@/services/isolation/credential-gate.js');
  const { userConfigDir } = await import('@/services/isolation/provision-user-dirs.js');

  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    const id = Number(req.headers['x-test-user']);
    if (id > 0) (req as Request & { user?: unknown }).user = { id };
    (req as Request & { assertCurrentIdentity?: () => boolean }).assertCurrentIdentity = () => true;
    next();
  });
  app.use('/api/credentials', router);
  app.use('/api/credential-defaults', credentialDefaultsRouter);
  if (providerRoutes) app.use('/api/providers', (await import('@/modules/providers/provider.routes.js')).default);
  app.use((error: { statusCode?: number, code?: string, message?: string, details?: unknown }, _req: Request, res: Response, _next: NextFunction) => {
    res.status(error.statusCode ?? 500).json({ success: false, error: { code: error.code, message: error.message, details: error.details } });
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => { server.once('listening', resolve); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  /** Every body the API answered, for the no-secret checks. */
  const answers: string[] = [];
  let requests = 0; // a fresh client address per call
  /** `url` is relative to `/api/credentials` unless it names an `/api/` path itself. */
  const call = async (user: number | null, method: string, url: string, body?: unknown): Promise<ApiAnswer> => {
    const response = await fetch(`${base}${url.startsWith('/api/') ? url : `/api/credentials${url}`}`, {
      method,
      headers: { 'content-type': 'application/json', ...(user === null ? {} : { 'x-test-user': String(user), 'cf-connecting-ip': `10.${++requests >> 16}.${(requests >> 8) & 255}.${requests & 255}` }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    answers.push(text);
    return { status: response.status, text, body: text ? JSON.parse(text) : null };
  };

  const member = (name: string): number => Number(database.userDb.createUser(name, 'hash', 'user').id);
  const flag = (on: boolean): void => {
    if (on) process.env.NASSAJ_MULTI_CREDENTIALS = '1';
    else delete process.env.NASSAJ_MULTI_CREDENTIALS;
  };
  /** The environment a model run of `user` gets now. */
  const runEnv = (user: number, provider: Parameters<typeof resolveModelRunEnv>[1], options = {}): NodeJS.ProcessEnv =>
    resolveModelRunEnv(user, provider, { PATH: process.env.PATH }, 'chat', options);
  /** Creates and links one extra key over the API; returns its id. */
  const addKey = async (user: number, unit: string, displayName: string | undefined, apiKey: string): Promise<string> => {
    const created = await call(user, 'POST', '/', { unit, kind: 'api_key', ...(displayName ? { displayName } : {}) });
    assert.equal(created.status, 201, created.text);
    const { id } = created.body.data.credential;
    const linked = await call(user, 'PUT', `/${id}/secret`, { apiKey });
    assert.equal(linked.status, 200, linked.text);
    return id;
  };
  const close = async (): Promise<void> => {
    await new Promise((resolve) => { server.close(resolve); });
    database.closeConnection();
    fs.rmSync(sandbox, { recursive: true, force: true });
  };
  return { credentialsRouterReady: Boolean(router), answers, sandbox, home, database, userConfigDir, call, member, flag, runEnv, addKey, close };
}
