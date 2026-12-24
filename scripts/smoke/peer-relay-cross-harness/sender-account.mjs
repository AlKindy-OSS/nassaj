/**
 * T-2276 — a relayed message runs on its sender's account, on the real Claude and Codex CLIs.
 *
 * Owner (1) and member (2) share one project; each has sessions and made-up logins of their own. The
 * member's session messages the owner's sessions. Whose account a turn ran on is what the scripted
 * vendor saw: the login each request carried, and the config directory of the CLI process.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { PEER_OPEN } from './models.mjs';

const OWNER = '1';
const MEMBER = '2';
const claudeLogin = (id) => `Bearer made-up-token-${id}`;
const codexLogin = (id) => `Bearer made-up-key-${id}`;

/** CLAUDE_CONFIG_DIR of every Claude process now resuming `sessionId`. */
function configDirsOf(sessionId) {
  return fs.readdirSync('/proc').filter((pid) => /^\d+$/u.test(pid)).flatMap((pid) => {
    try {
      const args = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
      if (!args.includes(sessionId)) return [];
      const env = fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0');
      return env.filter((entry) => entry.startsWith('CLAUDE_CONFIG_DIR=')).map((entry) => entry.slice('CLAUDE_CONFIG_DIR='.length));
    } catch { return []; }
  });
}

/** The logins of the requests a relayed message caused in `vendor`. */
const loginsFor = (models, vendor, question) => [...new Set(models.log.filter((entry) => entry.model === vendor
  && entry.text.includes(PEER_OPEN) && entry.text.includes(question)).map((entry) => entry.account))];

function facts({ query }, sessionId) {
  const [session] = query('SELECT jsonl_path, project_path FROM sessions WHERE session_id = ?', sessionId);
  const people = query('SELECT user_id, role, attribution FROM session_participants WHERE session_id = ? ORDER BY user_id', sessionId);
  return { file: session.jsonl_path, people };
}

const OWNER_ROW = { user_id: 1, role: 'owner', attribution: 'spawn' };
const MEMBER_ROW = { user_id: 2, role: 'participant', attribution: 'shared_write' };

/** The member's Claude asks the owner's Claude; the owner's session stays the owner's. */
async function claudeToClaude(kit, { mine, theirs, token }) {
  const { models, memberTurn, delivered, arrivals, query, sleep, say, memberTree } = kit;
  const before = facts(kit, theirs);
  assert.deepEqual(before.people, [OWNER_ROW]);
  await memberTurn(token, 'claude', `TELL ${theirs} QUESTION one, SLOWLY, ANSWER WITH TOOL`, mine);
  for (let i = 0; loginsFor(models, 'claude', 'QUESTION one').length === 0; i++) {
    assert.ok(i < 240, `the question did not reach the session: ${JSON.stringify(query('SELECT state, cause FROM peer_messages'))}`);
    await sleep(250);
  }
  const dirs = configDirsOf(theirs);
  say(`EVIDENCE CLI processes resuming ${theirs}: CLAUDE_CONFIG_DIR=${JSON.stringify([...new Set(dirs)])}`);
  assert.deepEqual([...new Set(dirs)], [path.join(memberTree(MEMBER), '.claude')], 'the member\'s own config directory');
  models.letGo();
  const row = await delivered('QUESTION one, SLOWLY, ANSWER WITH TOOL', theirs);
  const reply = await delivered('TOOL ANSWER one', mine);
  const logins = loginsFor(models, 'claude', 'QUESTION one');
  say(`EVIDENCE logins the model saw for the relayed turn: ${JSON.stringify(logins)}`);
  assert.deepEqual(logins, [claudeLogin(MEMBER)]);
  const after = facts(kit, theirs);
  assert.equal(after.file, before.file, 'the recorded transcript did not move');
  assert.deepEqual([arrivals(row), arrivals(reply)], [1, 1]);
  assert.deepEqual(after.people, [OWNER_ROW, MEMBER_ROW], 'the owner is still the owner');
  const audits = query("SELECT user_id, metadata FROM audit_log WHERE action = 'shared_write_turn'");
  say(`EVIDENCE ownership ${JSON.stringify(after.people)}; transcript ${path.relative(memberTree(''), after.file)}; bridge audit ${JSON.stringify(audits)}`);
  assert.ok(audits.some((audit) => audit.user_id === 2 && JSON.parse(audit.metadata).sessionId === theirs), 'the resume bridge ran for the member');
  say('PASS Claude -> another member\'s Claude: on the sender\'s account, in the same transcript, and its tool answer came back');
}

