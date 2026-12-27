/**
 * ADR-280 R1b — the relay's tools for a harness that is not Claude, over the real loopback
 * MCP endpoint, the real intake and list code and a migrated database. The caller here is a
 * plain HTTP client: it does what a Codex process does, and what a forger would try.
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import test, { after, afterEach, before } from 'node:test';

import { getConnection, peerMessagesDb, projectsDb, sessionsDb } from '@/modules/database/index.js';

import { createPeerDeliveryTurn } from '../peer-run.js';
import { resetPeerRelayForTests } from '../peer-relay.service.js';
import { openRelayProcess, RELAY_ENROLMENT_TTL_MS, RELAY_REQUESTS_PER_MINUTE, type RelayProcess } from '../relay-run-token.js';
import { RELAY_MCP_BODY_MAX_BYTES, stopRelayMcpListener } from '../relay-mcp.js';
import {
  armCrossHarnessRelay, attachRelayToRun, type RelayRunAttachment, type RelayRunInput,
} from '../relay-run-attach.js';

import { createPeerWorld, type PeerWorld } from './peer-world.test.fixture.js';

let world: PeerWorld;
const open: RelayRunAttachment[] = [];

before(async () => {
  world = await createPeerWorld();
  sessionsDb.createSession('codex-1', 'codex', `${world.root}/project`, 'Codex work');
  resetPeerRelayForTests({ canReadSession: () => true });
  armCrossHarnessRelay({});
});
afterEach(() => { for (const relay of open.splice(0)) relay.end(); });
after(async () => { armCrossHarnessRelay(null); await stopRelayMcpListener(); await world.close(); });

/** A Codex turn of alice's in session codex-1. */
async function run(overrides: Partial<RelayRunInput> = {}): Promise<RelayRunAttachment> {
  const relay = await attachRelayToRun({
    userId: world.alice, sessionId: 'codex-1', permissionMode: 'bypassPermissions', cwd: `${world.root}/project`,
    delivery: null, foreignSenders: () => [], signal: new AbortController().signal, ...overrides,
  });
  assert.ok(relay);
  open.push(relay);
  return relay;
}

type Reply = { status: number; body: string };

/** One raw POST; every header can be forged. */
function post(relay: { url: string; token: string }, body: string, headers: Record<string, string> = {}, method = 'POST'): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request(relay.url, { method, headers: {
      Authorization: `Bearer ${relay.token}`, 'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream', ...headers,
    } }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text }));
    });
    req.on('error', reject);
    req.end(method === 'POST' ? body : undefined);
  });
}

const rpc = (method: string, params: object = {}) => JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });

async function callTool(relay: RelayRunAttachment, name: string, args: object): Promise<{ text: string; isError: boolean }> {
  const reply = await post(relay, rpc('tools/call', { name, arguments: args }));
  assert.equal(reply.status, 200, reply.body);
  const { result } = JSON.parse(reply.body);
  return { text: result.content[0].text, isError: result.isError === true };
}

const lastRow = (sessionId: string) => peerMessagesDb.listForSession(sessionId, 1)[0];

const FIVE = ['list_sessions', 'send_message', 'set_reminder', 'list_reminders', 'cancel_reminder'];

test('only the authenticated first list marks this grant ready, and only active grants report listener loss', async () => {
  const events: string[] = [];
  const relay = await run({ onReady: () => events.push('ready'), onLost: () => events.push('lost') });
  const other = await run({ onLost: () => events.push('other') });
  await post(other, rpc('tools/list'));
  await post(relay, rpc('tools/list'), { Authorization: 'Bearer invalid' });
  await post(relay, rpc('tools/list', { cursor: 1 }));
  assert.deepEqual(events, []);
  await post(relay, rpc('tools/list'));
  await post(relay, rpc('tools/list'));
  assert.deepEqual(events, ['ready']);
  other.end();
  await stopRelayMcpListener();
  assert.deepEqual(events, ['ready', 'lost']);
  assert.equal(relay.peerRun(), null);
  assert.equal((await post({ ...relay, url: (await run()).url }, rpc('tools/list'))).status, 401);
});

test('offers exactly five tools, with their own names', async () => {
  const relay = await run();
  const reply = await post(relay, rpc('tools/list'));
  const { tools } = JSON.parse(reply.body).result;
  assert.deepEqual(tools.map((tool: { name: string }) => tool.name), FIVE);
  assert.deepEqual(relay.toolNames, FIVE);
});

