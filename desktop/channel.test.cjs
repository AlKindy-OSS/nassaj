'use strict';

const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const test = require('node:test');

const { createChannel } = require('./channel.cjs');

const HELLO = { type: 'hello', protocol: 1, language: 'ar', elevated: false };
const settle = () => new Promise((resolve) => { setTimeout(resolve, 5); });

/** A channel whose window side is this test: `tell` writes to it, `told` holds what it sent. */
function conversation({ greet = true } = {}) {
  const [input, output] = [new PassThrough(), new PassThrough()];
  const [got, told] = [[], []];
  output.on('data', (chunk) => told.push(...String(chunk).split('\n').filter(Boolean).map((line) => JSON.parse(line))));
  const channel = createChannel({ input, output, onHello: ({ language }) => got.push(`hello ${language}`), onMessage: (message) => got.push(message), onLost: () => got.push('lost') });
  const tell = async (...messages) => {
    for (const message of messages) input.write(typeof message === 'string' ? message : `${JSON.stringify(message)}\n`);
    await settle();
  };
  return { channel, input, output, got, told, tell, ready: greet ? tell(HELLO).then(() => got.splice(0)) : null };
}

test('messages arrive whole, also when a letter or two messages share the pieces', async () => {
  const { got, input } = conversation({ greet: false });
  const owner = { type: 'create-owner', username: 'سالم', password: 'كلمة مرور طويلة\n"{}' };
  const bytes = Buffer.from(`${JSON.stringify(HELLO)}\n${JSON.stringify(owner)}\n${JSON.stringify({ type: 'closing', by: 'user', more: 1 })}\n`);
  for (const byte of bytes) input.write(Buffer.of(byte));
  await settle();
  assert.deepEqual(got, ['hello ar', owner, { type: 'closing', by: 'user', more: 1 }]);
});

test('a line outside the set ends the conversation once, and its text is never written', async (t) => {
  const errors = t.mock.method(console, 'error', () => {});
  const secret = 'example-password-1';
  for (const line of [
    'not json\n', '\n', 'null\n', '[]\n', '{"type":"constructor"}\n', `{"type":"login","password":"${secret}"}\n`,
    `{"type":"create-owner","password":"${secret}"}\n`, '{"type":"create-owner","username":1,"password":""}\n',
    '{"type":"closing","by":"me"}\n', '{"type":"answer","id":"x"}\n', `${JSON.stringify(HELLO)}\n`,
    Buffer.from([0x22, 0xff, 0x22, 10]), `\uFEFF{"type":"retry"}\n`, `{"type":"retry","x":"${'x'.repeat(1024 * 1024)}"}\n`, 'x'.repeat(1024 * 1024 + 1),
  ]) {
    const { got, ready, input } = conversation();
    await ready;
    input.write(line);
    input.write('{"type":"retry"}\n');
    input.end();
    await settle();
    assert.deepEqual(got, ['lost'], String(line).slice(0, 60));
  }
  assert.ok(!JSON.stringify(errors.mock.calls.map((call) => call.arguments)).includes(secret));
});

test('the first message must be a greeting of this protocol', async (t) => {
  t.mock.method(console, 'error', () => {});
  for (const first of [{ type: 'retry' }, { ...HELLO, protocol: 2 }, { ...HELLO, language: 'fr' }, { ...HELLO, elevated: undefined }]) {
    const { got, tell } = conversation({ greet: false });
    await tell(first);
    assert.deepEqual(got, ['lost']);
  }
});

const question = (title) => ({ title, text: 'x', buttons: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }], default: 'yes', cancel: 'no' });

test('questions come one after the other, each with its own answer', async () => {
  const { channel, told, tell, ready } = conversation();
  await ready;
  const answers = [channel.ask(question('one')), channel.ask(question('two'))];
  await settle();
  assert.deepEqual(told.map(({ title }) => title), ['one']);
  assert.deepEqual(told[0], { type: 'ask', id: told[0].id, ...question('one') });
  await tell({ type: 'answer', id: 'unknown', choice: 'yes' }, { type: 'answer', id: told[0].id, choice: 'yes' });
  assert.deepEqual(told.map(({ title }) => title), ['one', 'two']);
  await tell({ type: 'answer', id: told[1].id, choice: 'no' });
  assert.deepEqual(await Promise.all(answers), ['yes', 'no']);
});

test('an answer that no button has is a defect', async (t) => {
  t.mock.method(console, 'error', () => {});
  const { channel, told, tell, got, ready } = conversation();
  await ready;
  void channel.ask(question('one'));
  await settle();
  await tell({ type: 'answer', id: told[0].id, choice: 'open' });
  assert.deepEqual(got, ['lost']);
});

test('a notification reports its click once', async () => {
  const { channel, told, tell, ready } = conversation();
  await ready;
  let clicks = 0;
  channel.notify({ title: 'Nassaj', text: 'ready' }, () => { clicks += 1; });
  await settle();
  const click = { type: 'answer', id: told[0].id, choice: 'open' };
  await tell(click, click);
  assert.equal(clicks, 1);
  assert.deepEqual(told, [{ type: 'notify', id: click.id, title: 'Nassaj', text: 'ready' }]);
});

test('after "quit" only "preparing" follows, and a question is answered with its safe choice', async () => {
  const { channel, told, ready } = conversation();
  await ready;
  channel.send('quit');
  channel.send('quit');
  channel.send('screen', { state: { name: 'starting' } });
  channel.send('preparing', { reason: null });
  assert.equal(await channel.ask(question('late')), 'no');
  await channel.flush();
  await settle();
  assert.deepEqual(told, [{ type: 'quit' }, { type: 'preparing', reason: null }]);
});