/** The owner continues after the member's relayed turn: one conversation, his own login. */
async function ownerContinues({ models, memberTurn, say }, { theirs, ownerToken }) {
  await memberTurn(ownerToken, 'claude', 'and now me again', theirs);
  const last = models.log.findLast((entry) => entry.model === 'claude' && entry.text.includes('and now me again'));
  assert.equal(last.account, claudeLogin(OWNER));
  assert.ok(last.questions.includes('QUESTION one'), 'his request holds the relayed exchange');
  say('PASS the owner continued the same conversation on his own account');
}

/** The member's Claude asks the owner's Codex; its answer comes back by itself. */
async function claudeToCodex(kit, { mine, codex, token }) {
  const { models, memberTurn, delivered, arrivals, query, say } = kit;
  const before = facts(kit, codex);
  await memberTurn(token, 'claude', `TELL ${codex} QUESTION two`, mine);
  const row = await delivered('QUESTION two', codex);
  await delivered('PLAIN ANSWER two', mine);
  const logins = loginsFor(models, 'codex', 'QUESTION two');
  const after = facts(kit, codex);
  say(`EVIDENCE Codex logins ${JSON.stringify(logins)}; ownership ${JSON.stringify(after.people)}`);
  assert.deepEqual(logins, [codexLogin(MEMBER)]);
  assert.equal(after.file, before.file);
  assert.equal(arrivals(row), 1);
  assert.deepEqual(after.people, [OWNER_ROW, MEMBER_ROW]);
  assert.equal(query("SELECT 1 FROM sessions WHERE provider = 'codex'").length, 1, 'no copy of the chat was made');
  say('PASS Claude -> another member\'s Codex: on the sender\'s account, in the same rollout, and its answer came back');
}

/** The recorded session total grows by each turn's own cost, and a relayed turn is charged its own, while accounts alternate. */
async function costsAlternate({ memberTurn, delivered, query, say }, { mine, theirs, token, ownerToken }) {
  const total = () => query('SELECT total_cost_usd AS usd FROM peer_session_cost_totals WHERE session_id = ?', theirs)[0].usd;
  const near = (actual, expected, what) => assert.ok(Math.abs(actual - expected) < expected * 0.05, `${what}: ${actual}, expected ${expected}`);
  const start = total();
  await memberTurn(ownerToken, 'claude', 'HELLO again', theirs);
  const turn = total() - start; // one scripted request, as every turn below
  let last = total();
  for (const word of ['three', 'four']) {
    await memberTurn(token, 'claude', `TELL ${theirs} QUESTION ${word}`, mine);
    const { cost_usd_charged: charged } = await delivered(`QUESTION ${word}`, theirs);
    near(charged, turn, `charge of ${word}`);
    near(total() - last, turn, `total after ${word}`);
    await memberTurn(ownerToken, 'claude', `HELLO after ${word}`, theirs);
    near(total() - last, 2 * turn, `total after the owner's turn after ${word}`);
    say(`EVIDENCE cost after ${word}: total ${last.toFixed(5)} -> ${total().toFixed(5)}, relayed turn charged ${charged.toFixed(5)}`);
    last = total();
  }
  say('PASS the session cost stays right while accounts alternate');
}

/**
 * The owner's session asks before a command (`default`). The member allowed this one in his own Claude
 * settings, and nobody answers a prompt here: it runs because the relayed turn reads his rules.
 */
