/**
 * B-2038 G4b: `POST /:id/cross` is offered by the descriptor cell `majorCrossing`, never a
 * harness-id literal. Pinned for every harness over a real socket. Its own file because the
 * owner action limiter (10 POSTs/min per IP) is module state the main routes test already spends.
 */

// B-1349: FIRST import — HOME becomes a /var/tmp sandbox before anything reads it.
import '@/shared/__tests__/sandbox-home.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

import express from 'express';

import { closeConnection, initializeDatabase } from '@/modules/database/index.js';
import { AppError } from '@/shared/utils.js';

import { HARNESS_IDS } from './descriptors.js';
import router from './harness-update.routes.js';
import { _setCrossingDepsOverrides } from './opencode-crossing/crossing.service.js';

let server: Server;
let baseUrl = '';
let dbDir = '';

before(async () => {
  // The crossing is refused before any change: no binary is read or installed here.
  _setCrossingDepsOverrides({ releaseSupportsGen2: () => false });
  closeConnection();
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-cross-route-db-'));
  process.env.DATABASE_PATH = path.join(dbDir, 'db.sqlite');
  await initializeDatabase();
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { user: { id: number; role: string } }).user = { id: 1, role: 'owner' };
    next();
  });
  app.use('/api/providers', router);
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err instanceof AppError) {
      res.status(err.statusCode).json({ code: err.code });
      return;
    }
    res.status(500).json({ error: 'internal' });
  });
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  _setCrossingDepsOverrides(null);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  closeConnection();
  fs.rmSync(dbDir, { recursive: true, force: true });
});

async function cross(id: string) {
  const response = await fetch(`${baseUrl}/api/providers/${id}/cross`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
  });
  return { status: response.status, code: ((await response.json()) as { code?: string }).code };
}

test('only opencode reaches the crossing; every other harness answers 404 UNKNOWN_HARNESS', async () => {
  assert.ok(HARNESS_IDS.length <= 10, 'one POST per harness stays inside the action limiter');
  for (const id of HARNESS_IDS) {
    const res = await cross(id);
    const expected = id === 'opencode'
      ? { status: 409, code: 'CROSSING_UNAVAILABLE' }
      : { status: 404, code: 'UNKNOWN_HARNESS' };
    assert.deepEqual(res, expected, id);
  }
});
