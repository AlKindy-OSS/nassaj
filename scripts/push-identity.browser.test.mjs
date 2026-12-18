import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import test from 'node:test';
import { chromium } from 'playwright';

const worker = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
const privateData = { title: 'PRIVATE', body: 'PRIVATE', data: { sessionId: 'PRIVATE', provider: 'codex' } };
const binding = 'a'.repeat(64);
const payload = { title: 'Generic', body: 'You have a new notification', protectedPush: { binding, ...privateData } };

// Use real IndexedDB, distinct tabs, and the shipping worker handlers with a fake OS delivery sink.
async function createTab(context, workerSource = worker) {
  const page = await context.newPage();
  await page.goto('https://local.test/');
  await page.evaluate(source => {
    const listeners = {};
    window.deliveries = [];
    window.routes = [];
    window.ownerAvailable = true;
    window.serverAllows = true;
    window.challenges = [];
    window.focused = 0;
    const client = {
      url: location.href, focus: async () => { focused += 1; },
      postMessage: async (message, ports) => {
        if (message.type !== 'notification:verify') return routes.push(message);
        challenges.push(message);
        navigator.serviceWorker.dispatchEvent(Object.assign(new Event('message'), {
          source: navigator.serviceWorker.controller, data: message, ports,
        }));
      },
    };
    const registration = {
      showNotification: async (title, options) => deliveries.push({ title, ...options }),
      getNotifications: async () => deliveries.map(entry => ({ close: () => { entry.closed = true; } })),
    };
    Object.defineProperty(navigator.serviceWorker, 'getRegistration', { value: async () => registration });
    new Function('self', source)({
      location, registration, indexedDB, navigator, addEventListener: (name, fn) => { listeners[name] = fn; },
      clients: { matchAll: async () => ownerAvailable ? [client] : [], openWindow: url => routes.push(url) },
    });
    window.pushTest = body => new Promise(resolve =>
      listeners.push({ data: { json: () => body }, waitUntil: resolve }));
    window.clickTest = data => new Promise(resolve =>
      listeners.notificationclick({ notification: { close() {}, data }, waitUntil: resolve }));
  }, workerSource);
  return page;
}

async function loadIdentity(tabs) {
  const source = ts.transpileModule(readFileSync(new URL('../src/utils/pushIdentity.ts', import.meta.url), 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.ESNext },
  }).outputText;
  const hook = ts.transpileModule(readFileSync(new URL('../src/hooks/useWebPush.ts', import.meta.url), 'utf8')
    + '\nexport { listenForPushProof };', {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
  }).outputText;
  for (const page of tabs) await page.evaluate(async ({ source, hook, binding }) => {
    window.identity = await import(URL.createObjectURL(new Blob([source], { type: 'text/javascript' })));
    const subscription = { endpoint: 'https://push.invalid/device', toJSON: () => ({ keys: {} }) };
    const pushManager = { getSubscription: async () => subscription };
    Object.defineProperties(navigator.serviceWorker, {
      controller: { value: {} }, ready: { value: Promise.resolve({ pushManager }) },
    });
    const api = {
      authenticatedFetch: async (url, options) => {
        if (!navigator.onLine) throw Error('offline');
        if (!serverAllows || url !== '/api/settings/push/status'
            || JSON.parse(options.body).expectedAccountId !== 7) return Response.json({}, { status: 401 });
        return Response.json({ success: true, accountId: 7, subscribed: true, webPush: true, binding });
      },
    };
    const exports = {};
    const dependencies = { react: {}, '../utils/pushIdentity': identity, '../utils/api': api };
    new Function('require', 'exports', hook)(key => dependencies[key], exports);
    exports.listenForPushProof(7);
  }, { source, hook, binding });
}

async function browserTest(t) {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext();
  await context.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }));
  return context;
}

test('legacy push, unverified subscription and stale click reveal no content and cannot navigate', async t => {
  const page = await createTab(await browserTest(t));
  const observed = await page.evaluate(async ({ legacy, payload }) => {
    await pushTest(legacy);
    await pushTest(payload);
    await clickTest(legacy.data);
    await clickTest({ ...legacy.data, binding: payload.protectedPush.binding, generation: 0 });
    return { deliveries, routes };
  }, { legacy: privateData, payload });
  assert.equal(observed.deliveries.length, 2);
  assert.doesNotMatch(JSON.stringify(observed.deliveries), /PRIVATE|codex/);
  assert.deepEqual(observed.routes, []);
});