async function sendersAllowRules({ memberTurn, delivered, query, project, memberTree, say }, { mine, token, ownerToken }) {
  const asking = await memberTurn(ownerToken, 'claude', 'hello', undefined, 'default');
  const made = path.join(project, 'made-by-the-allow-rule');
  const settings = path.join(memberTree(MEMBER), '.claude', 'settings.json');
  const current = fs.existsSync(settings) ? JSON.parse(fs.readFileSync(settings, 'utf8')) : {};
  const allow = [...(current.permissions?.allow ?? []), `Bash(touch ${made})`];
  fs.writeFileSync(settings, JSON.stringify({ ...current, permissions: { ...current.permissions, allow } }));
  assert.equal(query('SELECT permission_mode AS mode FROM session_permission_modes WHERE session_id = ? AND owner_user_id = 1', asking)[0].mode, 'default');
  const question = `QUESTION five RUN COMMAND touch ${made}`;
  await memberTurn(token, 'claude', `TELL ${asking} ${question}`, mine);
  await delivered(question, asking);
  assert.ok(fs.existsSync(made), 'the command ran');
  say('PASS the sender\'s own allow rules apply in the other member\'s session, as when he types there');
}

/** A refusal from the scripted vendor must never reroute a delivered message to the owner's account. */
async function senderExhausted({ memberTurn, models, query, say, sleep }, { mine, theirs, codex, token, ownerToken }) {
  for (const [vendor, target, login] of [['claude', theirs, claudeLogin], ['codex', codex, codexLogin]]) {
    const question = `QUESTION exhausted_${vendor}`;
    const before = facts({ query }, target);
    await memberTurn(token, 'claude', `TELL ${target} ${question}`, mine);
    let row;
    for (let i = 0; i < 360; i++) {
      [row] = query('SELECT state, run_user_id FROM peer_messages WHERE body = ? AND to_session_id = ?', question, target);
      if (['delivered', 'failed'].includes(row?.state)) break;
      await sleep(250);
    }
    assert.ok(['delivered', 'failed'].includes(row?.state), `unsettled: ${JSON.stringify(row)}`);
    assert.equal(row.run_user_id, Number(MEMBER));
    const rejected = models.log.filter(entry => entry.model === vendor && entry.text.includes(question) && entry.status === 429);
    assert.ok(rejected.length > 0, `${vendor}: the relayed request must exercise a real HTTP 429`);
    assert.deepEqual(loginsFor(models, vendor, question), [login(MEMBER)]);
    const continued = `HELLO owner after ${vendor} limit`;
    await memberTurn(ownerToken, vendor, continued, target);
    assert.equal(models.log.findLast(entry => entry.model === vendor && entry.text.includes(continued))?.account, login(OWNER));
    // Claude may concatenate the unanswered relay and the owner's first user message.
    // An owner request is valid only when it carries that explicit continuation.
    const requests = models.log.filter(entry => entry.model === vendor && entry.text.includes(question) && entry.text.includes(PEER_OPEN));
    assert.ok(requests.every(entry => entry.account === login(MEMBER) ||
      (entry.account === login(OWNER) && entry.text.includes(continued))), 'no account fallback on retry');
    assert.equal(facts({ query }, target).file, before.file);
    say(`PASS ${vendor} HTTP 429: ${rejected.length} refusal(s), only the sender's login, owner continues independently`);
  }
}

export async function senderAccountTrips(kit) {
  const { login, memberTurn } = kit;
  const ownerToken = await login('relay_owner');
  const token = await login('relay_member');
  const theirs = await memberTurn(ownerToken, 'claude', 'hello');
  const codex = await memberTurn(ownerToken, 'codex', 'hello');
  const mine = await memberTurn(token, 'claude', 'hello');
  const context = { mine, theirs, codex, token, ownerToken };
  await claudeToClaude(kit, context);
  await ownerContinues(kit, context);
  await claudeToCodex(kit, context);
  await costsAlternate(kit, context);
  await sendersAllowRules(kit, context);
  await senderExhausted(kit, context);
  kit.say('PASS all');
}