test('lists the sessions the member may write to, never itself, and names its own tools', async () => {
  const { text, isError } = await callTool(await run(), 'list_sessions', {});
  assert.equal(isError, false);
  assert.match(text, /- nassaj:sess-b \| "Beta"/u);
  assert.doesNotMatch(text, /nassaj:codex-1/u);
  assert.match(text, /send_message to "nassaj:<id>"/u);
  assert.doesNotMatch(text, /ListAgents|SendMessage/u);
  const names = getConnection().prepare('UPDATE projects SET custom_project_name = ?');
  names.run('SendMessage to ListAgents');
  try {
    const named = await callTool(await run(), 'list_sessions', {});
    assert.match(named.text, /^Current project "SendMessage to ListAgents":/mu, 'a name people chose is never rewritten');
  } finally {
    names.run('Alpha project');
  }
  const bad = await callTool(await run(), 'list_sessions', { cursor: 'x' });
  assert.match(bad.text, /call list_sessions without a cursor/u);
});

test('a send becomes a row whose sender, member and hop come from the run; a forged sender changes nothing', async () => {
  const relay = await run();
  const { text, isError } = await callTool(relay, 'send_message', {
    to: 'nassaj:sess-b', message: 'please review', summary: 'review', from: 'nassaj:sess-c', from_session_id: 'sess-c',
    from_user_id: world.bob, hop: 0, from_agent_id: 'nassaj-auto-reply', permission_mode: 'plan',
  });
  assert.equal(isError, false, text);
  const row = lastRow('sess-b')!;
  assert.deepEqual([row.from_session_id, row.from_user_id, row.hop, row.from_agent_id, row.from_mode, row.body, row.state],
    ['codex-1', world.alice, 1, null, 'bypass', 'please review', 'queued']);
});

test('refusals are errors for the model and leave no row: unknown address, own agent words, empty text, itself', async () => {
  const relay = await run();
  const before = peerMessagesDb.listForSession('codex-1', 200).length;
  for (const input of [{ to: 'main', message: 'x' }, { to: 'a0123456789abcdef', message: 'x' }, { to: 'nobody', message: 'x' },
    { to: 'uds:/run/x.sock', message: 'x' }, { to: 'nassaj:sess-b', message: '  ' }, { to: 'nassaj:codex-1', message: 'x' },
    { to: 'nassaj:sess-b' }, { message: 'x' }, { to: 7, message: {} }]) {
    const { text, isError } = await callTool(relay, 'send_message', input);
    assert.equal(isError, true, JSON.stringify(input));
    assert.doesNotMatch(text, /ListAgents|SendMessage|SUCCESS/u);
  }
  assert.equal(peerMessagesDb.listForSession('codex-1', 200).length, before);
});

test('hop: a run woken at hop 3 sends hop 4; at hop 4 it is refused', async () => {
  const delivery = (hop: number) => ({ hop, chainId: 'pc_x', peerMessageId: 'pm_x' }) as RelayRunInput['delivery'];
  await callTool(await run({ delivery: delivery(3) }), 'send_message', { to: 'Gamma', message: 'hop four' });
  assert.deepEqual([lastRow('sess-c')!.hop, lastRow('sess-c')!.chain_id, lastRow('sess-c')!.parent_id], [4, 'pc_x', 'pm_x']);
  const refused = await callTool(await run({ delivery: delivery(4) }), 'send_message', { to: 'Gamma', message: 'hop five' });
  assert.match(refused.text, /hop limit/u);
  assert.equal(refused.isError, true);
});

test('loop guard: the seventh message to one session within ten minutes is refused', async () => {
  const relay = await run();
  const texts: string[] = [];
  for (let i = 0; i < 7; i++) texts.push((await callTool(relay, 'send_message', { to: 'nassaj:sess-a', message: `m${i}` })).text);
  assert.ok(texts.slice(0, 6).every((text) => text.startsWith('SUCCESS')), texts.join('\n'));
  assert.match(texts[6]!, /loop guard/u);
});

