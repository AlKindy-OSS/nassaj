/** The parts of the Windows update tests that Linux can show: their network, the list of results and the judgement of an order. */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { createFeed } from './feed.cjs';
import { assertOrder, laterVersion, readFacts } from './windows-updates-computer.mjs';
import { notesOfStart } from './window/test/session.mjs';
import { startConnection, startFeed, startPatientModel, turnOf } from './windows-updates-network.mjs';
import { createResults, EXIT, repeat, selectGroups, Unproven } from './windows-updates-results.mjs';
import { PARTS } from './windows-updates-scenarios.mjs';

function folderOf(t) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj-updates-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  return folder;
}

test('the feed gives the launcher a checked file, a spoiled one never, and the right one after it was mended', async (t) => {
  const folder = folderOf(t);
  const installer = path.join(folder, 'new.exe');
  fs.writeFileSync(installer, 'MZ the new version');
  const feed = await startFeed({ port: 0 });
  t.after(feed.close);
  const check = () => createFeed({ address: feed.address, testBuild: true, version: '2.4.8', folder: path.join(folder, 'updates'), log: () => {} }).check();
  assert.equal(await check(), null, 'nothing is offered before the test says so');
  feed.offer('2.4.0.9', installer);
  feed.spoil();
  await assert.rejects(check(), /not the published file/);
  assert.equal(feed.downloads(), 1);
  feed.mend();
  const found = await check();
  assert.equal(found.version, '2.4.0.9');
  assert.equal(fs.readFileSync(found.file, 'utf8'), 'MZ the new version');
  assert.equal(feed.downloads(), 1);
  feed.offer(null);
  assert.equal(await check(), null);
});

test('the connection refuses until it is opened, then passes everything on', async (t) => {
  const target = http.createServer((_, response) => response.end('reached')).listen(0, '127.0.0.1');
  await once(target, 'listening');
  const connection = await startConnection();
  t.after(() => { connection.close(); target.closeAllConnections(); target.close(); });
  const connect = async () => {
    const request = http.request(connection.address, { method: 'CONNECT', path: `127.0.0.1:${target.address().port}` }).end();
    const [response, socket] = await once(request, 'connect');
    if (response.statusCode !== 200) return response.statusCode;
    socket.write('GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
    let text = '';
    for await (const chunk of socket) text += chunk;
    return text.split('\r\n\r\n')[1];
  };
  assert.equal(await connect(), 503);
  assert.equal(connection.refused(), 1);
  connection.open();
  assert.match(await connect(), /reached/);
  assert.equal(connection.refused(), 1);
});

test('the model answers for as long as the test wants, and names the turn it answers', async (t) => {
  const model = await startPatientModel('m', { port: 0, everyMs: 10 });
  t.after(model.close);
  const ask = (messages, tools = [{}]) => fetch(`${model.url}/v1/messages`, { method: 'POST', body: JSON.stringify({ messages, tools }) });
  const response = await ask([{ role: 'user', content: 'run-old1' }, { role: 'assistant', content: 'end-old1' }, { role: 'user', content: 'run-new2' }]);
  let text = '';
  let released = false;
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    text += chunk;
    if (!released && text.includes('part-new2-5')) {
      assert.ok(!text.includes('end-new2'), 'it ended before the test said so');
      released = true;
      model.release('new2');
    }
  }
  assert.match(text, /end-new2.*message_stop/s);
  assert.match(await (await ask([{ role: 'user', content: 'run-new3' }], [])).text(), /done/, 'a request for a title is no turn');
  assert.equal(turnOf({ messages: [{ role: 'user', content: 'hello' }] }), null);
});

