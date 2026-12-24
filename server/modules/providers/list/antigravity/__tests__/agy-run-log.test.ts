/** B-2183: which conversations the log of one `agy -p` run names, and how long a silent run is asked. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { askWhileSilent, readAgyRunConversations } from '@/modules/providers/list/antigravity/agy-run-log.js';

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-run-log-'));
after(() => fs.rmSync(folder, { recursive: true, force: true }));

const MAIN = '21830000-0000-4000-8000-000000000001';
const PLANTED = '21830000-0000-4000-8000-000000000002';
const created = (at: string, id = MAIN) => `I1223 19:19:18.322013       1 ${at}] Created conversation ${id} (backend=BACKEND_TYPE_UNSPECIFIED)`;
const sending = (at: string, id = MAIN) => `I1223 19:19:18.322438     474 ${at}] Print mode: conversation=${id}, sending message`;

/** The ids a log with these lines names. */
async function named(...lines: string[]): Promise<string[]> {
  const file = path.join(folder, 'cli.log');
  fs.writeFileSync(file, `Log file created at: 2026/12/23 19:19:18\n${lines.join('\n')}\n`);
  return readAgyRunConversations(file);
}

test('the lines agy wrote from 1.2.2 to 1.6.3 name the conversation, once', async () => {
  for (const [first, second] of [['server.go:1177', 'session.go:168'], ['server.go:1239', 'session.go:180'],
    ['server.go:1219', 'session.go:194'], ['server.go:1432', 'session.go:221'], ['server.go:1552', 'session.go:221']]) {
    assert.deepEqual(await named(created(first), sending(second)), [MAIN], first);
    assert.deepEqual(await named(created(first)), [MAIN], `${first} alone`);
  }
  assert.deepEqual(await named(`ERROR: logging before google.Init: ${sending('printmode.go:130')}`), [MAIN], 'an older agy');
});

test('the same words in a folder, a server name or another line of the log name nothing', async () => {
  for (const line of [
    `I1223 19:19:18.322013       1 server.go:1552] Workspace /srv/x Created conversation ${PLANTED} y`,
    `E1223 19:19:18.322013       1 mcp_manager.go:88] server "x Print mode: conversation=${PLANTED}, y" failed: ENOENT`,
    `I1223 19:19:18.322013       1 mcp_manager.go:88] Created conversation ${PLANTED} y`,
    `x ${created('server.go:1552', PLANTED)}`,
    `Created conversation ${PLANTED} (a server name with a line break)`,
  ]) assert.deepEqual(await named(line, created('server.go:1552'), sending('session.go:221')), [MAIN], line);
});

test('a whole line forged behind a line break is reported beside the real one, so the caller can refuse both', async () => {
  assert.deepEqual(await named('E1223 19:19:18.3 1 mcp_manager.go:88] server a', sending('session.go:221', PLANTED),
    created('server.go:1552'), sending('session.go:221')), [PLANTED, MAIN]);
});

test('a missing log names nothing', async () => {
  assert.deepEqual(await readAgyRunConversations(path.join(folder, 'none.log')), []);
  assert.deepEqual(await readAgyRunConversations(path.join(folder, 'none', 'none.log')), []);
});

test('a silent run is asked again until it answers, at most the given number of times, and never after it ended', async () => {
  const ask = async (answerAt: number, stopAt = 0) => {
    const ended = new AbortController();
    let asked = 0;
    await askWhileSilent(async () => {
      asked += 1;
      if (asked === stopAt) ended.abort();
      return asked === answerAt;
    }, ended.signal, { everyMs: 1, times: 5 });
    return asked;
  };
  assert.deepEqual([await ask(3), await ask(99), await ask(99, 2)], [3, 5, 2]);
});