test('the members behind a run: every steering member needs the write right, the latest is the sender', async () => {
  let foreign: number[] = [];
  const relay = await run({ foreignSenders: () => foreign });
  foreign = [world.bob];
  resetPeerRelayForTests({ canReadSession: (_id, userId) => userId === world.bob });
  assert.equal((await callTool(relay, 'send_message', { to: 'nassaj:sess-c', message: 'x' })).isError, true);
  resetPeerRelayForTests({ canReadSession: () => true });
  assert.equal((await callTool(relay, 'send_message', { to: 'nassaj:sess-c', message: 'steered' })).isError, false);
  assert.deepEqual([lastRow('sess-c')!.body, lastRow('sess-c')!.from_user_id], ['steered', world.bob]);
});

test('token: ended, aborted, wrong and missing tokens are refused; two runs never share one', async () => {
  const [first, second] = [await run(), await run({ sessionId: 'sess-a' })];
  assert.notEqual(first.token, second.token);
  first.end();
  assert.equal((await post(first, rpc('tools/list'))).status, 401);
  assert.equal((await post(second, rpc('tools/list'))).status, 200, 'the other run goes on');
  const abort = new AbortController();
  const third = await run({ signal: abort.signal });
  abort.abort();
  assert.equal((await post(third, rpc('tools/list'))).status, 401, 'Stop revokes at once');
  assert.equal((await post({ url: second.url, token: `${second.token}x` }, rpc('tools/list'))).status, 401);
  assert.equal((await post(second, rpc('tools/list'), { Authorization: '' })).status, 401);
});

test('a new conversation cannot send before its session is known, then sends as that session', async () => {
  const relay = await run({ sessionId: null });
  assert.match((await callTool(relay, 'send_message', { to: 'nassaj:sess-c', message: 'early' })).text, /no id yet/u);
  relay.bindSession('codex-1');
  relay.bindSession('sess-a');
  await callTool(relay, 'send_message', { to: 'nassaj:sess-c', message: 'bound once' });
  assert.deepEqual([lastRow('sess-c')!.body, lastRow('sess-c')!.from_session_id], ['bound once', 'codex-1']);
});

test('endpoint: loopback only, exact Host, no Origin, POST /mcp only, bounded body, JSON only', async () => {
  const relay = await run();
  assert.equal(new URL(relay.url).hostname, '127.0.0.1');
  const status = async (...args: Parameters<typeof post>) => (await post(...args)).status;
  assert.equal(await status(relay, rpc('tools/list'), { Host: 'nassaj.example' }), 403);
  assert.equal(await status(relay, rpc('tools/list'), { Host: `localhost:${new URL(relay.url).port}` }), 403);
  assert.equal(await status(relay, rpc('tools/list'), { Origin: 'http://127.0.0.1:3004' }), 403);
  assert.equal(await status(relay, '', {}, 'GET'), 405);
  assert.equal(await status({ ...relay, url: relay.url.replace('/mcp', '/api') }, rpc('tools/list')), 404);
  assert.equal(await status(relay, 'x'.repeat(RELAY_MCP_BODY_MAX_BYTES + 1)), 413);
  assert.equal(await status(relay, '{nope'), 400);
});

test('rate limit: per token, so a busy run does not block another', async () => {
  const [busy, other] = [await run(), await run()];
  let last = 200;
  for (let i = 0; i <= RELAY_REQUESTS_PER_MINUTE; i++) last = (await post(busy, rpc('ping'))).status;
  assert.equal(last, 429);
  assert.equal((await post(other, rpc('ping'))).status, 200);
});

/** The answer to an enrolment with this secret. */
async function enrol(url: string, secret: string, headers: Record<string, string> = {}): Promise<Reply & { token?: string }> {
  const reply = await post({ url: url.replace('/mcp', '/enrol'), token: secret }, '{}', headers);
  return { ...reply, ...(reply.status === 200 ? JSON.parse(reply.body) as { token: string } : {}) };
}
const replays = () => (getConnection().prepare("SELECT user_id, metadata FROM audit_log WHERE action = 'peer_relay_enrolment_replayed'")
  .all() as Array<{ user_id: number; metadata: string }>);

async function enrolled(process: RelayProcess = openRelayProcess()) {
  const relay = await run({ process });
  const { token } = await enrol(relay.url, process.enrolmentSecret);
  assert.match(token ?? '', /^nprt_/u);
  return { process, relay, mine: { url: relay.url, token: token! } };
}

