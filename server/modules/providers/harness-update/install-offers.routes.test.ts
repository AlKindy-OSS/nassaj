/**
 * T-2255 H1 (ADR-276 D10 points 2 and 7): the offer route, and the refusals of the action routes on a
 * simulated Windows, over a real express app. Nothing is installed or downloaded.
 */
// FIRST import: HOME becomes a sandbox before anything reads it.
import '@/shared/__tests__/sandbox-home.js';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';

import express from 'express';

import type { HarnessInstallOffers } from '../../../../shared/harness-install.contract.js';
// eslint-disable-next-line boundaries/no-unknown -- shared Windows simulation of the platform tests.
import { onSimulatedWindows } from '../../../platform/__tests__/simulated-windows.js';

import router from './harness-update.routes.js';

let role = 'owner';
let server: Server;
let base = '';

before(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { user: object }).user = { id: 1, role };
    next();
  });
  app.use('/api/providers', router);
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/providers`;
});

after(() => { server.close(); });

async function post(route: string) {
  const response = await fetch(`${base}${route}`, { method: 'POST' });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

test('every signed-in member reads the offer, and nothing may cache it', async () => {
  role = 'user';
  const linux = await fetch(`${base}/install-offers`);
  assert.equal(linux.status, 200);
  assert.equal(linux.headers.get('cache-control'), 'no-store');
  await onSimulatedWindows(async () => {
    const { system, harnesses } = await (await fetch(`${base}/install-offers`)).json() as HarnessInstallOffers;
    assert.equal(system, 'windows');
    assert.deepEqual([harnesses.claude.install.state, harnesses.opencode.install.state], ['button', 'button']);
  });
  role = 'owner';
});

test('B9: installing what is not offered is refused, whoever asks', async () => {
  await onSimulatedWindows(async () => {
    for (const id of ['codex', 'agy', 'dsh']) {
      const { status, body } = await post(`/${id}/install`);
      assert.deepEqual([status, body.code], [409, 'HARNESS_INSTALL_UNAVAILABLE'], id);
    }
  });
});

const UPDATING = ['claude/update', 'codex/update', 'dsh/update', 'opencode/restore-compatible', 'opencode/cross',
  'claude/rollback', 'claude/recovery', 'dsh/integration-hold/clear', 'update-batches'];

// The limiter of these routes counts ten a minute; the installs above used it too.
test('B9: everything that replaces an installed harness is refused by one name', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 120_000 });
  await onSimulatedWindows(async () => {
    for (const route of UPDATING) {
      const { status, body } = await post(`/${route}`);
      assert.deepEqual([status, body.code, body.capability], [409, 'platform_feature_unsupported', 'harness-update'], route);
    }
  });
});