test('only a run in which every announced check passed is green', async () => {
  const lines = [];
  const create = (names) => createResults(names, { secrets: ['geheim'], print: (line) => lines.push(line), summary: '' });
  const green = create(['a']);
  assert.equal(await green.check('a', () => 'shown with geheim'), true);
  assert.equal(green.finish(), 0);

  const missing = create(['a', 'b']);
  await missing.check('a', () => 'shown');
  assert.equal(missing.finish(), EXIT.unproven);
  assert.ok(lines.includes('::error::unproven: b'));

  const told = create(['a']);
  assert.equal(await told.check('a', () => { throw new Unproven('no such place here'); }), false);
  assert.equal(told.finish(), EXIT.unproven);

  const failed = create(['a', 'b']);
  assert.equal(await failed.check('a', () => { throw new Error('wrong | geheim'); }), false);
  assert.equal(failed.finish(), EXIT.fail);

  const broken = create(['a']);
  await broken.check('a', () => 'shown');
  broken.breakOff('the part', 'lost geheim');
  assert.equal(broken.finish(), EXIT.unproven);
  await assert.rejects(failed.check('c', () => ''), /not announced/);
  assert.throws(() => create([]).finish(), /No check/);
  assert.ok(!lines.join('\n').includes('geheim'));
});

test('a run without a single round fails, and one bad round spoils the others', async () => {
  for (const times of ['0', '-1', '1.5', '', 'x']) {
    let rounds = 0;
    await assert.rejects(repeat(times, async () => { rounds += 1; return 0; }), /whole number of at least 1/);
    assert.equal(rounds, 0);
  }
  const codes = [0, 1, 0];
  assert.equal(await repeat('3', async () => codes.shift()), 1);
  assert.equal(codes.length, 0);
});

test('parts are chosen by name, and a wrong name is refused', () => {
  const groups = { one: 1, two: 2, three: 3 };
  assert.deepEqual(selectGroups(groups, 'three,one'), { one: 1, three: 3 });
  assert.equal(selectGroups(groups, undefined), groups);
  assert.throws(() => selectGroups(groups, 'one,four'), /four.*one, two, three/);
});

test('every part announces exactly the checks that it runs', () => {
  for (const [name, { run, checks }] of Object.entries(PARTS)) {
    assert.deepEqual([...run.toString().matchAll(/ check\('([^']+)'/g)].map(([, check]) => check), checks, name);
  }
});

test('an update is in order only when the server ended by itself, first, and stayed away', () => {
  const good = { server: 7, serverCode: 0, gapMs: 120, wal: 0, restarted: 0, installerCode: 0, seconds: 30 };
  assert.match(assertOrder(good), /120 ms/);
  for (const [change, message] of [
    [{ server: null }, /no server/], [{ gapMs: -5 }, /before the server/], [{ gapMs: null }, /before the server/], [{ serverCode: 1 }, /by itself/],
    [{ wal: 4096 }, /unfinished/], [{ restarted: 1 }, /started again/], [{ installerCode: 2 }, /installer/],
  ]) assert.throws(() => assertOrder({ ...good, ...change }), message);
  assert.throws(() => assertOrder({ ...good, serverCode: null }), Unproven, 'an exit code that Windows did not tell is no success');
});

test('a time that cannot be proves nothing', () => {
  const good = { gapMs: 120, seconds: 30 };
  assert.deepEqual(readFacts(JSON.stringify(good)), good);
  assert.equal(readFacts('{"gapMs":null,"seconds":30}').gapMs, null);
  for (const change of [{ seconds: -13442655856 }, { seconds: null }, { seconds: 13442655856 }, { gapMs: 13442655856000 }]) {
    assert.throws(() => readFacts(JSON.stringify({ ...good, ...change })), Unproven);
  }
});

test('a program is not taken for an ended one with the same process id', () => {
  const at = (second) => `2026-12-25T11:39:0${second}.000Z`;
  const notes = [{ pid: 7000, at: at(1), what: 'notification-sent' }, { pid: 7000, at: at(3), what: 'started' }, { pid: 12, at: at(4), what: 'started' }];
  assert.deepEqual(notesOfStart(notes, { pid: 7000, since: Date.parse(at(2)) }), [notes[1]]);
});

test('a later version keeps the form that Windows can order', () => {
  assert.equal(laterVersion('2.4.0.8', 3), '2.4.0.11');
  assert.throws(() => laterVersion('2.4.0.998', 5), /Windows form/);
});