test('enrolment: the secret buys one token for the run; the attachment itself carries none', async () => {
  const { relay, mine, process } = await enrolled();
  assert.equal(relay.token, '');
  assert.equal((await callTool({ ...relay, ...mine }, 'send_message', { to: 'nassaj:sess-c', message: 'enrolled' })).isError, false);
  assert.equal(lastRow('sess-c')!.from_session_id, 'codex-1');
  assert.equal((await post({ ...mine, token: process.enrolmentSecret }, rpc('tools/list'))).status, 401, 'the secret is not a token');
  assert.deepEqual(replays(), []);
});

test('enrolment: a second presentation ends the token already issued, for good, and is audited without the secret', async () => {
  const { relay, mine, process } = await enrolled();
  assert.equal((await enrol(relay.url, process.enrolmentSecret)).status, 401);
  assert.equal((await post(mine, rpc('tools/list'))).status, 401);
  assert.equal((await enrol(relay.url, process.enrolmentSecret)).status, 401);
  await run({ process });
  assert.equal((await post(mine, rpc('tools/list'))).status, 401, 'nor does a later turn of the process bring it back');
  assert.deepEqual(replays().map((row) => [row.user_id, JSON.parse(row.metadata)]), [[world.alice, { sessionId: 'codex-1' }]]);
});

test('enrolment: an unused secret expires after a minute; closed, unknown and missing ones buy nothing', async (t) => {
  const { url } = await run();
  const now = Date.now();
  const [expired, inTime, closed] = [openRelayProcess(now - RELAY_ENROLMENT_TTL_MS), openRelayProcess(now - RELAY_ENROLMENT_TTL_MS + 30_000), openRelayProcess()];
  t.after(() => inTime.close());
  closed.close();
  assert.equal(RELAY_ENROLMENT_TTL_MS, 60_000);
  for (const secret of [expired.enrolmentSecret, expired.enrolmentSecret, closed.enrolmentSecret, 'npre_x', '']) assert.equal((await enrol(url, secret)).status, 401);
  assert.equal((await enrol(url, inTime.enrolmentSecret)).status, 200);
  assert.equal(replays().length, 1, 'none of these is a replay');
});

test('enrolment: same Host, Origin and method rules as the tools', async () => {
  const process = openRelayProcess();
  const { url } = await run({ process });
  assert.equal((await enrol(url, process.enrolmentSecret, { Host: 'nassaj.example' })).status, 403);
  assert.equal((await enrol(url, process.enrolmentSecret, { Origin: 'http://127.0.0.1:3004' })).status, 403);
  assert.equal((await post({ url: url.replace('/mcp', '/enrol'), token: process.enrolmentSecret }, '', {}, 'GET')).status, 405);
  assert.equal((await enrol(url, process.enrolmentSecret)).status, 200, 'refused requests spent nothing');
  process.close();
});

test('a process between turns is refused; its next turn acts as that turn; a closed one is over', async () => {
  const { relay, mine, process } = await enrolled();
  relay.end();
  assert.equal((await post(mine, rpc('tools/list'))).status, 401);
  const next = await run({ process, sessionId: 'sess-a' });
  relay.end();
  await callTool({ ...next, ...mine }, 'send_message', { to: 'nassaj:sess-c', message: 'next turn' });
  assert.equal(lastRow('sess-c')!.from_session_id, 'sess-a', 'the ended turn no longer touches it');
  process.close();
  assert.equal((await post(mine, rpc('tools/list'))).status, 401);
});

test('beforeCall runs before the tool, so a session found just then is the sender; its failure is a refusal', async () => {
  const relay: RelayRunAttachment = await run({ sessionId: null, beforeCall: async () => relay.bindSession('codex-1') });
  await callTool(relay, 'send_message', { to: 'nassaj:sess-c', message: 'found in time' });
  assert.deepEqual([lastRow('sess-c')!.body, lastRow('sess-c')!.from_session_id], ['found in time', 'codex-1']);
  const broken = await run({ beforeCall: async () => { throw new Error('disk'); } });
  assert.equal((await callTool(broken, 'list_sessions', {})).isError, true);
});

test('ADR-280 R5: a one-member node offers the tools too, and a member joining or leaving mid-run changes nothing', async () => {
  let members = 1;
  resetPeerRelayForTests({ canReadSession: () => true, activeMemberCount: () => members });
  try {
    const relay = await run({ sessionId: 'sess-a' });
    for (const [count, message] of [[1, 'alone'], [2, 'a member joined'], [1, 'and left']] as const) {
      members = count;
      assert.equal((await callTool(relay, 'send_message', { to: 'nassaj:sess-e', message })).isError, false);
      assert.deepEqual([lastRow('sess-e')!.body, lastRow('sess-e')!.from_session_id], [message, 'sess-a']);
    }
  } finally {
    resetPeerRelayForTests({ canReadSession: () => true });
  }
});

