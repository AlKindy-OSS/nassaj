'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { createLauncher } = require('./launcher.cjs');

const owner = { username: 'localtest', password: 'example-password-1' };

/** Each start takes the next outcome: a refusal code, or a host the test can crash. */
function scenario(...outcomes) {
  return componentScenario({ installs: [] }, ...outcomes);
}

/** `installs` are the results of each download: a refusal code, or null for a success; none means nothing is missing. */
function componentScenario({ installs, agreed = false, retryMs, quietMs }, ...outcomes) {
  let missing = installs.length > 0;
  const starts = [];
  const seen = [];
  const hosts = [];
  const launcher = createLauncher({
    componentMissing: () => missing, componentAgreed: () => agreed, agreeToComponent: () => {}, retryMs, quietMs,
    async installComponent({ signal }) {
      const outcome = installs.shift();
      if (outcome === 'pending') {
        await new Promise((_, reject) => { signal.onabort = () => reject(new Error('desktop_component_unreachable')); });
      }
      if (outcome) throw new Error(outcome);
      missing = false;
    },
    async startHost({ signal, onPreparing, ...options }) {
      starts.push(options);
      const outcome = outcomes.shift();
      if (outcome === 'prepares') onPreparing();
      if (outcome === 'pending') {
        return new Promise((_, reject) => { signal.onabort = () => reject(new Error('desktop_start_cancelled')); });
      }
      if (outcome && outcome !== 'prepares') throw new Error(outcome);
      let crash;
      const host = { origin: 'http://127.0.0.1:5000', stopped: 0, exited: new Promise((resolve) => { crash = resolve; }) };
      host.crash = async () => { crash(); await new Promise(setImmediate); };
      host.stop = async () => { host.stopped += 1; crash(); };
      host.answer = { busy: false, terminals: 0 };
      host.activity = async () => host.answer;
      host.outcome = 'stopped';
      host.stopIfIdle = async () => {
        await host.beforeAnswer?.();
        if (host.outcome !== 'busy') crash();
        return host.outcome;
      };
      hosts.push(host);
      return host;
    },
    showScreen: (screen) => seen.push(screen.name + (screen.code ? `:${screen.code}` : '')),
    openApp: (origin) => seen.push(origin),
  });
  return { launcher, starts, seen, hosts };
}

test('first run asks for the owner once and passes it to a single start', async () => {
  const { launcher, starts, seen, hosts } = scenario('desktop_owner_required');
  await launcher.start();
  await launcher.createOwner(owner);
  await hosts[0].crash();
  assert.deepEqual(seen, ['starting', 'setup', 'starting', 'http://127.0.0.1:5000', 'http://127.0.0.1:5000'], 'a crash restarts below the open page');
  assert.deepEqual(starts, [{}, { owner }, {}]);
});

test('short credentials return to the first-run screen with their reason', async () => {
  const { launcher, seen } = scenario('desktop_owner_required', 'desktop_owner_password_short');
  await launcher.start();
  await launcher.createOwner({ ...owner, password: 'short' });
  assert.deepEqual(seen.slice(-1), ['setup:desktop_owner_password_short']);
});

test('a newer database is restored only after the user chooses it', async () => {
  const { launcher, starts, seen } = scenario('desktop_database_newer_schema');
  await launcher.start();
  assert.deepEqual(seen, ['starting', 'rollback']);
  await launcher.restoreDatabase();
  assert.deepEqual(starts, [{}, { restore: true }]);
});

test('an action of a screen that is not shown does nothing', async () => {
  const { launcher, starts } = scenario();
  await launcher.start();
  await launcher.restoreDatabase();
  await launcher.createOwner(owner);
  await launcher.retry();
  assert.equal(starts.length, 1);
});

test('a crash restarts once, then shows the error page, and retry starts again', async () => {
  const { launcher, seen, hosts, starts } = scenario();
  await launcher.start();
  await hosts[0].crash();
  await hosts[1].crash();
  assert.deepEqual(seen.slice(-1), ['error:desktop_server_stopped']);
  assert.equal(starts.length, 2);
  await launcher.retry();
  assert.deepEqual(seen.slice(-1), ['http://127.0.0.1:5000']);
});

test('a restart that takes long, prepares data or is refused is shown after all', async () => {
  const pages = async (outcome) => {
    const { launcher, seen, hosts } = componentScenario({ installs: [], quietMs: 10 }, null, outcome);
    await launcher.start();
    seen.length = 0;
    await hosts[0].crash();
    await new Promise((resolve) => { setTimeout(resolve, 40); });
    await launcher.stop();
    return seen;
  };
  assert.deepEqual(await pages('pending'), ['starting']);
  assert.deepEqual(await pages('prepares'), ['preparing', 'http://127.0.0.1:5000']);
  assert.deepEqual(await pages('desktop_start_failed'), ['error:desktop_start_failed']);
});

test('closing stops the server without counting as a crash', async () => {
  const { launcher, seen, hosts, starts } = scenario();
  await launcher.start();
  await launcher.stop();
  assert.equal(hosts[0].stopped, 1);
  assert.equal(starts.length, 1);
  assert.deepEqual(seen, ['starting', 'http://127.0.0.1:5000']);
});