test('verified notifications survive denied switching but cannot cross identities or generations', async t => {
  const context = await browserTest(t);
  const tabs = await Promise.all([createTab(context), createTab(context)]);
  await loadIdentity(tabs);
  const [a, b] = tabs;
  const state = () => b.evaluate(() => identity.getPushIdentity());
  const suspended = () => a.evaluate(() => identity.suspendPushIdentity());
  const initial = await state();
  assert.equal(await a.evaluate(args => identity.setPushBinding(...args), [initial.generation, binding]), true);
  const first = await b.evaluate(async payload => {
    await pushTest(payload);
    await clickTest(deliveries[0].data);
    return { deliveries, routes };
  }, payload);
  assert.equal(first.deliveries[0].title, 'PRIVATE');
  assert.deepEqual(await b.evaluate(() => challenges[0]), { type: 'notification:verify' });
  assert.equal(first.routes[0].binding, binding);
  assert.equal(first.routes[0].sessionId, 'PRIVATE');
  const before = await state();
  await a.evaluate(body => pushTest(body), payload);
  const ticket = await suspended();
  assert.equal(await a.evaluate(() => deliveries[0].closed), true);
  assert.equal(ticket.binding, binding);
  assert.equal((await state()).suspended, true);
  assert.equal(await b.evaluate(g => identity.setPushBinding(g, 'c'.repeat(64)), ticket.generation), false);
  assert.equal(await b.evaluate(g => identity.setPushBinding(g, 'b'.repeat(64)), before.generation), false);
  assert.equal(await a.evaluate(ticket => identity.finishPushTransition(ticket, true), ticket), true);
  assert.equal((await state()).binding, binding);
  assert.equal(await b.evaluate(d => identity.matchesPushBinding(d.binding, d.generation), first.routes[0]), false);
  await context.setOffline(true);
  const logout = await suspended();
  assert.equal(await a.evaluate(ticket => identity.finishPushTransition(ticket, false), logout), true);
  assert.equal(await a.evaluate(ticket => identity.finishPushTransition(ticket, true), ticket), false);
  const next = await state();
  assert.ok(next.generation > ticket.generation);
  assert.equal(await b.evaluate(g => identity.setPushBinding(g, 'invalid'), next.generation), false);
  assert.equal(next.binding, null);
  assert.equal(await b.evaluate(g => identity.setPushBinding(g, 'b'.repeat(64)), next.generation), true);
  const final = await b.evaluate(async payload => {
    await pushTest(payload);
    await clickTest(deliveries[0].data);
    return { last: deliveries.at(-1), routes };
  }, payload);
  assert.doesNotMatch(JSON.stringify(final.last), /PRIVATE|codex/);
  assert.equal(final.routes.length, 1);
  const firstRequest = await state();
  const newerTicket = await suspended();
  const laterTicket = await suspended();
  assert.equal(await a.evaluate(ticket => identity.finishPushTransition(ticket, true), newerTicket), false);
  assert.equal(await a.evaluate(ticket => identity.finishPushTransition(ticket, false), laterTicket), true);
  assert.equal(await b.evaluate(g => identity.setPushBinding(g, 'b'.repeat(64)), firstRequest.generation), false);
});

test('storage errors and malformed payloads fall back to generic delivery', async t => {
  const page = await createTab(await browserTest(t));
  const result = await page.evaluate(async payload => {
    Object.defineProperty(window, 'indexedDB', { get() { throw Error('unavailable'); } });
    await pushTest(payload);
    await pushTest(null);
    await clickTest({ ...payload.protectedPush.data, binding: payload.protectedPush.binding, generation: 1 });
    return { deliveries, routes };
  }, payload);
  assert.equal(result.deliveries.length, 2);
  assert.doesNotMatch(JSON.stringify(result.deliveries), /PRIVATE|codex/);
  assert.deepEqual(result.routes, []);
});