test('nothing is attached: switch off, no member, or a server that never armed it', async () => {
  const attach = (userId: number | null) => attachRelayToRun({ userId, sessionId: 'codex-1', permissionMode: 'default', cwd: null,
    delivery: null, foreignSenders: () => [], signal: new AbortController().signal });
  assert.equal(await attach(null), null);
  await stopRelayMcpListener();
  armCrossHarnessRelay({ NASSAJ_PEER_RELAY_CROSS_HARNESS: '0' });
  assert.equal(await attach(world.alice), null);
  armCrossHarnessRelay(null);
  assert.equal(await attach(world.alice), null);
  armCrossHarnessRelay({});
  assert.ok(await run(), 'and the listener starts again after a stop');
});

test('ADR-281: the run\'s member sets, lists and cancels a reminder; nothing in the call names another member', async () => {
  projectsDb.createProjectPath(`${world.root}/project`, 'Relay project', world.alice);
  const relay = await run();
  const told = JSON.parse((await post(relay, rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'c', version: '1' } }))).body);
  assert.match(told.result.instructions, /uses set_reminder/u);
  const forged = await callTool(relay, 'set_reminder', { text: 'x', in_minutes: 60, user_id: world.bob });
  assert.match(forged.text, /^refused: set_reminder takes only text, in_minutes, time, date/u);
  assert.equal(getConnection().prepare('SELECT COUNT(*) FROM reminders').pluck().get(), 0);
  const set = await callTool(relay, 'set_reminder', { text: 'review the contract', in_minutes: 60 });
  const id = Number(/^Reminder (\d+) set for/u.exec(set.text)?.[1]);
  assert.ok(id, set.text);
  const row = getConnection().prepare('SELECT user_id, origin_project FROM reminders WHERE id = ?').get(id) as { user_id: number; origin_project: string };
  assert.deepEqual([row.user_id, row.origin_project], [world.alice, projectsDb.getProjectPath(`${world.root}/project`)!.project_id]);
  const bobs = await run({ userId: world.bob, sessionId: null });
  assert.match((await callTool(bobs, 'cancel_reminder', { id })).text, /^refused: no reminder/u);
  assert.match((await callTool(relay, 'list_reminders', {})).text, /review the contract/u);
  assert.match((await callTool(relay, 'cancel_reminder', { id })).text, /cancelled/u);
});

test('ADR-281: a turn another session woke, or another member wrote into, cannot touch reminders', async () => {
  const count = () => getConnection().prepare('SELECT COUNT(*) FROM reminders').pluck().get();
  const before = count();
  const delivery = createPeerDeliveryTurn({ peerMessageId: 'pm_r', chainId: 'pc_r', hop: 1, ref: 'R', fromMode: 'bypass', wrapped: 'w', onResult: () => undefined });
  const unreadable = () => { throw new Error('gone'); };
  for (const overrides of [{ delivery }, { foreignSenders: () => [world.bob] }, { foreignSenders: unreadable }]) {
    const relay = await run(overrides);
    for (const [name, args] of [['set_reminder', { text: 'x', in_minutes: 1 }], ['list_reminders', {}], ['cancel_reminder', { id: 1 }]] as const) {
      const { text, isError } = await callTool(relay, name, args);
      assert.equal(isError, true);
      assert.match(text, /^refused: another session or member .* ask again after this turn ends/u);
    }
  }
  const own = await run({ foreignSenders: () => [world.alice] });
  assert.equal((await callTool(own, 'list_reminders', {})).isError, false, 'the member\'s own steer is not another writer');
  assert.equal(count(), before);
});

test('a duplicate helper revokes the process and notifies its active turn exactly once', async () => {
  const process = openRelayProcess();
  let notices = 0;
  const relay = await run({ process, onLost: () => { notices++; } });
  assert.equal((await enrol(relay.url, process.enrolmentSecret)).status, 200);
  for (let i = 0; i < 2; i++) assert.equal((await enrol(relay.url, process.enrolmentSecret)).status, 401);
  assert.equal(notices, 1);
  assert.equal(relay.peerRun(), null);
});