test('closing during startup cancels it and shows nothing more', async () => {
  const { launcher, seen } = scenario('pending');
  const starting = launcher.start();
  await launcher.stop();
  await starting;
  assert.deepEqual(seen, ['starting']);
});

test('the Claude component is downloaded only after consent, and a failure offers a retry', async () => {
  const { launcher, seen, starts } = componentScenario({ installs: ['desktop_component_unreachable', 'desktop_component_damaged', null] });
  await launcher.start();
  assert.deepEqual([seen, starts], [['component'], []]);
  await launcher.installComponent();
  await launcher.installComponent();
  await launcher.installComponent();
  assert.deepEqual(seen, ['component', 'downloading', 'component:desktop_component_unreachable',
    'downloading', 'component:desktop_component_damaged', 'downloading', 'starting', 'http://127.0.0.1:5000']);
});

test('closing during the download cancels it and shows nothing more', async () => {
  const { launcher, seen } = componentScenario({ installs: ['pending'] });
  await launcher.start();
  const installing = launcher.installComponent();
  await launcher.stop();
  await installing;
  assert.deepEqual(seen, ['component', 'downloading']);
});

test('a stop for an update is neither a crash nor a restart, and a failed update starts the same version again', async () => {
  const { launcher, seen, hosts, starts } = scenario();
  await launcher.start();
  assert.equal(await launcher.stopForUpdate(), 'stopped');
  await new Promise(setImmediate);
  assert.equal(starts.length, 1);
  assert.deepEqual(await launcher.activity(), { busy: false, terminals: 0 });
  await launcher.resume();
  assert.deepEqual(seen, ['starting', 'http://127.0.0.1:5000', 'http://127.0.0.1:5000'], 'the open page stays');
  await hosts[1].crash();
  assert.equal(starts.length, 3, 'the next crash is handled as a crash');
});

test('after a refused update a crash is still a crash, also one during the question', async () => {
  const { launcher, hosts, starts } = scenario();
  await launcher.start();
  hosts[0].outcome = 'busy';
  assert.equal(await launcher.stopForUpdate(), 'busy');
  await launcher.resume();
  assert.equal(starts.length, 1, 'the server never ended, so there is nothing to start again');
  await hosts[0].crash();
  assert.equal(starts.length, 2);

  const second = scenario();
  await second.launcher.start();
  Object.assign(second.hosts[0], { outcome: 'busy', beforeAnswer: () => second.hosts[0].crash() });
  assert.equal(await second.launcher.stopForUpdate(), 'busy');
  await new Promise(setImmediate);
  assert.equal(second.starts.length, 2);
});

test('a server that is still starting is never stopped for an update; without a server nothing is in the way', async () => {
  const { launcher } = scenario('pending');
  const starting = launcher.start();
  assert.equal(await launcher.stopForUpdate(), 'busy');
  await launcher.stop();
  await starting;
  const failed = scenario('desktop_start_failed');
  await failed.launcher.start();
  assert.equal(await failed.launcher.stopForUpdate(), 'stopped');
});

test('the window closes without a question unless work runs, and then only if the user accepts it', async () => {
  const { launcher, hosts } = scenario();
  let asked = 0;
  const ask = (answer) => async () => { asked += 1; return answer; };
  assert.equal(await launcher.mayClose(ask(false)), true, 'no server');
  await launcher.start();
  assert.equal(await launcher.mayClose(ask(false)), true, 'an idle server');
  hosts[0].answer = { busy: false, terminals: 3 };
  assert.equal(await launcher.mayClose(ask(false)), true, 'open terminals');
  assert.equal(asked, 0);
  hosts[0].answer = { busy: true, terminals: 0 };
  assert.equal(await launcher.mayClose(ask(false)), false);
  assert.equal(await launcher.mayClose(ask(true)), true);
  assert.equal(asked, 2);
});

test('what must happen before the last stop runs once, and its failure does not prevent the stop', async () => {
  const { launcher, hosts, starts } = scenario();
  await launcher.start();
  let before = 0;
  const first = async () => { before += 1; await hosts[0].crash(); throw new Error('fixture'); };
  await Promise.all([launcher.stop(first), launcher.stop(first)]);
  assert.deepEqual([before, starts.length], [1, 1], 'a server that ends while closing is not started again');
  await launcher.resume();
  assert.equal(starts.length, 1);
});

test('the page says that the data is being prepared', async () => {
  const { launcher, seen } = scenario('prepares');
  await launcher.start();
  assert.deepEqual(seen, ['starting', 'preparing', 'http://127.0.0.1:5000']);
});

test('an agreed component is put back without a question; offline its page stays until the connection is back', async () => {
  const { launcher, seen } = componentScenario({ installs: ['desktop_component_unreachable', 'desktop_component_unreachable', null], agreed: true, retryMs: 10 });
  await launcher.start();
  assert.deepEqual(seen, ['starting', 'component:desktop_component_unreachable']);
  while (!seen.includes('http://127.0.0.1:5000')) await new Promise((resolve) => { setTimeout(resolve, 5); });
  assert.deepEqual(seen, ['starting', 'component:desktop_component_unreachable', 'component:desktop_component_unreachable',
    'starting', 'http://127.0.0.1:5000']);
});