test('older service workers display only a public envelope for new push payloads', async t => {
  const legacyWorker = readFileSync(new URL('./fixtures/client-sw-v8.js', import.meta.url), 'utf8');
  const page = await createTab(await browserTest(t), legacyWorker);
  const shown = await page.evaluate(async body => {
    await pushTest(body);
    return deliveries[0];
  }, payload);
  assert.equal(shown.title, payload.title);
  assert.equal(shown.body, payload.body);
  assert.deepEqual(shown.data, {});
  assert.doesNotMatch(JSON.stringify(shown), /PRIVATE|codex/);
});

test('authenticated boot can clear only abandoned suspensions without resurrecting a binding', async t => {
  const context = await browserTest(t);
  const [owner, next] = await Promise.all([createTab(context), createTab(context)]);
  await loadIdentity([owner, next]);
  const ticket = await owner.evaluate(async binding => {
    await identity.setPushBinding(0, binding);
    return identity.suspendPushIdentity();
  }, binding);
  const recover = generation => next.evaluate(g => identity.recoverPushTransition(g), generation);
  assert.equal(await recover(ticket.generation), false);
  // Closing the tab and releasing its Web Lock are separate Chromium events.
  // Wait for the lock itself, without retrying or relaxing the recovery assertions.
  const lockName = 'nassaj-push-transition';
  assert.equal(await next.evaluate(async name =>
    (await navigator.locks.query()).held.some(lock => lock.name === name), lockName), true);
  await owner.close();
  const released = await next.waitForFunction(async name =>
    !(await navigator.locks.query()).held.some(lock => lock.name === name),
  lockName, { polling: 25, timeout: 3000 });
  await released.dispose();
  assert.equal(await recover(ticket.generation - 1), false);
  assert.equal(await recover(ticket.generation), true);
  const current = await next.evaluate(() => identity.getPushIdentity());
  assert.equal(current.binding, null);
  assert.equal(current.suspended, false);
  assert.ok(current.generation > ticket.generation);
  assert.equal(await next.evaluate(ticket => identity.finishPushTransition(ticket, true), ticket), false);
});

for (const reason of ['offline logout', 'account switch']) {
  test(reason + ' with transient IndexedDB write loss cannot expose the previous account', async t => {
    const context = await browserTest(t);
    const [owner, other] = await Promise.all([createTab(context), createTab(context)]);
    await loadIdentity([owner, other]);
    const before = await owner.evaluate(async binding => {
      await caches.open('unrelated-cache');
      const initial = await identity.getPushIdentity();
      if (!await identity.setPushBinding(initial.generation, binding)) throw Error('initial enrollment');
      return identity.getPushIdentity();
    }, binding);
    await other.evaluate(body => pushTest(body), payload);
    assert.equal(await other.evaluate(() => deliveries[0].title), 'PRIVATE');
    if (reason === 'offline logout') await context.setOffline(true);
    await owner.evaluate(async () => {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (...args) {
        const request = put.apply(this, args);
        this.transaction.abort();
        return request;
      };
      try {
        const ticket = await identity.suspendPushIdentity();
        await identity.finishPushTransition(ticket, false);
      } finally {
        IDBObjectStore.prototype.put = put;
      }
    });
    const result = await other.evaluate(async ({ payload, before }) => {
      const late = await identity.setPushBinding(before.generation, before.binding);
      await pushTest(payload);
      await clickTest(deliveries[0].data);
      const matches = await identity.matchesPushBinding(before.binding, before.generation);
      return { late, matches, last: deliveries.at(-1), routes, unrelated: await caches.has('unrelated-cache') };
    }, { payload, before });
    assert.doesNotMatch(JSON.stringify(result.last), /PRIVATE|codex/);
    assert.deepEqual(result.routes, []);
    assert.equal(result.late, false);
    assert.equal(result.matches, false);
    assert.equal(result.unrelated, true);
    await context.setOffline(false);
    const recovery = await other.evaluate(async ({ before, payload }) => {
      const recovered = await identity.recoverPushTransition(before.generation);
      const current = await identity.getPushIdentity();
      const stale = await identity.setPushBinding(before.generation, before.binding);
      const fresh = await identity.setPushBinding(current.generation, before.binding);
      await pushTest(payload);
      return { recovered, stale, fresh, initial: current.binding, title: deliveries.at(-1).title };
    }, { before, payload });
    assert.deepEqual(recovery, { recovered: true, stale: false, fresh: true, initial: null, title: 'PRIVATE' });
  });
}

test('a stored binding alone cannot authorize display or navigation without a live owner', async t => {
  const page = await createTab(await browserTest(t));
  await loadIdentity([page]);
  const observed = await page.evaluate(async ({ payload, binding }) => {
    await identity.setPushBinding((await identity.getPushIdentity()).generation, binding);
    const verified = await identity.getPushIdentity();
    window.ownerAvailable = false;
    await pushTest(payload);
    await clickTest({ ...payload.protectedPush.data, binding, generation: verified.generation });
    return { deliveries, routes };
  }, { payload, binding });
  assert.doesNotMatch(JSON.stringify(observed.deliveries), /PRIVATE|codex/);
  // With no tab open the tap opens only the app root: no session path, no content.
  assert.deepEqual(observed.routes, ['/']);
});

test('a generic notice re-alerts and tapping it opens or focuses Nassaj without content (B-2031)', async t => {
  const page = await createTab(await browserTest(t));
  const observed = await page.evaluate(async payload => {
    window.ownerAvailable = false;
    await pushTest(payload);
    await pushTest(payload);
    await clickTest(deliveries[0].data);
    const closed = { routes: [...routes], focused };
    window.ownerAvailable = true;
    await clickTest(deliveries[1].data);
    return { deliveries, closed, open: { routes, focused } };
  }, payload);
  assert.equal(observed.deliveries.length, 2);
  for (const shown of observed.deliveries) {
    assert.equal(shown.tag, 'unverified-push');
    assert.equal(shown.renotify, true);
  }
  assert.doesNotMatch(JSON.stringify(observed), /PRIVATE|codex/);
  assert.deepEqual(observed.closed, { routes: ['/'], focused: 0 });
  assert.deepEqual(observed.open, { routes: ['/'], focused: 1 });
});


test('a live tab with a stale local match still needs server ownership for delivery and click', async t => {
  const page = await createTab(await browserTest(t));
  await loadIdentity([page]);
  const result = await page.evaluate(async ({ payload, binding }) => {
    await identity.setPushBinding(0, binding);
    await pushTest(payload);
    window.serverAllows = false;
    await pushTest(payload);
    await clickTest(deliveries[0].data);
    return { deliveries, routes };
  }, { payload, binding });
  assert.equal(result.deliveries[0].title, 'PRIVATE');
  assert.doesNotMatch(JSON.stringify(result.deliveries[1]), /PRIVATE|codex/);
  assert.deepEqual(result.routes, []);
});

test('simultaneous storage failures cannot authorize an offline or rejected push when reads recover', async t => {
  const context = await browserTest(t);
  const page = await createTab(context);
  await loadIdentity([page]);
  await page.evaluate(async ({ binding, payload }) => {
    await identity.setPushBinding(0, binding);
    await pushTest(payload);
    const put = IDBObjectStore.prototype.put;
    const { setItem, removeItem } = Storage.prototype;
    Storage.prototype.setItem = Storage.prototype.removeItem = () => { throw Error('unavailable'); };
    IDBObjectStore.prototype.put = function (...args) {
      const request = put.apply(this, args);
      this.transaction.abort();
      return request;
    };
    try {
      const ticket = await identity.suspendPushIdentity();
      await identity.finishPushTransition(ticket, false);
    } finally {
      Object.assign(Storage.prototype, { setItem, removeItem });
      IDBObjectStore.prototype.put = put;
    }
  }, { binding, payload });
  assert.equal(await page.evaluate(() => deliveries[0].title), 'PRIVATE');
  await context.setOffline(true);
  await page.evaluate(body => pushTest(body), payload);
  await context.setOffline(false);
  const result = await page.evaluate(async body => {
    window.serverAllows = false;
    await pushTest(body);
    await clickTest(deliveries[0].data);
    return { next: deliveries.slice(1), routes };
  }, payload);
  assert.equal(result.next.length, 2);
  assert.doesNotMatch(JSON.stringify(result.next), /PRIVATE|codex/);
  assert.deepEqual(result.routes, []);
});
